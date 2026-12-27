// The search summary: what a search needs of `meta.json` and of a space's `vec.json`, in a fraction of their size
// (FAB-4937).
//
// `meta.json` of a large index is about 100 MB, most of it chunk hashes and parser bookkeeping. A search read it two
// or three times, asked the disk for the size of every vector file to choose the space, and hashed every source's
// chunk hashes to know which sign bits still hold. Here each of the two files gets a `search-summary.json` beside it:
// one header line, one line of columns with those hashes already made, and one line of titles, which is parsed only
// when a hit is shown.
//
// It is derived data and never an authority. Each summary names the exact file it was made from (size, mtime in
// nanoseconds, inode); any other file, a cut summary or an unknown version means "no summary", and the caller reads
// the full file as before. The two are independent: one of them being old does not spoil the other.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import * as _fsutil from './fsutil.js';
import * as _convbits from './convbits.js';

const VERSION = 2;
const NAME = 'search-summary.json';

function fileFor(sourceFile) {
  return path.join(path.dirname(sourceFile), NAME);
}

// Which file this is. Every writer replaces the file by a rename, so the inode changes even when size and time do not.
function stampOf(file) {
  try {
    const st = fs.statSync(file, { bigint: true });
    return st.size + ':' + st.mtimeNs + ':' + st.ino;
  } catch {
    return null;
  }
}

function sha16(text) {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
}

// Equal for two lists exactly when the lists are equal; '' when there is no list at all (the raw layer keeps none).
function hashesSum(list) {
  return Array.isArray(list) ? sha16(list.length + '|' + list.join('|')) : '';
}

// The sum of a row from the full file or from a summary.
function rowSum(row) {
  return typeof row.hashesSum === 'string' ? row.hashesSum : hashesSum(row.chunkHashes);
}

function vecSig(space, vec, hashes) {
  return _convbits.sigOf({ spaceHash: space, dim: vec.dim, count: vec.count, chunkHashes: hashes });
}

// A column with few distinct values: the values once, then a number per row (-1: the row does not have the field).
function coded() {
  const at = new Map();
  const values = [];
  const codes = [];
  return {
    push: function (v) {
      if (v === undefined) return void codes.push(-1);
      let c = at.get(v);
      if (c === undefined) {
        c = values.length;
        at.set(v, c);
        values.push(v);
      }
      codes.push(c);
    },
    out: { values: values, codes: codes },
  };
}

function codedOk(col, n) {
  return !!col && Array.isArray(col.values) && Array.isArray(col.codes) && col.codes.length === n;
}

// A column of 16-character hashes is one string: a search looks at a few of them, and parsing 50,000 strings costs
// more than reading them. A row without one has blanks.
const HASH = 16;
const NO_HASH = ' '.repeat(HASH);

function hashAt(col, i) {
  const h = col.slice(i * HASH, (i + 1) * HASH);
  return h === NO_HASH ? '' : h;
}

// `make` returns { header, columns, titles }. What it cannot describe (a row that is no object) has no summary.
function write(file, make) {
  try {
    const { header, columns, titles } = make();
    const body = Buffer.from(JSON.stringify(columns) + '\n');
    const tail = Buffer.from(JSON.stringify(titles) + '\n');
    const head = Object.assign({ version: VERSION }, header, { bytes: [body.length, tail.length] });
    _fsutil.atomicWrite(file, Buffer.concat([Buffer.from(JSON.stringify(head) + '\n'), body, tail]), 0o600);
    return true;
  } catch {
    // The summary that is there describes an older file. It must not stay either: it may name a forgotten conversation.
    drop(file);
    return false;
  }
}

// -> true when no summary is left on disk
function drop(file) {
  try {
    fs.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

function isCurrent(sourceFile) {
  const stamp = stampOf(sourceFile);
  if (!stamp) return false;
  let fd;
  try {
    fd = fs.openSync(fileFor(sourceFile), 'r');
  } catch {
    return false;
  }
  try {
    const head = Buffer.alloc(512);
    const text = head.toString('latin1', 0, fs.readSync(fd, head, 0, head.length, 0));
    return text.startsWith('{"version":' + VERSION + ',"stamp":' + JSON.stringify(stamp) + ',');
  } catch {
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

function read(sourceFile, kind) {
  const stamp = stampOf(sourceFile);
  if (!stamp) return null;
  try {
    const buf = fs.readFileSync(fileFor(sourceFile));
    const at = buf.indexOf(10) + 1;
    const header = JSON.parse(buf.toString('utf8', 0, at));
    if (header.version !== VERSION || header.kind !== kind || header.stamp !== stamp) return null;
    const titlesAt = at + header.bytes[0];
    if (buf.length !== titlesAt + header.bytes[1]) return null; // cut
    const columns = JSON.parse(buf.toString('utf8', at, titlesAt));
    const n = header.rows;
    if (!Array.isArray(columns.ids) || columns.ids.length !== n) return null;
    let titles = null;
    const titleOf = function (i) {
      if (!titles) titles = JSON.parse(buf.toString('utf8', titlesAt));
      return titles[i];
    };
    return { header: header, columns: columns, n: n, titleOf: titleOf };
  } catch {
    return null;
  }
}

// ---- meta.json -----------------------------------------------------------------------------

const CODED = ['app', 'surface', 'cwd', 'account', 'accountConfidence', 'chunkScheme', 'titleFromTool'];
const META_PLAIN = ['updatedAt', 'chunks', 'dims', 'counts'];
const META_HASHES = ['sums', 'sigs', 'keys'];

// A source as a search sees it: the fields of its row in meta.json, the title and the hashes only when asked for (tens
// of thousands of rows, of which a search shows ten).
class Source {
  constructor(id, place, got) {
    this.id = id;
    this.place = place;
    this.from = got;
  }
  get title() {
    return this.from.titleOf(this.place) || '';
  }
  get hashesSum() {
    return hashAt(this.from.columns.sums, this.place);
  }
  get key() {
    return hashAt(this.from.columns.keys, this.place);
  }
}

class VectorRow {
  constructor(dim, count, place, columns) {
    this.dim = dim;
    this.count = count;
    this.place = place;
    this.columns = columns;
  }
  get hashesSum() {
    return hashAt(this.columns.sums, this.place);
  }
  get sig() {
    return hashAt(this.columns.sigs, this.place);
  }
}

// `meta` is the object `metaFile` (whose stamp is `stamp`) was written from or read into. `checked` is what a look at
// the vector files on disk said about the two spaces a search chooses between (see inspectedForSearch() in convindex.js).
function writeMeta(metaFile, stamp, meta, keyOf, checked) {
  const file = fileFor(metaFile);
  return write(file, () => metaColumns(stamp, meta, keyOf, checked));
}

function metaColumns(stamp, meta, keyOf, checked) {
  const col = { ids: [], parents: {} };
  const titles = [];
  const hashes = { sums: [], sigs: [], keys: [] };
  for (const k of CODED) col[k] = coded();
  for (const k of META_PLAIN) col[k] = [];
  col.space = coded();
  col.dtype = coded();
  for (const id of Object.keys(meta.sources)) {
    const s = meta.sources[id];
    if (s.parentId) col.parents[col.ids.length] = s.parentId;
    col.ids.push(id);
    titles.push(s.title || '');
    for (const k of CODED) col[k].push(s[k]);
    col.updatedAt.push(s.updatedAt === undefined ? 0 : s.updatedAt);
    col.chunks.push(s.chunks || 0);
    const v = s.vec && s.vec.space && s.vec.dim && s.vec.count ? s.vec : null;
    col.space.push(v ? v.space : undefined);
    col.dtype.push(v ? v.dtype : undefined);
    col.dims.push(v ? v.dim : 0);
    col.counts.push(v ? v.count : 0);
    hashes.keys.push(keyOf(id));
    hashes.sums.push(hashesSum(s.chunkHashes) || NO_HASH);
    hashes.sigs.push(v ? vecSig(v.space, v, v.chunkHashes || s.chunkHashes) : NO_HASH);
  }
  for (const k of CODED.concat('space', 'dtype')) col[k] = col[k].out;
  for (const k of META_HASHES) col[k] = hashes[k].join('');
  const header = {
    stamp: stamp,
    kind: 'meta',
    rows: col.ids.length,
    schemaVersion: meta.schemaVersion,
    layer: meta.layer,
    embedding: meta.embedding || null,
    checked: checked || null,
  };
  return { header: header, columns: col, titles: titles };
}

// The same shape as the full meta.json, with the fields a search reads. A row has `hashesSum` in place of
// `chunkHashes`, and `vec.sig` ready made. Null: read the full file.
function readMeta(metaFile, schemaVersion) {
  const got = read(metaFile, 'meta');
  if (!got || got.header.schemaVersion !== schemaVersion) return null;
  const c = got.columns;
  const n = got.n;
  for (const k of CODED.concat('space', 'dtype')) if (!codedOk(c[k], n)) return null;
  for (const k of META_PLAIN) if (!Array.isArray(c[k]) || c[k].length !== n) return null;
  for (const k of META_HASHES) if (typeof c[k] !== 'string' || c[k].length !== n * HASH) return null;
  if (!c.parents || typeof c.parents !== 'object') return null;
  const sources = Object.create(null);
  const at = (col, i) => col.values[col.codes[i]];
  for (let i = 0; i < n; i++) {
    const space = at(c.space, i);
    const s = new Source(c.ids[i], i, got);
    s.app = at(c.app, i);
    s.surface = at(c.surface, i);
    s.cwd = at(c.cwd, i);
    s.updatedAt = c.updatedAt[i] === 0 ? undefined : c.updatedAt[i];
    s.account = at(c.account, i);
    s.accountConfidence = at(c.accountConfidence, i);
    s.chunkScheme = at(c.chunkScheme, i);
    s.titleFromTool = at(c.titleFromTool, i);
    s.parentId = c.parents[i];
    s.chunks = c.chunks[i];
    s.vec = null;
    if (space) {
      s.vec = new VectorRow(c.dims[i], c.counts[i], i, c);
      s.vec.space = space;
      s.vec.dtype = at(c.dtype, i);
    }
    sources[s.id] = s;
  }
  return {
    schemaVersion: got.header.schemaVersion,
    layer: got.header.layer,
    embedding: got.header.embedding,
    sources: sources,
    summary: { checked: got.header.checked },
  };
}

// ---- spaces/<hash>/vec.json ------------------------------------------------------------------

function writeSpace(vecFile, stamp, hash, doc) {
  const file = fileFor(vecFile);
  return write(file, () => spaceColumns(stamp, hash, doc));
}

function spaceColumns(stamp, hash, doc) {
  const col = { ids: [], dims: [], counts: [] };
  const sums = [];
  const sigs = [];
  for (const id of Object.keys(doc.rows)) {
    const r = doc.rows[id];
    if (!r || !r.dim || !r.count) continue; // no search looks at such a row
    col.ids.push(id);
    col.dims.push(r.dim);
    col.counts.push(r.count);
    sums.push(hashesSum(r.chunkHashes) || NO_HASH);
    sigs.push(Array.isArray(r.chunkHashes) ? vecSig(hash, r, r.chunkHashes) : NO_HASH);
  }
  col.sums = sums.join('');
  col.sigs = sigs.join('');
  const about = {};
  for (const k of Object.keys(doc)) if (k !== 'rows') about[k] = doc[k];
  return { header: { stamp: stamp, kind: 'space', rows: col.ids.length, about: about }, columns: col, titles: [] };
}

// Like the full vec.json: its own fields and `rows`, each with `hashesSum` and `sig` in place of `chunkHashes`.
function readSpace(vecFile) {
  const got = read(vecFile, 'space');
  if (!got || !got.header.about) return null;
  const c = got.columns;
  for (const k of ['dims', 'counts']) if (!Array.isArray(c[k]) || c[k].length !== got.n) return null;
  for (const k of ['sums', 'sigs']) if (typeof c[k] !== 'string' || c[k].length !== got.n * HASH) return null;
  const rows = Object.create(null);
  for (let i = 0; i < got.n; i++) rows[c.ids[i]] = new VectorRow(c.dims[i], c.counts[i], i, c);
  return Object.assign({}, got.header.about, { rows: rows, summary: true });
}

export {
  VERSION,
  NAME,
  fileFor,
  stampOf,
  hashesSum,
  rowSum,
  isCurrent,
  drop,
  writeMeta,
  readMeta,
  writeSpace,
  readSpace,
};
