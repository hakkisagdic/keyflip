// FAB-4805: the local halves of an external embedding run. `conv index --export-embed-input` writes the masked,
// clean, not yet embedded raw chunks; `--import-vectors` takes vectors made elsewhere behind a parity gate. No
// network and no GPU: the embedding endpoint is a stub, the "external" vectors are made from the exported text.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { makeCtx } from './helpers.js';
import * as convindex from '../src/convindex.js';

const SIDS = [
  'aaaaaaaa-0000-4000-8000-00000000e401',
  'bbbbbbbb-0000-4000-8000-00000000e402',
  'cccccccc-0000-4000-8000-00000000e403',
];
const DIM = 8;
const FAKE_KEY = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('');
const FAKE_MAIL = 'fake-FAKE.person@example.com';
const lines = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

function sessionRows(sid, n) {
  const rows = [
    {
      type: 'user',
      timestamp: '2026-04-01T10:00:00.000Z',
      cwd: '/work/external',
      sessionId: sid,
      message: { role: 'user', content: 'walk the build logs please' },
    },
  ];
  for (let i = 0; i < n; i++) {
    const id = 'toolu_' + sid.slice(0, 4) + '_' + i;
    rows.push({
      type: 'assistant',
      timestamp: '2026-04-01T10:0' + (i % 10) + ':01.000Z',
      sessionId: sid,
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Reading log ' + i + '.' },
          { type: 'tool_use', id: id, name: 'Bash', input: { command: 'cat build-' + i + '.log' } },
        ],
      },
    });
    rows.push({
      type: 'user',
      timestamp: '2026-04-01T10:0' + (i % 10) + ':02.000Z',
      sessionId: sid,
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: id,
            content: 'log ' + i + ': vectorword' + i + ' ' + sid.slice(0, 4) + ' ' + FAKE_KEY + ' owner ' + FAKE_MAIL,
          },
        ],
      },
    });
  }
  return rows;
}

function ctxFor() {
  const ctx = makeCtx();
  ctx.env = {};
  const dir = path.join(ctx.home, '.claude', 'projects', '-work-external');
  fs.mkdirSync(dir, { recursive: true });
  SIDS.forEach((sid, k) => fs.writeFileSync(path.join(dir, sid + '.jsonl'), lines(sessionRows(sid, 3 + k))));
  return ctx;
}

function vectorOf(text) {
  const h = crypto.createHash('sha256').update(text).digest();
  const v = [];
  for (let j = 0; j < DIM; j++) v.push((h[j] - 128) / 97);
  return v;
}
function stub(counters) {
  return async function (url, body) {
    counters.calls = (counters.calls || 0) + 1;
    counters.inputs = (counters.inputs || 0) + body.input.length;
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
function rawChunkCount(ctx) {
  return Object.values(rawMeta(ctx).sources).reduce((n, s) => n + (s.chunks || 0), 0);
}

async function ready() {
  const ctx = ctxFor();
  const r = await convindex.build(ctx, { embed: true, post: stub({}) });
  assert.strictEqual(r.ok, true);
  return ctx;
}

const tmpRoot = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'kf-ext-'));
let seq = 0;
test.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
const freshOut = () => path.join(tmpRoot, 'out' + ++seq);

// A stand-in for gitleaks: flags every line that mentions `needle`.
const flagging = (needle) => (text) => {
  const found = [];
  text.split('\n').forEach((l, i) => {
    if (needle && l.indexOf(needle) !== -1) found.push({ line: i + 1, rule: 'stub-rule' });
  });
  return found;
};
const clean = flagging(null);

function exportRaw(ctx, over) {
  return convindex.exportEmbedInput(
    ctx,
    Object.assign({ layer: 'raw', out: freshOut(), gitleaksRun: clean }, over || {}),
  );
}

function chunkRows(dir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const rows = [];
  for (const f of manifest.files) {
    for (const l of fs.readFileSync(path.join(dir, f.name), 'utf8').split('\n')) if (l) rows.push(JSON.parse(l));
  }
  return { manifest, rows };
}

function npy(rows, dtype) {
  const dims = rows.length ? rows[0].length : 0;
  const f16 = dtype === 'f16';
  const body = Buffer.alloc(rows.length * dims * (f16 ? 2 : 4));
  rows.forEach((r, i) =>
    r.forEach((x, j) => {
      if (f16) {
        const f = new Float32Array([x]);
        const bits = new Uint32Array(f.buffer)[0];
        // round-trip through the repo's own half encoder is not exported: use a simple exact path for the tests
        const e = ((bits >>> 23) & 0xff) - 112;
        const half =
          x === 0 ? 0 : ((bits >>> 16) & 0x8000) | (Math.max(1, Math.min(30, e)) << 10) | ((bits & 0x7fffff) >>> 13);
        body.writeUInt16LE(half, (i * dims + j) * 2);
      } else body.writeFloatLE(x, (i * dims + j) * 4);
    }),
  );
  let header =
    "{'descr': '" +
    (f16 ? '<f2' : '<f4') +
    "', 'fortran_order': False, 'shape': (" +
    rows.length +
    ', ' +
    dims +
    '), }';
  const pad = 64 - ((10 + header.length + 1) % 64);
  header += ' '.repeat(pad) + '\n';
  const head = Buffer.alloc(10);
  head.write('\x93NUMPY', 0, 'latin1');
  head[6] = 1;
  head[7] = 0;
  head.writeUInt16LE(header.length, 8);
  return Buffer.concat([head, Buffer.from(header, 'latin1'), body]);
}

// Vectors "made elsewhere" for an export: same function as the stub endpoint, written as float32 .npy files.
function writeVectors(dir, mutate) {
  const { manifest, rows } = chunkRows(dir);
  let at = 0;
  manifest.files.forEach((f, i) => {
    let vecs = rows.slice(at, at + f.lines).map((r) => vectorOf(r.text));
    at += f.lines;
    if (mutate) vecs = mutate(vecs, i);
    fs.writeFileSync(path.join(dir, 'vectors-' + String(i + 1).padStart(4, '0') + '.npy'), npy(vecs, 'f32'));
  });
}

const importOpts = (dir, ctxStub, over) =>
  Object.assign({ layer: 'raw', dir: dir, post: stub(ctxStub || {}), random: () => 0.37 }, over || {});

// ---- export ----------------------------------------------------------------------------------------------

test('export: masked text only, files 0600 in a 0700 dir, manifest sha256 and counts right', async function () {
  const ctx = await ready();
  const total = rawChunkCount(ctx);
  const r = exportRaw(ctx);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.count, total);
  const { manifest, rows } = chunkRows(r.out);
  assert.strictEqual(rows.length, total);
  assert.strictEqual(manifest.count, total);
  assert.strictEqual(manifest.layer, 'raw');
  assert.strictEqual(manifest.gitleaks, true);
  assert.ok(manifest.patternVersion >= 1 && manifest.keyflipVersion && manifest.createdAt);
  assert.strictEqual(fs.statSync(r.out).mode & 0o777, 0o700);
  for (const f of manifest.files) {
    const file = path.join(r.out, f.name);
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    assert.strictEqual(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), f.sha256);
    assert.strictEqual(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length, f.lines);
  }
  assert.strictEqual(fs.statSync(path.join(r.out, 'manifest.json')).mode & 0o777, 0o600);
  const all = fs
    .readdirSync(r.out)
    .map((n) => fs.readFileSync(path.join(r.out, n), 'utf8'))
    .join('\n');
  assert.ok(!all.includes(FAKE_KEY), 'the fixture secret never appears');
  assert.ok(!all.includes(FAKE_MAIL), 'personal data is masked for a remote use');
  assert.ok(!all.includes(ctx.home), 'no machine path in the output');
  assert.ok(rows.every((x) => /#\d+$/.test(x.id) && typeof x.text === 'string'));
});

test('export: secrets in a long tool result never leave, wherever the text is cut into windows', async function () {
  const ctx = ctxFor();
  const rnd = (n) => crypto.randomBytes(n).toString('base64url');
  const secrets = [];
  const secret = (v) => (secrets.push(v), v);
  let log = '';
  // Every secret stands at another distance from the next window's edge.
  for (let i = 0; i < 24; i++) {
    log += 'step ' + i + ' walks the build and writes its report to the folder of the day. '.repeat(1 + (i % 7)) + '\n';
    log += 'mail key ' + secret('SG.' + rnd(16) + '.' + rnd(32)) + '\n';
    log += 'database password: ' + secret('Kiraz' + rnd(6)) + '\n';
    log +=
      'curl -u builder:' + secret('q7' + rnd(9)) + ' https://builder:' + secret('z4' + rnd(9)) + '@example.test/x\n';
    log += 'loose ' + secret(rnd(32)) + ' value\n';
  }
  const sid = SIDS[0];
  const file = path.join(ctx.home, '.claude', 'projects', '-work-external', sid + '.jsonl');
  const rows = sessionRows(sid, 1);
  rows[rows.length - 1].message.content[0].content = log;
  fs.writeFileSync(file, lines(rows));
  assert.strictEqual((await convindex.build(ctx, { embed: true, post: stub({}) })).ok, true);

  const r = exportRaw(ctx);
  const { manifest, rows: out } = chunkRows(r.out);
  assert.strictEqual(r.count, rawChunkCount(ctx), 'nothing is refused');
  assert.deepStrictEqual(Object.values(manifest.refused || {}).filter(Boolean), []);
  const all = out.map((x) => x.text).join('\n');
  assert.ok(out.length > 12, 'the log was cut into windows');
  for (const s of secrets) {
    assert.ok(!all.includes(s), 'a whole secret is in the package');
    // a cut one: no eight characters in a row of it either
    for (let i = 0; i + 8 <= s.length; i++)
      assert.ok(!all.includes(s.slice(i, i + 8)), 'a part of a secret is in the package');
  }
  for (let i = 0; i < 24; i++) assert.ok(all.includes('step ' + i + ' walks'), 'the text around them is kept');
});

test('export: refuses a non-empty directory; --limit caps the count', async function () {
  const ctx = await ready();
  const out = freshOut();
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, 'x'), 'x');
  assert.throws(() => exportRaw(ctx, { out: out }), /not empty/);
  const r = exportRaw(ctx, { limit: 4 });
  assert.strictEqual(r.count, 4);
});

test('export: only clean chunks are written, refusals are counted by category, the tail of that source waits', async function () {
  const ctx = await ready();
  const total = rawChunkCount(ctx);
  const residualCheck = (text) =>
    text.indexOf('vectorword1 ') !== -1
      ? { clean: false, count: 1, byCategory: { secret: 1 } }
      : { clean: true, count: 0, byCategory: {} };
  const r = exportRaw(ctx, { residualCheck: residualCheck });
  assert.ok(r.count < total);
  assert.ok(r.refused.secret >= SIDS.length, JSON.stringify(r.refused));
  const { rows } = chunkRows(r.out);
  assert.ok(rows.every((x) => x.text.indexOf('vectorword1 ') === -1));
  assert.ok(!JSON.stringify(r.refused).includes('vectorword'), 'counts only');
});

test('export: only chunks without a vector yet', async function () {
  const ctx = await ready();
  const total = rawChunkCount(ctx);
  await convindex.embedRaw(ctx, { duty: 100, embedBatch: 2, sleep: async () => {}, post: stub({}), maxChunks: 5 });
  const r = exportRaw(ctx);
  assert.ok(r.count > 0 && r.count < total, 'count ' + r.count + ' of ' + total);
  const done = await convindex.embedRaw(ctx, { duty: 100, embedBatch: 8, sleep: async () => {}, post: stub({}) });
  assert.strictEqual(done.complete, true);
  assert.strictEqual(exportRaw(ctx).count, 0);
});

test('export: --shard splits like --embed-raw --shard', async function () {
  const ctx = await ready();
  const a = exportRaw(ctx, { shard: '1/2' });
  const b = exportRaw(ctx, { shard: '2/2' });
  assert.strictEqual(a.count + b.count, rawChunkCount(ctx));
  const sources = (dir, k) => {
    for (const x of chunkRows(dir).rows) {
      const src = x.id.slice(0, x.id.lastIndexOf('#'));
      assert.ok(convindex.sourceInShard(src, { k: k, n: 2 }), x.id + ' is in shard ' + k);
    }
  };
  sources(a.out, 1);
  sources(b.out, 2);
  await convindex.embedRaw(ctx, { duty: 100, embedBatch: 8, sleep: async () => {}, post: stub({}), shard: '1/2' });
  assert.strictEqual(exportRaw(ctx, { shard: '1/2' }).count, 0, 'shard 1/2 is done');
  assert.strictEqual(exportRaw(ctx, { shard: '2/2' }).count, b.count, 'shard 2/2 is untouched');
});

test('export: gitleaks findings are dropped, counted by rule, and the file is rewritten', async function () {
  const ctx = await ready();
  const total = rawChunkCount(ctx);
  const r = exportRaw(ctx, { gitleaksRun: flagging('vectorword1 ') });
  assert.ok(r.gitleaksDropped['stub-rule'] >= SIDS.length, JSON.stringify(r.gitleaksDropped));
  assert.ok(r.count < total);
  const { manifest, rows } = chunkRows(r.out);
  assert.strictEqual(manifest.count, rows.length);
  assert.ok(rows.every((x) => x.text.indexOf('vectorword1 ') === -1));
  for (const f of manifest.files) {
    assert.strictEqual(
      crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(r.out, f.name)))
        .digest('hex'),
      f.sha256,
    );
  }
  // a source whose chunk was dropped contributes nothing after it
  const seen = new Map();
  for (const x of rows) {
    const src = x.id.slice(0, x.id.lastIndexOf('#'));
    const n = Number(x.id.slice(x.id.lastIndexOf('#') + 1));
    assert.strictEqual(n, seen.has(src) ? seen.get(src) + 1 : 0);
    seen.set(src, n);
  }
});

test('export: refuses without gitleaks unless --no-gitleaks', async function () {
  const ctx = await ready();
  assert.throws(() => convindex.exportEmbedInput(ctx, { layer: 'raw', out: freshOut() }), /gitleaks is not on PATH/);
  const r = convindex.exportEmbedInput(ctx, { layer: 'raw', out: freshOut(), gitleaks: false });
  assert.strictEqual(r.gitleaks, false);
  assert.strictEqual(chunkRows(r.out).manifest.gitleaks, false);
});

// ---- import ----------------------------------------------------------------------------------------------

test('import: wrong model, wrong dims, sha mismatch, row-count mismatch, NaN', async function () {
  const ctx = await ready();
  const edit = (dir, fn) => {
    const p = path.join(dir, 'manifest.json');
    const m = JSON.parse(fs.readFileSync(p, 'utf8'));
    fn(m);
    fs.writeFileSync(p, JSON.stringify(m));
  };
  let r = exportRaw(ctx);
  writeVectors(r.out);
  edit(r.out, (m) => (m.model = 'another-model'));
  let res = await convindex.importVectors(ctx, importOpts(r.out));
  assert.ok(!res.ok && /model/.test(res.error), res.error);

  r = exportRaw(ctx);
  writeVectors(r.out);
  edit(r.out, (m) => (m.dims = 99));
  res = await convindex.importVectors(ctx, importOpts(r.out));
  assert.ok(!res.ok && /dims/.test(res.error), res.error);

  r = exportRaw(ctx);
  writeVectors(r.out);
  fs.appendFileSync(path.join(r.out, 'chunks-0001.jsonl'), '\n');
  res = await convindex.importVectors(ctx, importOpts(r.out));
  assert.ok(!res.ok && /sha256/.test(res.error), res.error);

  r = exportRaw(ctx);
  writeVectors(r.out, (v) => v.slice(1));
  res = await convindex.importVectors(ctx, importOpts(r.out));
  assert.ok(!res.ok && /vector rows/.test(res.error), res.error);

  r = exportRaw(ctx);
  writeVectors(r.out, (v) => {
    v[2][3] = NaN;
    return v;
  });
  res = await convindex.importVectors(ctx, importOpts(r.out));
  assert.ok(!res.ok && /NaN/.test(res.error), res.error);
  assert.deepStrictEqual(rawVecFiles(ctx), {}, 'nothing was written by any refused import');
});

test('import: an id that already has a vector is refused', async function () {
  const ctx = await ready();
  const r = exportRaw(ctx);
  writeVectors(r.out);
  await convindex.embedRaw(ctx, { duty: 100, embedBatch: 2, sleep: async () => {}, post: stub({}), maxChunks: 4 });
  const before = rawVecFiles(ctx);
  const res = await convindex.importVectors(ctx, importOpts(r.out));
  assert.ok(!res.ok && /already has a vector|continue/.test(res.error), res.error);
  assert.deepStrictEqual(rawVecFiles(ctx), before);
});

test('import: identical vectors pass the parity gate; --embed-raw then sees those chunks as done', async function () {
  const ctx = await ready();
  const total = rawChunkCount(ctx);
  const r = exportRaw(ctx);
  writeVectors(r.out);
  const dry = await convindex.importVectors(ctx, importOpts(r.out, {}, { dryRun: true }));
  assert.strictEqual(dry.ok, true, JSON.stringify(dry));
  assert.strictEqual(dry.written, false);
  assert.deepStrictEqual(rawVecFiles(ctx), {}, '--dry-run writes nothing');
  assert.ok(dry.parity.min >= 0.999 && dry.parity.median >= 0.9999);

  const res = await convindex.importVectors(ctx, importOpts(r.out));
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.strictEqual(res.written, true);
  assert.strictEqual(res.chunks, total);
  const bytes = Object.values(rawVecFiles(ctx)).reduce((n, hex) => n + hex.length / 2, 0);
  assert.strictEqual(bytes, total * DIM * 2, 'two bytes per dimension');
  for (const s of Object.values(rawMeta(ctx).sources)) {
    if (!s.chunks) continue;
    assert.strictEqual(s.vec.count, s.chunks);
    assert.strictEqual(s.vec.dtype, 'f16');
    assert.strictEqual(s.vec.dim, DIM);
  }
  const c = {};
  const after = await convindex.embedRaw(ctx, { duty: 100, embedBatch: 4, sleep: async () => {}, post: stub(c) });
  assert.strictEqual(after.embeddedChunks, 0);
  assert.strictEqual(c.calls || 0, 0, 'no chunk is embedded again');
  assert.strictEqual(after.complete, true);
});

test('import: float16 files and a second import on top of a partial local run', async function () {
  const ctx = await ready();
  await convindex.embedRaw(ctx, { duty: 100, embedBatch: 2, sleep: async () => {}, post: stub({}), maxChunks: 4 });
  const local = rawVecFiles(ctx);
  const r = exportRaw(ctx);
  const { manifest, rows } = chunkRows(r.out);
  let at = 0;
  manifest.files.forEach((f, i) => {
    const vecs = rows.slice(at, at + f.lines).map((x) => vectorOf(x.text));
    at += f.lines;
    fs.writeFileSync(path.join(r.out, 'vectors-' + String(i + 1).padStart(4, '0') + '.npy'), npy(vecs, 'f16'));
  });
  const res = await convindex.importVectors(ctx, importOpts(r.out, {}, { minCos: 0.99 }));
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  const files = rawVecFiles(ctx);
  for (const n of Object.keys(local)) assert.ok(files[n].startsWith(local[n]), 'the local prefix is kept');
  const c = {};
  const after = await convindex.embedRaw(ctx, { duty: 100, embedBatch: 4, sleep: async () => {}, post: stub(c) });
  assert.strictEqual(c.calls || 0, 0);
  assert.strictEqual(after.complete, true);
});

test('import: vectors with noise (min cosine about 0.973) fail the gate and nothing is written', async function () {
  const ctx = await ready();
  const r = exportRaw(ctx);
  const t = Math.sqrt(1 / (0.973 * 0.973) - 1);
  writeVectors(r.out, (vecs) =>
    vecs.map((v) => {
      // add a component orthogonal to v, of length t * |v|: cosine(v, v') = 1 / sqrt(1 + t^2) = 0.973
      const u = new Array(DIM).fill(0);
      u[0] = -v[1];
      u[1] = v[0];
      const nu = Math.hypot(u[0], u[1]) || 1;
      const nv = Math.hypot(...v);
      return v.map((x, j) => x + (u[j] / nu) * t * nv);
    }),
  );
  const res = await convindex.importVectors(ctx, importOpts(r.out, {}, { paritySample: 1000 }));
  assert.strictEqual(res.ok, false);
  assert.match(res.error, /parity gate failed/);
  assert.ok(res.parity.min < 0.98 && res.parity.min > 0.96, JSON.stringify(res.parity));
  assert.deepStrictEqual(rawVecFiles(ctx), {});
  for (const s of Object.values(rawMeta(ctx).sources)) assert.ok(!s.vec);
});

// ---- round 2 (12 Dec) ------------------------------------------------------------------------------------

test('export: streams chunk files, holding at most one file of lines at a time', async function () {
  const ctx = await ready();
  const total = rawChunkCount(ctx);
  const out = freshOut();
  const seen = [];
  const events = [];
  const r = exportRaw(ctx, {
    out: out,
    linesPerFile: 3,
    onProgress: (p) => events.push(p),
    gitleaksRun: (text) => {
      // each call happens while the export is still running: the files written so far are all that exists
      seen.push({
        written: fs.readdirSync(out).filter((n) => n.startsWith('chunks-')).length,
        lines: text.split('\n').length - 1,
      });
      return [];
    },
  });
  assert.strictEqual(r.count, total);
  assert.ok(r.peakHeldLines <= 3, 'peak held lines ' + r.peakHeldLines);
  assert.ok(r.files.length >= 3 && seen.length === r.files.length);
  seen.forEach((s, i) =>
    assert.strictEqual(s.written, i, 'file ' + (i + 1) + ' is scanned before the next one exists'),
  );
  assert.strictEqual(events.filter((e) => e.phase === 'file').length, r.files.length);
  assert.strictEqual(events[events.length - 1].count, total);
});

test('export: an emptied middle file takes no number, and the set imports', async function () {
  const ctx = await ready();
  let call = 0;
  const r = exportRaw(ctx, {
    linesPerFile: 3,
    gitleaksRun: (text) => {
      call++;
      if (call !== 2) return [];
      const n = text.split('\n').length - 1;
      return Array.from({ length: n }, (_, i) => ({ line: i + 1, rule: 'stub-rule' }));
    },
  });
  assert.ok(call >= 3);
  assert.strictEqual(r.files.length, call - 1, 'the emptied file is not counted');
  r.files.forEach((f, i) => assert.strictEqual(f.name, 'chunks-' + String(i + 1).padStart(4, '0') + '.jsonl'));
  assert.deepStrictEqual(
    fs
      .readdirSync(r.out)
      .filter((n) => n.startsWith('chunks-'))
      .sort(),
    r.files.map((f) => f.name),
  );
  writeVectors(r.out);
  const res = await convindex.importVectors(ctx, importOpts(r.out, {}, { dryRun: true }));
  assert.strictEqual(res.ok, true, JSON.stringify(res));
});

test('export: gitleaks reads plain text, and a failing scan leaves nothing behind', async function () {
  const ctx = await ready();
  let calls = 0;
  const r = exportRaw(ctx, {
    gitleaksRun: (text) => {
      calls++;
      assert.ok(!text.includes('{"id"') && !text.includes('\\n'), 'plain text, not JSON lines');
      assert.ok(text.includes('vectorword'));
      return [];
    },
  });
  assert.ok(r.count > 0 && calls > 0);
  for (const [run, want] of [
    [
      () => {
        throw new Error('scanner exploded');
      },
      /scanner exploded/,
    ],
    [() => [{ line: 0, rule: 'stub-rule' }], /without a usable line/],
  ]) {
    const out = freshOut();
    assert.throws(() => exportRaw(ctx, { out: out, gitleaksRun: run }), want);
    assert.deepStrictEqual(fs.readdirSync(out), [], 'nothing is left in the export dir');
  }
});

// A gitleaks stand-in on disk: `body` is the code it runs.
function fakeGitleaks(body) {
  const bin = path.join(fs.mkdtempSync(path.join(tmpRoot, 'bin-')), 'gitleaks');
  fs.writeFileSync(bin, '#!' + process.execPath + '\n' + body + '\n', { mode: 0o755 });
  return bin;
}

test('export: a gitleaks run without a report is a failure, not a clean scan', async function () {
  const ctx = await ready();
  for (const body of ['process.exit(1);', 'process.exit(0);', 'process.stdout.write("null");']) {
    const out = freshOut();
    assert.throws(
      () => exportRaw(ctx, { out: out, gitleaksRun: undefined, gitleaksBin: fakeGitleaks(body) }),
      /no valid report/,
      body,
    );
    assert.deepStrictEqual(fs.readdirSync(out), []);
  }
  const ok = exportRaw(ctx, {
    gitleaksRun: undefined,
    gitleaksBin: fakeGitleaks(
      'const t = require("fs").readFileSync(0, "utf8"); process.stdout.write(process.argv[2] === "stdin" && t.includes("vectorword") ? "[]" : "");',
    ),
  });
  assert.ok(ok.count > 0);
});

test('import: a file with its rows shifted by one fails the parity gate, named by file', async function () {
  const ctx = await ready();
  const r = exportRaw(ctx, { linesPerFile: 4 });
  assert.ok(r.files.length >= 3, 'files: ' + r.files.length);
  writeVectors(r.out, (vecs, i) => (i === 1 ? vecs.slice(1).concat(vecs.slice(0, 1)) : vecs));
  const res = await convindex.importVectors(ctx, importOpts(r.out, {}, { paritySample: 1 }));
  assert.strictEqual(res.ok, false);
  assert.match(res.error, /parity gate failed/);
  assert.strictEqual(res.parity.worstFile.file, 'chunks-0002.jsonl');
  assert.ok(res.parity.files >= r.files.length, 'every file is sampled');
  assert.deepStrictEqual(rawVecFiles(ctx), {});
});

test('import: vectors committed by a concurrent --embed-raw during the parity gate are kept', async function () {
  const ctx = await ready();
  const r = exportRaw(ctx);
  writeVectors(r.out);
  let committed = null;
  let metaAfterCommit = null;
  const gate = async (url, body) => {
    if (!committed) {
      committed = {};
      const e = await convindex.embedRaw(ctx, {
        duty: 100,
        embedBatch: 2,
        sleep: async () => {},
        post: stub({}),
        maxChunks: 4,
      });
      assert.ok(e.embeddedChunks > 0);
      committed = rawVecFiles(ctx);
      metaAfterCommit = JSON.stringify(rawMeta(ctx));
    }
    return stub({})(url, body);
  };
  const res = await convindex.importVectors(ctx, importOpts(r.out, {}, { post: gate }));
  assert.ok(Object.keys(committed).length > 0, 'the concurrent run wrote vectors');
  assert.strictEqual(res.ok, false, JSON.stringify(res));
  assert.match(res.error, /changed while the parity gate ran/);
  assert.strictEqual(res.written, false);
  assert.deepStrictEqual(
    rawVecFiles(ctx),
    committed,
    'every vector the concurrent run wrote is still there, byte for byte',
  );
  assert.strictEqual(JSON.stringify(rawMeta(ctx)), metaAfterCommit, 'the meta is untouched');
  // a second import, after the concurrent run, adds only what is still missing
  const second = exportRaw(ctx);
  writeVectors(second.out);
  const again = await convindex.importVectors(ctx, importOpts(second.out));
  assert.strictEqual(again.ok, true, JSON.stringify(again));
  const files = rawVecFiles(ctx);
  for (const n of Object.keys(committed)) assert.ok(files[n].startsWith(committed[n]), 'the concurrent prefix is kept');
});

test('import: vectors scaled by 3 rank exactly like local vectors', async function () {
  const local = await ready();
  await convindex.embedRaw(local, { duty: 100, embedBatch: 4, sleep: async () => {}, post: stub({}) });
  const ext = await ready();
  const r = exportRaw(ext);
  writeVectors(r.out, (vecs) => vecs.map((v) => v.map((x) => x * 3)));
  const res = await convindex.importVectors(ext, importOpts(r.out));
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  const rank = async (c) => {
    const s = await convindex.semantic(convindex.rawCtx(c), 'vectorword2 build', {
      post: stub({}),
      limit: 100,
      perConv: 100,
    });
    assert.strictEqual(s.ok, true, JSON.stringify(s));
    return s.hits.map((h) => JSON.stringify([h.id || h.sessionId || h.session, h.chunk != null ? h.chunk : h.i, h.n]));
  };
  const a = await rank(local);
  const b = await rank(ext);
  assert.ok(a.length > 3);
  assert.deepStrictEqual(b, a);
});

test('export: reads a source in bounded batches and stops at --limit', async function () {
  const ctx = await ready();
  const whole = exportRaw(ctx);
  const rows = (dir) =>
    fs
      .readdirSync(dir)
      .filter((n) => n.startsWith('chunks-'))
      .sort()
      .map((n) => fs.readFileSync(path.join(dir, n), 'utf8'))
      .join('');
  for (const readChunks of [1, 2]) {
    const r = exportRaw(ctx, { readChunks: readChunks });
    assert.strictEqual(r.count, whole.count);
    assert.strictEqual(rows(r.out), rows(whole.out), 'the batch size changes nothing in the files');
  }
  const open = fs.openSync;
  let reads = 0;
  fs.openSync = function (file, ...rest) {
    if (String(file).includes(path.join('raw', 'chunks'))) reads++;
    return open.call(fs, file, ...rest);
  };
  try {
    assert.strictEqual(exportRaw(ctx, { readChunks: 1, limit: 1 }).count, 1);
  } finally {
    fs.openSync = open;
  }
  assert.strictEqual(reads, 1, 'one batch is read for one chunk');
});

test('import: a vector file replaced during the parity gate is refused and nothing is written', async function () {
  const ctx = await ready();
  const r = exportRaw(ctx);
  writeVectors(r.out);
  const before = JSON.stringify([rawVecFiles(ctx), rawMeta(ctx)]);
  let replaced = false;
  const gate = async (url, body) => {
    const res = await stub({})(url, body);
    if (!replaced) {
      replaced = true;
      writeVectors(r.out, (vecs) => vecs.map((v) => v.map(() => 0)));
    }
    return res;
  };
  const res = await convindex.importVectors(ctx, importOpts(r.out, {}, { post: gate }));
  assert.ok(replaced);
  assert.strictEqual(res.ok, false, JSON.stringify(res));
  assert.match(res.error, /changed during the import/);
  assert.strictEqual(JSON.stringify([rawVecFiles(ctx), rawMeta(ctx)]), before);
});

test('import: vectors that do not fit float16 are refused', async function () {
  for (const scale of [1e5, 1e-9, 0]) {
    const ctx = await ready();
    const r = exportRaw(ctx);
    writeVectors(r.out, (vecs) => vecs.map((v) => v.map((x) => x * scale)));
    const res = await convindex.importVectors(ctx, importOpts(r.out));
    assert.strictEqual(res.ok, false, 'scale ' + scale);
    assert.match(res.error, /does not fit float16/);
    assert.deepStrictEqual(rawVecFiles(ctx), {});
  }
});

test('import: an endpoint on another machine gets no text, dry run included', async function () {
  const ctx = await ready();
  const r = exportRaw(ctx);
  writeVectors(r.out);
  for (const dryRun of [true, false]) {
    let calls = 0;
    const post = async (url, body) => {
      calls++;
      return stub({})(url, body);
    };
    const res = await convindex.importVectors(
      ctx,
      importOpts(r.out, {}, { post: post, dryRun: dryRun, url: 'https://embed.example.com/api/embed' }),
    );
    assert.strictEqual(res.ok, false, JSON.stringify(res));
    assert.match(res.error, /on this machine/);
    assert.strictEqual(calls, 0);
  }
});

test('import: a chunk file changed during the parity gate is refused', async function () {
  const ctx = await ready();
  const r = exportRaw(ctx, { linesPerFile: 3 });
  writeVectors(r.out);
  const second = path.join(r.out, r.files[1].name);
  let changed = false;
  const gate = async (url, body) => {
    const res = await stub({})(url, body);
    if (!changed) {
      changed = true;
      fs.writeFileSync(second, fs.readFileSync(second, 'utf8').replace(/"text":"/g, '"text":"x'));
    }
    return res;
  };
  const res = await convindex.importVectors(ctx, importOpts(r.out, {}, { post: gate }));
  assert.strictEqual(res.ok, false, JSON.stringify(res));
  assert.match(res.error, /changed during the import/);
  assert.deepStrictEqual(rawVecFiles(ctx), {});
});

test('import: a conversation whose stored text changed since the export is left out', async function () {
  const ctx = await ready();
  const r = exportRaw(ctx);
  writeVectors(r.out);
  // Same source, same chunk numbers and byte length, other text: what a re-scrub or a rebuild leaves.
  const victim = Object.keys(rawMeta(ctx).sources).find((id) => id.includes('bbbbbbbb'));
  const file = convindex.chunkPath(convindex.rawCtx(ctx), victim);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/vectorword1/g, 'vectorwordX'));
  const res = await convindex.importVectors(ctx, importOpts(r.out));
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.strictEqual(res.changed.sources, 1);
  assert.ok(res.changed.chunks > 0);
  assert.strictEqual(res.chunks, r.count - res.changed.chunks);
  const withVec = Object.entries(rawMeta(ctx).sources).filter(([, s]) => s.vec);
  assert.strictEqual(withVec.length, res.sources);
  assert.ok(!withVec.some(([id]) => id.includes('bbbbbbbb')), 'the changed conversation has no vector');
});

test('import: a package this index did not export is refused, and the record goes after a good import', async function () {
  const ctx = await ready();
  const r = exportRaw(ctx);
  writeVectors(r.out);
  const rec = path.join(rawDir(ctx), 'exports', r.exportId + '.json');
  assert.ok(fs.existsSync(rec));
  assert.ok(!fs.readFileSync(path.join(r.out, 'manifest.json'), 'utf8').includes('"sources"'));
  const kept = fs.readFileSync(rec);
  fs.rmSync(rec);
  const no = await convindex.importVectors(ctx, importOpts(r.out));
  assert.strictEqual(no.ok, false);
  assert.match(no.error, /not exported from this index/);
  fs.writeFileSync(rec, kept);
  const yes = await convindex.importVectors(ctx, importOpts(r.out));
  assert.strictEqual(yes.ok, true, JSON.stringify(yes));
  assert.deepStrictEqual(yes.changed, { sources: 0, chunks: 0 });
  assert.ok(!fs.existsSync(rec));
});

// ---- forgotten conversations -----------------------------------------------------------------------------

// What a `conv forget` that was stopped right after its first step leaves: the key is in forgotten.json, every row and
// file is still in the index.
function forgetHalfway(ctx, ids) {
  const keys = {};
  for (const id of ids) keys[convindex.keyOf(id)] = '2026-04-02T10:00:00.000Z';
  fs.writeFileSync(convindex.forgottenPath(ctx), JSON.stringify({ keys: keys }) + '\n', { mode: 0o600 });
}

// An index where two transcripts have the session id SIDS[0]: `victim` and `twin` are their ids in the raw layer.
async function readyWithTwin() {
  const ctx = ctxFor();
  const dir = path.join(ctx.home, '.claude', 'projects', '-work-twin');
  const file = path.join(dir, SIDS[0] + '.jsonl');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, lines(sessionRows(SIDS[0], 3)).replace(/vectorword/g, 'twinword'));
  assert.strictEqual((await convindex.build(ctx, { embed: true, post: stub({}) })).ok, true);
  const sources = rawMeta(ctx).sources;
  const same = Object.keys(sources).filter((id) => id.includes(SIDS[0]));
  const twin = same.find((id) => sources[id].path === file);
  const victim = same.find((id) => id !== twin);
  assert.ok(twin && victim && same.length === 2, JSON.stringify(same));
  assert.ok(sources[twin].chunks > 0 && sources[victim].chunks > 0);
  return { ctx, twin, victim, sources };
}

const sourceOfRow = (x) => x.id.slice(0, x.id.lastIndexOf('#'));

test('export: a conversation of an interrupted forget is not written, its twin with the same session id is', async function () {
  const { ctx, twin, victim, sources } = await readyWithTwin();
  const total = rawChunkCount(ctx);
  assert.ok(
    chunkRows(exportRaw(ctx).out).rows.some((x) => sourceOfRow(x) === victim),
    'exported before the forget',
  );
  forgetHalfway(ctx, [victim]);
  assert.ok(rawMeta(ctx).sources[victim], 'the row is still in the raw layer');
  const r = exportRaw(ctx);
  const { rows } = chunkRows(r.out);
  assert.ok(!rows.some((x) => sourceOfRow(x) === victim), 'no chunk of the forgotten conversation');
  assert.ok(!rows.some((x) => /vectorword\d+ aaaa/.test(x.text)), 'nor its text');
  assert.strictEqual(rows.filter((x) => sourceOfRow(x) === twin).length, sources[twin].chunks);
  assert.strictEqual(r.count, total - sources[victim].chunks);
});

test('export: a conversation forgotten while the scan runs is never written', async function () {
  const ctx = await ready();
  const total = rawChunkCount(ctx);
  const sources = rawMeta(ctx).sources;
  const victim = Object.keys(sources).find((id) => id.includes(SIDS[1]));
  const out = freshOut();
  const written = [];
  const r = exportRaw(ctx, {
    out: out,
    gitleaksRun: () => {
      forgetHalfway(ctx, [victim]);
      return [];
    },
    onProgress: (p) => {
      if (p.phase === 'file') written.push(fs.readFileSync(path.join(out, 'chunks-0001.jsonl'), 'utf8'));
    },
  });
  assert.strictEqual(written.length, 1);
  assert.ok(!written[0].includes(victim), 'not on disk even before the export ends');
  assert.strictEqual(r.count, total - sources[victim].chunks);
});

test('export: a conversation forgotten after its file was written is taken out, and the rest imports', async function () {
  const ctx = await ready();
  const total = rawChunkCount(ctx);
  const sources = rawMeta(ctx).sources;
  const victim = sourceOfRow(chunkRows(exportRaw(ctx).out).rows[0]);
  let first = null;
  const out = freshOut();
  const r = exportRaw(ctx, {
    out: out,
    linesPerFile: 2,
    onProgress: () => {
      // the last file is written: no scan and no masking is left, only the end of the export
      if (fs.readdirSync(out).length < Math.ceil(total / 2)) return;
      first = fs.readFileSync(path.join(out, 'chunks-0001.jsonl'), 'utf8');
      forgetHalfway(ctx, [victim]);
    },
  });
  assert.ok(first && first.includes(victim), 'it was written before the forget');
  const { manifest, rows } = chunkRows(r.out);
  assert.ok(!rows.some((x) => sourceOfRow(x) === victim), 'no chunk of the forgotten conversation');
  assert.strictEqual(rows.length, total - sources[victim].chunks);
  assert.strictEqual(manifest.count, rows.length);
  assert.deepStrictEqual(
    fs
      .readdirSync(out)
      .filter((n) => n.startsWith('chunks-'))
      .sort(),
    manifest.files.map((f, i) => 'chunks-' + String(i + 1).padStart(4, '0') + '.jsonl'),
    'the files are numbered without a gap',
  );
  const record = fs.readFileSync(path.join(rawDir(ctx), 'exports', r.exportId + '.json'), 'utf8');
  assert.ok(!record.includes(victim), 'nor in the local export record');
  assert.ok(!fs.existsSync(path.join(rawDir(ctx), 'build.lock')), 'the raw lock is released');
  writeVectors(r.out);
  const res = await convindex.importVectors(ctx, importOpts(r.out));
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.strictEqual(res.chunks, rows.length);
});

test('export: while another run holds the raw lock no package is completed and nothing is left behind', async function () {
  const ctx = await ready();
  const lock = path.join(rawDir(ctx), 'build.lock');
  const out = freshOut();
  const holdLock = () => {
    const body = { pid: process.pid, startedAt: new Date().toISOString(), token: 'FAKE-other-run' };
    fs.writeFileSync(lock, JSON.stringify(body) + '\n', { mode: 0o600 });
    return [];
  };
  assert.throws(() => exportRaw(ctx, { out: out, gitleaksRun: holdLock, rawLockWaitMs: 0 }), /raw layer is locked/);
  assert.deepStrictEqual(fs.readdirSync(out), []);
  assert.ok(fs.existsSync(lock), "the other run's lock stays");
  fs.rmSync(lock);
  assert.ok(exportRaw(ctx, { out: out }).count > 0);
});

test('import: a conversation whose forget is finished is left out, the others are imported', async function () {
  const ctx = await ready();
  const r = exportRaw(ctx);
  writeVectors(r.out);
  const exported = new Map();
  for (const x of chunkRows(r.out).rows) exported.set(sourceOfRow(x), (exported.get(sourceOfRow(x)) || 0) + 1);
  const victim = Array.from(exported.keys()).find((id) => id.includes(SIDS[1]));
  assert.strictEqual(convindex.forget(ctx, victim, { confirm: true }).removed, true);
  assert.ok(!rawMeta(ctx).sources[victim], 'its row is gone');
  const res = await convindex.importVectors(ctx, importOpts(r.out));
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.deepStrictEqual(res.forgotten, { sources: 1, chunks: exported.get(victim) });
  assert.strictEqual(res.chunks, r.count - exported.get(victim));
  const after = rawMeta(ctx).sources;
  assert.ok(!after[victim]);
  for (const [id, n] of exported) if (id !== victim) assert.strictEqual(after[id].vec.count, n);
});

test('import: a conversation that is gone but was not forgotten is still refused', async function () {
  const ctx = await ready();
  const r = exportRaw(ctx);
  writeVectors(r.out);
  const meta = rawMeta(ctx);
  delete meta.sources[Object.keys(meta.sources).find((id) => id.includes(SIDS[1]))];
  fs.writeFileSync(path.join(rawDir(ctx), 'meta.json'), JSON.stringify(meta));
  const res = await convindex.importVectors(ctx, importOpts(r.out));
  assert.strictEqual(res.ok, false, JSON.stringify(res));
  assert.match(res.error, /no longer exists/);
  assert.deepStrictEqual(rawVecFiles(ctx), {});
});

test('import: a missing or empty directory is an error, not the current folder', async function () {
  const ctx = await ready();
  for (const dir of [undefined, null, '', '  ']) {
    await assert.rejects(convindex.importVectors(ctx, importOpts(dir)), /needs a directory/);
  }
});

test('import: a conversation forgotten since the export gets no vectors, its twin does', async function () {
  const { ctx, twin, victim, sources } = await readyWithTwin();
  const r = exportRaw(ctx);
  writeVectors(r.out);
  forgetHalfway(ctx, [victim]);
  const res = await convindex.importVectors(ctx, importOpts(r.out));
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  const after = rawMeta(ctx).sources;
  assert.ok(!after[victim].vec, 'no vector row for the forgotten conversation');
  assert.ok(!fs.existsSync(convindex.rawVectorPath(convindex.rawCtx(ctx), victim)), 'nor a vector file');
  assert.strictEqual(after[twin].vec.count, sources[twin].chunks);
  assert.deepStrictEqual(res.forgotten, { sources: 1, chunks: sources[victim].chunks });
  assert.deepStrictEqual(res.changed, { sources: 0, chunks: 0 });
  assert.strictEqual(res.chunks, r.count - sources[victim].chunks);
});

test('import: a package that holds only forgotten conversations is refused', async function () {
  const ctx = await ready();
  const r = exportRaw(ctx);
  writeVectors(r.out);
  forgetHalfway(ctx, Object.keys(rawMeta(ctx).sources));
  const c = {};
  const res = await convindex.importVectors(ctx, importOpts(r.out, c));
  assert.strictEqual(res.ok, false, JSON.stringify(res));
  assert.match(res.error, /forgotten since the export/);
  assert.strictEqual(c.calls || 0, 0, 'no text goes to the endpoint');
  assert.deepStrictEqual(rawVecFiles(ctx), {});
});

test('import: a conversation forgotten during the parity gate stops the import, nothing is written', async function () {
  const { ctx, victim } = await readyWithTwin();
  const r = exportRaw(ctx);
  writeVectors(r.out);
  let gated = false;
  const gate = async (url, body) => {
    if (!gated) forgetHalfway(ctx, [victim]);
    gated = true;
    return stub({})(url, body);
  };
  const res = await convindex.importVectors(ctx, importOpts(r.out, {}, { post: gate }));
  assert.ok(gated);
  assert.strictEqual(res.ok, false, JSON.stringify(res));
  assert.match(res.error, /forgotten while the parity gate ran/);
  assert.strictEqual(res.written, false);
  assert.deepStrictEqual(rawVecFiles(ctx), {});
});
