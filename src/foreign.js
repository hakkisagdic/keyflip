// Epic F: read OTHER agents' session logs into keyflip's unified conversation shape (the same
// { messages:[{role,text,tools,ts}], cwd, counts } that src/transcript.js produces for Claude
// Code), so the same export/markdown/HTML rendering works across tools.
//
// Format confidence:
//   - message-event JSONL → HIGH: reuses the tested transcript.parse (Claude Code, Gemini).
//   - Cursor SQLite (`cursorDiskKV`) → the FILE reader (src/sqliteread.js) is verified against
//     real sqlite3 fixtures; the bubble→message MAPPING is best-effort (Cursor's schema is
//     NEEDS-VERIFICATION — confirm against a real install).
//   - generic JSON of messages → tolerant: finds the biggest array of {role, text/content} objects.
//   - Aider `.aider.chat.history.md` → best-effort markdown (`#### ` user, `> ` tool, else assistant).
// Copilot (YAML) is deferred (needs a YAML parser).

import fs from 'fs';
import path from 'path';
import * as _sq from './sqliteread.js';
import _os from 'os';
import * as _yamlread from './yamlread.js';
import * as _walmerge from './walmerge.js';
import * as _transcript from './transcript.js';
import * as _images from './convimages.js';
import { safeCause } from './redact.js';

const MAX_FILE_BYTES = 160 * 1024 * 1024;
const MAX_MESSAGE_CHARS = 200000;
const MAX_MESSAGES = 20000;
const MAX_TEXT_BYTES = 256 * 1024 * 1024;

// Best-effort locations of OTHER agents' session stores (relative to $HOME). Existence-gated,
// so a machine without a given tool simply yields nothing. Paths are NEEDS-VERIFICATION —
// confirm on a real install; adding/fixing one is a one-line change.
// Cursor's own store paths moved to src/cursor.js with it becoming a first-class conversation
// family (one `state.vscdb` is many chats, so it is no longer a file-per-source entry).
const SESSION_SOURCES = [
  // Cursor is NOT listed here any more: one `state.vscdb` holds every chat on the machine, and a
  // file-per-source reading collapsed months of work into one giant conversation. It is a
  // first-class family now (src/cursor.js), one source per composer. `keyflip foreign <path>` on a
  // Cursor DB still works — `detect()` and `parseCursor()` below are untouched.
  {
    tool: 'opencode',
    // log/, snapshot/, tool-output/ and repos/ sit beside the session store and hold no chats.
    dirs: [{ base: '.local/share/opencode', match: /\.jsonl?$/, skipDir: /^(log|snapshot|tool-output|repos)$/ }],
  },
  // Antigravity writes the same `brain/<session>/.system_generated/logs/transcript.jsonl` layout from
  // each of its front ends: the CLI, the ACP agent server, the IDE and the older root folder. All four
  // are read; `antigravity-backup` is a copy of the root folder and stays out (it would list every chat
  // twice). `surface` tells the four apart in `conv list`.
  {
    tool: 'gemini',
    dirs: [
      { base: '.gemini/antigravity-cli', match: /^transcript\.jsonl$/, surface: 'cli' },
      { base: '.gemini/antigravity-acp', match: /^transcript\.jsonl$/, surface: 'acp' },
      { base: '.gemini/antigravity-ide', match: /^transcript\.jsonl$/, surface: 'ide' },
      { base: '.gemini/antigravity', match: /^transcript\.jsonl$/, surface: 'app' },
    ],
  },
  { tool: 'copilot', dirs: [{ base: '.copilot/session-state', match: /^events\.jsonl$/ }] },
  { tool: 'grok', dirs: [{ base: '.grok/sessions', match: /^chat_history\.jsonl$/ }] },
  // Qoder CLI keeps Claude-Code-shaped transcripts at ~/.qoder/projects/<key>/<sessionId>.jsonl
  // (verified against a real install, 2026-10). `subagents` stays skipped here so `foreign.discover`
  // never lists sub-agent transcripts twice — Qoder sub-agents are read by `qoderSubagentSources` in
  // `src/conversations.js`, while `memory/` holds non-conversation notes.
  { tool: 'qoder', dirs: [{ base: '.qoder/projects', match: /\.jsonl$/, skipDir: /^(subagents|memory)$/ }] },
  // Command Code (`cmd`, npm `command-code`) keeps one directory per project slug under
  // ~/.commandcode/projects/. `<sessionId>.jsonl` is the chat, `<sessionId>.meta.json` its title
  // (not matched) and `<sessionId>.checkpoints.jsonl` internal snapshots (skipped). Verified
  // against command-code@1.81.0, 2026-10.
  {
    tool: 'command-code',
    dirs: [{ base: '.commandcode/projects', match: /\.jsonl$/, skipFile: /\.checkpoints\.jsonl$/ }],
  },
  // Windsurf (Codeium) + Kiro (AWS) are VS Code forks; their Cascade/chat transcripts live in an
  // app-specific globalStorage SQLite (NOT the `cursorDiskKV` schema parseCursor reads) whose table
  // layout is undocumented. Listing them here without a verified parser would surface files
  // discover() can't normalize, so they are deferred until the on-disk format is confirmed on
  // real hardware. Their portable MEMORY/config IS already carried (agents.js) and they are
  // EXPORT (handoff continue-prompt) targets. NEEDS-VERIFICATION — likely locations:
  //   windsurf: ~/Library/Application Support/Windsurf/User/{globalStorage,workspaceStorage}/**/state.vscdb
  //   kiro:     ~/Library/Application Support/Kiro/User/{globalStorage,workspaceStorage}/**/state.vscdb
];
// Files that live beside a session store but are NOT sessions — login material above all. A tool's
// data dir is matched by extension, so without this `auth.json` is listed as a "session" and
// `keyflip foreign <path>` is one paste away from rendering a credential as a chat.
const NOT_A_SESSION = /^(auth|accounts?|credentials?|tokens?|secrets?|oauth[\w-]*|config|settings)\.jsonl?$/i;
// Per-source cap, so one tool with thousands of files cannot starve the ones listed after it.
const PER_SOURCE_BUDGET = 25000;

function walkFind(dir, matchRe, budget, out, skipDirRe, skipFileRe) {
  if (budget.left <= 0) return;
  let ents;
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return;
  }
  for (let i = 0; i < ents.length && budget.left > 0; i++) {
    const name = ents[i].name;
    const p = path.join(dir, name);
    if (ents[i].isDirectory()) {
      if (!skipDirRe || !skipDirRe.test(name)) walkFind(p, matchRe, budget, out, skipDirRe, skipFileRe);
    } else if (
      ents[i].isFile() &&
      matchRe.test(name) &&
      !(skipFileRe && skipFileRe.test(name)) &&
      !NOT_A_SESSION.test(name)
    ) {
      out.push(p);
      budget.left--;
    }
  }
}
// Discover foreign session files present on this machine → [{ tool, path, mtime }], newest first.
function discover(ctx) {
  const home = (ctx && ctx.home) || _os.homedir();
  const out = [];
  const add = function (tool, p, surface) {
    try {
      const st = fs.statSync(p);
      const row = { tool: tool, path: p, mtime: st.mtime.toISOString() };
      if (surface) row.surface = surface;
      out.push(row);
    } catch (e) {
      /* vanished */
    }
  };
  SESSION_SOURCES.forEach(function (src) {
    (src.files || []).forEach(function (f) {
      const p = path.join(home, f);
      try {
        if (fs.statSync(p).isFile()) add(src.tool, p);
      } catch (e) {
        /* absent */
      }
    });
    const budget = { left: PER_SOURCE_BUDGET };
    (src.dirs || []).forEach(function (d) {
      const found = [];
      walkFind(path.join(home, d.base), d.match, budget, found, d.skipDir, d.skipFile);
      found.forEach(function (p) {
        add(src.tool, p, d.surface);
      });
    });
  });
  // Newest first: the list is long and callers show only its head, so recency has to decide
  // what is visible — not the order tools happen to be declared in.
  out.sort(function (a, b) {
    return b.mtime < a.mtime ? -1 : b.mtime > a.mtime ? 1 : 0;
  });
  return out;
}

function countsOf(m) {
  return {
    messages: m.length,
    user: m.filter(function (x) {
      return x.role === 'user';
    }).length,
    assistant: m.filter(function (x) {
      return x.role === 'assistant';
    }).length,
  };
}
function dedupe(a) {
  const seen = {};
  return (a || []).filter(function (x) {
    if (!x || seen[x]) return false;
    seen[x] = 1;
    return true;
  });
}
function asBuffer(input) {
  return Buffer.isBuffer(input) ? input : Buffer.from(String(input == null ? '' : input), 'utf8');
}
function eachLine(input, fn) {
  if (typeof input === 'function') {
    input(fn);
    return;
  }
  String(input == null ? '' : input)
    .split('\n')
    .forEach(fn);
}

function extractTextBlocks(content, maxChars) {
  if (typeof content === 'string') {
    const t = content.trim();
    return t.length > maxChars ? _transcript.cutText(t, maxChars) : t;
  }
  if (!Array.isArray(content)) return '';
  let out = '';
  for (let i = 0; i < content.length && out.length < maxChars; i++) {
    const b = content[i];
    if (!b || b.type !== 'text' || typeof b.text !== 'string' || !b.text.trim()) continue;
    const piece = (out ? '\n' : '') + b.text.trim();
    const room = maxChars - out.length;
    out += piece.length > room ? _transcript.cutText(piece, room) : piece;
  }
  return out.trim();
}
function pushBoundedTurn(state, role, text, tools, ts, images) {
  if (state.messages.length >= MAX_MESSAGES || state.textBytes >= MAX_TEXT_BYTES) return false;
  const cleanTools = dedupe(tools);
  const t =
    text.length > MAX_MESSAGE_CHARS ? _images.keepLabels(_transcript.cutText(text, MAX_MESSAGE_CHARS), text) : text;
  if (!t && !cleanTools.length) return false;
  const addBytes = Buffer.byteLength(t, 'utf8');
  if (state.textBytes + addBytes > MAX_TEXT_BYTES && state.messages.length > 0) {
    state.textBytes = MAX_TEXT_BYTES;
    return false;
  }
  state.textBytes += addBytes;
  const item = { role: role, text: t, tools: cleanTools, ts: ts || null };
  if (images && images.length) item.images = images;
  state.messages.push(item);
  return true;
}

// Detect the source format from filename + a header sniff (works on a Buffer or string).
function detect(filePath, input) {
  const buf = asBuffer(input);
  if (buf.length >= 16 && buf.toString('latin1', 0, 15) === 'SQLite format 3') return 'cursor';
  const p = String(filePath || '').toLowerCase();
  const head = buf.toString('utf8', 0, 2000);
  if (/\.aider\.chat\.history\.md$/.test(p) || /^#\s*aider chat started/m.test(head)) return 'aider';
  const firstLine = (
    head.split('\n').find(function (l) {
      return l.trim();
    }) || ''
  ).trim();
  let firstObj = null;
  if (firstLine[0] === '{') {
    try {
      const o = JSON.parse(firstLine);
      if (o && typeof o === 'object') firstObj = o;
    } catch (e) {
      /* maybe a partial line or whole-file JSON */
    }
  }
  // Command Code: must be checked before the `.jsonl` shorthand, which would otherwise hand it to
  // the Claude-Code message-event parser. Two live shapes:
  //   v1  {sessionId, role, content:[…]}          (v1 sessions start with a user turn)
  //   v3  {type:'session', version, id, cwd}      (so a v3 file's first line has no role)
  if (firstObj) {
    if (firstObj.sessionId && firstObj.role && Array.isArray(firstObj.content)) return 'commandcode';
    if (firstObj.type === 'session' && firstObj.id && typeof firstObj.version === 'number') return 'commandcode';
  }
  if (
    /(?:^|[/\\])events\.jsonl$/.test(p) ||
    (firstObj &&
      typeof firstObj.type === 'string' &&
      /^(session\.start|user\.message|assistant\.message|assistant\.turn_start)$/.test(firstObj.type) &&
      firstObj.data &&
      typeof firstObj.data === 'object')
  ) {
    return 'copilot-events';
  }
  if (
    /(?:^|[/\\])chat_history\.jsonl$/.test(p) ||
    (firstObj &&
      (firstObj.type === 'system' || firstObj.type === 'user' || firstObj.type === 'assistant') &&
      !firstObj.message &&
      firstObj.content !== undefined &&
      !firstObj.sessionId)
  ) {
    return 'grok';
  }
  if (/\.jsonl$/.test(p)) return 'jsonl';
  if (firstLine[0] === '{') {
    if (firstObj && (firstObj.message || firstObj.type || firstObj.role)) return 'jsonl';
    // a whole-file JSON document (opencode / generic)?
    try {
      JSON.parse(head.length < 2000 ? buf.toString('utf8') : head);
      return 'json';
    } catch (e) {
      /* not a small json */
    }
    if (/"(messages|parts|conversation)"\s*:/.test(head)) return 'json';
  }
  if (firstLine[0] === '[') return 'json';
  if (/\.ya?ml$/.test(p) || /workspace\.yaml$/.test(p)) return 'yaml';
  if (/\.md$/.test(p) && /^####\s/m.test(head)) return 'aider';
  return null;
}

// Aider markdown chat history → unified shape.
function parseAider(text) {
  const messages = [];
  let textBytes = 0;
  let cur = null;
  const pushMsg = function (role, rawText, tools) {
    if (messages.length >= MAX_MESSAGES || textBytes >= MAX_TEXT_BYTES) return;
    const t = _transcript.cutText(String(rawText || '').trim(), MAX_MESSAGE_CHARS);
    if (!t && !(tools && tools.length)) return;
    const addBytes = Buffer.byteLength(t, 'utf8');
    if (textBytes + addBytes > MAX_TEXT_BYTES && messages.length > 0) {
      textBytes = MAX_TEXT_BYTES;
      return;
    }
    textBytes += addBytes;
    messages.push({ role: role, text: t, tools: tools || [], ts: null });
  };
  const flush = function () {
    if (cur && cur.text.trim()) pushMsg('assistant', cur.text, dedupe(cur.tools));
    cur = null;
  };
  eachLine(text, function (line) {
    if (messages.length >= MAX_MESSAGES || textBytes >= MAX_TEXT_BYTES) return;
    if (/^####\s/.test(line)) {
      flush();
      pushMsg('user', line.replace(/^####\s+/, ''), []);
      cur = { text: '', tools: [] };
      return;
    }
    if (/^#\s*aider chat started/i.test(line)) {
      flush();
      return;
    }
    if (/^>\s?/.test(line)) {
      if (cur) {
        const s = line.replace(/^>\s?/, '');
        if (/^Applied edit/i.test(s)) cur.tools.push('edit');
        else if (/^Commit/i.test(s)) cur.tools.push('commit');
        else if (/^(Added|Removed)\b/i.test(s)) cur.tools.push('files');
        else if (/^Running\b/i.test(s)) cur.tools.push('run');
      }
      return;
    }
    if (!cur) cur = { text: '', tools: [] };
    if (cur.text.length < MAX_MESSAGE_CHARS) {
      const piece = (cur.text ? '\n' : '') + line;
      const room = MAX_MESSAGE_CHARS - cur.text.length;
      cur.text += piece.length > room ? _transcript.cutText(piece, room) : piece;
    }
  });
  flush();
  const msgs = messages.filter(function (m) {
    return m.text || m.tools.length;
  });
  return { messages: msgs, cwd: null, counts: countsOf(msgs) };
}

// Command Code (`~/.commandcode/projects/<slug>/<sessionId>.jsonl`) writes one JSON event per
// line in TWO shapes, and both are live on 2026-10 installs:
//   v1  { id, timestamp, sessionId, parentId, role: 'user'|'assistant'|'tool',
//         content: [ {type:'text',text} | {type:'reasoning',text}
//                  | {type:'tool-call',toolName,input} | {type:'tool-result',output} ] }
//   v3  { type:'session', id, timestamp, cwd } then
//       { type:'message', timestamp, message: { role, content: [
//           {type:'text',text} | {type:'thinking',thinking} | {type:'image',source}
//         | {type:'tool_use',id,name,input} | {type:'tool_result',tool_use_id,content} ] } }
//       (plus a `compaction` bookkeeping record).
// Only real turns are kept: thinking/reasoning is internal, tool results are payloads, and a tool
// CALL becomes a name in `tools` on the assistant message it belongs to. v3 carries cwd.
function parseCommandCode(text) {
  const messages = [];
  let textBytes = 0;
  let sessionId = null;
  let cwd = null;
  eachLine(text, function (line) {
    if (!line || !line.trim()) return;
    if (messages.length >= MAX_MESSAGES || textBytes >= MAX_TEXT_BYTES) return;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (e) {
      return;
    }
    if (!rec || typeof rec !== 'object') return;
    if (rec.type === 'session') {
      if (rec.id) sessionId = String(rec.id);
      if (!cwd && typeof rec.cwd === 'string' && rec.cwd.trim()) cwd = rec.cwd.trim();
      return;
    }
    const msg = rec.type === 'message' && rec.message && typeof rec.message === 'object' ? rec.message : rec;
    if (rec.sessionId) sessionId = String(rec.sessionId);
    const role = msg.role;
    const blocks = Array.isArray(msg.content) ? msg.content : [];
    const ts = rec.timestamp || null;
    const textOfBlocks = function (type) {
      let out = '';
      for (let i = 0; i < blocks.length && out.length < MAX_MESSAGE_CHARS; i++) {
        const b = blocks[i];
        if (!b || b.type !== type || typeof b.text !== 'string' || !b.text.trim()) continue;
        const piece = (out ? '\n' : '') + b.text.trim();
        const room = MAX_MESSAGE_CHARS - out.length;
        out += piece.length > room ? _transcript.cutText(piece, room) : piece;
      }
      return out.trim();
    };
    if (role === 'user') {
      // A pasted image is part of what the user said: its label (never its bytes) joins the text.
      const imgs = _images.fromContent(
        blocks.filter(function (b) {
          return b && b.type !== 'text' && !/^tool/.test(String(b.type));
        }),
      );
      const t = _images.withLabels(textOfBlocks('text'), imgs);
      if (t) {
        const addBytes = Buffer.byteLength(t, 'utf8');
        if (textBytes + addBytes > MAX_TEXT_BYTES && messages.length > 0) {
          textBytes = MAX_TEXT_BYTES;
          return;
        }
        textBytes += addBytes;
        const item = { role: 'user', text: t, tools: [], ts: ts };
        if (imgs.length) item.images = imgs;
        messages.push(item);
      }
      return;
    }
    if (role === 'assistant') {
      const t = textOfBlocks('text');
      const tools = dedupe(
        blocks
          .filter(function (b) {
            return b && (b.type === 'tool-call' || b.type === 'tool_use');
          })
          .map(function (b) {
            return b.toolName || b.name || '';
          })
          .filter(Boolean),
      );
      if (t || tools.length) {
        const addBytes = Buffer.byteLength(t, 'utf8');
        if (textBytes + addBytes > MAX_TEXT_BYTES && messages.length > 0) {
          textBytes = MAX_TEXT_BYTES;
          return;
        }
        textBytes += addBytes;
        messages.push({ role: 'assistant', text: t, tools: tools, ts: ts });
      }
    }
    // role 'tool' / tool_result rows, thinking and compaction are payloads, not turns.
  });
  const msgs = messages.filter(function (m) {
    return m.text || m.tools.length;
  });
  return { messages: msgs, cwd: cwd, counts: countsOf(msgs), sessionId: sessionId };
}

// Copilot CLI (`~/.copilot/session-state/<id>/events.jsonl`) writes typed event envelopes:
//   session.start     -> data.sessionId, data.startTime, data.context.cwd (or data.cwd)
//   user.message      -> data.content (string | [{type:'text',text}]; transformedContent ignored)
//   assistant.message -> data.content + data.toolRequests[].name (reasoningBlocks/Opaque ignored)
//   tool.execution_*, system.message, instruction.update, skill.*, session.usage_record are skipped.
// A message's `attachments` name a file of yours or carry a pasted picture; one that the CLI saved in the session's own
// folder (`sessionDir`) is read from there. The CLI can also put the bytes into a `session.binary_asset` record and leave
// its id (fields as in @github/copilot-sdk 1.0.34); the file is then read again for those, which is what `assets` is.
function parseCopilotEvents(text, sessionDir, assets) {
  let wantAssets = false;
  const state = { messages: [], textBytes: 0 };
  let sessionId = null;
  let cwd = null;
  let createdAt = null;
  let updatedAt = null;
  eachLine(text, function (line) {
    if (!line || !line.trim()) return;
    if (state.messages.length >= MAX_MESSAGES || state.textBytes >= MAX_TEXT_BYTES) return;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (e) {
      return;
    }
    if (!rec || typeof rec !== 'object' || typeof rec.type !== 'string') return;
    const d = rec.data && typeof rec.data === 'object' ? rec.data : null;
    if (!d) return;
    const ts = typeof rec.timestamp === 'string' && rec.timestamp ? rec.timestamp : null;
    if (ts) updatedAt = ts;
    if (rec.type === 'session.start') {
      if (d.sessionId) sessionId = String(d.sessionId);
      if (!createdAt && (typeof d.startTime === 'string' || ts)) createdAt = d.startTime || ts;
      const ctxCwd = (d.context && d.context.cwd) || d.cwd;
      if (!cwd && typeof ctxCwd === 'string' && ctxCwd.trim()) cwd = ctxCwd.trim();
      return;
    }
    if (rec.type === 'user.message') {
      const t = extractTextBlocks(d.content, MAX_MESSAGE_CHARS);
      // The lines that were selected in a file are what the person sent, not the whole file.
      const files = (Array.isArray(d.attachments) ? d.attachments : [])
        .filter((a) => a && a.type !== 'directory')
        .map((a) =>
          a.type === 'selection' && typeof a.text === 'string' && a.text
            ? {
                name: a.displayName || path.basename(String(a.filePath || 'selection')),
                mimeType: 'text/plain',
                data: Buffer.from(a.text, 'utf8'),
              }
            : a.type === 'selection'
              ? { name: a.displayName || a.filePath }
              : a,
        );
      if (!assets && files.some((a) => a.assetId && !a.data)) wantAssets = true;
      const withBytes = files
        .map((a) => (assets && assets.get(a.assetId)) || {})
        .map((b, i) => ({ ...files[i], ...b }));
      const imgs = _images
        .fromContent(d.content)
        .concat(_images.attached(withBytes, { roots: sessionDir ? [sessionDir] : [], said: t }));
      if (t || imgs.length) pushBoundedTurn(state, 'user', _images.withLabels(t, imgs), [], ts, imgs);
      return;
    }
    if (rec.type === 'assistant.message') {
      const t = extractTextBlocks(d.content, MAX_MESSAGE_CHARS);
      const tools = Array.isArray(d.toolRequests)
        ? d.toolRequests
            .map(function (r) {
              return r && (r.name || (r.function && r.function.name)) ? String(r.name || r.function.name) : '';
            })
            .filter(Boolean)
        : [];
      if (t || tools.length) pushBoundedTurn(state, 'assistant', t, tools, ts);
    }
  });
  if (wantAssets) {
    const found = new Map();
    eachLine(text, function (line) {
      if (!line || line.indexOf('session.binary_asset') === -1) return;
      try {
        const rec = JSON.parse(line);
        if (rec.type === 'session.binary_asset' && rec.data && typeof rec.data.data === 'string')
          found.set(rec.data.assetId, { data: rec.data.data, mimeType: rec.data.mimeType });
      } catch {
        /* a torn line */
      }
    });
    if (found.size) return parseCopilotEvents(text, sessionDir, found);
  }
  if (!createdAt && state.messages.length) createdAt = state.messages[0].ts;
  if (!updatedAt && state.messages.length) updatedAt = state.messages[state.messages.length - 1].ts;
  return {
    messages: state.messages,
    cwd: cwd,
    counts: countsOf(state.messages),
    sessionId: sessionId,
    createdAt: createdAt,
    updatedAt: updatedAt,
  };
}

// Grok CLI (`~/.grok/sessions/<url-encoded-cwd>/<session>/chat_history.jsonl`):
//   { type: 'user'|'assistant'|'system'|'reasoning'|'tool_result'|'tool', content, tool_calls?, synthetic_reason? }
// Host-injected reminders (`synthetic_reason`), system prompts, reasoning, and tool outputs are excluded.
function parseGrokChat(text) {
  const state = { messages: [], textBytes: 0 };
  eachLine(text, function (line) {
    if (!line || !line.trim()) return;
    if (state.messages.length >= MAX_MESSAGES || state.textBytes >= MAX_TEXT_BYTES) return;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (e) {
      return;
    }
    if (!rec || typeof rec !== 'object') return;
    if (rec.synthetic_reason) return;
    const ts = rec.timestamp || rec.created_at || null;
    if (rec.type === 'user') {
      const t = extractTextBlocks(rec.content, MAX_MESSAGE_CHARS);
      const imgs = _images.fromContent(rec.content);
      if (t || imgs.length) pushBoundedTurn(state, 'user', _images.withLabels(t, imgs), [], ts, imgs);
      return;
    }
    if (rec.type === 'assistant') {
      const t = extractTextBlocks(rec.content, MAX_MESSAGE_CHARS);
      const tools = Array.isArray(rec.tool_calls)
        ? rec.tool_calls
            .map(function (c) {
              return c && (c.name || (c.function && c.function.name)) ? String(c.name || c.function.name) : '';
            })
            .filter(Boolean)
        : [];
      if (t || tools.length) pushBoundedTurn(state, 'assistant', t, tools, ts);
    }
  });
  return { messages: state.messages, cwd: null, counts: countsOf(state.messages) };
}

// Cursor SQLite (`cursorDiskKV`): bubbles are `bubbleId:<composer>:<id>` JSON rows; the composer
// row may carry the order. Best-effort mapping over the verified SQLite reader.
function textOf(j) {
  if (!j || typeof j !== 'object') return '';
  if (typeof j.text === 'string' && j.text.trim()) return j.text.trim();
  if (typeof j.content === 'string' && j.content.trim()) return j.content.trim();
  if (Array.isArray(j.content)) {
    const t = j.content
      .filter(function (b) {
        return b && b.type === 'text' && b.text;
      })
      .map(function (b) {
        return b.text;
      })
      .join('\n');
    if (t.trim()) return t.trim();
  }
  return '';
}
function roleOf(j) {
  if (j && (j.role === 'assistant' || j.role === 'user')) return j.role;
  if (j && (j.type === 2 || j.type === 'ai' || j.isAgentic)) return 'assistant';
  return 'user';
}
// Is this the message of a tool, by the role, the type or the call it names, or by a block in it?
const SPEAKERS =
  /^(?:user|human|person|assistant|ai|bot|model|agent|message|text|chat|prompt|request|response|answer|\d|.*(?:claude|gemini|copilot|gpt|qwen|grok|cursor|codex|kiro).*)$/i;
const isSpeaker = (name) => name.length < 80 && SPEAKERS.test(name);
const TOOLISH = /tool|function|command|exec|shell|result|output|observation/i;
function isToolRecord(j) {
  const names = [j.role, j.type].filter((x) => typeof x === 'string' || typeof x === 'number').map(String);
  if (names.some((x) => TOOLISH.test(x)) || (names.length && !isSpeaker(names[0]))) return true;
  if (j.tool_call_id || j.toolCallId || j.call_id || j.tool_use_id) return true;
  return (
    Array.isArray(j.content) &&
    j.content.some((b) => b && /(?:tool|function).*(?:result|output|response)/i.test(String(b.type)))
  );
}
function parseCursor(buf) {
  const sq = _sq;
  const kv = sq.readKV(buf, 'cursorDiskKV'); // throws if the table is absent
  const bubbles = [];
  const composers = Object.create(null); // keyed by attacker-controlled composer ids
  Object.keys(kv).forEach(function (k) {
    let m = k.match(/^bubbleId:([^:]+):(.+)$/);
    if (m) {
      let j;
      try {
        j = JSON.parse(kv[k]);
      } catch (e) {
        return;
      }
      const text = textOf(j);
      if (text) bubbles.push({ composer: m[1], id: m[2], key: k, role: roleOf(j), text: text });
      return;
    }
    m = k.match(/^composerData:(.+)$/);
    if (m) {
      try {
        composers[m[1]] = JSON.parse(kv[k]);
      } catch (e) {
        /* ignore */
      }
    }
  });
  if (!bubbles.length) return { messages: [], cwd: null, counts: countsOf([]) };
  // pick the composer with the most bubbles; order by its header list if present, else by key
  const byComposer = Object.create(null);
  bubbles.forEach(function (b) {
    (byComposer[b.composer] = byComposer[b.composer] || []).push(b);
  });
  const composer = Object.keys(byComposer).sort(function (a, b) {
    return byComposer[b].length - byComposer[a].length;
  })[0];
  let chosen = byComposer[composer];
  const meta = composers[composer];
  const order = meta && (meta.fullConversationHeadersOnly || meta.conversation || meta.messageIds);
  if (Array.isArray(order) && order.length) {
    const idOf = function (h) {
      return typeof h === 'string' ? h : (h && (h.bubbleId || h.id)) || '';
    };
    const rank = Object.create(null);
    order.forEach(function (h, i) {
      rank[idOf(h)] = i;
    });
    chosen = chosen.slice().sort(function (a, b) {
      const ra = rank[a.id],
        rb = rank[b.id];
      if (ra == null && rb == null) return a.key < b.key ? -1 : 1;
      if (ra == null) return 1;
      if (rb == null) return -1;
      return ra - rb;
    });
  } else {
    chosen = chosen.slice().sort(function (a, b) {
      return a.key < b.key ? -1 : 1;
    });
  }
  const messages = chosen.map(function (b) {
    return { role: b.role, text: b.text, tools: [], ts: null };
  });
  return { messages: messages, cwd: null, counts: countsOf(messages) };
}

// Find the largest array of message-like objects anywhere in a parsed document, and map it to
// the unified shape. Shared by JSON (opencode + others) and YAML (Copilot + others).
function extractMessages(doc) {
  let best = null;
  (function scan(node) {
    if (Array.isArray(node)) {
      const msgish = node.filter(function (x) {
        return (
          x &&
          typeof x === 'object' &&
          (x.role || x.type) &&
          (typeof x.text === 'string' || typeof x.content !== 'undefined' || typeof x.message === 'string')
        );
      });
      if (msgish.length && (!best || msgish.length > best.length)) best = node;
      node.forEach(scan);
    } else if (node && typeof node === 'object') {
      Object.keys(node).forEach(function (k) {
        scan(node[k]);
      });
    }
  })(doc);
  const messages = (best || [])
    .slice(0, MAX_MESSAGES)
    .map(function (x) {
      const raw = typeof x.message === 'string' ? x.message : textOf(x);
      const text = raw.length > MAX_MESSAGE_CHARS ? _transcript.cutText(raw, MAX_MESSAGE_CHARS) : raw;
      const m = { role: roleOf(x), text: text, tools: [], ts: (x && (x.timestamp || x.time)) || null };
      const imgs = Array.isArray(x.content) ? _images.fromContent(x.content) : [];
      if (imgs.length) Object.assign(m, { text: _images.withLabels(text, imgs), images: imgs });
      return isToolRecord(x) ? Object.assign(m, { fromTool: true }) : m;
    })
    .filter(function (m) {
      return m.text;
    });
  return { messages: messages, cwd: (doc && doc.cwd) || null, counts: countsOf(messages) };
}
function parseJson(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    throw new Error('not valid JSON', { cause: safeCause(e) });
  }
  return extractMessages(doc);
}
// Copilot / generic YAML: parse then find the conversation array (best-effort — Copilot's
// session shape is NEEDS-VERIFICATION; the YAML reader itself is fixture-tested).
function parseYaml(text) {
  const doc = _yamlread.parse(text);
  return extractMessages(doc);
}

// Normalize a foreign session (Buffer, string, or line-reader function) into the unified shape. Returns { tool, ... }.
// A SQLite DB in WAL mode keeps recent writes in a sibling `<db>-wal` file that this zero-dep reader
// does NOT replay. If that file exists and is non-empty, the latest chats may be missing — surface a
// warning so the user can quit the app (which checkpoints the WAL into the main DB) and re-run.
function walNote(filePath) {
  try {
    if (!filePath) return null;
    const st = fs.statSync(filePath + '-wal');
    if (st && st.size > 0)
      return (
        'the Cursor DB has an unflushed -wal log (' +
        Math.round(st.size / 1024) +
        ' KB) that this reader cannot replay — the newest chats may be missing. Quit Cursor to checkpoint it, then re-run.'
      );
  } catch (e) {
    /* no -wal sibling — fully checkpointed */
  }
  return null;
}
function readHeadBuf(filePath, maxBytes) {
  let fd = -1;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes || 2048);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n);
  } catch {
    return Buffer.alloc(0);
  } finally {
    if (fd !== -1) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}
function normalize(filePath, input) {
  if (typeof input === 'function') {
    const headBuf = filePath ? readHeadBuf(filePath, 2048) : Buffer.alloc(0);
    const tool = detect(filePath, headBuf);
    if (tool === 'jsonl') return Object.assign({ tool: 'jsonl' }, _transcript.parse(input));
    if (tool === 'commandcode') return Object.assign({ tool: 'command-code' }, parseCommandCode(input));
    if (tool === 'copilot-events') return Object.assign({ tool: 'copilot' }, parseCopilotEvents(input));
    if (tool === 'grok') return Object.assign({ tool: 'grok' }, parseGrokChat(input));
    if (tool === 'aider') return Object.assign({ tool: 'aider' }, parseAider(input));
    // Whole-file formats (cursor SQLite, JSON, YAML) fall back to reading the file buffer,
    // which must enforce the 160 MB whole-file safety cap before allocating.
    if (filePath) {
      const st = fs.statSync(filePath);
      if (st.size > MAX_FILE_BYTES) {
        throw new Error('source is larger than 160 MB (' + Math.round(st.size / (1024 * 1024)) + ' MB)');
      }
      input = fs.readFileSync(filePath);
    } else {
      input = Buffer.alloc(0);
    }
  }
  const buf = asBuffer(input);
  const tool = detect(filePath, buf);
  if (tool === 'cursor') {
    // Replay the WAL sibling so RECENT (uncheckpointed) Cursor chats aren't missed. applyOverlay
    // never throws and returns the same buffer when there's nothing to merge — only warn if a -wal
    // exists but we could NOT fold it in.
    let dbBuf = buf,
      merged = false;
    if (filePath) {
      try {
        const walBuf = fs.readFileSync(filePath + '-wal');
        const m = _walmerge.applyOverlay(buf, walBuf);
        if (m !== buf) {
          dbBuf = m;
          merged = true;
        }
      } catch (e) {
        /* no -wal sibling */
      }
    }
    const out = Object.assign({ tool: 'cursor' }, parseCursor(dbBuf));
    if (!merged) {
      const w = walNote(filePath);
      if (w) out.warning = w;
    }
    return out;
  }
  if (tool === 'jsonl') return Object.assign({ tool: 'jsonl' }, _transcript.parse(buf.toString('utf8')));
  if (tool === 'commandcode') return Object.assign({ tool: 'command-code' }, parseCommandCode(buf.toString('utf8')));
  if (tool === 'copilot-events') return Object.assign({ tool: 'copilot' }, parseCopilotEvents(buf.toString('utf8')));
  if (tool === 'grok') return Object.assign({ tool: 'grok' }, parseGrokChat(buf.toString('utf8')));
  if (tool === 'json') return Object.assign({ tool: 'json' }, parseJson(buf.toString('utf8')));
  if (tool === 'yaml') return Object.assign({ tool: 'copilot' }, parseYaml(buf.toString('utf8')));
  if (tool === 'aider') return Object.assign({ tool: 'aider' }, parseAider(buf.toString('utf8')));
  throw new Error('unrecognized session format (supported: message-event JSONL, JSON, YAML, Cursor SQLite, Aider .md)');
}

// Best-effort command to CONTINUE a session in its native tool (documented per tool; the
// session id mapping is NEEDS-VERIFICATION). Returns null when the tool has no resume.
const RESUME = {
  cursor: function (id) {
    return 'cursor agent --resume ' + id;
  },
  copilot: function (id) {
    return 'copilot --resume=' + id;
  },
  opencode: function (id) {
    return 'opencode --session ' + id;
  },
  'command-code': function (id) {
    return 'cmd --resume ' + id;
  },
  jsonl: function (id) {
    return 'claude --resume ' + id;
  }, // Claude Code / Gemini-style
};
function resumeCommand(tool, id) {
  const f = RESUME[tool];
  return f && id ? f(String(id)) : null;
}

export {
  detect,
  parseAider,
  parseCommandCode,
  parseCopilotEvents,
  parseGrokChat,
  parseCursor,
  parseJson,
  parseYaml,
  normalize,
  walNote,
  discover,
  resumeCommand,
  SESSION_SOURCES,
};
