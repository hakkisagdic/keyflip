// FAB-3638: a conversation whose text changed keeps the vectors of its unchanged beginning, in the counts and in the
// search, until it is embedded again. Synthetic fixtures; the embedding endpoint is a stub.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as convindex from '../src/convindex.js';
import * as convsummary from '../src/convsummary.js';

const DIM = 8;
const TOPICS = ['ALPHA', 'BETA', 'GAMMA', 'DELTA'];
const GROWN = 'claude:local:grown';

const post = async function (url, body) {
  const vec = function (text) {
    const v = new Array(DIM).fill(0.01);
    TOPICS.forEach((t, i) => (v[i] += text.split(t).length - 1));
    v[DIM - 1] += (text.length % 7) / 50;
    return v;
  };
  return { model: body.model, embeddings: body.input.map(vec) };
};

// Every message is a turn of its own, and long enough to be a chunk.
function write(ctx, name, texts) {
  const dir = path.join(ctx.home, '.claude', 'projects', '-work-proj');
  fs.mkdirSync(dir, { recursive: true });
  const rows = texts.map(function (text) {
    return { type: 'user', cwd: '/work/proj', message: { role: 'user', content: text + ' ' + 'word '.repeat(240) } };
  });
  fs.writeFileSync(path.join(dir, name + '.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

const build = (ctx, opts) => convindex.build(ctx, Object.assign({ embed: true, post: post }, opts));
const search = (ctx, q, opts) =>
  convindex.search(ctx, q, Object.assign({ mode: 'semantic', post: post, limit: 100, perConv: 100 }, opts));
const spaceFile = (ctx) => convindex.spaceVecPath(ctx, convindex.buildSpaceOf(ctx).hash);
const rowsOf = (r, id) =>
  (r.hits || [])
    .filter((h) => h.id === id)
    .map((h) => h.chunk)
    .sort((a, b) => a - b);

const BEGINNING = ['ALPHA one', 'BETA two', 'ALPHA three', 'BETA four'];

// Every conversation is embedded: in the store of the first model, and with `named` also in a space store of its own.
async function embedded(t, named) {
  const ctx = makeCtx();
  ctx.env = { KEYFLIP_EMBED_URL: 'http://localhost:1/api/embed', KEYFLIP_EMBED_MODEL: 'model-one' };
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  for (let i = 0; i < 30; i++) write(ctx, 'other-' + i, ['GAMMA question ' + i, 'GAMMA answer ' + i]);
  write(ctx, 'grown', BEGINNING);
  await build(ctx);
  if (named) {
    ctx.env.KEYFLIP_EMBED_MODEL = 'model-two';
    write(ctx, 'late', ['GAMMA late question', 'GAMMA late answer']);
    await build(ctx);
    assert.ok(fs.existsSync(spaceFile(ctx)));
  }
  assert.strictEqual(convindex.readMeta(ctx).sources[GROWN].chunks, 4, 'one chunk per message');
  return ctx;
}

const CHANGES = [
  { name: 'chunks were added', texts: BEGINNING.concat('DELTA five', 'DELTA six'), usable: 4 },
  { name: 'the last chunk changed too', texts: BEGINNING.slice(0, 3).concat('DELTA 4', 'DELTA five'), usable: 3 },
  { name: 'the first chunk changed', texts: ['DELTA 1'].concat(BEGINNING.slice(1), 'DELTA five'), usable: 0 },
  { name: 'the list became shorter', texts: BEGINNING.slice(0, 2), usable: 2 },
];

for (const named of [true, false]) {
  for (const c of CHANGES) {
    test((named ? 'space store: ' : 'legacy store: ') + c.name, async function (t) {
      const ctx = await embedded(t, named);
      const others = convindex.status(ctx).vectorChunks - 4;
      const bits = path.join(convindex.spaceDir(ctx, convindex.buildSpaceOf(ctx).hash), 'bits.bin');
      const oldBits = fs.readFileSync(bits);
      write(ctx, 'grown', c.texts);
      // Off: with it, a chat that only lost text keeps the row it had, and there would be no change to follow here.
      await build(ctx, { embed: false, keepDeleted: false });

      const n = c.texts.length;
      const st = convindex.status(ctx);
      assert.strictEqual(st.vectorChunks, others + c.usable);
      assert.strictEqual(st.pendingChunks, n - c.usable);
      assert.strictEqual(st.pendingSources, n > c.usable ? 1 : 0);
      assert.strictEqual(st.vectorSources, others / 2 + (c.usable ? 1 : 0));
      assert.strictEqual(st.coverage, Math.round(((others + c.usable) / (others + n)) * 1000) / 10);

      const want = [0, 1, 2, 3].slice(0, c.usable);
      const check = async function (label, opts, scan) {
        for (const q of ['ALPHA BETA', 'DELTA']) {
          const r = await search(ctx, q, opts);
          assert.strictEqual(r.scan, scan, label);
          assert.deepStrictEqual(rowsOf(r, GROWN), want, label + ': ' + q);
          assert.strictEqual(r.vectors, others + c.usable, label);
          for (const h of r.hits.filter((x) => x.id === GROWN)) {
            assert.ok(h.snippet.includes(c.texts[h.chunk]), 'the text shown is the text of the vector');
          }
        }
      };
      await check('from the summaries', {}, 'bits');
      await check('exact', { exact: true }, 'full');
      await check('every row from the full scan', { fullScan: true }, 'full');
      fs.writeFileSync(bits, oldBits); // its entry was made of the row as it was, and the row is as it was
      await check('the bits file of before', {}, 'bits');

      // The next embedding asks for the new chunks only and leaves a whole index.
      const asked = [];
      await build(ctx, {
        post: (url, body) => (asked.push(...body.input), post(url, body)),
      });
      assert.deepStrictEqual(
        asked.filter((x) => BEGINNING.some((b) => x.includes(b)) && c.usable),
        [],
      );
      const after = convindex.status(ctx);
      assert.strictEqual(after.pendingChunks, 0);
      assert.strictEqual(after.vectorChunks, others + n);
      assert.deepStrictEqual(
        rowsOf(await search(ctx, 'ALPHA'), GROWN),
        c.texts.map((x, i) => i),
      );
    });
  }
}

// The three parts of a summary: header, columns, titles.
function editSummary(sourceFile, edit) {
  const file = convsummary.fileFor(sourceFile);
  const [header, columns, titles] = fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(JSON.parse);
  edit(header, columns);
  const lines = [columns, titles].map((x) => JSON.stringify(x) + '\n');
  header.bytes = lines.map((x) => Buffer.byteLength(x));
  fs.writeFileSync(file, JSON.stringify(header) + '\n' + lines.join(''));
}

function asVersion2(sourceFile) {
  editSummary(sourceFile, function (header, columns) {
    header.version = 2;
    delete columns.places;
    delete columns.grown;
  });
}

test('a summary of the older form is read, and gives a source whole or not at all', async function (t) {
  const ctx = await embedded(t, true);
  const whole = await search(ctx, 'ALPHA');
  const files = [convindex.metaPath(ctx), spaceFile(ctx)];
  const good = files.map((f) => fs.readFileSync(convsummary.fileFor(f)));
  files.forEach(asVersion2);
  const old = files.map((f) => fs.readFileSync(convsummary.fileFor(f)));
  assert.deepStrictEqual((await search(ctx, 'ALPHA')).hits, whole.hits);
  files.forEach((f, i) => {
    assert.deepStrictEqual(fs.readFileSync(convsummary.fileFor(f)), old[i], 'it was read, not replaced');
    fs.writeFileSync(convsummary.fileFor(f), good[i]);
  });
  write(ctx, 'grown', BEGINNING.concat('DELTA five'));
  await build(ctx, { embed: false });
  assert.deepStrictEqual(rowsOf(await search(ctx, 'ALPHA'), GROWN), [0, 1, 2, 3]);
  for (const f of files) {
    const now = fs.readFileSync(convsummary.fileFor(f));
    asVersion2(f);
    // Not 'auto': with one summary of each form the store of the first model holds more, and is chosen.
    const r = await search(ctx, 'ALPHA', { searchSpace: 'build' });
    assert.ok(r.ok && r.hits.length > 50);
    assert.deepStrictEqual(rowsOf(r, GROWN), []);
    fs.writeFileSync(convsummary.fileFor(f), now);
  }
});

test('the vectors are newer than the text list, and a summary is older than its file', async function (t) {
  const ctx = await embedded(t, true);
  const meta = convindex.metaPath(ctx);
  const keep = (f) => [f, convsummary.fileFor(f)].map((x) => [x, fs.readFileSync(x)]);
  const shortMeta = keep(meta);
  const shortVec = keep(spaceFile(ctx));
  write(ctx, 'grown', BEGINNING.concat('DELTA five', 'DELTA six'));
  await build(ctx);
  // Not 'auto': the store of the first model holds the short text whole, and would be chosen.
  const found = async () => rowsOf(await search(ctx, 'ALPHA', { searchSpace: 'build' }), GROWN);
  assert.deepStrictEqual(await found(), [0, 1, 2, 3, 4, 5]);

  // meta.json is the one of before, put back as another file: its summary does not name it
  shortMeta.forEach(([f, body]) => fs.writeFileSync(f, body));
  assert.strictEqual(convsummary.isCurrent(meta), false);
  assert.deepStrictEqual(await found(), [0, 1, 2, 3], 'the full meta.json');
  assert.strictEqual(convsummary.isCurrent(meta), true);
  assert.deepStrictEqual(await found(), [0, 1, 2, 3], 'the summary made of it');

  // the summary of the short list of vectors beside the long list
  fs.writeFileSync(shortVec[1][0], shortVec[1][1]);
  assert.strictEqual(convsummary.readSpace(spaceFile(ctx)), null, 'a summary of another file is no summary');
  assert.deepStrictEqual(await found(), [0, 1, 2, 3]);
  assert.strictEqual(convsummary.isCurrent(spaceFile(ctx)), true, 'made again');
  assert.deepStrictEqual(await found(), [0, 1, 2, 3]);
});

test('the number of usable rows is exact from the summaries, and 0 when it cannot be known', function (t) {
  const dir = fs.mkdtempSync(path.join(makeCtx().home, 'sum-'));
  t.after(() => fs.rmSync(path.dirname(dir), { recursive: true, force: true }));
  const metaFile = path.join(dir, 'main', 'meta.json');
  const vecFile = path.join(dir, 'space', 'vec.json');
  [metaFile, vecFile].forEach((f) => fs.mkdirSync(path.dirname(f), { recursive: true }));
  // Hashes as keyflip makes them, and in every fifth list some of another form.
  const hash = (i, k, v) =>
    (v || 0) + i.toString(16).padStart(8, '0') + k.toString(16).padStart(i % 5 ? 7 : k % 9, '0');
  const meta = { schemaVersion: 7, layer: 'main', stats: { byApp: { x: {} } }, sources: {}, tail: { a: { b: 1 } } };
  const doc = { space: 'aaaa', rows: {} };
  const want = {};
  // about 3 MB each: rows lie across the blocks in which the file is scanned
  for (let i = 0; i < 4000; i++) {
    const id = 'app:local:"' + i + '"\n    "é';
    const had = Array.from({ length: 1 + (i % 50) }, (x, k) => hash(i, k));
    const has = had.slice(0, i % 7 === 1 ? Math.ceil(had.length / 2) : had.length);
    if (i % 7 === 2) has[i % had.length] = hash(i, i % had.length, 1);
    if (i % 7 > 1) has.push(hash(i, 99), hash(i, 100));
    want[id] = i % 7 === 2 ? i % had.length : Math.min(had.length, has.length);
    meta.sources[id] = { app: 'x', title: '\n    "t', chunks: has.length, chunkHashes: has };
    // a row that no search looks at stands between the others
    doc.rows[id] = i % 11 ? { dim: 2, count: had.length, chunkHashes: had } : { dim: 0, count: 0, chunkHashes: [] };
  }
  const save = function (indent) {
    fs.writeFileSync(metaFile, JSON.stringify(meta, null, indent) + '\n');
    fs.writeFileSync(vecFile, JSON.stringify(doc, null, indent) + '\n');
    convsummary.writeMeta(metaFile, convsummary.stampOf(metaFile), meta, () => '0'.repeat(16));
    convsummary.writeSpace(vecFile, convsummary.stampOf(vecFile), 'aaaa', doc);
  };
  const read = () => [convsummary.readMeta(metaFile, 7).sources, convsummary.readSpace(vecFile).rows];
  const wrong = function (exact) {
    const [sources, rows] = read();
    const ids = Object.keys(rows);
    assert.ok(ids.length > 3000);
    return ids.filter(function (id) {
      const n = convsummary.usableOf(rows[id], sources[id]);
      return exact ? n !== want[id] : n > want[id];
    });
  };
  save(2);
  assert.deepStrictEqual(wrong(true), []);
  // one side from the full file
  const [sources, rows] = read();
  for (const id of Object.keys(rows)) {
    assert.strictEqual(convsummary.usableOf(doc.rows[id], sources[id]), want[id]);
    assert.strictEqual(convsummary.usableOf(rows[id], meta.sources[id]), want[id]);
  }
  // places that name other rows, or nothing
  for (const f of [metaFile, vecFile]) {
    save(2);
    editSummary(f, (header, columns) => (columns.places = columns.places.slice(16) + columns.places.slice(0, 16)));
    assert.deepStrictEqual(wrong(false), []);
    editSummary(f, (header, columns) => (columns.places = 'z'.repeat(columns.places.length)));
    assert.deepStrictEqual(wrong(false), []);
  }
  // a file that another program wrote in another form
  save(0);
  assert.deepStrictEqual(wrong(false), []);
  // the file is replaced after its summary was read
  save(2);
  const seen = read();
  const id = Object.keys(want)[3];
  assert.strictEqual(want[id], 4);
  fs.writeFileSync(vecFile + '.new', fs.readFileSync(vecFile));
  fs.renameSync(vecFile + '.new', vecFile);
  assert.strictEqual(convsummary.usableOf(seen[1][id], seen[0][id]), 0);
});

test('1,000,000 chunks in 30,000 sources: only the changed ones are compared', async function (t) {
  const dir = fs.mkdtempSync(path.join(makeCtx().home, 'big-'));
  t.after(() => fs.rmSync(path.dirname(dir), { recursive: true, force: true }));
  const metaFile = path.join(dir, 'main', 'meta.json');
  const vecFile = path.join(dir, 'space', 'vec.json');
  [metaFile, vecFile].forEach((f) => fs.mkdirSync(path.dirname(f), { recursive: true }));
  const CHANGED = 300;
  const meta = { schemaVersion: 1, layer: 'main', sources: {} };
  const doc = { space: 'aaaa', rows: {} };
  let vectors = 0;
  for (let i = 0; i < 30000; i++) {
    const n = i < CHANGED ? 330 : 30 + (i % 3 ? 1 : 0);
    const had = Array.from({ length: n }, (x, k) => (i * 1000003 + k * 7919).toString(16).padStart(16, 'a'));
    const id = 'claude:local:' + i;
    vectors += n;
    doc.rows[id] = { dim: 1024, count: n, chunkHashes: had };
    const has = i < CHANGED ? had.concat('new-1', 'new-2') : had;
    meta.sources[id] = { app: 'claude', title: 't', chunks: has.length, chunkHashes: has };
  }
  assert.ok(vectors >= 1000000);
  fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2) + '\n');
  fs.writeFileSync(vecFile, JSON.stringify(doc, null, 2) + '\n');
  convsummary.writeMeta(metaFile, convsummary.stampOf(metaFile), meta, () => '0'.repeat(16));
  convsummary.writeSpace(vecFile, convsummary.stampOf(vecFile), 'aaaa', doc);
  const compare = async function (pick) {
    const times = [];
    let sum = 0;
    let opened = 0;
    for (let round = 0; round < 9; round++) {
      await null; // a search of its own
      const sources = convsummary.readMeta(metaFile, 1).sources;
      const rows = convsummary.readSpace(vecFile).rows;
      const ids = Object.keys(rows).filter((id, i) => pick(i));
      const open = fs.openSync;
      fs.openSync = (...a) => (opened++, open(...a));
      sum = 0;
      const at = performance.now();
      try {
        for (const id of ids) sum += convsummary.usableOf(rows[id], sources[id]);
      } finally {
        fs.openSync = open;
      }
      times.push(performance.now() - at);
    }
    return { sum: sum, opened: opened / 9, ms: times.sort((a, b) => a - b)[4] };
  };
  const same = await compare((i) => i >= CHANGED);
  const changed = await compare((i) => i < CHANGED);
  assert.strictEqual(same.opened, 0, 'a source that has not changed costs no file');
  assert.strictEqual(changed.opened, 2, 'each of the two files once');
  assert.strictEqual(same.sum + changed.sum, vectors);
  // It takes a few milliseconds; the limit is far above that, for a busy machine.
  const said = 'same ' + same.ms.toFixed(2) + ' ms, changed ' + changed.ms.toFixed(2) + ' ms';
  assert.ok(same.ms < 300 && changed.ms < 150, said);
});

test('legacy vectors that no longer are the ones the list describes are not used', async function (t) {
  const ctx = await embedded(t, false);
  write(ctx, 'grown', BEGINNING.concat('DELTA five'));
  await build(ctx, { embed: false });
  assert.deepStrictEqual(rowsOf(await search(ctx, 'ALPHA'), GROWN), [0, 1, 2, 3]);
  const file = convindex.vectorPath(ctx, GROWN);
  fs.utimesSync(file, new Date(1000), new Date(1000));
  assert.deepStrictEqual(rowsOf(await search(ctx, 'ALPHA'), GROWN), []);
  assert.deepStrictEqual(rowsOf(await search(ctx, 'ALPHA', { exact: true }), GROWN), []);
  assert.strictEqual(convindex.status(ctx).pendingChunks, 5);
});

test('a hybrid search keeps the weights of its model while a small part of a conversation waits', async function (t) {
  const ctx = await embedded(t, true);
  write(
    ctx,
    'grown',
    Array.from({ length: 200 }, (x, i) => 'ALPHA turn ' + i),
  );
  await build(ctx);
  const weights = async () => (await search(ctx, 'ALPHA', { mode: 'hybrid', limit: 5, perConv: 1 })).weights;
  ctx.env.KEYFLIP_EMBED_MODEL = 'model-two';
  const before = await search(ctx, 'ALPHA', { mode: 'hybrid' });
  assert.strictEqual(before.vectors, before.semanticCoverage.chunks);
  write(
    ctx,
    'grown',
    Array.from({ length: 201 }, (x, i) => 'ALPHA turn ' + i),
  );
  await build(ctx, { embed: false });
  const now = await search(ctx, 'ALPHA', { mode: 'hybrid' });
  assert.strictEqual(now.semanticCoverage.chunks - now.vectors, 1);
  assert.ok(now.vectors / now.semanticCoverage.chunks > 0.99);
  assert.deepStrictEqual(await weights(), before.weights);
});

test('a whole index: the hits are the plain cosine ranking of every row', async function (t) {
  const ctx = await embedded(t, true);
  const [q] = (await post('', { input: ['ALPHA GAMMA'] })).embeddings;
  const meta = convindex.readMeta(ctx);
  const hash = convindex.buildSpaceOf(ctx).hash;
  const all = [];
  Object.keys(meta.sources).forEach(function (id) {
    const buf = fs.readFileSync(convindex.spaceVectorPath(ctx, hash, id, 'f32'));
    for (let row = 0; row < meta.sources[id].chunks; row++) {
      let dot = 0;
      let na = 0;
      let nq = 0;
      for (let j = 0; j < DIM; j++) {
        const a = buf.readFloatLE((row * DIM + j) * 4);
        dot += a * q[j];
        na += a * a;
        nq += q[j] * q[j];
      }
      all.push({ id: id, chunk: row, score: dot / (Math.sqrt(na) * Math.sqrt(nq)) });
    }
  });
  all.sort((a, b) => b.score - a.score); // stable: equal scores stay in the order of the list
  for (const opts of [{}, { exact: true }]) {
    const r = await search(ctx, 'ALPHA GAMMA', opts);
    assert.deepStrictEqual(
      r.hits.map((h) => ({ id: h.id, chunk: h.chunk, score: h.score })),
      all,
    );
  }
});
