// FAB-4937 slice 1: the sign-bit prefilter is valid per source, is extended
// instead of rebuilt, and is never built by a search. Synthetic fixtures only;
// the embedding endpoint is a local stub that maps marker text to a basis vector.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx } from './helpers.js';
import * as convindex from '../src/convindex.js';
import * as convbits from '../src/convbits.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
const DIM = 8;
// a folder without write permission stops nobody on Windows, and never stops root
const NO_READONLY = process.platform === 'win32' || (process.getuid && process.getuid() === 0);

function ctxFor() {
  const ctx = makeCtx();
  ctx.env = {};
  return ctx;
}

function writeClaude(ctx, id, text) {
  const dir = path.join(ctx.home, '.claude', 'projects', '-work-proj');
  fs.mkdirSync(dir, { recursive: true });
  const lines = [
    { type: 'user', message: { role: 'user', content: text } },
    { type: 'assistant', message: { role: 'assistant', content: 'answer to ' + text } },
  ];
  const file = path.join(dir, id + '.jsonl');
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}

function vecFor(text) {
  const v = new Array(DIM).fill(0);
  if (text.indexOf('NEWMARK') !== -1) v[2] = 1;
  else if (text.indexOf('ALPHA') !== -1) v[0] = 1;
  else if (text.indexOf('BETA') !== -1) v[1] = 1;
  else v[DIM - 1] = 1;
  return v;
}

function stubPost() {
  return async function (url, body) {
    return { model: body.model, embeddings: body.input.map((t) => vecFor(t)) };
  };
}

function dirOf(ctx) {
  return path.join(ctx.configDir, 'conv-index');
}

function spaceDirs(ctx) {
  const d = path.join(dirOf(ctx), 'spaces');
  try {
    return fs
      .readdirSync(d, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => path.join(d, e.name));
  } catch {
    return [];
  }
}

function bitsFileOf(ctx) {
  for (const sd of spaceDirs(ctx)) {
    const f = path.join(sd, 'bits.bin');
    if (fs.existsSync(f)) return f;
  }
  return null;
}

function vectorFilesOf(ctx) {
  const out = [];
  for (const sd of spaceDirs(ctx)) {
    const vd = path.join(sd, 'vectors');
    try {
      for (const name of fs.readdirSync(vd)) if (/\.f32$/.test(name)) out.push(path.join(vd, name));
    } catch {
      /* no vectors in this space */
    }
  }
  try {
    const vd = path.join(dirOf(ctx), 'vectors');
    for (const name of fs.readdirSync(vd)) if (/\.f32$/.test(name)) out.push(path.join(vd, name));
  } catch {
    /* legacy store has no vectors yet */
  }
  return out;
}

function saveBits(ctx) {
  const f = bitsFileOf(ctx);
  return f ? fs.readFileSync(f) : null;
}

function restoreBits(ctx, buf) {
  assert.ok(buf, 'a bits file was saved');
  fs.writeFileSync(bitsFileOf(ctx), buf);
}

function seedCorpus(ctx, n) {
  for (let i = 0; i < n; i++) writeClaude(ctx, 'alpha-' + i, 'ALPHA source number ' + i);
}

// ------------------------------------------------------------------ K1/K2

test('K1: records are 128 sign-bit bytes plus a source index and a row index', function () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kfbits-'));
  try {
    const file = path.join(dir, 'bits.bin');
    const dim = 300;
    const hash = '0123456789abcdef';
    const present = [
      { id: 'a', dim: dim, count: 2, chunkHashes: ['ha1', 'ha2'] },
      { id: 'b', dim: dim, count: 1, chunkHashes: ['hb1'] },
    ];
    const vectorsBySource = {
      a: { dim: dim, vectors: new Float32Array(dim * 2) },
      b: { dim: dim, vectors: new Float32Array(dim) },
    };
    for (let j = 0; j < dim; j++) {
      vectorsBySource.a.vectors[j] = j % 2 ? -1 : 1;
      vectorsBySource.a.vectors[dim + j] = j % 3 ? 1 : -1;
      vectorsBySource.b.vectors[j] = j % 5 ? 1 : -1;
    }
    const r = convbits.build(file, {
      spaceHash: hash,
      layer: 'main',
      dims: dim,
      present: present,
      readSource: (id) => vectorsBySource[id],
      now: '2026-01-01T00:00:00.000Z',
    });
    assert.strictEqual(r.ok, true);
    const parsed = convbits.read(file);
    assert.ok(parsed, 'the file parses');
    assert.strictEqual(convbits.RECORD_SIZE, 136, '128 sign bytes + 4 + 4');
    assert.strictEqual(convbits.BITS_BYTES, 128);
    assert.strictEqual(parsed.recordCount, 3);

    for (let s = 0; s < parsed.sources.length; s++) {
      const src = parsed.sources[s];
      for (let row = 0; row < src.count; row++) {
        const base = (src.offset + row) * convbits.RECORD_WORDS;
        assert.strictEqual(parsed.words[base + convbits.BITS_WORDS], s, 'source index');
        assert.strictEqual(parsed.words[base + convbits.BITS_WORDS + 1], row, 'row index');
      }
    }

    const aVec = vectorsBySource.a.vectors.subarray(dim, dim * 2);
    const aBase = (parsed.sources[0].offset + 1) * convbits.RECORD_WORDS;
    for (let j = 0; j < dim; j++) {
      const bit = (parsed.words[aBase + (j >>> 5)] >>> (j & 31)) & 1;
      assert.strictEqual(bit, aVec[j] > 0 ? 1 : 0, 'sign bit ' + j);
    }

    // A query equal to one stored vector ranks that exact row first.
    const picked = convbits.select(parsed, Array.from(vectorsBySource.b.vectors), ['a', 'b'], 3);
    assert.strictEqual(picked.length, 3);
    assert.strictEqual(picked[0].id, 'b');
    assert.strictEqual(picked[0].row, 0);
    assert.strictEqual(picked[0].score, dim, 'an exact match sums every +q[j]');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('K2: the bits file is far smaller than the float32 vectors it summarizes', function () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kfbits-'));
  try {
    const file = path.join(dir, 'bits.bin');
    const dim = 128;
    const per = 3;
    const n = 100;
    const present = [];
    const vectorsBySource = {};
    for (let i = 0; i < n; i++) {
      const id = 's' + i;
      const vectors = new Float32Array(dim * per);
      for (let k = 0; k < vectors.length; k++) vectors[k] = k % 2 ? 0.25 : -0.25;
      vectorsBySource[id] = { dim: dim, vectors: vectors };
      present.push({ id: id, dim: dim, count: per, chunkHashes: ['h' + i] });
    }
    const r = convbits.build(file, {
      spaceHash: 'fedcba9876543210',
      layer: 'main',
      dims: dim,
      present: present,
      readSource: (id) => vectorsBySource[id],
      now: '2026-01-01T00:00:00.000Z',
    });
    assert.strictEqual(r.ok, true);
    const bitsBytes = fs.statSync(file).size;
    const vectorBytes = n * per * dim * 4;
    assert.ok(bitsBytes < vectorBytes / 2, 'bits ' + bitsBytes + ' vs vectors ' + vectorBytes);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ K4/K5/K6

test('K4: a search with no bits file does a full scan and never creates one', async function (t) {
  const ctx = ctxFor();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  seedCorpus(ctx, 3);
  await convindex.build(ctx, { embed: true, post: stubPost() });
  const bits = bitsFileOf(ctx);
  assert.ok(bits, 'the embed build wrote a bits file');
  fs.rmSync(bits);
  const r = await convindex.semantic(ctx, 'ALPHA', { post: stubPost(), limit: 5 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.scan, 'full');
  assert.ok(r.hits.some((h) => /ALPHA/.test(h.snippet || h.title || '')));
  assert.strictEqual(bitsFileOf(ctx), null, 'a search must not build the prefilter');
});

test('K5: a changed source is re-read from its vectors, and its old text never returns', async function (t) {
  const ctx = ctxFor();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  seedCorpus(ctx, 12);
  writeClaude(ctx, 'alpha-0', 'ALPHA original wording only');
  await convindex.build(ctx, { embed: true, post: stubPost() });
  const stale = saveBits(ctx);
  writeClaude(ctx, 'alpha-0', 'ALPHA replaced wording appears now');
  await convindex.build(ctx, { embed: true, post: stubPost(), keepDeleted: false });
  restoreBits(ctx, stale);

  const r = await convindex.semantic(ctx, 'ALPHA', { post: stubPost(), limit: 20 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.scan, 'bits', 'one changed source of twelve stays under the tenth');
  const texts = r.hits.map((h) => h.snippet || '').join('\n') + r.hits.map((h) => h.title || '').join('\n');
  assert.ok(/replaced/.test(texts), 'the new text is found');
  assert.ok(!/original/.test(texts), 'the old text is not returned');
});

test('K6: --exact scores every vector and matches the full scan', async function (t) {
  const ctx = ctxFor();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  seedCorpus(ctx, 12);
  writeClaude(ctx, 'beta-1', 'BETA separate topic');
  await convindex.build(ctx, { embed: true, post: stubPost() });

  const exact = await convindex.semantic(ctx, 'ALPHA', { post: stubPost(), limit: 5, exact: true });
  assert.strictEqual(exact.ok, true);
  assert.strictEqual(exact.scan, 'full');
  assert.ok(exact.vectors > 0);

  fs.rmSync(bitsFileOf(ctx));
  const full = await convindex.semantic(ctx, 'ALPHA', { post: stubPost(), limit: 5 });
  assert.strictEqual(full.scan, 'full');
  assert.deepStrictEqual(
    full.hits.map((h) => h.id + '#' + h.chunk),
    exact.hits.map((h) => h.id + '#' + h.chunk),
    'exact and a no-bits full scan agree',
  );
});

// ------------------------------------------------------------------ K7/K8/K9

test('K7: one source added, one changed and one removed still answers from bits', async function (t) {
  const ctx = ctxFor();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  seedCorpus(ctx, 40);
  await convindex.build(ctx, { embed: true, post: stubPost() });
  const stale = saveBits(ctx);

  writeClaude(ctx, 'new-1', 'NEWMARK freshly added source');
  writeClaude(ctx, 'alpha-3', 'ALPHA changed source text');
  fs.rmSync(path.join(ctx.home, '.claude', 'projects', '-work-proj', 'alpha-7.jsonl'));
  convindex.forget(ctx, 'alpha-7', { confirm: true });
  await convindex.build(ctx, { embed: true, post: stubPost() });
  restoreBits(ctx, stale);

  const r = await convindex.semantic(ctx, 'NEWMARK', { post: stubPost(), limit: 5 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.scan, 'bits', 'two invalid sources of forty is under the tenth');
  assert.ok(
    r.hits.some((h) => h.id.endsWith(':new-1')),
    'the added source is scanned exactly',
  );

  const gone = await convindex.semantic(ctx, 'ALPHA', { post: stubPost(), limit: 45 });
  assert.ok(
    gone.hits.every((h) => !h.id.endsWith(':alpha-7')),
    'the removed source never returns',
  );
});

test('K8: extending the bits file copies unchanged records without opening their vectors', async function (t) {
  const ctx = ctxFor();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  seedCorpus(ctx, 5);
  const first = await convindex.build(ctx, { embed: true, post: stubPost() });
  assert.strictEqual(first.ok, true);
  const before = convbits.readSummary(bitsFileOf(ctx));
  assert.ok(before && before.sourceCount === 5, 'five sources in the first file');

  // Remove one unchanged source's vector file. A rebuild that tried to read it
  // would drop the source; an extension copies its records outright.
  const vecs = vectorFilesOf(ctx);
  assert.ok(vecs.length >= 5, 'found the stored vectors');
  fs.rmSync(vecs[0]);

  const second = await convindex.build(ctx, { embed: true, post: stubPost() });
  assert.strictEqual(second.ok, true);
  const ext = second.bits && second.bits.main;
  assert.ok(ext && ext.ok, 'the bits build succeeded');
  assert.strictEqual(ext.extended, true, 'the old file was extended, not rebuilt');
  assert.strictEqual(ext.sources, 5, 'the source with no vector file was copied');
  assert.strictEqual(ext.records, before.recordCount);
});

function makeClock(values) {
  let i = 0;
  const fn = function () {
    assert.ok(i < values.length, 'unexpected extra clock read #' + (i + 1));
    return values[i++];
  };
  fn.done = () => assert.strictEqual(i, values.length, 'all clock reads consumed');
  return fn;
}

test('K9: one space skips the compare and the timing parts add up', async function (t) {
  const ctx = ctxFor();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  seedCorpus(ctx, 200);
  await convindex.build(ctx, { embed: true, post: stubPost() });
  const r = await convindex.semantic(ctx, 'ALPHA', { post: stubPost(), limit: 5 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.scan, 'bits');
  assert.ok(spaceDirs(ctx).length === 1, 'a single space store');
  assert.ok(!fs.existsSync(path.join(spaceDirs(ctx)[0], 'vec.json')), 'no compare file for one space');
  const expectedKeys = ['bits', 'meta', 'query', 'rows', 'space', 'text', 'total'];
  assert.deepStrictEqual(Object.keys(r.ms).sort(), expectedKeys);
  for (const k of expectedKeys) {
    assert.strictEqual(typeof r.ms[k], 'number', k + ' is a number');
    assert.ok(Number.isFinite(r.ms[k]) && r.ms[k] >= 0, k + ' is non-negative');
    assert.ok(r.ms[k] <= r.ms.total, k + ' does not exceed total');
  }
  const parts = r.ms.meta + r.ms.space + r.ms.query + r.ms.bits + r.ms.rows + r.ms.text;
  assert.ok(parts >= r.ms.total * 0.9, 'parts ' + parts + ' cover total ' + r.ms.total);
  assert.strictEqual(parts, r.ms.total, 'parts ' + parts + ' equal total ' + r.ms.total);

  const cBits = makeClock([1000, 1011, 1028, 1051, 1080, 1111, 1148, 1189]);
  const rBits = await convindex.semantic(ctx, 'ALPHA', { post: stubPost(), limit: 5, _now: cBits });
  assert.strictEqual(rBits.scan, 'bits');
  cBits.done();
  assert.deepStrictEqual(rBits.ms, { meta: 11, space: 17, query: 29, bits: 54, rows: 37, text: 41, total: 189 });

  const cFall = makeClock([2000, 2005, 2012, 2023, 2036, 2053, 2072, 2095, 2124]);
  const rFall = await convindex.semantic(ctx, 'ALPHA', {
    post: stubPost(),
    limit: 5,
    _selectBits: () => [],
    _now: cFall,
  });
  assert.strictEqual(rFall.scan, 'full');
  cFall.done();
  assert.deepStrictEqual(rFall.ms, { meta: 5, space: 7, query: 13, bits: 28, rows: 42, text: 29, total: 124 });

  const cExact = makeClock([3000, 3003, 3008, 3015, 3026, 3039]);
  const rExact = await convindex.semantic(ctx, 'ALPHA', { post: stubPost(), limit: 5, exact: true, _now: cExact });
  assert.strictEqual(rExact.scan, 'full');
  cExact.done();
  assert.deepStrictEqual(rExact.ms, { meta: 3, space: 5, query: 7, bits: 0, rows: 11, text: 13, total: 39 });

  const cClamp = makeClock([5000, 5020, 4990, 5050, Number.NaN, 5070, 5060, 5100]);
  const rClamp = await convindex.semantic(ctx, 'ALPHA', { post: stubPost(), limit: 5, _now: cClamp });
  cClamp.done();
  assert.deepStrictEqual(rClamp.ms, { meta: 20, space: 0, query: 0, bits: 50, rows: 0, text: 30, total: 100 });

  const cLeadNan = makeClock([Number.NaN, 6000, 6010, 6025, 6045, 6070, 6100, 6135]);
  const rLeadNan = await convindex.semantic(ctx, 'ALPHA', { post: stubPost(), limit: 5, _now: cLeadNan });
  cLeadNan.done();
  assert.deepStrictEqual(rLeadNan.ms, { meta: 0, space: 10, query: 20, bits: 40, rows: 30, text: 35, total: 135 });
});

test('K10: more than 1% unreadable candidates fall back to the full scan', async function (t) {
  const ctx = ctxFor();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  seedCorpus(ctx, 100);
  await convindex.build(ctx, { embed: true, post: stubPost() });
  const bitsPath = bitsFileOf(ctx);
  const bits = saveBits(ctx);
  const vecs = vectorFilesOf(ctx);
  assert.ok(vecs.length >= 100, 'found every stored vector');
  // Two of one hundred rows is 2% of the candidate list: above the 1% guard.
  fs.rmSync(vecs[0]);
  fs.rmSync(vecs[1]);

  fs.rmSync(bitsFileOf(ctx));
  const full = await convindex.semantic(ctx, 'ALPHA', { post: stubPost(), limit: 5 });
  assert.strictEqual(full.scan, 'full');
  fs.writeFileSync(bitsPath, bits);

  const r = await convindex.semantic(ctx, 'ALPHA', { post: stubPost(), limit: 5 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.scan, 'full', 'unread candidates above the guard are not trusted');
  assert.strictEqual(r.coverage.total, 100);
  assert.deepStrictEqual(
    r.hits.map((h) => h.id + '#' + h.chunk),
    full.hits.map((h) => h.id + '#' + h.chunk),
    'the fallback returns the full-scan page',
  );
});

test('K11: --embed-only writes bits, and an unchanged build leaves the file alone', async function (t) {
  const ctx = ctxFor();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  seedCorpus(ctx, 4);
  await convindex.build(ctx, { embed: true, post: stubPost() });
  const file = bitsFileOf(ctx);
  assert.ok(file, 'the first build wrote bits');
  const before = fs.statSync(file);

  await convindex.build(ctx, { embed: true, post: stubPost() });
  const after = fs.statSync(file);
  assert.strictEqual(after.ino, before.ino, 'no-change build does not replace the file');
  assert.strictEqual(after.mtimeMs, before.mtimeMs, 'no-change build does not rewrite it');

  fs.rmSync(file);
  const only = await convindex.build(ctx, { embedOnly: true, post: stubPost() });
  assert.strictEqual(only.ok, true);
  assert.ok(bitsFileOf(ctx), '--embed-only builds the file at the end');
});

test('K12: a time-limit stop still writes bits, a memory stop does not', async function (t) {
  const ctx = ctxFor();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  seedCorpus(ctx, 200);
  await convindex.build(ctx, { embed: true, post: stubPost() });
  const file = bitsFileOf(ctx);
  fs.rmSync(file);

  const timed = await convindex.build(ctx, { embed: true, post: stubPost(), maxRunMinutes: 0.000001 });
  assert.ok(timed.stopped && timed.stopped.reason === 'time', 'the tiny budget stopped the run');
  assert.ok(fs.existsSync(file), 'the time stop still built the file');

  fs.rmSync(file);
  const mem = await convindex.build(ctx, { embed: true, post: stubPost(), maxRssMb: 1 });
  assert.ok(mem.stopped && mem.stopped.reason === 'memory', 'the memory guard stopped the run');
  assert.strictEqual(fs.existsSync(file), false, 'a memory stop leaves the file for the next run');
});

// ------------------------------------------------------------------ round 3: a damaged file is never trusted

// Byte offsets in the header of a bits file.
const H_SOURCE_COUNT = 28;
const H_RECORD_COUNT = 32;
const H_SOURCES_LEN = 40;
const H_SOURCES_OFFSET = 48;
const H_RECORDS_OFFSET = 52;

// The same file with a changed source table; the records and every other header field stay as they were.
function withTable(buf, change) {
  const at = buf.readUInt32LE(H_SOURCES_OFFSET);
  const table = JSON.parse(buf.toString('utf8', at, at + buf.readUInt32LE(H_SOURCES_LEN)));
  const json = Buffer.from(JSON.stringify(change(table) || table), 'utf8');
  const recordsAt = (at + json.length + 3) & ~3;
  const head = Buffer.alloc(recordsAt);
  buf.copy(head, 0, 0, at);
  json.copy(head, at);
  head.writeUInt32LE(json.length, H_SOURCES_LEN);
  head.writeUInt32LE(recordsAt, H_RECORDS_OFFSET);
  return Buffer.concat([head, buf.subarray(buf.readUInt32LE(H_RECORDS_OFFSET))]);
}

const pageOf = (r) => r.hits.map((h) => h.id + '#' + h.chunk);
const search = (ctx, q, opts) => convindex.semantic(ctx, q, Object.assign({ post: stubPost(), limit: 10 }, opts));

function filesUnder(dir) {
  return fs
    .readdirSync(dir, { recursive: true })
    .map((f) => path.join(dir, String(f)))
    .filter((f) => fs.statSync(f).isFile());
}

function cli(ctx, args) {
  return spawnSync(process.execPath, [BIN].concat(args), {
    encoding: 'utf8',
    env: Object.assign({}, process.env, {
      HOME: ctx.home,
      USERPROFILE: ctx.home,
      KEYFLIP_CONFIG_DIR: ctx.configDir,
      KEYFLIP_TEST_CLAUDE: 'stopped',
    }),
  });
}

test('R3-K2: a source table that does not describe the records exactly is read as a cut file', async function (t) {
  const ctx = ctxFor();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  seedCorpus(ctx, 12);
  writeClaude(ctx, 'beta-1', 'BETA separate topic');
  await convindex.build(ctx, { embed: true, post: stubPost() });
  const file = bitsFileOf(ctx);
  const good = saveBits(ctx);
  assert.ok(convbits.read(file), 'the healthy file reads');
  assert.strictEqual((await search(ctx, 'BETA')).scan, 'bits');
  const exact = pageOf(await search(ctx, 'BETA', { exact: true }));

  const cases = {
    'one entry short': withTable(good, (s) => s.slice(0, -1)),
    'a null entry': withTable(good, (s) => s.map((e, i) => (i === 3 ? null : e))),
    'a count one too big': withTable(good, (s) => void s[0].count++),
    'a count of zero': withTable(good, (s) => void (s[0].count = 0)),
    'a negative offset': withTable(good, (s) => void (s[2].offset = -1)),
    'an id twice': withTable(good, (s) => void (s[4].id = s[5].id)),
    'no sig': withTable(good, (s) => void delete s[1].sig),
    'an empty id': withTable(good, (s) => void (s[1].id = '')),
  };
  cases['recordCount one lower'] = Buffer.from(good);
  cases['recordCount one lower'].writeUInt32LE(good.readUInt32LE(H_RECORD_COUNT) - 1, H_RECORD_COUNT);
  cases['sourceCount one higher'] = Buffer.from(good);
  cases['sourceCount one higher'].writeUInt32LE(good.readUInt32LE(H_SOURCE_COUNT) + 1, H_SOURCE_COUNT);
  for (const name of Object.keys(cases)) {
    fs.writeFileSync(file, cases[name]);
    assert.strictEqual(convbits.read(file), null, name);
    const r = await search(ctx, 'BETA');
    assert.strictEqual(r.scan, 'full', name);
    assert.deepStrictEqual(pageOf(r), exact, name);
    await convindex.build(ctx, { embed: true, post: stubPost() });
    const again = convbits.read(file);
    assert.ok(again && again.sourceCount === 13, name + ': the next build writes a healthy file');
  }
  fs.writeFileSync(file, good.subarray(0, good.length - 8));
  assert.strictEqual(convbits.readSummary(file), null, 'the summary of a cut file is not trusted either');
});

test('R3-K3: a source with one vector row less or more than promised is left out and scanned exactly', async function (t) {
  const ctx = ctxFor();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  seedCorpus(ctx, 40);
  const long = (mark) => mark + ' ' + 'filler words of an invented text. '.repeat(400);
  writeClaude(ctx, 'less-1', long('BETA'));
  writeClaude(ctx, 'more-1', long('BETA'));
  await convindex.build(ctx, { embed: true, post: stubPost() });
  const file = bitsFileOf(ctx);
  const healthy = convbits.read(file);
  const meta = convindex.readMeta(ctx);
  const idOf = (name) => Object.keys(meta.sources).find((id) => id.endsWith(name));
  const less = idOf('less-1');
  const more = idOf('more-1');
  const present = healthy.sources.map((s) => ({
    id: s.id,
    dim: DIM,
    count: s.count,
    chunkHashes: meta.sources[s.id].chunkHashes,
  }));
  assert.ok(present.find((p) => p.id === less).count >= 2, 'a source of several rows');
  const opts = {
    spaceHash: healthy.spaceHash,
    layer: 'main',
    dims: DIM,
    present: present,
    readSource: function (id) {
      const n = present.find((p) => p.id === id).count + (id === less ? -1 : id === more ? 1 : 0);
      return { dim: DIM, vectors: new Float32Array(n * DIM).fill(0.5) };
    },
  };
  fs.rmSync(file);
  const built = convbits.build(file, opts);
  assert.strictEqual(built.ok, true);
  assert.strictEqual(built.mismatched, 2);
  const ids = convbits.read(file).sources.map((s) => s.id);
  assert.ok(!ids.includes(less) && !ids.includes(more), 'neither is in the bits file');
  assert.strictEqual(ids.length, 40);

  const r = await search(ctx, 'BETA');
  assert.deepStrictEqual(pageOf(r), pageOf(await search(ctx, 'BETA', { exact: true })));
  assert.ok(r.hits.some((h) => h.id === less) && r.hits.some((h) => h.id === more), 'both are found');

  // a buffer that is no whole number of rows is not trusted either
  fs.rmSync(file);
  opts.readSource = (id) => ({
    dim: DIM,
    vectors: new Float32Array(present.find((p) => p.id === id).count * DIM + (id === less ? 3 : 0)),
  });
  assert.strictEqual(convbits.build(file, opts).mismatched, 1);
});

test('R3-K4: valid sources without a single candidate mean the full scan, not the changed sources alone', async function (t) {
  const ctx = ctxFor();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  seedCorpus(ctx, 20);
  await convindex.build(ctx, { embed: true, post: stubPost() });
  const stale = saveBits(ctx);
  writeClaude(ctx, 'alpha-0', 'ALPHA changed wording');
  await convindex.build(ctx, { embed: true, post: stubPost() });
  restoreBits(ctx, stale); // one source of twenty no longer matches its entry

  assert.strictEqual((await search(ctx, 'ALPHA')).scan, 'bits');
  let asked = 0;
  const r = await search(ctx, 'ALPHA', {
    _selectBits: function () {
      asked++;
      return [];
    },
  });
  assert.strictEqual(asked, 1);
  assert.strictEqual(r.scan, 'full');
  assert.deepStrictEqual(pageOf(r), pageOf(await search(ctx, 'ALPHA', { exact: true })));
});

test('R3-K5: forgetting with a damaged bits file deletes the file, and the id is nowhere in the main layer', async function (t) {
  const ctx = ctxFor();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  seedCorpus(ctx, 6);
  await convindex.build(ctx, { embed: true, post: stubPost() });
  const file = bitsFileOf(ctx);
  const id = convbits.read(file).sources.find((s) => s.id.endsWith('alpha-3')).id;
  fs.rmSync(path.join(ctx.home, '.claude', 'projects', '-work-proj', 'alpha-3.jsonl'));
  fs.writeFileSync(
    file,
    withTable(saveBits(ctx), (s) => void s[0].count++),
  );
  assert.ok(fs.readFileSync(file).includes(id), 'the damaged file still names the conversation');

  const r = cli(ctx, ['conv', 'forget', id, '--confirm']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.existsSync(file), false);
  // FAB-5058: `conv forget` reaches the raw layer too, so the id is nowhere under conv-index/
  // (forgotten.json stores keyOf(id), not the id, so the check still holds).
  assert.deepStrictEqual(
    filesUnder(dirOf(ctx)).filter((f) => fs.readFileSync(f).includes(id)),
    [],
  );
  assert.deepStrictEqual(convbits.dropSources(file, [id]), { ok: true, missing: true, sources: 0, records: 0 });
});

test(
  'R3-K5: search bits that cannot be removed are named, the rest is still forgotten',
  { skip: NO_READONLY },
  async function (t) {
    const ctx = ctxFor();
    t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
    seedCorpus(ctx, 6);
    await convindex.build(ctx, { embed: true, post: stubPost() });
    const file = bitsFileOf(ctx);
    const ids = convbits.read(file).sources.map((s) => s.id);
    const chunkFiles = () => fs.readdirSync(path.join(dirOf(ctx), 'chunks')).length;
    const vectorsBefore = vectorFilesOf(ctx).length;
    assert.strictEqual(chunkFiles(), 6);
    fs.chmodSync(path.dirname(file), 0o500);
    try {
      const r = cli(ctx, ['conv', 'forget', ids[0], '--confirm']);
      assert.strictEqual(r.status, 1);
      const line = (r.stdout + r.stderr).split('\n').filter((l) => l.includes('search bits'));
      assert.strictEqual(line.length, 1, r.stdout + r.stderr);
      assert.ok(line[0].includes('still on disk') && line[0].includes(file));
      assert.strictEqual(chunkFiles(), 5, 'the text is gone all the same');
      assert.strictEqual(vectorFilesOf(ctx).length, vectorsBefore - 1, 'and its vectors');

      const j = cli(ctx, ['conv', 'forget', ids[1], '--confirm', '--json']);
      assert.strictEqual(j.status, 1);
      const doc = JSON.parse(j.stdout);
      assert.strictEqual(doc.removed, true);
      assert.deepStrictEqual(
        doc.leftOnDisk.map((l) => l.file),
        [file],
      );

      // the rescrub says the same: the text of one more conversation holds a (fake) token
      const chunk = path.join(dirOf(ctx), 'chunks', fs.readdirSync(path.join(dirOf(ctx), 'chunks'))[0]);
      const token = 'ghp_' + 'FAKE'.repeat(9);
      const rows = fs
        .readFileSync(chunk, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      rows[0].text += ' ' + token;
      fs.writeFileSync(chunk, rows.map((c) => JSON.stringify(c)).join('\n') + '\n');
      const s = cli(ctx, ['conv', 'index', '--rescrub']);
      assert.strictEqual(s.status, 1, s.stdout + s.stderr);
      assert.ok(s.stdout.includes('search bits') && s.stdout.includes(file), s.stdout);
      assert.ok(!fs.readFileSync(chunk, 'utf8').includes(token), 'the text is masked all the same');
    } finally {
      fs.chmodSync(path.dirname(file), 0o700);
    }
    assert.strictEqual(cli(ctx, ['conv', 'forget', ids[2], '--confirm']).status, 0);
    assert.ok(!fs.readFileSync(file).includes(ids[2]));
  },
);

test('R3-K6: a filter that keeps no embedded conversation is not "no embeddings yet"', async function (t) {
  const ctx = ctxFor();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  seedCorpus(ctx, 3);
  await convindex.build(ctx, { embed: true, post: stubPost() });
  const none = ['--app', 'codex'];
  const h = cli(ctx, ['conv', 'search', 'ALPHA', '--hybrid', '--json'].concat(none));
  assert.strictEqual(h.status, 0, h.stderr);
  assert.deepStrictEqual(JSON.parse(h.stdout).hits, []);
  assert.ok(!/embedding/i.test(h.stderr), h.stderr);
  const s = cli(ctx, ['conv', 'search', 'ALPHA', '--semantic'].concat(none));
  assert.strictEqual(s.status, 1);
  assert.match(s.stderr, /no conversation with embeddings matches these filters; drop a filter or use --lexical\./);
});

test('R3-K6: an index without embeddings keeps its texts, and --json keeps stdout one document', async function (t) {
  const ctx = ctxFor();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  seedCorpus(ctx, 3);
  await convindex.build(ctx, { embed: false });
  const plain = cli(ctx, ['conv', 'search', 'ALPHA', '--hybrid']);
  assert.strictEqual(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /no embeddings yet — hybrid falls back to lexical/);
  const j = cli(ctx, ['conv', 'search', 'ALPHA', '--hybrid', '--json']);
  assert.strictEqual(JSON.parse(j.stdout).hits.length, 3);
  assert.match(j.stderr, /no embeddings yet — hybrid falls back to lexical/);
  const s = cli(ctx, ['conv', 'search', 'ALPHA', '--semantic']);
  assert.strictEqual(s.status, 1);
  assert.match(s.stderr, /no embeddings yet — run `keyflip conv index --embed`/);
});
