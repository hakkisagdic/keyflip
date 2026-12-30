// One canonical conversation shape for every local AI tool keyflip can read.
//
// Sources are read-only and discovered on this machine:
//   claude  ~/.claude/projects/<cwd-key>/<session>.jsonl        (Claude Code CLI/Qoder-style)
//   codex   ~/.codex/{sessions,archived_sessions}/**.jsonl[.zst]  (ChatGPT desktop + Codex CLI)
//   kiro    ~/.kiro/sessions/cli/<id>.jsonl                      (Kiro CLI)
//           ~/.kiro/sessions/<hash>/sess_*/messages.jsonl        (Kiro IDE)
//   cursor  <Cursor>/User/**/state.vscdb  cursorDiskKV rows       (editor + cursor-agent, via cursor.js)
//   archive <configDir>/archive/<cwd-key>/<session>.jsonl.gz     (`keyflip sessions archive`, kind claude-archive)
//   slack   <conv.slackDir>/<channel>/YYYY-MM-DD.json[l]           (a folder of exported days, via slackdays.js; off by default)
//   foreign opencode / Qoder / Gemini / Copilot / Aider / Command Code via foreign.js
//
// The shape is deliberately small so transfer, export and retrieval never have to
// learn a vendor schema twice:
//   { schemaVersion, id, app, surface, title, cwd, account, createdAt, updatedAt,
//     messages: [{ role, text, ts, tools }], counts, source: { path, mtimeMs, size }, hash }
//
// Nothing here writes to any tool's store. ChatGPT/Codex rollout files can be zstd
// compressed; Node >=22.15 has zlib.zstdDecompressSync, older Nodes fall back to the
// `zstd` CLI, and if neither exists the file is reported as skipped rather than
// guessed at.
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import zlib from 'zlib';
import { StringDecoder } from 'string_decoder';
import { run } from './exec.js';
import * as transcript from './transcript.js';
import { isToolText, isToolTitle, hasToolText, ownText, isBacked } from './remoteview.js';
import * as _config from './config.js';
import { isMissing, causeOf } from './readfault.js';
import * as _images from './convimages.js';
import * as _raw from './convraw.js';
import * as _secretscan from './secretscan.js';
import { cutShown } from './remotemask.js';
import * as foreign from './foreign.js';
import * as cursor from './cursor.js';
import * as opencode from './opencode.js';
import * as vscodechat from './vscodechat.js';
import * as cowork from './cowork.js';
import * as traycerchat from './traycerchat.js';
import * as slackdays from './slackdays.js';
import * as droid from './droid.js';
import * as warp from './warp.js';
import * as cloudchats from './cloudchats.js';
import * as yamlread from './yamlread.js';
import * as _gzlines from './gzlines.js';

const SCHEMA_VERSION = 1;
const MAX_FILE_BYTES = 160 * 1024 * 1024; // whole-file string/decompression cap
// Default of conv.maxSourceMb, for sources read line by line. Such a read keeps the messages, never the file; what still
// grows with the file is the time it takes and the raw layer's list of items.
const MAX_STREAM_BYTES = 16 * 1024 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 1024 * 1024; // 1 MB read buffer for streaming JSONL
const MAX_LINE_CHARS = 32 * 1024 * 1024; // guard against a single multi-hundred-MB line without newlines
const MAX_TEXT_BYTES = 256 * 1024 * 1024; // decompressed / accumulated text cap (zstd & memory guard)
const MAX_MESSAGE_CHARS = 200000;
const MAX_MESSAGES = 500000;
const PER_APP_BUDGET = 25000;

// A source keyflip does not read because of its size: the callers tell it apart from one that is broken.
function tooLarge(limitBytes, setting) {
  const e = new Error(
    'source is larger than ' + Math.round(limitBytes / 1048576) + ' MB' + (setting ? ' (' + setting + ')' : ''),
  );
  e.code = 'CONV_TOO_LARGE';
  return e;
}

// The size up to which a source is read line by line (Infinity = no limit).
function streamLimit(ctx, opts) {
  if (opts && opts.maxStreamBytes > 0) return opts.maxStreamBytes;
  if (!ctx || !ctx.configDir) return MAX_STREAM_BYTES;
  const mb = _config.get(ctx, 'conv.maxSourceMb');
  return mb > 0 ? mb * 1048576 : Infinity;
}

function limitOf(opts) {
  return opts && opts.maxStreamBytes > 0 ? opts.maxStreamBytes : MAX_STREAM_BYTES;
}

function assertStreamable(size, opts) {
  const limit = limitOf(opts);
  if (size > limit) throw tooLarge(limit, 'conv.maxSourceMb');
}

function sourceKey(x) {
  if (!x) return '';
  const p = x.path || (x.source && x.source.path) || '';
  if (!p) return '';
  const sub = x.subId || (x.source && x.source.subId) || '';
  return sub ? path.resolve(p) + '#' + sub : path.resolve(p);
}

function homeOf(ctx) {
  return (ctx && ctx.home) || os.homedir();
}

function claudeRoot(ctx) {
  return path.join((ctx && ctx.claudeDir) || path.join(homeOf(ctx), '.claude'), 'projects');
}

function qoderRoot(ctx) {
  return path.join((ctx && ctx.qoderDir) || path.join(homeOf(ctx), '.qoder'), 'projects');
}

function codexRoot(ctx) {
  const env = (ctx && ctx.env) || process.env;
  return (ctx && ctx.codexHome) || (env && env.CODEX_HOME) || path.join(homeOf(ctx), '.codex');
}

function kiroRoot(ctx) {
  return (ctx && ctx.kiroDir) || path.join(homeOf(ctx), '.kiro');
}

function safeStr(v, max) {
  if (typeof v !== 'string') return null;
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is being removed
  const s = v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  return s ? s.slice(0, max || 400) : null;
}

// A title. It is stored cut, so what a cut would hide from the mask of a remote answer is masked here (see cutShown).
function oneLine(v, max) {
  const s = safeStr(v, 20000);
  return s ? cutShown(s, max || 120, true) : null;
}

function safeId(v) {
  const s = String(v == null ? '' : v);
  // eslint-disable-next-line no-control-regex -- control characters are being folded
  const folded = s.replace(/[\u0000-\u001f\u007f]/g, '-').replace(/[^A-Za-z0-9._:-]/g, '-');
  return (
    folded
      .replace(/-{2,}/g, '-')
      .replace(/^[-.]+/, '')
      .slice(0, 120) || 'unknown'
  );
}

function toIso(v) {
  if (typeof v === 'number' && isFinite(v)) {
    const ms = v > 1e12 ? v : v * 1000;
    const d = new Date(Math.round(ms));
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return null;
    if (/^\d{10,}(\.\d+)?$/.test(s)) return toIso(Number(s));
    const t = Date.parse(s);
    if (!isNaN(t)) return new Date(t).toISOString();
  }
  return null;
}

function readSmallText(file, maxBytes) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size === 0 || st.size > (maxBytes || 262144)) return null;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function countsOf(messages) {
  return {
    messages: messages.length,
    user: messages.filter((m) => m.role === 'user').length,
    assistant: messages.filter((m) => m.role === 'assistant').length,
  };
}

// Compute the exact SHA-1 of JSON.stringify(messages) incrementally per message so a
// 20,000-message transcript never allocates one multi-hundred-MB string in V8.
function convHash(messages) {
  const h = crypto.createHash('sha1');
  h.update('[');
  for (let i = 0; i < messages.length; i++) {
    if (i > 0) h.update(',');
    h.update(JSON.stringify(messages[i]));
  }
  h.update(']');
  return h.digest('hex');
}

// Did a tool or the app write this message, whoever's role it is stored in? Each reader that builds a message anew carries it
// on: a remote client gets only the length of such a text (src/remoteview.js).
const toolMark = (m) =>
  m.fromTool === true || /tool|function|system|developer/i.test(String(m.role)) ? { fromTool: true } : {};

// The chats with a message that an app put something into: also when that is dropped or taken out here, an app can have
// made the title of it.
const withAppText = new WeakSet();

function makeConv(fields) {
  const maxMessages = fields.maxMessages > 0 ? fields.maxMessages : MAX_MESSAGES;
  const maxTextBytes = fields.maxTextBytes > 0 ? fields.maxTextBytes : MAX_TEXT_BYTES;
  let capped = !!fields.capped;
  const messages = [];
  let textBytes = 0;
  const isAgent = fields.surface === 'subagent' || fields.isSubagent === true;
  let hasAppText = isAgent;
  for (const m of fields.messages || []) {
    if (!m) continue;
    let item = m;
    if (m.role === 'user') {
      const said = stripHarness(m.text);
      if (!hasAppText && said !== String(m.text || '').trim()) hasAppText = true;
      const text = cleanMessage(said);
      if (!text) continue;
      item = { role: m.role, text: text, ts: m.ts || null, tools: m.tools || [] };
      if (m.machine === true) item.machine = true;
      // Asked before the tags of a shell go. A remote client does not get such a text (src/remoteview.js).
      // The words that a sub-agent gets are what the tool that started it was given.
      if (m.fromTool === true || isAgent || isToolText(String(m.text || ''))) item.fromTool = true;
      if (m.images && m.images.length) item.images = m.images;
    } else if (typeof m.text === 'string' && m.text.length > MAX_MESSAGE_CHARS) {
      item = Object.assign({}, m, { text: cleanMessage(m.text) });
    }
    const b = Buffer.byteLength(item.text || '', 'utf8');
    if (messages.length >= maxMessages || (textBytes > 0 && textBytes + b > maxTextBytes)) {
      capped = true;
      break;
    }
    textBytes += b;
    messages.push(item);
  }
  const out = {
    schemaVersion: SCHEMA_VERSION,
    id: fields.id,
    app: fields.app,
    surface: fields.surface || 'local',
    title: oneLine(fields.title) || '(untitled)',
    cwd: safeStr(fields.cwd, 4000) || null,
    account: safeStr(fields.account, 320) || null,
    createdAt: fields.createdAt || null,
    updatedAt: fields.updatedAt || null,
    messages: messages,
    counts: countsOf(messages),
    source: {
      path: fields.path || null,
      mtimeMs: fields.mtimeMs || null,
      size: fields.size || null,
    },
    hash: convHash(messages),
  };
  if (fields.subId) out.source.subId = String(fields.subId);
  if (fields.parentId) out.parentId = safeStr(String(fields.parentId), 200);
  if (capped) out.capped = true;
  if (fields.warnings && fields.warnings.length) out.warnings = fields.warnings;
  if (hasAppText) withAppText.add(out);
  return out;
}

// ---- reading / decompression --------------------------------------------------------------

function readText(file) {
  const st = fs.statSync(file);
  if (!st.isFile()) throw new Error('not a file');
  if (st.size > MAX_FILE_BYTES) throw tooLarge(MAX_FILE_BYTES);
  let buf = fs.readFileSync(file);
  if (/\.zst$/i.test(file)) {
    if (typeof zlib.zstdDecompressSync === 'function') {
      try {
        buf = zlib.zstdDecompressSync(buf, { maxOutputLength: MAX_TEXT_BYTES });
      } catch (e) {
        if (e && e.code === 'ERR_OUT_OF_RANGE')
          throw new Error('compressed source expands beyond the safety cap', { cause: e });
        throw new Error('could not decompress ' + path.basename(file) + ': ' + (e && e.message), { cause: e });
      }
    } else {
      const r = run('zstd', ['-dc', file], undefined, { timeoutMs: 60000 });
      if (!r || r.code !== 0) throw new Error('zstd is not installed (or failed) and this source is compressed');
      buf = Buffer.from(r.stdout, 'utf8');
    }
  }
  if (buf.length > MAX_TEXT_BYTES) throw new Error('source expands beyond the safety cap');
  return buf.toString('utf8');
}

// Stream an uncompressed text/JSONL file line-by-line in 1 MB chunks. Long-running Claude Code
// and Kiro IDE sessions routinely exceed 160 MB (where reading the whole file into a single V8
// string either trips MAX_FILE_BYTES or approaches V8's string length limit); chunked reading
// keeps memory flat while producing the exact same line sequence as `.split('\n')`.
function forEachLine(file, onLine, opts) {
  opts = opts || {};
  const maxLineChars = opts.maxLineChars > 0 ? opts.maxLineChars : MAX_LINE_CHARS;
  const onOversized = typeof opts.onOversizedLine === 'function' ? opts.onOversizedLine : null;
  const st = fs.statSync(file);
  if (!st.isFile()) throw new Error('not a file');
  assertStreamable(st.size, opts);
  // An archived transcript (FAB-2914 D4): the same lines, decompressed (see gzlines.js).
  if (_gzlines.isGz(file)) {
    const lineOpts = {
      maxLineChars: maxLineChars,
      onOversizedLine: onOversized,
      memoryBytes: opts.gzMemoryBytes,
      maxBytes: limitOf(opts), // the limit counts the unpacked size
    };
    const plainOpts = {
      maxLineChars: maxLineChars,
      onOversizedLine: onOversized,
      maxStreamBytes: opts.maxStreamBytes,
    };
    try {
      _gzlines.forEachGzLine(file, onLine, lineOpts, (plain, cb) => forEachLine(plain, cb, plainOpts));
    } catch (e) {
      throw e && e.code === 'GZ_TOO_LARGE' ? tooLarge(limitOf(opts), 'conv.maxSourceMb') : e;
    }
    return;
  }
  const hasEnd = typeof opts.endByte === 'number' && Number.isFinite(opts.endByte) && opts.endByte >= 0;
  const endByte = hasEnd ? Math.floor(opts.endByte) : Infinity;
  const fd = fs.openSync(file, 'r');
  const bufSize = Math.min(
    STREAM_CHUNK_BYTES,
    Math.max(4096, (hasEnd ? Math.min(st.size || 0, endByte) : st.size) || STREAM_CHUNK_BYTES),
  );
  const buf = Buffer.allocUnsafe(bufSize);
  const dec = new StringDecoder('utf8');
  let rem = '';
  let overflow = false;
  let readBytes = 0;
  try {
    while (!hasEnd || readBytes < endByte) {
      const want = hasEnd ? Math.min(buf.length, endByte - readBytes) : buf.length;
      const n = fs.readSync(fd, buf, 0, want, null);
      if (n <= 0) break;
      readBytes += n;
      const chunk = dec.write(buf.subarray(0, n));
      let nl = chunk.indexOf('\n');
      if (nl === -1) {
        if (!overflow) {
          if (rem.length + chunk.length > maxLineChars) {
            rem = '';
            overflow = true;
            if (onOversized) onOversized();
          } else {
            rem += chunk;
          }
        }
        continue;
      }
      if (!overflow) {
        const first = rem + chunk.slice(0, nl);
        if (first.length <= maxLineChars) onLine(first);
        else if (onOversized) onOversized();
      }
      rem = '';
      overflow = false;
      let start = nl + 1;
      while ((nl = chunk.indexOf('\n', start)) !== -1) {
        const line = chunk.slice(start, nl);
        if (line.length <= maxLineChars) onLine(line);
        else if (onOversized) onOversized();
        start = nl + 1;
      }
      rem = chunk.slice(start);
      if (rem.length > maxLineChars) {
        rem = '';
        overflow = true;
        if (onOversized) onOversized();
      }
    }
    if (!hasEnd || fs.fstatSync(fd).size === endByte) {
      const tail = dec.end();
      if (tail && !overflow) {
        if (rem.length + tail.length > maxLineChars) {
          rem = '';
          overflow = true;
          if (onOversized) onOversized();
        } else {
          rem += tail;
        }
      }
      if (!overflow && rem) onLine(rem);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function eachLineOf(input, onLine) {
  if (typeof input === 'function') {
    input(onLine);
    return;
  }
  String(input == null ? '' : input)
    .split('\n')
    .forEach(onLine);
}

// Return a line-reader function for uncompressed sources, or a decompressed string for `.zst`.
function readSourceInput(file, opts, warningsOut) {
  if (/\.zst$/i.test(file)) return readText(file);
  const st = fs.statSync(file);
  if (!st.isFile()) throw new Error('not a file');
  assertStreamable(st.size, opts);
  const maxLineChars = opts && opts.maxLineChars > 0 ? opts.maxLineChars : MAX_LINE_CHARS;
  const endByte =
    !_gzlines.isGz(file) &&
    opts &&
    typeof opts.endByte === 'number' &&
    Number.isFinite(opts.endByte) &&
    opts.endByte >= 0
      ? Math.floor(opts.endByte)
      : undefined;
  return function (onLine) {
    let oversizedCount = 0;
    forEachLine(file, onLine, {
      maxLineChars: maxLineChars,
      gzMemoryBytes: opts && opts.gzMemoryBytes,
      maxStreamBytes: opts && opts.maxStreamBytes,
      endByte: endByte,
      onOversizedLine: function () {
        oversizedCount++;
      },
    });
    if (oversizedCount > 0 && Array.isArray(warningsOut)) {
      warningsOut.push({
        path: file,
        error: 'skipped ' + oversizedCount + ' oversized line(s) exceeding ' + maxLineChars + ' chars',
      });
    }
  };
}

// User turns wrapped by the host app carry environment/instructions, not conversation.
const INJECTED = [
  /^<environment_context>/i,
  /^<app-context>/i,
  /^<multi_agent_/i,
  /^<user_instructions>/i,
  /^<permissions/i,
  /^<skills_instructions>/i,
  /^# AGENTS\.md instructions/i,
  /^<turn_aborted>/i,
];

function isInjected(text) {
  const s = String(text || '').trim();
  return INJECTED.some((re) => re.test(s));
}

// Host apps inject machine turns into the user role: task notifications, slash-command
// plumbing, worktree notices. They are not conversation, they dominate real transcripts
// (2,800 of 6,699 user turns on this machine), and indexing them buries actual prompts.
// Whole-turn noise is dropped; wrappers around real user text are stripped and the rest kept.
const NOISE_TURN = [
  /^<task-notification>/i,
  /^<cross-session-message>/i,
  /^<local-command-stdout>/i,
  /^<local-command-caveat>/i,
  /^<ci-monitor-event>/i,
  /^<scheduled-task>/i,
  /^<previous_session_context>/i,
];
const STRIP_BLOCKS = [
  [/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ''],
  [/<command-name>[\s\S]*?<\/command-name>/gi, ''],
  [/<command-message>[\s\S]*?<\/command-message>/gi, ''],
  [/<command-args>[\s\S]*?<\/command-args>/gi, ''],
  [/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi, ''],
  // The host sometimes repeats the id on the CLOSING tag (`</pasted_content id="…">`), so match
  // any attributes on both ends; a paste with no closing tag still loses its opening tag below.
  [/<pasted_content[^>]*>([\s\S]*?)<\/pasted_content[^>]*>/gi, '$1'],
  [/<\/?pasted_content[^>]*>/gi, ''],
  [/<skill-format[^>]*>(?:true|false)<\/skill-format>/gi, ''],
  [/<\/?skill-format[^>]*>/gi, ''],
  [/<\/?(?:bash-input|bash-stdout|bash-stderr)>/gi, ''],
];

function stripHarness(text) {
  let s = String(text == null ? '' : text);
  const head = s.trim();
  if (!head || NOISE_TURN.some((re) => re.test(head))) return '';
  // What the person typed behind a slash command stands in <command-args>: it stays, with the command's name.
  const args = /<command-args>\s*(\S[\s\S]*?)<\/command-args>/i.exec(s);
  if (args) {
    const name = /<command-name>\s*([^<\n]*?)\s*<\/command-name>/i.exec(s);
    s = s.replace(args[0], () => (name && name[1] ? name[1] + ' ' : '') + args[1].trim());
  }
  STRIP_BLOCKS.forEach((pair) => {
    s = s.replace(pair[0], pair[1]);
  });
  return s.trim();
}

function cleanMessage(text) {
  let s = String(text == null ? '' : text)
    .replace(/\r\n/g, '\n')
    .trim();
  if (!s) return '';
  if (s.length > MAX_MESSAGE_CHARS)
    s = _images.keepLabels(transcript.cutText(s, MAX_MESSAGE_CHARS) + '\n…[truncated by keyflip]', s);
  return s;
}

// Titles come from a user prompt, but the first user turn is often machine noise
// (`[traycer:agent-message]`, command plumbing, a continuation preamble). Prefer a plausible
// human sentence; fall back to whatever exists so a title is never empty.
// An image-bearing message: labels appended to its text (so search sees them) and the metadata
// kept beside it. Returns the text to store; sets item.images when there are any.
function imageText(body, content, item) {
  const imgs = _images.fromContent(content);
  if (!imgs.length) return body;
  item.images = imgs;
  return _images.withLabels(body, imgs);
}

function titleCandidate(messages) {
  let long = null;
  let first = null;
  for (const m of messages) {
    if (!m || m.role !== 'user' || !m.text) continue;
    const t = m.text.trim();
    if (!first) first = m;
    if (t.length < 12 || /^[[<#]/.test(t) || /^this session is being continued/i.test(t)) continue;
    // A pasted document is a poor title; keep it only if nothing request-shaped appears.
    if (t.length > 300) {
      if (!long) long = m;
      continue;
    }
    return m;
  }
  return long || first;
}

function withFallbackTitle(conv, fallback) {
  if (conv.title && conv.title !== '(untitled)' && !/^[[<]/.test(conv.title)) return markTitle(conv);
  const from = titleCandidate(conv.messages);
  conv.title = plainTitle(from ? from.text.trim() : fallback || '') || '(untitled)';
  return markTitle(conv, from);
}

// Masked before it is shortened, as every other text that leaves a transcript; enough of it for any one value.
function plainTitle(text) {
  const start = String(text).trim().slice(0, 20000);
  return oneLine(_secretscan.maskSecrets(start, { marker: _secretscan.SECRET_MARKER }).text, 100) || '';
}

// `remoteTitle`: set when the title can be made of what a tool or the app wrote; a remote client gets this one instead, made
// of what a person wrote in the chat ('' when that is nothing). `from`: the message the title was taken from; without it the
// app gave the title, and in a chat that an app put something into it counts only when the words stand in the rest too.
function markTitle(conv, from) {
  const isTool = from
    ? isToolTitle(from, from.text)
    : isToolTitle({ role: 'user' }, conv.title) ||
      (!isBacked(conv.title.replaceAll(_secretscan.SECRET_MARKER, ''), conv.messages) &&
        (withAppText.has(conv) || conv.messages.some((m) => m && hasToolText(m))));
  if (!isTool) return conv;
  const own = conv.messages
    .filter((m) => m && m.role === 'user' && m.text)
    .map((m) => ({ role: 'user', text: ownText(m) }))
    .filter((m) => m.text);
  const best = titleCandidate(own);
  conv.remoteTitle = best ? plainTitle(best.text) : '';
  return conv;
}

function parseTranscriptWithCap(text, opts) {
  const maxMessages = opts && opts.maxMessages > 0 ? opts.maxMessages : MAX_MESSAGES;
  const maxTextBytes = opts && opts.maxTextBytes > 0 ? opts.maxTextBytes : MAX_TEXT_BYTES;
  const rawOnly = !!(opts && opts.rawOnly);
  const rawSink = opts && typeof opts.rawSink === 'function' ? opts.rawSink : null;
  let capped = false;
  const sink = rawSink
    ? function (it) {
        if (it && it.kind === 'beyond-cap') capped = true;
        rawSink(it);
      }
    : undefined;
  const parser = transcript.createParser({
    maxMessages: maxMessages,
    maxTextBytes: maxTextBytes,
    maxMessageChars: MAX_MESSAGE_CHARS,
    raw: sink,
    rawOnly: rawOnly,
  });
  const kept = parser.finish().messages;
  let textBytes = 0;
  eachLineOf(text, (line) => {
    const before = kept.length;
    parser.feedLine(line);
    if (!rawOnly) {
      if (kept.length > before) {
        textBytes += Buffer.byteLength(kept[kept.length - 1].text || '', 'utf8');
      } else if (
        !capped &&
        line &&
        (kept.length >= maxMessages ||
          textBytes >= maxTextBytes ||
          (kept.length > 0 && textBytes + Buffer.byteLength(line, 'utf8') > maxTextBytes))
      ) {
        const probe = transcript.parse(line, {
          maxMessages: 1,
          maxTextBytes: MAX_TEXT_BYTES,
          maxMessageChars: MAX_MESSAGE_CHARS,
        });
        if (probe.messages.length > 0) capped = true;
      }
    }
  });
  const parsed = parser.finish();
  parsed.capped = capped;
  return parsed;
}

// ---- Claude Code / Qoder-style message-event JSONL ---------------------------------------

const CLAUDE_KINDS = new Set(['claude-local', 'claude-archive', 'claude-subagent', 'qoder-subagent']);

function claudeId(src) {
  return (src.surface === 'subagent' ? (src.app || 'claude') + ':subagent:' : 'claude:local:') + src.idHint;
}

// The id a source will get, known without reading it, or null where only the parser knows (Codex, Kiro and others
// take the id from the file's own text).
function idBeforeRead(src) {
  return src && CLAUDE_KINDS.has(src.kind) && src.idHint ? claudeId(src) : null;
}

function parseClaudeLocal(text, src, opts) {
  const isSubagent = src.surface === 'subagent';
  const app = (isSubagent && src.app) || 'claude';
  const parsed = parseTranscriptWithCap(text, opts);
  const messages = parsed.messages
    .filter((m) => {
      if (m.role !== 'user' && m.role !== 'assistant') return false;
      if (!m.text && !(m.tools && m.tools.length)) return false;
      if (isSubagent && m.role === 'user' && isInjected(m.text)) return false;
      return true;
    })
    .map((m) => {
      const item = { role: m.role, text: cleanMessage(m.text), ts: m.ts || null, tools: m.tools || [], ...toolMark(m) };
      if (m.images && m.images.length) item.images = m.images;
      return item;
    })
    .filter((m) => m.text || m.tools.length);
  let fallbackTitle = src.title || null;
  if (!fallbackTitle && isSubagent && src.path && !_gzlines.isGz(src.path)) {
    const rawMeta = readSmallText(src.path.replace(/\.jsonl$/i, '.meta.json'), 262144);
    if (rawMeta) {
      try {
        const meta = JSON.parse(rawMeta);
        if (meta && typeof meta.title === 'string' && meta.title.trim()) fallbackTitle = meta.title.trim();
      } catch {
        /* optional sibling meta */
      }
    }
  }
  const conv = makeConv({
    id: claudeId(src),
    app: app,
    surface: isSubagent ? 'subagent' : 'cli',
    parentId: isSubagent ? src.parentId || null : null,
    title: fallbackTitle,
    cwd: parsed.cwd || (opts && opts.cwd) || null,
    createdAt: messages.length ? messages[0].ts : null,
    updatedAt: messages.length ? messages[messages.length - 1].ts : new Date(src.mtimeMs).toISOString(),
    messages: messages,
    path: src.path,
    mtimeMs: src.mtimeMs,
    size: src.size,
    capped: parsed.capped,
    maxMessages: opts && opts.maxMessages,
    maxTextBytes: opts && opts.maxTextBytes,
  });
  return withFallbackTitle(conv, src.idHint);
}

// ---- Codex / ChatGPT desktop rollout JSONL -------------------------------------------------

const codexTitleCache = { file: null, mtimeMs: 0, map: null };

function codexTitles(ctx) {
  const file = path.join(codexRoot(ctx), 'session_index.jsonl');
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return Object.create(null);
  }
  if (codexTitleCache.file === file && codexTitleCache.mtimeMs === st.mtimeMs) return codexTitleCache.map;
  const map = Object.create(null);
  try {
    forEachLine(file, (line) => {
      if (!line.trim()) return;
      try {
        const j = JSON.parse(line);
        if (j && typeof j.id === 'string' && typeof j.thread_name === 'string' && j.thread_name.trim()) {
          // Newest record wins; the index is append-only and rewrites titles in place.
          map[j.id] = j.thread_name.trim();
        }
      } catch {
        /* ignore a torn line */
      }
    });
  } catch {
    return Object.create(null);
  }
  codexTitleCache.file = file;
  codexTitleCache.mtimeMs = st.mtimeMs;
  codexTitleCache.map = map;
  return map;
}

function codexContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const out = [];
  content.forEach((b) => {
    if (!b || typeof b !== 'object') return;
    if ((b.type === 'input_text' || b.type === 'output_text' || b.type === 'text') && typeof b.text === 'string') {
      out.push(b.text);
    }
  });
  return out.join('\n');
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

// Which thread does THIS rollout file belong to?
// Two things make the answer non-obvious:
//   * Codex Desktop writes a second `session_meta` line that repeats the PARENT thread, so the
//     last meta in the file is the parent, not this rollout.
//   * A fork is named `rollout-<date>-<parent>_<own>.jsonl`: the file's own thread is the LAST
//     uuid in the name, and its session_meta may carry the parent's id.
// Taking the parent id for a fork gives two different files the same conversation id; they then
// overwrite each other's chunk file while the manifest keeps one row. So: prefer an id that is
// not a parent thread, and fall back to the file name before the parent.
function codexOwnId(metas, src) {
  const parents = new Set();
  for (const m of metas) {
    const sid = safeStr(m.session_id, 120);
    if (sid) parents.add(sid);
  }
  const candidates = [];
  for (const m of metas) {
    const v = safeStr(m.id, 120);
    if (v) candidates.push(v);
  }
  // The FILE NAME only (rollout-<ts>-<uuid>.jsonl). Scanning the absolute path also picked up any
  // UUID in a parent directory (a per-session temp dir, a worktree under a session id), and that one
  // id then became the id of every rollout below it: conversations collided and the index deleted
  // each other's chunks.
  const uuids = path.basename(String((src && src.path) || '')).match(UUID_RE) || [];
  for (let i = uuids.length - 1; i >= 0; i--) candidates.push(uuids[i].toLowerCase());
  for (const c of candidates) if (!parents.has(c)) return c;
  return candidates[0] || null;
}

// FAB-2914 D2: a rollout's tool calls, their outputs and the reasoning summaries, for the raw layer.
function codexRaw(sink, p, ts, callNames) {
  const t = p.type;
  if (t === 'function_call' || t === 'custom_tool_call' || t === 'local_shell_call') {
    if (p.call_id && p.name) {
      if (callNames.size >= 50000) callNames.clear();
      callNames.set(p.call_id, p.name);
    }
    let input = t === 'function_call' ? p.arguments : t === 'custom_tool_call' ? p.input : p.action;
    if (typeof input === 'string' && /^\s*[[{]/.test(input)) {
      try {
        input = JSON.parse(input);
      } catch {
        /* not JSON: keep the string */
      }
    }
    _raw.emit(sink, 'tool-input', _raw.flattenValue(input), ts, p.name || t);
  } else if (t === 'function_call_output' || t === 'custom_tool_call_output' || t === 'local_shell_call_output') {
    const out = p.output;
    const text = typeof out === 'string' ? out : _raw.textOfBlocks(out && out.content != null ? out.content : out);
    _raw.emit(sink, 'tool-output', text, ts, callNames.get(p.call_id) || null);
  } else if (t === 'reasoning') {
    const parts = []
      .concat(Array.isArray(p.summary) ? p.summary : [])
      .concat(Array.isArray(p.content) ? p.content : []);
    _raw.emit(sink, 'thinking', _raw.textOfBlocks(parts), ts);
  }
}

function parseCodexRollout(text, src, opts) {
  const titles = (opts && opts.titles) || Object.create(null);
  const sink = opts && typeof opts.rawSink === 'function' ? opts.rawSink : null;
  const maxMessages = opts && opts.maxMessages > 0 ? opts.maxMessages : MAX_MESSAGES;
  const maxTextBytes = opts && opts.maxTextBytes > 0 ? opts.maxTextBytes : MAX_TEXT_BYTES;
  const callNames = new Map();
  const metas = [];
  const messages = [];
  let textBytes = 0;
  let lastTs = null;
  let capped = false;
  eachLineOf(text, (line) => {
    if (!line.trim()) return;
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      return;
    }
    if (j.type === 'session_meta' && j.payload && typeof j.payload === 'object') {
      metas.push(j.payload);
      if (j.timestamp) lastTs = j.timestamp;
      return;
    }
    if (sink && j.type === 'response_item' && j.payload) codexRaw(sink, j.payload, j.timestamp, callNames);
    if (j.type !== 'response_item' || !j.payload) return;
    const output = /_output$/.test(String(j.payload.type)) ? j.payload.output : null;
    if (output && typeof output === 'object') {
      // A picture that a tool returned: only its label joins the conversation, as for Kiro.
      const imgs = _images.fromContent(output.content != null ? output.content : output, { tool: true });
      if (!imgs.length || messages.length >= maxMessages || textBytes >= maxTextBytes) return;
      const body = _images.withLabels('', imgs);
      textBytes += Buffer.byteLength(body, 'utf8');
      const ts = j.timestamp || null;
      messages.push({ role: 'assistant', text: body, ts: ts, tools: [], fromTool: true, images: imgs });
      return;
    }
    if (j.payload.type !== 'message') return;
    const role = j.payload.role;
    if (role !== 'user' && role !== 'assistant') return;
    const raw = codexContentText(j.payload.content);
    if (raw && isInjected(raw)) return;
    if (sink && raw.length > MAX_MESSAGE_CHARS)
      _raw.emit(sink, 'overflow', raw.slice(MAX_MESSAGE_CHARS), j.timestamp, role);
    const item = { role: role, text: '', ts: j.timestamp || null, tools: [] };
    const body = imageText(raw ? cleanMessage(raw) : '', j.payload.content, item);
    if (!body) return;
    if (messages.length >= maxMessages || textBytes >= maxTextBytes) {
      capped = true;
      return;
    }
    const prev = messages[messages.length - 1];
    if (prev && prev.role === role && prev.text === body) return; // app + event stream echo
    textBytes += Buffer.byteLength(body, 'utf8');
    item.text = body;
    messages.push(item);
    if (j.timestamp) lastTs = j.timestamp;
  });
  // Resumed/forked threads log `session_id` = the PARENT thread while `id` is this rollout's
  // own thread. Preferring session_id collapsed dozens of distinct rollouts into one index
  // entry (their chunk files overwrote each other). Titles still come from the parent thread.
  const meta = metas[0] || null;
  const threadId = (meta && safeStr(meta.session_id, 120)) || null;
  const sessionId = codexOwnId(metas, src) || threadId || src.idHint;
  const conv = makeConv({
    id: 'codex:' + sessionId,
    app: 'codex',
    surface: /desktop/i.test((meta && meta.originator) || '') ? 'desktop' : 'cli',
    title: titles[threadId || sessionId] || src.title || null,
    isSubagent: !!(meta && meta.source && meta.source.subagent),
    cwd: (meta && meta.cwd) || (opts && opts.cwd) || null,
    createdAt: (meta && meta.timestamp) || (messages.length ? messages[0].ts : null),
    updatedAt: lastTs || new Date(src.mtimeMs).toISOString(),
    messages: messages,
    path: src.path,
    mtimeMs: src.mtimeMs,
    size: src.size,
    capped: capped,
    maxMessages: opts && opts.maxMessages,
    maxTextBytes: opts && opts.maxTextBytes,
  });
  return withFallbackTitle(conv, sessionId);
}

// ---- Kiro ---------------------------------------------------------------------------------

function kiroSiblingMeta(file) {
  const json = file.replace(/\.jsonl$/i, '.json');
  try {
    return JSON.parse(fs.readFileSync(json, 'utf8'));
  } catch {
    return null;
  }
}

function kiroBlocksText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const out = [];
  content.forEach((b) => {
    if (!b || typeof b !== 'object') return;
    if (b.kind === 'text' && typeof b.data === 'string') out.push(b.data);
    else if (b.kind === 'text' && b.data && typeof b.data.text === 'string') out.push(b.data.text);
  });
  return out.join('\n');
}

// FAB-2914 D2: Kiro's tool inputs and the text of its tool results (images stay in the image store).
function kiroRaw(sink, j, d, toolNames) {
  if (j.kind === 'AssistantMessage' && Array.isArray(d.content)) {
    for (const b of d.content) {
      if (!b || b.kind !== 'toolUse' || !b.data) continue;
      if (b.data.toolUseId && b.data.name) {
        if (toolNames.size >= 50000) toolNames.clear();
        toolNames.set(b.data.toolUseId, b.data.name);
      }
      _raw.emit(sink, 'tool-input', _raw.flattenValue(b.data.input), d.timestamp, b.data.name || 'tool');
    }
  } else if (j.kind === 'ToolResults' && Array.isArray(d.content)) {
    for (const b of d.content) {
      if (!b || !b.data) continue;
      const text = _raw.textOfBlocks(b.data.content);
      _raw.emit(sink, 'tool-output', text, d.timestamp, toolNames.get(b.data.toolUseId) || null);
    }
  }
}

function parseKiroCli(text, src, opts) {
  const meta = kiroSiblingMeta(src.path) || {};
  const messages = [];
  const sink = opts && typeof opts.rawSink === 'function' ? opts.rawSink : null;
  const maxMessages = opts && opts.maxMessages > 0 ? opts.maxMessages : MAX_MESSAGES;
  const maxTextBytes = opts && opts.maxTextBytes > 0 ? opts.maxTextBytes : MAX_TEXT_BYTES;
  const toolNames = new Map();
  let textBytes = 0;
  let capped = false;
  eachLineOf(text, (line) => {
    if (!sink && (messages.length >= maxMessages || textBytes >= maxTextBytes)) {
      if (!capped && line.trim()) capped = true;
      return;
    }
    if (!line.trim()) return;
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      return;
    }
    const d = j && j.data;
    if (!d) return;
    if (sink) kiroRaw(sink, j, d, toolNames);
    if (messages.length >= maxMessages || textBytes >= maxTextBytes) {
      if (j.kind === 'Prompt' || j.kind === 'AssistantMessage') capped = true;
      return;
    }
    if (j.kind === 'Prompt') {
      const said = cleanMessage(kiroBlocksText(d.content));
      if (said && isInjected(said)) return;
      const item = { role: 'user', text: '', ts: d.timestamp || null, tools: [] };
      const body = imageText(said, d.content, item);
      if (body) {
        textBytes += Buffer.byteLength(body, 'utf8');
        item.text = body;
        messages.push(item);
      }
      return;
    }
    if (j.kind === 'ToolResults') {
      // A tool's screenshot (FAB-2914 D1): Kiro keeps it as a byte array, once in `content` and once
      // in `results`. Only its label joins the conversation, as the agent's side of the turn; the
      // tool's text output stays out, as for every other tool result.
      const item = { role: 'assistant', text: '', ts: d.timestamp || null, tools: [], fromTool: true };
      let imgs = _images.fromContent(d.content, { tool: true });
      if (!imgs.length && d.results) imgs = _images.fromContent(d.results, { tool: true });
      if (!imgs.length) return;
      item.images = imgs;
      item.text = _images.withLabels('', imgs);
      textBytes += Buffer.byteLength(item.text, 'utf8');
      messages.push(item);
      return;
    }
    if (j.kind === 'AssistantMessage') {
      const body = cleanMessage(kiroBlocksText(d.content));
      if (!body) return;
      const tools = Array.isArray(d.content)
        ? d.content.filter((b) => b && b.kind === 'toolUse').map((b) => (b.data && b.data.name) || 'tool')
        : [];
      textBytes += Buffer.byteLength(body, 'utf8');
      messages.push({ role: 'assistant', text: body, ts: d.timestamp || null, tools: tools });
    }
  });
  const conv = makeConv({
    id: 'kiro:cli:' + (meta.session_id || src.idHint),
    app: 'kiro',
    surface: 'cli',
    title: meta.title || src.title || null,
    cwd: meta.cwd || (opts && opts.cwd) || null,
    createdAt: meta.created_at || (messages.length ? messages[0].ts : null),
    updatedAt: meta.updated_at || new Date(src.mtimeMs).toISOString(),
    messages: messages,
    path: src.path,
    mtimeMs: src.mtimeMs,
    size: src.size,
    capped: capped,
    maxMessages: opts && opts.maxMessages,
    maxTextBytes: opts && opts.maxTextBytes,
  });
  return withFallbackTitle(conv, src.idHint);
}

function parseKiroIde(text, src, opts) {
  const maxMessages = opts && opts.maxMessages > 0 ? opts.maxMessages : MAX_MESSAGES;
  const maxTextBytes = opts && opts.maxTextBytes > 0 ? opts.maxTextBytes : MAX_TEXT_BYTES;
  const messages = [];
  let textBytes = 0;
  let capped = false;
  eachLineOf(text, (line) => {
    if (!line.trim()) return;
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      return;
    }
    const p = j && j.payload;
    if (!p) return;
    if (p.type === 'user') {
      const said = cleanMessage(p.content);
      if (said && isInjected(said)) return;
      const files = [].concat(p.images || [], p.attachments || []);
      const all = _images.beside(files, { said: said });
      const body = _images.withLabels(said, all);
      if (body) {
        if (messages.length >= maxMessages || textBytes >= maxTextBytes) {
          capped = true;
          return;
        }
        textBytes += Buffer.byteLength(body, 'utf8');
        messages.push({
          role: 'user',
          text: body,
          ts: j.timestamp || null,
          tools: [],
          ...(all.length ? { images: all } : {}),
        });
      }
      return;
    }
    if (p.type === 'assistant') {
      // Reasoning traces are the agent's scratchpad, not the conversation (the raw layer keeps them).
      if (p.operationType === 'Reasoning') {
        if (opts && typeof opts.rawSink === 'function' && typeof p.content === 'string')
          _raw.emit(opts.rawSink, 'thinking', p.content, j.timestamp);
        return;
      }
      const body = cleanMessage(p.content);
      if (body) {
        if (messages.length >= maxMessages || textBytes >= maxTextBytes) {
          capped = true;
          return;
        }
        textBytes += Buffer.byteLength(body, 'utf8');
        messages.push({ role: 'assistant', text: body, ts: j.timestamp || null, tools: [] });
      }
    }
  });
  const meta = src.meta || {};
  const conv = makeConv({
    id: 'kiro:ide:' + (meta.id || src.idHint),
    app: 'kiro',
    surface: 'desktop',
    title: meta.title || src.title || null,
    cwd: Array.isArray(meta.workspacePaths) ? meta.workspacePaths[0] : meta.cwd || (opts && opts.cwd) || null,
    createdAt: meta.createdAt || (messages.length ? messages[0].ts : null),
    updatedAt: meta.lastModifiedAt || new Date(src.mtimeMs).toISOString(),
    messages: messages,
    path: src.path,
    mtimeMs: src.mtimeMs,
    size: src.size,
    capped: capped,
    maxMessages: opts && opts.maxMessages,
    maxTextBytes: opts && opts.maxTextBytes,
  });
  return withFallbackTitle(conv, src.idHint);
}

// ---- Gemini / Antigravity CLI --------------------------------------------------------------
// <brain>/<session-id>/.system_generated/logs/transcript[_full].jsonl, one record per step:
//   { type: 'USER_INPUT'|'PLANNER_RESPONSE'|…, content, created_at, step_index }
// Some releases only persist USER_INPUT, so a zero-message conversation is honest rather
// than a parse failure. Prompt wrappers (<USER_REQUEST>, <system>) are host scaffolding.
function geminiSessionId(file) {
  const m = /[/\\]brain[/\\]([^/\\]+)[/\\]/.exec(file);
  return m ? m[1] : crypto.createHash('sha1').update(file).digest('hex').slice(0, 12);
}

function geminiText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => {
      if (!b || typeof b !== 'object') return '';
      if (typeof b.text === 'string') return b.text;
      if (typeof b.content === 'string') return b.content;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function stripGeminiPrompt(text) {
  return String(text || '')
    .replace(/<\/?USER_REQUEST>/gi, '')
    .replace(/<system>[\s\S]*?<\/system>/gi, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .trim();
}

function parseGeminiTranscript(text, src, opts) {
  const maxMessages = opts && opts.maxMessages > 0 ? opts.maxMessages : MAX_MESSAGES;
  const maxTextBytes = opts && opts.maxTextBytes > 0 ? opts.maxTextBytes : MAX_TEXT_BYTES;
  const messages = [];
  let textBytes = 0;
  let lastTs = null;
  let capped = false;
  eachLineOf(text, (line) => {
    if (!line.trim()) return;
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      return;
    }
    if (!j || typeof j.type !== 'string') return;
    const isUser = j.type === 'USER_INPUT';
    const isAssistant = !isUser && /RESPONSE|ASSISTANT|MODEL_OUTPUT/i.test(j.type);
    // FAB-2914 D2: a step that is not a turn (a command run, a tool call, an error) and the tool calls a
    // planner response names go to the raw layer.
    if (opts && typeof opts.rawSink === 'function') {
      const ts = j.created_at || j.timestamp || null;
      if (!isUser && !isAssistant) _raw.emit(opts.rawSink, 'tool-output', _raw.textOfBlocks(j.content), ts, j.type);
      if (j.tool_calls) _raw.emit(opts.rawSink, 'tool-input', _raw.flattenValue(j.tool_calls), ts, j.type);
    }
    const said = cleanMessage(stripGeminiPrompt(geminiText(j.content)));
    if (said && isInjected(said)) return;
    let role = null;
    if (isUser) role = 'user';
    else if (isAssistant) role = 'assistant';
    if (!role) return;
    const item = { role: role, text: '', ts: j.created_at || j.timestamp || null, tools: [] };
    const body = imageText(said, j.content, item);
    if (!body) return;
    if (messages.length >= maxMessages || textBytes >= maxTextBytes) {
      capped = true;
      return;
    }
    textBytes += Buffer.byteLength(body, 'utf8');
    item.text = body;
    if (/TOOL|COMMAND|FUNCTION/i.test(j.type)) item.fromTool = true;
    messages.push(item);
    if (j.created_at || j.timestamp) lastTs = j.created_at || j.timestamp;
  });
  const conv = makeConv({
    id: 'gemini:' + (src.idHint || geminiSessionId(src.path)),
    app: 'gemini',
    surface: src.surface || 'cli',
    title: src.title || null,
    cwd: (opts && opts.cwd) || null,
    createdAt: messages.length ? messages[0].ts : null,
    updatedAt: lastTs || new Date(src.mtimeMs).toISOString(),
    messages: messages,
    path: src.path,
    mtimeMs: src.mtimeMs,
    size: src.size,
    capped: capped,
    maxMessages: opts && opts.maxMessages,
    maxTextBytes: opts && opts.maxTextBytes,
  });
  return withFallbackTitle(conv, path.basename(path.dirname(src.path)));
}

// ---- foreign tools (opencode, Qoder, Gemini, Copilot, Aider) -------------------------------

// ---- Cursor composers (one `state.vscdb` holds MANY chats) ---------------------------------

// Cursor is not a JSONL tool: its editor chats are `composerData:` / `bubbleId:` rows in a SQLite
// key/value store (one file holds every chat the machine has), its CLI agent keeps one `store.db`
// per session, and it mirrors agent sessions as JSONL under `projects/`. src/cursor.js expands all
// three into one chat each, deduped by session id across the global and per-workspace copies.
function parseCursorChat(ctx, src, opts) {
  const chat = cursor.loadChat(ctx, src);
  const messages = (chat.messages || [])
    .map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      text: cleanMessage(m.text),
      ts: m.ts || null,
      tools: m.tools || [],
      // Set only when the text is a tool's payload (Cursor keeps it in the message). An absent key
      // leaves every other adapter's conversation hash byte-identical.
      machine: m.machine === true ? true : undefined,
      ...(m.images ? { images: m.images } : {}),
      ...toolMark(m),
    }))
    .filter((m) => m.text || m.tools.length);
  // Surface is part of the identity, the same way Kiro's `kiro:cli:` / `kiro:ide:` are: an editor
  // composer and a CLI session are different products even if a UUID someday collided.
  const surface = src.surface || (src.kind === 'cursor-composer' ? 'local' : 'cli');
  const conv = makeConv({
    id: 'cursor:' + surface + ':' + chat.composerId,
    app: 'cursor',
    surface: surface,
    isSubagent: chat.isSubagent === true,
    title: chat.title || src.title || null,
    cwd: chat.cwd || src.cwd || (opts && opts.cwd) || null,
    createdAt: chat.createdAt || null,
    updatedAt: chat.updatedAt || null,
    messages: messages,
    path: src.path,
    subId: src.subId || (src.kind === 'cursor-composer' ? chat.composerId : null),
    mtimeMs: src.mtimeMs,
    size: src.size,
  });
  return withFallbackTitle(
    conv,
    (src.kind === 'cursor-composer' ? 'composer ' : 'session ') + String(chat.composerId).slice(0, 8),
  );
}

function normalizeMessages(list) {
  return (list || [])
    .map((m) => {
      const item = {
        role: m.role === 'assistant' ? 'assistant' : 'user',
        text: cleanMessage(m.text),
        ts: toIso(m.ts) || m.ts || null,
        tools: m.tools || [],
        ...toolMark(m),
      };
      if (m.images && m.images.length) item.images = m.images;
      return item;
    })
    .filter((m) => m.text || m.tools.length);
}

function parseOpencodeChat(ctx, src, opts) {
  const chat = opencode.loadChat(ctx, src);
  const messages = normalizeMessages(chat.messages);
  const sid = safeId(chat.sessionId);
  const conv = makeConv({
    id: 'opencode:' + sid,
    app: 'opencode',
    surface: src.surface || 'cli',
    parentId: src.parentId || null,
    title: chat.title || src.title || null,
    cwd: chat.cwd || src.cwd || (opts && opts.cwd) || null,
    createdAt: chat.createdAt || (messages.length ? messages[0].ts : null),
    updatedAt:
      chat.updatedAt || (messages.length ? messages[messages.length - 1].ts : new Date(src.mtimeMs).toISOString()),
    messages: messages,
    path: src.path,
    subId: src.subId || chat.sessionId,
    mtimeMs: src.mtimeMs,
    size: src.size,
  });
  return withFallbackTitle(conv, sid);
}

function parseCopilotSession(text, src, opts) {
  const dir = path.dirname(src.path);
  let ws = null;
  const rawYaml =
    readSmallText(path.join(dir, 'workspace.yaml'), 262144) || readSmallText(path.join(dir, 'workspace.yml'), 262144);
  if (rawYaml) {
    try {
      const doc = yamlread.parse(rawYaml);
      if (doc && typeof doc === 'object' && !Array.isArray(doc)) ws = doc;
    } catch {
      /* sibling yaml is optional */
    }
  }
  const parsed = foreign.parseCopilotEvents(text, dir);
  const messages = normalizeMessages(parsed.messages);
  const sessionId = safeId(parsed.sessionId || (ws && ws.id) || src.idHint || path.basename(dir));
  const conv = makeConv({
    id: 'copilot:' + sessionId,
    app: 'copilot',
    surface: 'cli',
    title: (ws && (ws.name || ws.title || ws.summary)) || src.title || null,
    cwd: parsed.cwd || (ws && ws.cwd) || (opts && opts.cwd) || null,
    createdAt: toIso(parsed.createdAt) || toIso(ws && ws.created_at) || (messages.length ? messages[0].ts : null),
    updatedAt:
      toIso(parsed.updatedAt) ||
      toIso(ws && ws.updated_at) ||
      (messages.length ? messages[messages.length - 1].ts : new Date(src.mtimeMs).toISOString()),
    messages: messages,
    path: src.path,
    mtimeMs: src.mtimeMs,
    size: src.size,
  });
  return withFallbackTitle(conv, sessionId);
}

function parseGrokSession(text, src, opts) {
  const dir = path.dirname(src.path);
  let summary = null;
  const rawJson = readSmallText(path.join(dir, 'summary.json'), 262144);
  if (rawJson) {
    try {
      const j = JSON.parse(rawJson);
      if (j && typeof j === 'object') summary = j;
    } catch {
      /* sibling summary is optional */
    }
  }
  const info = summary && summary.info && typeof summary.info === 'object' ? summary.info : null;
  let dirCwd = null;
  const encodedParent = path.basename(path.dirname(dir));
  if (/%2[fF]|%5[cC]/.test(encodedParent)) {
    try {
      const dec = decodeURIComponent(encodedParent);
      if (dec && dec.trim()) dirCwd = dec.trim();
    } catch {
      /* ignore malformed percent encoding */
    }
  }
  const parsed = foreign.parseGrokChat(text);
  const messages = normalizeMessages(parsed.messages);
  const sessionId = safeId((info && info.id) || (summary && summary.session_id) || src.idHint || path.basename(dir));
  const conv = makeConv({
    id: 'grok:' + sessionId,
    app: 'grok',
    surface: 'cli',
    title: (summary && (summary.session_summary || summary.title)) || src.title || null,
    cwd: (info && info.cwd) || (summary && summary.cwd) || dirCwd || (opts && opts.cwd) || null,
    createdAt: toIso(summary && summary.created_at) || (messages.length ? messages[0].ts : null),
    updatedAt:
      toIso(summary && summary.updated_at) ||
      (messages.length ? messages[messages.length - 1].ts : new Date(src.mtimeMs).toISOString()),
    messages: messages,
    path: src.path,
    mtimeMs: src.mtimeMs,
    size: src.size,
  });
  return withFallbackTitle(conv, sessionId);
}

// Where VS Code puts a pasted picture that is not in the session file: in one of these, under the `User` folder that
// holds the sessions (in workspaceStorage/<id>/chatSessions or globalStorage/emptyWindowChatSessions).
const VSCODE_PICTURES = ['workspaceStorage', 'globalStorage'];
function vscodePictures(file) {
  for (let dir = path.dirname(path.resolve(file)); dir !== path.dirname(dir); dir = path.dirname(dir))
    if (VSCODE_PICTURES.includes(path.basename(dir))) return VSCODE_PICTURES.map((d) => path.join(dir, '..', d));
  return [];
}

function parseVscodeChat(input, src, opts) {
  const parsed = vscodechat.parseChatSession(input, {
    sessionId: src.sessionId || src.idHint,
    cwd: src.cwd,
    roots: src.path ? vscodePictures(src.path) : [],
  });
  const messages = normalizeMessages(parsed.messages);
  const sid = safeId(parsed.sessionId || src.sessionId || src.idHint);
  const conv = makeConv({
    id: 'vscode-chat:' + sid,
    app: 'vscode-chat',
    surface: 'desktop',
    title: parsed.title || src.title || null,
    cwd: parsed.cwd || src.cwd || (opts && opts.cwd) || null,
    createdAt: parsed.createdAt || (messages.length ? messages[0].ts : null),
    updatedAt:
      parsed.updatedAt || (messages.length ? messages[messages.length - 1].ts : new Date(src.mtimeMs).toISOString()),
    messages: messages,
    path: src.path,
    mtimeMs: src.mtimeMs,
    size: src.size,
  });
  return withFallbackTitle(conv, sid);
}

function parseCoworkAudit(input, src, opts) {
  const parsed = parseTranscriptWithCap(input, opts);
  const messages = normalizeMessages(
    (parsed.messages || []).filter((m) => m.role === 'user' || m.role === 'assistant'),
  );
  const sid = safeId(src.sessionId || src.idHint);
  const conv = makeConv({
    id: 'cowork:' + sid,
    app: 'cowork',
    surface: 'desktop',
    title: src.title || null,
    cwd: parsed.cwd || src.cwd || (opts && opts.cwd) || null,
    createdAt: toIso(src.createdAt) || (messages.length ? messages[0].ts : null),
    updatedAt:
      toIso(src.updatedAt) ||
      (messages.length ? messages[messages.length - 1].ts : new Date(src.mtimeMs).toISOString()),
    messages: messages,
    path: src.path,
    mtimeMs: src.mtimeMs,
    size: src.size,
    capped: parsed.capped,
    maxMessages: opts && opts.maxMessages,
    maxTextBytes: opts && opts.maxTextBytes,
  });
  return withFallbackTitle(conv, sid);
}

function parseTraycer(input, src, opts) {
  const parsed = traycerchat.parseTranscript(input, {
    epicId: src.epicId,
    fileUuid: src.fileUuid,
    title: src.title,
  });
  const messages = normalizeMessages((parsed.messages || []).filter((m) => !(m.role === 'user' && isInjected(m.text))));
  const epic = safeId(src.epicId || parsed.epicId || 'epic');
  const fileUuid = safeId(src.fileUuid || parsed.fileUuid || src.idHint || 'unknown');
  const conv = makeConv({
    id: 'traycer:' + epic + ':' + fileUuid,
    app: 'traycer',
    surface: 'desktop',
    title: src.title || parsed.title || null,
    cwd: (opts && opts.cwd) || null,
    createdAt: parsed.createdAt || (messages.length ? messages[0].ts : null),
    updatedAt:
      parsed.updatedAt || (messages.length ? messages[messages.length - 1].ts : new Date(src.mtimeMs).toISOString()),
    messages: messages,
    path: src.path,
    mtimeMs: src.mtimeMs,
    size: src.size,
  });
  return withFallbackTitle(conv, fileUuid);
}

function parseSlackDay(ctx, input, src, warnings) {
  const messages = normalizeMessages(slackdays.parse(ctx, input, src.path, warnings));
  const conv = makeConv({
    id: 'slack:' + src.idHint,
    app: 'slack',
    surface: src.surface,
    title: src.title,
    createdAt: messages.length ? messages[0].ts : null,
    updatedAt: messages.length ? messages[messages.length - 1].ts : new Date(src.mtimeMs).toISOString(),
    messages: messages,
    path: src.path,
    mtimeMs: src.mtimeMs,
    size: src.size,
  });
  // Own messages that hold only harness text are dropped above. Also then the day is unreadable, not empty.
  if (!conv.messages.length) throw new Error(slackdays.noMessage(src.path));
  return conv;
}

function parseDroidSession(input, src, opts) {
  const parsed = droid.parse(input);
  const messages = normalizeMessages(parsed.messages);
  const sid = safeId(src.sessionId || src.idHint);
  const conv = makeConv({
    id: 'droid:' + sid,
    app: 'droid',
    surface: src.surface || 'cli',
    parentId: src.parentId || null,
    title: parsed.title || src.title || null,
    cwd: parsed.cwd || src.cwd || (opts && opts.cwd) || null,
    createdAt: messages.length ? messages[0].ts : null,
    updatedAt: messages.length ? messages[messages.length - 1].ts : new Date(src.mtimeMs).toISOString(),
    messages: messages,
    path: src.path,
    mtimeMs: src.mtimeMs,
    size: src.size,
  });
  if (src.cloudId) conv.source.cloudId = src.cloudId;
  return withFallbackTitle(conv, sid);
}

function parseWarpChat(src, opts) {
  const chat = warp.loadChat(src);
  const messages = normalizeMessages(chat.messages);
  const sid = safeId(chat.sessionId);
  const conv = makeConv({
    id: 'warp:' + sid,
    app: 'warp',
    surface: src.surface || 'desktop',
    parentId: src.parentId || null,
    title: chat.title || src.title || null,
    cwd: chat.cwd || src.cwd || (opts && opts.cwd) || null,
    createdAt: chat.createdAt || (messages.length ? messages[0].ts : null),
    updatedAt: chat.updatedAt || new Date(src.mtimeMs).toISOString(),
    messages: messages,
    path: src.path,
    subId: src.subId || chat.sessionId,
    mtimeMs: src.mtimeMs,
    size: src.size,
  });
  if (src.cloudId) conv.source.cloudId = src.cloudId;
  return withFallbackTitle(conv, sid);
}

// A copy that `conv pull` made of a chat in a vendor's cloud.
function parseCloudChat(input, src, opts) {
  const parsed = cloudchats.parse(input);
  // Fewer words than there were is no news of the chat: the index keeps what it has of it.
  if (parsed.damaged) throw new Error('unreadable copy of a cloud chat: a line of it is damaged');
  const messages = normalizeMessages(parsed.messages);
  const sid = safeId(src.sessionId || src.idHint);
  const conv = makeConv({
    id: src.app + ':' + sid,
    app: src.app,
    surface: src.surface || 'cloud',
    parentId: src.parentId || null,
    title: parsed.head.title || src.title || null,
    cwd: (opts && opts.cwd) || null,
    createdAt: parsed.head.createdAt || (messages.length ? messages[0].ts : null),
    updatedAt: parsed.head.updatedAt || new Date(src.mtimeMs).toISOString(),
    messages: messages,
    path: src.path,
    mtimeMs: src.mtimeMs,
    size: src.size,
  });
  if (src.insteadOf) conv.source.insteadOf = src.insteadOf;
  return withFallbackTitle(conv, sid);
}

function parseForeignSource(text, src, opts) {
  const normalized = foreign.normalize(src.path, text);
  const messages = (normalized.messages || [])
    .map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      text: cleanMessage(m.text),
      ts: m.ts || null,
      tools: m.tools || [],
      ...(m.images && m.images.length ? { images: m.images } : {}),
      ...toolMark(m),
    }))
    .filter((m) => m.text || m.tools.length);
  // src.tool is the DISCOVERED app (qoder, cursor, aider…); normalized.tool is only the file
  // format (`jsonl`), which must not become the app name.
  const tool = safeStr(src.tool || normalized.tool || 'foreign', 40) || 'foreign';
  const digest = crypto.createHash('sha1').update(src.path).digest('hex').slice(0, 12);
  const conv = makeConv({
    id: 'foreign:' + tool + ':' + digest,
    app: tool,
    // Discoverers may know a tool is a CLI product (Command Code keeps a VS Code extension beside
    // its CLI but one session store); keep their answer instead of flattening everything to local.
    surface: src.surface || 'local',
    title: src.title || null,
    cwd: normalized.cwd || (opts && opts.cwd) || null,
    createdAt: messages.length ? messages[0].ts : null,
    updatedAt: messages.length ? messages[messages.length - 1].ts : new Date(src.mtimeMs).toISOString(),
    messages: messages,
    path: src.path,
    mtimeMs: src.mtimeMs,
    size: src.size,
  });
  return withFallbackTitle(conv, path.basename(src.path));
}

// ---- discovery ----------------------------------------------------------------------------

function statSource(file, kind, extra) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size === 0) return null;
  return Object.assign(
    {
      kind: kind,
      path: file,
      mtimeMs: st.mtimeMs,
      size: st.size,
    },
    extra || {},
  );
}

function walk(dir, depth, visit) {
  if (depth < 0) return;
  let ents;
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  ents.forEach((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, depth - 1, visit);
    else if (e.isFile()) visit(p, e.name);
  });
}

// A folder with chats is there and cannot be read: an entry of `storeIssues`.
function folderIssue(app, dir, e) {
  return { path: dir, app: app, error: 'the folder could not be read (' + causeOf(e) + ')' };
}

function claudeSources(ctx) {
  const root = claudeRoot(ctx);
  let dirs;
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return []; // unreadableFolders() names the root
  }
  const out = [];
  out.issues = [];
  dirs.forEach((d) => {
    if (!d.isDirectory() || d.name.slice(-'.keyflip-bak'.length) === '.keyflip-bak') return;
    const dir = path.join(root, d.name);
    let files;
    try {
      files = fs.readdirSync(dir);
    } catch (e) {
      if (!isMissing(e)) out.issues.push(folderIssue('claude', dir, e));
      return;
    }
    files.forEach((f) => {
      if (f.slice(-6) !== '.jsonl' || f.slice(-10) === '.meta.json') return;
      const id = f.slice(0, -6);
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) return;
      const file = path.join(dir, f);
      let title = null;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(dir, id + '.meta.json'), 'utf8'));
        title = meta && meta.title ? meta.title : null;
      } catch {
        /* title is optional */
      }
      const src = statSource(file, 'claude-local', { app: 'claude', surface: 'cli', idHint: id, title: title });
      if (src) out.push(src);
    });
  });
  return out;
}

const MAX_SUBAGENT_WALK_ENTRIES = 200000;

// The sub-agent transcripts under one session's `subagents/` dir (`state.visited` bounds a whole walk).
function scanSubagentDir(dir, depth, sid, kind, app, out, state) {
  if (depth < 0 || state.visited >= MAX_SUBAGENT_WALK_ENTRIES) return;
  let ents;
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of ents) {
    if (state.visited >= MAX_SUBAGENT_WALK_ENTRIES) break;
    state.visited++;
    if (e.isSymbolicLink()) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      scanSubagentDir(p, depth - 1, sid, kind, app, out, state);
      continue;
    }
    if (!e.isFile()) continue;
    if (!/^agent-[A-Za-z0-9._-]+\.jsonl$/i.test(e.name)) continue;
    if (/\.meta\.json$/i.test(e.name) || /\.checkpoints\.jsonl$/i.test(e.name)) continue;
    const stem = e.name.slice(0, -6);
    const agentId = stem.replace(/^agent-/i, '') || stem;
    const src = statSource(p, kind, {
      app: app,
      surface: 'subagent',
      parentId: sid,
      agentId: agentId,
      idHint: sid + ':' + agentId,
    });
    if (src) out.push(src);
  }
}

function subagentSourcesFromRoot(root, kind, app) {
  let projDirs;
  try {
    projDirs = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  const state = { visited: 0 };
  const MAX_WALK_ENTRIES = MAX_SUBAGENT_WALK_ENTRIES;
  const scanSubdir = function (dir, depth, sid) {
    scanSubagentDir(dir, depth, sid, kind, app, out, state);
  };
  for (const pd of projDirs) {
    if (state.visited >= MAX_WALK_ENTRIES) break;
    if (!pd.isDirectory() || pd.isSymbolicLink() || pd.name.endsWith('.keyflip-bak')) continue;
    const projPath = path.join(root, pd.name);
    let sessDirs;
    try {
      sessDirs = fs.readdirSync(projPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const sd of sessDirs) {
      if (state.visited >= MAX_WALK_ENTRIES) break;
      if (!sd.isDirectory() || sd.isSymbolicLink()) continue;
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sd.name)) continue;
      scanSubdir(path.join(projPath, sd.name, 'subagents'), 2, sd.name);
    }
  }
  // Sort newest-first BEFORE capping so older sub-agent runs never hide recent ones.
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out.slice(0, PER_APP_BUDGET);
}

// ---- the archive (FAB-2914 D4) ---------------------------------------------------------------
//
// `keyflip sessions archive` moves a Claude Code session into `<configDir>/archive/<cwd-key>/`: the transcript as
// `<session>.jsonl.gz`, its sub-agent transcripts as `<session>/subagents/**/agent-*.jsonl.gz` and its saved tool
// outputs as `<session>/tool-results/<name>.gz`. They stay sources (kind claude-archive) with the ids the live
// files had, so show, export, search and image reading keep working. `aliasPath` is where the live file was; while
// that file exists again (restored, or not removed), it is the source and the archived copy is not listed.
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function archiveRoot(ctx) {
  return ctx && ctx.configDir ? path.join(ctx.configDir, 'archive') : null;
}

function readGzJson(file, maxBytes) {
  try {
    const buf = _gzlines.gunzipSmall(file, maxBytes);
    return buf ? JSON.parse(buf.toString('utf8')) : null;
  } catch {
    return null;
  }
}

function archiveSubagentSources(dir, depth, sid, liveDir, out) {
  if (depth < 0) return;
  let ents;
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of ents) {
    if (e.isSymbolicLink()) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      archiveSubagentSources(p, depth - 1, sid, path.join(liveDir, e.name), out);
      continue;
    }
    if (!e.isFile() || !/^agent-[A-Za-z0-9._-]+\.jsonl\.gz$/i.test(e.name)) continue;
    if (/\.checkpoints\.jsonl\.gz$/i.test(e.name)) continue;
    const live = path.join(liveDir, e.name.slice(0, -3));
    if (fs.existsSync(live)) continue;
    const stem = e.name.slice(0, -9);
    const agentId = stem.replace(/^agent-/i, '') || stem;
    const meta = readGzJson(path.join(dir, stem + '.meta.json.gz'), 262144);
    const src = statSource(p, 'claude-archive', {
      app: 'claude',
      surface: 'subagent',
      parentId: sid,
      agentId: agentId,
      idHint: sid + ':' + agentId,
      title: meta && typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim() : null,
      aliasPath: live,
    });
    if (src) out.push(src);
  }
}

function archiveSources(ctx, opts) {
  const root = archiveRoot(ctx);
  if (!root) return [];
  let projs;
  try {
    projs = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const live = claudeRoot(ctx);
  const out = [];
  for (const pd of projs) {
    if (!pd.isDirectory() || pd.isSymbolicLink()) continue;
    const dir = path.join(root, pd.name);
    let files;
    try {
      files = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.isFile() || f.name.slice(-9) !== '.jsonl.gz') continue;
      const sid = f.name.slice(0, -9);
      if (!SESSION_ID_RE.test(sid)) continue;
      const livePath = path.join(live, pd.name, sid + '.jsonl');
      if (!fs.existsSync(livePath)) {
        const meta = readGzJson(path.join(dir, sid + '.meta.json.gz'), 262144);
        const src = statSource(path.join(dir, f.name), 'claude-archive', {
          app: 'claude',
          surface: 'cli',
          idHint: sid,
          title: meta && meta.title ? meta.title : null,
          aliasPath: livePath,
        });
        if (src) out.push(src);
      }
      if (opts && opts.subagents)
        archiveSubagentSources(
          path.join(dir, sid, 'subagents'),
          2,
          sid,
          path.join(live, pd.name, sid, 'subagents'),
          out,
        );
    }
  }
  return out;
}

// The transcripts of one live Claude Code session as sources: the session and its sub-agents (what
// `sessions archive` moves). Same shapes discovery gives them, so ids and source keys match the index.
function claudeSessionSources(ctx, project, sessionId) {
  const out = [];
  if (!SESSION_ID_RE.test(String(sessionId || '')) || !project) return out;
  const dir = path.join(claudeRoot(ctx), project);
  let title = null;
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, sessionId + '.meta.json'), 'utf8'));
    title = meta && meta.title ? meta.title : null;
  } catch {
    /* title is optional */
  }
  const main = statSource(path.join(dir, sessionId + '.jsonl'), 'claude-local', {
    app: 'claude',
    surface: 'cli',
    idHint: sessionId,
    title: title,
  });
  if (main) out.push(main);
  const subs = [];
  scanSubagentDir(path.join(dir, sessionId, 'subagents'), 2, sessionId, 'claude-subagent', 'claude', subs, {
    visited: 0,
  });
  subs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out.concat(subs);
}

function claudeSubagentSources(ctx) {
  return subagentSourcesFromRoot(claudeRoot(ctx), 'claude-subagent', 'claude');
}

function qoderSubagentSources(ctx) {
  return subagentSourcesFromRoot(qoderRoot(ctx), 'qoder-subagent', 'qoder');
}

// A session that Codex archived moves from sessions/ to archived_sessions/ and stays a conversation.
function codexSources(ctx) {
  const out = [];
  const seen = Object.create(null);
  const live = new Set();
  let archived = false;
  const visit = (file, name) => {
    if (!/^rollout-.*\.jsonl(\.zst)?$/i.test(name)) return;
    const compressed = /\.zst$/i.test(name);
    const base = file.replace(/\.zst$/i, '');
    // Prefer the uncompressed twin when both exist (same conversation, less work).
    if (compressed && fs.existsSync(base)) return;
    if (seen[base]) return;
    seen[base] = true;
    const idHint =
      /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl/i.exec(name)?.[1] || path.basename(base);
    // The same session in both folders: Codex is just moving it.
    if (archived && live.has(idHint)) return;
    if (!archived) live.add(idHint);
    const src = statSource(file, 'codex-rollout', { app: 'codex', surface: 'cli', idHint: idHint });
    if (src) out.push(src);
  };
  walk(path.join(codexRoot(ctx), 'sessions'), 6, visit);
  archived = true;
  walk(path.join(codexRoot(ctx), 'archived_sessions'), 6, visit);
  return out;
}

function kiroSources(ctx) {
  const root = kiroRoot(ctx);
  const out = [];
  const cli = path.join(root, 'sessions', 'cli');
  try {
    fs.readdirSync(cli).forEach((f) => {
      if (f.slice(-6) !== '.jsonl') return;
      const file = path.join(cli, f);
      const id = f.slice(0, -6);
      const src = statSource(file, 'kiro-cli', { app: 'kiro', surface: 'cli', idHint: id });
      if (src) out.push(src);
    });
  } catch {
    /* no Kiro CLI sessions */
  }
  // Kiro IDE: ~/.kiro/sessions/<workspace-hash>/sess_<id>/messages.jsonl
  const ide = path.join(root, 'sessions');
  walk(ide, 3, (file, name) => {
    if (name !== 'messages.jsonl') return;
    const dir = path.dirname(file);
    if (path.basename(dir).slice(0, 5) !== 'sess_') return;
    let meta;
    try {
      meta = JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8'));
    } catch {
      meta = null; // optional sibling; the dir name is a valid fallback id
    }
    const idHint = (meta && meta.id) || path.basename(dir);
    const src = statSource(file, 'kiro-ide', {
      app: 'kiro',
      surface: 'desktop',
      idHint: idHint,
      title: meta && meta.title ? meta.title : null,
      meta: meta,
    });
    if (src) out.push(src);
  });
  return out;
}

// Cursor is its own family because one file is many chats: discovery expands every composer, agent
// session and transcript mirror, and a source row carries the session id it stands for.
function cursorSources(ctx) {
  const out = [];
  let found;
  try {
    found = cursor.discover(ctx);
  } catch {
    return out; // a Cursor layout keyflip does not recognise must not hide the other apps
  }
  found.forEach((c) => {
    const kind = c.kind || 'cursor-composer';
    const src = statSource(c.path, kind, {
      app: 'cursor',
      surface: c.surface || 'local',
      // The session id is the identity: stable across runs, so a rebuilt index reuses the chat's
      // chunks and vectors instead of re-embedding the same conversation under a new key.
      idHint: c.composerId,
      title: c.title,
      cwd: c.cwd,
      composerId: c.composerId,
      subId: kind === 'cursor-composer' ? c.composerId : undefined,
    });
    if (src) out.push(src);
  });
  // A store the adapter refused to read yields NO source row, so the per-source error path in the
  // indexer can never mention it. Keep the reason attached; `discover` aggregates it and `conv
  // index` prints it, because "Cursor is not installed" and "Cursor's database is past the read
  // budget" must not look like the same empty result.
  out.issues = (found.skipped || []).map((s) => ({ path: s.file, app: 'cursor', error: s.reason }));
  // A store that yielded chats but whose newest writes could not be replayed is not a skip: it is a
  // degraded read, reported apart so the count of skipped sources stays what it says.
  out.storeWarnings = (found.warnings || []).map((w) => ({ path: w.file, app: 'cursor', error: w.reason }));
  return out;
}

function opencodeSources(ctx) {
  const out = [];
  let found;
  try {
    found = opencode.discover(ctx);
  } catch {
    return out;
  }
  found.forEach((s) => {
    const src = statSource(s.path, 'opencode-db', {
      app: 'opencode',
      surface: s.surface,
      idHint: s.sessionId,
      sessionId: s.sessionId,
      subId: s.subId || s.sessionId,
      title: s.title,
      cwd: s.cwd,
      mtimeMs: s.mtimeMs,
      size: s.size,
    });
    if (src && s.parentId) src.parentId = 'opencode:' + safeId(s.parentId);
    if (src) out.push(src);
  });
  out.issues = (found.skipped || []).map((s) => ({ path: s.file, app: 'opencode', error: s.reason }));
  out.storeWarnings = (found.warnings || []).map((w) => ({ path: w.file, app: 'opencode', error: w.reason }));
  return out;
}

function vscodeChatSources(ctx) {
  const out = [];
  let found;
  try {
    found = vscodechat.discover(ctx);
  } catch {
    return out;
  }
  out.issues = found.unread.map((u) => folderIssue('vscode-chat', u.path, u.error));
  found.forEach((s) => {
    const src = statSource(s.path, 'vscode-chat', {
      app: 'vscode-chat',
      surface: 'desktop',
      idHint: s.sessionId,
      sessionId: s.sessionId,
      cwd: s.cwd,
      mtimeMs: s.mtimeMs,
      size: s.size,
    });
    if (src) out.push(src);
  });
  return out;
}

function coworkSources(ctx) {
  const out = [];
  let found;
  try {
    found = cowork.auditSources(ctx);
  } catch {
    return out;
  }
  found.forEach((s) => {
    const src = statSource(s.path, 'cowork-audit', {
      app: 'cowork',
      surface: 'desktop',
      idHint: s.sessionId,
      sessionId: s.sessionId,
      title: s.title,
      cwd: s.cwd,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      mtimeMs: s.mtimeMs,
      size: s.size,
    });
    if (src) out.push(src);
  });
  return out;
}

function traycerSources(ctx) {
  const out = [];
  let found;
  try {
    found = traycerchat.discover(ctx);
  } catch {
    return out;
  }
  found.forEach((s) => {
    const src = statSource(s.path, 'traycer-chat', {
      app: 'traycer',
      surface: 'desktop',
      epicId: s.epicId,
      fileUuid: s.fileUuid,
      idHint: s.epicId + ':' + s.fileUuid,
      title: s.title,
      mtimeMs: s.mtimeMs,
      size: s.size,
    });
    if (src) out.push(src);
  });
  return out;
}

// One conversation per channel and day of the folder `conv.slackDir` names. `noMessage` marks the issue of a day file
// that is there and gives no message, but is not among the sources: empty, or passed over for the .json of the same day.
function slackSources(ctx) {
  const out = [];
  const found = slackdays.discover(ctx);
  out.issues = found.issues.map((i) => Object.assign({ app: 'slack' }, i));
  const givesNone = (file) =>
    out.issues.push({ app: 'slack', path: file, error: slackdays.noMessage(file), noMessage: true });
  found.days.forEach((d) => {
    // two channel names may fold into one id ("satış" and "satıs"): the hash keeps them apart
    const channel = d.channel.normalize('NFC');
    const plain = safeId(channel);
    const name =
      plain === channel ? plain : plain + '-' + crypto.createHash('sha1').update(channel).digest('hex').slice(0, 6);
    const src = statSource(d.path, 'slack-day', {
      app: 'slack',
      surface: 'chat',
      idHint: name + ':' + d.day,
      title: '#' + channel + ' ' + d.day,
    });
    if (d.passedOver) givesNone(d.passedOver);
    if (!src) {
      if (fs.existsSync(d.path)) givesNone(d.path);
      return;
    }
    if (d.passedOver) src.passedOver = d.passedOver;
    out.push(src);
  });
  return out;
}

// Factory's Droid CLI. A session that another one called is that one's sub-agent.
function droidSources(ctx) {
  const out = [];
  droid.discover(ctx).forEach((s) => {
    const src = statSource(s.path, 'droid-session', {
      app: 'droid',
      surface: s.parentId ? 'subagent' : 'cli',
      idHint: s.sessionId,
      sessionId: s.sessionId,
      title: s.title,
      cwd: s.cwd,
      cloudId: s.sessionId,
    });
    if (!src) return;
    if (s.parentId) src.parentId = 'droid:' + safeId(s.parentId);
    out.push(src);
  });
  return out;
}

// Warp keeps every conversation in one database, so each is a source of its own (`subId`).
function warpSources(ctx) {
  const out = [];
  let found;
  try {
    found = warp.discover(ctx);
  } catch {
    return out;
  }
  found.forEach((s) => {
    const src = statSource(s.path, 'warp-chat', {
      app: 'warp',
      surface: s.parentId ? 'subagent' : 'desktop',
      idHint: s.sessionId,
      sessionId: s.sessionId,
      subId: s.sessionId,
      title: s.title,
      cwd: s.cwd,
      cloudId: s.serverId,
      mtimeMs: s.mtimeMs,
      size: s.size,
      chatFile: s.chatFile,
    });
    if (!src) return;
    if (s.parentId) src.parentId = 'warp:' + safeId(s.parentId);
    out.push(src);
  });
  out.issues = found.skipped.map((s) => ({ path: s.file, app: 'warp', error: s.reason }));
  out.storeWarnings = found.warnings.map((w) => ({ path: w.file, app: 'warp', error: w.reason }));
  return out;
}

// Chats of Warp's and Factory's cloud, from the copies `conv pull` made.
function cloudSources(ctx, app) {
  const out = [];
  let found;
  try {
    found = cloudchats.discover(ctx, app);
  } catch {
    return out;
  }
  found.forEach((s) => {
    const src = statSource(s.path, 'cloud-chat', {
      app: app,
      surface: s.parentId ? 'subagent' : 'cloud',
      idHint: s.sessionId,
      sessionId: s.sessionId,
      title: s.title,
      program: s.program,
      insteadOf: s.insteadOf,
    });
    if (!src) return;
    if (s.parentId) src.parentId = app + ':' + safeId(s.parentId);
    out.push(src);
  });
  out.issues = found.skipped.map((s) => ({ path: s.file, app: app, error: s.reason }));
  return out;
}

function foreignSources(ctx) {
  const out = [];
  let found;
  try {
    found = foreign.discover(ctx);
  } catch {
    return out; // a broken foreign layout must not hide the built-in apps
  }
  found.forEach((f) => {
    const gemini = f.tool === 'gemini' && /transcript\.jsonl$/i.test(f.path);
    const commandCode = f.tool === 'command-code';
    const copilot = f.tool === 'copilot' && /events\.jsonl$/i.test(f.path);
    const grok = f.tool === 'grok' && /chat_history\.jsonl$/i.test(f.path);
    let file = f.path;
    if (gemini) {
      // transcript_full.jsonl carries the same records plus steps an older transcript omitted.
      const full = f.path.replace(/transcript\.jsonl$/i, 'transcript_full.jsonl');
      try {
        if (fs.statSync(full).size >= fs.statSync(f.path).size) file = full;
      } catch {
        /* keep transcript.jsonl */
      }
    }
    let title = null;
    if (commandCode) {
      // Command Code keeps its title beside the log: <sessionId>.meta.json → { title }.
      try {
        const meta = JSON.parse(fs.readFileSync(file.replace(/\.jsonl$/i, '.meta.json'), 'utf8'));
        title = meta && typeof meta.title === 'string' ? meta.title : null;
      } catch {
        /* title is optional */
      }
    }
    const kind = gemini ? 'gemini-transcript' : copilot ? 'copilot-events' : grok ? 'grok-chat' : 'foreign';
    const idHint = gemini
      ? geminiSessionId(file)
      : copilot || grok
        ? path.basename(path.dirname(file))
        : crypto.createHash('sha1').update(f.path).digest('hex').slice(0, 12);
    const src = statSource(file, kind, {
      app: f.tool,
      // Antigravity's ACP server, IDE and root folder write the CLI's transcript layout; the surface says which.
      surface: gemini ? f.surface || 'cli' : commandCode || copilot || grok ? 'cli' : 'local',
      idHint: idHint,
      tool: f.tool,
      title: title,
    });
    if (src) out.push(src);
  });
  return out;
}

function matchesAppFilter(src, want) {
  if (!want) return true;
  if (want.has(src.app)) return true;
  if (src.surface === 'subagent') {
    return want.has(src.app + '-subagent') || want.has(src.app + ' (subagent)');
  }
  return false;
}

function discoveryBucket(src) {
  return src && src.surface === 'subagent' ? (src.app || 'other') + ' (subagent)' : (src && src.app) || 'other';
}

// The folder an app keeps its chats in is there and cannot be read (no permission, or macOS keeps it from this process):
// it has no source to say so, and the app must not look like one that was never used.
function unreadableFolders(ctx, asks) {
  const folders = [
    ['claude', claudeRoot(ctx)],
    ['claude', archiveRoot(ctx)],
    ['codex', path.join(codexRoot(ctx), 'sessions')],
    ['kiro', path.join(kiroRoot(ctx), 'sessions')],
    ['qoder', qoderRoot(ctx)],
    ['cowork', cowork.coworkDir(ctx)],
    ['traycer', path.join(traycerchat.traycerRoot(ctx), 'epic-chat-transcripts')],
    ['droid', droid.root(ctx)],
  ];
  const issues = [];
  folders.forEach(([app, dir]) => {
    if (!dir || !asks(app)) return;
    try {
      fs.readdirSync(dir);
    } catch (e) {
      if (!isMissing(e)) issues.push(folderIssue(app, dir, e));
    }
  });
  return issues;
}

// All readable sources, newest first. `apps` filters by app name when given.
function discover(ctx, opts) {
  opts = opts || {};
  const want = opts.apps && opts.apps.length ? new Set(opts.apps) : null;
  const claudeFamily = claudeSources(ctx);
  const cursorFamily = cursorSources(ctx);
  const opencodeFamily = !want || want.has('opencode') ? opencodeSources(ctx) : [];
  const vscodeFamily = !want || want.has('vscode-chat') ? vscodeChatSources(ctx) : [];
  const coworkFamily = !want || want.has('cowork') ? coworkSources(ctx) : [];
  const claudeSubFamily =
    !opts.excludeSubagents &&
    (!want || want.has('claude') || want.has('claude-subagent') || want.has('claude (subagent)'))
      ? claudeSubagentSources(ctx)
      : [];
  const qoderSubFamily =
    opts.excludeSubagents || (opts.foreign === false && !want)
      ? []
      : !want || want.has('qoder') || want.has('qoder-subagent') || want.has('qoder (subagent)')
        ? qoderSubagentSources(ctx)
        : [];
  const traycerFamily = !want || want.has('traycer') ? traycerSources(ctx) : [];
  const slackFamily = !want || want.has('slack') ? slackSources(ctx) : [];
  const asks = (app) => !want || want.has(app) || want.has(app + '-subagent') || want.has(app + ' (subagent)');
  const droidFamily = asks('droid') ? droidSources(ctx) : [];
  const warpFamily = asks('warp') ? warpSources(ctx) : [];
  const cloudFamilies = ['droid', 'warp'].filter(asks).map((app) => cloudSources(ctx, app));
  const cloudFamily = cloudFamilies.flat();
  // A copy is among them only when it holds all the words that are here of the same chat, so it stands in for that.
  const copied = new Set(cloudFamily.map((s) => s.app + ':' + s.sessionId));
  const notCopied = (s) => !s.cloudId || !copied.has(s.app + ':' + s.cloudId);
  const all = []
    .concat(claudeFamily)
    .concat(claudeSubFamily)
    .concat(codexSources(ctx))
    .concat(kiroSources(ctx))
    .concat(cursorFamily)
    .concat(opencodeFamily)
    .concat(vscodeFamily)
    .concat(coworkFamily)
    .concat(traycerFamily)
    .concat(slackFamily)
    .concat(droidFamily.filter(notCopied))
    .concat(warpFamily.filter(notCopied))
    .concat(cloudFamily)
    .concat(qoderSubFamily)
    .concat(
      !want || want.has('claude') || want.has('claude-subagent') || want.has('claude (subagent)')
        ? archiveSources(ctx, { subagents: !opts.excludeSubagents })
        : [],
    )
    .concat(opts.foreign === false ? [] : foreignSources(ctx));
  const seen = new Set();
  const candidates = [];
  for (const src of all) {
    if (opts.excludeSubagents && src.surface === 'subagent') continue;
    if (want && !matchesAppFilter(src, want)) continue;
    // The dedupe key is the CHAT, not the file: a Cursor store contributes many sources with one
    // path, and keying on the path would collapse months of work into the first composer.
    const key = src.composerId ? path.resolve(src.path) + '#' + src.composerId : sourceKey(src);
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(src);
  }
  // Sort newest-first BEFORE capping so a tool discovered late or a huge Kiro backlog never
  // starves newer chats across other tools.
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const cfgBudget = ctx && ctx.configDir ? _config.get(ctx, 'conv.sourceBudget') : 0;
  const budget = opts.limitSources || opts.sourceBudget || cfgBudget || 0;
  const perAppCap = opts.perAppBudget > 0 ? opts.perAppBudget : budget > 0 ? PER_APP_BUDGET : Infinity;
  const appCounts = Object.create(null);
  const appAllowed = [];
  for (const src of candidates) {
    const app = discoveryBucket(src);
    const n = appCounts[app] || 0;
    if (n >= perAppCap) continue;
    appCounts[app] = n + 1;
    appAllowed.push(src);
  }
  let out;
  if (!(budget > 0) || appAllowed.length <= budget) {
    out = appAllowed;
  } else {
    const byApp = new Map();
    for (const src of appAllowed) {
      const app = discoveryBucket(src);
      let list = byApp.get(app);
      if (!list) byApp.set(app, (list = []));
      list.push(src);
    }
    if (budget < byApp.size) {
      out = appAllowed.slice(0, budget);
    } else {
      const minPerApp = Math.max(1, Math.floor(budget / Math.max(2, byApp.size * 2)));
      const picked = new Set();
      out = [];
      for (const list of byApp.values()) {
        const take = Math.min(minPerApp, list.length);
        for (let i = 0; i < take; i++) {
          picked.add(list[i]);
          out.push(list[i]);
        }
      }
      for (const src of appAllowed) {
        if (out.length >= budget) break;
        if (picked.has(src)) continue;
        picked.add(src);
        out.push(src);
      }
      out.sort((a, b) => b.mtimeMs - a.mtimeMs);
    }
  }
  out.totalCandidates = candidates.length;
  out.truncated = Math.max(0, candidates.length - out.length);
  // Store-level refusals and degraded reads travel with the source list for the index report to
  // print — but only when this run actually asked for Cursor, so `--app claude` does not inherit
  // another app's complaint.
  const askedCursor = !want || want.has('cursor');
  const askedOpencode = !want || want.has('opencode');
  const issues = unreadableFolders(ctx, asks);
  const storeWarnings = [];
  if (askedCursor) {
    issues.push.apply(issues, cursorFamily.issues || []);
    storeWarnings.push.apply(storeWarnings, cursorFamily.storeWarnings || []);
  }
  if (askedOpencode) {
    issues.push.apply(issues, opencodeFamily.issues || []);
    storeWarnings.push.apply(storeWarnings, opencodeFamily.storeWarnings || []);
  }
  if (asks('claude')) issues.push.apply(issues, claudeFamily.issues || []);
  issues.push.apply(issues, vscodeFamily.issues || []);
  issues.push.apply(issues, slackFamily.issues || []);
  issues.push.apply(issues, warpFamily.issues || []);
  cloudFamilies.forEach((family) => issues.push.apply(issues, family.issues || []));
  storeWarnings.push.apply(storeWarnings, warpFamily.storeWarnings || []);
  out.storeIssues = issues;
  out.storeWarnings = storeWarnings;
  return out;
}

// Load one source into the canonical shape.
function load(ctx, src, opts) {
  opts = opts || {};
  // Cursor's stores are SQLite databases or its own JSONL mirror, not the text formats below:
  // reading a 100 MB vscdb as a string would hit the text size cap and decode megabytes of non-chat
  // state. The adapter opens them itself, for every one of its three kinds.
  if (src.kind === 'cursor-composer' || src.kind === 'cursor-agent' || src.kind === 'cursor-transcript')
    return parseCursorChat(ctx, src, opts);
  if (src.kind === 'opencode-db') return parseOpencodeChat(ctx, src, opts);
  if (src.kind === 'warp-chat') return parseWarpChat(src, opts);
  // Stream uncompressed line-based sources (.jsonl, Aider .md) so sessions >160 MB (e.g. long
  // Claude Code or Kiro IDE transcripts) parse cleanly without hitting V8's string limit.
  const canStream =
    src.kind === 'claude-local' ||
    src.kind === 'claude-archive' ||
    src.kind === 'claude-subagent' ||
    src.kind === 'qoder-subagent' ||
    src.kind === 'codex-rollout' ||
    src.kind === 'kiro-cli' ||
    src.kind === 'kiro-ide' ||
    src.kind === 'gemini-transcript' ||
    src.kind === 'copilot-events' ||
    src.kind === 'grok-chat' ||
    src.kind === 'vscode-chat' ||
    src.kind === 'cowork-audit' ||
    src.kind === 'traycer-chat' ||
    src.kind === 'droid-session' ||
    src.kind === 'cloud-chat' ||
    (src.kind === 'foreign' && /\.(jsonl|md)$/i.test(src.path));
  const warnings = [];
  const streamOpts = Object.assign({}, opts);
  if (canStream) streamOpts.maxStreamBytes = streamLimit(ctx, opts);
  if (streamOpts.endByte === undefined && typeof src.size === 'number' && src.size > 0) streamOpts.endByte = src.size;
  const input = canStream ? readSourceInput(src.path, streamOpts, warnings) : readText(src.path);
  let conv;
  if (CLAUDE_KINDS.has(src.kind)) conv = parseClaudeLocal(input, src, opts);
  else if (src.kind === 'codex-rollout')
    conv = parseCodexRollout(input, src, Object.assign({}, opts, { titles: opts.titles || codexTitles(ctx) }));
  else if (src.kind === 'kiro-cli') conv = parseKiroCli(input, src, opts);
  else if (src.kind === 'kiro-ide') conv = parseKiroIde(input, src, opts);
  else if (src.kind === 'gemini-transcript') conv = parseGeminiTranscript(input, src, opts);
  else if (src.kind === 'copilot-events') conv = parseCopilotSession(input, src, opts);
  else if (src.kind === 'grok-chat') conv = parseGrokSession(input, src, opts);
  else if (src.kind === 'vscode-chat') conv = parseVscodeChat(input, src, opts);
  else if (src.kind === 'cowork-audit') conv = parseCoworkAudit(input, src, opts);
  else if (src.kind === 'traycer-chat') conv = parseTraycer(input, src, opts);
  else if (src.kind === 'slack-day') conv = parseSlackDay(ctx, input, src, warnings);
  else if (src.kind === 'droid-session') conv = parseDroidSession(input, src, opts);
  else if (src.kind === 'cloud-chat') conv = parseCloudChat(input, src, opts);
  else conv = parseForeignSource(input, src, opts);
  if (warnings.length) {
    conv.warnings = (conv.warnings || []).concat(warnings.map((w) => Object.assign({ app: conv.app }, w)));
  }
  return conv;
}

// Metadata for every source. Parsing is required for honest titles/counts; callers
// that only need a directory listing can pass `fast` to skip empty sources.
function list(ctx, opts) {
  opts = opts || {};
  const rows = [];
  const errors = [];
  discover(ctx, opts).forEach((src) => {
    try {
      const c = load(ctx, src, opts);
      const row = {
        id: c.id,
        app: c.app,
        surface: c.surface,
        title: c.title,
        cwd: c.cwd,
        account: c.account,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        counts: c.counts,
        source: c.source,
        hash: c.hash,
      };
      if (c.parentId) row.parentId = c.parentId;
      if (c.remoteTitle !== undefined) row.remoteTitle = c.remoteTitle;
      rows.push(row);
    } catch (e) {
      errors.push({ path: src.path, app: src.app, error: (e && e.message) || String(e) });
    }
  });
  rows.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return { conversations: rows, errors: errors };
}

function matchRef(rows, ref) {
  const s = String(ref == null ? '' : ref).trim();
  if (!s) return { match: null, reason: 'empty' };
  const exact = rows.filter((r) => r.id === s);
  if (exact.length === 1) return { match: exact[0] };
  const pref = rows.filter((r) => r.id.indexOf(s) === 0 || r.id.split(':').pop().indexOf(s) === 0);
  if (pref.length === 1) return { match: pref[0] };
  if (pref.length > 1) return { match: null, reason: 'ambiguous', candidates: pref.slice(0, 10) };
  const low = s.toLowerCase();
  const titled = rows.filter(
    (r) =>
      String(r.title || '')
        .toLowerCase()
        .indexOf(low) !== -1,
  );
  if (titled.length === 1) return { match: titled[0] };
  if (titled.length > 1) return { match: null, reason: 'ambiguous', candidates: titled.slice(0, 10) };
  return { match: null, reason: 'not-found' };
}

// Resolve an id/prefix/title to one source and load it. Ambiguity is an error, not
// a silent first hit — transferring the wrong conversation is worse than retrying.
function get(ctx, ref, opts) {
  const r = list(ctx, opts);
  const m = matchRef(r.conversations, ref);
  if (!m.match) {
    const e = new Error(
      m.reason === 'ambiguous'
        ? "'" + ref + "' matches several conversations — use more of the id"
        : "no conversation matching '" + ref + "'",
    );
    e.code = m.reason === 'ambiguous' ? 'CONV_AMBIGUOUS' : 'CONV_NOT_FOUND';
    e.candidates = m.candidates || [];
    throw e;
  }
  const wantKey = sourceKey(m.match.source);
  const src = discover(ctx, opts).find((s) => sourceKey(s) === wantKey);
  if (!src) {
    const e = new Error('the source for ' + m.match.id + ' disappeared');
    e.code = 'CONV_SOURCE_GONE';
    throw e;
  }
  return load(ctx, src, opts);
}

function find(ctx, ref, opts) {
  return matchRef(list(ctx, opts).conversations, ref);
}

// Load one source straight from its file path. Used when a cheap catalog lookup already
// resolved the source: stat-only discovery, then parse just that file.
function loadPath(ctx, file, opts) {
  const want = path.resolve(file);
  const wantSub = opts && opts.subId ? String(opts.subId) : null;
  const wantKey = wantSub ? want + '#' + wantSub : want;
  const srcs = discover(ctx, Object.assign({}, opts, { apps: null }));
  // An archived session answers for the live path it came from, and a restored one for its archive path.
  const live = liveOfArchived(ctx, want);
  const src = wantSub
    ? srcs.find((s) => sourceKey(s) === wantKey)
    : srcs.find((s) => path.resolve(s.path) === want) ||
      srcs.find((s) => s.aliasPath && path.resolve(s.aliasPath) === want) ||
      (live ? srcs.find((s) => path.resolve(s.path) === live) : null);
  if (!src) {
    const e = new Error('the source for this conversation is no longer on disk: ' + file);
    e.code = 'CONV_SOURCE_GONE';
    throw e;
  }
  return load(ctx, src, opts);
}

// The live path an archive file stands for (`<archive>/<key>/<sid>.jsonl.gz` -> `<projects>/<key>/<sid>.jsonl`).
function liveOfArchived(ctx, file) {
  const root = archiveRoot(ctx);
  if (!root || !_gzlines.isGz(file)) return null;
  const rel = path.relative(path.resolve(root), path.resolve(file));
  if (!rel || rel.indexOf('..') === 0 || path.isAbsolute(rel)) return null;
  return path.join(path.resolve(claudeRoot(ctx)), rel.slice(0, -3));
}

// The archive path a live Claude Code file is kept under while archived (the reverse of liveOfArchived).
function archivedOfLive(ctx, file) {
  const root = archiveRoot(ctx);
  if (!root || !file) return null;
  const rel = path.relative(path.resolve(claudeRoot(ctx)), path.resolve(file));
  if (!rel || rel.indexOf('..') === 0 || path.isAbsolute(rel)) return null;
  return path.join(path.resolve(root), rel + '.gz');
}

export {
  safeId,
  SCHEMA_VERSION,
  MAX_FILE_BYTES,
  MAX_STREAM_BYTES,
  MAX_MESSAGE_CHARS,
  PER_APP_BUDGET,
  streamLimit,
  sourceKey,
  idBeforeRead,
  discover,
  load,
  loadPath,
  list,
  get,
  find,
  matchRef,
  countsOf,
  codexTitles,
  claudeRoot,
  qoderRoot,
  codexRoot,
  kiroRoot,
  claudeSubagentSources,
  claudeSessionSources,
  archiveSources,
  archiveRoot,
  archivedOfLive,
  liveOfArchived,
  qoderSubagentSources,
  traycerSources,
  slackSources,
  droidSources,
  warpSources,
  cloudSources,
  readText,
  forEachLine,
  isInjected,
  makeConv,
  withFallbackTitle,
};
