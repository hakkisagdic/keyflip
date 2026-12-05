// Images inside conversations (FAB-665). Transcripts hold pasted screenshots as content blocks
// (Claude Code `{type:'image', source:{type:'base64', media_type, data}}`, the Read tool's
// `{type:'image', file:{base64, type}}`, Codex `{type:'input_image', image_url:'data:…'}`, Gemini
// `{inlineData:{mimeType, data}}`, Kiro `{kind:'image', data:{…}}`). Some chats only make sense
// with their images, so two things must hold:
//   1. Search can find them. A parsed message gets a short TEXT LABEL per image
//      (`[image: image/png, 800x600, 45 KB, #1a2b3c4d]`) appended to its text, and a small
//      `images` array of metadata. The label is what BM25 and the embeddings see; the bytes are
//      never copied into a message, the index, or a log.
//   2. Moving a conversation keeps them. Writers (export, handoff bundle, thread mirror) ask
//      collect() for the bytes of the images they need; it streams the SOURCE transcript once and
//      decodes only the wanted hashes, under a per-conversation byte cap. Whatever is not carried
//      is counted and reported, never dropped silently.
// Zero-dep; no OCR, no model, no network.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { StringDecoder } from 'string_decoder';

const DEFAULT_MAX_BYTES = 20 * 1024 * 1024; // per conversation, config `conv.imageMaxBytes`
const MAX_DEPTH = 8;
const MAX_ALT = 80;
const LABEL_RE = /\[image: [a-z0-9.+-]+\/[a-z0-9.+-]+[^\]\n]*\]/gi;
const HAS_LABEL_RE = /\[image: [a-z0-9.+-]+\/[a-z0-9.+-]+[^\]\n]*\]/i;
// Cheap pre-filter for a raw JSONL line: only lines that can hold an image block are parsed.
const LINE_HINT_RE = /"(?:type|kind)"\s*:\s*"(?:input_)?image"|"inlineData"|"image_url"/;

const EXT = Object.assign(Object.create(null), {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
  'image/heic': 'heic',
});

function extOf(mediaType) {
  return EXT[String(mediaType || '').toLowerCase()] || 'bin';
}

function safeMediaType(mt) {
  const s = String(mt || '')
    .toLowerCase()
    .trim();
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(s) ? s : 'image/unknown';
}

function oneLine(s, max) {
  const t = String(s == null ? '' : s)
    .replace(/[\s\]\[]+/g, ' ')
    .trim();
  return t.length > max ? t.slice(0, max).trimEnd() + '…' : t;
}

function parseDataUrl(url) {
  if (typeof url !== 'string' || url.slice(0, 5) !== 'data:') return null;
  const comma = url.indexOf(',');
  if (comma < 0) return null;
  const head = url.slice(5, comma);
  if (!/;base64$/i.test(head)) return null;
  return { mediaType: head.replace(/;base64$/i, '').split(';')[0], data: url.slice(comma + 1) };
}

function basenameOf(ref) {
  const s = String(ref || '');
  if (!s || s.slice(0, 5) === 'data:') return null;
  const clean = s.split(/[?#]/)[0];
  const b = clean.split(/[\\/]/).pop();
  return b ? oneLine(b, MAX_ALT) : null;
}

// Recognise one block. Returns { mediaType, data?, name?, alt? } (data = base64 string) or null.
function blockImage(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  const alt = typeof b.alt === 'string' ? b.alt : typeof b.caption === 'string' ? b.caption : null;
  const named =
    typeof b.name === 'string'
      ? b.name
      : typeof b.filename === 'string'
        ? b.filename
        : typeof b.title === 'string'
          ? b.title
          : null;
  if (b.type === 'image') {
    const s = b.source;
    if (s && typeof s === 'object') {
      if (s.type === 'base64' && typeof s.data === 'string')
        return { mediaType: s.media_type || s.mediaType, data: s.data, name: named, alt: alt };
      if (s.type === 'url' && typeof s.url === 'string') {
        const du = parseDataUrl(s.url);
        if (du) return { mediaType: du.mediaType, data: du.data, name: named, alt: alt };
        return { mediaType: s.media_type || guessType(s.url), name: named || basenameOf(s.url), alt: alt };
      }
      if (s.type === 'file' || s.file_id)
        return { mediaType: s.media_type || 'image/unknown', name: named || oneLine(s.file_id || '', 40), alt: alt };
    }
    const f = b.file;
    if (f && typeof f === 'object' && typeof f.base64 === 'string')
      return { mediaType: f.type || f.media_type || f.mediaType, data: f.base64, name: named, alt: alt };
    if (typeof b.data === 'string')
      return { mediaType: b.media_type || b.mediaType || b.mimeType, data: b.data, name: named, alt: alt };
    if (typeof b.path === 'string')
      return { mediaType: guessType(b.path), name: named || basenameOf(b.path), alt: alt };
    return null;
  }
  if (b.type === 'input_image' || b.type === 'image_url') {
    const u = typeof b.image_url === 'string' ? b.image_url : b.image_url && b.image_url.url;
    const du = parseDataUrl(u);
    if (du) return { mediaType: du.mediaType, data: du.data, name: named, alt: alt };
    if (typeof u === 'string') return { mediaType: guessType(u), name: named || basenameOf(u), alt: alt };
    return null;
  }
  if (b.inlineData && typeof b.inlineData === 'object' && typeof b.inlineData.data === 'string') {
    const mt = b.inlineData.mimeType || b.inlineData.mime_type;
    if (!/^image\//i.test(String(mt || ''))) return null;
    return { mediaType: mt, data: b.inlineData.data, name: named, alt: alt };
  }
  if (b.kind === 'image') {
    const d = b.data;
    if (typeof d === 'string') return { mediaType: b.mediaType || b.format, data: d, name: named, alt: alt };
    if (d && typeof d === 'object') {
      const raw = typeof d.base64 === 'string' ? d.base64 : typeof d.data === 'string' ? d.data : null;
      let mt = d.mediaType || d.media_type || d.mimeType || d.format;
      if (mt && !/\//.test(mt)) mt = 'image/' + String(mt).toLowerCase();
      const nm = named || (typeof d.name === 'string' ? d.name : null) || basenameOf(d.path);
      if (raw) return { mediaType: mt, data: raw, name: nm, alt: alt };
      if (d.path) return { mediaType: mt || guessType(d.path), name: nm, alt: alt };
    }
  }
  return null;
}

function guessType(ref) {
  const m = /\.([a-z0-9]{2,5})(?:[?#].*)?$/i.exec(String(ref || ''));
  if (!m) return 'image/unknown';
  const e = m[1].toLowerCase();
  const map = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
  return map[e] || 'image/unknown';
}

// Byte length of a base64 payload without decoding it.
function b64Size(data) {
  const s = String(data || '').replace(/\s+/g, '');
  if (!s) return 0;
  let pad = 0;
  if (s.endsWith('==')) pad = 2;
  else if (s.endsWith('=')) pad = 1;
  return Math.max(0, Math.floor((s.length * 3) / 4) - pad);
}

// Width x height from the first bytes of PNG, GIF or JPEG (only when cheap).
function dimensions(buf) {
  if (!buf || buf.length < 24) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null;
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
        return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
      i += 2 + len;
    }
  }
  return null;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// Metadata for one recognised block. The decoded buffer lives only inside this call.
function describe(img, opts) {
  opts = opts || {};
  const out = { mediaType: safeMediaType(img.mediaType) };
  if (img.data) {
    const buf = Buffer.from(String(img.data), 'base64');
    out.hash = sha256(buf);
    out.bytes = buf.length;
    const d = dimensions(buf);
    if (d && d.w > 0 && d.h > 0) {
      out.width = d.w;
      out.height = d.h;
    }
  }
  if (img.name) out.name = oneLine(img.name, MAX_ALT);
  if (img.alt) out.alt = oneLine(img.alt, MAX_ALT);
  if (opts.tool) out.tool = true;
  return out;
}

function fmtSize(n) {
  if (!(n >= 0)) return null;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB';
  return (n / (1024 * 1024)).toFixed(1) + ' MB';
}

// The text label that makes an image findable. Short (under 200 chars), no payload.
function label(meta) {
  const bits = [meta.mediaType];
  if (meta.width && meta.height) bits.push(meta.width + 'x' + meta.height);
  const sz = fmtSize(meta.bytes);
  if (sz) bits.push(sz);
  if (meta.name) bits.push(meta.name);
  if (meta.alt) bits.push(meta.alt);
  if (meta.tool) bits.push('tool result');
  if (meta.hash) bits.push('#' + meta.hash.slice(0, 8));
  else bits.push('not embedded');
  return '[image: ' + bits.join(', ') + ']';
}

function labels(text) {
  return String(text || '').match(LABEL_RE) || [];
}

function hasLabel(text) {
  return HAS_LABEL_RE.test(String(text || ''));
}

// Walk a parsed JSON record for image blocks. visit(img, {tool}) per block.
function walk(node, visit, depth, tool) {
  if (!node || typeof node !== 'object' || depth > MAX_DEPTH) return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) walk(node[i], visit, depth + 1, tool);
    return;
  }
  const img = blockImage(node);
  if (img) {
    visit(img, { tool: tool });
    return;
  }
  const keys = Object.keys(node);
  for (let i = 0; i < keys.length; i++) {
    const v = node[keys[i]];
    if (v && typeof v === 'object')
      walk(v, visit, depth + 1, tool || node.type === 'tool_result' || node.type === 'function_call_output');
  }
}

// Images of one message's content (an array of blocks, or a single block). Returns metadata list.
function fromContent(content, opts) {
  const out = [];
  if (!content || typeof content !== 'object') return out;
  walk(content, (img, info) => out.push(describe(img, { tool: info.tool })), 0, !!(opts && opts.tool));
  return out;
}

// Append image labels to a message text. Returns the new text.
function withLabels(text, images) {
  if (!images || !images.length) return text;
  const ls = images.map(label).join('\n');
  return text ? text + '\n' + ls : ls;
}

// ---- carrying the bytes -------------------------------------------------------------------

// Every distinct image (by hash) a list of messages references, in turn order.
function wanted(messages) {
  const seen = new Set();
  const out = [];
  (messages || []).forEach((m) => {
    (m.images || []).forEach((im) => {
      if (im && im.hash && !seen.has(im.hash)) {
        seen.add(im.hash);
        out.push(im);
      }
    });
  });
  return out;
}

function eachLine(file, onLine) {
  const fd = fs.openSync(file, 'r');
  try {
    const dec = new StringDecoder('utf8');
    const buf = Buffer.alloc(1024 * 1024);
    let pos = 0;
    let carry = '';
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (!n) break;
      pos += n;
      const parts = (carry + dec.write(buf.subarray(0, n))).split('\n');
      carry = parts.pop();
      for (let i = 0; i < parts.length; i++) if (onLine(parts[i]) === false) return;
    }
    carry += dec.end();
    if (carry) onLine(carry);
  } finally {
    fs.closeSync(fd);
  }
}

// Read the bytes of the wanted images from a source transcript. Streams line by line, decodes
// only lines that can hold an image, keeps only wanted hashes, stops at the cap.
// Returns { images: Map<hash,{mediaType, data:Buffer}>, notCarried: n, reason: null|'cap'|'unreadable' }.
function collect(file, wantedList, opts) {
  opts = opts || {};
  const maxBytes = opts.maxBytes > 0 ? opts.maxBytes : DEFAULT_MAX_BYTES;
  const want = new Map();
  (wantedList || []).forEach((im) => {
    if (im && im.hash) want.set(im.hash, im);
  });
  const got = new Map();
  const res = { images: got, notCarried: 0, capped: 0, missing: 0, reason: null };
  if (!want.size) return res;
  let total = 0;
  const capped = new Set();
  // The cap is decided on the declared sizes in turn order, so the result does not depend on
  // which line of the file an image happens to sit on.
  for (const im of want.values()) {
    if (im.bytes > 0 && total + im.bytes <= maxBytes) total += im.bytes;
    else capped.add(im.hash);
  }
  const need = new Set([...want.keys()].filter((h) => !capped.has(h)));
  if (need.size && file) {
    try {
      eachLine(file, (line) => {
        if (!line || !LINE_HINT_RE.test(line)) return true;
        let j;
        try {
          j = JSON.parse(line);
        } catch {
          return true;
        }
        walk(
          j,
          (img) => {
            if (!img.data) return;
            const buf = Buffer.from(String(img.data), 'base64');
            const h = sha256(buf);
            if (need.has(h) && !got.has(h)) got.set(h, { mediaType: safeMediaType(img.mediaType), data: buf });
          },
          0,
          false,
        );
        return got.size < need.size;
      });
    } catch {
      res.reason = 'unreadable';
    }
  }
  res.capped = capped.size;
  res.missing = need.size - got.size;
  res.notCarried = res.capped + res.missing;
  if (!res.reason && res.capped) res.reason = 'cap';
  return res;
}

function fileName(hash, mediaType) {
  return hash.slice(0, 16) + '.' + extOf(mediaType);
}

// Write collected images into `dir` (created 0700, files 0600). Returns Map<hash, fileName>.
function writeSidecar(dir, images) {
  const names = new Map();
  if (!images || !images.size) return names;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [hash, im] of images) {
    const name = fileName(hash, im.mediaType);
    const file = path.join(dir, name);
    fs.writeFileSync(file, im.data, { mode: 0o600 });
    names.set(hash, name);
  }
  return names;
}

// The one honest line for images that were not carried.
function notCarriedLine(res) {
  if (!res || !res.notCarried) return null;
  const parts = [];
  if (res.capped) parts.push(res.capped + ' image' + (res.capped === 1 ? '' : 's') + ' not carried (cap)');
  if (res.missing)
    parts.push(res.missing + ' image' + (res.missing === 1 ? '' : 's') + ' not carried (not found in the source)');
  return parts.join('; ');
}

// Does a source file hold any image block? Used once by `conv index --force-images`.
function fileMayHaveImages(file) {
  let found = false;
  try {
    eachLine(file, (line) => {
      if (LINE_HINT_RE.test(line)) {
        found = true;
        return false;
      }
      return true;
    });
  } catch {
    return false;
  }
  return found;
}

export {
  DEFAULT_MAX_BYTES,
  LABEL_RE,
  blockImage,
  describe,
  dimensions,
  b64Size,
  label,
  labels,
  hasLabel,
  fromContent,
  withLabels,
  wanted,
  collect,
  writeSidecar,
  fileName,
  extOf,
  notCarriedLine,
  fileMayHaveImages,
};
