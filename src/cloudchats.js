// Conversations that ran in a vendor's cloud and so are in no local store: Warp's cloud agent runs and Factory's
// Droid sessions (FAB-5841). `keyflip conv pull` copies them, only when it is asked to, into
//   <configDir>/cloud-chats/<app>/<id>.jsonl   (0600)
// and the other conversation commands read them from there, without the network.
//
//   line 1   { cloudChat:1, app, id, title, parentId, createdAt, updatedAt, origin, program, partial }
//   then     { role, text, tools, ts }   one per message
//
// Documented endpoints, read on 2026-12-24; NEEDS-VERIFICATION with a real key:
//   Warp     https://app.warp.dev/api/v1    GET /agent/runs, GET /agent/runs/{runId}/conversation
//            (warpdotdev/oz-sdk-typescript, generated from Warp's OpenAPI file)
//   Factory  https://api.factory.ai         GET /api/v0/sessions, GET /api/v0/sessions/{sessionId}/messages
//            (@factory/droid-sdk 0.12.0; Factory enables these for selected organizations only)
// Only GETs of these four are ever sent. The key goes into the Authorization header of these two hosts, a redirect
// is refused, and the key is not stored here.
import fs from 'fs';
import path from 'path';
import * as _fsutil from './fsutil.js';
import * as warp from './warp.js';
import * as droid from './droid.js';

const HOSTS = { warp: 'https://app.warp.dev/api/v1', droid: 'https://api.factory.ai/api/v0' };
const KEY_ENV = { warp: 'WARP_API_KEY', droid: 'FACTORY_API_KEY' };
const APPS = Object.keys(HOSTS);
const PAGE = 100;
const MAX_PAGES = 1000;
const PARALLEL = 4;
const TIMEOUT_MS = 60000;
const RETRIES = 3;
const MAX_WAIT_MS = 60000;
const MAX_BODY_BYTES = 128 * 1024 * 1024;
const HEAD_BYTES = 64 * 1024;
// An id names a file, and it comes from a server.
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

// Warp's run sources behind which a person typed the prompt. The rest are programs: the API, a schedule, a webhook,
// an orchestrating agent, `oz agent run` in a script.
const WARP_PERSON = new Set(['WEB_APP', 'SLACK', 'TEAMS', 'CLOUD_MODE', 'LOCAL']);
const DROID_PROGRAM =
  /^(?:api|sdk|sessions_api|cli_exec|automation|readiness-remediation|readiness-evaluation|wiki-generation|wiki-ci-setup)$/;

class CloudError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'CloudError';
    this.status = status || null;
  }
}

function dirOf(ctx, app) {
  return path.join(ctx.configDir, 'cloud-chats', app);
}

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

function iso(v) {
  const t = typeof v === 'number' ? v : Date.parse(String(v || ''));
  return Number.isFinite(t) && t > 0 && t < 8.64e15 ? new Date(t).toISOString() : null;
}

// ---- the network ----

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function bodyText(res) {
  if (!res.body || typeof res.body[Symbol.asyncIterator] !== 'function') return res.text();
  const parts = [];
  let size = 0;
  for await (const part of res.body) {
    size += part.length;
    if (size > MAX_BODY_BYTES) throw new CloudError('the answer is larger than ' + MAX_BODY_BYTES + ' bytes');
    parts.push(Buffer.from(part));
  }
  return Buffer.concat(parts).toString('utf8');
}

// One GET as JSON. Waits and tries again on 429, 5xx and a dropped connection. An error says the status and never
// quotes the answer or the key.
async function getJson(net, app, route, query) {
  const url = new URL(HOSTS[app] + route);
  Object.entries(query || {}).forEach(([k, v]) => {
    if (v != null) url.searchParams.set(k, String(v));
  });
  const headers = { Authorization: 'Bearer ' + net.key, Accept: 'application/json' };
  if (app === 'warp' && net.team) headers['X-Warp-Team-Uid'] = net.team;
  for (let attempt = 0; ; attempt++) {
    let res = null;
    let why;
    try {
      res = await net.fetch(url.href, {
        method: 'GET',
        headers: headers,
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.ok) return JSON.parse(await bodyText(res));
      why = 'HTTP ' + res.status;
    } catch (e) {
      if (e instanceof CloudError) throw e;
      if (e instanceof SyntaxError) throw new CloudError('the answer is not JSON');
      why = e && e.name === 'TimeoutError' ? 'no answer in time' : 'the connection failed';
    }
    const status = res && !res.ok ? res.status : null;
    if (attempt >= RETRIES || (status && status !== 429 && status < 500)) throw new CloudError(why, status);
    const asked = Number(res && res.headers && res.headers.get('retry-after')) * 1000;
    await (net.sleep || sleep)(Math.min(asked > 0 ? asked : 1000 * 2 ** attempt, MAX_WAIT_MS));
  }
}

// Every item of a paged list. `pick` gives { items, next } for one answer; a cursor that comes back twice ends it.
async function* pages(net, app, route, query, pick) {
  const seen = new Set();
  let cursor = null;
  for (let n = 0; n < MAX_PAGES; n++) {
    const { items, next } = pick(await getJson(net, app, route, Object.assign({}, query, { cursor: cursor })));
    if (!Array.isArray(items)) throw new CloudError('unexpected answer from ' + route.replace(/[^/]{20,}/g, '…'));
    yield* items;
    if (!next || seen.has(next)) return;
    seen.add(next);
    cursor = next;
  }
}

// ---- Warp ----

function warpMessage(m) {
  if (!m || (m.role !== 'user' && m.role !== 'assistant')) return null;
  const blocks = Array.isArray(m.content) ? m.content : [];
  const text = blocks
    .filter((b) => b && b.type === 'text' && str(b.text))
    .map((b) => b.text.trim())
    .join('\n');
  const tools = [...new Set(blocks.filter((b) => b && b.type === 'action' && str(b.name)).map((b) => b.name))];
  return text || tools.length ? { role: m.role, text: text, tools: tools, ts: iso(m.timestamp) } : null;
}

// The messages of the root steps; a nested step is work handed to a sub-agent.
function warpMessages(answer) {
  const steps = answer && Array.isArray(answer.steps) ? answer.steps : [];
  return steps
    .flatMap((s) => (s && Array.isArray(s.messages) ? s.messages : []))
    .map(warpMessage)
    .filter(Boolean);
}

const warpSource = {
  async *list(net, opts) {
    const q = {
      limit: PAGE,
      sort_by: 'updated_at',
      sort_order: 'desc',
      updated_after: opts.sinceMs ? new Date(opts.sinceMs).toISOString() : null,
    };
    for await (const run of pages(net, 'warp', '/agent/runs', q, (a) => ({
      items: a && a.runs,
      next: a && a.page_info && a.page_info.has_next_page !== false ? a.page_info.next_cursor : null,
    }))) {
      yield {
        ref: run.run_id,
        // One conversation can go on over several runs; the newest run comes first and stands for all.
        id: str(run.conversation_id) || run.run_id,
        title: str(run.title),
        parentId: str(run.parent_run_id),
        createdAt: iso(run.created_at),
        updatedAt: iso(run.updated_at),
        origin: str(run.source),
        program: !!run.source && !WARP_PERSON.has(run.source),
        prompt: str(run.submitted_prompt) || str(run.prompt),
        outcome: str(run.status_message && run.status_message.message),
      };
    }
  },
  async messages(net, chat) {
    return warpMessages(await getJson(net, 'warp', '/agent/runs/' + chat.ref + '/conversation'));
  },
};

// ---- Factory ----

function droidMessage(m) {
  if (!m || (m.role !== 'user' && m.role !== 'assistant')) return null;
  // What Droid put into the conversation itself, and what another agent sent: a person typed neither.
  if (m.visibility === 'llm_only' || m.visibility === 'user_only' || m.systemNotice || m.hookEventName) return null;
  if (m.role === 'user' && m.sender) return null;
  const blocks = Array.isArray(m.content) ? m.content : [];
  const text = blocks
    .filter((b) => b && b.type === 'text' && str(b.text))
    .map((b) => b.text.trim())
    .join('\n');
  const tools =
    m.role === 'assistant'
      ? [...new Set(blocks.filter((b) => b && b.type === 'tool_use' && str(b.name)).map((b) => b.name))]
      : [];
  return text || tools.length ? { role: m.role, text: text, tools: tools, ts: iso(m.createdAt) } : null;
}

const droidSource = {
  async *list(net, opts) {
    const q = { limit: PAGE, updatedAfter: opts.sinceMs || null, updatedBefore: opts.sinceMs ? net.now : null };
    for await (const s of pages(net, 'droid', '/sessions', q, (a) => ({
      items: a && a.sessions,
      next: a && a.pagination && a.pagination.hasMore ? a.pagination.nextCursor : null,
    }))) {
      yield {
        ref: s.sessionId,
        id: s.sessionId,
        title: str(s.title),
        parentId: str(s.parent_session_id),
        createdAt: iso(s.createdAt),
        updatedAt: iso(s.updatedAt),
        origin: null,
        program: false,
      };
    }
  },
  async messages(net, chat) {
    const all = [];
    for await (const m of pages(net, 'droid', '/sessions/' + chat.ref + '/messages', { limit: PAGE }, (a) => ({
      items: a && a.messages,
      next: a && a.pagination && a.pagination.hasMore ? a.pagination.nextCursor : null,
    })))
      all.push(m);
    // The order of a page is not documented.
    all.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || (a.seq || 0) - (b.seq || 0));
    const first = all.find((m) => m.role === 'user' && str(m.userMessageSource));
    if (first) {
      chat.origin = first.userMessageSource;
      chat.program = DROID_PROGRAM.test(first.userMessageSource);
    }
    return all.map(droidMessage).filter(Boolean);
  },
};

const SOURCES = { warp: warpSource, droid: droidSource };

// ---- the copies ----

function readHead(file) {
  let fd = -1;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(HEAD_BYTES);
    const n = fs.readSync(fd, buf, 0, HEAD_BYTES, 0);
    const head = JSON.parse(buf.toString('utf8', 0, n).split('\n')[0]);
    return head && head.cloudChat === 1 ? head : null;
  } catch {
    return null;
  } finally {
    if (fd !== -1) fs.closeSync(fd);
  }
}

function save(file, chat, messages) {
  const head = {
    cloudChat: 1,
    app: chat.app,
    id: chat.id,
    title: chat.title ? chat.title.slice(0, 300) : null,
    parentId: chat.parentId,
    createdAt: chat.createdAt,
    updatedAt: chat.updatedAt,
    origin: chat.origin,
    program: chat.program,
    partial: chat.partial,
  };
  _fsutil.atomicWrite(
    file,
    [head]
      .concat(messages)
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n',
    0o600,
  );
  // The copy is as old as the chat, so `--since` and "newest first" mean the chat and not the pull.
  const at = Date.parse(chat.updatedAt || '');
  if (at) fs.utimesSync(file, new Date(at), new Date(at));
}

// Copies the chats of one app updated since `opts.sinceMs`. `net` is { key, fetch, team?, sleep? }. Returns
// { listed, saved, unchanged, partial, empty, failed, more }: `partial` chats have the prompt but not the answers,
// because the vendor did not give the conversation; `more` says that `opts.limit` ended the pull early. A chat that is
// unchanged since the last pull is not asked for again. Throws CloudError when the list itself cannot be read.
async function pull(ctx, app, net, opts) {
  const source = SOURCES[app];
  const asked = Object.assign({ now: Date.now() }, net);
  const out = { listed: 0, saved: 0, unchanged: 0, partial: 0, empty: 0, failed: 0, more: false };
  const seen = new Set();
  const chatOfRun = new Map();
  const wanted = [];
  for await (const chat of source.list(asked, opts)) {
    if (!ID.test(String(chat.id)) || !ID.test(String(chat.ref))) {
      out.failed++;
      continue;
    }
    chatOfRun.set(chat.ref, chat.id);
    if (seen.has(chat.id)) continue;
    seen.add(chat.id);
    out.listed++;
    const had = readHead(path.join(dirOf(ctx, app), chat.id + '.jsonl'));
    if (had && !had.partial && chat.updatedAt && had.updatedAt === chat.updatedAt) {
      out.unchanged++;
      continue;
    }
    if (wanted.length >= opts.limit) {
      out.more = true;
      break;
    }
    wanted.push(chat);
  }
  let at = 0;
  const work = async function () {
    while (at < wanted.length) {
      const chat = wanted[at++];
      let messages = [];
      chat.app = app;
      chat.partial = false;
      if (chat.parentId) chat.parentId = chatOfRun.get(chat.parentId) || chat.parentId;
      if (chat.parentId === chat.id) chat.parentId = null;
      try {
        messages = await source.messages(asked, chat);
      } catch (e) {
        if (!(e instanceof CloudError)) throw e;
        chat.partial = true;
      }
      if (!messages.length && chat.prompt) {
        chat.partial = true;
        messages = [{ role: 'user', text: chat.prompt, tools: [], ts: chat.createdAt }];
        if (chat.outcome) messages.push({ role: 'assistant', text: chat.outcome, tools: [], ts: chat.updatedAt });
      }
      if (!messages.length) {
        out[chat.partial ? 'failed' : 'empty']++;
        continue;
      }
      save(path.join(dirOf(ctx, app), chat.id + '.jsonl'), chat, messages);
      out.saved++;
      if (chat.partial) out.partial++;
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, work));
  return out;
}

// The ids of the chats that this machine has in the app's own store, which holds more of them than a copy does.
function localIds(ctx, app) {
  if (app === 'droid') return new Set(droid.discover(ctx).map((s) => s.sessionId));
  return new Set(
    warp
      .discover(ctx)
      .map((s) => s.serverId)
      .filter(Boolean),
  );
}

// The copies of one app: [{ path, sessionId, title, parentId, program }].
function discover(ctx, app) {
  if (!ctx || !ctx.configDir) return [];
  let names;
  try {
    names = fs.readdirSync(dirOf(ctx, app)).filter((n) => /\.jsonl$/.test(n));
  } catch {
    return [];
  }
  if (!names.length) return [];
  const local = localIds(ctx, app);
  const out = [];
  names.forEach((name) => {
    const id = name.slice(0, -'.jsonl'.length);
    if (local.has(id)) return;
    const file = path.join(dirOf(ctx, app), name);
    const head = readHead(file);
    if (head)
      out.push({ path: file, sessionId: id, title: head.title, parentId: head.parentId, program: !!head.program });
  });
  return out;
}

// `input` is a string or a line reader (a function that calls back once per line).
function parse(input) {
  const out = { head: {}, messages: [] };
  const onLine = function (line) {
    if (!line || !line.trim()) return;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      return;
    }
    if (rec && rec.cloudChat === 1) out.head = rec;
    else if (rec && rec.role) out.messages.push(rec);
  };
  if (typeof input === 'function') input(onLine);
  else
    String(input == null ? '' : input)
      .split('\n')
      .forEach(onLine);
  return out;
}

export { APPS, KEY_ENV, CloudError, pull, discover, parse, dirOf };
