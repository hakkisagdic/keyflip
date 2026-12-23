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
import * as lock from '../src/lock.js';
import * as convindex from '../src/convindex.js';
import * as config from '../src/config.js';
import * as mcp from '../src/mcp.js';
import * as images from '../src/convimages.js';
import { slow } from './helpers.js';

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

test('FAB-5258: rejects a non-Set or malformed onlyHashes filter before any request', async function () {
  const ctx = ctxOf();
  putImage(ctx, png(15, 25));
  let posts = 0;
  const post = async function () {
    posts++;
    return { embeddings: [[1, 0, 0, 0]] };
  };
  for (const onlyHashes of [[], 'not-a-set', {}, new Map()]) {
    await assert.rejects(
      iv.run(ctx, { onlyHashes: onlyHashes, post: post, duty: 100, sleep: async function () {} }),
      /onlyHashes must be a Set/,
    );
  }
  for (const onlyHashes of [new Set(['not-a-hash']), new Set([123])]) {
    await assert.rejects(
      iv.run(ctx, { onlyHashes: onlyHashes, post: post, duty: 100, sleep: async function () {} }),
      /onlyHashes entries must be full SHA-256 hashes/,
    );
  }
  assert.strictEqual(posts, 0, 'an invalid filter must not send stored images');
});

test('FAB-5258: --only-hashes embeds only listed stored images and reports missing hashes', async function () {
  const ctx = ctxOf();
  const images = [];
  for (let i = 0; i < 5; i++) images.push(putImage(ctx, png(25 + i, 35 + i)));
  const missing = crypto.createHash('sha256').update('FAKE missing image').digest('hex');
  const only = path.join(ctx.home, 'only-hashes.txt');
  fs.writeFileSync(
    only,
    '# Pasted images\n\n' +
      images[1].hash +
      '\n' +
      images[1].hash +
      '\n' +
      images[3].hash.toUpperCase() +
      '\n' +
      missing +
      '\n',
  );
  const srv = await fakeEmbedServer(function (body) {
    const bytes = Buffer.from(body.input[0].image, 'base64');
    return { embeddings: [vecOf(crypto.createHash('sha256').update(bytes).digest('hex'))] };
  });
  config.set(ctx, 'conv.imageEmbedUrl', srv.url);
  try {
    const r1 = await runCli(ctx, ['conv', 'index', '--embed-images', '--only-hashes', only]);
    assert.strictEqual(r1.code, 0, r1.err);
    assert.deepStrictEqual(
      srv.state.bodies
        .map(function (body) {
          return crypto.createHash('sha256').update(Buffer.from(body.input[0].image, 'base64')).digest('hex');
        })
        .sort(),
      [images[1].hash, images[3].hash].sort(),
    );
    assert.match(r1.out + r1.err, /1 listed hash not stored/);
    assert.match(r1.out + r1.err, /0 waiting/);
    assert.strictEqual(iv.status(ctx).embedded, 2);

    const r2 = await runCli(ctx, ['conv', 'index', '--embed-images', '--only-hashes', only]);
    assert.strictEqual(r2.code, 0, r2.err);
    assert.strictEqual(srv.state.count, 2, 'the second selected run sends no new images');

    const emptyFile = path.join(ctx.home, 'empty-hashes.txt');
    fs.writeFileSync(emptyFile, '# only comments\n\n');
    const emptyRes = await runCli(ctx, ['conv', 'index', '--embed-images', '--only-hashes', emptyFile, '--json']);
    assert.strictEqual(emptyRes.code, 0, emptyRes.err);
    const emptyParsed = JSON.parse(emptyRes.out);
    assert.strictEqual(emptyParsed.embedded, 0);
    assert.strictEqual(emptyParsed.notStored, 0);
    assert.strictEqual(srv.state.count, 2, 'an empty hash list sends no images');

    const unreadableCtx = ctxOf();
    putImage(unreadableCtx, png(42, 52));
    config.set(unreadableCtx, 'conv.imageEmbedUrl', srv.url);
    const beforeMissing = srv.state.count;
    const missingFile = path.join(unreadableCtx.home, 'missing-hashes.txt');
    const missingRes = await runCli(unreadableCtx, ['conv', 'index', '--embed-images', '--only-hashes', missingFile]);
    assert.strictEqual(missingRes.code, 1, 'an unreadable list is not treated as an empty allow-list');
    assert.match(missingRes.out + missingRes.err, /cannot read --only-hashes/);
    assert.strictEqual(srv.state.count, beforeMissing, 'an unreadable list sends no image');
    const malformedFile = path.join(unreadableCtx.home, 'malformed-hashes.txt');
    fs.writeFileSync(malformedFile, 'not-a-hash\n');
    const malformed = await runCli(unreadableCtx, ['conv', 'index', '--embed-images', '--only-hashes', malformedFile]);
    assert.strictEqual(malformed.code, 1, 'a malformed list is not treated as an allow-list');
    assert.match(malformed.out + malformed.err, /must be one full SHA-256 hash/);
    assert.strictEqual(srv.state.count, beforeMissing, 'a malformed list sends no image');

    const repeated = await runCli(unreadableCtx, [
      'conv',
      'index',
      '--embed-images',
      '--only-hashes',
      only,
      '--only-hashes',
      emptyFile,
    ]);
    assert.strictEqual(repeated.code, 1);
    assert.match(repeated.out + repeated.err, /accepts exactly one file/);
    assert.strictEqual(srv.state.count, beforeMissing, 'repeated --only-hashes sends no image');

    const withoutEmbed = await runCli(unreadableCtx, ['conv', 'index', '--only-hashes', only]);
    assert.strictEqual(withoutEmbed.code, 1);
    assert.match(withoutEmbed.out + withoutEmbed.err, /requires --embed-images/);
    assert.strictEqual(srv.state.count, beforeMissing, '--only-hashes without --embed-images sends no image');

    const allCtx = ctxOf();
    for (let i = 0; i < 5; i++) putImage(allCtx, png(45 + i, 55 + i));
    config.set(allCtx, 'conv.imageEmbedUrl', srv.url);
    const all = await runCli(allCtx, ['conv', 'index', '--embed-images']);
    assert.strictEqual(all.code, 0, all.err);
    assert.strictEqual(iv.status(allCtx).embedded, 5, 'without --only-hashes all stored images are embedded');
  } finally {
    await srv.close();
  }
});

test('FAB-5258: --only-hashes skips unselected quarantine and unlisted 500 probes', async function () {
  const ctx = ctxOf();
  const alreadyEmbedded = putImage(ctx, png(61, 71));
  const unselectedQuarantined = putImage(ctx, png(62, 72));
  const listedBad = putImage(ctx, png(63, 73));
  const now = Date.UTC(2026, 5, 1, 12, 0, 0);
  setMtime(alreadyEmbedded.file, now - 1000);
  setMtime(unselectedQuarantined.file, now - 2000);
  setMtime(listedBad.file, now - 3000);

  // Embed alreadyEmbedded first.
  const sentSeed = [];
  const seedRes = await iv.run(ctx, {
    onlyHashes: new Set([alreadyEmbedded.hash]),
    post: async function (url, body) {
      const h = crypto.createHash('sha256').update(Buffer.from(body.input[0].image, 'base64')).digest('hex');
      sentSeed.push(h);
      return { embeddings: [vecOf(h)] };
    },
    duty: 100,
    sleep: async function () {},
    clock: function () {
      return now - 48 * 60 * 60 * 1000;
    },
  });
  assert.strictEqual(seedRes.embedded, 1);
  assert.deepStrictEqual(sentSeed, [alreadyEmbedded.hash]);

  // Seed a due quarantined record for unselectedQuarantined (old enough to be due now).
  fs.writeFileSync(
    iv.quarantinePath(ctx),
    JSON.stringify({
      version: 1,
      strikes: {},
      quarantined: {
        [unselectedQuarantined.hash]: {
          hash: unselectedQuarantined.hash,
          reason: 'http 500',
          attempts: 2,
          at: new Date(now - 48 * 60 * 60 * 1000).toISOString(),
          lastTriedAt: new Date(now - 48 * 60 * 60 * 1000).toISOString(),
        },
      },
    }),
    { mode: 0o600 },
  );

  // Listed image returns 500: must NOT probe alreadyEmbedded (unlisted) and must NOT retry unselectedQuarantined.
  const sentBadRun = [];
  const badRes = await iv.run(ctx, {
    onlyHashes: new Set([listedBad.hash]),
    retries: 0,
    post: async function (url, body) {
      const h = crypto.createHash('sha256').update(Buffer.from(body.input[0].image, 'base64')).digest('hex');
      sentBadRun.push(h);
      throw Object.assign(new Error('http 500'), { status: 500, serverError: 'internal error' });
    },
    duty: 100,
    sleep: async function () {},
    clock: function () {
      return now;
    },
  });
  assert.strictEqual(badRes.ok, false);
  assert.deepStrictEqual(sentBadRun, [listedBad.hash]);
  assert.strictEqual(badRes.quarantined, 0);
  assert.strictEqual(fs.existsSync(iv.quarantinePath(ctx)), true);
  const qAfter = readQuarantineFile(ctx);
  assert.strictEqual(qAfter.strikes[listedBad.hash], undefined);

  // Selected image already embedded, while unselectedQuarantined is due: must not retry and reports selected message.
  const sentIdle = [];
  const idleRes = await iv.run(ctx, {
    onlyHashes: new Set([alreadyEmbedded.hash]),
    post: async function (url, body) {
      const h = crypto.createHash('sha256').update(Buffer.from(body.input[0].image, 'base64')).digest('hex');
      sentIdle.push(h);
      return { embeddings: [vecOf(h)] };
    },
    duty: 100,
    sleep: async function () {},
    clock: function () {
      return now;
    },
  });
  assert.strictEqual(idleRes.ok, true);
  assert.deepStrictEqual(sentIdle, []);
  assert.strictEqual(idleRes.quarantined, 0);
  assert.strictEqual(idleRes.message, 'every selected stored image is already embedded');
});

test('FAB-5258 B: bare --only-hashes and empty --only-hashes= exit 1 before sending; --only-hashes=FILE works', async function () {
  const ctx = ctxOf();
  const images = [putImage(ctx, png(81, 91)), putImage(ctx, png(82, 92)), putImage(ctx, png(83, 93))];
  const onlyFile = path.join(ctx.home, 'one-hash.txt');
  fs.writeFileSync(onlyFile, images[1].hash + '\n');
  const srv = await fakeEmbedServer(function (body) {
    const bytes = Buffer.from(body.input[0].image, 'base64');
    return { embeddings: [vecOf(crypto.createHash('sha256').update(bytes).digest('hex'))] };
  });
  config.set(ctx, 'conv.imageEmbedUrl', srv.url);
  try {
    for (const badArgs of [
      ['conv', 'index', '--embed-images', '--only-hashes'],
      ['conv', 'index', '--embed-images', '--only-hashes', '--json'],
      ['conv', 'index', '--embed-images', '--only-hashes='],
      ['conv', 'index', '--embed-images', '--only-hashes=   '],
    ]) {
      const res = await runCli(ctx, badArgs);
      assert.strictEqual(res.code, 1, badArgs.join(' ') + ' must exit 1');
      assert.match(res.out + res.err, /--only-hashes needs a FILE/);
      assert.strictEqual(srv.state.count, 0, badArgs.join(' ') + ' must send no image');
    }
    const okRes = await runCli(ctx, ['conv', 'index', '--embed-images', '--only-hashes=' + onlyFile]);
    assert.strictEqual(okRes.code, 0, okRes.err);
    assert.strictEqual(srv.state.count, 1);
    assert.strictEqual(iv.status(ctx).embedded, 1);
    const sentHash = crypto
      .createHash('sha256')
      .update(Buffer.from(srv.state.bodies[0].input[0].image, 'base64'))
      .digest('hex');
    assert.strictEqual(sentHash, images[1].hash);
  } finally {
    await srv.close();
  }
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
      "const post = async function () { process.stdout.write('sent'); await new Promise(function (r) { setTimeout(r, 1500); }); return { embeddings: [[1,0,0,0]] }; };",
      'await iv.run(ctx, { post: post, duty: 100, sleep: async function () {} });',
      'process.exit(0);',
    ].join('\n'),
  );
  // The signal goes out while the request runs, however long the child took to start.
  const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'ignore'] });
  const code = await new Promise(function (resolve) {
    child.stdout.once('data', function () {
      child.kill('SIGTERM');
    });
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

  // One good answer in the run shows that the server works, so the rejected image is marked.
  const works = putImage(ctx, png(167, 168));
  const refusedCalls = [];
  const bad = async function (url, body) {
    const b = Buffer.from(body.input[0].image, 'base64');
    const h = crypto.createHash('sha256').update(b).digest('hex');
    refusedCalls.push(h);
    if (h === good.hash || h === works.hash) return { embeddings: [[1, 0, 0, 0]] };
    const e = new Error('http');
    e.status = 400;
    throw e;
  };
  const rej = putImage(ctx, png(165, 166));
  const r1 = await iv.run(ctx, { post: bad, duty: 100, sleep: async function () {}, retries: 1 });
  assert.strictEqual(r1.embedded, 1);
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
  const works2 = putImage(ctx, png(171, 181));
  const zero = async function (url, body) {
    const h = crypto.createHash('sha256').update(Buffer.from(body.input[0].image, 'base64')).digest('hex');
    return { embeddings: [h === works2.hash ? [1, 0, 0, 0] : [0, 0, 0, 0]] };
  };
  const rz = await iv.run(ctx, { post: zero, duty: 100, sleep: async function () {}, retries: 1 });
  assert.ok(rz.refused >= 1);
  const zrows = iv.listSpaces(ctx)[0].rows;
  assert.strictEqual(zrows, 3);
  const nonNumber = async function () {
    return { embeddings: [[1, 'x', 0, 0]] };
  };
  await iv.run(ctx, { post: nonNumber, duty: 100, sleep: async function () {}, retries: 1, retryRefused: true });
  const wrongLen = async function () {
    return { embeddings: [[1, 0, 0]] };
  };
  await iv.run(ctx, { post: wrongLen, duty: 100, sleep: async function () {}, retries: 1, retryRefused: true });
  assert.strictEqual(iv.listSpaces(ctx)[0].rows, 3);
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
  // FAB-5248: half a character in the query reaches the server as U+FFFD, not as a tokenizer error.
  const queries = [];
  const spy = async function (url, body) {
    queries.push(body.input[0]);
    return post(url, body);
  };
  assert.strictEqual((await iv.search(ctx, '\ude00 a \ud83d lighthouse \ud83d', { post: spy })).ok, true);
  assert.deepStrictEqual(queries, ['\ufffd a \ufffd lighthouse \ufffd']);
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
        if (out.__json) {
          res.setHeader('content-type', 'application/json');
          return res.end(JSON.stringify(out.__json));
        }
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
  assert.ok(elapsed < Math.min(2000 * slow(), 2800), 'the run ended in ' + elapsed + 'ms, not after the whole rest');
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
  assert.ok(elapsed < Math.min(2000 * slow(), 5500), 'the run ended in ' + elapsed + 'ms, not after the whole rest');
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
  putImage(t.ctx, png(721, 731));
  r = await iv.run(t.ctx, {
    post: async function (url, body) {
      const h = crypto.createHash('sha256').update(Buffer.from(body.input[0].image, 'base64')).digest('hex');
      if (h === one.hash) throw Object.assign(new Error('rejected'), { status: 413 });
      return { embeddings: [[1, 0, 0, 0]] };
    },
    duty: 100,
    sleep: async function () {},
  });
  assert.strictEqual(r.ok, true, 'one HTTP 413 is a per-image refusal');
  assert.strictEqual(r.refused, 1);
  assert.ok(iv.status(t.ctx).refused >= 1);
  good = server();
  r = await iv.run(t.ctx, { post: good.post, duty: 100, sleep: async function () {} });
  assert.strictEqual(r.embedded, 0, 'a refused image is not resent without --retry-refused');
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
  // Both runs can fall in one millisecond: the second one starts after the clock has moved.
  while (Date.now() <= Date.parse(measured.at)) await new Promise((r) => setTimeout(r, 1));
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

function imageLock(ctx) {
  return path.join(ctx.configDir, 'conv-index', 'image-vectors', 'run.lock');
}
// Run `fn` with one function of `fs` replaced; the module under test uses the same `fs` object.
async function withFs(name, replacement, fn) {
  const real = fs[name];
  fs[name] = replacement(real);
  try {
    return await fn();
  } finally {
    fs[name] = real;
  }
}

test('FAB-5248: the run lock is never visible before its text is complete', async function () {
  const ctx = ctxOf();
  putImage(ctx, png(840, 850));
  const seen = [];
  const r = await withFs(
    'writeSync',
    (real) =>
      function (...args) {
        if (fs.existsSync(imageLock(ctx))) seen.push(fs.readFileSync(imageLock(ctx), 'utf8'));
        return real.apply(fs, args);
      },
    () => iv.run(ctx, { post: server().post, duty: 100, sleep: async function () {} }),
  );
  assert.strictEqual(r.embedded, 1);
  assert.ok(!seen.includes(''), 'another process would read an empty lock as a dead one');
});

test('FAB-5248: a process that read the dead lock too early does not move the live lock that replaced it', async function () {
  const ctx = ctxOf();
  putImage(ctx, png(860, 870));
  const file = deadLock(ctx);
  const live = JSON.stringify({ pid: process.pid, token: 'live', at: new Date().toISOString() });
  const moved = [];
  let swapped = false;
  const r = await withFs(
    'renameSync',
    (real) =>
      function (from, to) {
        if (from === file) moved.push(to);
        return real.call(fs, from, to);
      },
    () =>
      withFs(
        'readFileSync',
        (real) =>
          function (target, ...rest) {
            const out = real.call(fs, target, ...rest);
            if (target === file && !swapped) {
              swapped = true; // the rival takes the dead lock right after this read
              fs.writeFileSync(file, live);
            }
            return out;
          },
        () => iv.run(ctx, { post: server().post, duty: 100, sleep: async function () {} }),
      ),
  );
  assert.strictEqual(swapped, true);
  assert.strictEqual(r.busy, true);
  assert.strictEqual(r.busyPid, process.pid);
  assert.deepStrictEqual(moved, [], 'a live lock keeps its name at every moment');
  assert.strictEqual(fs.readFileSync(file, 'utf8'), live);
});

test('FAB-5248: a process that died while deleting a dead lock does not block later runs, a live one is left alone', async function () {
  const ctx = ctxOf();
  putImage(ctx, png(880, 890));
  const file = deadLock(ctx);
  const marker = lock._guardFor(file, fs.readFileSync(file, 'utf8'));
  const opts = { post: server().post, duty: 100, sleep: async function () {} };
  fs.writeFileSync(marker, JSON.stringify({ pid: process.pid, token: 'm', at: new Date().toISOString() }));
  assert.strictEqual((await iv.run(ctx, opts)).busy, true);
  fs.writeFileSync(marker, JSON.stringify({ pid: 99999999, token: 'm', at: new Date().toISOString() }));
  const r = await iv.run(ctx, opts);
  assert.strictEqual(r.embedded, 1);
  const left = fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith('run.lock'));
  assert.deepStrictEqual(left, [], 'no lock, marker or draft stays behind');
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
  for (let i = 0; i < 2; i++) putImage(ctx2, png(1070 + i, 1080 + i));
  let m = 0;
  const r2 = await iv.run(ctx2, {
    post: async function () {
      m++;
      if (m === 2) throw Object.assign(new Error('rejected'), { status: 400 });
      return { embeddings: [[1, 0, 0, 0]] };
    },
    duty: 100,
    sleep: async function () {},
  });
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.refused, 1, 'a single 400 as the last image is marked: the server works');
});

test('R4-K1: no image is marked while the server has given no good answer', async function () {
  const reject = async function () {
    throw Object.assign(new Error('rejected'), { status: 400 });
  };
  const zeros = async function () {
    return { embeddings: [[0, 0, 0, 0]] };
  };
  const unreadable = Object.assign(new Error('x'), { code: 'EMFILE' });
  const gone = Object.assign(new Error('x'), { code: 'ENOENT' });
  const cases = [
    { name: 'four 400, then unreadable files', aside: 4, images: 7, post: reject, readError: unreadable, ok: false },
    { name: 'four 400, then a file that is gone', aside: 4, images: 5, post: reject, readError: gone, ok: true },
    { name: 'four 400, then a pause', aside: 4, images: 6, post: reject, pause: true, ok: true },
    { name: 'two zero vectors, then a pause', aside: 2, images: 4, post: zeros, pause: true, ok: true },
    { name: 'four 400 and nothing else', aside: 4, images: 4, post: reject, ok: true },
  ];
  for (const c of cases) {
    const ctx = ctxOf();
    for (let i = 0; i < c.images; i++) putImage(ctx, png(1410 + i, 1420 + i));
    let sent = 0;
    let read = 0;
    const r = await iv.run(ctx, {
      post: function () {
        sent++;
        return c.post();
      },
      readFile: function (file) {
        read++;
        if (c.readError && read > c.aside) throw c.readError;
        return fs.readFileSync(file);
      },
      pauseCheck: function () {
        return !!c.pause && sent >= c.aside;
      },
      duty: 100,
      sleep: async function () {},
    });
    assert.strictEqual(sent, c.aside, c.name);
    assert.strictEqual(r.ok, c.ok, c.name);
    assert.strictEqual(r.refused, 0, c.name);
    if (c.ok) assert.match(String(r.message), /stay pending/, c.name);
    const next = await iv.run(ctx, { post: server().post, duty: 100, sleep: async function () {} });
    assert.strictEqual(next.embedded, c.images, c.name + ': the next run embeds every image');
  }
});

test('R4-K2: an embedding with a value that is not a number is never stored', async function () {
  for (const bad of [null, false, true, '', '1', [], {}]) {
    const ctx = ctxOf();
    putImage(ctx, png(1430, 1440));
    const r = await iv.run(ctx, {
      post: async function () {
        return { embeddings: [[1, bad, 0, 0]] };
      },
      duty: 100,
      sleep: async function () {},
    });
    assert.strictEqual(r.embedded, 0, JSON.stringify(bad));
    assert.strictEqual(iv.listSpaces(ctx).length, 0, JSON.stringify(bad));
  }
});

test('R4-K3: a server that dies in the middle of its answer ends the run', { timeout: 20000 }, async function () {
  const ctx = ctxOf();
  putImage(ctx, png(1450, 1460));
  let seen = 0;
  const srv = http.createServer(function (req, res) {
    req.resume();
    req.on('end', function () {
      seen++;
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': 1000 });
      res.write('{"embeddings":[[1,');
      setTimeout(function () {
        res.destroy();
      }, 20);
    });
  });
  await new Promise(function (r) {
    srv.listen(0, '127.0.0.1', r);
  });
  try {
    const r = await iv.run(ctx, {
      embedUrl: 'http://127.0.0.1:' + srv.address().port + '/api/embed',
      duty: 100,
      sleep: async function () {},
    });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'server');
    assert.strictEqual(r.refused, 0);
    assert.strictEqual(seen, 3, 'a broken answer is tried three times like a lost connection');
  } finally {
    srv.close();
    srv.closeAllConnections();
  }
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

test('R3-K7: a lock from before the last boot is taken over; a live run never loses its lock', async function () {
  const bootMs = Date.now() - os.uptime() * 1000;
  const start = function (at, mtime) {
    const ctx = ctxOf();
    putImage(ctx, png(1210, 1220));
    const lock = lockFileOf(ctx);
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    const body = { pid: process.pid, token: 'foreign' };
    if (at) body.at = new Date(at).toISOString();
    fs.writeFileSync(lock, JSON.stringify(body));
    if (mtime) fs.utimesSync(lock, new Date(mtime), new Date(mtime));
    return iv.run(ctx, { post: server().post, duty: 100, sleep: async function () {} });
  };
  const old = await start(bootMs - 10 * 60 * 1000);
  assert.strictEqual(old.busy, false, 'the process number was reused after a reboot');
  assert.strictEqual(old.embedded, 1);

  const dayAgo = Date.now() - 24 * 3600 * 1000;
  for (const at of [Math.max(bootMs + 1000, dayAgo), Date.now(), null]) {
    const r = await start(at, dayAgo);
    assert.strictEqual(r.busy, true, 'a live owner keeps the lock however long it was silent');
    assert.strictEqual(r.busyPid, process.pid);
    assert.strictEqual(r.requests, 0);
  }
});

test('R3-K7b: a vector file that does not match its rows ends the run; the next run repairs it', async function () {
  const ctx = ctxOf();
  for (let i = 0; i < 3; i++) putImage(ctx, png(1310 + i, 1320 + i));
  const s = server();
  let calls = 0;
  const r = await iv.run(ctx, {
    post: async function (u, body) {
      calls++;
      if (calls === 2) fs.appendFileSync(path.join(spaceOf(ctx).dir, 'vectors.f32'), Buffer.alloc(16, 7));
      return s.post(u, body);
    },
    duty: 100,
    sleep: async function () {},
  });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'write');
  assert.strictEqual(r.embedded, 1);
  const r2 = await iv.run(ctx, { post: s.post, duty: 100, sleep: async function () {} });
  assert.strictEqual(r2.embedded, 2);
  assert.strictEqual(fs.statSync(path.join(spaceOf(ctx).dir, 'vectors.f32')).size, 3 * 16);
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

// ---- FAB-5580: quarantine broken images that keep returning 500 -----------------------------

function setMtime(file, ms) {
  const d = new Date(ms);
  fs.utimesSync(file, d, d);
}

function readQuarantineFile(ctx) {
  return JSON.parse(fs.readFileSync(iv.quarantinePath(ctx), 'utf8'));
}

test('FAB-5580-K1: broken image returning 500 across 2 healthy runs is quarantined and skipped afterwards', async function () {
  const ctx = ctxOf();
  let now = Date.parse('2026-06-01T10:00:00.000Z');
  const good2 = putImage(ctx, png(2001, 2002));
  const good1 = putImage(ctx, png(2003, 2004));
  const bad = putImage(ctx, png(2005, 2006));
  setMtime(good2.file, now - 3000);
  setMtime(good1.file, now - 2000);
  setMtime(bad.file, now - 1000); // newest -> first in queue

  const seen = [];
  const srv = await fakeEmbedServer(function (body) {
    const h = crypto.createHash('sha256').update(Buffer.from(body.input[0].image, 'base64')).digest('hex');
    seen.push(h);
    if (h === bad.hash) return { __status: 500, __json: { error: 'internal error: OSError' } };
    return { embeddings: [vecOf(h)] };
  });

  try {
    // Run 1: bad fails 3 times with 500, probe succeeds on good1 -> strike 1
    const r1 = await iv.run(ctx, {
      embedUrl: srv.url,
      duty: 100,
      sleep: async function () {},
      clock: function () {
        return now;
      },
    });
    assert.strictEqual(r1.ok, false);
    assert.strictEqual(r1.embedded, 1);
    assert.strictEqual(r1.quarantined, 0);
    assert.strictEqual(r1.waiting, 2);
    const q1 = readQuarantineFile(ctx);
    assert.strictEqual(q1.strikes[bad.hash].runs, 1);
    assert.strictEqual(q1.strikes[bad.hash].attempts, 3);
    assert.strictEqual(q1.strikes[bad.hash].reason, 'http-500: internal error: OSError');
    assert.deepStrictEqual(q1.quarantined, {});

    // Run 2: 1 hour later, bad fails 3 times with 500, probe succeeds on good2 -> quarantined!
    now += 3600 * 1000;
    const r2 = await iv.run(ctx, {
      embedUrl: srv.url,
      duty: 100,
      sleep: async function () {},
      clock: function () {
        return now;
      },
    });
    assert.strictEqual(r2.ok, false);
    assert.strictEqual(r2.embedded, 1);
    assert.strictEqual(r2.quarantined, 1);
    assert.strictEqual(r2.refused, 0);
    assert.strictEqual(r2.waiting, 0);
    const q2 = readQuarantineFile(ctx);
    assert.deepStrictEqual(q2.strikes, {});
    assert.strictEqual(q2.quarantined[bad.hash].attempts, 6);
    assert.strictEqual(q2.quarantined[bad.hash].reason, 'http-500: internal error: OSError');
    assert.strictEqual(q2.quarantined[bad.hash].at, new Date(now).toISOString());

    const st = iv.status(ctx);
    assert.strictEqual(st.stored, 3);
    assert.strictEqual(st.embedded, 2);
    assert.strictEqual(st.refused, 0);
    assert.strictEqual(st.quarantined, 1);
    assert.strictEqual(st.waiting, 0);

    // Run 3: 1 hour later, a new image is embedded and bad is skipped; queue is unblocked
    now += 3600 * 1000;
    const good3 = putImage(ctx, png(2007, 2008));
    setMtime(good3.file, now);
    const beforeCalls = seen.length;
    const r3 = await iv.run(ctx, {
      embedUrl: srv.url,
      duty: 100,
      sleep: async function () {},
      clock: function () {
        return now;
      },
    });
    assert.strictEqual(r3.ok, true);
    assert.strictEqual(r3.embedded, 1);
    assert.strictEqual(r3.requests, 1);
    assert.strictEqual(r3.quarantined, 1);
    assert.strictEqual(r3.refused, 0);
    assert.strictEqual(r3.waiting, 0);
    assert.deepStrictEqual(seen.slice(beforeCalls), [good3.hash]);
    assert.ok(fs.existsSync(bad.file), 'quarantined image file is never deleted');
    assert.ok(!rowsOf(spaceOf(ctx)).some((row) => row.hash === bad.hash), 'never counted as embedded');
  } finally {
    await srv.close();
  }
});

test('FAB-5580-K2: healthy probe falls back to an already-embedded image without duplicating rows', async function () {
  const ctx = ctxOf();
  let now = Date.parse('2026-06-02T00:00:00.000Z');
  const good = putImage(ctx, png(2101, 2102));
  setMtime(good.file, now - 2000);
  const post = async function (url, body) {
    const h = crypto.createHash('sha256').update(Buffer.from(body.input[0].image, 'base64')).digest('hex');
    if (h === good.hash) return { embeddings: [vecOf(h)] };
    throw Object.assign(new Error('http 500'), { status: 500, serverError: 'internal error: OSError' });
  };
  const r0 = await iv.run(ctx, {
    post: post,
    duty: 100,
    sleep: async function () {},
    clock: function () {
      return now;
    },
  });
  assert.strictEqual(r0.embedded, 1);

  const bad = putImage(ctx, png(2103, 2104));
  setMtime(bad.file, now - 1000);
  for (let i = 0; i < 2; i++) {
    now += 1000;
    const r = await iv.run(ctx, {
      post: post,
      duty: 100,
      sleep: async function () {},
      clock: function () {
        return now;
      },
    });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.embedded, 0);
    assert.strictEqual(rowsOf(spaceOf(ctx)).length, 1, 'probe never duplicates already-embedded rows');
  }
  const st = iv.status(ctx);
  assert.strictEqual(st.embedded, 1);
  assert.strictEqual(st.quarantined, 1);
  assert.strictEqual(st.waiting, 0);
});

test('FAB-5580-K3: unhealthy server (all 500s, ECONNREFUSED, timeout, 503, empty) quarantines nothing', async function () {
  const now = Date.parse('2026-06-03T00:00:00.000Z');

  // Case A: server returns 500 for every image across 3 runs -> 0 quarantined
  const ctxAll500 = ctxOf();
  putImage(ctxAll500, png(2201, 2202));
  putImage(ctxAll500, png(2203, 2204));
  const all500 = async function () {
    throw Object.assign(new Error('http 500'), { status: 500, serverError: 'model crashed' });
  };
  for (let i = 0; i < 3; i++) {
    const r = await iv.run(ctxAll500, {
      post: all500,
      duty: 100,
      sleep: async function () {},
      clock: function () {
        return now + i * 1000;
      },
    });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.quarantined, 0);
  }
  assert.strictEqual(iv.status(ctxAll500).quarantined, 0);
  assert.strictEqual(iv.status(ctxAll500).waiting, 2);

  // Case B: strike 1 on healthy server, then ECONNREFUSED / timeout / 503 / empty {} -> never quarantined
  const faults = [
    Object.assign(new Error('down'), { code: 'ECONNREFUSED' }),
    Object.assign(new Error('timed out'), { timeout: true }),
    Object.assign(new Error('unavailable'), { status: 503 }),
    null, // empty {} answer
  ];
  for (let i = 0; i < faults.length; i++) {
    const ctx = ctxOf();
    const good = putImage(ctx, png(2210 + i, 2220 + i));
    const bad = putImage(ctx, png(2230 + i, 2240 + i));
    setMtime(good.file, now - 2000);
    setMtime(bad.file, now - 1000);
    // Run 1: healthy server, bad gets strike 1, good embeds
    await iv.run(ctx, {
      post: async function (u, body) {
        const h = crypto.createHash('sha256').update(Buffer.from(body.input[0].image, 'base64')).digest('hex');
        if (h === bad.hash) throw Object.assign(new Error('http 500'), { status: 500 });
        return { embeddings: [vecOf(h)] };
      },
      duty: 100,
      sleep: async function () {},
      clock: function () {
        return now;
      },
    });
    assert.strictEqual(readQuarantineFile(ctx).strikes[bad.hash].runs, 1);

    // Run 2: server fails with non-healthy fault -> must NOT quarantine bad
    const fault = faults[i];
    const r2 = await iv.run(ctx, {
      post: async function () {
        if (!fault) return {};
        throw fault;
      },
      duty: 100,
      sleep: async function () {},
      clock: function () {
        return now + 1000;
      },
    });
    assert.strictEqual(r2.ok, false);
    assert.strictEqual(r2.quarantined, 0);
    assert.strictEqual(iv.status(ctx).quarantined, 0);
    assert.strictEqual(readQuarantineFile(ctx).strikes[bad.hash].runs, 1);
  }
});

test('FAB-5580-K4: daily quarantine retry runs once a day after normal queue; success removes, failure keeps', async function () {
  const ctx = ctxOf();
  const T0 = Date.parse('2026-06-04T00:00:00.000Z');
  const DAY = 24 * 60 * 60 * 1000;
  let now = T0;

  const good = putImage(ctx, png(2301, 2302));
  const q1 = putImage(ctx, png(2303, 2304));
  setMtime(good.file, T0 - 2000);
  setMtime(q1.file, T0 - 1000);

  let mode = 'quarantine-q1';
  const order = [];
  const post = async function (url, body) {
    const h = crypto.createHash('sha256').update(Buffer.from(body.input[0].image, 'base64')).digest('hex');
    order.push(h);
    if (mode === 'down') throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
    if (mode === 'quarantine-q1' && h === q1.hash)
      throw Object.assign(new Error('http 500'), { status: 500, serverError: 'bad-q1' });
    if (mode === 'quarantine-q2' && h === q2.hash)
      throw Object.assign(new Error('http 500'), { status: 500, serverError: 'bad-q2' });
    if (mode === 'fail-q2' && h === q2.hash)
      throw Object.assign(new Error('http 500'), { status: 500, serverError: 'still-broken' });
    return { embeddings: [vecOf(h)] };
  };

  // Quarantine q1 at T0 (good embeds in Run 1, probe uses embedded good in Run 2)
  for (let i = 0; i < 2; i++) {
    now = T0 + i * 1000;
    await iv.run(ctx, { post: post, duty: 100, sleep: async function () {}, clock: () => now });
  }
  assert.ok(readQuarantineFile(ctx).quarantined[q1.hash]);

  // Add and quarantine q2 at T0 + 1h
  now = T0 + 3600 * 1000;
  const q2 = putImage(ctx, png(2305, 2306));
  setMtime(q2.file, now);
  mode = 'quarantine-q2';
  for (let i = 0; i < 2; i++) {
    await iv.run(ctx, { post: post, duty: 100, sleep: async function () {}, clock: () => now });
  }
  assert.strictEqual(iv.status(ctx).quarantined, 2);

  // At T0 + 23h: neither q1 nor q2 is due; normal1 embeds without touching quarantine
  now = T0 + 23 * 3600 * 1000;
  const normal1 = putImage(ctx, png(2307, 2308));
  setMtime(normal1.file, now);
  order.length = 0;
  const r23 = await iv.run(ctx, { post: post, duty: 100, sleep: async function () {}, clock: () => now });
  assert.strictEqual(r23.ok, true);
  assert.deepStrictEqual(order, [normal1.hash]);
  assert.strictEqual(r23.quarantined, 2);

  // At T0 + 24h: q1 is not due yet (it was quarantined at T0 + 1000); at T0 + 24h + 1000ms: q1 IS due, q2 is NOT (23h); normal2 runs FIRST, then q1 succeeds and leaves quarantine
  now = T0 + DAY + 1000;
  const normal2 = putImage(ctx, png(2309, 2310));
  setMtime(normal2.file, now);
  mode = 'fail-q2';
  order.length = 0;
  const r24 = await iv.run(ctx, { post: post, duty: 100, sleep: async function () {}, clock: () => now });
  assert.strictEqual(r24.ok, true);
  assert.deepStrictEqual(order, [normal2.hash, q1.hash]);
  assert.strictEqual(r24.embedded, 2);
  assert.strictEqual(r24.quarantined, 1);
  assert.strictEqual(readQuarantineFile(ctx).quarantined[q1.hash], undefined);
  assert.ok(readQuarantineFile(ctx).quarantined[q2.hash]);

  // At T0 + 25h: q2 is due and fails with 500 -> stays in quarantine, attempts & lastTriedAt updated
  now = T0 + DAY + 3600 * 1000;
  order.length = 0;
  const r25 = await iv.run(ctx, { post: post, duty: 100, sleep: async function () {}, clock: () => now });
  assert.strictEqual(r25.ok, true);
  assert.strictEqual(r25.embedded, 0);
  assert.strictEqual(r25.quarantined, 1);
  assert.deepStrictEqual(order, [q2.hash]);
  const qEntry = readQuarantineFile(ctx).quarantined[q2.hash];
  assert.strictEqual(qEntry.attempts, 7);
  assert.strictEqual(qEntry.lastTriedAt, new Date(now).toISOString());
  assert.strictEqual(qEntry.reason, 'http-500: still-broken');
  assert.ok(fs.existsSync(q2.file));

  // At T0 + 26h (1h later): q2 is NOT retried
  now = T0 + DAY + 2 * 3600 * 1000;
  order.length = 0;
  const r26 = await iv.run(ctx, { post: post, duty: 100, sleep: async function () {}, clock: () => now });
  assert.strictEqual(r26.requests, 0);
  assert.deepStrictEqual(order, []);

  // At T0 + 49h (24h after T0+25h): server is DOWN -> run fails and lastTriedAt is NOT bumped
  now = T0 + 2 * DAY + 3600 * 1000;
  mode = 'down';
  const rDown = await iv.run(ctx, { post: post, duty: 100, sleep: async function () {}, clock: () => now });
  assert.strictEqual(rDown.ok, false);
  assert.strictEqual(
    readQuarantineFile(ctx).quarantined[q2.hash].lastTriedAt,
    new Date(T0 + DAY + 3600 * 1000).toISOString(),
  );

  // 1 minute later: server recovers -> q2 is retried immediately and succeeds
  now += 60 * 1000;
  mode = 'recover';
  const rRec = await iv.run(ctx, { post: post, duty: 100, sleep: async function () {}, clock: () => now });
  assert.strictEqual(rRec.ok, true);
  assert.strictEqual(rRec.embedded, 1);
  assert.strictEqual(rRec.quarantined, 0);
  assert.strictEqual(iv.status(ctx).quarantined, 0);
  assert.strictEqual(iv.status(ctx).embedded, 5);
});

test('FAB-5580-K5: CLI/JSON status, corrupt quarantine, crash leftover, and atomic image writes', async function () {
  const ctx = ctxOf();
  const now = Date.parse('2026-06-05T00:00:00.000Z');
  const good = putImage(ctx, png(2401, 2402));
  const bad = putImage(ctx, png(2403, 2404));
  setMtime(good.file, now - 2000);
  setMtime(bad.file, now - 1000);
  metaWith(ctx, [{ id: 'conv-q', chunks: [{ text: 'img', images: [{ hash: good.hash, mediaType: 'image/png' }] }] }]);

  const srv = await fakeEmbedServer(function (body) {
    const h = crypto.createHash('sha256').update(Buffer.from(body.input[0].image, 'base64')).digest('hex');
    if (h === bad.hash) return { __status: 500, __json: { error: 'internal error: OSError' } };
    return { embeddings: [vecOf(h)] };
  });
  try {
    config.set(ctx, 'conv.imageEmbedUrl', srv.url);
    const cli1 = await runCli(ctx, ['conv', 'index', '--embed-images', '--duty', '100', '--json']);
    assert.strictEqual(cli1.code, 1);
    const cli2 = await runCli(ctx, ['conv', 'index', '--embed-images', '--duty', '100', '--json']);
    assert.strictEqual(cli2.code, 1);
    const rep2 = JSON.parse(cli2.out);
    assert.strictEqual(rep2.quarantined, 1);
    assert.strictEqual(rep2.refused, 0);
    assert.strictEqual(rep2.waiting, 0);

    const stJson = await runCli(ctx, ['conv', 'status', '--json']);
    assert.strictEqual(stJson.code, 0);
    const stObj = JSON.parse(stJson.out);
    assert.strictEqual(stObj.imageVectors.quarantined, 1);
    assert.strictEqual(stObj.imageVectors.refused, 0);
    assert.strictEqual(stObj.imageVectors.waiting, 0);

    const stText = await runCli(ctx, ['conv', 'status']);
    assert.strictEqual(stText.code, 0);
    assert.match(stText.out, /0 refused · 1 quarantined · 0 waiting/);

    const good2 = putImage(ctx, png(2405, 2406));
    setMtime(good2.file, now + 1000);
    const embedText = await runCli(ctx, ['conv', 'index', '--embed-images', '--duty', '100']);
    assert.strictEqual(embedText.code, 0);
    assert.match(embedText.out, /1 quarantined · 0 waiting/);

    // Simulate crash right after embedding bad.hash before quarantine cleanup
    const sp = spaceOf(ctx);
    const nextN = rowsOf(sp).length;
    const row = JSON.stringify({ n: nextN, hash: bad.hash, ext: 'png', at: new Date(now).toISOString() }) + '\n';
    fs.appendFileSync(path.join(sp.dir, 'vectors.f32'), Buffer.alloc(16, 1));
    fs.appendFileSync(path.join(sp.dir, 'rows.jsonl'), row);
    assert.strictEqual(iv.status(ctx).quarantined, 0);
    await iv.run(ctx, { embedUrl: srv.url, duty: 100, sleep: async function () {} });
    assert.strictEqual(readQuarantineFile(ctx).quarantined[bad.hash], undefined);

    // Corrupt quarantine.json never breaks status() or run()
    fs.writeFileSync(iv.quarantinePath(ctx), '{corrupt');
    assert.strictEqual(iv.status(ctx).quarantined, 0);
    const rCorrupt = await iv.run(ctx, { embedUrl: srv.url, duty: 100, sleep: async function () {} });
    assert.strictEqual(rCorrupt.ok, true);
  } finally {
    await srv.close();
  }

  // Atomic writeSidecar and openStore().put() clean up temp files on failure and leave none on success
  const sidecarDir = path.join(ctx.home, 'sidecar');
  const imgBuf = png(2410, 2411);
  const imgHash = images.sha256(imgBuf);
  const map = new Map([[imgHash, { mediaType: 'image/png', data: imgBuf }]]);
  const names = images.writeSidecar(sidecarDir, map);
  assert.strictEqual(names.get(imgHash), imgHash.slice(0, 16) + '.png');
  assert.deepStrictEqual(
    fs.readdirSync(sidecarDir).filter((n) => n.endsWith('.tmp')),
    [],
  );

  const origRename = fs.renameSync;
  fs.renameSync = function () {
    throw Object.assign(new Error('rename blocked'), { code: 'EIO' });
  };
  try {
    assert.throws(function () {
      images.writeSidecar(path.join(ctx.home, 'sidecar-fail'), map);
    }, /rename blocked/);
    assert.deepStrictEqual(fs.readdirSync(path.join(ctx.home, 'sidecar-fail')), []);

    const storeFailDir = path.join(ctx.home, 'store-fail');
    const st = images.openStore(storeFailDir);
    assert.strictEqual(st.put(imgHash, 'image/png', imgBuf), null);
    assert.deepStrictEqual(fs.readdirSync(storeFailDir), []);
  } finally {
    fs.renameSync = origRename;
  }
});

test('FAB-5580-K6: outage starting after an earlier success in the same run quarantines nothing', async function () {
  // Sub-case A: success, then outage of all 500s, over two runs (with pending tail)
  const ctx = ctxOf();
  let now = Date.parse('2026-06-06T00:00:00.000Z');
  const first1 = putImage(ctx, png(2501, 2502));
  const victim = putImage(ctx, png(2503, 2504));
  const tail = putImage(ctx, png(2505, 2506));
  setMtime(first1.file, now - 1000); // newest -> runs first
  setMtime(victim.file, now - 2000);
  setMtime(tail.file, now - 3000);

  let runCalls = 0;
  const outageAfterFirst = async function (url, body) {
    runCalls++;
    if (runCalls === 1) {
      const h = crypto.createHash('sha256').update(Buffer.from(body.input[0].image, 'base64')).digest('hex');
      return { embeddings: [vecOf(h)] };
    }
    throw Object.assign(new Error('http 500'), { status: 500, serverError: 'outage' });
  };

  const r1 = await iv.run(ctx, {
    post: outageAfterFirst,
    duty: 100,
    sleep: async function () {},
    clock: function () {
      return now;
    },
  });
  assert.strictEqual(r1.ok, false);
  assert.strictEqual(r1.embedded, 1);
  assert.strictEqual(r1.quarantined, 0);
  assert.strictEqual(r1.waiting, 2);
  if (fs.existsSync(iv.quarantinePath(ctx))) {
    const q1 = readQuarantineFile(ctx);
    assert.strictEqual(q1.strikes[victim.hash], undefined);
    assert.strictEqual(q1.quarantined[victim.hash], undefined);
  }

  now += 3600 * 1000;
  const first2 = putImage(ctx, png(2507, 2508));
  setMtime(first2.file, now); // newest -> runs first
  runCalls = 0;
  const r2 = await iv.run(ctx, {
    post: outageAfterFirst,
    duty: 100,
    sleep: async function () {},
    clock: function () {
      return now;
    },
  });
  assert.strictEqual(r2.ok, false);
  assert.strictEqual(r2.embedded, 1);
  assert.strictEqual(r2.quarantined, 0);
  assert.strictEqual(r2.waiting, 2);
  assert.strictEqual(iv.status(ctx).quarantined, 0);
  assert.strictEqual(iv.status(ctx).waiting, 2);
  if (fs.existsSync(iv.quarantinePath(ctx))) {
    const q2 = readQuarantineFile(ctx);
    assert.strictEqual(q2.strikes[victim.hash], undefined);
    assert.strictEqual(q2.quarantined[victim.hash], undefined);
  }

  // Sub-case B: success, then outage of all 500s, over two runs (no pending tail; probe falls back to already-embedded)
  const ctx2 = ctxOf();
  const bFirst1 = putImage(ctx2, png(2511, 2512));
  const bVictim = putImage(ctx2, png(2513, 2514));
  setMtime(bFirst1.file, now - 1000);
  setMtime(bVictim.file, now - 2000);

  runCalls = 0;
  const br1 = await iv.run(ctx2, {
    post: outageAfterFirst,
    duty: 100,
    sleep: async function () {},
    clock: function () {
      return now;
    },
  });
  assert.strictEqual(br1.ok, false);
  assert.strictEqual(br1.embedded, 1);
  assert.strictEqual(br1.quarantined, 0);
  if (fs.existsSync(iv.quarantinePath(ctx2))) {
    assert.strictEqual(readQuarantineFile(ctx2).strikes[bVictim.hash], undefined);
  }

  const bFirst2 = putImage(ctx2, png(2515, 2516));
  setMtime(bFirst2.file, now + 1000);
  runCalls = 0;
  const br2 = await iv.run(ctx2, {
    post: outageAfterFirst,
    duty: 100,
    sleep: async function () {},
    clock: function () {
      return now + 1000;
    },
  });
  assert.strictEqual(br2.ok, false);
  assert.strictEqual(br2.embedded, 1);
  assert.strictEqual(br2.quarantined, 0);
  assert.strictEqual(iv.status(ctx2).quarantined, 0);
  assert.strictEqual(iv.status(ctx2).waiting, 1);
  if (fs.existsSync(iv.quarantinePath(ctx2))) {
    const bq2 = readQuarantineFile(ctx2);
    assert.strictEqual(bq2.strikes[bVictim.hash], undefined);
    assert.strictEqual(bq2.quarantined[bVictim.hash], undefined);
  }

  // Sub-case C: success, then one genuinely broken image returns 500 while server stays healthy after the 500
  const ctx3 = ctxOf();
  const good1 = putImage(ctx3, png(2521, 2522));
  const bad = putImage(ctx3, png(2523, 2524));
  setMtime(good1.file, now - 1000);
  setMtime(bad.file, now - 2000);
  const onlyBad500 = async function (url, body) {
    const h = crypto.createHash('sha256').update(Buffer.from(body.input[0].image, 'base64')).digest('hex');
    if (h === bad.hash)
      throw Object.assign(new Error('http 500'), { status: 500, serverError: 'internal error: OSError' });
    return { embeddings: [vecOf(h)] };
  };

  const cr1 = await iv.run(ctx3, {
    post: onlyBad500,
    duty: 100,
    sleep: async function () {},
    clock: function () {
      return now;
    },
  });
  assert.strictEqual(cr1.ok, false);
  assert.strictEqual(cr1.embedded, 1);
  assert.strictEqual(readQuarantineFile(ctx3).strikes[bad.hash].runs, 1);
  assert.strictEqual(rowsOf(spaceOf(ctx3)).length, 1);

  now += 1000;
  const cr2 = await iv.run(ctx3, {
    post: onlyBad500,
    duty: 100,
    sleep: async function () {},
    clock: function () {
      return now;
    },
  });
  assert.strictEqual(cr2.ok, false);
  assert.strictEqual(cr2.quarantined, 1);
  assert.strictEqual(iv.status(ctx3).quarantined, 1);
  assert.strictEqual(rowsOf(spaceOf(ctx3)).length, 1);
});
