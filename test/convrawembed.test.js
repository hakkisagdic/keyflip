// FAB-2914 D3: the raw layer's vectors, made at low priority. `conv index --embed-raw` waits until the main layer
// has no pending chunk, embeds only a duty share of the time (`--duty`, default 25 %) on top of the load brake,
// stops cleanly on a pause flag (`conv index --pause`) and continues where it left off after `--resume`; the raw
// vectors are float16. Synthetic transcripts and a stub embedding endpoint only.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import http from 'http';
import path from 'path';
import crypto from 'crypto';
import { spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx, slow } from './helpers.js';
import * as convindex from '../src/convindex.js';
import * as config from '../src/config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');
const SID = 'eeeeeeee-0000-4000-8000-00000000d301';
const SID2 = 'ffffffff-0000-4000-8000-00000000d302';
const DIM = 8;
const lines = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

// A session with `n` tool calls: each input and each output is one raw item (one chunk), plus one thinking block.
function sessionRows(sid, n, from) {
  const rows = [
    {
      type: 'user',
      timestamp: '2026-04-01T10:00:00.000Z',
      cwd: '/work/rawvec',
      sessionId: sid,
      message: { role: 'user', content: 'walk the build logs please' },
    },
  ];
  for (let i = from || 0; i < n; i++) {
    const id = 'toolu_' + sid.slice(0, 4) + '_' + i;
    rows.push({
      type: 'assistant',
      timestamp: '2026-04-01T10:0' + (i % 10) + ':01.000Z',
      sessionId: sid,
      message: {
        role: 'assistant',
        content: [
          i === 0 ? { type: 'thinking', thinking: 'the opalgrove step comes first', signature: 's' } : null,
          { type: 'text', text: 'Reading log ' + i + '.' },
          { type: 'tool_use', id: id, name: 'Bash', input: { command: 'cat build-' + i + '.log' } },
        ].filter(Boolean),
      },
    });
    rows.push({
      type: 'user',
      timestamp: '2026-04-01T10:0' + (i % 10) + ':02.000Z',
      sessionId: sid,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: id, content: 'log ' + i + ': vectorword' + i + ' finished' }],
      },
    });
  }
  rows.push({
    type: 'assistant',
    timestamp: '2026-04-01T10:59:00.000Z',
    sessionId: sid,
    message: { role: 'assistant', content: [{ type: 'text', text: 'All logs are read.' }] },
  });
  return rows;
}

function projDir(home) {
  const dir = path.join(home, '.claude', 'projects', '-work-rawvec');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function seed(home, n) {
  fs.writeFileSync(path.join(projDir(home), SID + '.jsonl'), lines(sessionRows(SID, n || 6)));
}

function ctxFor() {
  const ctx = makeCtx();
  ctx.env = {};
  return ctx;
}

// The stub endpoint: a text's vector depends on the text only, so two runs make the same vectors.
function vectorOf(text) {
  const h = crypto.createHash('sha256').update(text).digest();
  const v = [];
  for (let j = 0; j < DIM; j++) v.push((h[j] - 128) / 97);
  return v;
}
function stub(counters, onCall) {
  return async function (url, body) {
    counters.calls = (counters.calls || 0) + 1;
    counters.inputs = (counters.inputs || 0) + body.input.length;
    if (onCall) await onCall(counters, body);
    return { model: body.model, embeddings: body.input.map(vectorOf) };
  };
}

const rawDir = (ctx) => path.join(ctx.configDir, 'conv-index', 'raw');
function rawMeta(ctx) {
  return JSON.parse(fs.readFileSync(path.join(rawDir(ctx), 'meta.json'), 'utf8'));
}
function rawVecFiles(ctx) {
  const dir = path.join(rawDir(ctx), 'vectors');
  if (!fs.existsSync(dir)) return {};
  const out = {};
  for (const n of fs.readdirSync(dir).sort()) out[n] = fs.readFileSync(path.join(dir, n)).toString('hex');
  return out;
}
function rawChunkTexts(ctx) {
  const dir = path.join(rawDir(ctx), 'chunks');
  const out = [];
  for (const n of fs.readdirSync(dir).sort()) {
    for (const l of fs.readFileSync(path.join(dir, n), 'utf8').split('\n')) if (l.trim()) out.push(JSON.parse(l).text);
  }
  return out;
}

// The main layer built and fully embedded; the raw layer filled (no raw vectors yet).
async function ready(ctx, n) {
  seed(ctx.home, n);
  const r = await convindex.build(ctx, { embed: true, post: stub({}) });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(convindex.status(ctx).pendingChunks, 0, 'the main layer is fully embedded');
  return r;
}

const fast = (over) => Object.assign({ duty: 100, embedBatch: 2, sleep: async () => {} }, over || {});

// ---- K8: the main layer goes first ------------------------------------------------------------

test('K8: --embed-raw does not start while the main layer has pending chunks', async function () {
  const ctx = ctxFor();
  seed(ctx.home);
  await convindex.build(ctx, {}); // lexical only: every main chunk is pending
  assert.ok(convindex.status(ctx).pendingChunks > 0);
  const c = {};
  const r = await convindex.embedRaw(ctx, fast({ duty: 25, post: stub(c) }));
  assert.strictEqual(c.calls || 0, 0, 'no embedding request for the raw layer');
  assert.ok(r.waiting && r.waiting.reason === 'main-first', JSON.stringify(r));
  assert.ok(r.waiting.pendingChunks > 0);
  assert.match(r.message, /main layer first/);
  assert.deepStrictEqual(rawVecFiles(ctx), {}, 'no raw vector written');
});

test('FAB-3657: --alongside-main (or conv.rawWaitsForMain off) embeds the raw layer while main is pending', async function () {
  const ctx = ctxFor();
  seed(ctx.home);
  await convindex.build(ctx, {}); // lexical only: every main chunk is pending
  assert.ok(convindex.status(ctx).pendingChunks > 0);
  const c1 = {};
  const r1 = await convindex.embedRaw(ctx, fast({ post: stub(c1), alongsideMain: true }));
  assert.ok(!r1.waiting, 'no main-first wait with alongsideMain: ' + JSON.stringify(r1.waiting || null));
  assert.ok((c1.calls || 0) > 0, 'raw chunks were sent to the endpoint');
  assert.ok(Object.keys(rawVecFiles(ctx)).length > 0, 'raw vectors written');
  assert.ok(convindex.status(ctx).pendingChunks > 0, 'the main layer is still pending');

  const ctx2 = ctxFor();
  seed(ctx2.home);
  await convindex.build(ctx2, {});
  config.set(ctx2, 'conv.rawWaitsForMain', 'false');
  const c2 = {};
  const r2 = await convindex.embedRaw(ctx2, fast({ post: stub(c2) }));
  assert.ok(!r2.waiting, 'config off lifts the main-first wait');
  assert.ok((c2.calls || 0) > 0);
});

test('K8: once the main layer is embedded, --embed-raw embeds every raw chunk as float16', async function () {
  const ctx = ctxFor();
  await ready(ctx);
  const chunks = rawChunkTexts(ctx).length;
  assert.ok(chunks >= 13, 'six inputs, six outputs and a thinking block: ' + chunks);
  const c = {};
  const r = await convindex.embedRaw(ctx, fast({ post: stub(c) }));
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.complete, true);
  assert.strictEqual(r.embeddedChunks, chunks);
  assert.strictEqual(c.inputs, chunks, 'each raw chunk embedded once');
  const meta = rawMeta(ctx);
  let count = 0;
  for (const id of Object.keys(meta.sources)) {
    const s = meta.sources[id];
    if (!s.chunks) continue;
    assert.strictEqual(s.vec.dtype, 'f16');
    assert.strictEqual(s.vec.dim, DIM);
    assert.strictEqual(s.vec.count, s.chunks);
    count += s.vec.count;
  }
  assert.strictEqual(count, chunks);
  const files = rawVecFiles(ctx);
  const bytes = Object.values(files).reduce((n, hex) => n + hex.length / 2, 0);
  assert.strictEqual(bytes, chunks * DIM * 2, 'two bytes per dimension');
  assert.ok(
    Object.keys(files).every((n) => n.endsWith('.f16')),
    'raw vector files are .f16',
  );
  // Nothing left: a second run sends nothing.
  const c2 = {};
  const r2 = await convindex.embedRaw(ctx, fast({ post: stub(c2) }));
  assert.strictEqual(c2.calls || 0, 0);
  assert.strictEqual(r2.complete, true);
  // The main layer's vectors are untouched float32.
  assert.ok(fs.readdirSync(path.join(ctx.configDir, 'conv-index', 'vectors')).every((n) => n.endsWith('.f32')));
});

test('K8: conv status reports raw-layer embedding progress separately (and in JSON)', async function () {
  const ctx = ctxFor();
  await ready(ctx);
  const total = rawChunkTexts(ctx).length;
  let st = convindex.status(ctx);
  assert.ok(st.raw && st.raw.embedding, JSON.stringify(st.raw));
  assert.strictEqual(st.raw.embedding.vectorChunks, 0);
  assert.strictEqual(st.raw.embedding.chunks, total);
  assert.strictEqual(st.raw.embedding.dtype, 'f16');
  await convindex.embedRaw(ctx, fast({ post: stub({}), maxChunks: 4 }));
  st = convindex.status(ctx);
  assert.strictEqual(st.raw.embedding.vectorChunks, 4);
  assert.strictEqual(st.raw.embedding.pendingChunks, total - 4);
  assert.strictEqual(st.raw.embedding.paused, false);
  // The main layer's own figures do not count the raw layer.
  assert.strictEqual(st.pendingChunks, 0);
});

// ---- duty cycle ---------------------------------------------------------------------------------

test('--duty 25 sleeps three times the work time after each batch; --duty 50 once', async function () {
  for (const [duty, want] of [
    [25, 300],
    [50, 100],
  ]) {
    const ctx = ctxFor();
    await ready(ctx);
    let now = 1000000;
    const sleeps = [];
    const c = {};
    const r = await convindex.embedRaw(ctx, {
      duty: duty,
      embedBatch: 2,
      clock: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
      post: stub(c, async () => {
        now += 100; // each request "takes" 100 ms
      }),
    });
    assert.strictEqual(r.complete, true);
    assert.ok(c.calls >= 7);
    const dutySleeps = sleeps.filter((ms) => ms === want);
    assert.ok(dutySleeps.length >= c.calls - 1, 'duty ' + duty + ': ' + JSON.stringify(sleeps));
    assert.ok(
      sleeps.every((ms) => ms === want || ms < want),
      'no sleep longer than the duty share: ' + JSON.stringify(sleeps),
    );
    assert.strictEqual(r.duty, duty);
    assert.ok(r.workMs >= c.calls * 100);
  }
});

test('the load brake governs the raw embedding too', async function () {
  const ctx = ctxFor();
  await ready(ctx);
  const sleeps = [];
  const c = {};
  const r = await convindex.embedRaw(ctx, {
    duty: 100,
    embedBatch: 4,
    embedPauseMs: 10,
    cores: 4,
    maxLoadFactor: 1.5, // the brake is off by default (FAB-3522); this test turns it on
    loadavg: () => 4 * 3, // twice the 1.5 x cores limit: back off, never give up within the run
    loadGiveUpMin: 0,
    sleep: async (ms) => void sleeps.push(ms),
    post: stub(c),
  });
  assert.strictEqual(r.complete, true);
  assert.ok(sleeps.filter((ms) => ms >= 20).length >= c.calls, 'a back-off sleep before each batch: ' + sleeps);
});

test('meta.json is rewritten at most every 10 minutes; the journal keeps status current in between', async function () {
  const ctx = ctxFor();
  await ready(ctx);
  const total = rawChunkTexts(ctx).length;
  let now = 5000000;
  const seenMid = [];
  const r = await convindex.embedRaw(ctx, {
    duty: 25,
    embedBatch: 1,
    clock: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    post: stub({}, async (cnt) => {
      // Each request takes 20 s: with its 60 s duty sleep every batch ends a 30 s slice.
      now += 20000;
      if (cnt.calls === 5) {
        const committed = Object.values(rawMeta(ctx).sources).reduce((n, s) => n + ((s.vec && s.vec.count) || 0), 0);
        seenMid.push({ status: convindex.status(ctx).raw.embedding.vectorChunks, committed: committed });
      }
    }),
  });
  assert.strictEqual(r.complete, true);
  // ~80 s per chunk: one commit after 10 minutes, one at the end.
  assert.ok(total * 80 > 600 && total * 80 < 1200, 'the fixture spans one commit interval: ' + total);
  assert.strictEqual(r.commits, 2, JSON.stringify(r));
  assert.deepStrictEqual(seenMid, [{ status: 4, committed: 0 }], 'status reads the journal before the commit');
  assert.strictEqual(convindex.status(ctx).raw.embedding.vectorChunks, total);
  assert.ok(!fs.existsSync(path.join(rawDir(ctx), 'vectors.journal.json')), 'the journal is folded in at the end');
});

// ---- pause / resume -------------------------------------------------------------------------------

test('K8: a pause flag stops the run before its next request; --resume continues where it left off', async function () {
  const ctx = ctxFor();
  await ready(ctx);
  const total = rawChunkTexts(ctx).length;
  // Reference: one uninterrupted run on a twin index.
  const twin = ctxFor();
  await ready(twin);
  await convindex.embedRaw(twin, fast({ post: stub({}) }));
  const want = rawVecFiles(twin);

  const c = {};
  const r1 = await convindex.embedRaw(
    ctx,
    fast({
      post: stub(c, async (cnt) => {
        if (cnt.calls === 2) convindex.rawEmbedPause(ctx, true); // `conv index --pause` from another shell
      }),
    }),
  );
  assert.strictEqual(c.calls, 2, 'no request after the pause flag');
  assert.ok(r1.stopped && r1.stopped.reason === 'paused', JSON.stringify(r1.stopped));
  assert.strictEqual(r1.embeddedChunks, 4, 'the batch in flight is kept');
  assert.strictEqual(convindex.status(ctx).raw.embedding.vectorChunks, 4, 'progress committed');
  assert.strictEqual(convindex.status(ctx).raw.embedding.paused, true);

  // While paused a new run does nothing.
  const c2 = {};
  const r2 = await convindex.embedRaw(ctx, fast({ post: stub(c2) }));
  assert.strictEqual(c2.calls || 0, 0);
  assert.ok(r2.paused, JSON.stringify(r2));

  const res = convindex.rawEmbedPause(ctx, false);
  assert.strictEqual(res.paused, false);
  assert.strictEqual(res.changed, true);
  const c3 = {};
  const r3 = await convindex.embedRaw(ctx, fast({ post: stub(c3) }));
  assert.strictEqual(r3.complete, true);
  assert.strictEqual(c3.inputs, total - 4, 'only what was left is embedded');
  assert.deepStrictEqual(rawVecFiles(ctx), want, 'the same vectors as one uninterrupted run');
});

test('a pause during a duty sleep ends the sleep early and sends nothing more', async function () {
  const factor = slow();
  const ctx = ctxFor();
  await ready(ctx);
  const c = {};
  const t0 = Date.now();
  const r = await convindex.embedRaw(ctx, {
    duty: 1, // 99 x the work time asleep after each batch
    embedBatch: 2,
    post: stub(c, async () => {
      await new Promise((res) => setTimeout(res, 30 * factor)); // ~3 s * factor of duty sleep follows
      setTimeout(() => convindex.rawEmbedPause(ctx, true), 200);
    }),
  });
  assert.strictEqual(c.calls, 1);
  assert.strictEqual(r.stopped && r.stopped.reason, 'paused');
  assert.ok(Date.now() - t0 < 2500 * factor, 'the sleep was cut short: ' + (Date.now() - t0) + ' ms');
});

test('vectors past the committed count (a killed run) are cut before new ones are appended', async function () {
  const ctx = ctxFor();
  await ready(ctx);
  const twin = ctxFor();
  await ready(twin);
  await convindex.embedRaw(twin, fast({ post: stub({}) }));
  await convindex.embedRaw(ctx, fast({ post: stub({}), maxChunks: 2 }));
  const dir = path.join(rawDir(ctx), 'vectors');
  const f = path.join(dir, fs.readdirSync(dir)[0]);
  fs.appendFileSync(f, Buffer.alloc(DIM * 2 * 3, 0x7b)); // three uncommitted vectors of garbage
  await convindex.embedRaw(ctx, fast({ post: stub({}) }));
  assert.deepStrictEqual(rawVecFiles(ctx), rawVecFiles(twin));
});

test('a raw chunk file out of line with its row is skipped and reported, never embedded out of order', async function () {
  const ctx = ctxFor();
  await ready(ctx);
  const dir = path.join(rawDir(ctx), 'chunks');
  const f = path.join(dir, fs.readdirSync(dir)[0]);
  const body = fs.readFileSync(f, 'utf8');
  const lineTwo = body.indexOf('\n') + 1;
  // The second line claims to be chunk 7 (same length, so the committed size still matches).
  const bad = body.slice(0, lineTwo) + body.slice(lineTwo).replace('"n":1,', '"n":7,');
  assert.notStrictEqual(bad, body);
  fs.writeFileSync(f, bad);
  const c = {};
  const r = await convindex.embedRaw(ctx, fast({ embedBatch: 8, post: stub(c) }));
  assert.strictEqual(r.complete, false);
  assert.strictEqual(r.skippedSources, 1);
  assert.strictEqual(r.embeddedChunks, 1, 'only the chunk before the bad line');
  assert.match(r.message, /skipped/);
  const again = await convindex.embedRaw(ctx, fast({ embedBatch: 8, post: stub({}) }));
  assert.strictEqual(again.embeddedChunks, 0);
  assert.strictEqual(again.complete, false);
});

test('a grown transcript keeps its raw vectors; only the new raw chunks are embedded', async function () {
  const ctx = ctxFor();
  await ready(ctx, 3);
  await convindex.embedRaw(ctx, fast({ post: stub({}) }));
  const before = rawChunkTexts(ctx).length;
  // Three more tool calls appended to the same transcript.
  const file = path.join(projDir(ctx.home), SID + '.jsonl');
  const more = sessionRows(SID, 6, 3).slice(1); // no new first user line
  fs.appendFileSync(file, lines(more));
  await convindex.build(ctx, { embed: true, post: stub({}) });
  const after = rawChunkTexts(ctx).length;
  assert.ok(after > before);
  const c = {};
  const r = await convindex.embedRaw(ctx, fast({ post: stub(c) }));
  assert.strictEqual(r.complete, true);
  assert.strictEqual(c.inputs, after - before, 'old raw chunks keep their vectors');
  const st = convindex.status(ctx).raw.embedding;
  assert.strictEqual(st.vectorChunks, after);
});

test('a raw build that meets a raw-embedding slice holding the lock waits for it instead of skipping the raw layer', async function () {
  const ctx = ctxFor();
  await ready(ctx, 3);
  const before = rawChunkTexts(ctx).length;
  fs.appendFileSync(path.join(projDir(ctx.home), SID + '.jsonl'), lines(sessionRows(SID, 5, 3).slice(1)));
  // Another process holds the raw build lock as an embedding slice for ~600 ms, then lets go.
  const lockFile = path.join(rawDir(ctx), 'build.lock');
  const holder = spawn(
    process.execPath,
    [
      '-e',
      "const fs=require('fs');const f=process.argv[1];" +
        "fs.writeFileSync(f,JSON.stringify({pid:process.pid,startedAt:new Date().toISOString(),token:'t',purpose:'embed-raw'}));" +
        'setTimeout(()=>{fs.rmSync(f,{force:true});process.exit(0)},600);',
      lockFile,
    ],
    { stdio: 'ignore' },
  );
  const gone = new Promise((resolve) => holder.on('close', resolve));
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(lockFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.ok(fs.existsSync(lockFile), 'the holder took the lock');
  const t0 = Date.now();
  const r = await convindex.build(ctx, { embed: true, post: stub({}) });
  await gone;
  assert.ok(!r.raw.busy, 'the raw layer was not left for the next run: ' + JSON.stringify(r.raw));
  assert.ok(Date.now() - t0 >= 300, 'it waited for the slice');
  assert.ok(rawChunkTexts(ctx).length > before, 'the new raw items are in');
});

// ---- float16 ----------------------------------------------------------------------------------------

test('float16 round trip: exact for representable values, nearest-even otherwise, inf/nan/subnormal kept', function () {
  const exact = [0, 1, -1, 0.5, -2, 1024, 65504, -65504, 1023 * 2 ** -24, 2 ** -14, 2 ** -24, 0.333251953125];
  const back = convindex.decodeF16(convindex.encodeF16(exact));
  assert.deepStrictEqual(Array.from(back), exact);
  const near = [1 / 3, Math.PI, -0.1, 0.7071067811865476, 12345.678];
  const b2 = convindex.decodeF16(convindex.encodeF16(near));
  near.forEach((v, i) => assert.ok(Math.abs(b2[i] - v) <= Math.abs(v) * 2 ** -11, v + ' -> ' + b2[i]));
  // Ties go to even: 1 + 2^-11 is halfway between 1 and 1 + 2^-10.
  assert.strictEqual(convindex.decodeF16(convindex.encodeF16([1 + 2 ** -11]))[0], 1);
  assert.strictEqual(convindex.decodeF16(convindex.encodeF16([1 + 3 * 2 ** -11]))[0], 1 + 2 ** -9);
  const special = convindex.decodeF16(convindex.encodeF16([Infinity, -Infinity, NaN, 1e6, 2 ** -26]));
  assert.strictEqual(special[0], Infinity);
  assert.strictEqual(special[1], -Infinity);
  assert.ok(Number.isNaN(special[2]));
  assert.strictEqual(special[3], Infinity, 'overflow saturates to infinity');
  assert.strictEqual(special[4], 0, 'below half the smallest subnormal rounds to zero');
  assert.strictEqual(convindex.encodeF16([1, -2]).length, 4, 'two bytes per value');
});

test('stored raw vectors decode to the endpoint vectors within float16 precision; --raw semantic finds them', async function () {
  const ctx = ctxFor();
  await ready(ctx);
  await convindex.embedRaw(ctx, fast({ post: stub({}) }));
  const meta = rawMeta(ctx);
  const dir = path.join(rawDir(ctx), 'chunks');
  for (const id of Object.keys(meta.sources)) {
    const s = meta.sources[id];
    if (!s.chunks) continue;
    const texts = [];
    const cf = fs.readdirSync(dir).find((n) => fs.statSync(path.join(dir, n)).size === s.chunkBytes);
    for (const l of fs.readFileSync(path.join(dir, cf), 'utf8').split('\n'))
      if (l.trim()) texts.push(JSON.parse(l).text);
    const vf = path.join(rawDir(ctx), 'vectors', cf.replace(/\.jsonl$/, '.f16'));
    const got = convindex.decodeF16(fs.readFileSync(vf));
    texts.forEach((t, i) => {
      const v = vectorOf(t);
      for (let j = 0; j < DIM; j++) assert.ok(Math.abs(got[i * DIM + j] - v[j]) <= Math.abs(v[j]) * 2 ** -11 + 1e-7);
    });
  }
  // A query whose text equals one raw chunk ranks that chunk first in the raw layer.
  const target = rawChunkTexts(ctx).find((t) => /vectorword4/.test(t));
  const r = await convindex.search(ctx, target, { mode: 'semantic', raw: true, post: stub({}) });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  const top = r.hits.find((h) => h.layer === 'raw');
  assert.ok(top, JSON.stringify(r.hits));
  assert.match(top.snippet, /vectorword4/);
  // Without raw the main layer's ranking keeps its shape.
  const plain = await convindex.search(ctx, target, { mode: 'semantic', post: stub({}) });
  assert.ok(plain.hits.every((h) => h.layer === undefined));
});

// ---- CLI ----------------------------------------------------------------------------------------------

function envFor(h, extra) {
  return Object.assign(
    {},
    process.env,
    {
      HOME: h,
      USERPROFILE: h,
      XDG_CONFIG_HOME: path.join(h, '.config'),
      KEYFLIP_CONFIG_DIR: path.join(h, '.config', 'keyflip'),
      APPDATA: path.join(h, 'AppData', 'Roaming'),
      CODEX_HOME: path.join(h, '.codex'),
      KEYFLIP_TEST_CLAUDE: 'stopped',
    },
    extra || {},
  );
}
function run(h, args, extra) {
  return spawnSync(process.execPath, [BIN].concat(args), { encoding: 'utf8', env: envFor(h, extra) });
}
// A run that talks to the in-process stub server must not block this event loop (spawnSync would deadlock).
function runAsync(h, args, extra) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN].concat(args), {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: envFor(h, extra),
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ status: code, stdout: stdout, stderr: stderr }));
  });
}

// A stub Ollama on loopback that records when each request arrived.
async function stubServer() {
  const seen = [];
  let holdAt = null;
  const held = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const parsed = JSON.parse(body);
      seen.push({ at: Date.now(), n: parsed.input.length });
      const respond = () => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ embeddings: parsed.input.map(vectorOf) }));
      };
      if (holdAt !== null && seen.length > holdAt) held.push(respond);
      else respond();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server: server,
    seen: seen,
    url: 'http://127.0.0.1:' + server.address().port + '/api/embed',
    holdAfter(n) {
      holdAt = n;
    },
    release() {
      holdAt = null;
      while (held.length) held.shift()();
    },
  };
}

test('K8 (CLI): main layer first, then --pause stops a running --embed-raw, status shows it, --resume continues', async function (t) {
  const h = makeCtx().home;
  t.after(() => fs.rmSync(h, { recursive: true, force: true }));
  fs.writeFileSync(path.join(projDir(h), SID + '.jsonl'), lines(sessionRows(SID, 12)));
  fs.writeFileSync(path.join(projDir(h), SID2 + '.jsonl'), lines(sessionRows(SID2, 12)));
  const stubS = await stubServer();
  t.after(() => {
    stubS.release();
    return new Promise((resolve) => stubS.server.close(resolve));
  });
  const env = { KEYFLIP_EMBED_URL: stubS.url };

  const lex = run(h, ['conv', 'index', '--no-embed', '--json'], env);
  assert.strictEqual(lex.status, 0, lex.stderr);
  const first = await runAsync(h, ['conv', 'index', '--embed-raw', '--duty', '25'], env);
  assert.strictEqual(first.status, 0, first.stderr);
  assert.match(first.stdout, /main layer first/);
  assert.strictEqual(stubS.seen.length, 0, 'no request while the main layer is pending');

  const main = await runAsync(h, ['conv', 'index', '--embed', '--json'], env);
  assert.strictEqual(main.status, 0, main.stderr);
  const mainRequests = stubS.seen.length;
  stubS.seen.length = 0;
  stubS.holdAfter(3);

  // A slow-paced run: one chunk per request, 150 ms apart.
  const child = spawn(
    process.execPath,
    [BIN, 'conv', 'index', '--embed-raw', '--duty', '25', '--embed-batch', '1', '--embed-pause-ms', '150', '--json'],
    { stdio: ['ignore', 'pipe', 'pipe'], env: envFor(h, env) },
  );
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (err += d));
  const exited = new Promise((resolve) => child.on('close', (code) => resolve(code)));
  await new Promise((resolve, reject) => {
    const deadline = Date.now() + 20000;
    const tick = () => {
      if (stubS.seen.length >= 3) return resolve();
      if (Date.now() > deadline) return reject(new Error('no raw requests: ' + err));
      setTimeout(tick, 20);
    };
    tick();
  });
  const pause = await new Promise((resolve) => {
    const p = spawn(process.execPath, [BIN, 'conv', 'index', '--pause'], { env: envFor(h, env) });
    let o = '';
    p.stdout.on('data', (d) => (o += d));
    p.on('close', (code) => resolve({ code: code, out: o }));
  });
  assert.strictEqual(pause.code, 0);
  stubS.release();
  assert.match(pause.out, /paused/i);
  const flagAt = fs.statSync(path.join(h, '.config', 'keyflip', 'conv-index', 'raw', 'embed.pause')).mtimeMs;
  const code = await exited;
  assert.strictEqual(code, 0, err);
  const report = JSON.parse(out);
  assert.strictEqual(report.stopped.reason, 'paused');
  const late = stubS.seen.filter((s) => s.at > flagAt + 100);
  assert.deepStrictEqual(late, [], 'no embedding request after the pause flag');
  const doneBefore = report.embeddedChunks;
  assert.ok(doneBefore >= 3);

  const st = run(h, ['conv', 'status'], env);
  assert.strictEqual(st.status, 0, st.stderr);
  assert.match(st.stdout, /raw vectors: \d+\/\d+ chunks .*paused/);
  const stJson = JSON.parse(run(h, ['conv', 'status', '--json'], env).stdout);
  assert.strictEqual(stJson.raw.embedding.paused, true);
  assert.strictEqual(stJson.raw.embedding.vectorChunks, doneBefore);
  const total = stJson.raw.embedding.chunks;

  const resumed = run(h, ['conv', 'index', '--resume'], env);
  assert.strictEqual(resumed.status, 0, resumed.stderr);
  assert.match(resumed.stdout, /resumed/i);
  stubS.seen.length = 0;
  const rest = await runAsync(h, ['conv', 'index', '--embed-raw', '--duty', '100', '--json'], env);
  assert.strictEqual(rest.status, 0, rest.stderr);
  const r2 = JSON.parse(rest.stdout);
  assert.strictEqual(r2.complete, true);
  assert.strictEqual(
    stubS.seen.reduce((n, s) => n + s.n, 0),
    total - doneBefore,
    'continues where it left off',
  );
  assert.ok(mainRequests > 0);
});
