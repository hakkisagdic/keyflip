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

// 3: `places` and `grown` came, and `checked` counts the usable rows. A keyflip that writes 2 takes any other version
// for "no summary"; a summary of version 2 is read here without them.
const VERSION = 3;
const READABLE = [2, VERSION];
const NAME = 'search-summary.json';

function fileFor(sourceFile) {
  return path.join(path.dirname(sourceFile), NAME);
}

// Which file this is. Every writer replaces the file by a rename, so the inode changes even when size and time do not.
function stampOf(file) {
  try {
    return stampText(fs.statSync(file, { bigint: true }));
  } catch {
    return null;
  }
}

function stampText(st) {
  return st.size + ':' + st.mtimeNs + ':' + st.ino;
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

// How many rows of a vector file belong to the present chunks of its source: the number of leading positions with
// equal hashes, so a conversation that only grew keeps the vectors of its beginning. A row at or after this index
// stands for another text. `row` has `count`; `row` and `src` have their hashes, or come from a summary.
// Null: one of the two keeps no hashes, there is nothing to compare.
function usableOf(row, src) {
  if (!(row instanceof VectorRow)) return comparedRows(row, src);
  if (row.comparedWith !== src) {
    row.usable = comparedRows(row, src); // kept: a row of a summary does not change
    row.comparedWith = src;
  }
  return row.usable;
}

function comparedRows(row, src) {
  if (!Array.isArray(row.chunkHashes) || !Array.isArray(src.chunkHashes)) {
    const a = rowSum(row);
    const b = rowSum(src);
    if (!a || !b) return null;
    if (a === b) return row.count;
  }
  const had = row.chunkHashes || row.storedList();
  const has = src.chunkHashes || src.storedList();
  if (!had || !has) return 0;
  const lines = Array.isArray(had) || Array.isArray(has) ? -1 : equalLines(had, has);
  return Math.min(row.count, lines >= 0 ? lines : equalItems(hashesOf(had), hashesOf(has)));
}

// Two lists as the bytes in their files, one hash on every line: how many lines at the start are equal. Every search
// asks this of each changed conversation, and parsing the lists takes most of the time. -1: the lines of `had` are
// not all of one length, as those of hashText() (convindex.js) are.
const LINE = Buffer.byteLength('        "0123456789abcdef",\n');

function equalLines(had, has) {
  let most = (had.length + 1) / LINE; // the last line has no comma
  if (!Number.isInteger(most) || !/^ {8}"[0-9a-f]{16}",?\n$/.test(had.toString('latin1', 0, LINE))) return -1;
  // Do the lines from `n` up to `k` stand in both, whatever follows the last hash?
  const same = function (n, k) {
    const from = n * LINE;
    const to = k * LINE - 2;
    return to <= has.length && had.compare(has, from, to, from, to) === 0;
  };
  if (same(0, most)) return most; // text was only added
  let n = 0;
  while (n < most) {
    const mid = (n + most + 1) >> 1;
    if (same(n, mid)) n = mid;
    else most = mid - 1;
  }
  return n;
}

function equalItems(had, has) {
  let n = 0;
  while (n < had.length && had[n] === has[n]) n++;
  return n;
}

function hashesOf(list) {
  return Array.isArray(list) ? list : JSON.parse('[' + list.toString('utf8') + ']');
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

// Where each row of a summary stands in the full file: its first byte and its length, in base 36. When the sums of a
// source and of its vectors differ, the two rows are read there, and nothing else of the full files.
const PLACE_AT = 9;
const PLACE_LENGTH = HASH - PLACE_AT;
const SCAN_BYTES = 1 << 20;

function placeText(at, length) {
  const text = at.toString(36).padStart(PLACE_AT, '0') + length.toString(36).padStart(PLACE_LENGTH, '0');
  return text.length === HASH ? text : NO_HASH;
}

// The places of the `n` rows of the map `key`, in their order, in a file as streamMapFieldPieces() (convindex.js)
// writes it: a line with four spaces and a quote begins a row, one with two spaces and a brace ends the map. (A line
// break inside a string is escaped in JSON.) In a file somebody else formatted no row has a place.
function placesOf(file, key, n) {
  const starts = [];
  const end = scanRows(file, key, starts);
  if (end < 0 || starts.length !== n) return new Array(n).fill(NO_HASH);
  return starts.map((at, i) => placeText(at, (i + 1 < n ? starts[i + 1] : end) - at));
}

// Fills `starts` with the first byte of every row -> the end of the map, or -1
function scanRows(file, key, starts) {
  const open = Buffer.from('\n  ' + JSON.stringify(key) + ': {\n');
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(open.length + SCAN_BYTES);
    let base = 0; // the place in the file of buf[0]
    let kept = 0; // the end of the block before: a mark can lie across the border
    let from = -1; // where to look for the next row; -1: the map has not begun
    for (;;) {
      const got = fs.readSync(fd, buf, kept, SCAN_BYTES, base + kept);
      if (!got) return -1;
      const block = buf.subarray(0, kept + got);
      if (from < 0) {
        const at = block.indexOf(open);
        if (at >= 0) from = base + at + open.length - 1;
      }
      if (from >= 0) {
        const close = block.indexOf('\n  }', Math.max(0, from - base));
        for (;;) {
          const at = block.indexOf('\n    "', Math.max(0, from - base));
          if (at < 0 || (close >= 0 && at > close)) break;
          from = base + at + 1;
          starts.push(from);
        }
        if (close >= 0) return base + close;
      }
      const keep = Math.min(open.length - 1, block.length);
      block.copy(buf, 0, block.length - keep);
      base += block.length - keep;
      kept = keep;
    }
  } catch {
    return -1;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

const LIST_BEGINS = '\n      "chunkHashes": [\n';
const LIST_ENDS = '\n      ]';

// The lines with the chunk hashes of row `i`, from the very file the summary was made from. Null: that file is gone or
// was replaced, or the row of this conversation is not at that place.
function listInFile(got, i, id) {
  const place = got.places && hashAt(got.places, i);
  if (!place) return null;
  const at = parseInt(place.slice(0, PLACE_AT), 36);
  const length = parseInt(place.slice(PLACE_AT), 36);
  try {
    const src = openSource(got);
    if (!src || !(at + length <= src.size)) return null;
    const buf = Buffer.allocUnsafe(length);
    if (fs.readSync(src.fd, buf, 0, length, at) !== length) return null;
    const name = Buffer.from('    ' + JSON.stringify(id) + ': {\n');
    if (!buf.subarray(0, name.length).equals(name)) return null;
    const list = buf.indexOf(LIST_BEGINS);
    if (list < 0) return null;
    const end = buf.indexOf(']', list) + 1 - LIST_ENDS.length; // a hash has no bracket
    if (buf.toString('latin1', end, end + LIST_ENDS.length) !== LIST_ENDS) return null;
    return buf.subarray(list + LIST_BEGINS.length, end + 1);
  } catch {
    return null;
  }
}

// The full file of a summary, open until the running pass over the rows ends: opening it for every row takes longer
// than reading the row. Null when it is not the file the summary was made from.
function openSource(got) {
  if (got.source !== undefined) return got.source;
  const fd = fs.openSync(got.file, 'r');
  queueMicrotask(function () {
    got.source = undefined;
    fs.closeSync(fd);
  });
  const st = fs.fstatSync(fd, { bigint: true });
  got.source = stampText(st) === got.header.stamp ? { fd: fd, size: Number(st.size) } : null;
  return got.source;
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
    if (!READABLE.includes(header.version) || header.kind !== kind || header.stamp !== stamp) return null;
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
    const placed = typeof columns.places === 'string' && columns.places.length === n * HASH;
    return {
      header: header,
      columns: columns,
      n: n,
      titleOf: titleOf,
      file: sourceFile,
      places: placed ? columns.places : null,
    };
  } catch {
    return null;
  }
}

// ---- meta.json -----------------------------------------------------------------------------

const CODED = ['app', 'surface', 'cwd', 'account', 'accountConfidence', 'chunkScheme', 'remoteTitle'];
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
  storedList() {
    return listInFile(this.from, this.place, this.id);
  }
}

class VectorRow {
  constructor(dim, count, place, got) {
    this.dim = dim;
    this.count = count;
    this.place = place;
    this.from = got;
  }
  get hashesSum() {
    return hashAt(this.from.columns.sums, this.place);
  }
  get sig() {
    return hashAt(this.from.columns.sigs, this.place);
  }
  storedList() {
    return listInFile(this.from, this.place, this.from.columns.ids[this.place]);
  }
}

// `meta` is the object `metaFile` (whose stamp is `stamp`) was written from or read into. `checked` is what a look at
// the vector files on disk said about the two spaces a search chooses between (see inspectedForSearch() in convindex.js).
function writeMeta(metaFile, stamp, meta, keyOf, checked) {
  const file = fileFor(metaFile);
  return write(file, () => metaColumns(metaFile, stamp, meta, keyOf, checked));
}

// The vectors the legacy store holds of a text that has changed since (keepOldVec() in convindex.js), when some of them
// are usable. Both lists of hashes are in the same row of meta.json, so the number is settled when the row is written.
function grownVec(s) {
  const old = s.vec ? null : s.oldVec;
  const v = old && old.vec;
  if (!v || !v.space || !v.dim || !v.count || !Array.isArray(old.chunkHashes)) return null;
  const usable = usableOf({ count: v.count, chunkHashes: old.chunkHashes }, s);
  return usable ? { vec: v, chunkHashes: old.chunkHashes, about: [usable, old.mtimeMs] } : null;
}

function metaColumns(metaFile, stamp, meta, keyOf, checked) {
  const col = { ids: [], parents: {}, grown: {} };
  const titles = [];
  const hashes = { sums: [], sigs: [], keys: [] };
  for (const k of CODED) col[k] = coded();
  for (const k of META_PLAIN) col[k] = [];
  col.space = coded();
  col.dtype = coded();
  for (const id of Object.keys(meta.sources)) {
    const s = meta.sources[id];
    const grown = grownVec(s);
    if (s.parentId) col.parents[col.ids.length] = s.parentId;
    if (grown) col.grown[col.ids.length] = grown.about;
    col.ids.push(id);
    titles.push(s.title || '');
    for (const k of CODED) col[k].push(s[k]);
    col.updatedAt.push(s.updatedAt === undefined ? 0 : s.updatedAt);
    col.chunks.push(s.chunks || 0);
    const v = grown ? grown.vec : s.vec && s.vec.space && s.vec.dim && s.vec.count ? s.vec : null;
    col.space.push(v ? v.space : undefined);
    col.dtype.push(v ? v.dtype : undefined);
    col.dims.push(v ? v.dim : 0);
    col.counts.push(v ? v.count : 0);
    hashes.keys.push(keyOf(id));
    hashes.sums.push(hashesSum(s.chunkHashes) || NO_HASH);
    hashes.sigs.push(v ? vecSig(v.space, v, (grown || v).chunkHashes || s.chunkHashes) : NO_HASH);
  }
  for (const k of CODED.concat('space', 'dtype')) col[k] = col[k].out;
  for (const k of META_HASHES) col[k] = hashes[k].join('');
  col.places = placesOf(metaFile, 'sources', col.ids.length).join('');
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
    s.remoteTitle = at(c.remoteTitle, i);
    s.parentId = c.parents[i];
    s.chunks = c.chunks[i];
    s.vec = null;
    if (space) {
      const vec = new VectorRow(c.dims[i], c.counts[i], i, got);
      vec.space = space;
      vec.dtype = at(c.dtype, i);
      const grown = c.grown && c.grown[i];
      if (grown) s.oldVec = { vec: vec, usable: grown[0], mtimeMs: grown[1] };
      else s.vec = vec;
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
  return write(file, () => spaceColumns(vecFile, stamp, hash, doc));
}

function spaceColumns(vecFile, stamp, hash, doc) {
  const col = { ids: [], dims: [], counts: [] };
  const sums = [];
  const sigs = [];
  const places = [];
  const ids = Object.keys(doc.rows);
  const placeAt = placesOf(vecFile, 'rows', ids.length);
  for (let i = 0; i < ids.length; i++) {
    const r = doc.rows[ids[i]];
    if (!r || !r.dim || !r.count) continue; // no search looks at such a row
    col.ids.push(ids[i]);
    places.push(placeAt[i]);
    col.dims.push(r.dim);
    col.counts.push(r.count);
    sums.push(hashesSum(r.chunkHashes) || NO_HASH);
    sigs.push(Array.isArray(r.chunkHashes) ? vecSig(hash, r, r.chunkHashes) : NO_HASH);
  }
  col.sums = sums.join('');
  col.sigs = sigs.join('');
  col.places = places.join('');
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
  for (let i = 0; i < got.n; i++) rows[c.ids[i]] = new VectorRow(c.dims[i], c.counts[i], i, got);
  return Object.assign({}, got.header.about, { rows: rows, summary: true });
}

export {
  VERSION,
  NAME,
  fileFor,
  stampOf,
  hashesSum,
  usableOf,
  isCurrent,
  drop,
  writeMeta,
  readMeta,
  writeSpace,
  readSpace,
};
