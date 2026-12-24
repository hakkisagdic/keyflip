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
import fs from 'fs';
import path from 'path';
import _os from 'os';
import * as sq from './sqliteread.js';

const MAX_ROWS = 500000;
const MAX_BYTES = 1024 * 1024 * 1024;
const CACHE_MAX = 4;
const cache = new Map();

function envOf(ctx) {
  if (ctx && ctx.env) return ctx.env;
  if (ctx && ctx.home && ctx.home !== _os.homedir()) return {};
  return process.env;
}

function storePaths(ctx) {
  const home = (ctx && ctx.home) || _os.homedir();
  const env = envOf(ctx);
  const mac = path.join(home, 'Library', 'Group Containers', '2BBY89MBSN.dev.warp', 'Library', 'Application Support');
  const state = env.XDG_STATE_HOME || path.join(home, '.local', 'state');
  const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  return [
    path.join(mac, 'dev.warp.Warp-Stable', 'warp.sqlite'),
    path.join(mac, 'dev.warp.Warp-Preview', 'warp.sqlite'),
    path.join(state, 'warp-terminal', 'warp.sqlite'),
    path.join(state, 'warp-terminal-preview', 'warp.sqlite'),
    path.join(local, 'warp', 'Warp', 'data', 'warp.sqlite'),
  ].filter((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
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

// The rows of `table` as objects with the columns in `need`; null when the table or a column is missing.
function rows(handle, budget, table, need, onRow) {
  const meta = sq.tableMeta(handle.view, handle.cx, table);
  if (!meta) return false;
  const cols = need.map((c) => meta.columns.indexOf(c));
  if (cols.some((i) => i < 0)) return false;
  sq.walkCells(handle.view, handle.cx, meta.root, (size, start) => {
    if (budget.over || ++budget.rows > MAX_ROWS || (budget.bytes += size) > MAX_BYTES) {
      budget.over = true;
      return;
    }
    if (size > sq.MAX_PAYLOAD_BYTES) return;
    const rec = sq.parseRecord(sq.readCellPayload(handle.view, handle.cx, size, start));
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
  const wal = sizeOf(file + '-wal');
  const hasWal = !!(wal && wal.size > 0);
  const key = [path.resolve(file), st.mtimeMs, st.size, wal && wal.mtimeMs, wal && wal.size].join('|');
  if (cache.has(key)) return cache.get(key);
  const out = readConversations(file, hasWal);
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, out);
  return out;
}

function readConversations(file, hasWal) {
  const out = { sessions: new Map(), reason: null, warning: null };
  const handle = sq.openFile(file, { walFile: hasWal ? file + '-wal' : null });
  try {
    if (hasWal && handle.walPages === 0 && handle.walBytes > 32)
      out.warning = 'the newest Warp writes (-wal) could not be read; quit Warp once and index again';
    const budget = { rows: 0, bytes: 0, over: false };
    const convs = new Map();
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
    );
    if (!known) {
      out.reason = 'unexpected Warp database layout';
      return out;
    }
    rows(handle, budget, 'agent_tasks', ['conversation_id', 'task'], (r) => {
      const conv = convs.get(String(r.conversation_id));
      if (!conv || r.task == null) return;
      try {
        conv.tasks.push(decodeTask(Buffer.isBuffer(r.task) ? r.task : Buffer.from(String(r.task), 'latin1')));
      } catch {
        conv.damaged = true; // or newer than this reader: the prompts in ai_queries still stand in for it
      }
    });
    rows(handle, budget, 'ai_queries', ['conversation_id', 'start_ts', 'input', 'working_directory'], (r) => {
      const conv = convs.get(String(r.conversation_id));
      if (!conv) return;
      const input = parseJson(r.input);
      const text = (Array.isArray(input) ? input : [])
        .map((i) => (i && i.Query && typeof i.Query.text === 'string' ? i.Query.text.trim() : ''))
        .filter(Boolean)
        .join('\n');
      const cwd = typeof r.working_directory === 'string' && r.working_directory.trim() ? r.working_directory : null;
      if (text) conv.queries.push({ role: 'user', text: text, tools: [], ts: toIso(r.start_ts), cwd: cwd });
    });
    if (budget.over) {
      out.reason = 'the Warp database is past the read budget';
      return out;
    }
    let lost = 0;
    convs.forEach((conv, id) => {
      // A child task is a sub-agent working for the root task; its turns are never the person's chat, also when the
      // root task cannot be read. Then the prompts stand in for it.
      const use = conv.tasks.filter((t) => !t.child);
      let messages = [].concat(...use.map((t) => t.messages));
      if (!messages.length)
        messages = conv.queries.slice().sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')));
      if (!messages.length) {
        if (conv.tasks.length || conv.damaged) lost++;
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
        createdAt: at[0] || conv.updatedAt,
        updatedAt: conv.updatedAt || at[at.length - 1] || null,
        messages: messages.map((m) => ({ role: m.role, text: m.text, tools: m.tools, ts: m.ts })),
        size: messages.reduce((n, m) => n + Buffer.byteLength(m.text), 0),
      });
    });
    if (lost && !out.warning) out.warning = lost + ' Warp conversation(s) hold no task that could be read';
    return out;
  } finally {
    handle.close();
  }
}

// Every conversation of every Warp store: [{ path, sessionId, title, cwd, parentId, mtimeMs, size }], with the
// stores that could not be read in `.skipped` and the ones read without their newest pages in `.warnings`.
function discover(ctx) {
  const out = [];
  out.skipped = [];
  out.warnings = [];
  for (const file of storePaths(ctx)) {
    let store;
    try {
      store = readStore(file);
    } catch (e) {
      out.skipped.push({ file: file, reason: (e && e.message) || 'unreadable Warp database' });
      continue;
    }
    if (store.reason) out.skipped.push({ file: file, reason: store.reason });
    if (store.warning) out.warnings.push({ file: file, reason: store.warning });
    store.sessions.forEach((s) => {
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
      });
    });
  }
  return out;
}

function loadChat(src) {
  const chat = readStore(src.path).sessions.get(String(src.subId));
  if (!chat) throw new Error('the Warp conversation ' + src.subId + ' is no longer in ' + src.path);
  return chat;
}

export { storePaths, discover, loadChat, readStore, decodeTask };
