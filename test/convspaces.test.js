// Per-space conversation vector stores (FAB-3634): config keys, buildSpaceOf, isolated space
// directories (main .f32 and raw .f16), auto/build/legacy search routing, dimensions + query
// instruction payloads, per-space rate/ETA status, daemon config switching, recall, CLI & MCP.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import cp from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx } from './helpers.js';
import * as config from '../src/config.js';
import * as convindex from '../src/convindex.js';
import * as recall from '../src/recall.js';
import * as memory from '../src/memory.js';
import * as schedule from '../src/schedule.js';
import * as keyflipd from '../src/keyflipd.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');

function ctxFor() {
  const ctx = makeCtx();
  ctx.env = {};
  return ctx;
}

function writeClaude(ctx, id, lines) {
  const dir = path.join(ctx.home, '.claude', 'projects', '-work-proj');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, id + '.jsonl');
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}

function snapshotDirBytes(dir) {
  if (!fs.existsSync(dir)) return {};
  const out = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isFile()) out[name] = fs.readFileSync(p).toString('hex');
  }
  return out;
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
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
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

test('FAB-3634 config schema validates conv.embed* / conv.searchSpace / conv.queryInstruction', function () {
  const ctx = ctxFor();
  assert.strictEqual(config.get(ctx, 'conv.embedUrl'), '');
  assert.strictEqual(config.get(ctx, 'conv.embedModel'), '');
  assert.strictEqual(config.get(ctx, 'conv.embedDims'), 0);
  assert.strictEqual(config.get(ctx, 'conv.searchSpace'), 'auto');
  assert.strictEqual(config.get(ctx, 'conv.queryInstruction'), '');

  assert.strictEqual(
    config.set(ctx, 'conv.embedUrl', 'http://127.0.0.1:11435/api/embed'),
    'http://127.0.0.1:11435/api/embed',
  );
  assert.strictEqual(config.set(ctx, 'conv.embedModel', 'Qwen/Qwen3-VL-Embedding-8B'), 'Qwen/Qwen3-VL-Embedding-8B');
  assert.strictEqual(config.set(ctx, 'conv.embedDims', '1024'), 1024);
  assert.strictEqual(config.set(ctx, 'conv.embedDims', '32'), 32);
  assert.strictEqual(config.set(ctx, 'conv.embedDims', '4096'), 4096);
  assert.strictEqual(config.set(ctx, 'conv.embedDims', '0'), 0);
  assert.strictEqual(config.set(ctx, 'conv.searchSpace', 'build'), 'build');
  assert.strictEqual(config.set(ctx, 'conv.searchSpace', 'legacy'), 'legacy');
  assert.strictEqual(config.set(ctx, 'conv.searchSpace', 'auto'), 'auto');
  assert.strictEqual(config.set(ctx, 'conv.queryInstruction', 'Find matching notes.'), 'Find matching notes.');

  assert.throws(() => config.set(ctx, 'conv.embedDims', '-1'), /must be 0 or >= 32/);
  assert.throws(() => config.set(ctx, 'conv.embedDims', '16'), /must be 0 or >= 32/);
  assert.throws(() => config.set(ctx, 'conv.embedDims', '31'), /must be 0 or >= 32/);
  assert.throws(() => config.set(ctx, 'conv.embedDims', '4097'), /must be <= 4096/);
  assert.throws(() => config.set(ctx, 'conv.embedDims', 'abc'), /expected an integer/);
  assert.throws(() => config.set(ctx, 'conv.searchSpace', 'other'), /must be one of: auto, build, legacy/);

  const listed = runCli(ctx, ['config', 'list']);
  assert.strictEqual(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /conv\.embedDims = 0/);
  assert.match(listed.stdout, /0 or 32\.\.4096/);
  assert.match(listed.stdout, /conv\.searchSpace = "auto"/);
});

test('FAB-3634 buildSpaceOf, conv.embedDims hash differentiation, env override, and daemon path', async function () {
  const ctx = ctxFor();
  config.set(ctx, 'conv.embedUrl', 'http://127.0.0.1:11435/api/embed');
  config.set(ctx, 'conv.embedModel', 'Qwen/Qwen3-VL-Embedding-8B');
  config.set(ctx, 'conv.embedDims', '0');
  const spNative = convindex.buildSpaceOf(ctx);
  assert.strictEqual(spNative.model, 'Qwen/Qwen3-VL-Embedding-8B');
  assert.strictEqual(spNative.url, 'http://127.0.0.1:11435/api/embed');
  assert.strictEqual(spNative.dims, 0);
  assert.strictEqual(spNative.queryInstruction, convindex.DEFAULT_QWEN_QUERY_INSTRUCTION);

  config.set(ctx, 'conv.embedDims', '1024');
  const sp1024 = convindex.buildSpaceOf(ctx);
  config.set(ctx, 'conv.embedDims', '4096');
  const sp4096 = convindex.buildSpaceOf(ctx);
  assert.notStrictEqual(spNative.hash, sp1024.hash);
  assert.notStrictEqual(sp1024.hash, sp4096.hash);
  assert.notStrictEqual(spNative.hash, sp4096.hash);

  // Env vars still override config when set
  const ctxEnv = makeCtx();
  ctxEnv.configDir = ctx.configDir;
  ctxEnv.env = {
    KEYFLIP_EMBED_URL: 'http://127.0.0.1:19999/api/embed',
    KEYFLIP_EMBED_MODEL: 'env-override-model',
  };
  const spEnv = convindex.buildSpaceOf(ctxEnv);
  assert.strictEqual(spEnv.url, 'http://127.0.0.1:19999/api/embed');
  assert.strictEqual(spEnv.model, 'env-override-model');
  assert.strictEqual(spEnv.queryInstruction, '');

  // Daemon conv-index part spawns `keyflip conv index --embed ...` with KEYFLIP_CONFIG_DIR and no
  // KEYFLIP_EMBED_* env vars, so config alone switches the space resolved in the daemon path.
  const partArgv = await keyflipd.PARTS['conv-index'].argv(
    { configDir: ctx.configDir },
    { exec: process.execPath, args: [BIN] },
  );
  const schedCmd = schedule.convCommand({ configDir: ctx.configDir });
  assert.ok(partArgv.args.indexOf('--embed') !== -1);
  assert.ok(schedCmd.args.indexOf('--embed') !== -1);
  const daemonCtx = { configDir: ctx.configDir, env: {} };
  const daemonSpace = convindex.buildSpaceOf(daemonCtx);
  assert.strictEqual(daemonSpace.hash, sp4096.hash);
  assert.strictEqual(daemonSpace.model, 'Qwen/Qwen3-VL-Embedding-8B');
  assert.strictEqual(daemonSpace.dims, 4096);
});

test('FAB-3634 non-legacy space writes spaces/<hash16>/ (main .f32 + raw .f16), leaves legacy byte-identical, reuses by chunk hash', async function () {
  const ctx = ctxFor();
  const chat1File = writeClaude(ctx, 'chat-1', [
    { type: 'user', timestamp: '2026-10-01T10:00:00Z', message: { role: 'user', content: 'Legacy alpha topic.' } },
    { type: 'assistant', timestamp: '2026-10-01T10:01:00Z', message: { role: 'assistant', content: 'Alpha answer.' } },
  ]);
  writeClaude(ctx, 'chat-2', [
    {
      type: 'user',
      timestamp: '2026-10-02T10:00:00Z',
      message: {
        role: 'user',
        content: [
          { type: 'thinking', thinking: 'Raw layer thinking token delta.' },
          { type: 'text', text: 'Legacy beta topic.' },
        ],
      },
    },
  ]);

  const legacyPost = async function (_url, body) {
    assert.strictEqual(body.instruction, undefined, 'documents never receive instruction');
    assert.strictEqual(body.dimensions, undefined, 'default dims=0 omits dimensions');
    return { model: body.model, embeddings: body.input.map(() => Array(8).fill(0.25)) };
  };
  const legMain = await convindex.build(ctx, { embed: true, post: legacyPost });
  assert.strictEqual(legMain.ok, true);
  assert.strictEqual(legMain.embedded, 2);
  const legRaw = await convindex.embedRaw(ctx, { duty: 100, sleep: async () => {}, post: legacyPost });
  assert.strictEqual(legRaw.ok, true);
  assert.strictEqual(legRaw.complete, true);

  const mainMetaBefore = fs.readFileSync(convindex.metaPath(ctx), 'utf8');
  const rawMetaBefore = fs.readFileSync(convindex.metaPath(convindex.rawCtx(ctx)), 'utf8');
  const mainVecsBefore = snapshotDirBytes(path.join(convindex.dirOf(ctx), 'vectors'));
  const rawVecsBefore = snapshotDirBytes(path.join(convindex.dirOf(convindex.rawCtx(ctx)), 'vectors'));
  assert.ok(Object.keys(mainVecsBefore).length === 2);
  assert.ok(Object.keys(rawVecsBefore).length >= 1);

  // Switch config to Qwen3-VL with custom URL and dims 64
  config.set(ctx, 'conv.embedUrl', 'http://127.0.0.1:11435/api/embed');
  config.set(ctx, 'conv.embedModel', 'Qwen/Qwen3-VL-Embedding-8B');
  config.set(ctx, 'conv.embedDims', '64');
  const qSpace = convindex.buildSpaceOf(ctx);

  const seenBodies = [];
  const qwenPost = async function (url, body) {
    seenBodies.push({ url: url, body: body });
    assert.strictEqual(url, 'http://127.0.0.1:11435/api/embed');
    assert.strictEqual(body.model, 'Qwen/Qwen3-VL-Embedding-8B');
    assert.strictEqual(body.dimensions, 64);
    assert.strictEqual(body.instruction, undefined, 'documents never receive instruction');
    return { model: body.model, embeddings: body.input.map(() => Array(64).fill(0.5)) };
  };

  // Partial embed via --embed-only (1 of 2), then finish via build({ embed: true })
  const p1 = await convindex.build(ctx, { embedOnly: true, maxEmbedSources: 1, post: qwenPost });
  assert.strictEqual(p1.ok, true);
  assert.strictEqual(p1.embedded, 1);
  assert.strictEqual(p1.embedding.remainingSources, 1);

  const p2 = await convindex.build(ctx, { embed: true, post: qwenPost });
  assert.strictEqual(p2.ok, true);
  assert.strictEqual(p2.embedded, 1);
  assert.strictEqual(p2.embedding.remainingSources, 0);

  // Raw layer into the new space
  const r2 = await convindex.embedRaw(ctx, { duty: 100, sleep: async () => {}, post: qwenPost });
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.complete, true);

  // Legacy layout is BYTE-IDENTICAL!
  assert.strictEqual(fs.readFileSync(convindex.metaPath(ctx), 'utf8'), mainMetaBefore);
  assert.strictEqual(fs.readFileSync(convindex.metaPath(convindex.rawCtx(ctx)), 'utf8'), rawMetaBefore);
  assert.deepStrictEqual(snapshotDirBytes(path.join(convindex.dirOf(ctx), 'vectors')), mainVecsBefore);
  assert.deepStrictEqual(snapshotDirBytes(path.join(convindex.dirOf(convindex.rawCtx(ctx)), 'vectors')), rawVecsBefore);

  // Check new space files & permissions (0600 files, 0700 dirs)
  const spDir = convindex.spaceDir(ctx, qSpace.hash);
  const spVecJson = convindex.spaceVecPath(ctx, qSpace.hash);
  assert.strictEqual(fs.existsSync(spVecJson), true);
  assert.strictEqual(fs.statSync(spDir).mode & 0o777, 0o700);
  assert.strictEqual(fs.statSync(path.join(spDir, 'vectors')).mode & 0o777, 0o700);
  assert.strictEqual(fs.statSync(spVecJson).mode & 0o777, 0o600);
  const vecDoc = convindex.readSpaceVec(ctx, qSpace.hash);
  assert.strictEqual(vecDoc.space, qSpace.hash);
  assert.strictEqual(vecDoc.model, 'Qwen/Qwen3-VL-Embedding-8B');
  assert.strictEqual(vecDoc.dims, 64);
  assert.strictEqual(Object.keys(vecDoc.rows).length, 2);
  for (const id of Object.keys(vecDoc.rows)) {
    const f = convindex.spaceVectorPath(ctx, qSpace.hash, id, 'f32');
    assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600);
  }

  const rctx = convindex.rawCtx(ctx);
  const rSpVecJson = convindex.spaceVecPath(rctx, qSpace.hash);
  assert.strictEqual(fs.existsSync(rSpVecJson), true);
  assert.strictEqual(fs.statSync(rSpVecJson).mode & 0o777, 0o600);
  const rawVecDoc = convindex.readSpaceVec(rctx, qSpace.hash);
  assert.ok(Object.keys(rawVecDoc.rows).length >= 1);
  for (const id of Object.keys(rawVecDoc.rows)) {
    const f = convindex.spaceVectorPath(rctx, qSpace.hash, id, 'f16');
    assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600);
  }

  // Reuse by chunk hash inside the new space store: 0 requests when unchanged; append embeds only new chunk
  const beforeReuseCalls = seenBodies.length;
  const pIdle = await convindex.build(ctx, { embedOnly: true, post: qwenPost });
  assert.strictEqual(pIdle.embedded, 0);
  assert.strictEqual(seenBodies.length, beforeReuseCalls);

  fs.appendFileSync(
    chat1File,
    JSON.stringify({
      type: 'user',
      timestamp: '2026-10-01T10:05:00Z',
      message: { role: 'user', content: 'Appended turn two for reuse check.' },
    }) + '\n',
  );
  // Ensure mtime changes on fast filesystems
  const curMtime = fs.statSync(chat1File).mtimeMs;
  fs.utimesSync(chat1File, new Date(curMtime + 2000), new Date(curMtime + 2000));
  const pAppended = await convindex.build(ctx, { embed: true, post: qwenPost });
  assert.strictEqual(pAppended.ok, true);
  assert.strictEqual(pAppended.embedding.reembeddedChunks, 1, 'reuses earlier chunk vectors in non-legacy space');
});

test('FAB-3634 auto search picks legacy until new space covers more, query payload matches chosen space, going back restores legacy', async function () {
  const ctx = ctxFor();
  writeClaude(ctx, 'c1', [
    {
      type: 'user',
      timestamp: '2026-10-01T10:00:00Z',
      message: { role: 'user', content: 'Topic apple orchard pruning.' },
    },
  ]);
  writeClaude(ctx, 'c2', [
    {
      type: 'user',
      timestamp: '2026-10-02T10:00:00Z',
      message: { role: 'user', content: 'Topic banana bread recipe.' },
    },
  ]);
  writeClaude(ctx, 'c3', [
    {
      type: 'user',
      timestamp: '2026-10-03T10:00:00Z',
      message: { role: 'user', content: 'Topic cherry blossom festival.' },
    },
  ]);

  const calls = [];
  const stubPost = async function (url, body) {
    calls.push({ url: url, body: body });
    const dim = body.dimensions || 8;
    return {
      model: body.model,
      embeddings: body.input.map((t) => {
        const v = Array(dim).fill(0.01);
        if (/apple|pruning/.test(t)) v[0] = 1;
        if (/banana|bread/.test(t)) v[1] = 1;
        if (/cherry|festival/.test(t)) v[2] = 1;
        if (/quasar|nebula/.test(t)) v[3] = 1;
        return v;
      }),
    };
  };

  // Build legacy (3 chunks)
  await convindex.build(ctx, { embed: true, post: stubPost });

  // Switch to Qwen3-VL and embed only 1 of 3 chunks
  config.set(ctx, 'conv.embedUrl', 'http://127.0.0.1:11435/api/embed');
  config.set(ctx, 'conv.embedModel', 'Qwen/Qwen3-VL-Embedding-8B');
  config.set(ctx, 'conv.embedDims', '64');
  await convindex.build(ctx, { embedOnly: true, maxEmbedSources: 1, post: stubPost });

  // auto: 3 legacy > 1 build -> picks legacy!
  calls.length = 0;
  const rAutoSmall = await convindex.search(ctx, 'apple pruning', { mode: 'hybrid', post: stubPost });
  assert.strictEqual(rAutoSmall.ok, true);
  assert.deepStrictEqual(rAutoSmall.space, { model: 'bge-m3', dims: 8 });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].url, 'http://localhost:11434/api/embed');
  assert.strictEqual(calls[0].body.model, 'bge-m3');
  assert.strictEqual(calls[0].body.dimensions, undefined);
  assert.strictEqual(calls[0].body.instruction, undefined);

  // build: explicitly selects Qwen3-VL with dimensions=64 and Qwen query instruction
  calls.length = 0;
  const rBuild = await convindex.search(ctx, 'cherry festival', {
    mode: 'semantic',
    searchSpace: 'build',
    post: stubPost,
  });
  assert.strictEqual(rBuild.ok, true);
  assert.deepStrictEqual(rBuild.space, { model: 'Qwen/Qwen3-VL-Embedding-8B', dims: 64 });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].url, 'http://127.0.0.1:11435/api/embed');
  assert.strictEqual(calls[0].body.model, 'Qwen/Qwen3-VL-Embedding-8B');
  assert.strictEqual(calls[0].body.dimensions, 64);
  assert.strictEqual(calls[0].body.instruction, convindex.DEFAULT_QWEN_QUERY_INSTRUCTION);

  // Finish remaining 2 chunks in Qwen3-VL -> 3 vs 3 tie -> auto STILL picks legacy!
  await convindex.build(ctx, { embedOnly: true, post: stubPost });
  calls.length = 0;
  const rTie = await convindex.search(ctx, 'banana bread', { mode: 'semantic', post: stubPost });
  assert.strictEqual(rTie.ok, true);
  assert.deepStrictEqual(rTie.space, { model: 'bge-m3', dims: 8 });

  // Add 4th chat and embed ONLY in Qwen3-VL -> 4 > 3 -> auto switches to Qwen3-VL!
  writeClaude(ctx, 'c4', [
    {
      type: 'user',
      timestamp: '2026-10-04T10:00:00Z',
      message: { role: 'user', content: 'Topic quasar nebula astronomy.' },
    },
  ]);
  await convindex.build(ctx, { embed: true, post: stubPost });

  calls.length = 0;
  const rAutoWinner = await convindex.search(ctx, 'quasar nebula', { mode: 'hybrid', post: stubPost });
  assert.strictEqual(rAutoWinner.ok, true);
  assert.deepStrictEqual(rAutoWinner.space, { model: 'Qwen/Qwen3-VL-Embedding-8B', dims: 64 });
  assert.strictEqual(calls[0].url, 'http://127.0.0.1:11435/api/embed');
  assert.strictEqual(calls[0].body.model, 'Qwen/Qwen3-VL-Embedding-8B');
  assert.strictEqual(calls[0].body.dimensions, 64);
  assert.strictEqual(calls[0].body.instruction, convindex.DEFAULT_QWEN_QUERY_INSTRUCTION);

  // Custom conv.queryInstruction overrides default for queries only
  config.set(ctx, 'conv.queryInstruction', 'Custom retrieval instruction.');
  calls.length = 0;
  await convindex.search(ctx, 'quasar nebula', { mode: 'semantic', post: stubPost });
  assert.strictEqual(calls[0].body.instruction, 'Custom retrieval instruction.');
  config.unset(ctx, 'conv.queryInstruction');

  // 'legacy' still picks legacy, and c4 (which has NO legacy vector) still scores lexically in hybrid mode!
  calls.length = 0;
  const rLegFallback = await convindex.search(ctx, 'quasar', {
    mode: 'hybrid',
    searchSpace: 'legacy',
    post: stubPost,
  });
  assert.strictEqual(rLegFallback.ok, true);
  assert.deepStrictEqual(rLegFallback.space, { model: 'bge-m3', dims: 8 });
  assert.strictEqual(rLegFallback.hits[0].id, 'claude:local:c4');

  // Unsetting config returns search and builds to legacy with its vectors intact
  const qSpaceHash = convindex.buildSpaceOf(ctx).hash;
  config.unset(ctx, 'conv.embedModel');
  config.unset(ctx, 'conv.embedUrl');
  config.unset(ctx, 'conv.embedDims');
  assert.strictEqual(fs.existsSync(convindex.spaceVecPath(ctx, qSpaceHash)), true, 'other space is not deleted');

  calls.length = 0;
  const rBack = await convindex.search(ctx, 'apple pruning', { mode: 'semantic', post: stubPost });
  assert.strictEqual(rBack.ok, true);
  assert.deepStrictEqual(rBack.space, { model: 'bge-m3', dims: 8 });
  const rBuildBack = await convindex.build(ctx, { embedOnly: true, post: stubPost });
  assert.strictEqual(rBuildBack.embedded, 1, 'only c4 was missing from legacy store');
});

test('FAB-3634 status JSON, rate/ETA per space, CLI --spaces / search / context, and MCP tools', async function () {
  const http = await import('http');
  const ctx = ctxFor();
  writeClaude(ctx, 's1', [
    {
      type: 'user',
      timestamp: '2026-10-01T10:00:00Z',
      message: { role: 'user', content: 'Kubernetes rollout strategy canary.' },
    },
  ]);
  writeClaude(ctx, 's2', [
    {
      type: 'user',
      timestamp: '2026-10-02T10:00:00Z',
      message: { role: 'user', content: 'Postgres vacuum autovacuum tuning.' },
    },
  ]);

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => {
      body += d;
    });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      const dim = parsed.dimensions || 8;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: parsed.model, embeddings: parsed.input.map(() => Array(dim).fill(0.5)) }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const embedUrl = 'http://127.0.0.1:' + server.address().port + '/api/embed';
  try {
    let now = Date.UTC(2026, 11, 10, 12, 0, 0);
    // Legacy build via default URL overridden by stub url option
    await convindex.build(ctx, {
      embed: true,
      clock: () => now,
      post: async (_u, b) => ({ model: b.model, embeddings: b.input.map(() => Array(8).fill(0.5)) }),
    });

    // Configure second space pointing at local loopback server with 32 dims, partial (1 of 2)
    config.set(ctx, 'conv.embedUrl', embedUrl);
    config.set(ctx, 'conv.embedModel', 'Qwen/Qwen3-VL-Embedding-8B');
    config.set(ctx, 'conv.embedDims', '32');
    await convindex.build(ctx, {
      embedOnly: true,
      maxEmbedSources: 1,
      clock: () => now,
      post: async (_u, b) => ({ model: b.model, embeddings: b.input.map(() => Array(32).fill(0.5)) }),
    });

    const st = convindex.status(ctx, { clock: () => now + 60000 });
    assert.strictEqual(st.spaces.length, 2);
    const legSp = st.spaces.find((s) => s.isLegacy);
    const bldSp = st.spaces.find((s) => s.isBuild);
    assert.ok(legSp && bldSp);
    assert.strictEqual(legSp.embeddedChunks, 2);
    assert.strictEqual(legSp.totalChunks, 2);
    assert.strictEqual(legSp.dims, 8);
    assert.strictEqual(legSp.searchActive, true);
    assert.strictEqual('embedRate' in legSp, false, 'rate/ETA only on build space');
    assert.strictEqual('embedEta' in legSp, false, 'rate/ETA only on build space');

    assert.strictEqual(bldSp.embeddedChunks, 1);
    assert.strictEqual(bldSp.totalChunks, 2);
    assert.strictEqual(bldSp.dims, 32);
    assert.strictEqual(bldSp.searchActive, false);
    assert.strictEqual(bldSp.embedRate, 1);
    assert.ok(typeof bldSp.embedEta === 'string' && !Number.isNaN(Date.parse(bldSp.embedEta)));
    assert.ok(bldSp.bytes > 0);

    // CLI status + --spaces + search --json + context --json (now finish Qwen so search hits live HTTP server)
    const fin = await runCliAsync(ctx, ['conv', 'index', '--embed-only']);
    assert.strictEqual(fin.status, 0, fin.stderr);

    const cliStatus = runCli(ctx, ['conv', 'status', '--json']);
    assert.strictEqual(cliStatus.status, 0, cliStatus.stderr);
    const cliStJson = JSON.parse(cliStatus.stdout);
    assert.strictEqual(cliStJson.spaces.length, 2);

    const cliSpaces = runCli(ctx, ['conv', 'index', '--spaces', '--json']);
    assert.strictEqual(cliSpaces.status, 0, cliSpaces.stderr);
    const spJson = JSON.parse(cliSpaces.stdout);
    assert.strictEqual(spJson.main.length, 2);
    assert.ok(spJson.totalBytes > 0);

    // Legacy has 2 chunks and Qwen has 2 chunks -> tie goes to legacy, unless searchSpace=build
    config.set(ctx, 'conv.searchSpace', 'build');
    const cliSearch = await runCliAsync(ctx, ['conv', 'search', 'kubernetes', '--semantic', '--json']);
    assert.strictEqual(cliSearch.status, 0, cliSearch.stderr);
    assert.deepStrictEqual(JSON.parse(cliSearch.stdout).space, { model: 'Qwen/Qwen3-VL-Embedding-8B', dims: 32 });

    const cliContext = await runCliAsync(ctx, ['conv', 'context', 'kubernetes', '--hybrid', '--json']);
    assert.strictEqual(cliContext.status, 0, cliContext.stderr);
    assert.deepStrictEqual(JSON.parse(cliContext.stdout).space, { model: 'Qwen/Qwen3-VL-Embedding-8B', dims: 32 });

    // MCP keyflip_conv_status, keyflip_conv_search, keyflip_conv_context
    const mcpLines = await mcpSession(ctx, [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'keyflip_conv_status', arguments: {} } },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'keyflip_conv_search', arguments: { query: 'kubernetes', mode: 'semantic' } },
      },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'keyflip_conv_context', arguments: { query: 'kubernetes', mode: 'hybrid' } },
      },
    ]);
    const mcpSt = JSON.parse(mcpLines[1].result.content[0].text);
    const mcpSearch = JSON.parse(mcpLines[2].result.content[0].text);
    const mcpContext = JSON.parse(mcpLines[3].result.content[0].text);
    assert.strictEqual(mcpSt.spaces.length, 2);
    assert.deepStrictEqual(mcpSearch.space, { model: 'Qwen/Qwen3-VL-Embedding-8B', dims: 32 });
    assert.deepStrictEqual(mcpContext.space, { model: 'Qwen/Qwen3-VL-Embedding-8B', dims: 32 });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('FAB-3634 recall.semanticSearch honors conv.embed* config and sends instruction on query only', async function () {
  const ctx = ctxFor();
  memory.save(ctx, 'k1', 'OAuth token refresh retry backoff.', { session: 'k1' });
  config.set(ctx, 'conv.embedUrl', 'http://127.0.0.1:11435/api/embed');
  config.set(ctx, 'conv.embedModel', 'Qwen/Qwen3-VL-Embedding-8B');
  config.set(ctx, 'conv.embedDims', '64');

  const seen = [];
  const post = async function (url, body) {
    seen.push({ url: url, body: body });
    return { embeddings: body.input.map(() => Array(64).fill(0.5)) };
  };
  const r = await recall.semanticSearch(ctx, 'token refresh', { post: post });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(seen.length, 2);
  // First call = keepsake doc: dimensions=64, NO instruction
  assert.strictEqual(seen[0].url, 'http://127.0.0.1:11435/api/embed');
  assert.strictEqual(seen[0].body.model, 'Qwen/Qwen3-VL-Embedding-8B');
  assert.strictEqual(seen[0].body.dimensions, 64);
  assert.strictEqual(seen[0].body.instruction, undefined);
  // Second call = query: dimensions=64 AND Qwen query instruction
  assert.strictEqual(seen[1].url, 'http://127.0.0.1:11435/api/embed');
  assert.strictEqual(seen[1].body.dimensions, 64);
  assert.strictEqual(seen[1].body.instruction, convindex.DEFAULT_QWEN_QUERY_INSTRUCTION);
});

test('FAB-3634 + FAB-3557: rescrub drops re-masked sources from every space store, keeps clean ones', async function () {
  const ctx = ctxFor();
  writeClaude(ctx, 'dirty-chat', [
    {
      type: 'user',
      timestamp: '2026-10-01T10:00:00Z',
      message: { role: 'user', content: 'Deploy note PLACEHOLDER_TOKEN here.' },
    },
  ]);
  writeClaude(ctx, 'clean-chat', [
    {
      type: 'user',
      timestamp: '2026-10-02T10:00:00Z',
      message: { role: 'user', content: 'Nothing secret in this one.' },
    },
  ]);
  const post = async (_url, body) => ({ model: body.model, embeddings: body.input.map(() => Array(16).fill(0.5)) });
  // The legacy store first (as on the owner's machine), then a second space beside it.
  assert.strictEqual((await convindex.build(ctx, { embed: true, post: post })).ok, true);
  config.set(ctx, 'conv.embedUrl', 'http://127.0.0.1:11435/api/embed');
  config.set(ctx, 'conv.embedModel', 'Qwen/Qwen3-VL-Embedding-8B');
  const space = convindex.buildSpaceOf(ctx);
  const built = await convindex.build(ctx, { embed: true, post: post });
  assert.strictEqual(built.ok, true);
  const dirtyId = 'claude:local:dirty-chat';
  const cleanId = 'claude:local:clean-chat';
  const vecDoc = () => convindex.readSpaceVec(ctx, space.hash);
  assert.ok(vecDoc().rows[dirtyId] && vecDoc().rows[cleanId], 'both sources have space vectors');
  assert.ok(fs.existsSync(convindex.spaceVectorPath(ctx, space.hash, dirtyId, 'f32')));

  // An older chunk that still holds an unmasked token (built at runtime: no secret-shaped literal in the repo).
  const fake = 'ghp_' + 'x'.repeat(36);
  const file = convindex.chunkPath(ctx, dirtyId);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split('PLACEHOLDER_TOKEN').join(fake), { mode: 0o600 });
  const m = convindex.readMeta(ctx);
  m.sources[dirtyId].chunkBytes = fs.statSync(file).size;
  m.sources[dirtyId].chunkHashes = convindex.readChunks(file).map((c) => c.h);
  fs.writeFileSync(convindex.metaPath(ctx), JSON.stringify(m, null, 2) + '\n', { mode: 0o600 });

  const res = await convindex.rescrub(ctx, {});
  assert.ok(res.ok !== false, JSON.stringify(res));
  assert.ok(!fs.readFileSync(file, 'utf8').includes(fake), 'the chunk is re-masked');
  assert.ok(!fs.existsSync(convindex.spaceVectorPath(ctx, space.hash, dirtyId, 'f32')), 'space vector file dropped');
  assert.strictEqual(vecDoc().rows[dirtyId], undefined, 'space vec.json row dropped');
  assert.ok(vecDoc().rows[cleanId], 'the clean source keeps its space vector');
  assert.ok(fs.existsSync(convindex.spaceVectorPath(ctx, space.hash, cleanId, 'f32')));
});
