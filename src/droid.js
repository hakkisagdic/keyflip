// Read-only reader for Factory's Droid CLI sessions: ~/.factory/sessions/<cwd-slug>/<sessionId>.jsonl.
//
// One JSON record per line:
//   { type:'session_start', id, title, cwd, callingSessionId? }   (first line; callingSessionId marks a sub-agent)
//   { type:'message', id, timestamp, message:{ role, visibility?, content:[
//       {type:'text',text} | {type:'image',source} | {type:'thinking',…}
//     | {type:'tool_use',id,name,input} | {type:'tool_result',…} ] } }
//   todo_state, agent_turn_outcome, compaction_state, session_end   (bookkeeping, no words)
// `visibility: 'llm_only'` is context Droid injected and `'user_only'` a notice of its own; a person typed neither.
// Format cross-checked on 2026-12-24 against three independent open-source readers (codeburn, agentsview,
// sleepytoken). NEEDS-VERIFICATION on a real install. The `<sessionId>.settings.json` beside a session holds only
// token totals and is never opened.
import fs from 'fs';
import path from 'path';
import _os from 'os';
import * as _images from './convimages.js';

const MAX_WALK_ENTRIES = 50000;
const HEAD_BYTES = 64 * 1024;
const SESSION_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.jsonl$/;

function root(ctx) {
  return path.join((ctx && ctx.home) || _os.homedir(), '.factory', 'sessions');
}

function str(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

// The `session_start` record on a file's first line, or null.
function readHeader(file) {
  let fd = -1;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(HEAD_BYTES);
    const n = fs.readSync(fd, buf, 0, HEAD_BYTES, 0);
    const line = buf.toString('utf8', 0, n).split('\n')[0];
    const rec = JSON.parse(line);
    return rec && rec.type === 'session_start' ? rec : null;
  } catch {
    return null;
  } finally {
    if (fd !== -1) fs.closeSync(fd);
  }
}

// Does the file hold words of either side? An empty file, one with only its header, or one with only what Droid put in
// itself is no conversation. Reads up to the first words, however long the lines before them are (a pasted screenshot
// is one line of megabytes), and answers yes when the file cannot be read to them.
function hasMessages(file) {
  let fd = -1;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(16 * HEAD_BYTES);
    let line = [];
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) {
      let from = 0;
      for (let end; (end = buf.subarray(0, n).indexOf(10, from)) !== -1; from = end + 1) {
        line.push(buf.subarray(from, end));
        if (parse(Buffer.concat(line).toString('utf8')).messages.length) return true;
        line = [];
      }
      line.push(Buffer.from(buf.subarray(from, n)));
    }
    return parse(Buffer.concat(line).toString('utf8')).messages.length > 0;
  } catch {
    return true;
  } finally {
    if (fd !== -1) fs.closeSync(fd);
  }
}

// Every session file, sub-agents included: [{ path, sessionId, title, cwd, parentId }].
function discover(ctx) {
  const out = [];
  let left = MAX_WALK_ENTRIES;
  const visit = function (dir, depth) {
    let ents;
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (left-- <= 0) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth > 0) visit(p, depth - 1);
        continue;
      }
      if (!e.isFile() || !SESSION_FILE.test(e.name)) continue;
      const sessionId = e.name.slice(0, -'.jsonl'.length);
      const head = readHeader(p) || {};
      const parent = str(head.callingSessionId);
      out.push({
        path: p,
        sessionId: sessionId,
        title: str(head.title),
        cwd: str(head.cwd),
        parentId: parent && parent !== sessionId ? parent : null,
      });
    }
  };
  visit(root(ctx), 2);
  return out;
}

// `input` is a string or a line reader (a function that calls back once per line).
function parse(input) {
  const out = { title: null, cwd: null, messages: [] };
  const onLine = function (line) {
    if (!line || !line.trim()) return;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      return; // a half-written last line
    }
    if (!rec || typeof rec !== 'object') return;
    if (rec.type === 'session_start') {
      out.title = str(rec.title) || out.title;
      out.cwd = str(rec.cwd) || out.cwd;
      return;
    }
    const msg = rec.type === 'message' && rec.message && typeof rec.message === 'object' ? rec.message : null;
    if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) return;
    if (msg.role === 'user' && (msg.visibility === 'llm_only' || msg.visibility === 'user_only')) return;
    const blocks =
      typeof msg.content === 'string'
        ? [{ type: 'text', text: msg.content }]
        : Array.isArray(msg.content)
          ? msg.content
          : [];
    const text = blocks
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.trim())
      .map((b) => b.text.trim())
      .join('\n');
    const tools =
      msg.role === 'assistant'
        ? [...new Set(blocks.filter((b) => b && b.type === 'tool_use' && str(b.name)).map((b) => b.name))]
        : [];
    // What Droid put into the conversation itself, and what another agent sent (src/cloudchats.js leaves them out).
    const other =
      msg.systemNotice ||
      msg.hookEventName ||
      (msg.role === 'user' && (msg.sender || blocks.some((b) => b && b.type === 'tool_result')));
    const images = _images.fromContent(blocks.filter((b) => b && b.type !== 'text' && b.type !== 'tool_use'));
    if (text || tools.length || images.length)
      out.messages.push({
        role: msg.role,
        text: _images.withLabels(text, images),
        ...(images.length ? { images: images } : {}),
        tools: tools,
        ts: rec.timestamp || null,
        ...(other ? { fromTool: true } : {}),
      });
  };
  if (typeof input === 'function') input(onLine);
  else
    String(input == null ? '' : input)
      .split('\n')
      .forEach(onLine);
  return out;
}

export { root, discover, hasMessages, parse };
