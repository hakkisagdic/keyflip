// Turn a Claude Code session transcript (JSONL of message events) into a clean, shareable
// document — markdown or a self-contained HTML chat view — for offline review, archiving, or
// sharing. Zero-dep; tool noise is summarized ("used Read, Bash"), not dumped.
// Images (FAB-665): an image block becomes a short text label on its message plus `images`
// metadata (hash, type, size); the base64 payload never enters a parsed message.
import * as _images from './convimages.js';
import * as _raw from './convraw.js';
import { cutShown } from './remotemask.js';

const DEFAULT_MAX_MESSAGE_CHARS = 200000;
const DEFAULT_MAX_MESSAGES = 20000;
const DEFAULT_MAX_TEXT_BYTES = 256 * 1024 * 1024;

function makeState(opts) {
  opts = opts || {};
  return {
    messages: [],
    cwd: null,
    textBytes: 0,
    maxMessageChars: opts.maxMessageChars > 0 ? opts.maxMessageChars : DEFAULT_MAX_MESSAGE_CHARS,
    maxMessages: opts.maxMessages > 0 ? opts.maxMessages : DEFAULT_MAX_MESSAGES,
    maxTextBytes: opts.maxTextBytes > 0 ? opts.maxTextBytes : DEFAULT_MAX_TEXT_BYTES,
    // FAB-2914 D2: what the conversation leaves out goes to this sink (the raw layer), when there is one.
    raw: typeof opts.raw === 'function' ? opts.raw : null,
    // The raw layer's own read: the messages are only counted (for the caps), not kept, and images are not decoded.
    rawOnly: typeof opts.raw === 'function' && opts.rawOnly === true,
    count: 0,
    toolNames: new Map(),
  };
}

// The first `max` characters as a string of their own: a plain slice() keeps the whole text it was cut from in memory.
// A secret that the cut goes through is masked: half of one matches no rule later.
function cutText(s, max) {
  return JSON.parse(JSON.stringify(cutShown(s, max)));
}

function tsOf(j) {
  return typeof j.timestamp === 'string'
    ? j.timestamp
    : typeof j._audit_timestamp === 'string'
      ? j._audit_timestamp
      : null;
}

// Every block of a message the conversation does not keep, as raw items. `whole` is set for a message the
// caps leave out altogether: its text goes too.
function feedRaw(state, role, c, ts, whole) {
  const sink = state.raw;
  if (typeof c === 'string') {
    if (whole) _raw.emit(sink, 'beyond-cap', c, ts, role);
    else if (c.length > state.maxMessageChars) _raw.emit(sink, 'overflow', c.slice(state.maxMessageChars), ts, role);
    return;
  }
  if (!Array.isArray(c)) return;
  const texts = [];
  for (const b of c) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text);
    else if (b.type === 'document' && b.source && (b.source.type === 'text' || b.source.type === 'content'))
      _raw.emit(sink, 'attachment', b.source.data || _raw.textOfBlocks(b.source.content), ts, b.title);
    else if (b.type === 'thinking' && typeof b.thinking === 'string') _raw.emit(sink, 'thinking', b.thinking, ts);
    else if (b.type === 'tool_use') {
      if (b.id && b.name) {
        if (state.toolNames.size >= 50000) state.toolNames.clear();
        state.toolNames.set(b.id, b.name);
      }
      _raw.emit(sink, 'tool-input', _raw.flattenValue(b.input), ts, b.name);
    } else if (b.type === 'tool_result') {
      _raw.emit(sink, 'tool-output', _raw.textOfBlocks(b.content), ts, state.toolNames.get(b.tool_use_id) || null);
    }
  }
  if (!texts.length) return;
  const all = texts.join('\n');
  if (whole) _raw.emit(sink, 'beyond-cap', all, ts, role);
  else if (all.length > state.maxMessageChars) _raw.emit(sink, 'overflow', all.slice(state.maxMessageChars), ts, role);
}

// Did the app or a tool write this row, whoever's role it has? Cowork calls `isMeta` `isSynthetic`. A sub-agent gets its words
// from the tool that started it.
function isToolRow(j, role, content) {
  if (j.isMeta === true || j.isSynthetic === true || (role !== 'user' && role !== 'assistant')) return true;
  if (role === 'user' && (j.isSidechain === true || j.parent_tool_use_id)) return true;
  return Array.isArray(content) && content.some(isToolResult);
}

const isToolResult = (b) => !!b && b.type === 'tool_result';

// Claude Code keeps two things of the person in rows of their own (`type: 'attachment'`), beside what it adds itself:
//   queued_command  words that were sent while the agent was at work. They reach the model in that row and in no user row.
//   file            a file named with @, with its text or bytes as they were then.
// -> the row as a message, or null for all other attachments (reminders, lists of tools, news of a background task).
function attachedRow(j, state) {
  const a = j.attachment;
  if (!a || typeof a !== 'object') return null;
  if (a.type === 'queued_command') {
    if (a.commandMode && a.commandMode !== 'prompt') return null;
    const text = typeof a.prompt === 'string' ? a.prompt : JSON.stringify(a.prompt || '');
    if (!a.prompt || state.lastUser === text) return null;
    // The app queues words of its own in the same way and marks them.
    const byApp = a.isMeta === true || !!(a.origin && a.origin.kind && a.origin.kind !== 'human');
    return Object.assign({}, j, {
      type: 'user',
      isMeta: j.isMeta === true || byApp,
      message: { role: 'user', content: a.prompt },
    });
  }
  const c = a.type === 'file' && a.content && typeof a.content === 'object' ? a.content : null;
  // A long PDF named with @ is only pointed to, with its number of pages.
  const f = a.type === 'pdf_reference' ? a : c && c.file && typeof c.file === 'object' ? c.file : null;
  if (!f) return null;
  const title = String(a.displayPath || a.filename || f.filePath || '')
    .split(/[\\/]/)
    .pop();
  let block = null;
  if (f === a) block = { type: 'document', title: title, source: { type: 'file', media_type: 'application/pdf' } };
  else if (c.type === 'image' && typeof f.base64 === 'string') block = { type: 'image', file: f, title: title };
  else if (typeof f.base64 === 'string')
    block = {
      type: 'document',
      title: title,
      source: { type: 'base64', media_type: c.type === 'pdf' ? 'application/pdf' : f.type, data: f.base64 },
    };
  // A text file of the project is on the disk anyway and may hold secrets: the raw layer keeps its text, masked, and no
  // copy goes into the store.
  else {
    const text = f.cells ? _raw.flattenValue(f.cells) : typeof f.content === 'string' ? f.content : ''; // `cells`: a notebook
    if (text) block = { type: 'document', title: title, labelOnly: true, source: { type: 'text', data: text } };
  }
  if (!block) return null;
  // As the agent's side of the turn, like a screenshot that a tool made: a row of the user would cut the question from
  // its answer.
  return Object.assign({}, j, { type: 'assistant', isMeta: true, message: { role: 'assistant', content: [block] } });
}

function feedLine(line, state) {
  if (!line || !line.trim()) return;
  const capped = state.count >= state.maxMessages || state.textBytes >= state.maxTextBytes;
  if (capped && !state.raw) return;
  let j;
  try {
    j = JSON.parse(line);
  } catch (e) {
    return;
  }
  if (!state.cwd && typeof j.cwd === 'string') state.cwd = j.cwd;
  if (j.type === 'attachment') j = attachedRow(j, state);
  if (!j) return;
  const m = j.message;
  if (!m || (j.type !== 'user' && j.type !== 'assistant')) return;
  const role = m.role || j.type;
  const c = m.content;
  if (state.raw) feedRaw(state, role, c, tsOf(j), capped);
  if (capped) return;
  const maxChars = state.maxMessageChars;
  let text = '';
  const tools = [];
  let images = null;
  if (typeof c === 'string') {
    text = c.length > maxChars ? cutText(c, maxChars) : c;
  } else if (Array.isArray(c)) {
    c.forEach(function (b) {
      if (!b || typeof b !== 'object') return;
      if (b.type === 'text' && b.text && text.length < maxChars) {
        const piece = (text ? '\n' : '') + b.text;
        const room = maxChars - text.length;
        text += piece.length > room ? cutText(piece, room) : piece;
      } else if (b.type === 'tool_use' && b.name) {
        tools.push(b.name);
      } else if (!state.rawOnly && (b.type === 'image' || b.type === 'document' || b.type === 'tool_result')) {
        const found = _images.fromContent(b.type === 'tool_result' ? b.content : [b], {
          tool: b.type === 'tool_result',
        });
        if (found.length) images = (images || []).concat(found);
      }
    });
  }
  text = text.trim();
  if (text.length > maxChars) text = text.slice(0, maxChars);
  if (images) text = _images.withLabels(text, images);
  if (!text && !tools.length) return; // pure tool-result turns are noise — skip
  const addBytes = Buffer.byteLength(text, 'utf8');
  if (state.textBytes + addBytes > state.maxTextBytes && state.count > 0) {
    state.textBytes = state.maxTextBytes;
    // Left out by the text cap: the raw layer keeps the message's text (its tool blocks went in above).
    if (state.raw && Array.isArray(c))
      feedRaw(
        state,
        role,
        c.filter((b) => b && b.type === 'text'),
        tsOf(j),
        true,
      );
    else if (state.raw) feedRaw(state, role, c, tsOf(j), true);
    return;
  }
  if (role === 'user') state.lastUser = typeof c === 'string' ? c : JSON.stringify(c);
  state.textBytes += addBytes;
  const msg = {
    role: role,
    text: text,
    tools: tools,
    ts: tsOf(j),
  };
  if (images) msg.images = images;
  // The app wrote this text, not the person: what a command file or a hook printed, or a word beside the result of a tool.
  if (isToolRow(j, role, c)) msg.fromTool = true;
  state.count++;
  if (!state.rawOnly) state.messages.push(msg);
}

function finishParse(state) {
  const messages = state.messages;
  const counts = {
    messages: messages.length,
    user: messages.filter(function (m) {
      return m.role === 'user';
    }).length,
    assistant: messages.filter(function (m) {
      return m.role === 'assistant';
    }).length,
  };
  return { messages: messages, cwd: state.cwd, counts: counts };
}

function createParser(opts) {
  const state = makeState(opts);
  return {
    feedLine: function (line) {
      feedLine(line, state);
    },
    finish: function () {
      return finishParse(state);
    },
  };
}

// Parse a transcript's JSONL into { messages: [{role, text, tools, ts}], cwd, counts }.
// Accepts either a string/Buffer or a streaming line reader `function (onLine)` so 180 MB+
// sessions can be parsed line-by-line without allocating a whole-file string.
function parse(jsonl, opts) {
  const state = makeState(opts);
  if (typeof jsonl === 'function') {
    jsonl(function (line) {
      feedLine(line, state);
    });
    return finishParse(state);
  }
  String(jsonl == null ? '' : jsonl)
    .split('\n')
    .forEach(function (line) {
      feedLine(line, state);
    });
  return finishParse(state);
}

// Untrusted role (a foreign JSONL sets it verbatim) — clamp unknown roles to a sanitized label
// so it can't carry markup/newlines into the markdown or (with esc, below) the HTML.
function who(role) {
  return role === 'assistant'
    ? 'Claude'
    : role === 'user'
      ? 'You'
      : String(role == null ? '' : role)
          .replace(/[^\w .-]/g, '')
          .slice(0, 20) || 'agent';
}
function shortTs(ts) {
  return ts ? String(ts).slice(0, 16).replace('T', ' ') : '';
}

// Markdown image lines for a message: opts.imageLinks maps an image hash to a relative href.
function mdImages(m, links) {
  if (!links || !m.images) return [];
  const out = [];
  m.images.forEach(function (im) {
    const href = im.hash && links.get(im.hash);
    if (href) out.push((_images.isPicture(im.mediaType) ? '![' : '[') + mdAlt(im) + '](' + encodeURI(href) + ')');
  });
  return out;
}
function mdAlt(im) {
  return String(im.alt || im.name || im.mediaType || 'image').replace(/[[\]\n\r]/g, ' ');
}
// HTML <img> tags for a message: opts.imageSrc maps an image hash to a src (a data: URI).
function htmlImages(m, srcs) {
  if (!srcs || !m.images) return '';
  return m.images
    .map(function (im) {
      const src = im.hash && srcs.get(im.hash);
      if (src && !_images.isPicture(im.mediaType))
        return (
          '<a style="display:block;margin-top:8px" download="' +
          esc(mdAlt(im)).replace(/"/g, '&quot;') +
          '" href="' +
          esc(src) +
          '">' +
          esc(mdAlt(im)) +
          '</a>'
        );
      return src
        ? '<img style="display:block;max-width:100%;margin-top:8px;border-radius:8px" alt="' +
            esc(mdAlt(im)).replace(/"/g, '&quot;') +
            '" src="' +
            esc(src) +
            '">'
        : '';
    })
    .join('');
}

// Render as Markdown. opts: { id, imageLinks? }.
function toMarkdown(parsed, opts) {
  opts = opts || {};
  const lines = ['# Session ' + (opts.id ? '`' + opts.id.slice(0, 8) + '`' : '')];
  const meta = [];
  if (parsed.cwd) meta.push(parsed.cwd);
  meta.push(
    parsed.counts.messages + ' messages (' + parsed.counts.user + ' you / ' + parsed.counts.assistant + ' Claude)',
  );
  lines.push('> ' + meta.join(' · '), '');
  parsed.messages.forEach(function (m) {
    lines.push('### ' + who(m.role) + (m.ts ? '  ' + '`' + shortTs(m.ts) + '`' : ''));
    if (m.text) lines.push('', m.text);
    const imgs = mdImages(m, opts.imageLinks);
    if (imgs.length) lines.push('', imgs.join('\n'));
    if (m.tools.length) lines.push('', '_→ used ' + dedupe(m.tools).join(', ') + '_');
    lines.push('');
  });
  return lines.join('\n');
}
function dedupe(a) {
  const seen = {};
  return a.filter(function (x) {
    if (seen[x]) return false;
    seen[x] = 1;
    return true;
  });
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>]/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c];
  });
}

// Render as a self-contained HTML chat view (no script, no external assets).
function toHtml(parsed, opts) {
  opts = opts || {};
  const bubbles = parsed.messages
    .map(function (m) {
      const cls = m.role === 'assistant' ? 'a' : 'u';
      const tools = m.tools.length ? '<div class="tools">→ used ' + esc(dedupe(m.tools).join(', ')) + '</div>' : '';
      const body = m.text ? '<div class="body">' + esc(m.text).replace(/\n/g, '<br>') + '</div>' : '';
      return (
        '<div class="msg ' +
        cls +
        '"><div class="who">' +
        esc(who(m.role)) +
        (m.ts ? ' <span class="ts">' + esc(shortTs(m.ts)) + '</span>' : '') +
        '</div>' +
        body +
        htmlImages(m, opts.imageSrc) +
        tools +
        '</div>'
      );
    })
    .join('');
  const sub = [parsed.cwd ? esc(parsed.cwd) : null, parsed.counts.messages + ' messages'].filter(Boolean).join(' · ');
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>keyflip session ' +
    esc((opts.id || '').slice(0, 8)) +
    '</title>' +
    '<style>' +
    HTML_STYLE +
    '</style></head><body>' +
    '<header><h1>⚡ keyflip <span class="dim">session ' +
    esc((opts.id || '').slice(0, 8)) +
    '</span></h1><div class="dim">' +
    sub +
    '</div></header>' +
    '<main>' +
    (bubbles || '<p class="dim">No messages.</p>') +
    '</main>' +
    '<footer class="dim">Exported by keyflip · read-only</footer></body></html>'
  );
}

const HTML_STYLE = [
  ':root{--bg:#0f1115;--u:#1e3a5f;--a:#1a1d24;--fg:#e6e8ec;--dim:#8b909a;--bar:#2a2e37}',
  '@media(prefers-color-scheme:light){:root{--bg:#f6f7f9;--u:#dbeafe;--a:#fff;--fg:#1a1d24;--dim:#6b7280;--bar:#e5e7eb}}',
  '*{box-sizing:border-box}body{margin:0;font:15px/1.6 -apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--fg)}',
  'header{padding:16px 22px;border-bottom:1px solid var(--bar);position:sticky;top:0;background:var(--bg)}header h1{font-size:17px;margin:0}',
  'main{padding:18px 22px;max-width:820px;margin:0 auto;display:flex;flex-direction:column;gap:12px}',
  '.msg{border:1px solid var(--bar);border-radius:12px;padding:12px 14px}.msg.u{background:var(--u)}.msg.a{background:var(--a)}',
  '.who{font-weight:600;font-size:12px;margin-bottom:6px}.ts{color:var(--dim);font-weight:400}',
  '.body{white-space:normal;word-wrap:break-word;overflow-wrap:anywhere}.tools{margin-top:8px;font-size:12px;color:var(--dim);font-style:italic}',
  '.dim{color:var(--dim)}footer{padding:14px 22px;border-top:1px solid var(--bar);font-size:12px}',
  '@media(max-width:600px){header{padding:12px 14px}header h1{font-size:15px}main{padding:12px 14px;gap:10px}.msg{padding:10px 12px}footer{padding:12px 14px}}',
].join('');

export { parse, createParser, isToolRow, cutText, toMarkdown, toHtml, mdImages, htmlImages };
