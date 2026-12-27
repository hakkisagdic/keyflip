// Read-only reader for the agent conversations of the Warp terminal, kept in one SQLite file, `warp.sqlite`.
//
// Verified on 2026-12-24 against Warp's own open source (warpdotdev/warp crates/persistence/src/schema.rs and
// warpdotdev/warp-proto-apis apis/multi_agent/v1/task.proto); NEEDS-VERIFICATION on a real install.
//   agent_conversations  conversation_id, conversation_data (JSON), last_modified_at   one row per conversation;
//                        Warp keeps the newest 200 and deletes older ones
//   agent_tasks          conversation_id, task (protobuf `Task`)                       the messages of both sides
//   ai_queries           conversation_id, start_ts, input (JSON), working_directory    prompts only; the fallback
// The other tables (blocks = terminal output, users, tokens, …) are never read. Runs in Warp's cloud are not in
// this file at all; src/cloudchats.js copies those.
//
// The file is opened by page through src/sqliteread.js, with the committed pages of `-wal` laid over it, so a
// running Warp is neither locked nor written to.
//
// On macOS it lies in Warp's group container. There an open() by a process without the person's permission brings up
// a system window and does not return until somebody answers it, which stops a scheduled scan. So nothing here opens
// a file in a container: a scan reads keyflip's own copies of the chats, which only `keyflip conv pull --app warp`
// makes (src/warpcopy.js), and looks at Warp's file with stat alone:
//   <configDir>/cloud-chats/warp-local/<stable|preview>/*.jsonl  one file per chat, also those Warp has deleted since
//   <configDir>/cloud-chats/warp-local/<stable|preview>.json     the list of those the last pull found
// They hold what this reader makes of the three tables and nothing else of the database.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import _os from 'os';
import * as sq from './sqliteread.js';

const MAX_ROWS = 500000;
const MAX_BYTES = 1024 * 1024 * 1024;
const CACHE_MAX = 4;
const HEAD_BYTES = 64 * 1024;
const TABLES = ['agent_conversations', 'agent_tasks', 'ai_queries'];
const CONTAINER = /[\\/]Library[\\/](?:Group )?Containers[\\/]/i;
const cache = new Map();

function envOf(ctx) {
  if (ctx && ctx.env) return ctx.env;
  if (ctx && ctx.home && ctx.home !== _os.homedir()) return {};
  return process.env;
}

function isFile(p, minSize) {
  try {
    const st = fs.statSync(p);
    return st.isFile() && st.size >= (minSize || 0);
  } catch {
    return false;
  }
}

// The stores in the macOS container, installed or not: [{ name, live, list, chats }]. Only src/warpcopy.js may open
// `live`; `list` (a file with the time of the `live` it was made from) and `chats` (a folder) are keyflip's own.
function containerStores(ctx) {
  if (!ctx || !ctx.configDir) return [];
  const home = ctx.home || _os.homedir();
  const mac = path.join(home, 'Library', 'Group Containers', '2BBY89MBSN.dev.warp', 'Library', 'Application Support');
  const own = path.join(ctx.configDir, 'cloud-chats', 'warp-local');
  return ['Stable', 'Preview'].map((channel) => ({
    name: channel.toLowerCase(),
    live: path.join(mac, 'dev.warp.Warp-' + channel, 'warp.sqlite'),
    list: path.join(own, channel.toLowerCase() + '.json'),
    chats: path.join(own, channel.toLowerCase()),
  }));
}

// What a scan reads: [{ file, chats }], the list and folder of a copy, or a database in place (`chats` null).
function storePaths(ctx) {
  const home = (ctx && ctx.home) || _os.homedir();
  const env = envOf(ctx);
  const state = env.XDG_STATE_HOME || path.join(home, '.local', 'state');
  const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  return containerStores(ctx)
    .map((s) => ({ file: s.list, chats: s.chats }))
    .concat(
      [
        path.join(state, 'warp-terminal', 'warp.sqlite'),
        path.join(state, 'warp-terminal-preview', 'warp.sqlite'),
        path.join(local, 'warp', 'Warp', 'data', 'warp.sqlite'),
      ].map((p) => ({ file: p, chats: null })),
    )
    .filter((s) => isFile(s.file, s.chats ? 0 : 1)); // to SQLite an empty file is a database without tables
}

// Warp's own file for the list of one of keyflip's copies, else null.
function liveOfCopy(ctx, file) {
  const store = containerStores(ctx).find((s) => path.resolve(s.list) === path.resolve(file));
  return store ? path.resolve(store.live) : null;
}

// ---- protobuf: only the wire format, only the fields named below ----

// Calls onField(number, value) for each field of `buf`: a Buffer for a length-delimited field, a number for a
// varint. Throws on a malformed buffer, so a value that is not protobuf never turns into half a message.
function eachField(buf, onField) {
  let at = 0;
  const varint = function () {
    let value = 0;
    for (let shift = 0; shift < 70; shift += 7) {
      if (at >= buf.length) throw new Error('truncated protobuf');
      const byte = buf[at++];
      value += (byte & 0x7f) * Math.pow(2, shift);
      if (!(byte & 0x80)) return value;
    }
    throw new Error('bad protobuf varint');
  };
  while (at < buf.length) {
    const key = varint();
    const wire = key % 8;
    const number = Math.floor(key / 8);
    if (!number) throw new Error('bad protobuf field');
    if (wire === 0) onField(number, varint());
    else if (wire === 1 || wire === 5) {
      at += wire === 1 ? 8 : 4;
      if (at > buf.length) throw new Error('truncated protobuf');
    } else if (wire === 2) {
      const len = varint();
      if (len > buf.length - at) throw new Error('truncated protobuf');
      onField(number, buf.subarray(at, at + len));
      at += len;
    } else throw new Error('unsupported protobuf wire type');
  }
}

// The last length-delimited field along `numbers` (field 2, then its field 1, …), or null.
function dig(buf, numbers) {
  let cur = buf;
  for (const want of numbers) {
    let found = null;
    eachField(cur, (n, v) => {
      if (n === want && Buffer.isBuffer(v)) found = v;
    });
    if (!found) return null;
    cur = found;
  }
  return cur;
}

const utf8 = (b) => (b ? b.toString('utf8').trim() : '');

// ToolCall.tool, by its field number in the oneof.
const TOOL_NAMES = {
  2: 'run_shell_command',
  3: 'search_codebase',
  5: 'read_files',
  6: 'apply_file_diffs',
  9: 'grep',
  10: 'file_glob',
  11: 'read_mcp_resource',
  12: 'call_mcp_tool',
  13: 'write_to_long_running_shell_command',
  15: 'file_glob',
  19: 'subagent',
  20: 'read_documents',
  21: 'edit_documents',
  22: 'create_documents',
  23: 'read_shell_command_output',
  24: 'use_computer',
  26: 'read_skill',
  35: 'run_agents',
};

// Message: user_query = 2 { query = 1, context = 2 { directory = 1 { pwd = 1 } } }, agent_output = 3 { text = 1 },
// tool_call = 4, timestamp = 14 { seconds = 1 }. Results, reasoning, server events and the rest carry no words of
// the two sides.
function decodeMessage(buf) {
  const out = { role: null, text: '', tools: [], ts: null, cwd: null };
  eachField(buf, (n, v) => {
    if (n === 14 && Buffer.isBuffer(v)) {
      eachField(v, (k, s) => {
        if (k === 1 && typeof s === 'number' && s > 0 && s < 1e11) out.ts = new Date(s * 1000).toISOString();
      });
    } else if (n === 2 && Buffer.isBuffer(v)) {
      out.role = 'user';
      out.text = utf8(dig(v, [1]));
      out.cwd = utf8(dig(v, [2, 1, 1])) || null;
    } else if (n === 3 && Buffer.isBuffer(v)) {
      out.role = 'assistant';
      out.text = utf8(dig(v, [1]));
    } else if (n === 4 && Buffer.isBuffer(v)) {
      out.role = 'assistant';
      eachField(v, (k) => {
        if (TOOL_NAMES[k]) out.tools.push(TOOL_NAMES[k]);
      });
    }
  });
  return out.role && (out.text || out.tools.length) ? out : null;
}

// Task: description = 2, dependencies = 3 { parent_task_id = 1 }, messages = 5.
function decodeTask(buf) {
  const out = { title: '', child: false, messages: [] };
  eachField(buf, (n, v) => {
    if (!Buffer.isBuffer(v)) return;
    if (n === 2) out.title = utf8(v);
    else if (n === 3) out.child = !!utf8(dig(v, [1]));
    else if (n === 5) {
      const m = decodeMessage(v);
      if (m) out.messages.push(m);
    }
  });
  return out;
}

// ---- the store ----

// Warp writes UTC without a zone: `2026-12-24 13:05:00.123456`.
function toIso(v) {
  if (typeof v !== 'string' || !v.trim()) return null;
  let s = v
    .trim()
    .replace(' ', 'T')
    .replace(/(\.\d{3})\d+/, '$1');
  if (!/(?:Z|[+-]\d\d:?\d\d)$/i.test(s)) s += 'Z';
  const t = Date.parse(s);
  return isNaN(t) ? null : new Date(t).toISOString();
}

function parseJson(v) {
  try {
    return JSON.parse(Buffer.isBuffer(v) ? v.toString('utf8') : String(v));
  } catch {
    return null;
  }
}

// The rows of `table` as objects with the columns in `need`; false when the table or a column is missing.
// `onBroken(id)` gets a row that is cut off, too large or malformed: the first column of `need`, null if that is
// lost too.
function rows(handle, budget, table, need, onRow, onBroken) {
  const meta = sq.tableMeta(handle.view, handle.cx, table);
  if (!meta) return false;
  const cols = need.map((c) => meta.columns.indexOf(c));
  if (cols.some((i) => i < 0)) return false;
  sq.walkCells(handle.view, handle.cx, meta.root, (size, start) => {
    if (budget.over || ++budget.rows > MAX_ROWS || (budget.bytes += size) > MAX_BYTES) {
      budget.over = true;
      return;
    }
    const payload = sq.readCellPayload(handle.view, handle.cx, size, start);
    const rec = payload.length === size ? sq.peekColumns(payload, Infinity) : null;
    if (!rec) {
      const onPage = handle.view.read(start, sq.onPagePayloadBytes(size, handle.cx.usable));
      const lead = sq.peekColumns(onPage, cols[0] + 1);
      onBroken(lead && lead[cols[0]] != null ? String(lead[cols[0]]) : null);
      return;
    }
    const row = {};
    need.forEach((c, i) => (row[c] = rec[cols[i]]));
    onRow(row);
  });
  return true;
}

function sizeOf(file) {
  try {
    const st = fs.statSync(file);
    return st.isFile() ? { mtimeMs: st.mtimeMs, size: st.size } : null;
  } catch {
    return null;
  }
}

// { sessions: Map(id -> chat), reason, warning }, cached until the file or its `-wal` changes.
function readStore(file) {
  const st = sizeOf(file);
  if (!st) throw new Error('no Warp database at ' + file);
  if (CONTAINER.test(fs.realpathSync(file))) throw new Error('no scan opens a file in an app container: ' + file);
  const wal = sizeOf(file + '-wal');
  const hasWal = !!(wal && wal.size > 0);
  const key = [path.resolve(file), st.mtimeMs, st.size, wal && wal.mtimeMs, wal && wal.size].join('|');
  if (cache.has(key)) return cache.get(key);
  const out = readConversations(sq.openFile(file, { walFile: hasWal ? file + '-wal' : null }));
  if (out.logUnread) out.warning = 'the newest Warp writes (-wal) could not be read; quit Warp once and index again';
  else if (out.lost) out.warning = lostText(out.lost);
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, out);
  return out;
}

const lostText = (n) => n + ' Warp conversation(s) hold no task that could be read';

// The conversations in an open database, which it closes. `lost` counts those that could not be read, `strayRows` the
// unreadable rows that do not say whose they are; `logUnread` says that there is a `-wal` and none of it could be read.
function readConversations(handle) {
  const out = { sessions: new Map(), reason: null, warning: null, lost: 0, strayRows: 0, logUnread: false };
  try {
    out.logUnread = handle.walPages === 0 && handle.walBytes > 32;
    const budget = { rows: 0, bytes: 0, over: false };
    const convs = new Map();
    const mark = (flag) => (id) => {
      if (id === null) out.strayRows++;
      else if (convs.has(id)) convs.get(id)[flag] = true;
    };
    const known = rows(
      handle,
      budget,
      'agent_conversations',
      ['conversation_id', 'conversation_data', 'last_modified_at'],
      (r) => {
        const id = r.conversation_id == null ? '' : String(r.conversation_id);
        if (!id) return;
        const data = parseJson(r.conversation_data) || {};
        convs.set(id, { data: data, updatedAt: toIso(r.last_modified_at), tasks: [], queries: [] });
      },
      // Without its row nobody knows whether it is a sub-agent's, so it is not read at all.
      (id) => {
        if (id === null) out.strayRows++;
        else convs.set(id, { data: {}, tasks: [], queries: [], unknown: true });
      },
    );
    if (!known) {
      out.reason = 'unexpected Warp database layout';
      return out;
    }
    const onTask = (r) => {
      const conv = convs.get(String(r.conversation_id));
      if (!conv || r.task == null) return;
      try {
        conv.tasks.push(decodeTask(Buffer.isBuffer(r.task) ? r.task : Buffer.from(String(r.task), 'latin1')));
      } catch {
        conv.damaged = true; // or newer than this reader: the prompts in ai_queries still stand in for it
      }
    };
    // Another layout: the answers are somewhere this reader does not know.
    if (!rows(handle, budget, 'agent_tasks', ['conversation_id', 'task'], onTask, mark('damaged')))
      convs.forEach((conv) => (conv.damaged = true));
    const onQuery = (r) => {
      const conv = convs.get(String(r.conversation_id));
      if (!conv) return;
      const input = parseJson(r.input);
      const text = (Array.isArray(input) ? input : [])
        .map((i) => (i && i.Query && typeof i.Query.text === 'string' ? i.Query.text.trim() : ''))
        .filter(Boolean)
        .join('\n');
      const cwd = typeof r.working_directory === 'string' && r.working_directory.trim() ? r.working_directory : null;
      if (text) conv.queries.push({ role: 'user', text: text, tools: [], ts: toIso(r.start_ts), cwd: cwd });
    };
    const queryColumns = ['conversation_id', 'start_ts', 'input', 'working_directory'];
    rows(handle, budget, 'ai_queries', queryColumns, onQuery, mark('promptLost'));
    if (budget.over) {
      out.reason = 'the Warp database is past the read budget';
      return out;
    }
    convs.forEach((conv, id) => {
      if (conv.unknown) {
        out.lost++;
        return;
      }
      // A child task is a sub-agent working for the root task; its turns are never the person's chat, also when the
      // root task cannot be read. Then the prompts stand in for it.
      const use = conv.tasks.filter((t) => !t.child);
      let messages = [].concat(...use.map((t) => t.messages));
      if (!messages.length) {
        messages = conv.queries.slice().sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')));
        if (conv.promptLost) conv.damaged = true;
      }
      if (!messages.length) {
        if (conv.tasks.length || conv.damaged) out.lost++;
        return;
      }
      const at = messages.map((m) => m.ts).filter(Boolean);
      const cwds = messages.concat(conv.queries).map((m) => m.cwd);
      const parent = conv.data.parent_conversation_id || conv.data.parent_agent_id;
      out.sessions.set(id, {
        sessionId: id,
        title: use.map((t) => t.title).find(Boolean) || null,
        cwd: cwds.find(Boolean) || null,
        parentId: typeof parent === 'string' && parent ? parent : null,
        // Both sides are here, and not just the prompts of a chat whose tasks hold no words or could not be read.
        whole: use.some((t) => t.messages.length) && !conv.damaged,
        // The id Warp's cloud knows this conversation by, once it has been there.
        serverId: typeof conv.data.server_conversation_token === 'string' ? conv.data.server_conversation_token : null,
        // A row of it could not be read, so words may be missing.
        partial: !!conv.damaged,
        createdAt: at[0] || conv.updatedAt,
        updatedAt: conv.updatedAt || at[at.length - 1] || null,
        messages: messages.map((m) => ({ role: m.role, text: m.text, tools: m.tools, ts: m.ts })),
        size: messages.reduce((n, m) => n + Buffer.byteLength(m.text), 0),
      });
    });
    return out;
  } finally {
    handle.close();
  }
}

// ---- keyflip's own copies of the chats ----
// One file per chat: the chat without its messages on the first line, then one message per line.

function chatFile(dir, id) {
  return path.join(dir, crypto.createHash('sha256').update(String(id)).digest('hex').slice(0, 32) + '.jsonl');
}

function chatText(chat) {
  const head = Object.assign({ warpChat: 1 }, chat, { messages: undefined });
  return (
    [head]
      .concat(chat.messages)
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n'
  );
}

function readChat(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const chat = JSON.parse(lines[0]);
  if (!chat || chat.warpChat !== 1) throw new Error('not a Warp chat kept by keyflip: ' + file);
  chat.messages = lines.slice(1).map((l) => JSON.parse(l));
  return chat;
}

function readChatHead(file) {
  let fd = -1;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(HEAD_BYTES);
    const text = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, HEAD_BYTES, 0));
    if (text.indexOf('\n') === -1) return readChat(file);
    const head = JSON.parse(text.slice(0, text.indexOf('\n')));
    return head && head.warpChat === 1 ? head : null;
  } catch {
    return null;
  } finally {
    if (fd !== -1) fs.closeSync(fd);
  }
}

// [{ file, head }] of one store, `head` null for a file that cannot be read.
function chatFiles(dir) {
  let names;
  try {
    names = fs.readdirSync(dir).filter((n) => /\.jsonl$/.test(n));
  } catch {
    return [];
  }
  return names.map((n) => ({ file: path.join(dir, n), head: readChatHead(path.join(dir, n)) }));
}

// What the last pull wrote down: { warpCopy: 1, chats: [id], leftOut, logUnread }. Null when it cannot be read.
function readList(file) {
  try {
    const list = JSON.parse(fs.readFileSync(file, 'utf8'));
    return list && list.warpCopy === 1 && Array.isArray(list.chats) ? list : null;
  } catch {
    return null;
  }
}

function discoverCopy(out, file, chats, add) {
  const list = readList(file);
  const warn = (reason) => out.warnings.push({ file: file, reason: reason });
  if (!list) warn('the list of the copied Warp chats is unreadable; run `keyflip conv pull --app warp` again');
  else if (list.logUnread) warn('copied without the newest Warp writes (-wal); quit Warp once and copy again');
  else if (list.leftOut) warn(lostText(list.leftOut));
  chatFiles(chats).forEach((c) => {
    if (c.head) add(c.head, c.file);
    else out.skipped.push({ file: c.file, reason: 'unreadable copy of a Warp chat' });
  });
}

// Every conversation of every Warp store: [{ path, sessionId, title, cwd, parentId, mtimeMs, size, chatFile }], with
// what could not be read in `.skipped` and the stores read without a part in `.warnings`. Every chat of a copy has
// the store's list as its `path`, whether Warp still has it or not, so the index and `conv forget` know it as the
// same one; `chatFile` is where its words are.
function discover(ctx) {
  const out = [];
  out.skipped = [];
  out.warnings = [];
  for (const { file, chats } of storePaths(ctx)) {
    const add = (s, from) =>
      out.push({
        path: file,
        sessionId: s.sessionId,
        title: s.title,
        cwd: s.cwd,
        parentId: s.parentId,
        serverId: s.serverId,
        whole: s.whole,
        mtimeMs: Date.parse(s.updatedAt || '') || 0,
        size: s.size,
        chatFile: from,
      });
    if (chats) {
      discoverCopy(out, file, chats, add);
      continue;
    }
    try {
      const store = readStore(file);
      store.sessions.forEach((s) => add(s, null));
      if (store.reason) out.skipped.push({ file: file, reason: store.reason });
      if (store.warning) out.warnings.push({ file: file, reason: store.warning });
    } catch (e) {
      out.skipped.push({ file: file, reason: (e && e.message) || 'unreadable Warp database' });
    }
  }
  return out;
}

function loadChat(src) {
  if (src.chatFile) return readChat(src.chatFile);
  const chat = readStore(src.path).sessions.get(String(src.subId));
  if (!chat) throw new Error('the Warp conversation ' + src.subId + ' is no longer in ' + src.path);
  return chat;
}

export {
  TABLES,
  storePaths,
  containerStores,
  liveOfCopy,
  discover,
  loadChat,
  readStore,
  readConversations,
  chatFile,
  chatText,
  readChatHead,
  chatFiles,
  readList,
  decodeTask,
};
