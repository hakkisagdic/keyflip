// FAB-2914 D2: the raw layer's items. What a parser leaves out of a conversation (tool inputs and
// outputs, thinking text, the cut tail of an over-long message, messages past the message cap, a
// session's `tool-results/` files, the text of attached files, Kiro tool results, other apps' tool steps) is handed to a sink
// as one item `{kind, text, ts, tool}`; src/convindex.js scrubs, de-duplicates and chunks the items
// into `conv-index/raw/`. This module only turns vendor blocks into plain text: no I/O, no imports,
// so every parser can use it. Image bytes are never text here (their labels and the image store
// carry them), and request copies or snapshots are not items.

const KINDS = ['tool-input', 'tool-output', 'thinking', 'overflow', 'beyond-cap', 'tool-result-file', 'attachment'];

// A tool input as searchable text: string leaves verbatim (real newlines, not JSON's `\n`, so a
// command or a file body tokenizes as written), each under its key path; numbers and booleans as
// written. Depth and size are bounded only by the input itself, which the transcript already holds.
// A long run of number elements is a byte array (Kiro keeps screenshots that way), not text.
const BYTE_ARRAY_MIN = 256;
// One unbroken run this long is an encoded blob (base64 image, binary dump): it is not searchable text, so the
// item keeps a short placeholder instead. It also keeps the scrubber linear: its e-mail pattern backtracks over
// such a run once per start position (a 1 MB run never finishes).
const BLOB_MIN = 1024;

function isBlobChar(c) {
  return (
    (c >= 48 && c <= 57) || // 0-9
    (c >= 65 && c <= 90) || // A-Z
    (c >= 97 && c <= 122) || // a-z
    c === 43 || // +
    c === 47 || // /
    c === 61 || // =
    c === 95 || // _
    c === 45 || // -
    c === 46 || // .
    c === 37 // %
  );
}

// A plain scan, not a regex: a backtracking engine holds a stack the size of the run (tens of MB on a 1 MB run).
function stripBlobs(text) {
  if (text.length < BLOB_MIN) return text;
  let out = null;
  let from = 0;
  let run = -1;
  const n = text.length;
  for (let i = 0; i <= n; i++) {
    const blob = i < n && isBlobChar(text.charCodeAt(i));
    if (blob) {
      if (run === -1) run = i;
      continue;
    }
    if (run !== -1 && i - run >= BLOB_MIN) {
      if (out === null) out = [];
      out.push(text.slice(from, run), '[blob ' + (i - run) + ' chars]');
      from = i;
    }
    run = -1;
  }
  if (out === null) return text;
  out.push(text.slice(from));
  return out.join('');
}

function isByteArray(x) {
  if (!Array.isArray(x) || x.length < BYTE_ARRAY_MIN) return false;
  for (let i = 0; i < 16; i++) if (typeof x[i] !== 'number') return false;
  return true;
}

function flattenValue(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  const out = [];
  const walk = (x, key, depth) => {
    if (x == null) return;
    if (isImageBlock(x)) {
      out.push((key ? key + ': ' : '') + '[image]');
      return;
    }
    if (isByteArray(x)) {
      out.push((key ? key + ': ' : '') + '[' + x.length + ' bytes]');
      return;
    }
    if (typeof x === 'string') {
      if (x.trim()) out.push(key ? key + ': ' + x : x);
      return;
    }
    if (typeof x === 'number' || typeof x === 'boolean') {
      out.push(key ? key + ': ' + x : String(x));
      return;
    }
    if (depth > 12) return;
    if (Array.isArray(x)) {
      x.forEach((y) => walk(y, key, depth + 1));
      return;
    }
    if (typeof x === 'object') {
      Object.keys(x).forEach((k) => walk(x[k], key ? key + '.' + k : k, depth + 1));
    }
  };
  walk(v, '', 0);
  return out.join('\n');
}

// Is this block an image (any vendor shape)? Its bytes stay out of the raw layer.
function isImageBlock(b) {
  if (!b || typeof b !== 'object') return false;
  if (b.type === 'image' || b.kind === 'image' || b.Image || typeof b.image_data === 'string') return true; // the last one: of a notebook
  const src = b.source;
  return !!(src && typeof src === 'object' && (src.type === 'base64' || Array.isArray(src.data)));
}

// The text of a tool result's content: a string, or the text parts of a block list (Claude
// `{type:'text', text}`, Kiro `{kind:'text'|'json', data}`), skipping image blocks.
function textOfBlocks(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) {
    if (typeof content === 'object' && !isImageBlock(content)) {
      if (typeof content.text === 'string') return content.text;
      return flattenValue(content);
    }
    return '';
  }
  const out = [];
  for (const b of content) {
    if (b == null) continue;
    if (typeof b === 'string') {
      out.push(b);
      continue;
    }
    if (typeof b !== 'object' || isImageBlock(b)) continue;
    if (typeof b.text === 'string') out.push(b.text);
    else if (b.kind === 'text' && typeof b.data === 'string') out.push(b.data);
    else if (b.kind === 'json' && b.data != null) out.push(flattenValue(b.data));
    else if (Array.isArray(b.content)) out.push(textOfBlocks(b.content));
    else if (typeof b.content === 'string') out.push(b.content);
  }
  return out.filter((s) => s && s.trim()).join('\n');
}

// One item to the sink, if there is a sink and the text is not blank.
function emit(sink, kind, text, ts, tool) {
  if (typeof sink !== 'function' || typeof text !== 'string' || !text.trim()) return;
  text = stripBlobs(text);
  const item = { kind: kind, text: text, ts: ts || null };
  if (tool) item.tool = String(tool).slice(0, 120);
  sink(item);
}

export { KINDS, flattenValue, textOfBlocks, isImageBlock, stripBlobs, emit };
