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

let popTable = null;
function popTableInit() {
  const t = new Uint8Array(65536);
  for (let i = 0; i < 65536; i++) {
    let x = i;
    let n = 0;
    while (x) {
      x &= x - 1;
      n++;
    }
    t[i] = n;
  }
  return t;
}

function popcount16(x) {
  if (!popTable) popTable = popTableInit();
  return popTable[x & 65535] + popTable[(x >>> 16) & 65535];
}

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
  for (let i = 0; i < hashes.length; i++) {
    h.update('|');
    h.update(String(hashes[i]));
  }
  return h.digest('hex').slice(0, 16);
}

function encodeQuery(queryVec, dims) {
  const words = new Uint32Array(BITS_WORDS);
  const n = Math.min(dims || 0, BITS);
  for (let j = 0; j < n; j++) {
    if (queryVec[j] > 0) words[j >>> 5] |= 1 << (j & 31);
  }
  return words;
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
  if (!header) return null;
  try {
    const summary = JSON.parse(buf.toString('utf8', header.summaryOffset, header.summaryOffset + header.summaryLen));
    return Object.assign({}, header, { summary: summary });
  } catch {
    return null;
  }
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
  if (!Array.isArray(sources)) return null;
  let words;
  const abs = buf.byteOffset + header.recordsOffset;
  if (abs % 4 === 0) {
    words = new Uint32Array(buf.buffer, abs, header.recordCount * RECORD_WORDS);
  } else {
    const copy = new Uint8Array(buf.length);
    copy.set(new Uint8Array(buf.buffer, buf.byteOffset, buf.length));
    words = new Uint32Array(copy.buffer, header.recordsOffset, header.recordCount * RECORD_WORDS);
  }
  return Object.assign({}, header, { summary: summary, sources: sources, words: words, buffer: buf });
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
  if (canCopy) for (const s of old.sources) if (s && s.id && s.sig) oldById.set(s.id, s);

  // Decide per source: copy its old records, or read its vectors now.
  const plan = [];
  let dims = canCopy ? old.dims : Number(opts.dims) || 0;
  let skipped = 0;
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
    const actual = Math.floor(got.vectors.length / dims);
    if (!actual) {
      skipped++;
      continue;
    }
    plan.push({ id: p.id, dim: dims, count: actual, sig: want, vectors: got.vectors });
  }
  if (!dims || !plan.length) return { ok: false, reason: 'no-vectors', sources: 0, records: 0 };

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
    if (item.copy) {
      copySource(old, item.copy, words, sources[s].offset, s);
      continue;
    }
    const recs = Buffer.from(words.buffer, sources[s].offset * RECORD_SIZE, item.count * RECORD_SIZE);
    for (let i = 0; i < item.count; i++) {
      encodeRecords(recs, i * RECORD_SIZE, item.vectors.subarray(i * dims, (i + 1) * dims), dims);
      const at = i * RECORD_SIZE + BITS_BYTES;
      recs.writeUInt32LE(s, at);
      recs.writeUInt32LE(i, at + 4);
    }
  }
  Buffer.from(words.buffer, 0, recordCount * RECORD_SIZE).copy(out, recordsOffset);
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
    bytes: total,
    dims: dims,
    summary: summary,
    extended: canCopy,
  };
}

function heapPush(heap, item) {
  heap.push(item);
  let i = heap.length - 1;
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (heap[p].score <= item.score) break;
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
    const c = r < heap.length && heap[r].score < heap[l].score ? r : l;
    if (heap[c].score >= last.score) break;
    heap[i] = heap[c];
    i = c;
  }
  heap[i] = last;
  return top;
}

function select(bits, queryVec, activeIds, want) {
  if (!bits || !bits.recordCount) return [];
  const qw = encodeQuery(queryVec, bits.dims);
  const byId = new Map();
  for (const s of bits.sources) byId.set(s.id, s);
  const words = bits.words;
  const heap = [];
  for (const id of activeIds) {
    const s = byId.get(id);
    if (!s || !s.count) continue;
    const start = s.offset * RECORD_WORDS;
    for (let i = 0; i < s.count; i++) {
      const base = start + i * RECORD_WORDS;
      let d = 0;
      for (let w = 0; w < BITS_WORDS; w++) d += popcount16(words[base + w] ^ qw[w]);
      const score = BITS - d;
      if (heap.length < want) heapPush(heap, { id: id, row: i, score: score });
      else if (score > heap[0].score) {
        heapPop(heap);
        heapPush(heap, { id: id, row: i, score: score });
      }
    }
  }
  const out = [];
  while (heap.length) out.push(heapPop(heap));
  out.reverse();
  return out;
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
  encodeQuery,
};
