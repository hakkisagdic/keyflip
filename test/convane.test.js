// Core ML (ANE) transport URL, same-space verification, sharded embedding, raw-layer rescrub
// yield, repeatable --hold-file pause/resume, and conv status live shard reporting (FAB-3820).
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import http from 'http';
import path from 'path';
import crypto from 'crypto';
import cp from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx, assertPrivateMode, slow } from './helpers.js';
import * as config from '../src/config.js';
import * as convindex from '../src/convindex.js';
import * as embed from '../src/embed.js';
import * as ledger from '../src/ledger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');
const DIM = 8;

function ctxFor() {
  const ctx = makeCtx();
  ctx.env = {};
  return ctx;
}

function writeClaude(ctx, id, lines) {
  const dir = path.join(ctx.home, '.claude', 'projects', '-work-ane');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, id + '.jsonl');
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}

function seedSources(ctx, count, withToolCalls) {
  for (let i = 0; i < count; i++) {
    const sid = 'aaaaaaaa-0000-4000-8000-' + String(i).padStart(12, '0');
    const rows = [
      {
        type: 'user',
        timestamp: '2026-05-01T10:' + String(i % 60).padStart(2, '0') + ':00.000Z',
        cwd: '/work/ane',
        sessionId: sid,
        message: { role: 'user', content: 'Question number ' + i + ' about shard ' + (i % 4) },
      },
      {
        type: 'assistant',
        timestamp: '2026-05-01T10:' + String(i % 60).padStart(2, '0') + ':05.000Z',
        sessionId: sid,
        message: {
          role: 'assistant',
          content: withToolCalls
            ? [
                { type: 'text', text: 'Checking output ' + i + '.' },
                { type: 'tool_use', id: 'toolu_' + i, name: 'Bash', input: { command: 'echo item-' + i } },
              ]
            : 'Answer number ' + i + ' with enough unique text token_' + i + '.',
        },
      },
    ];
    if (withToolCalls) {
      rows.push({
        type: 'user',
        timestamp: '2026-05-01T10:' + String(i % 60).padStart(2, '0') + ':06.000Z',
        sessionId: sid,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_' + i, content: 'raw tool result ' + i }],
        },
      });
      rows.push({
        type: 'assistant',
        timestamp: '2026-05-01T10:' + String(i % 60).padStart(2, '0') + ':07.000Z',
        sessionId: sid,
        message: { role: 'assistant', content: [{ type: 'text', text: 'Done item ' + i }] },
      });
    }
    writeClaude(ctx, sid, rows);
  }
}

function unitVec(text, dims) {
  const d = dims || DIM;
  const h = crypto.createHash('sha256').update(String(text)).digest();
  const v = new Array(d);
  let norm = 0;
  for (let i = 0; i < d; i++) {
    const val = (h[i % h.length] - 128) / 97;
    v[i] = val;
    norm += val * val;
  }
  const s = Math.sqrt(norm) || 1;
  for (let i = 0; i < d; i++) v[i] /= s;
  return v;
}

function rotatedVec(text, dims) {
  const v = unitVec(text, dims);
  const first = v[0];
  v[0] = v[1];
  v[1] = -first;
  return v;
}

function vecWithCosine(base, cos) {
  const d = base.length;
  const e = new Array(d).fill(0);
  e[Math.abs(base[0]) < 0.9 ? 0 : 1] = 1;
  let dot = 0;
  for (let i = 0; i < d; i++) dot += e[i] * base[i];
  const perp = new Array(d);
  let pNorm = 0;
  for (let i = 0; i < d; i++) {
    perp[i] = e[i] - dot * base[i];
    pNorm += perp[i] * perp[i];
  }
  const s = Math.sqrt(pNorm) || 1;
  for (let i = 0; i < d; i++) perp[i] /= s;
  const sin = Math.sqrt(Math.max(0, 1 - cos * cos));
  const out = new Array(d);
  for (let i = 0; i < d; i++) out[i] = cos * base[i] + sin * perp[i];
  return out;
}

function closedPortUrl() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close((err) => {
        if (err) reject(err);
        else resolve('http://127.0.0.1:' + addr.port + '/api/embed');
      });
    });
  });
}

function makeStubServer(transformFn) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      if (req.url !== '/api/embed' || req.method !== 'POST') {
        res.statusCode = 404;
        res.end('{}');
        return;
      }
      const body = JSON.parse(raw || '{}');
      seen.push(body);
      Promise.resolve(transformFn ? transformFn(body, seen) : body.input.map((t) => unitVec(t)))
        .then((embeddings) => {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ model: body.model, embeddings: embeddings }));
        })
        .catch((err) => {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: (err && err.message) || String(err) }));
        });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: 'http://127.0.0.1:' + addr.port + '/api/embed',
        seen: seen,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function fastOpts(extra) {
  return Object.assign(
    {
      embedPauseMs: 0,
      maxLoadFactor: 0,
      minUptimeMin: 0,
      embedGateCmd: '',
      embedCheckpointSources: 1,
      embedCheckpointSec: 1,
    },
    extra || {},
  );
}

function runCli(ctx, args, extraEnv) {
  const env = Object.assign({}, process.env, {
    HOME: ctx.home,
    KEYFLIP_CONFIG_DIR: ctx.configDir,
    KEYFLIP_DIR: ctx.configDir,
    KEYFLIP_VCS: 'off',
  });
  delete env.KEYFLIP_EMBED_URL;
  delete env.KEYFLIP_EMBED_MODEL;
  if (extraEnv) Object.assign(env, extraEnv);
  return cp.spawnSync(process.execPath, [BIN].concat(args), { env: env, encoding: 'utf8' });
}

function runCliAsync(ctx, args, extraEnv) {
  const env = Object.assign({}, process.env, {
    HOME: ctx.home,
    KEYFLIP_CONFIG_DIR: ctx.configDir,
    KEYFLIP_DIR: ctx.configDir,
    KEYFLIP_VCS: 'off',
  });
  delete env.KEYFLIP_EMBED_URL;
  delete env.KEYFLIP_EMBED_MODEL;
  if (extraEnv) Object.assign(env, extraEnv);
  return new Promise((resolve, reject) => {
    const child = cp.spawn(process.execPath, [BIN].concat(args), {
      env: env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d) => (stderr += d.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => resolve({ status: code, stdout: stdout, stderr: stderr }));
  });
}

async function mcpSession(ctx, calls) {
  const env = Object.assign({}, process.env, {
    HOME: ctx.home,
    KEYFLIP_CONFIG_DIR: ctx.configDir,
    KEYFLIP_DIR: ctx.configDir,
    KEYFLIP_VCS: 'off',
  });
  delete env.KEYFLIP_EMBED_URL;
  delete env.KEYFLIP_EMBED_MODEL;
  const child = cp.spawn(process.execPath, [BIN, 'mcp'], { env: env, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = [];
  let buf = '';
  const done = new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) lines.push(JSON.parse(line));
      }
      if (lines.length >= calls.length + 1) child.stdin.end();
    });
    child.on('error', reject);
    child.on('close', () => resolve());
  });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} }) + '\n');
  for (const c of calls) child.stdin.write(JSON.stringify(c) + '\n');
  await done;
  return lines;
}

test('FAB-3820: --embed-url keeps the space hash and meta.embedding identical (main legacy, main space, and raw)', async function () {
  const spaceUrl = 'http://127.0.0.1:11434/api/embed';
  const transportUrl = 'http://127.0.0.1:11435/api/embed';

  // 1) Legacy main store
  const ctx1 = ctxFor();
  seedSources(ctx1, 3, true);
  config.set(ctx1, 'conv.embedUrl', spaceUrl);
  await convindex.build(ctx1, fastOpts({ embed: false }));

  const seenSpace = [];
  const seenTransport = [];
  const post = async (url, body) => {
    if (url === spaceUrl) seenSpace.push(body);
    else if (url === transportUrl) seenTransport.push(body);
    else throw new Error('unexpected url: ' + url);
    return { model: body.model, embeddings: body.input.map((t) => unitVec(t)) };
  };

  const expectedSpace = convindex.buildSpaceOf(ctx1, {});
  const r1 = await convindex.build(ctx1, fastOpts({ embedOnly: true, embedUrl: transportUrl, post: post }));
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r1.embedded, 3);
  assert.strictEqual(r1.embedding.space, expectedSpace.hash);
  assert.strictEqual(r1.embedding.sameSpaceCheck.ok, true);
  assert.ok(r1.embedding.sameSpaceCheck.minCosine >= 0.9999);
  assert.strictEqual(seenSpace.length, 1, 'space URL only receives the preflight sample');
  assert.ok(seenTransport.length >= 2, 'transport URL receives preflight + actual batches');

  const meta1 = convindex.readMeta(ctx1);
  assert.strictEqual(meta1.embedding.space, expectedSpace.hash);
  assert.strictEqual(meta1.embedding.url, spaceUrl, 'meta.embedding.url keeps configured space URL');
  assert.strictEqual(meta1.embedding.host, '127.0.0.1:11434');

  // 2) Non-legacy space store (existing legacy space differs)
  const ctx2 = ctxFor();
  seedSources(ctx2, 2, false);
  config.set(ctx2, 'conv.embedUrl', 'http://127.0.0.1:11430/api/embed');
  await convindex.build(
    ctx2,
    fastOpts({ embed: true, post: async (u, b) => ({ model: b.model, embeddings: b.input.map((t) => unitVec(t)) }) }),
  );
  config.set(ctx2, 'conv.embedUrl', spaceUrl);
  const expectedSpace2 = convindex.buildSpaceOf(ctx2, {});
  const r2 = await convindex.build(ctx2, fastOpts({ embedOnly: true, embedUrl: transportUrl, post: post }));
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.embedding.isLegacy, false);
  assert.strictEqual(r2.embedding.space, expectedSpace2.hash);
  const spDoc = convindex.readSpaceVec(ctx2, expectedSpace2.hash);
  assert.ok(spDoc);
  assert.strictEqual(spDoc.url, spaceUrl);
  assert.strictEqual(Object.keys(spDoc.rows).length, 2);

  // 3) Raw layer (--embed-raw --embed-url)
  const rRaw = await convindex.embedRaw(ctx1, fastOpts({ embedUrl: transportUrl, post: post, duty: 100 }));
  assert.strictEqual(rRaw.ok, true, rRaw.error);
  assert.strictEqual(rRaw.complete, true);
  assert.strictEqual(rRaw.space, expectedSpace.hash);
  assert.strictEqual(rRaw.sameSpaceCheck.ok, true);
  const rmeta = convindex.readMeta(convindex.rawCtx(ctx1));
  assert.strictEqual(rmeta.embedding.space, expectedSpace.hash);
  assert.strictEqual(rmeta.embedding.url, spaceUrl);
});

test('FAB-3820: same-space check refuses rotated vectors, dim mismatch, and unreachable space URL with zero writes', async function () {
  const spaceUrl = 'http://127.0.0.1:11434/api/embed';
  const transportUrl = 'http://127.0.0.1:11435/api/embed';

  // Rotated vectors (cosine < 0.9999) on --embed-only
  const ctxRot = ctxFor();
  seedSources(ctxRot, 2, true);
  config.set(ctxRot, 'conv.embedUrl', spaceUrl);
  await convindex.build(ctxRot, fastOpts({ embed: false }));

  const rotPost = async (url, body) => ({
    model: body.model,
    embeddings: body.input.map((t) => (url === transportUrl ? rotatedVec(t) : unitVec(t))),
  });
  const rRot = await convindex.build(ctxRot, fastOpts({ embedOnly: true, embedUrl: transportUrl, post: rotPost }));
  assert.strictEqual(rRot.ok, false);
  assert.strictEqual(rRot.embedded, 0);
  assert.strictEqual(rRot.embedding.sameSpaceCheck.ok, false);
  assert.strictEqual(rRot.embedding.sameSpaceCheck.reason, 'cosine-too-low');
  assert.strictEqual(fs.existsSync(path.join(convindex.dirOf(ctxRot), 'vectors')), false, 'no vectors written');
  assert.strictEqual(convindex.readMeta(ctxRot).embedding, null, 'meta.embedding stays null');

  // Dimension mismatch on --embed-only
  const dimPost = async (url, body) => ({
    model: body.model,
    embeddings: body.input.map((t) => (url === transportUrl ? unitVec(t, 4) : unitVec(t, 8))),
  });
  const rDim = await convindex.build(ctxRot, fastOpts({ embedOnly: true, embedUrl: transportUrl, post: dimPost }));
  assert.strictEqual(rDim.ok, false);
  assert.strictEqual(rDim.embedding.sameSpaceCheck.reason, 'dim-mismatch');
  assert.strictEqual(fs.existsSync(path.join(convindex.dirOf(ctxRot), 'vectors')), false);

  // Unreachable space URL on --embed-only (never skips silently)
  const unreachPost = async (url, body) => {
    if (url === spaceUrl) throw new Error('ECONNREFUSED');
    return { model: body.model, embeddings: body.input.map((t) => unitVec(t)) };
  };
  const rUnreach = await convindex.build(
    ctxRot,
    fastOpts({ embedOnly: true, embedUrl: transportUrl, post: unreachPost }),
  );
  assert.strictEqual(rUnreach.ok, false);
  assert.strictEqual(rUnreach.embedding.sameSpaceCheck.reason, 'space-unreachable');
  assert.strictEqual(fs.existsSync(path.join(convindex.dirOf(ctxRot), 'vectors')), false);

  // Rotated vectors and unreachable space URL on --embed-raw
  const rRawRot = await convindex.embedRaw(
    ctxRot,
    fastOpts({ alongsideMain: true, embedUrl: transportUrl, post: rotPost, duty: 100 }),
  );
  assert.strictEqual(rRawRot.ok, false);
  assert.strictEqual(rRawRot.embeddedChunks, 0);
  assert.strictEqual(rRawRot.sameSpaceCheck.reason, 'cosine-too-low');
  assert.strictEqual(
    fs.existsSync(path.join(convindex.dirOf(convindex.rawCtx(ctxRot)), 'vectors')),
    false,
    'no raw vectors written',
  );

  const rRawUnreach = await convindex.embedRaw(
    ctxRot,
    fastOpts({ alongsideMain: true, embedUrl: transportUrl, post: unreachPost, duty: 100 }),
  );
  assert.strictEqual(rRawUnreach.ok, false);
  assert.strictEqual(rRawUnreach.sameSpaceCheck.reason, 'space-unreachable');
  assert.strictEqual(fs.existsSync(path.join(convindex.dirOf(convindex.rawCtx(ctxRot)), 'vectors')), false);
});

test('FAB-3820: --shard k/n validation and disjoint complete partitioning', function () {
  for (const bad of ['0/2', '3/2', '1/17', 'abc', '1/0', '-1/2', '1']) {
    assert.throws(() => convindex.parseShard(bad), /invalid --shard/);
  }
  assert.deepStrictEqual(convindex.parseShard('1/1'), { k: 1, n: 1, label: '1/1' });
  assert.deepStrictEqual(convindex.parseShard('16/16'), { k: 16, n: 16, label: '16/16' });

  const ids = Array.from({ length: 200 }, (_, i) => 'conv-src-' + i + '-' + i * 17);
  for (const n of [2, 3, 5]) {
    const seen = new Map();
    for (let k = 1; k <= n; k++) {
      const sh = convindex.parseShard(k + '/' + n);
      for (const id of ids) {
        if (convindex.sourceInShard(id, sh)) {
          assert.strictEqual(seen.has(id), false, id + ' appeared in more than one shard for n=' + n);
          seen.set(id, k);
        }
      }
    }
    assert.strictEqual(seen.size, ids.length, 'shards cover 100% of sources for n=' + n);
  }
});

test('FAB-3820: lock rules between unsharded, shard k/n, mismatched n, and stale locks (main and raw)', function () {
  const ctx = ctxFor();
  const rctx = convindex.rawCtx(ctx);
  fs.mkdirSync(convindex.dirOf(ctx), { recursive: true });
  fs.mkdirSync(convindex.dirOf(rctx), { recursive: true });

  // Use external live pid (process.ppid) for cross-process conflict tests.
  const extPid = process.ppid;

  // 1) Unsharded live lock blocks shard 1/2
  const unshardedLock = convindex.acquireEmbedLock(ctx, { pid: extPid, startedAt: new Date().toISOString() });
  assert.strictEqual(unshardedLock.acquired, true);
  const shardBlocked = convindex.acquireEmbedLock(
    ctx,
    { pid: process.pid, startedAt: new Date().toISOString() },
    '1/2',
  );
  assert.strictEqual(shardBlocked.acquired, false);
  assert.strictEqual(shardBlocked.reason, 'unsharded-running');

  // Reclaim via manual removal of lock file for next test case.
  fs.writeFileSync(
    convindex.embedLockPath(ctx),
    JSON.stringify({ pid: 9999999, startedAt: new Date().toISOString(), token: 'dead' }),
  );

  // 2) Stale unsharded lock is reclaimed by shard 1/2
  const s12 = convindex.acquireEmbedLock(ctx, { pid: extPid, startedAt: new Date().toISOString() }, '1/2');
  assert.strictEqual(s12.acquired, true);
  assert.strictEqual(fs.existsSync(convindex.embedLockPath(ctx)), false, 'stale unsharded lock reclaimed');

  // 3) Same n, different k (2/2) succeeds alongside live 1/2
  const s22 = convindex.acquireEmbedLock(ctx, { pid: process.pid, startedAt: new Date().toISOString() }, '2/2');
  assert.strictEqual(s22.acquired, true);

  // 4) Unsharded refuses while shard is live
  const unBlocked = convindex.acquireEmbedLock(ctx, { pid: process.pid, startedAt: new Date().toISOString() });
  assert.strictEqual(unBlocked.acquired, false);
  assert.strictEqual(unBlocked.reason, 'shard-running');

  // 5) Different n (1/3) refuses while n=2 shard is live
  const diffNBlocked = convindex.acquireEmbedLock(
    ctx,
    { pid: process.pid, startedAt: new Date().toISOString() },
    '1/3',
  );
  assert.strictEqual(diffNBlocked.acquired, false);
  assert.strictEqual(diffNBlocked.reason, 'shard-n-mismatch');

  // 6) Raw layer follows the exact same rules
  const rawS12 = convindex.acquireEmbedLock(rctx, { pid: extPid, startedAt: new Date().toISOString() }, '1/2');
  assert.strictEqual(rawS12.acquired, true);
  const rawS22 = convindex.acquireEmbedLock(rctx, { pid: process.pid, startedAt: new Date().toISOString() }, '2/2');
  assert.strictEqual(rawS22.acquired, true);
  const rawDiffN = convindex.acquireEmbedLock(rctx, { pid: process.pid, startedAt: new Date().toISOString() }, '1/3');
  assert.strictEqual(rawDiffN.acquired, false);
  assert.strictEqual(rawDiffN.reason, 'shard-n-mismatch');
  const rawUnsharded = convindex.acquireEmbedLock(rctx, { pid: process.pid, startedAt: new Date().toISOString() });
  assert.strictEqual(rawUnsharded.acquired, false);
  assert.strictEqual(rawUnsharded.reason, 'shard-running');
});

test('FAB-3820: concurrent shard runs with frequent checkpoints lose no meta.json or vec.json updates (main, space, raw, and two spawned processes)', async function () {
  // A) Main legacy meta.json: two concurrent in-process shard promises with 1-source checkpointing
  const ctx = ctxFor();
  seedSources(ctx, 12, false);
  await convindex.build(ctx, fastOpts({ embed: false }));

  const embeddedById = new Map();
  const delayedPost = async (_url, body) => {
    await new Promise((r) => setTimeout(r, 15 * slow()));
    for (const txt of body.input) embeddedById.set(txt, (embeddedById.get(txt) || 0) + 1);
    return { model: body.model, embeddings: body.input.map((t) => unitVec(t)) };
  };

  const [r1, r2] = await Promise.all([
    convindex.build(ctx, fastOpts({ embedOnly: true, shard: '1/2', post: delayedPost })),
    convindex.build(ctx, fastOpts({ embedOnly: true, shard: '2/2', post: delayedPost })),
  ]);
  assert.strictEqual(r1.ok, true, JSON.stringify(r1.errors));
  assert.strictEqual(r2.ok, true, JSON.stringify(r2.errors));
  assert.strictEqual(r1.embedded + r2.embedded, 12);

  const meta = convindex.readMeta(ctx);
  for (const id of Object.keys(meta.sources)) {
    assert.ok(meta.sources[id].vec && meta.sources[id].vec.count > 0, 'legacy vec recorded for ' + id);
  }
  for (const [txt, hits] of embeddedById.entries()) {
    assert.strictEqual(hits, 1, 'chunk embedded exactly once: ' + txt.slice(0, 30));
  }

  // B) Two real spawned CLI processes running concurrently against local HTTP stub servers
  const ctxProc = ctxFor();
  seedSources(ctxProc, 12, false);
  const srvSpace = await makeStubServer(async (body) => {
    await new Promise((r) => setTimeout(r, 10 * slow()));
    return body.input.map((t) => unitVec(t));
  });
  const srvTransport = await makeStubServer(async (body) => {
    await new Promise((r) => setTimeout(r, 10 * slow()));
    return body.input.map((t) => unitVec(t));
  });
  try {
    config.set(ctxProc, 'conv.embedUrl', srvSpace.url);
    config.set(ctxProc, 'conv.embedCheckpointSources', 1);
    config.set(ctxProc, 'conv.embedCheckpointSec', 1);
    config.set(ctxProc, 'conv.maxLoadFactor', 0);
    config.set(ctxProc, 'conv.minUptimeMin', 0);
    const init = runCli(ctxProc, ['conv', 'index', '--no-embed', '--json']);
    assert.strictEqual(init.status, 0, init.stderr);

    const [p1, p2] = await Promise.all([
      runCliAsync(ctxProc, ['conv', 'index', '--embed-only', '--shard', '1/2', '--embed-batch', '2', '--json']),
      runCliAsync(ctxProc, [
        'conv',
        'index',
        '--embed-only',
        '--shard',
        '2/2',
        '--embed-url',
        srvTransport.url,
        '--embed-batch',
        '2',
        '--json',
      ]),
    ]);
    assert.strictEqual(p1.status, 0, p1.stderr);
    assert.strictEqual(p2.status, 0, p2.stderr);
    const j1 = JSON.parse(p1.stdout);
    const j2 = JSON.parse(p2.stdout);
    assert.strictEqual(j1.ok, true);
    assert.strictEqual(j2.ok, true);
    assert.strictEqual(j1.embedded + j2.embedded, 12);
    const stProc = convindex.status(ctxProc);
    assert.strictEqual(stProc.vectorSources, 12);
    assert.strictEqual(stProc.pendingSources, 0);
  } finally {
    await srvSpace.close();
    await srvTransport.close();
  }

  // C) Non-legacy space store (spaces/<hash>/vec.json) concurrent shards
  const ctxSpace = ctxFor();
  seedSources(ctxSpace, 10, false);
  config.set(ctxSpace, 'conv.embedUrl', 'http://127.0.0.1:11430/api/embed');
  await convindex.build(
    ctxSpace,
    fastOpts({
      embed: true,
      maxEmbedSources: 1,
      post: async (u, b) => ({ model: b.model, embeddings: b.input.map((t) => unitVec(t)) }),
    }),
  );
  config.set(ctxSpace, 'conv.embedUrl', 'http://127.0.0.1:11434/api/embed');
  const targetSpace = convindex.buildSpaceOf(ctxSpace, {});
  const [sr1, sr2] = await Promise.all([
    convindex.build(ctxSpace, fastOpts({ embedOnly: true, shard: '1/2', post: delayedPost })),
    convindex.build(ctxSpace, fastOpts({ embedOnly: true, shard: '2/2', post: delayedPost })),
  ]);
  assert.strictEqual(sr1.ok, true);
  assert.strictEqual(sr2.ok, true);
  assert.strictEqual(sr1.embedded + sr2.embedded, 10);
  const vecDoc = convindex.readSpaceVec(ctxSpace, targetSpace.hash);
  assert.strictEqual(Object.keys(vecDoc.rows).length, 10);

  // D) Raw layer concurrent shards (--embed-raw --shard 1/2 and 2/2)
  const ctxRaw = ctxFor();
  seedSources(ctxRaw, 10, true);
  await convindex.build(ctxRaw, fastOpts({ embed: false }));
  const rawSeen = new Map();
  const rawPost = async (_url, body) => {
    await new Promise((r) => setTimeout(r, 15 * slow()));
    for (const txt of body.input) rawSeen.set(txt, (rawSeen.get(txt) || 0) + 1);
    return { model: body.model, embeddings: body.input.map((t) => unitVec(t)) };
  };
  const [rr1, rr2] = await Promise.all([
    convindex.embedRaw(
      ctxRaw,
      fastOpts({ alongsideMain: true, shard: '1/2', duty: 100, embedBatch: 2, post: rawPost }),
    ),
    convindex.embedRaw(
      ctxRaw,
      fastOpts({ alongsideMain: true, shard: '2/2', duty: 100, embedBatch: 2, post: rawPost }),
    ),
  ]);
  assert.strictEqual(rr1.ok, true, rr1.error);
  assert.strictEqual(rr2.ok, true, rr2.error);
  assert.strictEqual(rr1.complete, true);
  assert.strictEqual(rr2.complete, true);
  const rawMeta = convindex.readMeta(convindex.rawCtx(ctxRaw));
  for (const id of Object.keys(rawMeta.sources)) {
    const row = rawMeta.sources[id];
    assert.ok(row.vec && row.vec.count === row.chunks, 'raw vec recorded for ' + id);
  }
  assert.strictEqual(convindex.status(ctxRaw).raw.embedding.pendingChunks, 0);
  for (const [txt, hits] of rawSeen.entries()) {
    assert.strictEqual(hits, 1, 'raw chunk embedded once: ' + txt.slice(0, 30));
  }
});

test('FAB-3820: raw-layer shard yields to rescrub / raw build.lock and waits until released before writing', async function () {
  const ctx = ctxFor();
  seedSources(ctx, 4, true);
  await convindex.build(ctx, fastOpts({ embed: false }));

  const rctx = convindex.rawCtx(ctx);
  const lockFile = path.join(convindex.dirOf(rctx), 'build.lock');
  const rawVecDir = path.join(convindex.dirOf(rctx), 'vectors');

  // External process holds raw/build.lock (like rescrub) for 500ms*slow().
  const holdMs = 500 * slow();
  const holder = cp.spawn(
    process.execPath,
    [
      '-e',
      "const fs=require('fs');const f=process.argv[1];const ms=Number(process.argv[2]);" +
        "fs.writeFileSync(f,JSON.stringify({pid:process.pid,startedAt:new Date().toISOString(),token:'rescrub-tok'}));" +
        'setTimeout(()=>{fs.rmSync(f,{force:true});process.exit(0);},ms);',
      lockFile,
      String(holdMs),
    ],
    { stdio: 'ignore' },
  );
  const gone = new Promise((resolve) => holder.on('close', resolve));
  const deadline = Date.now() + 5000 * slow();
  while (!fs.existsSync(lockFile) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(fs.existsSync(lockFile), 'rescrub holder acquired raw/build.lock');

  let firstCallAt = 0;
  const post = async (_url, body) => {
    if (!firstCallAt) firstCallAt = Date.now();
    return { model: body.model, embeddings: body.input.map((t) => unitVec(t)) };
  };

  const shardPromise = convindex.embedRaw(
    ctx,
    fastOpts({
      alongsideMain: true,
      shard: '1/2',
      duty: 100,
      lockRetryMs: 40,
      post: post,
    }),
  );

  // Mid-hold check: zero requests sent and zero vectors written while raw/build.lock is held.
  await new Promise((r) => setTimeout(r, Math.min(200 * slow(), holdMs / 2)));
  assert.strictEqual(firstCallAt, 0, 'no embed request sent while rescrub holds raw/build.lock');
  assert.strictEqual(fs.existsSync(rawVecDir), false, 'no raw vector dir created while raw/build.lock is held');

  await gone;
  const res = await shardPromise;
  assert.strictEqual(res.ok, true, res.error);
  assert.strictEqual(res.complete, true);
  assert.ok(res.lockWaits >= 1, 'shard recorded lockWaits while waiting for rescrub');
  assert.ok(firstCallAt > 0);

  // Reverse direction: rescrub/buildRaw (via acquireRawLock with waitEmbedMs) waits for an active raw shard slice to yield.
  const ctxRev = ctxFor();
  seedSources(ctxRev, 2, true);
  await convindex.build(ctxRev, fastOpts({ embed: false }));
  const rctxRev = convindex.rawCtx(ctxRev);
  const sliceLockFile = path.join(convindex.dirOf(rctxRev), 'build.shard-1of2.lock');
  const revHoldMs = 400 * slow();
  const sliceHolder = cp.spawn(
    process.execPath,
    [
      '-e',
      "const fs=require('fs');const f=process.argv[1];const ms=Number(process.argv[2]);" +
        "fs.writeFileSync(f,JSON.stringify({pid:process.pid,startedAt:new Date().toISOString(),token:'slice-tok',purpose:'embed-raw',shard:'1/2'}));" +
        'setTimeout(()=>{fs.rmSync(f,{force:true});process.exit(0);},ms);',
      sliceLockFile,
      String(revHoldMs),
    ],
    { stdio: 'ignore' },
  );
  const sliceGone = new Promise((resolve) => sliceHolder.on('close', resolve));
  const dl2 = Date.now() + 5000 * slow();
  while (!fs.existsSync(sliceLockFile) && Date.now() < dl2) await new Promise((r) => setTimeout(r, 15));
  assert.ok(fs.existsSync(sliceLockFile), 'raw shard slice lock exists');

  const rescrubRes = await convindex.rescrub(ctxRev, { dryRun: false });
  await sliceGone;
  assert.strictEqual(rescrubRes.ok, true, JSON.stringify(rescrubRes.errors));
  assert.strictEqual(fs.existsSync(sliceLockFile), false);
});

test('FAB-3820: --hold-file (repeatable) pauses and resumes --embed-only and --embed-raw', async function () {
  const ctx = ctxFor();
  seedSources(ctx, 4, true);
  await convindex.build(ctx, fastOpts({ embed: false }));

  const holdA = path.join(ctx.home, 'hold-a.flag');
  const holdB = path.join(ctx.home, 'hold-b.flag');
  fs.writeFileSync(holdB, 'pause\n');

  let calls = 0;
  const post = async (_url, body) => {
    calls++;
    return { model: body.model, embeddings: body.input.map((t) => unitVec(t)) };
  };

  // Pre-existing 2nd hold file pauses immediately before any request.
  const p1 = await convindex.build(ctx, fastOpts({ embedOnly: true, holdFiles: [holdA, holdB], post: post }));
  assert.strictEqual(p1.ok, true);
  assert.strictEqual(p1.embedding.paused, true);
  assert.strictEqual(p1.embedding.holdFile, holdB);
  assert.strictEqual(calls, 0);

  fs.rmSync(holdB, { force: true });

  // Mid-run hold file pauses after 1 source, commits progress, then resumes on removal.
  let sourcesSeen = 0;
  const midPost = async (_url, body) => {
    sourcesSeen++;
    if (sourcesSeen === 1) fs.writeFileSync(holdA, 'mid\n');
    return { model: body.model, embeddings: body.input.map((t) => unitVec(t)) };
  };
  const p2 = await convindex.build(ctx, fastOpts({ embedOnly: true, holdFiles: [holdA, holdB], post: midPost }));
  assert.strictEqual(p2.ok, true);
  assert.strictEqual(p2.embedded, 1);
  assert.strictEqual(p2.embedding.paused, true);
  assert.strictEqual(p2.embedding.holdFile, holdA);

  fs.rmSync(holdA, { force: true });
  const p3 = await convindex.build(ctx, fastOpts({ embedOnly: true, holdFiles: [holdA, holdB], post: post }));
  assert.strictEqual(p3.ok, true);
  assert.strictEqual(p3.embedded, 3, 'only remaining 3 sources embedded on resume');

  // Raw layer repeatable --hold-file pause and resume.
  fs.writeFileSync(holdB, 'raw-hold\n');
  const rPaused = await convindex.embedRaw(ctx, fastOpts({ holdFiles: [holdA, holdB], post: post, duty: 100 }));
  assert.strictEqual(rPaused.paused, true);
  assert.strictEqual(rPaused.holdFile, holdB);
  assert.strictEqual(rPaused.embeddedChunks, 0);

  fs.rmSync(holdB, { force: true });
  const rDone = await convindex.embedRaw(ctx, fastOpts({ holdFiles: [holdA, holdB], post: post, duty: 100 }));
  assert.strictEqual(rDone.complete, true);
});

test('FAB-3820: conv status (API, CLI text/json, MCP) displays live shard runs read-only', async function () {
  const ctx = ctxFor();
  seedSources(ctx, 4, true);
  await convindex.build(ctx, fastOpts({ embed: false }));

  const rctx = convindex.rawCtx(ctx);
  const extPid = process.ppid;
  convindex.acquireEmbedLock(
    ctx,
    { pid: extPid, startedAt: new Date().toISOString(), model: 'bge-m3', space: 'abc', done: 1, total: 2 },
    '1/2',
  );
  convindex.acquireEmbedLock(
    ctx,
    { pid: extPid, startedAt: new Date().toISOString(), model: 'bge-m3', space: 'abc', done: 2, total: 2 },
    '2/2',
  );
  convindex.acquireEmbedLock(
    rctx,
    {
      pid: extPid,
      startedAt: new Date().toISOString(),
      purpose: 'embed-raw',
      model: 'bge-m3',
      space: 'abc',
      done: 3,
      total: 8,
    },
    '1/2',
  );

  const st = convindex.status(ctx);
  assert.strictEqual(st.embedShards.length, 2);
  assert.strictEqual(st.embedShards[0].shard, '1/2');
  assert.strictEqual(st.embedShards[0].done, 1);
  assert.strictEqual(st.embedShards[0].total, 2);
  assert.strictEqual(st.raw.embedding.shards.length, 1);
  assert.strictEqual(st.raw.embedding.shards[0].shard, '1/2');
  assert.strictEqual(st.raw.embedding.shards[0].done, 3);
  assert.strictEqual(st.raw.embedding.shards[0].total, 8);

  const cliText = runCli(ctx, ['conv', 'status']);
  assert.strictEqual(cliText.status, 0, cliText.stderr);
  assert.match(cliText.stdout, /shard 1\/2 running \(pid \d+ · 1\/2 sources\)/);
  assert.match(cliText.stdout, /shard 2\/2 running \(pid \d+ · 2\/2 sources\)/);
  assert.match(cliText.stdout, /shard 1\/2 \(pid \d+ · 3\/8\)/);

  const cliJson = runCli(ctx, ['conv', 'status', '--json']);
  assert.strictEqual(cliJson.status, 0, cliJson.stderr);
  const parsedJson = JSON.parse(cliJson.stdout);
  assert.strictEqual(parsedJson.embedShards.length, 2);
  assert.strictEqual(parsedJson.raw.embedding.shards.length, 1);

  const mcpReplies = await mcpSession(ctx, [
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'keyflip_conv_status', arguments: {} } },
  ]);
  const mcpStatus = JSON.parse(mcpReplies[1].result.content[0].text);
  assert.strictEqual(mcpStatus.embedShards.length, 2);
  assert.strictEqual(mcpStatus.raw.embedding.shards.length, 1);
});

test('FAB-3820: CLI and MCP exit non-zero and write nothing when same-space check fails', async function () {
  const ctx = ctxFor();
  seedSources(ctx, 2, true);
  const spaceSrv = await makeStubServer((body) => body.input.map((t) => unitVec(t)));
  const badSrv = await makeStubServer((body) => body.input.map((t) => rotatedVec(t)));
  try {
    config.set(ctx, 'conv.embedUrl', spaceSrv.url);
    config.set(ctx, 'conv.maxLoadFactor', 0);
    config.set(ctx, 'conv.minUptimeMin', 0);
    assert.strictEqual(runCli(ctx, ['conv', 'index', '--no-embed']).status, 0);

    // CLI --embed-only --embed-url with rotated transport returns exit code 1 and writes nothing.
    const badCli = await runCliAsync(ctx, [
      'conv',
      'index',
      '--embed-only',
      '--shard',
      '1/1',
      '--embed-url',
      badSrv.url,
      '--json',
    ]);
    assert.strictEqual(badCli.status, 1, badCli.stderr);
    const out = JSON.parse(badCli.stdout);
    assert.strictEqual(out.ok, false);
    assert.strictEqual(out.embedding.sameSpaceCheck.reason, 'cosine-too-low');

    // CLI --embed-raw --embed-url with rotated transport returns exit code 1 and writes nothing.
    const badRaw = await runCliAsync(ctx, [
      'conv',
      'index',
      '--embed-raw',
      '--alongside-main',
      '--embed-url',
      badSrv.url,
      '--json',
    ]);
    assert.strictEqual(badRaw.status, 1, badRaw.stderr);

    // MCP keyflip_conv_index accepts embed_only, embed_url, shard, hold_files.
    const mcpReplies = await mcpSession(ctx, [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'keyflip_conv_index',
          arguments: {
            confirm: true,
            embed_only: true,
            embed_url: spaceSrv.url,
            shard: '1/1',
            hold_files: [path.join(ctx.home, 'absent.hold')],
          },
        },
      },
    ]);
    const mcpRes = JSON.parse(mcpReplies[1].result.content[0].text);
    assert.strictEqual(mcpRes.ok, true, JSON.stringify(mcpRes));
    assert.strictEqual(mcpRes.embedded, 2);
  } finally {
    await spaceSrv.close();
    await badSrv.close();
  }
});

test('FAB-3870: same-space rule checks median >= 0.9999 and min >= 0.995 with n/median/min/mean', async function () {
  const spaceUrl = 'http://127.0.0.1:11434/api/embed';
  const transportUrl = 'http://127.0.0.1:11435/api/embed';
  const space = { url: spaceUrl, model: 'bge-m3', dims: 0 };
  const samples = Array.from({ length: 5 }, (_, i) => 'sample chunk ' + i);

  // 1) Median 0.99995 and min 0.996 -> passes
  const cosinesPass = [0.996, 0.99992, 0.99995, 0.99996, 0.99998];
  const passPost = async (url, body) => ({
    model: body.model,
    embeddings: body.input.map((t, i) =>
      url === transportUrl ? vecWithCosine(unitVec(t), cosinesPass[i]) : unitVec(t),
    ),
  });
  const passRes = await convindex.verifySameSpace(samples, space, { embedUrl: transportUrl, post: passPost });
  assert.strictEqual(passRes.ok, true, passRes.error);
  assert.strictEqual(passRes.n, 5);
  assert.ok(Math.abs(passRes.median - 0.99995) < 1e-9);
  assert.ok(Math.abs(passRes.min - 0.996) < 1e-9);
  assert.strictEqual(typeof passRes.mean, 'number');

  // 2) Median 0.99985 (with min 0.996) -> refuses
  const cosinesLowMed = [0.996, 0.9998, 0.99985, 0.9999, 0.99995];
  const lowMedPost = async (url, body) => ({
    model: body.model,
    embeddings: body.input.map((t, i) =>
      url === transportUrl ? vecWithCosine(unitVec(t), cosinesLowMed[i]) : unitVec(t),
    ),
  });
  const lowMedRes = await convindex.verifySameSpace(samples, space, { embedUrl: transportUrl, post: lowMedPost });
  assert.strictEqual(lowMedRes.ok, false);
  assert.strictEqual(lowMedRes.reason, 'cosine-too-low');
  assert.strictEqual(lowMedRes.n, 5);
  assert.ok(Math.abs(lowMedRes.median - 0.99985) < 1e-9);
  assert.ok(Math.abs(lowMedRes.min - 0.996) < 1e-9);
  assert.strictEqual(typeof lowMedRes.mean, 'number');

  // 3) Min 0.994 (with median 0.99995) -> refuses and writes nothing without fallback flag
  const cosinesLowMin = [0.994, 0.99992, 0.99995, 0.99996, 0.99998];
  const ctx = ctxFor();
  seedSources(ctx, 3, false); // 3 sources * 2 chunks = 6 chunks
  config.set(ctx, 'conv.embedUrl', spaceUrl);
  await convindex.build(ctx, fastOpts({ embed: false }));

  const lowMinPost = async (url, body) => ({
    model: body.model,
    embeddings: body.input.map((t, i) =>
      url === transportUrl ? vecWithCosine(unitVec(t), cosinesLowMin[i % cosinesLowMin.length]) : unitVec(t),
    ),
  });
  const refusedBuild = await convindex.build(
    ctx,
    fastOpts({ embedOnly: true, embedUrl: transportUrl, post: lowMinPost }),
  );
  assert.strictEqual(refusedBuild.ok, false);
  assert.strictEqual(refusedBuild.embedded, 0);
  assert.strictEqual(refusedBuild.embedding.sameSpaceCheck.reason, 'cosine-too-low');
  assert.strictEqual(fs.existsSync(path.join(convindex.dirOf(ctx), 'vectors')), false, 'refused check writes nothing');
  assert.strictEqual(convindex.readMeta(ctx).embedding, null);
  assert.strictEqual(ledger.query(ctx, { kind: 'ane.fallback' }).length, 0);

  // Passing rule in full build() also succeeds when one chunk is 0.996 and median >= 0.9999
  const ctxPass = ctxFor();
  seedSources(ctxPass, 3, false);
  config.set(ctxPass, 'conv.embedUrl', spaceUrl);
  await convindex.build(ctxPass, fastOpts({ embed: false }));
  const passBuildPost = async (url, body) => ({
    model: body.model,
    embeddings: body.input.map((t, i) =>
      url === transportUrl ? vecWithCosine(unitVec(t), cosinesPass[i % cosinesPass.length]) : unitVec(t),
    ),
  });
  const okBuild = await convindex.build(
    ctxPass,
    fastOpts({ embedOnly: true, embedUrl: transportUrl, post: passBuildPost }),
  );
  assert.strictEqual(okBuild.ok, true, okBuild.embedding && okBuild.embedding.error);
  assert.strictEqual(okBuild.embedded, 3);
  assert.ok(okBuild.embedding.sameSpaceCheck.median >= 0.9999);
  assert.ok(okBuild.embedding.sameSpaceCheck.min >= 0.995);
  assert.ok(okBuild.embedding.sameSpaceCheck.min < 0.9999);
  assert.ok(Math.abs(embed.cosine(unitVec('a'), vecWithCosine(unitVec('a'), 0.996)) - 0.996) < 1e-9);
});

test('FAB-3870: --embed-url-fallback validation and refusal when space URL is unreachable', async function () {
  const ctx = ctxFor();
  seedSources(ctx, 2, false);
  await convindex.build(ctx, fastOpts({ embed: false }));

  await assert.rejects(
    () => convindex.build(ctx, fastOpts({ embedOnly: true, embedUrlFallback: true })),
    /--embed-url-fallback requires --embed-url/,
  );
  await assert.rejects(
    () => convindex.embedRaw(ctx, fastOpts({ alongsideMain: true, embedUrlFallback: true })),
    /--embed-url-fallback requires --embed-url/,
  );

  const cliMain = runCli(ctx, ['conv', 'index', '--embed-only', '--embed-url-fallback']);
  assert.notStrictEqual(cliMain.status, 0);
  assert.match(cliMain.stderr, /--embed-url-fallback requires --embed-url/);

  const cliRaw = runCli(ctx, ['conv', 'index', '--embed-raw', '--embed-url-fallback']);
  assert.notStrictEqual(cliRaw.status, 0);
  assert.match(cliRaw.stderr, /--embed-url-fallback requires --embed-url/);

  const mcpReplies = await mcpSession(ctx, [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'keyflip_conv_index', arguments: { confirm: true, embed_only: true, embed_url_fallback: true } },
    },
  ]);
  assert.strictEqual(mcpReplies[1].result.isError, true);
  assert.match(mcpReplies[1].result.content[0].text, /embed_url_fallback requires embed_url/);

  // Unreachable space URL still refuses with zero writes even with --embed-url-fallback.
  const spaceUrl = 'http://127.0.0.1:11434/api/embed';
  const transportUrl = 'http://127.0.0.1:11435/api/embed';
  config.set(ctx, 'conv.embedUrl', spaceUrl);
  const rUnreach = await convindex.build(
    ctx,
    fastOpts({
      embedOnly: true,
      embedUrl: transportUrl,
      embedUrlFallback: true,
      post: async (url, body) => {
        if (url === spaceUrl) throw new Error('ECONNREFUSED');
        return { model: body.model, embeddings: body.input.map((t) => unitVec(t)) };
      },
    }),
  );
  assert.strictEqual(rUnreach.ok, false);
  assert.strictEqual(rUnreach.embedded, 0);
  assert.strictEqual(rUnreach.embedding.sameSpaceCheck.reason, 'space-unreachable');
  assert.strictEqual(fs.existsSync(path.join(convindex.dirOf(ctx), 'vectors')), false);
  assert.strictEqual(ledger.query(ctx, { kind: 'ane.fallback' }).length, 0);
});

test('FAB-3870: --embed-url-fallback falls back to space URL on low cosine, unreachable transport, and HTTP error (main, CLI, MCP, raw)', async function () {
  // 1) Low-cosine refusal over real stub HTTP servers via CLI (--embed-only --shard 1/1 --embed-url-fallback)
  const ctxLow = ctxFor();
  seedSources(ctxLow, 3, true);
  const spaceSrv = await makeStubServer((body) => body.input.map((t) => unitVec(t)));
  const badSrv = await makeStubServer((body) => body.input.map((t) => rotatedVec(t)));
  try {
    config.set(ctxLow, 'conv.embedUrl', spaceSrv.url);
    config.set(ctxLow, 'conv.maxLoadFactor', 0);
    config.set(ctxLow, 'conv.minUptimeMin', 0);
    assert.strictEqual(runCli(ctxLow, ['conv', 'index', '--no-embed']).status, 0);

    const cliFb = await runCliAsync(ctxLow, [
      'conv',
      'index',
      '--embed-only',
      '--shard',
      '1/1',
      '--embed-url',
      badSrv.url,
      '--embed-url-fallback',
      '--json',
    ]);
    assert.strictEqual(cliFb.status, 0, cliFb.stderr);
    const out = JSON.parse(cliFb.stdout);
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.embedded, 3);
    assert.strictEqual(out.embedding.fallback.reason, 'low-cosine');
    assert.strictEqual(badSrv.seen.length, 1, 'transport stub receives only the sample texts');
    assert.ok(spaceSrv.seen.length >= 2, 'space stub embeds sample + all pending chunks');

    const evsLow = ledger.query(ctxLow, { kind: 'ane.fallback' });
    assert.strictEqual(evsLow.length, 1);
    assert.strictEqual(evsLow[0].result, 'fallback');
    assert.match(evsLow[0].reason, /cause=low-cosine/);
    assert.match(evsLow[0].reason, /n=\d+/);
    assert.match(evsLow[0].reason, /median=-?\d+/);
    assert.match(evsLow[0].reason, /min=-?\d+/);
    assert.match(evsLow[0].reason, /shard=1\/1/);
    assert.strictEqual(evsLow[0].reason.includes('127.0.0.1'), false);
    assert.strictEqual(evsLow[0].reason.includes('Question number'), false);

    // 2) MCP keyflip_conv_index embed_url_fallback=true on raw/main (new source)
    const ctxMcp = ctxFor();
    seedSources(ctxMcp, 2, false);
    config.set(ctxMcp, 'conv.embedUrl', spaceSrv.url);
    config.set(ctxMcp, 'conv.maxLoadFactor', 0);
    config.set(ctxMcp, 'conv.minUptimeMin', 0);
    assert.strictEqual(runCli(ctxMcp, ['conv', 'index', '--no-embed']).status, 0);
    badSrv.seen.length = 0;
    const mcpReplies = await mcpSession(ctxMcp, [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'keyflip_conv_index',
          arguments: {
            confirm: true,
            embed_only: true,
            embed_url: badSrv.url,
            embed_url_fallback: true,
            shard: '1/1',
          },
        },
      },
    ]);
    const mcpRes = JSON.parse(mcpReplies[1].result.content[0].text);
    assert.strictEqual(mcpRes.ok, true);
    assert.strictEqual(mcpRes.embedded, 2);
    assert.strictEqual(badSrv.seen.length, 1);
    assert.strictEqual(ledger.query(ctxMcp, { kind: 'ane.fallback' }).length, 1);

    // 3) Transport unreachable -> cause=transport-unreachable (main + raw)
    const deadUrl = await closedPortUrl();
    const ctxUnreach = ctxFor();
    seedSources(ctxUnreach, 2, true);
    config.set(ctxUnreach, 'conv.embedUrl', spaceSrv.url);
    await convindex.build(ctxUnreach, fastOpts({ embed: false }));

    const rUnreach = await convindex.build(
      ctxUnreach,
      fastOpts({ embedOnly: true, embedUrl: deadUrl, embedUrlFallback: true }),
    );
    assert.strictEqual(rUnreach.ok, true, rUnreach.embedding && rUnreach.embedding.error);
    assert.strictEqual(rUnreach.embedded, 2);
    assert.strictEqual(rUnreach.embedding.fallback.reason, 'transport-unreachable');
    const evsUnreach = ledger.query(ctxUnreach, { kind: 'ane.fallback' });
    assert.strictEqual(evsUnreach.length, 1);
    assert.match(evsUnreach[0].reason, /cause=transport-unreachable/);
    assert.strictEqual(evsUnreach[0].reason.includes('127.0.0.1'), false);

    // Raw layer fallback on transport-unreachable
    const rRawUnreach = await convindex.embedRaw(
      ctxUnreach,
      fastOpts({ alongsideMain: true, embedUrl: deadUrl, embedUrlFallback: true, duty: 100 }),
    );
    assert.strictEqual(rRawUnreach.ok, true, rRawUnreach.error);
    assert.strictEqual(rRawUnreach.complete, true);
    assert.strictEqual(rRawUnreach.fallback.reason, 'transport-unreachable');
    const evsAfterRaw = ledger.query(ctxUnreach, { kind: 'ane.fallback' });
    assert.strictEqual(evsAfterRaw.length, 2);
    assert.strictEqual(evsAfterRaw[1].surface, 'conv-embed-raw');
    assert.match(evsAfterRaw[1].reason, /cause=transport-unreachable/);

    // 4) Transport HTTP error during check -> cause=transport-error
    const errSrv = await makeStubServer(async () => {
      throw new Error('boom');
    });
    try {
      const ctxErr = ctxFor();
      seedSources(ctxErr, 2, false);
      config.set(ctxErr, 'conv.embedUrl', spaceSrv.url);
      await convindex.build(ctxErr, fastOpts({ embed: false }));
      const rErr = await convindex.build(
        ctxErr,
        fastOpts({ embedOnly: true, embedUrl: errSrv.url, embedUrlFallback: true }),
      );
      assert.strictEqual(rErr.ok, true);
      assert.strictEqual(rErr.embedded, 2);
      assert.strictEqual(rErr.embedding.fallback.reason, 'transport-error');
      const evsErr = ledger.query(ctxErr, { kind: 'ane.fallback' });
      assert.strictEqual(evsErr.length, 1);
      assert.match(evsErr[0].reason, /cause=transport-error/);
    } finally {
      await errSrv.close();
    }
  } finally {
    await spaceSrv.close();
    await badSrv.close();
  }
});

test('FAB-3870: mid-run transport failure stops cleanly without flag and falls back to space URL with flag', async function () {
  const spaceUrl = 'http://127.0.0.1:11434/api/embed';
  const transportUrl = 'http://127.0.0.1:11435/api/embed';

  // Helper returning a post stub where transport passes check + 1 batch then fails
  const makeMidFailPost = () => {
    let transportCalls = 0;
    let spaceCalls = 0;
    const spaceTexts = [];
    const transportTexts = [];
    const post = async (url, body) => {
      if (url === spaceUrl) {
        spaceCalls++;
        spaceTexts.push(...body.input);
        return { model: body.model, embeddings: body.input.map((t) => unitVec(t)) };
      }
      if (url === transportUrl) {
        transportCalls++;
        if (transportCalls >= 3) throw new Error('worker crashed mid-run');
        transportTexts.push(...body.input);
        return { model: body.model, embeddings: body.input.map((t) => unitVec(t)) };
      }
      throw new Error('unexpected url: ' + url);
    };
    return { post, spaceTexts, transportTexts, getSpaceCalls: () => spaceCalls };
  };

  // 1) Without --embed-url-fallback: stops cleanly with first source written
  const ctxNoFb = ctxFor();
  seedSources(ctxNoFb, 4, false);
  config.set(ctxNoFb, 'conv.embedUrl', spaceUrl);
  await convindex.build(ctxNoFb, fastOpts({ embed: false }));

  const stubNoFb = makeMidFailPost();
  const rNoFb = await convindex.build(
    ctxNoFb,
    fastOpts({ embedOnly: true, embedUrl: transportUrl, post: stubNoFb.post, sleep: async () => {} }),
  );
  assert.strictEqual(rNoFb.ok, false);
  assert.strictEqual(rNoFb.embedded, 1);
  assert.strictEqual(ledger.query(ctxNoFb, { kind: 'ane.fallback' }).length, 0);

  // 2) With --embed-url-fallback: remaining sources go through space URL + one ane.fallback event
  const ctxFb = ctxFor();
  seedSources(ctxFb, 4, true);
  config.set(ctxFb, 'conv.embedUrl', spaceUrl);
  await convindex.build(ctxFb, fastOpts({ embed: false }));

  const stubFb = makeMidFailPost();
  const rFb = await convindex.build(
    ctxFb,
    fastOpts({
      embedOnly: true,
      embedUrl: transportUrl,
      embedUrlFallback: true,
      post: stubFb.post,
      sleep: async () => {},
    }),
  );
  assert.strictEqual(rFb.ok, true, rFb.embedding && rFb.embedding.error);
  assert.strictEqual(rFb.embedded, 4);
  assert.strictEqual(rFb.embedding.fallback.reason, 'transport-error');
  assert.strictEqual(rFb.embedding.fallback.phase, 'mid-run');
  assert.strictEqual(stubFb.getSpaceCalls(), 4, 'preflight check + 3 remaining sources go through space stub');
  assert.ok(stubFb.spaceTexts.length > stubFb.transportTexts.length, 'remaining chunks embedded through space stub');
  const evsMain = ledger.query(ctxFb, { kind: 'ane.fallback' });
  assert.strictEqual(evsMain.length, 1);
  assert.match(evsMain[0].reason, /cause=transport-error/);

  // 3) Raw layer mid-run failure with --embed-url-fallback
  const stubRaw = makeMidFailPost();
  const rRaw = await convindex.embedRaw(
    ctxFb,
    fastOpts({
      alongsideMain: true,
      embedUrl: transportUrl,
      embedUrlFallback: true,
      embedBatch: 2,
      duty: 100,
      post: stubRaw.post,
      sleep: async () => {},
    }),
  );
  assert.strictEqual(rRaw.ok, true, rRaw.error);
  assert.strictEqual(rRaw.complete, true);
  assert.strictEqual(rRaw.fallback.reason, 'transport-error');
  assert.strictEqual(rRaw.fallback.phase, 'mid-run');
  const evsRaw = ledger.query(ctxFb, { kind: 'ane.fallback' });
  assert.strictEqual(evsRaw.length, 2);
  assert.strictEqual(evsRaw[1].surface, 'conv-embed-raw');
  assert.match(evsRaw[1].reason, /cause=transport-error/);
});

test('FAB-3870: embed-url-stats.json accumulates counts (0600, no URL/text) and conv status --json exposes embedUrlStats', async function () {
  const ctx = ctxFor();
  seedSources(ctx, 3, false);
  const spaceSrv = await makeStubServer((body) => body.input.map((t) => unitVec(t)));
  const badSrv = await makeStubServer((body) => body.input.map((t) => rotatedVec(t)));
  try {
    config.set(ctx, 'conv.embedUrl', spaceSrv.url);
    config.set(ctx, 'conv.maxLoadFactor', 0);
    config.set(ctx, 'conv.minUptimeMin', 0);
    assert.strictEqual(runCli(ctx, ['conv', 'index', '--no-embed']).status, 0);

    // Run 1: passes (1 source)
    const r1 = await convindex.build(
      ctx,
      fastOpts({ embedOnly: true, embedUrl: spaceSrv.url, maxEmbedSources: 1, clock: () => 1770000001000 }),
    );
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.embedded, 1);

    const statsFile = convindex.embedUrlStatsPath(ctx);
    assertPrivateMode(statsFile, 'embed-url-stats.json');
    const st1 = JSON.parse(fs.readFileSync(statsFile, 'utf8'));
    assert.deepStrictEqual(st1, {
      checks: 1,
      passed: 1,
      refused: 0,
      fallbacks: 0,
      lastCheckAt: '2026-02-02T02:40:01.000Z',
      lastResult: 'passed',
      lastMedian: 1,
      lastMin: 1,
    });

    // Run 2: fallback (remaining 2 sources)
    const r2 = await convindex.build(
      ctx,
      fastOpts({
        embedOnly: true,
        embedUrl: badSrv.url,
        embedUrlFallback: true,
        clock: () => 1770000002000,
      }),
    );
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(r2.embedded, 2);

    assertPrivateMode(statsFile, 'embed-url-stats.json');
    const rawText = fs.readFileSync(statsFile, 'utf8');
    assert.strictEqual(rawText.includes('http://'), false, 'no URL in stats file');
    assert.strictEqual(rawText.includes('Question number'), false, 'no chunk text in stats file');
    const st2 = JSON.parse(rawText);
    assert.strictEqual(st2.checks, 2);
    assert.strictEqual(st2.passed, 1);
    assert.strictEqual(st2.refused, 0);
    assert.strictEqual(st2.fallbacks, 1);
    assert.strictEqual(st2.lastCheckAt, '2026-02-02T02:40:02.000Z');
    assert.strictEqual(st2.lastResult, 'fallback');
    assert.strictEqual(typeof st2.lastMedian, 'number');
    assert.strictEqual(typeof st2.lastMin, 'number');

    // Verify API, CLI (--json and text), and MCP conv status surface embedUrlStats
    const apiStatus = convindex.status(ctx);
    assert.deepStrictEqual(apiStatus.embedUrlStats, st2);

    const cliJson = runCli(ctx, ['conv', 'status', '--json']);
    assert.strictEqual(cliJson.status, 0, cliJson.stderr);
    const parsed = JSON.parse(cliJson.stdout);
    assert.deepStrictEqual(parsed.embedUrlStats, st2);

    const cliText = runCli(ctx, ['conv', 'status']);
    assert.strictEqual(cliText.status, 0, cliText.stderr);
    assert.match(cliText.stdout, /embed-url checks: 2 \(1 passed, 0 refused, 1 fallback\)/);

    const mcpReplies = await mcpSession(ctx, [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'keyflip_conv_status', arguments: {} } },
    ]);
    const mcpStatus = JSON.parse(mcpReplies[1].result.content[0].text);
    assert.deepStrictEqual(mcpStatus.embedUrlStats, st2);
  } finally {
    await spaceSrv.close();
    await badSrv.close();
  }
});

test('FAB-3870 + FAB-3646: check-time fallback from remote --embed-url re-prepares chunks for loopback space URL (main and raw)', async function () {
  const ctx = ctxFor();
  const spaceUrl = 'http://127.0.0.1:11434/api/embed';
  const remoteUrl = 'https://remote-ane.example/api/embed';

  writeClaude(ctx, 'sess-clean', [
    {
      type: 'user',
      timestamp: '2026-12-01T10:01:00.000Z',
      cwd: '/work/ane',
      sessionId: 'sess-clean',
      message: { role: 'user', content: 'Clean question from alice@example.com for AliceClient about build' },
    },
    {
      type: 'assistant',
      timestamp: '2026-12-01T10:01:01.000Z',
      sessionId: 'sess-clean',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Checking output.' },
          { type: 'tool_use', id: 'toolu_c1', name: 'Bash', input: { command: 'echo AliceClient ok' } },
        ],
      },
    },
    {
      type: 'user',
      timestamp: '2026-12-01T10:01:02.000Z',
      sessionId: 'sess-clean',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_c1', content: 'raw AliceClient clean tool output' }],
      },
    },
  ]);
  writeClaude(ctx, 'sess-dirty', [
    {
      type: 'user',
      timestamp: '2026-12-01T10:02:00.000Z',
      cwd: '/work/ane',
      sessionId: 'sess-dirty',
      message: { role: 'user', content: 'Question with DIRTY_MARKER inside main and raw' },
    },
    {
      type: 'assistant',
      timestamp: '2026-12-01T10:02:01.000Z',
      sessionId: 'sess-dirty',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Working.' },
          { type: 'tool_use', id: 'toolu_d1', name: 'Bash', input: { command: 'echo DIRTY_MARKER' } },
        ],
      },
    },
    {
      type: 'user',
      timestamp: '2026-12-01T10:02:02.000Z',
      sessionId: 'sess-dirty',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_d1', content: 'DIRTY_MARKER inside raw tool output' }],
      },
    },
  ]);

  const stubResidual = (text) =>
    String(text).includes('DIRTY_MARKER')
      ? { clean: false, count: 1, byCategory: { secret: 1 } }
      : { clean: true, count: 0, byCategory: {} };

  config.set(ctx, 'conv.embedUrl', spaceUrl);
  config.set(ctx, 'conv.piiCustom', 'AliceClient');
  await convindex.build(ctx, fastOpts({ embed: false }));

  const remoteSeenMain = [];
  const spaceSeenMain = [];
  const mainPost = async (url, body) => {
    if (url === remoteUrl) {
      remoteSeenMain.push(body.input);
      return { model: body.model, embeddings: body.input.map((t) => rotatedVec(t)) };
    }
    if (url === spaceUrl) {
      spaceSeenMain.push(body.input);
      return { model: body.model, embeddings: body.input.map((t) => unitVec(t)) };
    }
    throw new Error('unexpected url: ' + url);
  };

  const rMain = await convindex.build(
    ctx,
    fastOpts({
      embedOnly: true,
      embedUrl: remoteUrl,
      embedUrlFallback: true,
      post: mainPost,
      residualCheck: stubResidual,
      sleep: async () => {},
    }),
  );
  assert.strictEqual(rMain.ok, true, rMain.embedding && rMain.embedding.error);
  assert.strictEqual(rMain.embedded, 2);
  assert.strictEqual(rMain.embedding.fallback.reason, 'low-cosine');
  assert.deepStrictEqual(rMain.embedRefused, {});

  assert.strictEqual(remoteSeenMain.length, 1, 'remote receives only the preflight sample');
  const remoteMainText = remoteSeenMain.flat().join('\n');
  assert.ok(remoteMainText.includes('[EMAIL]'), 'remote preflight masks email PII');
  assert.ok(remoteMainText.includes('[CUSTOM]'), 'remote preflight masks custom PII');
  assert.ok(!remoteMainText.includes('alice@example.com'), 'remote never receives raw email');
  assert.ok(!remoteMainText.includes('AliceClient'), 'remote never receives raw custom PII');
  assert.ok(!remoteMainText.includes('DIRTY_MARKER'), 'remote never receives dirty chunk');

  const spaceMainFallbackText = spaceSeenMain.slice(1).flat().join('\n');
  assert.ok(spaceMainFallbackText.includes('alice@example.com'), 'loopback fallback keeps raw email');
  assert.ok(spaceMainFallbackText.includes('AliceClient'), 'loopback fallback keeps custom PII');
  assert.ok(spaceMainFallbackText.includes('DIRTY_MARKER'), 'loopback fallback embeds dirty chunk');

  const remoteSeenRaw = [];
  const spaceSeenRaw = [];
  const rawPost = async (url, body) => {
    if (url === remoteUrl) {
      remoteSeenRaw.push(body.input);
      return { model: body.model, embeddings: body.input.map((t) => rotatedVec(t)) };
    }
    if (url === spaceUrl) {
      spaceSeenRaw.push(body.input);
      return { model: body.model, embeddings: body.input.map((t) => unitVec(t)) };
    }
    throw new Error('unexpected url: ' + url);
  };

  const rRaw = await convindex.embedRaw(
    ctx,
    fastOpts({
      alongsideMain: true,
      embedUrl: remoteUrl,
      embedUrlFallback: true,
      duty: 100,
      post: rawPost,
      residualCheck: stubResidual,
      sleep: async () => {},
    }),
  );
  assert.strictEqual(rRaw.ok, true, rRaw.error);
  assert.strictEqual(rRaw.complete, true);
  assert.strictEqual(rRaw.fallback.reason, 'low-cosine');
  assert.deepStrictEqual(rRaw.embedRefused, {});

  assert.strictEqual(remoteSeenRaw.length, 1, 'raw remote receives only the preflight sample');
  const remoteRawText = remoteSeenRaw.flat().join('\n');
  assert.ok(remoteRawText.includes('[CUSTOM]'), 'raw remote preflight masks custom PII');
  assert.ok(!remoteRawText.includes('AliceClient'), 'raw remote never receives raw custom PII');
  assert.ok(!remoteRawText.includes('DIRTY_MARKER'), 'raw remote never receives dirty chunk');

  const spaceRawFallbackText = spaceSeenRaw.slice(1).flat().join('\n');
  assert.ok(spaceRawFallbackText.includes('AliceClient'), 'raw loopback fallback keeps custom PII');
  assert.ok(spaceRawFallbackText.includes('DIRTY_MARKER'), 'raw loopback fallback embeds dirty chunk');

  const evs = ledger.query(ctx, { kind: 'ane.fallback' });
  assert.strictEqual(evs.length, 2);
  assert.match(evs[0].reason, /cause=low-cosine/);
  assert.match(evs[1].reason, /cause=low-cosine/);
});

test('FAB-3870 + FAB-3646: mid-run failure on remote --embed-url refuses dirty chunks before fallback and re-prepares remaining chunks for loopback space URL', async function () {
  const ctx = ctxFor();
  const spaceUrl = 'http://127.0.0.1:11434/api/embed';
  const remoteUrl = 'https://remote-ane.example/api/embed';

  // Ascending JSONL timestamps (10:01..10:04) so main (oldestFirst) visits 1 -> 2 -> 3 -> 4,
  // and descending file mtimes so raw (discoverSources mtime-desc) also visits 1 -> 2 -> 3 -> 4.
  const f1 = writeClaude(ctx, 'sess-1', [
    {
      type: 'user',
      timestamp: '2026-12-01T10:01:00.000Z',
      cwd: '/work/ane',
      sessionId: 'sess-1',
      message: { role: 'user', content: 'sess1_tag clean alice1@example.com AliceClient' },
    },
    {
      type: 'assistant',
      timestamp: '2026-12-01T10:01:01.000Z',
      sessionId: 'sess-1',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'echo sess1_tag AliceClient' } }],
      },
    },
  ]);
  const f2 = writeClaude(ctx, 'sess-2', [
    {
      type: 'user',
      timestamp: '2026-12-01T10:02:00.000Z',
      cwd: '/work/ane',
      sessionId: 'sess-2',
      message: { role: 'user', content: 'sess2_tag DIRTY_BEFORE payload' },
    },
    {
      type: 'assistant',
      timestamp: '2026-12-01T10:02:01.000Z',
      sessionId: 'sess-2',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_2', name: 'Bash', input: { command: 'echo sess2_tag DIRTY_BEFORE' } }],
      },
    },
  ]);
  const f3 = writeClaude(ctx, 'sess-3', [
    {
      type: 'user',
      timestamp: '2026-12-01T10:03:00.000Z',
      cwd: '/work/ane',
      sessionId: 'sess-3',
      message: { role: 'user', content: 'sess3_tag clean alice3@example.com AliceClient' },
    },
    {
      type: 'assistant',
      timestamp: '2026-12-01T10:03:01.000Z',
      sessionId: 'sess-3',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_3', name: 'Bash', input: { command: 'echo sess3_tag AliceClient' } }],
      },
    },
  ]);
  const f4 = writeClaude(ctx, 'sess-4', [
    {
      type: 'user',
      timestamp: '2026-12-01T10:04:00.000Z',
      cwd: '/work/ane',
      sessionId: 'sess-4',
      message: { role: 'user', content: 'sess4_tag alice4@example.com AliceClient DIRTY_AFTER' },
    },
    {
      type: 'assistant',
      timestamp: '2026-12-01T10:04:01.000Z',
      sessionId: 'sess-4',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_4',
            name: 'Bash',
            input: { command: 'echo sess4_tag AliceClient DIRTY_AFTER' },
          },
        ],
      },
    },
  ]);
  const baseSec = 1764583000;
  fs.utimesSync(f1, baseSec + 40, baseSec + 40);
  fs.utimesSync(f2, baseSec + 30, baseSec + 30);
  fs.utimesSync(f3, baseSec + 20, baseSec + 20);
  fs.utimesSync(f4, baseSec + 10, baseSec + 10);

  const stubResidual = (text) =>
    String(text).includes('DIRTY_BEFORE') || String(text).includes('DIRTY_AFTER')
      ? { clean: false, count: 1, byCategory: { secret: 1 } }
      : { clean: true, count: 0, byCategory: {} };

  config.set(ctx, 'conv.embedUrl', spaceUrl);
  config.set(ctx, 'conv.piiCustom', 'AliceClient');
  await convindex.build(ctx, fastOpts({ embed: false }));

  const makeLayerPost = () => {
    let remoteCalls = 0;
    const remoteInputs = [];
    const spaceInputs = [];
    const post = async (url, body) => {
      if (url === spaceUrl) {
        spaceInputs.push(body.input);
        return { model: body.model, embeddings: body.input.map((t) => unitVec(t)) };
      }
      if (url === remoteUrl) {
        remoteCalls++;
        remoteInputs.push(body.input);
        if (remoteCalls > 1 && body.input.some((t) => t.includes('sess3_tag'))) {
          throw new Error('remote transport dropped mid-run');
        }
        return { model: body.model, embeddings: body.input.map((t) => unitVec(t)) };
      }
      throw new Error('unexpected url: ' + url);
    };
    return { post, remoteInputs, spaceInputs };
  };

  // Main layer
  const mainStub = makeLayerPost();
  const rMain = await convindex.build(
    ctx,
    fastOpts({
      embedOnly: true,
      embedUrl: remoteUrl,
      embedUrlFallback: true,
      post: mainStub.post,
      residualCheck: stubResidual,
      sleep: async () => {},
    }),
  );
  assert.strictEqual(rMain.ok, true, rMain.embedding && rMain.embedding.error);
  assert.strictEqual(rMain.embedded, 3);
  assert.strictEqual(rMain.embedRefused.secret, 1);
  assert.strictEqual(rMain.embedding.fallback.reason, 'transport-error');
  assert.strictEqual(rMain.embedding.fallback.phase, 'mid-run');

  const mainRemoteAll = mainStub.remoteInputs.flat().join('\n');
  assert.ok(mainRemoteAll.includes('[EMAIL]'), 'remote receives masked email before fallback');
  assert.ok(mainRemoteAll.includes('[CUSTOM]'), 'remote receives masked custom PII before fallback');
  assert.ok(!mainRemoteAll.includes('@example.com'), 'remote never receives raw email');
  assert.ok(!mainRemoteAll.includes('AliceClient'), 'remote never receives raw custom PII');
  assert.ok(!mainRemoteAll.includes('DIRTY_BEFORE'), 'remote never receives dirty chunk refused pre-fallback');
  assert.ok(!mainRemoteAll.includes('DIRTY_AFTER'), 'remote never receives dirty chunk');

  const mainSpaceFallback = mainStub.spaceInputs.slice(1).flat().join('\n');
  assert.ok(mainSpaceFallback.includes('alice3@example.com'), 'fallback re-prepares sess-3 for loopback');
  assert.ok(mainSpaceFallback.includes('alice4@example.com'), 'fallback prepares sess-4 for loopback');
  assert.ok(mainSpaceFallback.includes('AliceClient'), 'fallback keeps custom PII for loopback');
  assert.ok(mainSpaceFallback.includes('DIRTY_AFTER'), 'fallback embeds dirty sess-4 via loopback');

  // Raw layer (embedBatch: 1 so each chunk is embedded individually)
  const rawStub = makeLayerPost();
  const rRaw = await convindex.embedRaw(
    ctx,
    fastOpts({
      alongsideMain: true,
      embedUrl: remoteUrl,
      embedUrlFallback: true,
      embedBatch: 1,
      duty: 100,
      post: rawStub.post,
      residualCheck: stubResidual,
      sleep: async () => {},
    }),
  );
  assert.strictEqual(rRaw.ok, true, rRaw.error);
  assert.strictEqual(rRaw.complete, false);
  assert.strictEqual(rRaw.embedRefused.secret, 1);
  assert.strictEqual(rRaw.fallback.reason, 'transport-error');
  assert.strictEqual(rRaw.fallback.phase, 'mid-run');

  const rawRemoteAll = rawStub.remoteInputs.flat().join('\n');
  assert.ok(rawRemoteAll.includes('[CUSTOM]'), 'raw remote receives masked custom PII before fallback');
  assert.ok(!rawRemoteAll.includes('AliceClient'), 'raw remote never receives raw custom PII');
  assert.ok(!rawRemoteAll.includes('DIRTY_BEFORE'));
  assert.ok(!rawRemoteAll.includes('DIRTY_AFTER'));

  const rawSpaceFallback = rawStub.spaceInputs.slice(1).flat().join('\n');
  assert.ok(rawSpaceFallback.includes('sess3_tag'), 'raw fallback embeds sess-3');
  assert.ok(rawSpaceFallback.includes('AliceClient'), 'raw fallback keeps custom PII for loopback');
  assert.ok(rawSpaceFallback.includes('DIRTY_AFTER'), 'raw fallback embeds dirty sess-4 via loopback');

  const evs = ledger.query(ctx, { kind: 'ane.fallback' });
  assert.strictEqual(evs.length, 2);
  assert.strictEqual(evs[0].surface, 'conv-embed');
  assert.strictEqual(evs[1].surface, 'conv-embed-raw');
});

test('FAB-3870 + FAB-3646: mid-run fallback from loopback --embed-url to remote space URL masks PII and refuses dirty chunks', async function () {
  const ctx = ctxFor();
  const remoteSpaceUrl = 'https://remote-space.example/api/embed';
  const localTransportUrl = 'http://127.0.0.1:11435/api/embed';

  const fa = writeClaude(ctx, 'sess-a', [
    {
      type: 'user',
      timestamp: '2026-12-01T10:01:00.000Z',
      cwd: '/work/ane',
      sessionId: 'sess-a',
      message: { role: 'user', content: 'sessA clean first_tag' },
    },
    {
      type: 'assistant',
      timestamp: '2026-12-01T10:01:01.000Z',
      sessionId: 'sess-a',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_a', name: 'Bash', input: { command: 'echo sessA clean' } }],
      },
    },
  ]);
  const fb = writeClaude(ctx, 'sess-b', [
    {
      type: 'user',
      timestamp: '2026-12-01T10:02:00.000Z',
      cwd: '/work/ane',
      sessionId: 'sess-b',
      message: { role: 'user', content: 'sessB DIRTY_MARKER second_tag' },
    },
    {
      type: 'assistant',
      timestamp: '2026-12-01T10:02:01.000Z',
      sessionId: 'sess-b',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_b', name: 'Bash', input: { command: 'echo sessB DIRTY_MARKER' } }],
      },
    },
  ]);
  const fc = writeClaude(ctx, 'sess-c', [
    {
      type: 'user',
      timestamp: '2026-12-01T10:03:00.000Z',
      cwd: '/work/ane',
      sessionId: 'sess-c',
      message: { role: 'user', content: 'sessC clean alice_c@example.com AliceClient third_tag' },
    },
    {
      type: 'assistant',
      timestamp: '2026-12-01T10:03:01.000Z',
      sessionId: 'sess-c',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_c', name: 'Bash', input: { command: 'echo sessC AliceClient' } }],
      },
    },
  ]);
  const baseSec3 = 1764583000;
  fs.utimesSync(fa, baseSec3 + 30, baseSec3 + 30);
  fs.utimesSync(fb, baseSec3 + 20, baseSec3 + 20);
  fs.utimesSync(fc, baseSec3 + 10, baseSec3 + 10);

  const stubResidual = (text) =>
    String(text).includes('DIRTY_MARKER')
      ? { clean: false, count: 1, byCategory: { secret: 1 } }
      : { clean: true, count: 0, byCategory: {} };

  config.set(ctx, 'conv.embedUrl', remoteSpaceUrl);
  config.set(ctx, 'conv.piiCustom', 'AliceClient');
  await convindex.build(ctx, fastOpts({ embed: false }));

  const makePost = () => {
    let localCalls = 0;
    const remoteSpaceInputs = [];
    const post = async (url, body) => {
      if (url === remoteSpaceUrl) {
        remoteSpaceInputs.push(body.input);
        return { model: body.model, embeddings: body.input.map((t) => unitVec(t)) };
      }
      if (url === localTransportUrl) {
        localCalls++;
        if (localCalls > 1 && body.input.some((t) => t.includes('sessB'))) {
          throw new Error('local worker crashed on sessB');
        }
        return { model: body.model, embeddings: body.input.map((t) => unitVec(t)) };
      }
      throw new Error('unexpected url: ' + url);
    };
    return { post, remoteSpaceInputs };
  };

  const mainStub = makePost();
  const rMain = await convindex.build(
    ctx,
    fastOpts({
      embedOnly: true,
      embedUrl: localTransportUrl,
      embedUrlFallback: true,
      post: mainStub.post,
      residualCheck: stubResidual,
      sleep: async () => {},
    }),
  );
  assert.strictEqual(rMain.ok, true, rMain.embedding && rMain.embedding.error);
  assert.strictEqual(rMain.embedded, 2, 'clean sess-a and sess-c embedded; dirty sess-b refused');
  assert.strictEqual(rMain.embedRefused.secret, 1);
  assert.strictEqual(rMain.embedding.fallback.reason, 'transport-error');
  assert.strictEqual(rMain.embedding.fallback.phase, 'mid-run');

  const mainRemoteText = mainStub.remoteSpaceInputs.slice(1).flat().join('\n');
  assert.ok(!mainRemoteText.includes('DIRTY_MARKER'), 'dirty chunk must never reach remote space URL on fallback');
  assert.ok(!mainRemoteText.includes('alice_c@example.com'), 'email must be masked for remote space URL');
  assert.ok(!mainRemoteText.includes('AliceClient'), 'custom PII must be masked for remote space URL');
  assert.ok(mainRemoteText.includes('sessC'));
  assert.ok(mainRemoteText.includes('[EMAIL]'));
  assert.ok(mainRemoteText.includes('[CUSTOM]'));

  const rawStub = makePost();
  const rRaw = await convindex.embedRaw(
    ctx,
    fastOpts({
      alongsideMain: true,
      embedUrl: localTransportUrl,
      embedUrlFallback: true,
      embedBatch: 1,
      duty: 100,
      post: rawStub.post,
      residualCheck: stubResidual,
      sleep: async () => {},
    }),
  );
  assert.strictEqual(rRaw.ok, true, rRaw.error);
  assert.strictEqual(rRaw.complete, false);
  assert.strictEqual(rRaw.embedRefused.secret, 1);
  assert.strictEqual(rRaw.fallback.reason, 'transport-error');
  assert.strictEqual(rRaw.fallback.phase, 'mid-run');

  const rawRemoteText = rawStub.remoteSpaceInputs.slice(1).flat().join('\n');
  assert.ok(!rawRemoteText.includes('DIRTY_MARKER'), 'dirty raw chunk must never reach remote space URL on fallback');
  assert.ok(!rawRemoteText.includes('AliceClient'), 'raw custom PII must be masked for remote space URL');
  assert.ok(rawRemoteText.includes('sessC'));
  assert.ok(rawRemoteText.includes('[CUSTOM]'));

  const evs = ledger.query(ctx, { kind: 'ane.fallback' });
  assert.strictEqual(evs.length, 2);
});
