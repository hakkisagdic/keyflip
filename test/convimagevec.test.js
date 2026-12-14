// FAB-3638: image vectors. Stored conversation images get one Qwen3-VL vector each in a small,
// crash-safe store, and `conv search --images` finds a picture by a phrase. Every test uses a
// temp config dir, synthetic image bytes and a fake endpoint; no real image, transcript or
// network is touched.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import * as iv from '../src/convimagevec.js';
import * as config from '../src/config.js';
import * as mcp from '../src/mcp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function ctxOf() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-imagevec-'));
  const configDir = path.join(home, '.config', 'keyflip');
  fs.mkdirSync(configDir, { recursive: true });
  return {
    home: home,
    configDir: configDir,
    now: function () {
      return '2026-01-01T00:00:00.000Z';
    },
  };
}

function png(w, h) {
  const b = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}

function putImage(ctx, buf, ext) {
  const dir = path.join(ctx.configDir, 'images');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  const file = path.join(dir, hash + '.' + (ext || 'png'));
  fs.writeFileSync(file, buf, { mode: 0o600 });
  return { hash: hash, file: file, buf: buf };
}

function vecOf(hash) {
  // Deterministic one-hot-ish vectors so dot products are easy to reason about.
  const n = parseInt(hash.slice(0, 2), 16) % 3;
  const v = [0, 0, 0, 0];
  v[n] = 1;
  return v;
}

function server(queryVec) {
  const calls = { images: [], queries: [] };
  const post = async function (url, body) {
    const first = body.input && body.input[0];
    if (typeof first === 'string') {
      calls.queries.push(first);
      return { embeddings: [queryVec || [1, 0, 0, 0]] };
    }
    const buf = Buffer.from(first.image, 'base64');
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    calls.images.push(hash);
    return { embeddings: [vecOf(hash)] };
  };
  return { post: post, calls: calls };
}

function metaWith(ctx, convs) {
  const dir = path.join(ctx.configDir, 'conv-index');
  fs.mkdirSync(path.join(dir, 'chunks'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'vectors'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'spaces'), { recursive: true });
  const meta = { schemaVersion: 1, builtAt: '2026-01-01T00:00:00.000Z', sources: {} };
  for (const c of convs) {
    const key = crypto.createHash('sha1').update(c.id).digest('hex').slice(0, 16);
    const lines = c.chunks.map(function (ch) {
      return JSON.stringify({ text: ch.text, images: ch.images || [] });
    });
    const body = lines.join('\n') + '\n';
    fs.writeFileSync(path.join(dir, 'chunks', key + '.jsonl'), body);
    meta.sources[c.id] = {
      id: c.id,
      app: c.app || 'claude',
      surface: 'cli',
      title: c.title || 'title',
      updatedAt: c.updatedAt || '2026-01-01T00:00:00.000Z',
      hash: 'source-' + c.id,
      size: body.length,
      chunks: c.chunks.length,
      chunkBytes: body.length,
      chunkScheme: 'v1',
      account: c.account || null,
      accountConfidence: c.account ? 'stated' : null,
    };
  }
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta));
  fs.writeFileSync(path.join(dir, 'vectors', 'sentinel.f32'), 'do-not-touch');
  fs.writeFileSync(path.join(dir, 'spaces', 'sentinel.json'), '{"keep":true}');
  return dir;
}

test('K1: every stored image gets one row; a second run sends nothing', async function () {
  const ctx = ctxOf();
  for (let i = 0; i < 5; i++) putImage(ctx, png(10 + i, 20 + i));
  const s = server();
  const r1 = await iv.run(ctx, { post: s.post, duty: 100, sleep: async function () {} });
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r1.embedded, 5);
  assert.strictEqual(r1.requests, 5);
  const st = iv.status(ctx);
  assert.strictEqual(st.stored, 5);
  assert.strictEqual(st.embedded, 5);
  assert.strictEqual(st.waiting, 0);
  const r2 = await iv.run(ctx, { post: s.post, duty: 100, sleep: async function () {} });
  assert.strictEqual(r2.embedded, 0);
  assert.strictEqual(r2.requests, 0);
  assert.strictEqual(s.calls.images.length, 5);
});

test('K2: a non-loopback URL is refused before any read or request (run, search, MCP)', async function () {
  const ctx = ctxOf();
  putImage(ctx, png(30, 40));
  config.set(ctx, 'conv.imageEmbedUrl', 'http://127.0.0.1.example.test/api/embed');
  let reads = 0;
  let posts = 0;
  const readFile = function (f) {
    reads++;
    return fs.readFileSync(f);
  };
  const post = async function () {
    posts++;
    return { embeddings: [[1, 0, 0, 0]] };
  };
  await assert.rejects(iv.run(ctx, { post: post, readFile: readFile }), /must be loopback/);
  await assert.rejects(iv.search(ctx, 'a red barn', { post: post }), /must be loopback/);
  assert.throws(function () {
    iv.validateUrl('http://127.0.0.1.example.test/api/embed');
  }, /must be loopback/);
  assert.strictEqual(reads, 0);
  assert.strictEqual(posts, 0);
  const tool = mcp.TOOLS.find(function (t) {
    return t.name === 'keyflip_conv_search';
  });
  await assert.rejects(tool.run(ctx, { query: 'a red barn', images: true }), /must be loopback/);
  assert.ok(iv.isLoopback('http://[::1]:11435/api/embed'));
  assert.ok(iv.isLoopback('http://foo.localhost:11435/api/embed'));
  assert.ok(!iv.isLoopback('http://127.0.0.1.example.test/api/embed'));
});

test('K3: a crash between vector and line is repaired, not duplicated', async function () {
  const ctx = ctxOf();
  const a = putImage(ctx, png(50, 60));
  const s = server();
  await iv.run(ctx, { post: s.post, duty: 100, sleep: async function () {} });
  const space = iv.listSpaces(ctx)[0];
  const vecFile = path.join(space.dir, 'vectors.f32');
  const rowsFile = path.join(space.dir, 'rows.jsonl');
  // A vector written without its line (the crash case), plus half a line.
  const orphan = Buffer.alloc(16);
  orphan.writeFloatLE(1, 0);
  fs.appendFileSync(vecFile, orphan);
  fs.appendFileSync(rowsFile, '{"n":1,"hash":"');
  const b = putImage(ctx, png(70, 80));
  const r = await iv.run(ctx, { post: s.post, duty: 100, sleep: async function () {} });
  assert.strictEqual(r.ok, true);
  const rows = fs
    .readFileSync(rowsFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(function (l) {
      return JSON.parse(l);
    });
  assert.deepStrictEqual(
    rows.map(function (x) {
      return x.n;
    }),
    [0, 1],
  );
  assert.deepStrictEqual(
    rows
      .map(function (x) {
        return x.hash;
      })
      .sort(),
    [a.hash, b.hash].sort(),
  );
  assert.strictEqual(fs.statSync(vecFile).size, 2 * 16);
  const raw = fs.readFileSync(vecFile);
  const first = [raw.readFloatLE(0), raw.readFloatLE(4), raw.readFloatLE(8), raw.readFloatLE(12)];
  const want = vecOf(rows[0].hash);
  for (let i = 0; i < 4; i++) assert.ok(Math.abs(first[i] - want[i]) < 1e-6);
});

test('K4: a hold/pause stops before the next request; state is saved', async function () {
  const ctx = ctxOf();
  for (let i = 0; i < 3; i++) putImage(ctx, png(90 + i, 100 + i));
  const s = server();
  const r = await iv.run(ctx, {
    post: s.post,
    duty: 100,
    sleep: async function () {},
    pauseCheck: function () {
      return s.calls.images.length >= 1;
    },
  });
  assert.strictEqual(r.embedded, 1);
  assert.strictEqual(s.calls.images.length, 1);
  assert.match(r.stopped, /pause|hold/);
  assert.ok(iv.status(ctx).lastRun);
});

test('K4b: SIGTERM lets the request finish, saves state and exits 0', async function () {
  const ctx = ctxOf();
  putImage(ctx, png(110, 120));
  const script = path.join(ctx.home, 'child.mjs');
  fs.writeFileSync(
    script,
    [
      'import * as iv from ' + JSON.stringify(path.join(__dirname, '..', 'src', 'convimagevec.js')) + ';',
      'const ctx = ' + JSON.stringify(ctx) + ';',
      'await iv.run(ctx, { post: async function () { await new Promise(function (r) { setTimeout(r, 500); }); return { embeddings: [[1,0,0,0]] }; }, duty: 100, sleep: async function () {} });',
      'process.exit(0);',
    ].join('\n'),
  );
  const child = spawn(process.execPath, [script], { stdio: 'ignore' });
  const code = await new Promise(function (resolve) {
    setTimeout(function () {
      child.kill('SIGTERM');
    }, 250);
    child.on('exit', function (c) {
      resolve(c);
    });
  });
  assert.strictEqual(code, 0);
  const st = iv.status(ctx);
  assert.strictEqual(st.embedded, 1);
});

test('K5: --duty 25 rests three times the work (injected clock)', async function () {
  const ctx = ctxOf();
  putImage(ctx, png(130, 140));
  let now = 0;
  const sleeps = [];
  const post = async function () {
    now += 100;
    return { embeddings: [[1, 0, 0, 0]] };
  };
  const r = await iv.run(ctx, {
    post: post,
    duty: 25,
    clock: function () {
      return now;
    },
    sleep: async function (ms) {
      sleeps.push(ms);
    },
  });
  assert.strictEqual(r.embedded, 1);
  assert.strictEqual(sleeps[0], 300);
});

test('K6: refusals, retries and the fatal server path', async function () {
  const ctx = ctxOf();
  const good = putImage(ctx, png(150, 160));
  const s = server();
  await iv.run(ctx, { post: s.post, duty: 100, sleep: async function () {} });

  // A file whose name does not match its bytes, and a non-image.
  const wrong = png(1, 1);
  const dir = path.join(ctx.configDir, 'images');
  const wrongHash = crypto.createHash('sha256').update(png(2, 2)).digest('hex');
  fs.writeFileSync(path.join(dir, wrongHash + '.png'), wrong, { mode: 0o600 });
  fs.writeFileSync(
    path.join(dir, crypto.createHash('sha256').update('plain text, not an image').digest('hex') + '.bin'),
    'plain text, not an image',
    { mode: 0o600 },
  );

  const refusedCalls = [];
  const bad = async function (url, body) {
    const b = Buffer.from(body.input[0].image, 'base64');
    const h = crypto.createHash('sha256').update(b).digest('hex');
    refusedCalls.push(h);
    if (h === good.hash) return { embeddings: [[1, 0, 0, 0]] };
    const e = new Error('http');
    e.status = 400;
    throw e;
  };
  const rej = putImage(ctx, png(165, 166));
  const r1 = await iv.run(ctx, { post: bad, duty: 100, sleep: async function () {}, retries: 1 });
  assert.strictEqual(r1.embedded, 0);
  assert.ok(r1.refused >= 3);
  const st = iv.status(ctx);
  assert.ok(st.refused >= 2);
  const callsAfter = refusedCalls.length;
  const r2 = await iv.run(ctx, { post: bad, duty: 100, sleep: async function () {}, retries: 1 });
  assert.strictEqual(r2.requests, 0, 'refused images are not sent again');
  assert.strictEqual(refusedCalls.length, callsAfter);
  const r3 = await iv.run(ctx, { post: bad, duty: 100, sleep: async function () {}, retries: 1, retryRefused: true });
  assert.ok(r3.requests > 0);
  assert.ok(refusedCalls.length > callsAfter);

  // Bad vector answers are refused, never stored.
  const bv = putImage(ctx, png(170, 180));
  assert.ok(rej);
  const zero = async function () {
    return { embeddings: [[0, 0, 0, 0]] };
  };
  const rz = await iv.run(ctx, { post: zero, duty: 100, sleep: async function () {}, retries: 1 });
  assert.ok(rz.refused >= 1);
  const zrows = iv.listSpaces(ctx)[0].rows;
  assert.strictEqual(zrows, 1);
  const nonNumber = async function () {
    return { embeddings: [[1, 'x', 0, 0]] };
  };
  await iv.run(ctx, { post: nonNumber, duty: 100, sleep: async function () {}, retries: 1, retryRefused: true });
  const wrongLen = async function () {
    return { embeddings: [[1, 0, 0]] };
  };
  await iv.run(ctx, { post: wrongLen, duty: 100, sleep: async function () {}, retries: 1, retryRefused: true });
  assert.strictEqual(iv.listSpaces(ctx)[0].rows, 1);
  assert.ok(bv);

  // 5xx and an unreachable endpoint: three tries, then exit 1 with a start hint.
  putImage(ctx, png(175, 176));
  let five = 0;
  const fivePost = async function () {
    five++;
    const e = new Error('http');
    e.status = 503;
    throw e;
  };
  const r5 = await iv.run(ctx, { post: fivePost, duty: 100, sleep: async function () {} });
  assert.strictEqual(r5.ok, false);
  assert.strictEqual(five, 3);
  assert.match(r5.error, /server\.py/);
  let unreachable = 0;
  const downPost = async function () {
    unreachable++;
    const e = new Error('connect');
    e.code = 'ECONNREFUSED';
    throw e;
  };
  const rd = await iv.run(ctx, { post: downPost, duty: 100, sleep: async function () {} });
  assert.strictEqual(rd.ok, false);
  assert.strictEqual(unreachable, 3);
});

test('K6b: a refusal kept before a space exists is not retried after one is created', async function () {
  const ctx = ctxOf();
  const bad = putImage(ctx, Buffer.from('definitely not an image'), 'bin');
  const none = server();
  const r1 = await iv.run(ctx, { post: none.post, duty: 100, sleep: async function () {}, maxImages: 1 });
  assert.strictEqual(r1.embedded, 0);
  assert.strictEqual(r1.refused, 1);
  assert.strictEqual(r1.requests, 0);
  assert.strictEqual(none.calls.images.length, 0);
  const good = putImage(ctx, png(190, 191));
  const s = server();
  const r2 = await iv.run(ctx, { post: s.post, duty: 100, sleep: async function () {} });
  assert.strictEqual(r2.embedded, 1);
  assert.strictEqual(r2.requests, 1);
  assert.deepStrictEqual(s.calls.images, [good.hash]);
  let called = 0;
  const r3 = await iv.run(ctx, {
    post: async function () {
      called++;
      throw new Error('must not resend');
    },
    duty: 100,
    sleep: async function () {},
  });
  assert.strictEqual(called, 0);
  assert.strictEqual(r3.embedded, 0);
  assert.strictEqual(r3.requests, 0);
  assert.strictEqual(r3.waiting, 0);
  assert.ok(bad.hash);
});

test('K7: nearest image and its conversations, one hit per image, filters narrow', async function () {
  const ctx = ctxOf();
  const a = putImage(ctx, png(200, 210));
  const b = putImage(ctx, png(220, 230));
  const c = putImage(ctx, png(240, 250));
  metaWith(ctx, [
    {
      id: 'conv-one',
      app: 'claude',
      title: 'one',
      updatedAt: '2026-01-05T00:00:00.000Z',
      account: 'work',
      chunks: [{ text: 'a', images: [{ hash: a.hash, mediaType: 'image/png' }] }],
    },
    {
      id: 'conv-two',
      app: 'codex',
      title: 'two',
      updatedAt: '2025-12-01T00:00:00.000Z',
      account: 'home',
      chunks: [{ text: 'b', images: [{ hash: a.hash, mediaType: 'image/png' }] }],
    },
    {
      id: 'conv-three',
      app: 'claude',
      title: 'three',
      updatedAt: '2026-01-06T00:00:00.000Z',
      account: 'work',
      chunks: [{ text: 'c', images: [{ hash: b.hash, mediaType: 'image/png' }] }],
    },
  ]);
  const vectors = { [a.hash]: [1, 0, 0, 0], [b.hash]: [0, 1, 0, 0], [c.hash]: [0, 0, 1, 0] };
  const post = async function (url, body) {
    if (typeof body.input[0] === 'string') return { embeddings: [[1, 0, 0, 0]] };
    const buf = Buffer.from(body.input[0].image, 'base64');
    const h = crypto.createHash('sha256').update(buf).digest('hex');
    return { embeddings: [vectors[h]] };
  };
  await iv.run(ctx, { post: post, duty: 100, sleep: async function () {} });
  const r = await iv.search(ctx, 'a lighthouse at dusk', { post: post });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.hits[0].hash, a.hash);
  assert.deepStrictEqual(
    r.hits[0].conversations
      .map(function (x) {
        return x.id;
      })
      .sort(),
    ['conv-one', 'conv-two'],
  );
  assert.strictEqual(
    r.hits.filter(function (h) {
      return h.hash === a.hash;
    }).length,
    1,
  );
  assert.ok(r.unmatched >= 1, 'image C is named by no conversation: counted, not shown');
  assert.ok(
    !r.hits.some(function (h) {
      return h.hash === c.hash;
    }),
  );

  const acct = await iv.search(ctx, 'a lighthouse at dusk', { post: post, account: 'home' });
  assert.strictEqual(acct.hits[0].hash, a.hash);
  assert.deepStrictEqual(
    acct.hits[0].conversations.map(function (x) {
      return x.id;
    }),
    ['conv-two'],
  );

  const recent = await iv.search(ctx, 'a lighthouse at dusk', {
    post: post,
    sinceMs: Date.parse('2026-01-01T00:00:00.000Z'),
  });
  assert.ok(
    !recent.hits.some(function (h) {
      return (
        h.hash === a.hash &&
        h.conversations.some(function (x) {
          return x.id === 'conv-two';
        })
      );
    }),
  );

  const apps = await iv.search(ctx, 'a lighthouse at dusk', { post: post, apps: ['codex'] });
  assert.strictEqual(apps.hits[0].hash, a.hash);
  assert.deepStrictEqual(
    apps.hits[0].conversations.map(function (x) {
      return x.id;
    }),
    ['conv-two'],
  );
});

test('K8: text index bytes are untouched; a second run reports the holder and does nothing', async function () {
  const ctx = ctxOf();
  putImage(ctx, png(260, 270));
  metaWith(ctx, [{ id: 'conv-one', chunks: [{ text: 'x', images: [] }] }]);
  const dir = path.join(ctx.configDir, 'conv-index');
  const before = {
    meta: fs.readFileSync(path.join(dir, 'meta.json')),
    vec: fs.readFileSync(path.join(dir, 'vectors', 'sentinel.f32')),
    space: fs.readFileSync(path.join(dir, 'spaces', 'sentinel.json')),
  };
  const s = server();
  await iv.run(ctx, { post: s.post, duty: 100, sleep: async function () {} });
  await iv.search(ctx, 'anything', { post: s.post });
  assert.deepStrictEqual(fs.readFileSync(path.join(dir, 'meta.json')), before.meta);
  assert.deepStrictEqual(fs.readFileSync(path.join(dir, 'vectors', 'sentinel.f32')), before.vec);
  assert.deepStrictEqual(fs.readFileSync(path.join(dir, 'spaces', 'sentinel.json')), before.space);

  const lock = path.join(dir, 'image-vectors', 'run.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }));
  const calls = s.calls.images.length;
  const busy = await iv.run(ctx, { post: s.post, duty: 100, sleep: async function () {} });
  assert.strictEqual(busy.busy, true);
  assert.strictEqual(busy.busyPid, process.pid);
  assert.strictEqual(s.calls.images.length, calls);
  fs.rmSync(lock, { force: true });
});

test('K9: image bytes, base64 and query text never reach the report', async function () {
  const ctx = ctxOf();
  const a = putImage(ctx, png(280, 290));
  const s = server();
  const r = await iv.run(ctx, { post: s.post, duty: 100, sleep: async function () {} });
  const sr = await iv.search(ctx, 'private query words', { post: s.post });
  const text = JSON.stringify(r) + JSON.stringify(sr);
  assert.strictEqual(text.indexOf(a.buf.toString('base64')), -1);
  assert.strictEqual(text.indexOf('private query words'), -1);
  assert.strictEqual(text.indexOf(a.buf.toString('latin1')), -1);
});
