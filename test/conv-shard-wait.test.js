// FAB-4803: normal index runs skip embedding while a shard runs, and --wait-lock waits for build.lock.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import path from 'path';
import cp from 'child_process';
import { fileURLToPath } from 'url';
import { fileBackendWithoutKeychain, homeEnv, makeCtx, slow } from './helpers.js';
import * as convindex from '../src/convindex.js';
import {
  convBuildExitCode,
  convReportText,
  convShardWaitLoop,
  parseConvWaitLock,
  validateConvWaitLock,
} from '../src/cli.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');

function ctxFor() {
  const ctx = makeCtx();
  ctx.env = {};
  return ctx;
}

function writeClaudeChat(ctx, id, text) {
  const dir = path.join(ctx.home, '.claude', 'projects', '-work-proj');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, id + '.jsonl');
  fs.writeFileSync(
    file,
    JSON.stringify({
      type: 'user',
      timestamp: '2026-10-01T10:00:00Z',
      message: { role: 'user', content: text },
    }) + '\n',
  );
  return file;
}

async function startCountingEmbedServer() {
  let hits = 0;
  const server = http.createServer(function (req, res) {
    let body = '';
    req.on('data', function (chunk) {
      body += chunk;
    });
    req.on('end', function () {
      hits++;
      let parsed = {};
      try {
        parsed = JSON.parse(body || '{}');
      } catch {
        parsed = {};
      }
      const inputs = Array.isArray(parsed.input) ? parsed.input : [];
      const vectors = inputs.map(function () {
        return Array(8).fill(0.5);
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: parsed.model || 'bge-m3', embeddings: vectors }));
    });
  });
  await new Promise(function (resolve, reject) {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  return {
    url: 'http://127.0.0.1:' + addr.port + '/api/embed',
    hits: function () {
      return hits;
    },
    close: function () {
      return new Promise(function (resolve) {
        server.close(resolve);
      });
    },
  };
}

function spawnSleepingHolder() {
  const child = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  const exited = new Promise(function (resolve) {
    child.once('exit', resolve);
  });
  return {
    pid: child.pid,
    stop: async function () {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already exited */
      }
      await exited;
    },
  };
}

function writeShardLock(ctx, shard, payloadTextOrObj) {
  const file = convindex.embedLockPath(ctx, shard);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = typeof payloadTextOrObj === 'string' ? payloadTextOrObj : JSON.stringify(payloadTextOrObj) + '\n';
  fs.writeFileSync(file, text);
  return file;
}

function runCliSync(home, args) {
  fileBackendWithoutKeychain(home);
  return cp.spawnSync(process.execPath, [BIN].concat(args), {
    env: homeEnv(home),
    encoding: 'utf8',
    timeout: 15000,
  });
}

test('K1: live shard lock causes normal --embed build to index only and record embedSkipped', async function () {
  const ctx = ctxFor();
  writeClaudeChat(ctx, 'shard-skip-1', 'Normal run indexes while shard embeds.');
  const server = await startCountingEmbedServer();
  ctx.env.KEYFLIP_EMBED_URL = server.url;
  const holder1 = spawnSleepingHolder();
  const holder2 = spawnSleepingHolder();
  try {
    writeShardLock(
      ctx,
      { k: 2, n: 2 },
      {
        pid: holder2.pid,
        startedAt: new Date().toISOString(),
        updatedAt: Date.now(),
        shard: { k: 2, n: 2 },
        token: crypto.randomUUID(),
      },
    );
    writeShardLock(
      ctx,
      { k: 1, n: 2 },
      {
        pid: holder1.pid,
        startedAt: new Date().toISOString(),
        updatedAt: Date.now(),
        shard: { k: 1, n: 2 },
        token: crypto.randomUUID(),
      },
    );
    const logs = [];
    const r = await convindex.build(ctx, {
      embed: true,
      log: function (line) {
        logs.push(line);
      },
    });
    assert.equal(r.ok, true);
    assert.equal(r.indexed, 1);
    assert.deepEqual(r.embedSkipped, { reason: 'shards-running', shards: ['1/2', '2/2'] });
    assert.equal(r.embedding, null);
    assert.equal(r.embedded, 0);
    assert.equal(server.hits(), 0);
    assert.ok(
      logs.some(function (l) {
        return l.includes('embedding skipped: sharded embedding is running (1/2, 2/2); this run only indexes');
      }),
    );
    const text = convReportText(ctx, Object.assign({ ms: 100 }, r));
    assert.ok(text.includes('Embedding skipped: sharded embedding is running (1/2, 2/2); this run only indexed.'));
  } finally {
    await holder1.stop();
    await holder2.stop();
    await server.close();
  }
});

test('K2: with no shard lock, normal --embed build embeds and sets no embedSkipped', async function () {
  const ctx = ctxFor();
  writeClaudeChat(ctx, 'normal-embed-1', 'Normal embedding runs when no shard lock exists.');
  const server = await startCountingEmbedServer();
  ctx.env.KEYFLIP_EMBED_URL = server.url;
  try {
    const r = await convindex.build(ctx, { embed: true });
    assert.equal(r.ok, true);
    assert.equal(r.indexed, 1);
    assert.equal(r.embedSkipped, undefined);
    assert.ok(r.embedding && r.embedding.sources >= 1);
    assert.ok(server.hits() > 0);
  } finally {
    await server.close();
  }
});

test('K3: stale dead-pid or corrupt non-JSON shard lock does not stop normal embedding', async function () {
  const server = await startCountingEmbedServer();
  try {
    const ctxDead = ctxFor();
    ctxDead.env.KEYFLIP_EMBED_URL = server.url;
    writeClaudeChat(ctxDead, 'stale-dead-1', 'Dead pid shard lock should be ignored.');
    const deadHolder = spawnSleepingHolder();
    const deadPid = deadHolder.pid;
    await deadHolder.stop();
    writeShardLock(
      ctxDead,
      { k: 1, n: 2 },
      {
        pid: deadPid,
        startedAt: new Date().toISOString(),
        updatedAt: Date.now(),
        shard: { k: 1, n: 2 },
        token: crypto.randomUUID(),
      },
    );
    const hitsBeforeDead = server.hits();
    const rDead = await convindex.build(ctxDead, { embed: true });
    assert.equal(rDead.embedSkipped, undefined);
    assert.ok(server.hits() > hitsBeforeDead);

    const ctxCorrupt = ctxFor();
    ctxCorrupt.env.KEYFLIP_EMBED_URL = server.url;
    writeClaudeChat(ctxCorrupt, 'stale-corrupt-1', 'Non-JSON shard lock should be ignored.');
    writeShardLock(ctxCorrupt, { k: 1, n: 2 }, '{not valid json');
    const hitsBeforeCorrupt = server.hits();
    const rCorrupt = await convindex.build(ctxCorrupt, { embed: true });
    assert.equal(rCorrupt.embedSkipped, undefined);
    assert.ok(server.hits() > hitsBeforeCorrupt);
  } finally {
    await server.close();
  }
});

test('K4: convShardWaitLoop retries busy build lock with 15s polls and returns lockWait.rounds', async function () {
  let fakeNow = Date.UTC(2026, 11, 15, 10, 0, 0);
  let buildCalls = 0;
  const peekResults = [{ pid: 42 }, { pid: 42 }, null];
  const sleeps = [];
  const lines = [];

  const res = await convShardWaitLoop({
    shard: '1/2',
    waitMinutes: 10,
    now: function () {
      return fakeNow;
    },
    sleep: async function (ms) {
      sleeps.push(ms);
      fakeNow += ms;
    },
    peekBuildLock: async function () {
      return peekResults.shift();
    },
    build: async function () {
      buildCalls++;
      if (buildCalls === 1) {
        return {
          ok: true,
          embedOnly: true,
          busy: true,
          busyPid: 42,
          message: 'another conv index run is in progress (pid 42); this one did nothing',
          embedded: 0,
          embedding: null,
        };
      }
      return {
        ok: true,
        embedOnly: true,
        embedded: 4,
        embedding: { sources: 4, chunks: 10, reembeddedChunks: 0 },
      };
    },
    write: function (line) {
      lines.push(line);
    },
  });

  assert.equal(buildCalls, 2);
  assert.deepEqual(sleeps, [15000, 15000, 15000]);
  assert.deepEqual(lines, ['waiting for the build lock (pid 42) before shard 1/2 goes on']);
  assert.deepEqual(res.lockWait, { rounds: 2, waitedMs: 45000 });
  assert.equal(res.lockWait.gaveUp, undefined);
  assert.equal(res.embedded, 4);
  assert.equal(convBuildExitCode(res), 0);
});

test('K5: convShardWaitLoop resumes after mid-run build-lock yield, excludes build time, and sums counts', async function () {
  let fakeNow = Date.UTC(2026, 11, 15, 10, 0, 0);
  let buildCalls = 0;
  const sleeps = [];
  const lines = [];

  const res = await convShardWaitLoop({
    shard: '2/2',
    waitMinutes: 15,
    now: function () {
      return fakeNow;
    },
    sleep: async function (ms) {
      sleeps.push(ms);
      fakeNow += ms;
    },
    peekBuildLock: async function () {
      return null;
    },
    build: async function () {
      buildCalls++;
      if (buildCalls === 1) {
        // Simulate 45 minutes of embedding before yielding to a concurrent build lock.
        fakeNow += 45 * 60 * 1000;
        return {
          ok: true,
          embedOnly: true,
          embedded: 2,
          embedding: { sources: 2, chunks: 5, reembeddedChunks: 1 },
          stopped: {
            reason: 'build-lock',
            pid: 77,
            message: 'yielding to conv index build/rescrub (pid 77)',
          },
        };
      }
      return {
        ok: true,
        embedOnly: true,
        embedded: 3,
        embedding: { sources: 3, chunks: 7, reembeddedChunks: 0, remainingSources: 0 },
      };
    },
    write: function (line) {
      lines.push(line);
    },
  });

  assert.equal(buildCalls, 2);
  assert.deepEqual(sleeps, [15000]);
  assert.deepEqual(lines, ['waiting for the build lock (pid 77) before shard 2/2 goes on']);
  assert.deepEqual(res.lockWait, { rounds: 2, waitedMs: 15000 });
  assert.equal(res.embedded, 5);
  assert.equal(res.embedding.sources, 5);
  assert.equal(res.embedding.chunks, 12);
  assert.equal(res.embedding.reembeddedChunks, 1);
  assert.equal(res.embedding.remainingSources, 0);
  assert.equal(convBuildExitCode(res), 0);
});

test('K6: convShardWaitLoop gives up after waitMinutes and maps to exit code 75, including deadline race', async function () {
  let fakeNow = Date.UTC(2026, 11, 15, 10, 0, 0);
  const sleeps = [];
  const lines = [];
  let buildCalls = 0;

  const res = await convShardWaitLoop({
    shard: '1/2',
    waitMinutes: 1,
    now: function () {
      return fakeNow;
    },
    sleep: async function (ms) {
      sleeps.push(ms);
      fakeNow += ms;
    },
    peekBuildLock: async function () {
      return { pid: 99 };
    },
    build: async function () {
      buildCalls++;
      return {
        ok: true,
        embedOnly: true,
        busy: true,
        busyPid: 99,
        message: 'another conv index run is in progress (pid 99); this one did nothing',
        embedded: 0,
        embedding: null,
      };
    },
    write: function (line) {
      lines.push(line);
    },
  });

  assert.equal(buildCalls, 1);
  assert.equal(sleeps.length, 4);
  assert.deepEqual(res.lockWait, { gaveUp: true, waitedMs: 60000, pid: 99 });
  assert.equal(
    lines[lines.length - 1],
    'gave up after 1 min waiting for the build lock (pid 99); nothing more was embedded',
  );
  assert.equal(convBuildExitCode(res), 75);

  // Deadline race: lock clears right at 60s, but another build grabs build.lock before build() runs.
  let raceNow = Date.UTC(2026, 11, 15, 11, 0, 0);
  let peekCount = 0;
  let raceBuilds = 0;
  const raceLines = [];
  const raceRes = await convShardWaitLoop({
    shard: '1/2',
    waitMinutes: 1,
    now: function () {
      return raceNow;
    },
    sleep: async function (ms) {
      raceNow += ms;
    },
    peekBuildLock: async function () {
      peekCount++;
      return peekCount < 4 ? { pid: 99 } : null;
    },
    build: async function () {
      raceBuilds++;
      return {
        ok: true,
        embedOnly: true,
        busy: true,
        busyPid: raceBuilds === 1 ? 99 : 101,
        message: 'another conv index run is in progress',
      };
    },
    write: function (line) {
      raceLines.push(line);
    },
  });

  assert.equal(raceBuilds, 2);
  assert.deepEqual(raceRes.lockWait, { gaveUp: true, waitedMs: 60000, pid: 101 });
  assert.ok(raceLines.some((l) => l.includes('gave up after 1 min waiting for the build lock (pid 101)')));
  assert.equal(convBuildExitCode(raceRes), 75);
});

test('K7: signal during wait stops immediately with exit code 143/130 (unit + live CLI SIGTERM)', async function () {
  let fakeNow = Date.UTC(2026, 11, 15, 10, 0, 0);
  let buildCalls = 0;
  let sig = null;
  const lines = [];

  const resTerm = await convShardWaitLoop({
    shard: '1/2',
    waitMinutes: 10,
    now: function () {
      return fakeNow;
    },
    sleep: async function (ms) {
      fakeNow += ms;
      sig = 'SIGTERM';
    },
    signalled: function () {
      return sig;
    },
    peekBuildLock: async function () {
      throw new Error('peekBuildLock must not run after signal');
    },
    build: async function () {
      buildCalls++;
      return { ok: true, embedOnly: true, busy: true, busyPid: 55, message: 'busy' };
    },
    write: function (line) {
      lines.push(line);
    },
  });

  assert.equal(buildCalls, 1);
  assert.equal(resTerm.lockWait.signal, 'SIGTERM');
  assert.equal(convBuildExitCode(resTerm), 143);
  assert.ok(lines.includes('wait for the build lock ended by signal; nothing more was started'));

  let sigInt = 'SIGINT';
  const resInt = await convShardWaitLoop({
    shard: '1/2',
    waitMinutes: 10,
    now: function () {
      return fakeNow;
    },
    sleep: async function () {},
    signalled: function () {
      return sigInt;
    },
    peekBuildLock: async function () {
      return { pid: 55 };
    },
    build: async function () {
      return { ok: true, embedOnly: true, busy: true, busyPid: 55, message: 'busy' };
    },
    write: function () {},
  });
  assert.equal(resInt.lockWait.signal, 'SIGINT');
  assert.equal(convBuildExitCode(resInt), 130);

  // Live CLI SIGTERM test: aborts the 15s wait timer immediately and keeps --json stdout valid.
  const ctx = ctxFor();
  fileBackendWithoutKeychain(ctx.home);
  const holder = spawnSleepingHolder();
  const lockFile = convindex.buildLockPath(ctx);
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(
    lockFile,
    JSON.stringify({ pid: holder.pid, startedAt: new Date().toISOString(), token: 'live-cli-sigterm' }) + '\n',
  );
  let child = null;
  try {
    const tStart = Date.now();
    child = cp.spawn(
      process.execPath,
      [BIN, 'conv', 'index', '--embed-only', '--shard', '1/2', '--wait-lock', '1', '--json'],
      { env: homeEnv(ctx.home), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    let sentTerm = false;
    child.stdout.on('data', function (d) {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', function (d) {
      stderr += d.toString('utf8');
      if (!sentTerm && stderr.includes('waiting for the build lock')) {
        sentTerm = true;
        child.kill('SIGTERM');
      }
    });
    const code = await new Promise(function (resolve, reject) {
      const timer = setTimeout(function () {
        reject(new Error('CLI did not exit in time after SIGTERM; stderr=' + stderr));
      }, 10000);
      child.once('exit', function (exitCode) {
        clearTimeout(timer);
        resolve(exitCode);
      });
    });
    const elapsedMs = Date.now() - tStart;
    assert.equal(sentTerm, true, 'expected waiting line on stderr before SIGTERM');
    assert.equal(code, 143);
    assert.ok(elapsedMs < Math.min(8000 * slow(), 50000), 'expected fast abort on SIGTERM, got ' + elapsedMs + 'ms');
    assert.ok(stderr.includes('wait for the build lock ended by signal; nothing more was started'));
    const parsed = JSON.parse(stdout.trim());
    assert.equal(parsed.lockWait.signal, 'SIGTERM');
  } finally {
    if (child && child.exitCode == null) {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }
    await holder.stop();
  }
});

test('K8: build/peek errors propagate without retry, and shard-lock contention does not trigger build-lock wait', async function () {
  let calls = 0;
  await assert.rejects(function () {
    return convShardWaitLoop({
      shard: '1/2',
      waitMinutes: 5,
      sleep: async function () {
        throw new Error('sleep must not run');
      },
      peekBuildLock: async function () {
        return null;
      },
      build: async function () {
        calls++;
        throw new Error('boom from build');
      },
    });
  }, /boom from build/);
  assert.equal(calls, 1);

  await assert.rejects(function () {
    return convShardWaitLoop({
      shard: '1/2',
      waitMinutes: 5,
      sleep: async function () {},
      peekBuildLock: async function () {
        throw new Error('lock read failed');
      },
      build: async function () {
        return { ok: true, busy: true, busyPid: 12 };
      },
    });
  }, /lock read failed/);

  // Shard-lock contention (embedding.busy without report.busy) must NOT enter wait loop.
  let shardCalls = 0;
  const shardContention = await convShardWaitLoop({
    shard: '1/2',
    waitMinutes: 5,
    sleep: async function () {
      throw new Error('must not wait for shard contention');
    },
    peekBuildLock: async function () {
      return null;
    },
    build: async function () {
      shardCalls++;
      return {
        ok: true,
        embedOnly: true,
        embedded: 0,
        embedding: { busy: true, busyPid: 88, busyReason: 'shard-running' },
      };
    },
  });
  assert.equal(shardCalls, 1);
  assert.equal(shardContention.lockWait.rounds, 1);
  assert.equal(shardContention.lockWait.waitedMs, 0);
});

test('K9 & Own Check #1: CLI flag validation and closed-set parser reject all invalid --wait-lock forms', function () {
  const ctx = ctxFor();
  const cases = [
    {
      args: ['conv', 'index', '--embed-only', '--shard', '1/2', '--wait-lock'],
      expectErr: '--wait-lock needs a number >= 1',
    },
    {
      args: ['conv', 'index', '--wait-lock', '5'],
      expectErr: '--wait-lock requires --embed-only --shard k/n',
    },
    {
      args: ['conv', 'index', '--shard', '1/2', '--wait-lock', '5'],
      expectErr: '--wait-lock requires --embed-only --shard k/n',
    },
    {
      args: ['conv', 'index', '--embed-only', '--wait-lock', '5'],
      expectErr: '--wait-lock requires --embed-only --shard k/n',
    },
    {
      args: ['conv', 'index', '--wait-lock', '--embed-only', '--shard', '1/2'],
      expectErr: '--wait-lock needs a number >= 1',
    },
    {
      args: ['conv', 'index', '--embed-only', '--shard', '1/2', '--wait-lock', '0'],
      expectErr: '--wait-lock needs a number >= 1',
    },
    {
      args: ['conv', 'index', '--embed-only', '--shard', '1/2', '--wait-lock', 'abc'],
      expectErr: '--wait-lock needs a number >= 1',
    },
    {
      args: ['conv', 'index', '--embed-only', '--shard', '1/2', '--wait-lock', '1441'],
      expectErr: '--wait-lock needs a number >= 1',
    },
  ];
  for (const c of cases) {
    const res = runCliSync(ctx.home, c.args);
    assert.equal(res.status, 1, 'expected exit 1 for ' + c.args.join(' ') + '; stderr=' + res.stderr);
    assert.ok(res.stderr.includes(c.expectErr), 'expected "' + c.expectErr + '" in stderr: ' + res.stderr);
  }

  // Closed-set parser checks (10 invented forms).
  assert.deepEqual(parseConvWaitLock(['--wait-lock=5']), { present: true, value: 5 });
  assert.deepEqual(validateConvWaitLock(['--embed-only', '--shard', '1/2', '--wait-lock=5']), {
    waitMinutes: 5,
    shard: '1/2',
  });
  assert.deepEqual(parseConvWaitLock(['--wait-lock', '5', '--wait-lock', '10']), { present: true, value: 10 });
  const badForms = [
    ['--wait-lock='],
    ['--wait-lock', '5\n'],
    ['--wait-lock', '5abc'],
    ['--wait-lock', 'İ5'],
    ['--wait-lock', 'ı'],
    ['--wait-lock', '0'],
    ['--wait-lock', ''],
    ['--wait-lock', '1'.repeat(30000)],
    ['--wait-lock', '5', '--wait-lock', 'bad'],
  ];
  for (const argv of badForms) {
    assert.throws(function () {
      parseConvWaitLock(argv);
    }, /--wait-lock needs a number >= 1/);
  }
});
