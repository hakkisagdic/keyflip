// Images inside conversations (FAB-665). Transcripts hold pasted screenshots as content blocks
// (Claude Code `{type:'image', source:{type:'base64', media_type, data}}`, the Read tool's
// `{type:'image', file:{base64, type}}`, Codex `{type:'input_image', image_url:'data:…'}`, Gemini
// `{inlineData:{mimeType, data}}`, Kiro `{kind:'image', data:{…}}`). Some chats only make sense
// with their images, so two things must hold:
//   1. Search can find them. A parsed message gets a short TEXT LABEL per image
//      (`[image: image/png, 800x600, 45 KB, #1a2b3c4d5e6f7a8b]`) appended to its text, and a small
//      `images` array of metadata. The label is what BM25 and the embeddings see; the bytes are
//      never copied into a message, the index, or a log.
//   1b. The bytes stay reachable when the source is gone (FAB-2914 D1). While the index reads a
//      source, every decoded image is copied once into the content-addressed image store
//      `<configDir>/images/<sha256>.<ext>` (dir 0700, files 0600, never rewritten). The label
//      carries the first 16 characters of that hash, so a label resolves to one stored file.
//      The source is only read, never moved or changed.
//   2. Moving a conversation keeps them. Writers (export, handoff bundle, thread mirror) ask
//      collect() for the bytes of the images they need; it streams the SOURCE transcript once and
//      decodes only the wanted hashes, under a per-conversation byte cap. Whatever is not carried
//      is counted and reported, never dropped silently.
//
// Files that somebody attached (a PDF, a text file: Claude `{type:'document', source}`, Codex `{type:'input_file',
// file_data}`) go the same way (FAB-3638): `[file: application/pdf, 1.2 MB, offer.pdf, #…]` in the text, the bytes in
// the same store. They are no pictures: nothing embeds them, and an export links them instead of showing them.
// Apps that keep an attachment beside the message (opencode, Cursor, Copilot CLI, VS Code, Slack days) go through
// attached(): bytes in the record are kept like the rest, a path is only followed inside the app's own folder.
// Zero-dep; no OCR, no model, no network.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { StringDecoder } from 'string_decoder';

const DEFAULT_MAX_BYTES = 20 * 1024 * 1024; // per conversation, config `conv.imageMaxBytes`
const MAX_DEPTH = 8;
const MAX_ALT = 80;
const LABEL_RE = /\[(?:image|file): [a-z0-9.+-]+\/[a-z0-9.+-]+[^\]\n]*\]/gi;
// Cheap pre-filter for a raw JSONL line: only lines that can hold an image block are parsed.
const LINE_HINT_RE =
  /"(?:type|kind)"\s*:\s*"(?:input_)?image"|"inlineData"|"image_url"|"Image"\s*:\s*\{|"type"\s*:\s*"(?:document|input_file|attachment)"/;
// The label's hash: the first LABEL_HASH characters of the full sha256 (the store file name).
const LABEL_HASH = 16;
const LABEL_HASH_RE = /\[(?:image|file): [^\]\n]*#([0-9a-f]{16})\]/g;
const STORE_DIR = 'images';
const HASH_RE = /^[0-9a-f]{64}$/;
// Kiro keeps a screenshot as a JSON array of byte values; anything bigger is not an image we keep.
const MAX_BYTE_ARRAY = 64 * 1024 * 1024;
const MAX_LOCAL_BYTES = 64 * 1024 * 1024; // of an attachment that an app keeps as a file of its own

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
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'text/html': 'html',
  'application/json': 'json',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
});

const isPicture = (mediaType) => /^image\//i.test(String(mediaType || 'image/unknown'));

function extOf(mediaType) {
  return EXT[String(mediaType || '').toLowerCase()] || 'bin';
}

function typeOfExt(ext) {
  const e = String(ext || '').toLowerCase();
  const k = Object.keys(EXT).find((t) => EXT[t] === e && t !== 'image/jpg');
  return k || 'image/unknown';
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

// Kiro CLI: `{format:'jpeg', source:{kind:'bytes', data:[255,216,…]}}`, inside a content block
// `{kind:'image', data:{…}}` or a tool result item `{Image:{…}}`. Returns a Buffer or null.
function byteArray(src) {
  if (!src || typeof src !== 'object' || !Array.isArray(src.data)) return null;
  const a = src.data;
  if (!a.length || a.length > MAX_BYTE_ARRAY) return null;
  for (let i = 0; i < 16 && i < a.length; i++) {
    const v = a[i];
    if (typeof v !== 'number' || v < 0 || v > 255 || v !== Math.floor(v)) return null;
  }
  return Buffer.from(a);
}

// Bytes that went through JSON: an array of values, `{type:'Buffer', data:[…]}`, a Uint8Array's `{"0":137,"1":80,…}`,
// or VS Code's `{$base64}`.
function bytesLike(v) {
  if (!v || typeof v !== 'object') return null;
  if (Buffer.isBuffer(v)) return v;
  if (typeof v.$base64 === 'string') return Buffer.from(v.$base64, 'base64');
  if (Array.isArray(v)) return byteArray({ data: v });
  if (Array.isArray(v.data)) return byteArray(v);
  return typeof v[0] === 'number' ? byteArray({ data: Object.values(v) }) : null;
}

function formatType(fmt) {
  if (!fmt) return null;
  const s = String(fmt).toLowerCase();
  return s.indexOf('/') !== -1 ? s : 'image/' + s;
}

function kiroBytesImage(d, named, alt) {
  if (!d || typeof d !== 'object') return null;
  const buf = byteArray(d.source);
  if (!buf) return null;
  return {
    mediaType: formatType(d.format || d.mediaType || d.media_type || (d.source && d.source.format)),
    buf: buf,
    name: named,
    alt: alt,
  };
}

function parseDataUrl(url) {
  if (typeof url !== 'string' || url.slice(0, 5) !== 'data:') return null;
  const comma = url.indexOf(',');
  if (comma < 0) return null;
  const head = url.slice(5, comma);
  const type = head.split(';')[0];
  if (/;base64$/i.test(head)) return { mediaType: type, data: url.slice(comma + 1) };
  // `data:text/plain,a%20note` holds the bytes as they are, percent-encoded.
  return { mediaType: type || 'text/plain', data: percentBytes(url.slice(comma + 1)).toString('base64') };
}

function percentBytes(text) {
  const raw = Buffer.from(text, 'utf8');
  const out = Buffer.alloc(raw.length);
  let n = 0;
  for (let i = 0; i < raw.length; i++) {
    const hex = raw[i] === 0x25 ? raw.toString('latin1', i + 1, i + 3) : '';
    if (/^[0-9a-f]{2}$/i.test(hex)) {
      out[n++] = parseInt(hex, 16);
      i += 2;
    } else out[n++] = raw[i];
  }
  return out.subarray(0, n);
}

// The bytes of a `data` string: base64, or plain text. An app that names no type gives no other sign of it than the
// text itself; a short word can look like base64 and then counts as text.
function stringBytes(s, given) {
  if (typeof s !== 'string' || !s) return null;
  const packed = s.replace(/\s+/g, '');
  if (packed.length % 4 === 0 && /^[A-Za-z0-9+/_-]+={0,2}$/.test(packed)) {
    const buf = Buffer.from(packed, 'base64');
    if (given || packed.length >= 64 || sniff(buf)) return buf;
  }
  return Buffer.from(s, 'utf8');
}

function basenameOf(ref) {
  const s = String(ref || '');
  if (!s || s.slice(0, 5) === 'data:') return null;
  const clean = s.split(/[?#]/)[0];
  const b = clean.split(/[\\/]/).pop();
  return b ? oneLine(b, MAX_ALT) : null;
}

// A file that is no picture: { file: true, mediaType, data? | buf?, name }. A block that only points to a file (an id, a
// link) has no bytes: its label says "not embedded".
function blockFile(b, name) {
  if (b.type === 'input_file') {
    const du = parseDataUrl(b.file_data);
    if (du && isPicture(du.mediaType)) return { mediaType: du.mediaType, data: du.data, name: name };
    if (du) return { file: true, mediaType: du.mediaType, data: du.data, name: name };
    const plain = typeof b.file_data === 'string' && b.file_data ? { data: b.file_data } : {};
    return { file: true, mediaType: fileType(name), name: name || oneLine(b.file_id || '', 40), ...plain };
  }
  const s = b.source;
  if (!s || typeof s !== 'object') return null;
  const type = s.media_type || s.mediaType;
  if (s.type === 'base64' && typeof s.data === 'string')
    return { file: true, mediaType: type || fileType(name), data: s.data, name: name };
  if (s.type === 'text' && typeof s.data === 'string' && !b.labelOnly)
    return { file: true, mediaType: type || 'text/plain', buf: Buffer.from(s.data, 'utf8'), name: name };
  if (s.type === 'content') {
    const parts = typeof s.content === 'string' ? [s.content] : Array.isArray(s.content) ? s.content : [];
    const text = parts.map((p) => (typeof p === 'string' ? p : (p && p.text) || '')).join('\n');
    if (text) return { file: true, mediaType: 'text/plain', buf: Buffer.from(text, 'utf8'), name: name };
  }
  return { file: true, mediaType: type || fileType(name || s.url), name: name || basenameOf(s.url) };
}

// Recognise one block. Returns { mediaType, data?, buf?, name?, alt? } (data = base64 string,
// buf = the bytes when the source holds them as a byte array) or null.
function blockImage(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  if (b.Image && typeof b.Image === 'object' && !Array.isArray(b.Image)) {
    const k = kiroBytesImage(b.Image, null, null);
    if (k) return k;
  }
  const alt = typeof b.alt === 'string' ? b.alt : typeof b.caption === 'string' ? b.caption : null;
  const named =
    typeof b.name === 'string'
      ? b.name
      : typeof b.filename === 'string'
        ? b.filename
        : typeof b.title === 'string'
          ? b.title
          : null;
  if (b.type === 'document' || b.type === 'input_file') return blockFile(b, named);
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
    // The AI SDK's shape, which Cursor's agent writes: `{type:'image', image, mediaType}`.
    const given = parseDataUrl(b.image);
    if (given) return { mediaType: given.mediaType, data: given.data, name: named, alt: alt };
    const type = b.mediaType || b.mimeType;
    if (type && typeof b.image === 'string' && !/^[a-z]+:\/\//i.test(b.image))
      return { mediaType: type, data: b.image, name: named, alt: alt };
    const raw = bytesLike(b.image);
    if (raw) return { mediaType: type, buf: raw, name: named, alt: alt };
    if (typeof b.path === 'string')
      return { mediaType: guessType(b.path), name: named || basenameOf(b.path), alt: alt };
    return null;
  }
  // `{type:'file', data, mediaType, filename}` of the same SDK. Without bytes it can be many things, so it is no block here.
  if (b.type === 'file') {
    const du = parseDataUrl(b.data) || parseDataUrl(b.url);
    const type = du ? du.mediaType : b.mediaType || b.mimeType;
    const data = du ? du.data : typeof b.data === 'string' ? b.data : null;
    if (!type || !data) return null;
    return { file: !isPicture(type), mediaType: type, data: data, name: named };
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
    if (!mt) return null;
    if (!isPicture(mt)) return { file: true, mediaType: mt, data: b.inlineData.data, name: named };
    return { mediaType: mt, data: b.inlineData.data, name: named, alt: alt };
  }
  if (b.kind === 'image') {
    const d = b.data;
    if (typeof d === 'string') return { mediaType: b.mediaType || b.format, data: d, name: named, alt: alt };
    if (d && typeof d === 'object') {
      const k = kiroBytesImage(d, named || (typeof d.name === 'string' ? d.name : null), alt);
      if (k) return k;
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

function fileType(ref) {
  const m = /\.([a-z0-9]{2,5})$/i.exec(String(ref || ''));
  const k = m && Object.keys(EXT).find((t) => EXT[t] === m[1].toLowerCase());
  return k || 'application/octet-stream';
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

// The type the bytes themselves say, for a block that names none (or names it wrongly as unknown).
function sniff(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.toString('latin1', 0, 5) === '%PDF-') return 'application/pdf';
  return null;
}

function bytesOf(img) {
  if (!img) return null;
  if (Buffer.isBuffer(img.buf)) return img.buf;
  if (img.data) return Buffer.from(String(img.data), 'base64');
  return null;
}

// ---- the image store (FAB-2914 D1) ---------------------------------------------------------
//
// `<configDir>/images/<sha256>.<ext>`: one file per distinct image, named by the full hash of its
// bytes. Written once (an existing file is never rewritten), through a temp file and a rename, so
// a stopped run leaves no half image under a final name. Only keyflip writes here; the sources
// stay as they were.

let activeStore = null;

function storeDir(configDir) {
  return path.join(configDir, STORE_DIR);
}

function storeFileName(hash, mediaType) {
  return hash + '.' + extOf(mediaType);
}

const ALL_EXTS = Array.from(new Set(Object.values(EXT).concat(['bin'])));

// The stored file of a full hash (or a prefix of at least 16 characters), or null.
function storeFind(dir, ref, mediaType) {
  const h = String(ref || '')
    .toLowerCase()
    .replace(/^#/, '');
  if (!/^[0-9a-f]{16,64}$/.test(h) || !dir) return null;
  if (h.length === 64) {
    const exts = mediaType ? [extOf(mediaType)].concat(ALL_EXTS) : ALL_EXTS;
    for (const e of exts) {
      const f = path.join(dir, h + '.' + e);
      if (fs.existsSync(f)) return f;
    }
    return null;
  }
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const hit = names.filter((n) => n.slice(0, h.length) === h && /^[0-9a-f]{64}\.[a-z0-9]+$/.test(n));
  return hit.length === 1 ? path.join(dir, hit[0]) : null;
}

// Every stored image, as { hash, ext, file, bytes, mtimeMs }; with `pictures` without the attached files. Reads names and
// sizes, never bytes.
function storeList(dir, pictures) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    const m = /^([0-9a-f]{64})\.([a-z0-9]+)$/.exec(n);
    if (!m || (pictures && !isPicture(typeOfExt(m[2])))) continue;
    const file = path.join(dir, n);
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    out.push({ hash: m[1], ext: m[2], file: file, bytes: st.size, mtimeMs: st.mtimeMs });
  }
  return out;
}

// A writer for one run. put() copies an image in unless it is already there; stats() counts.
function openStore(dir) {
  const known = new Set();
  const stats = { seen: 0, stored: 0, existed: 0, failed: 0, bytes: 0 };
  let ready = false;
  function ensureDir() {
    if (ready) return;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* not ours to fix */
    }
    ready = true;
  }
  function put(hash, mediaType, buf) {
    if (!HASH_RE.test(String(hash || '')) || !Buffer.isBuffer(buf)) return null;
    stats.seen++;
    if (known.has(hash)) {
      stats.existed++;
      return null;
    }
    let tmp = null;
    try {
      ensureDir();
      const name = storeFileName(hash, mediaType);
      const there = storeFind(dir, hash, mediaType);
      const file = there || path.join(dir, name);
      // One that was cut short is written again.
      if (there && fs.statSync(there).size === buf.length) {
        known.add(hash);
        stats.existed++;
        return file;
      }
      // The name is the hash of the bytes; a mismatch is a bug, never a file.
      if (sha256(buf) !== hash) throw new Error('hash mismatch');
      tmp = path.join(dir, '.' + hash + '.' + process.pid + '.tmp');
      fs.writeFileSync(tmp, buf, { mode: 0o600, flag: 'w' });
      fs.renameSync(tmp, file);
      tmp = null;
      known.add(hash);
      stats.stored++;
      stats.bytes += buf.length;
      return file;
    } catch {
      if (tmp) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {
          /* best effort */
        }
      }
      stats.failed++;
      return null;
    }
  }
  return {
    dir: dir,
    put: put,
    stats: () => Object.assign({}, stats),
  };
}

// Run fn() with `store` receiving every image decoded meanwhile (synchronous parsers only).
function withStore(store, fn) {
  const prev = activeStore;
  activeStore = store || null;
  try {
    return fn();
  } finally {
    activeStore = prev;
  }
}

// Metadata for one recognised block. The decoded buffer lives only inside this call (and goes
// into the image store when a run opened one).
function describe(img, opts) {
  opts = opts || {};
  const out = { mediaType: safeMediaType(img.mediaType) };
  const buf = bytesOf(img);
  if (img.file && out.mediaType === 'image/unknown') out.mediaType = 'application/octet-stream';
  if (buf) {
    if (out.mediaType === 'image/unknown') out.mediaType = sniff(buf) || out.mediaType;
    out.hash = sha256(buf);
    if (activeStore) activeStore.put(out.hash, out.mediaType, buf);
    out.bytes = buf.length;
    const d = img.file ? null : dimensions(buf);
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
  if (meta.hash) bits.push('#' + meta.hash.slice(0, LABEL_HASH));
  else bits.push('not embedded');
  return (isPicture(meta.mediaType) ? '[image: ' : '[file: ') + bits.join(', ') + ']';
}

function labels(text) {
  return String(text || '').match(LABEL_RE) || [];
}

// A text without its image labels
const withoutLabels = (text) => String(text || '').replace(LABEL_RE, '');

// The 16-character hash of every embedded image a text labels, in order, without repeats.
function labelHashes(text) {
  const out = [];
  const re = new RegExp(LABEL_HASH_RE.source, 'g');
  let m;
  while ((m = re.exec(String(text || '')))) if (out.indexOf(m[1]) === -1) out.push(m[1]);
  return out;
}

// Every image reference inside a chunk object (or raw JSONL line): full 64-char hashes and 16-char
// label prefixes. Falls back to scanning the raw line when JSON parsing fails on a torn line.
function chunkImageRefs(chunkOrLine) {
  const full = [];
  const short = [];
  const addFull = function (h) {
    const s = String(h || '').toLowerCase();
    if (HASH_RE.test(s) && full.indexOf(s) === -1) full.push(s);
  };
  const addShort = function (h) {
    const s = String(h || '').toLowerCase();
    if (/^[0-9a-f]{16}$/.test(s) && short.indexOf(s) === -1) short.push(s);
  };
  let obj = chunkOrLine;
  if (typeof chunkOrLine === 'string') {
    const trimmed = chunkOrLine.trim();
    if (!trimmed) return { full, short };
    try {
      obj = JSON.parse(trimmed);
    } catch {
      for (const h16 of labelHashes(trimmed)) addShort(h16);
      return { full, short };
    }
  }
  if (!obj || typeof obj !== 'object') return { full, short };
  if (Array.isArray(obj.images)) {
    for (const im of obj.images) if (im && im.hash) addFull(im.hash);
  }
  if (typeof obj.text === 'string') {
    for (const h16 of labelHashes(obj.text)) addShort(h16);
  }
  return { full, short };
}

// The compact form the index keeps per image (chunk lines, search hits).
function compact(im) {
  const o = { hash: im.hash, mediaType: im.mediaType };
  if (im.bytes != null) o.bytes = im.bytes;
  if (im.width) o.w = im.width;
  if (im.height) o.h = im.height;
  return o;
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
// The same image twice in one message (Kiro keeps a tool result's screenshot in two places) is one.
function fromContent(content, opts) {
  const out = [];
  if (!content || typeof content !== 'object') return out;
  const seen = new Set();
  walk(
    content,
    (img, info) => {
      const d = describe(img, { tool: info.tool });
      if (d.hash) {
        if (seen.has(d.hash)) return;
        seen.add(d.hash);
      }
      out.push(d);
    },
    0,
    !!(opts && opts.tool),
  );
  return out;
}

// The bytes of an attachment that the app keeps as a file. Only inside `roots`, the app's own folders: a message can name
// any path of the disk, and what stands there now need not be what was sent.
function readLocal(where, roots) {
  try {
    const file = fs.realpathSync(/^file:\/\//i.test(where) ? fileURLToPath(where) : where);
    const inside = (roots || []).some((root) => {
      try {
        return file.startsWith(fs.realpathSync(root) + path.sep);
      } catch {
        return false;
      }
    });
    const st = inside ? fs.statSync(file) : null;
    return st && st.isFile() && st.size > 0 && st.size <= MAX_LOCAL_BYTES ? fs.readFileSync(file) : null;
  } catch {
    return null;
  }
}

const firstString = (...values) => values.find((v) => typeof v === 'string' && v.trim()) || null;

// Attachments that stand beside a message, in the fields the apps use for them: the bytes (`data`, `url`, `value`) or a
// place (`path`, `url`, `uri`), a name and a type. opts: `roots` (see readLocal), `picture` (all of them are pictures),
// `said` (the text; a file it names already gets no label of its own when there are no bytes to keep).
// Returns the metadata list that fromContent returns.
function attached(refs, opts) {
  opts = opts || {};
  const out = [];
  const seen = new Set();
  (Array.isArray(refs) ? refs : []).forEach((r) => {
    if (!r || typeof r !== 'object') return;
    const uri = r.uri && typeof r.uri === 'object' ? r.uri : {};
    const du = parseDataUrl(r.url) || parseDataUrl(r.data) || parseDataUrl(r.value);
    const where = du ? null : firstString(r.path, r.filePath, r.fsPath, r.uri, uri.fsPath, uri.path, r.url);
    const name = firstString(r.name, r.filename, r.displayName, r.title) || basenameOf(where);
    const given = firstString(r.mime, r.mimeType, r.mediaType, r.mimetype);
    const buf = du
      ? Buffer.from(du.data, 'base64')
      : bytesLike(r.data) ||
        bytesLike(r.value) ||
        stringBytes(r.data, given) ||
        (where ? readLocal(where, opts.roots) : null);
    if (!buf && (!name ? !opts.picture : String(opts.said || '').includes(name))) return;
    const type = (du && du.mediaType) || given || sniff(buf) || (opts.picture ? guessType(name) : fileType(name));
    const d = describe({ file: !/^image\//i.test(type), mediaType: type, buf: buf, name: name });
    const key = d.hash || label(d);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(d);
  });
  return out;
}

// What stands beside a message, some of it as blocks (see blockImage) and some in the apps' own fields (see attached).
function beside(refs, opts) {
  const seen = new Set();
  return (Array.isArray(refs) ? refs : [])
    .flatMap((r) => {
      const known = fromContent([r]);
      return known.length ? known : attached([r], opts);
    })
    .filter((d) => {
      const key = d.hash || label(d);
      return !seen.has(key) && !!seen.add(key);
    });
}

// The labels that a text ends with.
function endLabels(text) {
  const out = [];
  let end = text.length;
  for (;;) {
    const from = text.lastIndexOf('\n', end - 1) + 1;
    const line = text.slice(from, end);
    if (!/^\[(?:image|file): [a-z0-9.+-]+\/[a-z0-9.+-]+[^\]\n]*\]$/i.test(line)) return out;
    out.unshift(line);
    if (!from) return out;
    end = from - 1;
  }
}

// `cut` is `text` with its end cut off: what was attached is still named.
function keepLabels(cut, text) {
  return [cut].concat(endLabels(text).filter((l) => !cut.includes(l))).join('\n');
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

// Read the bytes of the wanted images: first from the image store (opts.storeDir), then from the
// source transcript for whatever the store does not hold. The source is streamed line by line,
// only lines that can hold an image are decoded, only wanted hashes are kept, and it stops at
// the cap. A conversation whose source is gone still gets every stored image.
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
  if (need.size && opts.storeDir) {
    for (const h of need) {
      const f = storeFind(opts.storeDir, h, want.get(h).mediaType);
      if (!f) continue;
      try {
        const data = fs.readFileSync(f);
        if (sha256(data) === h) got.set(h, { mediaType: safeMediaType(want.get(h).mediaType), data: data });
      } catch {
        /* unreadable store file: the source may still have it */
      }
    }
  }
  if (got.size < need.size && file && fs.existsSync(file)) {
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
            const buf = bytesOf(img);
            if (!buf) return;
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

// Write collected images into `dir` (created 0700, files 0600) atomically via temp + rename.
// Returns Map<hash, fileName>.
function writeSidecar(dir, images) {
  const names = new Map();
  if (!images || !images.size) return names;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [hash, im] of images) {
    const name = fileName(hash, im.mediaType);
    const file = path.join(dir, name);
    const tmp = path.join(dir, '.' + name + '.' + process.pid + '.tmp');
    try {
      fs.writeFileSync(tmp, im.data, { mode: 0o600, flag: 'w' });
      fs.renameSync(tmp, file);
    } catch (e) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* best effort */
      }
      throw e;
    }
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

// Words typed behind a slash command: older versions left them out of the index.
const ARGS_HINT_RE = /<command-args>\s*[^<\s]/;

// The apps' own fields for attachments (see attached), also as they stand inside a database page.
const ATTACHED_HINT_RE =
  /"(?:images|selectedImages|attachments|files|variables)"\s*:\s*\[\s*\{|"type"\s*:\s*"file"|"kind"\s*:\s*"(?:image|file|paste|element)"|"is(?:Image|File|Paste|Element)"\s*:\s*true/;

// Does a source file hold any image block, attached file or left-out words? Used once by `conv index --force-images`.
function fileMayHaveImages(file) {
  // What an app wrote last to its database can still stand in the file beside it.
  return [file, file + '-wal'].some((f) => {
    let found = false;
    try {
      eachLine(f, (line) => {
        if (LINE_HINT_RE.test(line) || ARGS_HINT_RE.test(line) || ATTACHED_HINT_RE.test(line)) {
          found = true;
          return false;
        }
        return true;
      });
    } catch {
      return false;
    }
    return found;
  });
}

// fileMayHaveImages once per file version within one run. Several sources can share one file
// (opencode keeps every session in one database): reading it once per session read the same
// hundreds of MB thousands of times. The version is the file's own stat: a source row of a shared
// store carries its session's size and time, not the file's. `reads` counts the real reads.
function makeImageProbe() {
  const memo = new Map();
  const probe = function (file) {
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      return false;
    }
    let wal = '';
    try {
      const w = fs.statSync(file + '-wal');
      wal = w.size + '\0' + w.mtimeMs;
    } catch {
      /* no database, or nothing beside it */
    }
    const key = [file, st.size, st.mtimeMs, wal].join('\0');
    if (memo.has(key)) return memo.get(key);
    probe.reads++;
    const v = fileMayHaveImages(file);
    memo.set(key, v);
    return v;
  };
  probe.reads = 0;
  return probe;
}

export {
  DEFAULT_MAX_BYTES,
  makeImageProbe,
  LABEL_RE,
  withoutLabels,
  LABEL_HASH,
  STORE_DIR,
  storeDir,
  storeFileName,
  storeFind,
  storeList,
  isPicture,
  typeOfExt,
  openStore,
  withStore,
  labelHashes,
  chunkImageRefs,
  compact,
  sniff,
  sha256,
  blockImage,
  describe,
  dimensions,
  label,
  labels,
  fromContent,
  attached,
  beside,
  withLabels,
  keepLabels,
  wanted,
  collect,
  writeSidecar,
  fileName,
  extOf,
  notCarriedLine,
  fileMayHaveImages,
};
