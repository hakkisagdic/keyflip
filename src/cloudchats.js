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
import * as _lock from './lock.js';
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
// Two copies that differ in more pairs of messages than this are put one after the other.
const MAX_PAIRS = 16e6;
const MAX_BODY_BYTES = 128 * 1024 * 1024;
const HEAD_BYTES = 64 * 1024;
// A longer message is cut when it is shown (MAX_MESSAGE_CHARS in src/conversations.js).
const SEEN_CHARS = 200000;
// An id names a file, and it comes from a server. Not longer than what a conversation id keeps of it (safeId in
// src/conversations.js), so two chats never become one.
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/;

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
// What a copy says may be in no other place. So one that cannot be read, or not all of it, is not taken for a missing
// one: the two readers answer null only where there is no file, and throw for everything else.

const damagedCopy = (cause) => new Error('unreadable copy of a cloud chat', { cause: cause });

function headOf(line) {
  let head;
  try {
    head = JSON.parse(line);
  } catch (e) {
    throw damagedCopy(e);
  }
  if (!head || head.cloudChat !== 1) throw damagedCopy();
  return head;
}

function readHead(file) {
  let fd = -1;
  let line;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(HEAD_BYTES);
    line = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, HEAD_BYTES, 0)).split('\n')[0];
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw damagedCopy(e);
  } finally {
    if (fd !== -1) fs.closeSync(fd);
  }
  return headOf(line);
}

// { head, messages }, every line of the file accounted for.
function readCopy(file) {
  let lines;
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw damagedCopy(e);
  }
  const head = headOf(lines[0]);
  const messages = lines
    .slice(1)
    .filter((l) => l.trim())
    .map((l) => {
      let m;
      try {
        m = JSON.parse(l);
      } catch (e) {
        throw damagedCopy(e);
      }
      if (!m || typeof m.role !== 'string') throw damagedCopy();
      return m;
    });
  return { head: head, messages: messages };
}

function save(file, chat, messages) {
  const head = {
    cloudChat: 1,
    app: chat.app,
    id: chat.id,
    title: chat.title ? chat.title.slice(0, 300) : null,
    parentId: isId(chat.parentId) ? chat.parentId : null,
    createdAt: chat.createdAt,
    updatedAt: chat.updatedAt,
    origin: chat.origin ? chat.origin.slice(0, 100) : null,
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

// The words of a message with single spaces. Merging asks for them again and again.
const plainOf = new WeakMap();
function plain(m) {
  if (!plainOf.has(m))
    plainOf.set(
      m,
      String(m.text || '')
        .replace(/\s+/g, ' ')
        .trim(),
    );
  return plainOf.get(m);
}

// Are the words of `m` in message `other` of the same side, as whole words and where a reader still sees them?
function says(other, m) {
  if (other.role !== m.role) return false;
  const text = plain(other);
  const words = plain(m);
  const letter = /[\p{L}\p{N}]/u;
  const joined = (a, b) => letter.test(a) && letter.test(b);
  for (let i = text.indexOf(words); i !== -1; i = text.indexOf(words, i + 1)) {
    const end = i + words.length;
    if (end !== text.length && end > SEEN_CHARS) return false;
    if (!joined(text.charAt(i - 1), words.charAt(0)) && !joined(words.slice(-1), text.charAt(end))) return true;
  }
  return false;
}

// The same message: a longer one that begins with its words is another.
const same = (a, b) =>
  a.role === b.role && plain(a) === plain(b) && (a.tools || []).join('\n') === (b.tools || []).join('\n');

// The same message as `old`, or that one written further: a copy can be made while an answer is still coming.
const grown = (now, old) =>
  same(now, old) || (now.role === old.role && !!old.ts && now.ts === old.ts && plain(now).startsWith(plain(old)));

// Does `more` hold every message of `less`, in the same order? Only then may it take its place: neither a date nor a
// count tells an old copy from a chat that went on here.
function covers(more, less, match) {
  let at = 0;
  return less.every((m) => {
    while (at < more.length && !match(more[at], m)) at++;
    return at++ < more.length;
  });
}

// Every message of two copies of one conversation, in the order of both, and once where they share it. A vendor can
// answer with less than it gave before. What only the older copy says stands before what only the newer one says.
function together(older, newer, match) {
  if (covers(newer, older, match)) return newer;
  if (covers(older, newer, same)) return older;
  let from = 0;
  while (from < older.length && from < newer.length && match(newer[from], older[from])) from++;
  const a = older.slice(from);
  const b = newer.slice(from);
  if (a.length * b.length > MAX_PAIRS) return newer.slice(0, from).concat(a, b);
  // shared[i][j]: how many messages a from i and b from j have in common at most.
  const width = b.length + 1;
  const shared = new Uint16Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      shared[i * width + j] = match(b[j], a[i])
        ? shared[(i + 1) * width + j + 1] + 1
        : Math.max(shared[(i + 1) * width + j], shared[i * width + j + 1]);
  const out = newer.slice(0, from);
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (match(b[j], a[i])) {
      out.push(b[j++]);
      i++;
    } else if (shared[(i + 1) * width + j] >= shared[i * width + j + 1]) out.push(a[i++]);
    else out.push(b[j++]);
  }
  return out.concat(a.slice(i), b.slice(j));
}

// The prompts of a copy. One that has nothing else ends with the status of its run, which is no part of the
// conversation, and the conversation can hold a prompt inside a longer message.
const typed = (messages) => messages.filter((m) => m.role === 'user');

// Can the copy at `whole` stand for the copy at `early`?
function replaces(whole, early) {
  try {
    const less = readCopy(early);
    const more = less && readCopy(whole);
    if (!more) return false;
    return less.head.partial
      ? covers(more.messages, typed(less.messages), says)
      : covers(more.messages, less.messages, grown);
  } catch {
    return false;
  }
}

// id -> { updatedAt, turn } of the chats that a pull asked for without getting them whole: as they were then, and in
// which pull it was.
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
//   forgotten           chats that `conv forget` was told of: they are not asked for, and what is here is put aside
//   notMoved            [{ file, reason }] of those that could not be put aside; no answer shows them
//   listed, unchanged   chats seen, and those not asked for again because they did not change since the last pull
//   saved               whole conversations written
//   partial             chats written with the prompt only: the vendor did not give the conversation
//   damaged             of the failed ones, the copies that are there and cannot be read: they stay as they are
//   kept                chats that changed but could not be read whole: the whole copy of before stays as it is
//   empty, failed       chats without messages, and chats that could not be read and have no copy
//   more                `opts.limit` ended the pull early
//   stopped, left       why the pull gave up or the list broke off (null when neither did), and how many chats it had still to ask for
//   unread              of the partial ones, those where the vendor answered with an error and not with "not there"
// Chats that an earlier pull did not get whole are asked for after the others, the one that waited longest first, so
// none of them keeps another from its turn. One pull of an app at a time: it reads a copy and writes it anew.
// `opts.forgotten` (forgottenChats in src/convforget.js) knows the forgotten ones.
// `opts.onProgress(done, total)` is called after each chat. Throws CloudError when the list itself cannot be read.
async function pull(ctx, app, net, opts) {
  const lock = await _lock.acquire(ctx.configDir, { resource: 'cloud-chats-' + app });
  try {
    return await pullLocked(ctx, app, net, opts);
  } finally {
    lock.release();
  }
}

async function pullLocked(ctx, app, net, opts) {
  const source = SOURCES[app];
  const asked = Object.assign({ now: Date.now(), clock: Date.now }, net);
  asked.deadline = asked.clock() + MAX_PULL_MS;
  const out = {
    invalid: 0,
    listed: 0,
    forgotten: 0,
    notMoved: [],
    unchanged: 0,
    saved: 0,
    partial: 0,
    unread: 0,
    kept: 0,
    empty: 0,
    failed: 0,
    damaged: [],
    more: false,
    stopped: null,
    left: 0,
  };
  const fileOf = (chat) => path.join(dirOf(ctx, app), chat.id + '.jsonl');
  const seen = new Set();
  const chatOfRun = new Map();
  const triedBefore = readFailed(ctx, app);
  const turnOf = (chat) => (triedBefore[chat.id] && triedBefore[chat.id].turn) || 0;
  const turn = Math.max(0, ...Object.values(triedBefore).map((t) => (t && t.turn) || 0)) + 1;
  const fresh = [];
  const again = [];
  const chats = [];
  let broken = null;
  try {
    for await (const chat of source.list(asked, opts)) {
      if (!isId(chat.id) || !isId(chat.ref)) {
        out.invalid++;
        continue;
      }
      chatOfRun.set(chat.ref, chat.id);
      if (seen.has(chat.id)) continue;
      seen.add(chat.id);
      chats.push(chat);
    }
  } catch (e) {
    if (!(e instanceof CloudError) || !seen.size) throw e;
    broken = 'the list ends early: ' + e.message;
  }
  // A run gets its conversation id only once the conversation exists; a copy made before that has the run's id.
  const runsOf = new Map();
  chatOfRun.forEach((id, ref) => {
    if (id !== ref) runsOf.set(id, (runsOf.get(id) || []).concat(ref));
  });
  const earlyCopies = (chat) => (runsOf.get(chat.id) || []).map((ref) => fileOf({ id: ref }));
  const forgotten = function (chat) {
    const ids = [chat.id].concat(runsOf.get(chat.id) || []);
    const gone =
      opts.forgotten &&
      opts.forgotten.leaveOut(
        app,
        ids.map((id) => ({ id: id, file: fileOf({ id: id }) })),
      );
    if (!gone) return false;
    out.forgotten++;
    out.notMoved.push(...gone.notMoved);
    return true;
  };
  chats.forEach((chat) => {
    out.listed++;
    if (forgotten(chat)) return;
    let had = null;
    try {
      had = readHead(fileOf(chat));
      if (had && !had.partial && chat.updatedAt && had.updatedAt === chat.updatedAt) {
        readCopy(fileOf(chat));
        out.unchanged++;
        return;
      }
    } catch {
      out.failed++;
      out.damaged.push(fileOf(chat));
      return;
    }
    // Changed since then, it may well be there now.
    const before = triedBefore[chat.id];
    const tried =
      (had && had.partial && had.updatedAt === chat.updatedAt) || (before && before.updatedAt === chat.updatedAt);
    (tried ? again : fresh).push(chat);
  });
  again.sort((a, b) => turnOf(a) - turnOf(b));
  const wanted = fresh.concat(again).slice(0, opts.limit);
  out.more = fresh.length + again.length > wanted.length;
  const tried = {};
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
    chat.answered = !error || error.status !== 401;
    // A missing conversation (404) is about this one chat; the other errors will meet the next chat too.
    if (!error) failures = 0;
    else if (error.status !== 404) failures++;
    if (error && (error.status === 401 || failures >= MAX_FAILURES) && !out.stopped) out.stopped = error.message;

    chat.partial = !messages.length;
    const wait = () => {
      if (chat.answered) tried[chat.id] = { updatedAt: chat.updatedAt, turn: turn };
    };
    if (chat.partial) wait();
    // What is there already. Without the conversation the early copies count too: one of them may have it whole.
    const files = [fileOf(chat)].concat(chat.partial ? earlyCopies(chat) : []);
    const copies = [];
    for (const file of files) {
      try {
        copies.push(readCopy(file));
      } catch {
        wait();
        out.failed++;
        out.damaged.push(file);
        return;
      }
    }
    if (chat.partial) {
      if (copies.some((c) => c && !c.head.partial)) {
        out.kept++;
        return;
      }
      if (chat.prompt) messages = [{ role: 'user', text: chat.prompt, tools: [], ts: chat.createdAt }];
      // `status` names the run, whose next status takes the place of this one.
      if (chat.prompt && chat.outcome)
        messages.push({ role: 'assistant', text: chat.outcome, tools: [], ts: chat.updatedAt, status: chat.ref });
    }
    // What the copy of before says is in no other place: the prompt of an earlier run of the same conversation, or a
    // part that this answer leaves out.
    const had = copies[0];
    if (had && had.head.partial && !chat.partial) messages = together(typed(had.messages), messages, says);
    else if (had)
      messages = together(
        // The status of before goes when there is a newer one, or the conversation itself.
        had.messages.filter((m) => m.status !== chat.ref || (chat.partial && !messages.some((n) => n.status))),
        messages,
        grown,
      );
    if (had) {
      chat.title = chat.title || had.head.title;
      if (had.head.createdAt && !(chat.createdAt < had.head.createdAt)) chat.createdAt = had.head.createdAt;
    }
    if (!messages.length) {
      out[error ? 'failed' : 'empty']++;
      return;
    }
    // It may have been forgotten since this pull began.
    if (forgotten(chat)) return;
    save(fileOf(chat), chat, messages);
    out[chat.partial ? 'partial' : 'saved']++;
    if (chat.partial && error && error.status !== 404) out.unread++;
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
  if (broken && !out.stopped) out.stopped = broken;
  // The early copy goes only when the one with the conversation's id says all that it says.
  chatOfRun.forEach((id, ref) => {
    if (id !== ref && replaces(fileOf({ id: id }), fileOf({ id: ref })))
      fs.rmSync(fileOf({ id: ref }), { force: true });
  });
  const answered = new Set(wanted.slice(0, at).filter((chat) => chat.answered));
  again.forEach((chat) => {
    if (!answered.has(chat)) tried[chat.id] = triedBefore[chat.id] || { updatedAt: chat.updatedAt, turn: 0 };
  });
  // Those that a list which broke off did not come to wait on.
  if (broken) Object.keys(triedBefore).forEach((id) => seen.has(id) || (tried[id] = triedBefore[id]));
  saveFailed(ctx, app, tried);
  return out;
}

// The chats of an app in its own store here: [{ id, cloudId, path, subId, file }], `file` keyflip's own copy of it if it
// was read from one.
function chatsHere(ctx, app) {
  if (app === 'droid')
    return droid.discover(ctx).map((s) => ({ id: s.sessionId, cloudId: s.sessionId, path: s.path, file: null }));
  return warp.discover(ctx).map((s) => ({
    id: s.sessionId,
    cloudId: s.serverId,
    path: s.path,
    subId: s.sessionId,
    file: s.chatFile,
  }));
}

// The chats that have a copy and that this machine has in the app's own store: [{ copy, id, path, subId, standsFor }].
// `standsFor(file)` says whether the copy may be listed in place of the chat here. Mostly it may not. An older Warp
// chat, or one whose tasks cannot be read, has the prompts only; then the copy may, if it has them all.
function localChats(ctx, app, copies) {
  if (app === 'droid')
    return droid
      .discover(ctx)
      .filter((s) => copies.has(s.sessionId))
      .map((s) => ({
        copy: s.sessionId,
        id: 'droid:' + s.sessionId,
        path: s.path,
        standsFor: () => !droid.hasMessages(s.path),
      }));
  return warp
    .discover(ctx)
    .filter((s) => s.serverId && copies.has(s.serverId))
    .map((s) => ({
      copy: s.serverId,
      id: 'warp:' + s.sessionId,
      path: s.path,
      subId: s.sessionId,
      standsFor: (file) => {
        let chat;
        let copy;
        try {
          chat = warp.loadChat({ path: s.path, subId: s.sessionId, chatFile: s.chatFile });
          copy = readCopy(file);
        } catch {
          return false; // what one of the two says is not known
        }
        // keyflip's copies from before this was written down do not say it.
        const whole =
          chat.whole === undefined ? !chat.partial && chat.messages.some((m) => m.role !== 'user') : chat.whole;
        return !whole && !!copy && covers(copy.messages, chat.messages.filter(plain), says);
      },
    }));
}

// The copies of one app that hold more than this machine's own store does: [{ path, sessionId, title, parentId, program,
// insteadOf }]. `insteadOf` names the local chats that a copy is listed for: [{ id, path, subId }]. What cannot be read
// is in `.skipped`: [{ file, reason }].
function discover(ctx, app) {
  const out = [];
  out.skipped = [];
  if (!ctx || !ctx.configDir) return out;
  let names;
  try {
    names = fs.readdirSync(dirOf(ctx, app)).filter((n) => /\.jsonl$/.test(n));
  } catch (e) {
    if (e.code !== 'ENOENT') out.skipped.push({ file: dirOf(ctx, app), reason: 'unreadable folder of cloud chats' });
    return out;
  }
  if (!names.length) return out;
  const local = new Map();
  localChats(ctx, app, new Set(names.map((n) => n.slice(0, -'.jsonl'.length)))).forEach((c) => {
    local.set(c.copy, (local.get(c.copy) || []).concat(c));
  });
  names.forEach((name) => {
    const id = name.slice(0, -'.jsonl'.length);
    const file = path.join(dirOf(ctx, app), name);
    let head;
    try {
      head = readHead(file);
    } catch (e) {
      out.skipped.push({ file: file, reason: e.message });
      return;
    }
    const here = local.get(id) || [];
    if (!head || (here.length && head.partial) || !here.every((c) => c.standsFor(file))) return;
    const copy = { path: file, sessionId: id, title: head.title, parentId: head.parentId, program: !!head.program };
    if (here.length) copy.insteadOf = here.map((c) => ({ id: c.id, path: c.path, subId: c.subId }));
    out.push(copy);
  });
  return out;
}

// `input` is a string or a line reader (a function that calls back once per line). `damaged` says that a line of it is
// none of ours.
function parse(input) {
  const out = { head: {}, messages: [], damaged: false };
  const onLine = function (line) {
    if (!line || !line.trim()) return;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      out.damaged = true;
      return;
    }
    if (rec && rec.cloudChat === 1) out.head = rec;
    else if (rec && rec.role) out.messages.push(rec);
    else out.damaged = true;
  };
  if (typeof input === 'function') input(onLine);
  else
    String(input == null ? '' : input)
      .split('\n')
      .forEach(onLine);
  return out;
}

export { APPS, KEY_ENV, CloudError, pull, discover, parse, dirOf, isId, chatsHere, together, grown };
