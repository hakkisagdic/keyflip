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
const TIMEOUT_MS = 30000;
const RETRIES = 2;
const MAX_WAIT_MS = 60000;
// A pull ends after this long, and after this many failures in a row; the next one goes on where it stopped.
const MAX_PULL_MS = 30 * 60000;
const MAX_FAILURES = 5;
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

// The pull has used up its time. Says nothing about the chat it was at.
class OutOfTime extends CloudError {}

function dirOf(ctx, app) {
  return path.join(ctx.configDir, 'cloud-chats', app);
}

const isId = (v) => typeof v === 'string' && ID.test(v);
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
    if (net.clock() >= net.deadline) throw new OutOfTime('the time for one pull is over');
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

// Every item of a paged list. `pick` gives { items, next, more } for one answer. A list that cannot be followed to its
// end (a cursor that comes back, or none where more is promised) stops there, and with `whole` it is an error.
async function* pages(net, app, route, query, pick, whole) {
  const seen = new Set();
  let cursor = null;
  for (let n = 0; n < MAX_PAGES; n++) {
    const { items, next, more } = pick(await getJson(net, app, route, Object.assign({}, query, { cursor: cursor })));
    if (!Array.isArray(items)) throw new CloudError('unexpected answer from ' + route.replace(/[^/]{20,}/g, '…'));
    yield* items;
    if (!next && !more) return;
    if (!next || seen.has(next)) break;
    seen.add(next);
    cursor = next;
  }
  if (whole) throw new CloudError('the pages end before the last one');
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
      if (!run) {
        yield {};
        continue;
      }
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
      if (!s) {
        yield {};
        continue;
      }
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
    const pick = (a) => {
      const more = !!(a && a.pagination && a.pagination.hasMore);
      return { items: a && a.messages, next: more ? a.pagination.nextCursor : null, more: more };
    };
    for await (const m of pages(net, 'droid', '/sessions/' + chat.ref + '/messages', { limit: PAGE }, pick, true))
      if (m) all.push(m);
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

// id -> `updatedAt` of the chats that the last pull could not read, as they were then.
const failedFile = (ctx, app) => path.join(dirOf(ctx, app), 'failed.json');

function readFailed(ctx, app) {
  try {
    const doc = JSON.parse(fs.readFileSync(failedFile(ctx, app), 'utf8'));
    return doc && typeof doc === 'object' ? doc : {};
  } catch {
    return {};
  }
}

function saveFailed(ctx, app, failed) {
  if (Object.keys(failed).length) _fsutil.atomicWrite(failedFile(ctx, app), JSON.stringify(failed) + '\n', 0o600);
  else fs.rmSync(failedFile(ctx, app), { force: true });
}

// Copies the chats of one app updated since `opts.sinceMs`. `net` is { key, fetch, team?, sleep?, clock? }. Returns
//   invalid             items of the list that name no chat
//   listed, unchanged   chats seen, and those not asked for again because they did not change since the last pull
//   saved               whole conversations written
//   partial             chats written with the prompt only: the vendor did not give the conversation
//   kept                chats that changed but could not be read whole: the whole copy of before stays as it is
//   empty, failed       chats without messages, and chats that could not be read and have no copy
//   more                `opts.limit` ended the pull early
//   stopped, left       why the pull gave up (null when it did not), and how many chats it had still to ask for
// Chats that failed before, or have a partial copy, are asked for after the others, so they never keep one from its turn.
// `opts.onProgress(done, total)` is called after each chat. Throws CloudError when the list itself cannot be read.
async function pull(ctx, app, net, opts) {
  const source = SOURCES[app];
  const asked = Object.assign({ now: Date.now(), clock: Date.now }, net);
  asked.deadline = asked.clock() + MAX_PULL_MS;
  const out = {
    invalid: 0,
    listed: 0,
    unchanged: 0,
    saved: 0,
    partial: 0,
    kept: 0,
    empty: 0,
    failed: 0,
    more: false,
    stopped: null,
    left: 0,
  };
  const fileOf = (chat) => path.join(dirOf(ctx, app), chat.id + '.jsonl');
  const seen = new Set();
  const chatOfRun = new Map();
  const failedBefore = readFailed(ctx, app);
  const fresh = [];
  const again = [];
  for await (const chat of source.list(asked, opts)) {
    if (!isId(chat.id) || !isId(chat.ref)) {
      out.invalid++;
      continue;
    }
    chatOfRun.set(chat.ref, chat.id);
    if (seen.has(chat.id)) continue;
    seen.add(chat.id);
    out.listed++;
    const had = readHead(fileOf(chat));
    if (had && !had.partial && chat.updatedAt && had.updatedAt === chat.updatedAt) {
      out.unchanged++;
      continue;
    }
    // Changed since then, it may well be there now.
    const tried = (had && had.partial && had.updatedAt === chat.updatedAt) || failedBefore[chat.id] === chat.updatedAt;
    (tried ? again : fresh).push(chat);
  }
  const wanted = fresh.concat(again).slice(0, opts.limit);
  out.more = fresh.length + again.length > wanted.length;
  const failed = {};

  let at = 0;
  let done = 0;
  let failures = 0; // in a row
  const one = async function (chat) {
    let messages = [];
    let error = null;
    chat.app = app;
    if (chat.parentId) chat.parentId = chatOfRun.get(chat.parentId) || chat.parentId;
    if (chat.parentId === chat.id) chat.parentId = null;
    try {
      messages = await source.messages(asked, chat);
    } catch (e) {
      if (!(e instanceof CloudError)) throw e;
      if (e instanceof OutOfTime) {
        out.stopped = e.message;
        out.left++;
        return;
      }
      error = e;
    }
    // A missing conversation (404) is about this one chat; the other errors will meet the next chat too.
    if (!error) failures = 0;
    else if (error.status !== 404) failures++;
    if (error && error.status !== 401) failed[chat.id] = chat.updatedAt;
    if (error && (error.status === 401 || failures >= MAX_FAILURES) && !out.stopped) out.stopped = error.message;

    chat.partial = !messages.length;
    if (chat.partial) {
      const had = readHead(fileOf(chat));
      if (had && !had.partial) {
        out.kept++;
        return;
      }
      if (chat.prompt) messages = [{ role: 'user', text: chat.prompt, tools: [], ts: chat.createdAt }];
      if (chat.prompt && chat.outcome)
        messages.push({ role: 'assistant', text: chat.outcome, tools: [], ts: chat.updatedAt });
      if (!messages.length) {
        out[error ? 'failed' : 'empty']++;
        return;
      }
    }
    save(fileOf(chat), chat, messages);
    out[chat.partial ? 'partial' : 'saved']++;
  };
  const work = async function () {
    while (at < wanted.length && !out.stopped) {
      await one(wanted[at++]);
      done++;
      if (opts.onProgress) opts.onProgress(done, wanted.length);
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, work));
  out.left += wanted.length - at;
  // A run gets its conversation id only once the conversation exists; the copy made before that has the run's id.
  chatOfRun.forEach((id, ref) => {
    if (id !== ref && readHead(fileOf({ id: id }))) fs.rmSync(fileOf({ id: ref }), { force: true });
  });
  again.forEach((chat) => {
    if (wanted.indexOf(chat) === -1 || wanted.indexOf(chat) >= at) failed[chat.id] = chat.updatedAt;
  });
  saveFailed(ctx, app, failed);
  return out;
}

// The chats that this machine has in the app's own store, by the id the cloud knows them by: id -> are both sides of it
// there? An older Warp chat, or one whose tasks cannot be read, has the prompts only.
function localChats(ctx, app, copies) {
  if (app === 'warp') {
    const known = warp.discover(ctx).filter((s) => s.serverId);
    return new Map(known.map((s) => [s.serverId, s.whole]));
  }
  const local = droid.discover(ctx).filter((s) => copies.has(s.sessionId) && droid.hasMessages(s.path));
  return new Map(local.map((s) => [s.sessionId, true]));
}

// The copies of one app that hold more than this machine's own store does: [{ path, sessionId, title, parentId, program }].
function discover(ctx, app) {
  if (!ctx || !ctx.configDir) return [];
  let names;
  try {
    names = fs.readdirSync(dirOf(ctx, app)).filter((n) => /\.jsonl$/.test(n));
  } catch {
    return [];
  }
  if (!names.length) return [];
  const local = localChats(ctx, app, new Set(names.map((n) => n.slice(0, -'.jsonl'.length))));
  const out = [];
  names.forEach((name) => {
    const id = name.slice(0, -'.jsonl'.length);
    if (local.get(id)) return;
    const file = path.join(dirOf(ctx, app), name);
    const head = readHead(file);
    if (head && !(local.has(id) && head.partial))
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
