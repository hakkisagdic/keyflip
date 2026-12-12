// FAB-4937 slice 1: the sign-bit prefilter is valid per source, is extended
// instead of rebuilt, and is never built by a search. Synthetic fixtures only;
// the embedding endpoint is a local stub that maps marker text to a basis vector.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as convindex from '../src/convindex.js';
import * as convbits from '../src/convbits.js';

const DIM = 8;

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
  await convindex.build(ctx, { embed: true, post: stubPost() });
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

test('K9: one space skips the compare and the timing parts add up', async function (t) {
  const ctx = ctxFor();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  seedCorpus(ctx, 200);
  await convindex.build(ctx, { embed: true, post: stubPost() });
  const r = await convindex.semantic(ctx, 'ALPHA', { post: stubPost(), limit: 5 });
  assert.strictEqual(r.ok, true);
  assert.ok(spaceDirs(ctx).length === 1, 'a single space store');
  assert.ok(!fs.existsSync(path.join(spaceDirs(ctx)[0], 'vec.json')), 'no compare file for one space');
  assert.strictEqual(typeof r.ms.space, 'number');
  const parts = r.ms.meta + r.ms.space + r.ms.query + r.ms.bits + r.ms.rows + r.ms.text;
  assert.ok(parts >= r.ms.total * 0.9, 'parts ' + parts + ' cover total ' + r.ms.total);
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
