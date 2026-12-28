// Binary sign-bit prefilter over stored vectors (FAB-4937).
//
// One file per space and layer. Records are fixed size: BITS_BYTES of sign bits
// (bit j set when vector component j > 0) followed by the source index and row
// index, so a query can rank every row with XOR + popcount and only the best
// candidates need an exact cosine.
//
// Validity is per source, not per file (FAB-4937 slice 1): each entry of
// `sources` carries `sig`, a short hash over the space hash, dim, count and the
// source's chunkHashes. A search trusts an entry only while its `sig` equals the
// one made from the present meta.json, so a change to one conversation never
// invalidates the rest of the file. A rebuild copies the records of every source
// whose `sig` still matches and reads vectors only for the others.
import fs from 'fs';
import crypto from 'crypto';
import * as _fsutil from './fsutil.js';

const MAGIC = 'KFBITS02';
const VERSION = 2;
const HEADER_SIZE = 128;
const BITS_BYTES = 128;
const BITS_WORDS = BITS_BYTES / 4;
const RECORD_WORDS = BITS_WORDS + 2;
const RECORD_SIZE = RECORD_WORDS * 4;
const BITS = BITS_BYTES * 8;

const OFF_VERSION = 8;
const OFF_HEADER_SIZE = 12;
const OFF_DIMS = 16;
const OFF_RECORD_SIZE = 20;
const OFF_BITS_BYTES = 24;
const OFF_SOURCE_COUNT = 28;
const OFF_RECORD_COUNT = 32;
const OFF_SUMMARY_LEN = 36;
const OFF_SOURCES_LEN = 40;
const OFF_SUMMARY_OFFSET = 44;
const OFF_SOURCES_OFFSET = 48;
const OFF_RECORDS_OFFSET = 52;
const OFF_FLAGS = 60;
const OFF_CREATED_MS = 88;
const OFF_SPACE_HASH = 96;
const OFF_LAYER = 112;

const FLAG_HAS_VECTORS = 1;

function align4(n) {
  return (n + 3) & ~3;
}

// A short, stable hash of everything that decides whether a source's records are
// still current: its space, dim, count and chunk hashes. `chunkHashes` may be
// absent (raw layer); the space, dim and count still change when vectors are added.
function sigOf(input) {
  input = input || {};
  const h = crypto.createHash('sha1');
  h.update('v2|');
  h.update(String(input.spaceHash || ''));
  h.update('|' + (Number(input.dim) || 0));
  h.update('|' + (Number(input.count) || 0));
  const hashes = Array.isArray(input.chunkHashes) ? input.chunkHashes : [];
  if (hashes.length) h.update('|' + hashes.map(String).join('|'));
  return h.digest('hex').slice(0, 16);
}

// One interior row's score from its sign bits and the query vector. A table per
// byte holds every byte value's contribution (+q[j] for a set bit, -q[j] for a
// clear one), so a record costs 128 table lookups and additions.
function queryTables(queryVec, dims) {
  const tables = new Float32Array(BITS_BYTES * 256);
  const n = Math.min(dims || 0, BITS);
  for (let b = 0; b < BITS_BYTES; b++) {
    const base = b * 256;
    for (let v = 0; v < 256; v++) {
      let sum = 0;
      for (let k = 0; k < 8; k++) {
        const j = b * 8 + k;
        if (j >= n) break;
        const q = Number(queryVec[j]) || 0;
        sum += v & (1 << k) ? q : -q;
      }
      tables[base + v] = sum;
    }
  }
  return tables;
}

function scoreRecord(tables, bytes, at) {
  let score = 0;
  for (let b = 0; b < BITS_BYTES; b++) score += tables[b * 256 + bytes[at + b]];
  return score;
}

function encodeRecords(records, at, vectors, dims) {
  const n = Math.min(dims, BITS);
  for (let j = 0; j < n; j++) {
    if (vectors[j] > 0) records[at + (j >> 3)] |= 1 << (j & 7);
  }
}

function writeHeader(buf, h) {
  buf.write(MAGIC, 0, 'ascii');
  buf.writeUInt32LE(VERSION, OFF_VERSION);
  buf.writeUInt32LE(HEADER_SIZE, OFF_HEADER_SIZE);
  buf.writeUInt32LE(h.dims, OFF_DIMS);
  buf.writeUInt32LE(RECORD_SIZE, OFF_RECORD_SIZE);
  buf.writeUInt32LE(BITS_BYTES, OFF_BITS_BYTES);
  buf.writeUInt32LE(h.sourceCount, OFF_SOURCE_COUNT);
  buf.writeUInt32LE(h.recordCount, OFF_RECORD_COUNT);
  buf.writeUInt32LE(h.summaryLen, OFF_SUMMARY_LEN);
  buf.writeUInt32LE(h.sourcesLen, OFF_SOURCES_LEN);
  buf.writeUInt32LE(h.summaryOffset, OFF_SUMMARY_OFFSET);
  buf.writeUInt32LE(h.sourcesOffset, OFF_SOURCES_OFFSET);
  buf.writeUInt32LE(h.recordsOffset, OFF_RECORDS_OFFSET);
  buf.writeUInt32LE(h.hasVectors ? FLAG_HAS_VECTORS : 0, OFF_FLAGS);
  buf.writeDoubleLE(Date.now(), OFF_CREATED_MS);
  buf.write(String(h.spaceHash || '').slice(0, 16), OFF_SPACE_HASH, 'ascii');
  buf.write(String(h.layer || '').slice(0, 8), OFF_LAYER, 'ascii');
}

function readHeaderBuf(buf) {
  if (buf.length < HEADER_SIZE) return null;
  if (buf.toString('ascii', 0, 8) !== MAGIC) return null;
  if (buf.readUInt32LE(OFF_VERSION) !== VERSION) return null;
  if (buf.readUInt32LE(OFF_HEADER_SIZE) !== HEADER_SIZE) return null;
  if (buf.readUInt32LE(OFF_RECORD_SIZE) !== RECORD_SIZE) return null;
  if (buf.readUInt32LE(OFF_BITS_BYTES) !== BITS_BYTES) return null;
  const dims = buf.readUInt32LE(OFF_DIMS);
  if (!dims) return null;
  const sourceCount = buf.readUInt32LE(OFF_SOURCE_COUNT);
  const recordCount = buf.readUInt32LE(OFF_RECORD_COUNT);
  const summaryLen = buf.readUInt32LE(OFF_SUMMARY_LEN);
  const sourcesLen = buf.readUInt32LE(OFF_SOURCES_LEN);
  const summaryOffset = buf.readUInt32LE(OFF_SUMMARY_OFFSET);
  const sourcesOffset = buf.readUInt32LE(OFF_SOURCES_OFFSET);
  const recordsOffset = buf.readUInt32LE(OFF_RECORDS_OFFSET);
  if (summaryOffset < HEADER_SIZE || sourcesOffset < summaryOffset + summaryLen) return null;
  if (recordsOffset < sourcesOffset + sourcesLen || recordsOffset % 4 !== 0) return null;
  if (buf.length < recordsOffset) return null;
  let spaceHash = buf.toString('ascii', OFF_SPACE_HASH, OFF_SPACE_HASH + 16);
  spaceHash = spaceHash.replace(/\0+$/, '');
  let layer = buf.toString('ascii', OFF_LAYER, OFF_LAYER + 8);
  layer = layer.replace(/\0+$/, '');
  return {
    version: VERSION,
    dims: dims,
    sourceCount: sourceCount,
    recordCount: recordCount,
    summaryLen: summaryLen,
    sourcesLen: sourcesLen,
    summaryOffset: summaryOffset,
    sourcesOffset: sourcesOffset,
    recordsOffset: recordsOffset,
    createdMs: buf.readDoubleLE(OFF_CREATED_MS),
    spaceHash: spaceHash,
    layer: layer,
    hasVectors: (buf.readUInt32LE(OFF_FLAGS) & FLAG_HAS_VECTORS) !== 0,
  };
}

function readSummary(file) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return null;
  }
  const header = readHeaderBuf(buf);
  if (!header || buf.length !== header.recordsOffset + header.recordCount * RECORD_SIZE) return null;
  try {
    const summary = JSON.parse(buf.toString('utf8', header.summaryOffset, header.summaryOffset + header.summaryLen));
    return Object.assign({}, header, { summary: summary });
  } catch {
    return null;
  }
}

// Does the source table describe exactly the records of the file? Every entry has its own id, and the entries lie
// one after the other from the first record to the last. A table that fails one point is as bad as a cut file: a
// search that trusted it would miss rows, or name the wrong conversation, without a word.
// -> the entries by id, or null
function tableById(sources, header) {
  if (!Array.isArray(sources) || sources.length !== header.sourceCount) return null;
  const byId = new Map();
  let next = 0;
  for (const s of sources) {
    if (!s || typeof s !== 'object' || typeof s.id !== 'string' || !s.id || byId.has(s.id)) return null;
    if (typeof s.sig !== 'string') return null;
    if (!Number.isSafeInteger(s.count) || s.count <= 0 || s.offset !== next) return null;
    byId.set(s.id, s);
    next += s.count;
  }
  return next === header.recordCount ? byId : null;
}

function read(file) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return null;
  }
  const header = readHeaderBuf(buf);
  if (!header) return null;
  const expect = header.recordsOffset + header.recordCount * RECORD_SIZE;
  if (buf.length !== expect) return null;
  let summary;
  let sources;
  try {
    summary = JSON.parse(buf.toString('utf8', header.summaryOffset, header.summaryOffset + header.summaryLen));
    sources = JSON.parse(buf.toString('utf8', header.sourcesOffset, header.sourcesOffset + header.sourcesLen));
  } catch {
    return null;
  }
  const byId = tableById(sources, header);
  if (!byId) return null;
  let words;
  const abs = buf.byteOffset + header.recordsOffset;
  if (abs % 4 === 0) {
    words = new Uint32Array(buf.buffer, abs, header.recordCount * RECORD_WORDS);
  } else {
    const copy = new Uint8Array(buf.length);
    copy.set(new Uint8Array(buf.buffer, buf.byteOffset, buf.length));
    words = new Uint32Array(copy.buffer, header.recordsOffset, header.recordCount * RECORD_WORDS);
  }
  return Object.assign({}, header, { summary: summary, sources: sources, byId: byId, words: words, buffer: buf });
}

// Copy one source's records from an already-parsed file into `words` at `destOffset`.
function copySource(old, oldSource, words, destOffset, destIndex) {
  const srcBase = oldSource.offset * RECORD_WORDS;
  const dstBase = destOffset * RECORD_WORDS;
  for (let i = 0; i < oldSource.count; i++) {
    const s = srcBase + i * RECORD_WORDS;
    const d = dstBase + i * RECORD_WORDS;
    for (let w = 0; w < BITS_WORDS; w++) words[d + w] = old.words[s + w];
    words[d + BITS_WORDS] = destIndex;
    words[d + BITS_WORDS + 1] = old.words[s + BITS_WORDS + 1];
  }
}

// Build (or extend) the bits file from the present sources.
//
// `present` is the ordered list of sources that hold vectors in the present meta:
// [{ id, dim, count, chunkHashes }]. `readSource(id)` returns
// { dim, vectors } for a source whose records must be read; sources whose `sig`
// matches the existing file are copied instead (no vector file is opened).
function build(file, opts) {
  opts = opts || {};
  const spaceHash = String(opts.spaceHash || '');
  const layer = String(opts.layer || '');
  const present = Array.isArray(opts.present) ? opts.present : [];
  const readSource = opts.readSource;
  const old = read(file);
  let canCopy = !!(old && old.spaceHash === spaceHash && old.layer === layer && old.dims > 0);
  if (canCopy && opts.dims > 0 && opts.dims !== old.dims) canCopy = false;
  const oldById = new Map();
  if (canCopy) for (const s of old.sources) oldById.set(s.id, s);

  // Decide per source: copy its old records, or turn its vectors into records now
  // and drop the vectors before the next source is read. Only one source's vector
  // buffer is ever referenced.
  const plan = [];
  let dims = canCopy ? old.dims : Number(opts.dims) || 0;
  let skipped = 0;
  let mismatched = 0;
  for (const p of present) {
    if (!p || !p.count) {
      skipped++;
      continue;
    }
    const dim = Number(p.dim) || dims || 0;
    const count = Math.floor(p.count);
    if (!dim || !count) {
      skipped++;
      continue;
    }
    const want = sigOf({ spaceHash: spaceHash, dim: dim, count: count, chunkHashes: p.chunkHashes });
    const prior = oldById.get(p.id);
    if (canCopy && prior && prior.sig === want && prior.count === count) {
      plan.push({ id: p.id, dim: dim, count: count, sig: want, copy: prior });
      continue;
    }
    let got = null;
    try {
      got = readSource ? readSource(p.id) : null;
    } catch {
      got = null;
    }
    if (!got || !got.vectors || !got.vectors.length || !got.dim) {
      skipped++;
      continue;
    }
    if (!dims) dims = got.dim;
    if (got.dim !== dims) return { ok: false, reason: 'mixed-dims', sources: 0, records: 0 };
    // `sig` promises `count` rows. Any other number of rows would be trusted as if it were those: leave the source
    // out, and the search scans it exactly.
    if (got.vectors.length !== count * dims) {
      skipped++;
      mismatched++;
      continue;
    }
    const index = plan.length;
    const records = Buffer.alloc(count * RECORD_SIZE);
    for (let i = 0; i < count; i++) {
      encodeRecords(records, i * RECORD_SIZE, got.vectors.subarray(i * dims, (i + 1) * dims), dims);
      const at = i * RECORD_SIZE + BITS_BYTES;
      records.writeUInt32LE(index, at);
      records.writeUInt32LE(i, at + 4);
    }
    plan.push({ id: p.id, dim: dims, count: count, sig: want, records: records });
    got = null;
  }
  if (!dims || !plan.length) return { ok: false, reason: 'no-vectors', sources: 0, records: 0, mismatched: mismatched };

  // Nothing changed: every present source is an unchanged copy, in the old order,
  // and no old source was left out. The file stays exactly as it is.
  if (
    canCopy &&
    plan.length === present.length &&
    old.sources.length === plan.length &&
    plan.every((item) => item.copy) &&
    old.sources.every((s, i) => s.id === plan[i].id)
  ) {
    return {
      ok: true,
      unchanged: true,
      sources: plan.length,
      records: old.recordCount,
      skipped: 0,
      mismatched: 0,
      bytes: old.buffer.length,
      dims: dims,
      summary: old.summary,
      extended: true,
    };
  }

  const sources = [];
  let recordCount = 0;
  for (const item of plan) {
    sources.push({ id: item.id, offset: recordCount, count: item.count, sig: item.sig });
    recordCount += item.count;
  }
  const summary = Object.assign(
    {
      dims: dims,
      records: recordCount,
      sources: sources.length,
      builtAt: (opts && opts.now) || new Date().toISOString(),
    },
    (opts && opts.summary) || {},
  );
  summary.dims = dims;
  summary.records = recordCount;
  summary.sources = sources.length;
  const summaryBuf = Buffer.from(JSON.stringify(summary), 'utf8');
  const sourcesBuf = Buffer.from(JSON.stringify(sources), 'utf8');
  const summaryOffset = HEADER_SIZE;
  const sourcesOffset = align4(summaryOffset + summaryBuf.length);
  const recordsOffset = align4(sourcesOffset + sourcesBuf.length);
  const total = recordsOffset + recordCount * RECORD_SIZE;
  const out = Buffer.alloc(total);
  writeHeader(out, {
    dims: dims,
    sourceCount: sources.length,
    recordCount: recordCount,
    summaryLen: summaryBuf.length,
    sourcesLen: sourcesBuf.length,
    summaryOffset: summaryOffset,
    sourcesOffset: sourcesOffset,
    recordsOffset: recordsOffset,
    hasVectors: recordCount > 0,
    spaceHash: spaceHash,
    layer: layer,
  });
  summaryBuf.copy(out, summaryOffset);
  sourcesBuf.copy(out, sourcesOffset);
  const words = new Uint32Array(recordCount * RECORD_WORDS);
  for (let s = 0; s < plan.length; s++) {
    const item = plan[s];
    if (item.copy) copySource(old, item.copy, words, sources[s].offset, s);
  }
  Buffer.from(words.buffer, 0, recordCount * RECORD_SIZE).copy(out, recordsOffset);
  for (let s = 0; s < plan.length; s++) {
    const item = plan[s];
    if (item.records) item.records.copy(out, recordsOffset + sources[s].offset * RECORD_SIZE);
  }
  try {
    _fsutil.atomicWrite(file, out, 0o600);
  } catch (e) {
    return { ok: false, reason: 'write-failed', detail: (e && e.message) || String(e), sources: 0, records: 0 };
  }
  return {
    ok: true,
    sources: sources.length,
    records: recordCount,
    skipped: skipped,
    mismatched: mismatched,
    bytes: total,
    dims: dims,
    summary: summary,
    extended: canCopy,
  };
}

// The heap keeps the worst item at its root: the lowest score, and among equal
// scores the latest source (then the latest row), so a cut drops that one.
function worseThan(a, b) {
  if (a.score !== b.score) return a.score < b.score;
  if (a.place !== b.place) return a.place > b.place;
  return a.row > b.row;
}

function heapPush(heap, item) {
  heap.push(item);
  let i = heap.length - 1;
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (!worseThan(item, heap[p])) break;
    heap[i] = heap[p];
    i = p;
  }
  heap[i] = item;
}

function heapPop(heap) {
  const top = heap[0];
  const last = heap.pop();
  if (!heap.length) return top;
  let i = 0;
  for (;;) {
    const l = 2 * i + 1;
    if (l >= heap.length) break;
    const r = l + 1;
    const c = r < heap.length && worseThan(heap[r], heap[l]) ? r : l;
    if (!worseThan(heap[c], last)) break;
    heap[i] = heap[c];
    i = c;
  }
  heap[i] = last;
  return top;
}

// `active` is the ordered list of sources to rank: strings, or { id, place, rows }
// where `place` is the source's position in the search list (`keys`) and only the
// first `rows` records are ranked (all when it is absent). With plain strings the
// array order is the place.
function select(bits, queryVec, active, want) {
  if (!bits || !bits.recordCount) return [];
  const tables = queryTables(queryVec, bits.dims);
  const bytes = new Uint8Array(bits.words.buffer, bits.words.byteOffset, bits.recordCount * RECORD_SIZE);
  const heap = [];
  for (let a = 0; a < active.length; a++) {
    const entry = active[a];
    const id = typeof entry === 'string' ? entry : entry && entry.id;
    const place = typeof entry === 'string' ? a : entry && entry.place != null ? entry.place : a;
    const s = bits.byId.get(id);
    if (!s || !s.count) continue;
    const rows = entry.rows == null ? s.count : Math.min(s.count, entry.rows);
    for (let i = 0; i < rows; i++) {
      const score = scoreRecord(tables, bytes, (s.offset + i) * RECORD_SIZE);
      // Nearly every record of a large file ends here: no object is made for it.
      if (heap.length >= want && score < heap[0].score) continue;
      const item = { id: id, row: i, score: score, place: place };
      if (heap.length < want) heapPush(heap, item);
      else if (worseThan(heap[0], item)) {
        heapPop(heap);
        heapPush(heap, item);
      }
    }
  }
  const out = [];
  while (heap.length) out.push(heapPop(heap));
  out.reverse();
  return out;
}

// The whole file goes: it can always be built again, the sign bits of a forgotten text cannot be taken back.
function removeFile(file) {
  try {
    fs.unlinkSync(file);
    return { ok: true, removed: true, sources: 0, records: 0 };
  } catch (e) {
    const code = (e && e.code) || 'unknown';
    if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: true, missing: true, sources: 0, records: 0 };
    return { ok: false, reason: 'delete-failed', detail: code, sources: 0, records: 0 };
  }
}

// Remove these sources' records from an already-built file, copying the rest. No vector file is opened. Only a file
// that does not exist means there is nothing to drop: one that cannot be read, is damaged or cannot be replaced is
// deleted (`removed`). `ok: false`: the records are still on disk.
function dropSources(file, ids) {
  const old = read(file);
  if (!old) return removeFile(file);
  const drop = ids instanceof Set ? ids : new Set(ids || []);
  const kept = [];
  for (const s of old.sources) if (!drop.has(s.id)) kept.push(s);
  if (kept.length === old.sources.length) {
    return { ok: true, unchanged: true, sources: kept.length, records: old.recordCount };
  }
  const sources = [];
  let recordCount = 0;
  for (const s of kept) {
    sources.push({ id: s.id, offset: recordCount, count: s.count, sig: s.sig });
    recordCount += s.count;
  }
  const summary = Object.assign({}, old.summary, { dims: old.dims, records: recordCount, sources: sources.length });
  const summaryBuf = Buffer.from(JSON.stringify(summary), 'utf8');
  const sourcesBuf = Buffer.from(JSON.stringify(sources), 'utf8');
  const summaryOffset = HEADER_SIZE;
  const sourcesOffset = align4(summaryOffset + summaryBuf.length);
  const recordsOffset = align4(sourcesOffset + sourcesBuf.length);
  const total = recordsOffset + recordCount * RECORD_SIZE;
  const out = Buffer.alloc(total);
  writeHeader(out, {
    dims: old.dims,
    sourceCount: sources.length,
    recordCount: recordCount,
    summaryLen: summaryBuf.length,
    sourcesLen: sourcesBuf.length,
    summaryOffset: summaryOffset,
    sourcesOffset: sourcesOffset,
    recordsOffset: recordsOffset,
    hasVectors: recordCount > 0,
    spaceHash: old.spaceHash,
    layer: old.layer,
  });
  summaryBuf.copy(out, summaryOffset);
  sourcesBuf.copy(out, sourcesOffset);
  const words = new Uint32Array(recordCount * RECORD_WORDS);
  for (let s = 0; s < sources.length; s++) {
    copySource(old, kept[s], words, sources[s].offset, s);
  }
  Buffer.from(words.buffer, 0, recordCount * RECORD_SIZE).copy(out, recordsOffset);
  try {
    _fsutil.atomicWrite(file, out, 0o600);
  } catch {
    return removeFile(file);
  }
  return { ok: true, sources: sources.length, records: recordCount, bytes: total };
}

export {
  MAGIC,
  VERSION,
  HEADER_SIZE,
  BITS_BYTES,
  BITS_WORDS,
  RECORD_WORDS,
  RECORD_SIZE,
  BITS,
  build,
  read,
  readSummary,
  sigOf,
  select,
  dropSources,
};
