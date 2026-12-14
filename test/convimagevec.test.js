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
import http from 'http';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import * as iv from '../src/convimagevec.js';
import * as convindex from '../src/convindex.js';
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
      surface: c.surface || 'cli',
      cwd: c.cwd || null,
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
      'await iv.run(ctx, { post: async function () { await new Promise(function (r) { setTimeout(r, 1500); }); return { embeddings: [[1,0,0,0]] }; }, duty: 100, sleep: async function () {} });',
      'process.exit(0);',
    ].join('\n'),
  );
  const child = spawn(process.execPath, [script], { stdio: 'ignore' });
  const code = await new Promise(function (resolve) {
    setTimeout(function () {
      child.kill('SIGTERM');
    }, 900);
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

// ---- round 2: the ten review findings -----------------------------------------------------
const IV_PATH = path.join(__dirname, '..', 'src', 'convimagevec.js');

function fakeEmbedServer(responder) {
  const state = { count: 0, bodies: [] };
  const srv = http.createServer(function (req, res) {
    let body = '';
    req.on('data', function (d) {
      body += d;
    });
    req.on('end', function () {
      state.count++;
      let parsed = {};
      try {
        parsed = JSON.parse(body);
      } catch {
        /* ignore */
      }
      state.bodies.push(parsed);
      let out;
      try {
        out = responder(parsed, state.count);
      } catch (e) {
        res.statusCode = 500;
        return res.end('boom');
      }
      if (out && out.__status) {
        res.statusCode = out.__status;
        return res.end('no');
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(out));
    });
  });
  return new Promise(function (resolve, reject) {
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', function () {
      resolve({
        url: 'http://127.0.0.1:' + srv.address().port + '/api/embed',
        state: state,
        close: function () {
          return new Promise(function (r) {
            srv.close(r);
          });
        },
      });
    });
  });
}

function cliEnv(ctx, extra) {
  return Object.assign(
    {},
    process.env,
    {
      HOME: ctx.home,
      USERPROFILE: ctx.home,
      XDG_CONFIG_HOME: path.join(ctx.home, '.config'),
      KEYFLIP_CONFIG_DIR: ctx.configDir,
      APPDATA: path.join(ctx.home, 'AppData', 'Roaming'),
      CODEX_HOME: path.join(ctx.home, '.codex'),
      KEYFLIP_TEST_CLAUDE: 'stopped',
    },
    extra || {},
  );
}

function runCli(ctx, args, extra) {
  const bin = path.join(__dirname, '..', 'bin', 'keyflip.js');
  const child = spawn(process.execPath, [bin].concat(args), {
    env: cliEnv(ctx, extra),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', function (d) {
    out += d;
  });
  child.stderr.on('data', function (d) {
    err += d;
  });
  return new Promise(function (resolve) {
    child.on('exit', function (code) {
      resolve({ code: code, out: out, err: err });
    });
  });
}

function deadLock(ctx) {
  const file = path.join(ctx.configDir, 'conv-index', 'image-vectors', 'run.lock');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ pid: 99999999, at: '2026-01-01T00:00:00.000Z' }));
  return file;
}

function spaceOf(ctx) {
  return iv.listSpaces(ctx)[0];
}

function rowsOf(space) {
  const file = path.join(space.dir, 'rows.jsonl');
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(function (l) {
        return JSON.parse(l);
      });
  } catch {
    return [];
  }
}

test('R2-K1: a search during a run cannot repair or shift image vectors', async function () {
  const ctx = ctxOf();
  for (let i = 0; i < 6; i++) putImage(ctx, png(300 + i, 310 + i));
  const s = server();
  const pending = [];
  let hookCalls = 0;
  const r = await iv.run(ctx, {
    post: s.post,
    duty: 100,
    sleep: async function () {},
    onBeforeLine: function (store) {
      const before = fs.statSync(store.vecFile).size;
      pending.push(iv.search(ctx, 'x', { post: s.post }));
      const after = fs.statSync(store.vecFile).size;
      assert.strictEqual(after, before, 'a search must not truncate vectors.f32');
      hookCalls++;
    },
  });
  await Promise.all(pending);
  assert.strictEqual(r.embedded, 6);
  assert.ok(hookCalls >= 5, 'the hook ran while rows were being added');
  const space = spaceOf(ctx);
  const rows = rowsOf(space);
  const raw = fs.readFileSync(path.join(space.dir, 'vectors.f32'));
  assert.strictEqual(raw.length, rows.length * space.dims * 4, 'every vector belongs to a row');
  rows.forEach(function (row, i) {
    const want = vecOf(row.hash);
    for (let d = 0; d < space.dims; d++) {
      assert.ok(Math.abs(raw.readFloatLE((i * space.dims + d) * 4) - want[d]) < 1e-6, 'row ' + i + ' keeps its hash');
    }
  });
});

test('R2-K2: stray vector bytes are cut and a short write rolls back', async function () {
  const ctx = ctxOf();
  for (let i = 0; i < 2; i++) putImage(ctx, png(320 + i, 330 + i));
  const s = server();
  await iv.run(ctx, { post: s.post, duty: 100, sleep: async function () {} });
  const space = spaceOf(ctx);
  const vecFile = path.join(space.dir, 'vectors.f32');
  fs.appendFileSync(vecFile, Buffer.alloc(13));
  for (let i = 0; i < 5; i++) putImage(ctx, png(340 + i, 350 + i));
  const r = await iv.run(ctx, { post: s.post, duty: 100, sleep: async function () {} });
  assert.strictEqual(r.ok, true);
  const rows = rowsOf(spaceOf(ctx));
  assert.strictEqual(rows.length, 7);
  assert.strictEqual(fs.statSync(vecFile).size, rows.length * space.dims * 4, 'the 13 stray bytes were cut');
  const raw = fs.readFileSync(vecFile);
  rows.forEach(function (row, i) {
    const want = vecOf(row.hash);
    for (let d = 0; d < space.dims; d++) {
      assert.ok(Math.abs(raw.readFloatLE((i * space.dims + d) * 4) - want[d]) < 1e-6);
    }
  });
});

test('R2-K2b: a short vector write rolls back and ends the run', async function () {
  const ctx = ctxOf();
  putImage(ctx, png(360, 370));
  const s = server();
  const orig = fs.writeSync;
  let armed = true;
  fs.writeSync = function (fd, buf) {
    if (armed && Buffer.isBuffer(buf) && buf.length === 16) {
      armed = false;
      return 8;
    }
    return orig.apply(fs, arguments);
  };
  try {
    const r = await iv.run(ctx, { post: s.post, duty: 100, sleep: async function () {} });
    assert.strictEqual(r.ok, false);
    assert.match(String(r.error), /short|write/i);
  } finally {
    fs.writeSync = orig;
  }
  const space = spaceOf(ctx);
  const vecFile = path.join(space.dir, 'vectors.f32');
  assert.strictEqual(fs.existsSync(vecFile) ? fs.statSync(vecFile).size : 0, 0, 'the partial vector was cut');
  const r2 = await iv.run(ctx, { post: s.post, duty: 100, sleep: async function () {} });
  assert.strictEqual(r2.embedded, 1, 'the image was not marked: a later run embeds it');
});

test('R2-K3: image bytes bypass env proxies and only strict loopback is accepted', async function () {
  const ctx = ctxOf();
  const a = putImage(ctx, png(380, 390));
  let proxied = 0;
  const proxy = http.createServer(function (req, res) {
    proxied++;
    res.statusCode = 502;
    res.end('proxy');
  });
  await new Promise(function (r) {
    proxy.listen(0, '127.0.0.1', r);
  });
  const target = await fakeEmbedServer(function (body) {
    const buf = Buffer.from(body.input[0].image, 'base64');
    const h = crypto.createHash('sha256').update(buf).digest('hex');
    return { embeddings: [vecOf(h)] };
  });
  const script = path.join(ctx.home, 'proxy-child.mjs');
  fs.writeFileSync(
    script,
    [
      'import * as iv from ' + JSON.stringify(IV_PATH) + ';',
      'const ctx = ' + JSON.stringify({ home: ctx.home, configDir: ctx.configDir }) + ';',
      'const r = await iv.run(ctx, { embedUrl: ' +
        JSON.stringify(target.url) +
        ', duty: 100, sleep: async function () {} });',
      'console.log(JSON.stringify({ ok: r.ok, embedded: r.embedded, error: r.error || null }));',
      'process.exit(r.ok && r.embedded === 1 ? 0 : 1);',
    ].join('\n'),
  );
  const child = spawn(process.execPath, [script], {
    env: cliEnv(
      ctx,
      Object.assign({}, process.env, {
        NODE_USE_ENV_PROXY: '1',
        HTTP_PROXY: 'http://127.0.0.1:' + proxy.address().port,
        http_proxy: 'http://127.0.0.1:' + proxy.address().port,
        NO_PROXY: '',
        no_proxy: '',
      }),
    ),
    stdio: 'ignore',
  });
  const code = await new Promise(function (resolve) {
    child.on('exit', resolve);
  });
  await target.close();
  await new Promise(function (r) {
    proxy.close(r);
  });
  assert.strictEqual(code, 0, 'the run reached the loopback endpoint');
  assert.strictEqual(target.state.count, 1);
  assert.strictEqual(proxied, 0, 'no request left the Mac through the proxy');
  assert.throws(function () {
    iv.validateUrl('http://x.localhost:11435/api/embed');
  }, /must be loopback/);
  assert.ok(a.hash);
});

test('R2-K4: the CLI honours pause, and a long rest stops within 2 s', async function () {
  const ctx = ctxOf();
  putImage(ctx, png(400, 410));
  const srv = await fakeEmbedServer(function () {
    return { embeddings: [[1, 0, 0, 0]] };
  });
  config.set(ctx, 'conv.imageEmbedUrl', srv.url);
  const pauseFile = path.join(ctx.configDir, 'conv-index', 'embed.pause');
  fs.mkdirSync(path.dirname(pauseFile), { recursive: true });
  fs.writeFileSync(pauseFile, '{}');
  const r = await runCli(ctx, ['conv', 'index', '--embed-images']);
  await srv.close();
  assert.strictEqual(r.code, 0, 'a paused run is not a failure');
  assert.strictEqual(srv.state.count, 0, 'the pause switch sent nothing');
  assert.match(r.out + r.err, /pause|paused/i);
});

test('R2-K4b: pause during a long rest ends the run within 2 s', async function () {
  const ctx = ctxOf();
  putImage(ctx, png(420, 430));
  putImage(ctx, png(440, 450));
  let paused = false;
  setTimeout(function () {
    paused = true;
  }, 200);
  const t0 = Date.now();
  const r = await iv.run(ctx, {
    post: async function () {
      await new Promise(function (res) {
        setTimeout(res, 60);
      });
      return { embeddings: [[1, 0, 0, 0]] };
    },
    duty: 2,
    sleep: function (ms) {
      return new Promise(function (res) {
        setTimeout(res, ms);
      });
    },
    pauseCheck: function () {
      return paused;
    },
  });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 2000, 'the run ended in ' + elapsed + 'ms, not after the whole rest');
  assert.strictEqual(r.stopped, 'pause');
  assert.strictEqual(r.embedded, 1);
});

test('R2-K4c: SIGTERM during a long rest exits 0 within 2 s', async function () {
  const ctx = ctxOf();
  putImage(ctx, png(460, 470));
  putImage(ctx, png(480, 490));
  const script = path.join(ctx.home, 'rest-sigterm.mjs');
  fs.writeFileSync(
    script,
    [
      'import * as iv from ' + JSON.stringify(IV_PATH) + ';',
      'const ctx = ' + JSON.stringify({ home: ctx.home, configDir: ctx.configDir }) + ';',
      'const post = async function () { await new Promise(function (r) { setTimeout(r, 60); }); return { embeddings: [[1,0,0,0]] }; };',
      "await iv.run(ctx, { post: post, duty: 1, stopOnSignal: true, onBeforeLine: function () { process.stdout.write('vector'); } });",
      'process.exit(0);',
    ].join('\n'),
  );
  // The signal goes out once the first vector is written, so the rest (about 6 s) has begun and a
  // slow start of the child on a loaded machine does not matter.
  const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'ignore'], env: cliEnv(ctx) });
  let t0 = 0;
  child.stdout.once('data', function () {
    setTimeout(function () {
      t0 = Date.now();
      child.kill('SIGTERM');
    }, 100);
  });
  const code = await new Promise(function (resolve) {
    child.on('exit', resolve);
  });
  const elapsed = Date.now() - t0;
  assert.strictEqual(code, 0);
  assert.ok(elapsed < 2000, 'the run ended in ' + elapsed + 'ms, not after the whole rest');
});

test('R2-K5: titles are masked in the library, CLI and MCP image search', async function () {
  const ctx = ctxOf();
  const a = putImage(ctx, png(500, 510));
  const secret = 'sk-' + crypto.randomBytes(20).toString('hex');
  metaWith(ctx, [
    {
      id: 'conv-secret',
      app: 'claude',
      account: 'work',
      title: 'photo ' + secret + ' note',
      chunks: [{ text: 'see', images: [{ hash: a.hash, mediaType: 'image/png' }] }],
    },
  ]);
  const s = server();
  await iv.run(ctx, { post: s.post, duty: 100, sleep: async function () {} });
  const lib = await iv.search(ctx, 'look', { post: s.post });
  assert.strictEqual(lib.ok, true);
  assert.strictEqual(lib.hits.length, 1);
  assert.strictEqual(lib.hits[0].conversations[0].title.indexOf(secret), -1, 'library search masks titles');
  assert.ok(lib.hits[0].conversations[0].title.length > 0);

  const srv = await fakeEmbedServer(function (body) {
    if (typeof body.input[0] === 'string') return { embeddings: [[1, 0, 0, 0]] };
    return { embeddings: [[1, 0, 0, 0]] };
  });
  config.set(ctx, 'conv.imageEmbedUrl', srv.url);
  const tool = mcp.TOOLS.find(function (t) {
    return t.name === 'keyflip_conv_search';
  });
  const mr = await tool.run(ctx, { query: 'look', images: true });
  assert.strictEqual(JSON.stringify(mr).indexOf(secret), -1, 'MCP image search masks titles');

  const cli = await runCli(ctx, ['conv', 'search', 'look', '--images', '--json']);
  await srv.close();
  assert.strictEqual(cli.code, 0);
  assert.strictEqual(cli.out.indexOf(secret), -1, 'CLI image search masks titles');
});

test('R2-K6: titles and accounts come from live meta, not refs.json', async function () {
  const ctx = ctxOf();
  const a = putImage(ctx, png(520, 530));
  metaWith(ctx, [
    {
      id: 'conv-one',
      app: 'claude',
      account: 'oldacct',
      title: 'Old title',
      chunks: [{ text: 'x', images: [{ hash: a.hash, mediaType: 'image/png' }] }],
    },
  ]);
  const s = server();
  await iv.run(ctx, { post: s.post, duty: 100, sleep: async function () {} });
  const refs = fs.readFileSync(iv.refsPath(ctx), 'utf8');
  assert.strictEqual(refs.indexOf('Old title'), -1, 'refs.json holds no titles');
  assert.strictEqual(refs.indexOf('oldacct'), -1, 'refs.json holds no accounts');

  const mp = path.join(ctx.configDir, 'conv-index', 'meta.json');
  const meta = JSON.parse(fs.readFileSync(mp, 'utf8'));
  meta.sources['conv-one'].title = 'New title';
  meta.sources['conv-one'].account = 'newacct';
  fs.writeFileSync(mp, JSON.stringify(meta));

  const fresh = await iv.search(ctx, 'x', { post: s.post, account: 'newacct' });
  assert.strictEqual(fresh.hits.length, 1);
  assert.strictEqual(fresh.hits[0].conversations[0].title, 'New title');
  const old = await iv.search(ctx, 'x', { post: s.post, account: 'oldacct' });
  assert.strictEqual(old.hits.length, 0, 'the old account no longer matches');
});

test('R2-K7: image search honours no-subagents and cwd; --images refuses modes', async function () {
  const ctx = ctxOf();
  const a = putImage(ctx, png(540, 550));
  metaWith(ctx, [
    {
      id: 'main',
      app: 'claude',
      surface: 'cli',
      cwd: '/work/proj-a',
      chunks: [{ text: 'm', images: [{ hash: a.hash, mediaType: 'image/png' }] }],
    },
    {
      id: 'sub',
      app: 'claude',
      surface: 'subagent',
      cwd: '/work/proj-a',
      chunks: [{ text: 's', images: [{ hash: a.hash, mediaType: 'image/png' }] }],
    },
    {
      id: 'other',
      app: 'claude',
      surface: 'cli',
      cwd: '/work/proj-b',
      chunks: [{ text: 'o', images: [{ hash: a.hash, mediaType: 'image/png' }] }],
    },
  ]);
  const s = server();
  await iv.run(ctx, { post: s.post, duty: 100, sleep: async function () {} });
  const ids = function (r) {
    return r.hits
      .reduce(function (all, h) {
        return all.concat(h.conversations);
      }, [])
      .map(function (c) {
        return c.id;
      })
      .sort();
  };
  const noSub = await convindex.imageSearch(ctx, 'x', { post: s.post, excludeSubagents: true });
  assert.deepStrictEqual(ids(noSub), ['main', 'other']);
  const cwd = await convindex.imageSearch(ctx, 'x', { post: s.post, cwd: 'proj-a' });
  assert.deepStrictEqual(ids(cwd), ['main', 'sub']);

  const srv = await fakeEmbedServer(function () {
    return { embeddings: [[1, 0, 0, 0]] };
  });
  config.set(ctx, 'conv.imageEmbedUrl', srv.url);
  for (const flag of ['--raw', '--semantic', '--lexical', '--hybrid']) {
    const r = await runCli(ctx, ['conv', 'search', 'x', '--images', flag]);
    assert.notStrictEqual(r.code, 0, '--images refuses ' + flag);
    assert.match(r.out + r.err, /images|raw|mode|refus/i);
  }
  assert.strictEqual(srv.state.count, 0, 'a refused mode sends no request');
  await srv.close();
});

test('R2-K8: a server fault stops without marking; bad images defer and stop after three', async function () {
  async function seeded() {
    const ctx = ctxOf();
    const a = putImage(ctx, png(600, 610));
    await iv.run(ctx, { post: server().post, duty: 100, sleep: async function () {} });
    return { ctx: ctx, space: spaceOf(ctx), hash: a.hash };
  }
  function refusedBytes(space) {
    const file = path.join(space.dir, 'refused.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
  }

  let t = await seeded();
  putImage(t.ctx, png(620, 630));
  let before = refusedBytes(t.space);
  let r = await iv.run(t.ctx, {
    post: async function () {
      return { embeddings: [[1, 0, 0]] };
    },
    duty: 100,
    sleep: async function () {},
  });
  assert.strictEqual(r.ok, false, 'a wrong-length answer is a server fault');
  assert.match(String(r.error), /3/);
  assert.match(String(r.error), /4/);
  assert.deepStrictEqual(refusedBytes(t.space), before, 'a server fault marks no image');
  let good = server();
  r = await iv.run(t.ctx, { post: good.post, duty: 100, sleep: async function () {} });
  assert.strictEqual(r.embedded, 1, 'the image is still pending after the fault');

  t = await seeded();
  putImage(t.ctx, png(640, 650));
  r = await iv.run(t.ctx, {
    post: async function () {
      return {};
    },
    duty: 100,
    sleep: async function () {},
  });
  assert.strictEqual(r.ok, false);
  assert.match(String(r.error), /embedding/i);

  t = await seeded();
  putImage(t.ctx, png(660, 670));
  r = await iv.run(t.ctx, {
    post: async function () {
      return {
        embeddings: [
          [1, 0, 0, 0],
          [0, 1, 0, 0],
        ],
      };
    },
    duty: 100,
    sleep: async function () {},
  });
  assert.strictEqual(r.ok, false, 'two embeddings is a server fault');
  assert.match(String(r.error), /embedding/i);

  t = await seeded();
  for (let i = 0; i < 3; i++) putImage(t.ctx, png(680 + i, 690 + i));
  before = refusedBytes(t.space);
  r = await iv.run(t.ctx, {
    post: async function () {
      return { embeddings: [[0, 0, 0, 0]] };
    },
    duty: 100,
    sleep: async function () {},
  });
  assert.strictEqual(r.ok, false, 'three zero vectors end the run');
  assert.strictEqual(refusedBytes(t.space).length, before.length, 'the three are not marked');
  assert.strictEqual(iv.status(t.ctx).embedded, 1);
  good = server();
  r = await iv.run(t.ctx, { post: good.post, duty: 100, sleep: async function () {} });
  assert.strictEqual(r.embedded, 3, 'all three are still pending');

  t = await seeded();
  for (let i = 0; i < 5; i++) putImage(t.ctx, png(700 + i, 710 + i));
  before = refusedBytes(t.space);
  r = await iv.run(t.ctx, {
    post: async function () {
      throw Object.assign(new Error('rejected'), { status: 400 });
    },
    duty: 100,
    sleep: async function () {},
  });
  assert.strictEqual(r.ok, false, 'five HTTP 400s in a row end the run');
  assert.strictEqual(refusedBytes(t.space).length, before.length, 'the five are not marked');
  good = server();
  r = await iv.run(t.ctx, { post: good.post, duty: 100, sleep: async function () {} });
  assert.strictEqual(r.embedded, 5, 'all five are still pending');

  t = await seeded();
  const one = putImage(t.ctx, png(720, 730));
  r = await iv.run(t.ctx, {
    post: async function () {
      throw Object.assign(new Error('rejected'), { status: 413 });
    },
    duty: 100,
    sleep: async function () {},
  });
  assert.strictEqual(r.ok, true, 'one HTTP 413 is a per-image refusal');
  assert.ok(iv.status(t.ctx).refused >= 1);
  good = server();
  r = await iv.run(t.ctx, { post: good.post, duty: 100, sleep: async function () {} });
  assert.strictEqual(r.embedded, 0, 'a refused image is not resent without --retry-refused');
  assert.ok(one.hash);
});

test('R2-K9: read errors skip and stay pending; three transient errors stop', async function () {
  const ctx = ctxOf();
  putImage(ctx, png(740, 750));
  let n = 0;
  const r = await iv.run(ctx, {
    readFile: function (file) {
      n++;
      if (n === 1) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      return fs.readFileSync(file);
    },
    post: server().post,
    duty: 100,
    sleep: async function () {},
  });
  assert.strictEqual(r.ok, true);
  assert.ok(r.skipped >= 1, 'the vanished file is reported as skipped');
  assert.strictEqual(r.refused, 0, 'a skipped file is not refused');
  assert.strictEqual(iv.status(ctx).refused, 0, 'and it is not marked on disk');
  const r2 = await iv.run(ctx, { post: server().post, duty: 100, sleep: async function () {} });
  assert.strictEqual(r2.embedded, 1, 'the image is embedded on the next run');

  const ctx2 = ctxOf();
  for (let i = 0; i < 3; i++) putImage(ctx2, png(760 + i, 770 + i));
  const r3 = await iv.run(ctx2, {
    readFile: function () {
      throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
    },
    post: server().post,
    duty: 100,
    sleep: async function () {},
  });
  assert.strictEqual(r3.ok, false, 'three read errors in a row end the run');
  assert.strictEqual(r3.refused, 0);
  assert.strictEqual(r3.skipped, 3);
  const r4 = await iv.run(ctx2, { post: server().post, duty: 100, sleep: async function () {} });
  assert.strictEqual(r4.embedded, 3, 'none of the three was marked');
});

test('R2-K10: status, last run and the lock survive a retry, an idle run and a race', async function () {
  const ctx = ctxOf();
  const imgs = [];
  for (let i = 0; i < 4; i++) imgs.push(putImage(ctx, png(780 + i, 790 + i)));
  const keep = imgs[0].hash;
  const first = await iv.run(ctx, {
    post: async function (url, body) {
      const buf = Buffer.from(body.input[0].image, 'base64');
      const h = crypto.createHash('sha256').update(buf).digest('hex');
      if (h === keep) return { embeddings: [vecOf(h)] };
      throw Object.assign(new Error('rejected'), { status: 400 });
    },
    duty: 100,
    sleep: async function () {},
  });
  assert.strictEqual(first.embedded, 1);
  let st = iv.status(ctx);
  assert.strictEqual(st.embedded, 1);
  assert.strictEqual(st.refused, 3);
  assert.strictEqual(st.waiting, 0);
  const again = await iv.run(ctx, { post: server().post, retryRefused: true, duty: 100, sleep: async function () {} });
  assert.strictEqual(again.embedded, 3);
  st = iv.status(ctx);
  assert.strictEqual(st.embedded, 4);
  assert.strictEqual(st.refused, 0, 'embedded images are not counted as refused');
  assert.strictEqual(st.waiting, 0);

  const ctx2 = ctxOf();
  putImage(ctx2, png(800, 810));
  let now = 0;
  const s = server();
  const r1 = await iv.run(ctx2, {
    post: async function (url, body) {
      now += 1000;
      return s.post(url, body);
    },
    duty: 100,
    sleep: async function () {},
    clock: function () {
      return now;
    },
  });
  assert.strictEqual(r1.secondsPerImage, 1);
  const measured = iv.status(ctx2).lastRun;
  assert.strictEqual(measured.secondsPerImage, 1);
  assert.ok(measured.secondsPerImageAt, 'the measurement carries its date');
  const r2 = await iv.run(ctx2, {
    post: s.post,
    duty: 100,
    sleep: async function () {},
    clock: function () {
      return now;
    },
  });
  assert.strictEqual(r2.embedded, 0);
  const kept = iv.status(ctx2).lastRun;
  assert.strictEqual(kept.secondsPerImage, 1, 'an idle run keeps the last measurement');
  assert.strictEqual(kept.secondsPerImageAt, measured.secondsPerImageAt);
  assert.notStrictEqual(kept.at, measured.at, 'but the run time moves');

  const ctx3 = ctxOf();
  putImage(ctx3, png(820, 830));
  deadLock(ctx3);
  const script = path.join(ctx3.home, 'lock-race.mjs');
  fs.writeFileSync(
    script,
    [
      'import * as iv from ' + JSON.stringify(IV_PATH) + ';',
      'const ctx = ' + JSON.stringify({ home: ctx3.home, configDir: ctx3.configDir }) + ';',
      'const start = Number(process.env.START_AT || 0);',
      'while (Date.now() < start) {}',
      'const r = await iv.run(ctx, { post: async function () { await new Promise(function (x) { setTimeout(x, 300); }); return { embeddings: [[1,0,0,0]] }; }, duty: 100, sleep: async function () {} });',
      'console.log(JSON.stringify({ busy: !!r.busy, ok: r.ok, embedded: r.embedded }));',
      'process.exit(0);',
    ].join('\n'),
  );
  const startAt = Date.now() + 400;
  const children = [];
  for (let i = 0; i < 4; i++) {
    const child = spawn(process.execPath, [script], {
      env: cliEnv(ctx3, Object.assign({}, process.env, { START_AT: String(startAt) })),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(
      new Promise(function (resolve) {
        let out = '';
        child.stdout.on('data', function (d) {
          out += d;
        });
        child.on('exit', function () {
          let parsed = null;
          try {
            parsed = JSON.parse(out.trim().split('\n').filter(Boolean).pop());
          } catch {
            parsed = null;
          }
          resolve(parsed);
        });
      }),
    );
  }
  const results = await Promise.all(children);
  const ran = results.filter(function (x) {
    return x && !x.busy && x.ok && x.embedded === 1;
  });
  assert.strictEqual(ran.length, 1, 'exactly one process took the dead lock');
  assert.strictEqual(iv.status(ctx3).embedded, 1);
});

// ---- round 3: the eight small gaps left after round 2 --------------------------------------
function lockFileOf(ctx) {
  return path.join(ctx.configDir, 'conv-index', 'image-vectors', 'run.lock');
}
function refusedOf(space) {
  const file = path.join(space.dir, 'refused.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
}
async function seededCtx(seedPng) {
  const ctx = ctxOf();
  putImage(ctx, seedPng || png(900, 910));
  await iv.run(ctx, { post: server().post, duty: 100, sleep: async function () {} });
  return ctx;
}

test('R3-K1: a pause during the retries sends nothing more', async function () {
  const ctx = ctxOf();
  putImage(ctx, png(920, 930));
  let calls = 0;
  let paused = false;
  const r = await iv.run(ctx, {
    post: async function () {
      calls++;
      paused = true;
      throw Object.assign(new Error('connect'), { code: 'ECONNREFUSED' });
    },
    retries: 3,
    duty: 100,
    sleep: async function () {},
    pauseCheck: function () {
      return paused;
    },
  });
  assert.strictEqual(calls, 1, 'no request after the pause');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.stopped, 'pause');
  assert.strictEqual(r.embedded, 0);
  assert.strictEqual(iv.status(ctx).embedded, 0, 'the image stays pending');
});

test('R3-K1b: a hold file during the retries stops and names the file', async function () {
  const ctx = ctxOf();
  putImage(ctx, png(940, 950));
  const hold = path.join(ctx.home, 'hold-me');
  let calls = 0;
  const r = await iv.run(ctx, {
    post: async function () {
      calls++;
      fs.writeFileSync(hold, '');
      throw Object.assign(new Error('connect'), { code: 'ECONNREFUSED' });
    },
    retries: 3,
    duty: 100,
    sleep: async function () {},
    holdFiles: [hold],
  });
  assert.strictEqual(calls, 1, 'no request after the hold file appeared');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.stopped, 'hold-file ' + hold);
  assert.strictEqual(r.embedded, 0);
});

test('R3-K2: four HTTP 400 then a refused connection marks nothing', async function () {
  const ctx = await seededCtx(png(960, 970));
  const space = spaceOf(ctx);
  for (let i = 0; i < 5; i++) putImage(ctx, png(980 + i, 985 + i));
  const before = refusedOf(space);
  let n = 0;
  const r = await iv.run(ctx, {
    post: async function () {
      n++;
      if (n <= 4) throw Object.assign(new Error('rejected'), { status: 400 });
      throw Object.assign(new Error('connect'), { code: 'ECONNREFUSED' });
    },
    duty: 100,
    sleep: async function () {},
  });
  assert.strictEqual(r.ok, false);
  assert.deepStrictEqual(refusedOf(space), before, 'the deferred four are dropped on a fault');
});

test('R3-K2b: alternating HTTP 400 and zero vectors ends the run and marks nothing', async function () {
  const ctx = await seededCtx(png(990, 1000));
  const space = spaceOf(ctx);
  for (let i = 0; i < 9; i++) putImage(ctx, png(1010 + i, 1020 + i));
  const before = refusedOf(space);
  let n = 0;
  const r = await iv.run(ctx, {
    post: async function () {
      n++;
      if (n % 2 === 1) throw Object.assign(new Error('rejected'), { status: 400 });
      return { embeddings: [[0, 0, 0, 0]] };
    },
    duty: 100,
    sleep: async function () {},
  });
  assert.strictEqual(r.ok, false);
  assert.deepStrictEqual(refusedOf(space), before, 'nothing is marked when the run ends in a fault');
});

test('R3-K2c: one HTTP 400 before a good answer, and one as the last image, are still marked', async function () {
  const ctx = await seededCtx(png(1030, 1040));
  for (let i = 0; i < 4; i++) putImage(ctx, png(1050 + i, 1060 + i));
  let n = 0;
  const r = await iv.run(ctx, {
    post: async function (url, body) {
      n++;
      if (n === 1) throw Object.assign(new Error('rejected'), { status: 400 });
      const h = crypto.createHash('sha256').update(Buffer.from(body.input[0].image, 'base64')).digest('hex');
      return { embeddings: [vecOf(h)] };
    },
    duty: 100,
    sleep: async function () {},
  });
  assert.strictEqual(r.ok, true);
  assert.ok(r.refused >= 1, 'the first 400 is flushed by the good answer');
  assert.strictEqual(r.embedded, 3);

  const ctx2 = ctxOf();
  putImage(ctx2, png(1070, 1080));
  const r2 = await iv.run(ctx2, {
    post: async function () {
      throw Object.assign(new Error('rejected'), { status: 400 });
    },
    duty: 100,
    sleep: async function () {},
  });
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.refused, 1, 'a single 400 as the last image is marked');
});

test('R3-K3: a missing, non-array or empty embedding is a server fault with and without a store', async function () {
  const bads = [{ embeddings: [null] }, { embeddings: [[]] }, { embeddings: [] }];
  for (const bad of bads) {
    const noStore = ctxOf();
    putImage(noStore, png(1090, 1100));
    const r1 = await iv.run(noStore, {
      post: async function () {
        return bad;
      },
      duty: 100,
      sleep: async function () {},
    });
    assert.strictEqual(r1.ok, false, 'no store: ' + JSON.stringify(bad));
    assert.strictEqual(r1.embedded, 0);

    const withStore = await seededCtx(png(1110, 1120));
    const space = spaceOf(withStore);
    const rowsBefore = rowsOf(space).length;
    const refusedBefore = refusedOf(space);
    putImage(withStore, png(1130, 1140));
    const r2 = await iv.run(withStore, {
      post: async function () {
        return bad;
      },
      duty: 100,
      sleep: async function () {},
    });
    assert.strictEqual(r2.ok, false, 'with store: ' + JSON.stringify(bad));
    assert.strictEqual(rowsOf(space).length, rowsBefore, 'no row is added');
    assert.deepStrictEqual(refusedOf(space), refusedBefore, 'nothing is marked as refused');
  }
});

test('R3-K4: an IPv6 address reaches the request without its brackets', async function () {
  // The request is handed on to a server on 127.0.0.1, so this runs on a machine without ::1 too.
  const srv = await fakeEmbedServer(function (body) {
    if (typeof body.input[0] === 'string') return { embeddings: [[1, 0, 0, 0]] };
    const h = crypto.createHash('sha256').update(Buffer.from(body.input[0].image, 'base64')).digest('hex');
    return { embeddings: [vecOf(h)] };
  });
  const url = srv.url.replace('127.0.0.1', '[::1]');
  const orig = http.request;
  const hosts = [];
  http.request = function (o, cb) {
    hosts.push(o.hostname);
    return orig.call(http, Object.assign({}, o, { hostname: '127.0.0.1' }), cb);
  };
  try {
    const ctx = ctxOf();
    const a = putImage(ctx, png(1150, 1160));
    metaWith(ctx, [{ id: 'conv-six', chunks: [{ text: 'x', images: [{ hash: a.hash, mediaType: 'image/png' }] }] }]);
    const r = await iv.run(ctx, { embedUrl: url, duty: 100, sleep: async function () {} });
    assert.strictEqual(r.embedded, 1, String(r.error));
    const s = await iv.search(ctx, 'x', { embedUrl: url });
    assert.strictEqual(s.hits[0].hash, a.hash);
    assert.deepStrictEqual(hosts, ['::1', '::1']);
  } finally {
    http.request = orig;
    await srv.close();
  }
});

test('R3-K5: a hold file is named; the pause switch says pause', async function () {
  const ctx = ctxOf();
  putImage(ctx, png(1170, 1180));
  const srv = await fakeEmbedServer(function () {
    return { embeddings: [[1, 0, 0, 0]] };
  });
  config.set(ctx, 'conv.imageEmbedUrl', srv.url);
  const hold = path.join(ctx.home, 'hold-images');
  fs.writeFileSync(hold, '');
  const r1 = await runCli(ctx, ['conv', 'index', '--embed-images', '--hold-file', hold]);
  assert.strictEqual(r1.code, 0);
  assert.match(r1.out + r1.err, /hold-file/);
  assert.ok((r1.out + r1.err).indexOf(hold) !== -1, 'the stop reason names the file');
  const pause = path.join(ctx.configDir, 'conv-index', 'embed.pause');
  fs.mkdirSync(path.dirname(pause), { recursive: true });
  fs.writeFileSync(pause, '{}');
  const r2 = await runCli(ctx, ['conv', 'index', '--embed-images']);
  await srv.close();
  assert.strictEqual(r2.code, 0);
  assert.match(r2.out + r2.err, /stopped: pause/);
});

test('R3-K6: a short line write rolls both files back and ends the run', async function () {
  const ctx = ctxOf();
  const a = putImage(ctx, png(1190, 1200));
  const orig = fs.writeSync;
  let armed = true;
  fs.writeSync = function () {
    const data = arguments[1];
    const isRowLine =
      (typeof data === 'string' && data.indexOf('"n":') !== -1) || (Buffer.isBuffer(data) && data.includes('"n":'));
    if (armed && isRowLine) {
      armed = false;
      return 5;
    }
    return orig.apply(fs, arguments);
  };
  try {
    const r = await iv.run(ctx, { post: server().post, duty: 100, sleep: async function () {} });
    assert.strictEqual(r.ok, false, 'the short line write ends the run');
    assert.match(String(r.error), /short|write/i);
  } finally {
    fs.writeSync = orig;
  }
  const space = spaceOf(ctx);
  const vecFile = path.join(space.dir, 'vectors.f32');
  const rowsFile = path.join(space.dir, 'rows.jsonl');
  assert.strictEqual(fs.existsSync(vecFile) ? fs.statSync(vecFile).size : 0, 0, 'the vector was rolled back');
  assert.strictEqual(fs.existsSync(rowsFile) ? fs.statSync(rowsFile).size : 0, 0, 'the half line was cut');
  const r2 = await iv.run(ctx, { post: server().post, duty: 100, sleep: async function () {} });
  assert.strictEqual(r2.embedded, 1, 'the next run embeds the image');
  assert.ok(a.hash);
});

test('R3-K7: a stale live lock is taken over, a fresh one is busy, a replaced lock stops writes', async function () {
  const ctx = ctxOf();
  putImage(ctx, png(1210, 1220));
  const lock = lockFileOf(ctx);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'foreign', at: '2026-01-01T00:00:00.000Z' }));
  const old = new Date(Date.now() - 11 * 60 * 1000);
  fs.utimesSync(lock, old, old);
  const r = await iv.run(ctx, { post: server().post, duty: 100, sleep: async function () {} });
  assert.strictEqual(r.busy, false);
  assert.strictEqual(r.embedded, 1, 'an 11-minute-old lock is dead even with a live pid');

  const ctx2 = ctxOf();
  putImage(ctx2, png(1230, 1240));
  const lock2 = lockFileOf(ctx2);
  fs.mkdirSync(path.dirname(lock2), { recursive: true });
  fs.writeFileSync(lock2, JSON.stringify({ pid: process.pid, token: 'fresh', at: new Date().toISOString() }));
  const busy = await iv.run(ctx2, { post: server().post, duty: 100, sleep: async function () {} });
  assert.strictEqual(busy.busy, true, 'a fresh lock with a live pid is busy');
  assert.strictEqual(busy.busyPid, process.pid);
  fs.rmSync(lock2, { force: true });

  const ctx3 = ctxOf();
  for (let i = 0; i < 2; i++) putImage(ctx3, png(1250 + i, 1260 + i));
  const lock3 = lockFileOf(ctx3);
  let swapped = false;
  const r3 = await iv.run(ctx3, {
    post: server().post,
    duty: 100,
    sleep: async function () {},
    onBeforeLine: function () {
      if (swapped) return;
      swapped = true;
      fs.writeFileSync(lock3, JSON.stringify({ pid: process.pid, token: 'intruder', at: new Date().toISOString() }));
    },
  });
  assert.strictEqual(r3.ok, false, 'a run that lost its lock stops');
  assert.match(String(r3.error), /took over|another run|lock/i);
  const space = spaceOf(ctx3);
  const rowsFile = path.join(space.dir, 'rows.jsonl');
  assert.strictEqual(fs.existsSync(rowsFile) ? fs.readFileSync(rowsFile, 'utf8').trim() : '', '', 'no row was written');
  fs.rmSync(lock3, { force: true });
  const r4 = await iv.run(ctx3, { post: server().post, duty: 100, sleep: async function () {} });
  assert.strictEqual(r4.embedded, 2, 'the next run embeds both images');
  assert.strictEqual(fs.statSync(path.join(space.dir, 'vectors.f32')).size, 2 * 4 * 4, 'the extra vector was cut');
});

test('R3-K7c: a run that lost its lock cuts nothing; the new run cuts what the old one left', async function () {
  const ctx = ctxOf();
  for (let i = 0; i < 3; i++) putImage(ctx, png(1310 + i, 1320 + i));
  const post = async function (u, body) {
    const h = crypto.createHash('sha256').update(Buffer.from(body.input[0].image, 'base64')).digest('hex');
    return { embeddings: [[parseInt(h.slice(0, 4), 16) + 1, parseInt(h.slice(4, 8), 16) + 1, 1, 1]] };
  };
  const opts = { post: post, duty: 100, sleep: async function () {}, stopOnSignal: false };
  let late = null;
  let lateSize = -1;
  let calls = 0;
  // The first run stops after its vector. The second takes the old lock and has written one row
  // when the first one wakes up; then the second goes on.
  const first = iv.run(
    ctx,
    Object.assign({}, opts, {
      onBeforeLine: function (store) {
        const lock = lockFileOf(ctx);
        fs.rmSync(lock, { force: true });
        const second = iv.run(
          ctx,
          Object.assign({}, opts, {
            post: async function (u, body) {
              calls++;
              if (calls === 2) {
                late = await first;
                lateSize = fs.statSync(store.vecFile).size;
                fs.appendFileSync(store.vecFile, Buffer.alloc(16, 7)); // a vector the old run wrote too late
              }
              return post(u, body);
            },
          }),
        );
        ctx.second = second;
      },
    }),
  );
  await first;
  const r2 = await ctx.second;
  assert.strictEqual(late.ok, false);
  assert.strictEqual(late.reason, 'lock');
  assert.strictEqual(lateSize, 16, "the second run's vector is still there");
  assert.strictEqual(r2.embedded, 3);
  const space = spaceOf(ctx);
  const raw = fs.readFileSync(path.join(space.dir, 'vectors.f32'));
  const rows = rowsOf(space);
  assert.strictEqual(raw.length, rows.length * 16);
  rows.forEach(function (row, i) {
    const want = [parseInt(row.hash.slice(0, 4), 16) + 1, parseInt(row.hash.slice(4, 8), 16) + 1];
    const got = raw.readFloatLE(i * 16) / raw.readFloatLE(i * 16 + 4);
    assert.ok(Math.abs(got / (want[0] / want[1]) - 1) < 1e-3, 'row ' + i + ' holds its own vector');
  });
});

test('R3-K7b: the run refreshes its lock while it works and rests', async function () {
  const ctx = ctxOf();
  for (let i = 0; i < 2; i++) putImage(ctx, png(1270 + i, 1280 + i));
  const lock = lockFileOf(ctx);
  const seen = [];
  const t0 = Date.now();
  await iv.run(ctx, {
    post: async function () {
      await new Promise(function (r) {
        setTimeout(r, 40);
      });
      return { embeddings: [[1, 0, 0, 0]] };
    },
    duty: 50,
    lockRefreshMs: 10,
    sleep: function (ms) {
      return new Promise(function (r) {
        setTimeout(r, ms);
      });
    },
    onBeforeLine: function () {
      try {
        seen.push(fs.statSync(lock).mtimeMs);
      } catch {
        /* gone */
      }
    },
  });
  assert.ok(seen.length >= 2);
  assert.ok(Math.max.apply(null, seen) > t0 + 10, 'the lock was refreshed during the run');
});

test('R3-K8: an unreadable index with a filter names no conversation', async function () {
  const ctx = ctxOf();
  const a = putImage(ctx, png(1290, 1300));
  metaWith(ctx, [
    {
      id: 'conv-one',
      app: 'claude',
      cwd: '/work/proj-a',
      chunks: [{ text: 'x', images: [{ hash: a.hash, mediaType: 'image/png' }] }],
    },
  ]);
  const s = server();
  await iv.run(ctx, { post: s.post, duty: 100, sleep: async function () {} });
  const metaFile = path.join(ctx.configDir, 'conv-index', 'meta.json');
  const newer = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  newer.schemaVersion = 999; // written by another version: the text index cannot read it
  fs.writeFileSync(metaFile, JSON.stringify(newer));
  const r = await convindex.imageSearch(ctx, 'x', { post: s.post, cwd: 'proj-b' });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.hits || [], [], 'no conversation is named without a readable index');
});
