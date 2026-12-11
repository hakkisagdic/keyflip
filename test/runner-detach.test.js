import { test } from 'node:test';
import assert from 'node:assert';
import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx, psSkipReason, slow } from './helpers.js';
import * as runner from '../src/runner.js';
import * as ledger from '../src/ledger.js';
import * as runnercli from '../src/runnercli.js';
import * as mcp from '../src/mcp.js';
import * as config from '../src/config.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
const POSIX = process.platform !== 'win32';
const NEEDS_PS = POSIX ? psSkipReason() : 'POSIX-only: runner process groups';

function sleep(ms) {
  return new Promise(function (r) {
    setTimeout(r, ms);
  });
}

async function until(fn, ms, what) {
  const end = Date.now() + (ms || 5000);
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting for ' + (what || 'condition'));
    await sleep(25);
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM');
  }
}

function groupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM');
  }
}

// For "the client left nothing behind": ESRCH proves the group is empty; EPERM proves nothing (a sandboxed gate may
// not signal groups at all), so it reads as unknown rather than alive.
function groupGone(pgid) {
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (e) {
    if (e && e.code === 'ESRCH') return true;
    return 'unknown';
  }
}

function makeFakeSpawn() {
  let nextPid = 70000;
  const byPid = new Map();
  const spawned = [];
  const spawnFn = function (cmd, args, opts) {
    const c = new EventEmitter();
    c.pid = ++nextPid;
    c.cmd = [cmd].concat(args || []);
    c.opts = opts;
    c.unref = function () {
      /* ignore */
    };
    byPid.set(c.pid, c);
    spawned.push(c);
    return c;
  };
  return {
    spawn: spawnFn,
    spawned: spawned,
    exitPid: function (pid, code, signal) {
      const c = byPid.get(pid);
      if (c) c.emit('exit', code === undefined ? 0 : code, signal || null);
    },
  };
}

function runIo() {
  const out = { printed: [], failed: null };
  return {
    out,
    io: {
      JSON_MODE: false,
      print: (l) => out.printed.push(String(l)),
      jsonOut: () => {},
      fail: (m) => {
        out.failed = String(m);
      },
    },
  };
}

function runJsonIo() {
  const out = { printed: [], json: null, failed: null };
  return {
    out,
    io: {
      JSON_MODE: true,
      print: (l) => out.printed.push(String(l)),
      jsonOut: (obj) => {
        out.json = obj;
      },
      fail: (m) => {
        out.failed = String(m);
      },
    },
  };
}

function envFor(ctx, extra) {
  const env = Object.assign(
    {},
    process.env,
    {
      HOME: ctx.home,
      USERPROFILE: ctx.home,
      XDG_CONFIG_HOME: path.join(ctx.home, '.config'),
      KEYFLIP_CONFIG_DIR: ctx.configDir,
      KEYFLIP_TEST_OFFLINE: '1',
      KEYFLIP_VCS: 'off',
    },
    extra || {},
  );
  if (!extra || !Object.prototype.hasOwnProperty.call(extra, 'KEYFLIP_RUN_DETACH')) {
    delete env.KEYFLIP_RUN_DETACH;
  }
  return env;
}

function spawnCli(t, args, env, opts) {
  opts = opts || {};
  return new Promise(function (resolve) {
    const child = spawn(process.execPath, [BIN].concat(args), {
      env: env,
      detached: !!opts.detached,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += String(d);
    });
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    let closed = false;
    const timer = setTimeout(
      function () {
        if (!closed) {
          try {
            if (opts.detached && child.pid) process.kill(-child.pid, 'SIGKILL');
            else child.kill('SIGKILL');
          } catch {
            /* ignore */
          }
        }
      },
      opts.timeoutMs || 10000 * slow(),
    );
    t.after(function () {
      clearTimeout(timer);
      if (!closed && child.pid) {
        try {
          if (opts.detached) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }
    });
    child.on('close', function (code, signal) {
      closed = true;
      clearTimeout(timer);
      resolve({ pid: child.pid, code: code, signal: signal, stdout: stdout, stderr: stderr });
    });
  });
}

async function startRunner(t, ctx) {
  const child = spawn(process.execPath, [BIN, 'run', 'serve'], { env: envFor(ctx), stdio: 'ignore' });
  const exited = new Promise(function (r) {
    child.once('exit', r);
  });
  child.exited = exited;
  t.after(async function () {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await exited;
    }
  });
  await until(
    function () {
      const s = runner.runnerState(ctx);
      return s.alive && s.pid === child.pid;
    },
    30000,
    'the runner to serve',
  );
  return child;
}

function cleanupJobs(t, ctx) {
  t.after(function () {
    for (const j of runner.allJobs(ctx)) {
      if (j.runnerPid && j.pgid > 1 && alive(j.pid) && groupAlive(j.pgid)) {
        try {
          process.kill(-j.pgid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }
    }
  });
}

test('FAB-3830 acceptance: ceiling full, five detached submits return fast, stay queued, drain in order, and wait returns exit codes', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
  const prevExitCode = process.exitCode;
  try {
    const holder = await runner.submit(ctx, {
      owner: 'script:holder',
      cmd: ['sleep', '60'],
      cwd: ctx.home,
      env: {},
    });
    assert.strictEqual(holder.state, 'running');

    const ids = [];
    const limitMs = 2000 * slow();
    for (let i = 0; i < 5; i++) {
      const io = runIo();
      process.exitCode = 0;
      const t0 = Date.now();
      await runnercli.runCli(ctx, ['--owner', 'script:d' + i, '--detach', '--cwd', ctx.home, '--', 'cmd-' + i], io.io);
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < limitMs, 'detached submit ' + i + ' took ' + elapsed + 'ms >= ' + limitMs + 'ms');
      assert.strictEqual(io.out.failed, null);
      assert.strictEqual(process.exitCode, 0);
      const lines = io.out.printed;
      assert.strictEqual(lines.length, 4);
      assert.match(lines[0], /^j-\d{8}-\d{6}-[0-9a-f]{6}$/);
      const id = lines[0];
      ids.push(id);
      const validWaitLine =
        lines[1] === '  waiting for the runner to take it (detached)' ||
        /^ {2}waiting for a runner slot \(1\/1 busy, \d+ ahead\)$/.test(lines[1]);
      assert.ok(validWaitLine, 'unexpected waiting line: ' + lines[1]);
      const rec = runner.readJob(ctx, id);
      assert.ok(rec, 'job record must exist');
      assert.strictEqual(lines[2], '  log: ' + rec.log);
      assert.strictEqual(lines[3], '  keyflip run status ' + id + '   ·   keyflip run stop ' + id);
      assert.ok(fs.existsSync(runner.queueFile(ctx, id)), 'queue file exists for ' + id);
      assert.strictEqual(runner.status(ctx, id).id, id);
    }

    await until(
      function () {
        return ids.every(function (id) {
          const r = runner.readJob(ctx, id);
          return r && r.state === 'waiting';
        });
      },
      5000 * slow(),
      'all 5 detached jobs parked in waiting',
    );

    fake.exitPid(holder.pid, 0);

    const codes = [0, 3, 7, 11, 42];
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const running = await until(
        function () {
          const r = runner.readJob(ctx, id);
          return r && r.state === 'running' ? r : null;
        },
        5000 * slow(),
        'job ' + i + ' to start',
      );
      for (let j = i + 1; j < ids.length; j++) {
        assert.strictEqual(runner.readJob(ctx, ids[j]).state, 'waiting', 'later job must still wait');
      }
      assert.strictEqual(runner.slotsSummary(ctx).used, 1);
      fake.exitPid(running.pid, codes[i]);

      await until(
        function () {
          const r = runner.readJob(ctx, id);
          return r && r.state === 'exited';
        },
        5000 * slow(),
        'job ' + i + ' to exit',
      );
    }

    for (let i = 0; i < ids.length; i++) {
      const waitIo = runIo();
      process.exitCode = 0;
      await runnercli.runCli(ctx, ['wait', ids[i], '--poll-ms', '100'], waitIo.io);
      assert.strictEqual(waitIo.out.failed, null);
      assert.strictEqual(process.exitCode, codes[i], 'wait exit code for job ' + i);
    }
  } finally {
    process.exitCode = prevExitCode;
    ac.abort();
    await srv;
  }
});

test(
  'FAB-3830 acceptance: spawned CLI --detach processes exit fast with empty pid tree and drain in order',
  { skip: !POSIX && 'POSIX-only: process group check' },
  async function (t) {
    const ctx = makeCtx();
    config.set(ctx, 'runner.maxJobs', 1);
    const fake = makeFakeSpawn();
    const ac = new AbortController();
    const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
    try {
      const holder = await runner.submit(ctx, {
        owner: 'script:proc-holder',
        cmd: ['sleep', '60'],
        cwd: ctx.home,
        env: {},
      });
      assert.strictEqual(holder.state, 'running');

      const limitMs = 2000 * slow();
      const ids = [];
      for (let i = 0; i < 5; i++) {
        const t0 = Date.now();
        const res = await spawnCli(
          t,
          ['run', '--owner', 'script:proc-' + i, '--detach', '--cwd', ctx.home, '--', 'echo', String(i)],
          envFor(ctx),
          { detached: true },
        );
        const elapsed = Date.now() - t0;
        assert.strictEqual(res.code, 0, 'stderr: ' + res.stderr);
        assert.ok(elapsed < limitMs, 'spawned client ' + i + ' took ' + elapsed + 'ms >= ' + limitMs + 'ms');
        assert.strictEqual(alive(res.pid), false, 'client pid must be gone');
        assert.notStrictEqual(groupGone(res.pid), false, 'client pid tree must be empty');

        const lines = res.stdout.trimEnd().split('\n');
        assert.match(lines[0], /^j-\d{8}-\d{6}-[0-9a-f]{6}$/);
        assert.ok(lines[1].indexOf('  waiting for ') === 0, 'expected waiting line, got: ' + lines[1]);
        assert.ok(lines[2].indexOf('  log: ') === 0, 'expected log line, got: ' + lines[2]);
        assert.ok(lines[3].indexOf('keyflip run status ' + lines[0]) !== -1);
        ids.push(lines[0]);
        assert.ok(fs.existsSync(runner.queueFile(ctx, lines[0])));
        assert.ok(fs.existsSync(runner.jobFile(ctx, lines[0])));
      }

      await until(
        function () {
          return ids.every(function (id) {
            const r = runner.readJob(ctx, id);
            return r && r.state === 'waiting';
          });
        },
        5000 * slow(),
        'spawned detached jobs to enter waiting',
      );

      fake.exitPid(holder.pid, 0);
      const codes = [0, 2, 5, 9, 13];
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        const running = await until(
          function () {
            const r = runner.readJob(ctx, id);
            return r && r.state === 'running' ? r : null;
          },
          5000 * slow(),
          'queued job ' + i + ' to start',
        );
        fake.exitPid(running.pid, codes[i]);
        const w = await runner.wait(ctx, id, { pollMs: 100, timeoutMs: 5000 * slow() });
        assert.strictEqual(w.done, true);
        assert.strictEqual(runnercli.exitCodeOf(w.record), codes[i]);
      }
    } finally {
      ac.abort();
      await srv;
    }
  },
);

test(
  'FAB-3830 acceptance (real runner): five detached submits drain in order and run wait exits with each code',
  { skip: NEEDS_PS },
  async function (t) {
    const ctx = makeCtx();
    cleanupJobs(t, ctx);
    config.set(ctx, 'runner.maxJobs', 1);
    await startRunner(t, ctx);

    const holder = await runner.submit(ctx, {
      owner: 'script:real-holder',
      cmd: ['sleep', '60'],
      cwd: ctx.home,
      env: {},
    });
    assert.strictEqual(holder.state, 'running');

    const codes = [0, 2, 3, 4, 5];
    const ids = [];
    const limitMs = 2000 * slow();
    for (let i = 0; i < codes.length; i++) {
      const t0 = Date.now();
      const res = await spawnCli(
        t,
        [
          'run',
          '--owner',
          'script:real-' + i,
          '--detach',
          '--cwd',
          ctx.home,
          '--',
          '/bin/sh',
          '-c',
          'exit ' + codes[i],
        ],
        envFor(ctx),
        { detached: true },
      );
      const elapsed = Date.now() - t0;
      assert.strictEqual(res.code, 0, res.stderr);
      assert.ok(elapsed < limitMs, 'real detached submit ' + i + ' took ' + elapsed + 'ms');
      assert.strictEqual(alive(res.pid), false);
      assert.notStrictEqual(groupGone(res.pid), false);
      const lines = res.stdout.trimEnd().split('\n');
      assert.match(lines[0], /^j-\d{8}-\d{6}-[0-9a-f]{6}$/);
      assert.ok(lines[1].indexOf('  waiting for ') === 0);
      assert.ok(fs.existsSync(runner.queueFile(ctx, lines[0])));
      ids.push(lines[0]);
    }

    await runner.stop(ctx, holder.id);

    for (let i = 0; i < ids.length; i++) {
      const waitRes = await spawnCli(t, ['run', 'wait', ids[i], '--poll-ms', '100'], envFor(ctx));
      assert.strictEqual(waitRes.code, codes[i], 'real run wait exit code for ' + ids[i]);
    }

    const starts = ids.map((id) => runner.readJob(ctx, id).startedAtMs);
    for (let i = 1; i < starts.length; i++) {
      assert.ok(starts[i] >= starts[i - 1], 'jobs must start in FIFO order');
    }
  },
);

test('FAB-3830: detached submit when no runner is up stays queued, prints runner-down notice, exits 0, and starts when runner comes up', async function () {
  const ctx = makeCtx();
  const io = runIo();
  const prevExitCode = process.exitCode;
  process.exitCode = 0;
  let ac;
  let srv;
  try {
    await runnercli.runCli(ctx, ['--owner', 'script:down', '--detach', '--cwd', ctx.home, '--', 'true'], io.io);
    assert.strictEqual(io.out.failed, null);
    assert.strictEqual(process.exitCode, 0);
    const lines = io.out.printed;
    assert.strictEqual(lines.length, 5);
    const id = lines[0];
    assert.match(id, /^j-\d{8}-\d{6}-[0-9a-f]{6}$/);
    assert.strictEqual(lines[1], '  waiting for the runner to take it (detached)');
    const rec = runner.readJob(ctx, id);
    assert.strictEqual(rec.state, 'queued');
    assert.strictEqual(rec.runnerPid, null);
    assert.strictEqual(lines[2], '  log: ' + rec.log);
    assert.strictEqual(lines[3], '  keyflip run status ' + id + '   ·   keyflip run stop ' + id);
    assert.ok(lines[4].indexOf(runner.RUNNER_DOWN_MESSAGE) !== -1);
    assert.ok(fs.existsSync(runner.queueFile(ctx, id)));
    assert.strictEqual(runner.status(ctx, id).state, 'queued');

    const fake = makeFakeSpawn();
    ac = new AbortController();
    srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
    const started = await until(
      function () {
        const r = runner.readJob(ctx, id);
        return r && r.state === 'running' ? r : null;
      },
      5000 * slow(),
      'queued job to be picked up once runner starts',
    );
    fake.exitPid(started.pid, 4);

    process.exitCode = 0;
    const waitIo = runIo();
    await runnercli.runCli(ctx, ['wait', id, '--poll-ms', '100'], waitIo.io);
    assert.strictEqual(waitIo.out.failed, null);
    assert.strictEqual(process.exitCode, 4);
  } finally {
    process.exitCode = prevExitCode;
    if (ac) ac.abort();
    if (srv) await srv;
  }
});

test('FAB-3830: KEYFLIP_RUN_DETACH=1 and flag precedence (--detach / --no-detach)', async function () {
  const ctx = makeCtx();
  const prevEnv = process.env.KEYFLIP_RUN_DETACH;
  const prevExitCode = process.exitCode;
  try {
    // Neither flag nor env -> fails with runner not running (unchanged non-detached path).
    delete process.env.KEYFLIP_RUN_DETACH;
    const plain = runIo();
    await runnercli.runCli(ctx, ['--owner', 'script:plain', '--cwd', ctx.home, '--', 'true'], plain.io);
    assert.match(plain.out.failed, /the keyflip runner is not running/);

    // KEYFLIP_RUN_DETACH=1 without flag -> detached.
    process.env.KEYFLIP_RUN_DETACH = '1';
    process.exitCode = 0;
    const fromEnv = runIo();
    await runnercli.runCli(ctx, ['--owner', 'script:env', '--cwd', ctx.home, '--', 'true'], fromEnv.io);
    assert.strictEqual(fromEnv.out.failed, null);
    assert.strictEqual(process.exitCode, 0);
    assert.strictEqual(fromEnv.out.printed[1], '  waiting for the runner to take it (detached)');
    assert.strictEqual(runner.readJob(ctx, fromEnv.out.printed[0]).state, 'queued');

    // --no-detach overrides KEYFLIP_RUN_DETACH=1 -> fails because runner is down.
    const noDet = runIo();
    await runnercli.runCli(ctx, ['--owner', 'script:nodet', '--no-detach', '--cwd', ctx.home, '--', 'true'], noDet.io);
    assert.match(noDet.out.failed, /the keyflip runner is not running/);

    // --detach overrides KEYFLIP_RUN_DETACH=0 -> detached.
    process.env.KEYFLIP_RUN_DETACH = '0';
    process.exitCode = 0;
    const flagWins = runIo();
    await runnercli.runCli(ctx, ['--owner', 'script:flag', '--detach', '--cwd', ctx.home, '--', 'true'], flagWins.io);
    assert.strictEqual(flagWins.out.failed, null);
    assert.strictEqual(process.exitCode, 0);
    assert.strictEqual(runner.readJob(ctx, flagWins.out.printed[0]).state, 'queued');

    // Both --detach and --no-detach -> error.
    const conflict = runIo();
    await runnercli.runCli(
      ctx,
      ['--owner', 'script:both', '--detach', '--no-detach', '--cwd', ctx.home, '--', 'true'],
      conflict.io,
    );
    assert.match(conflict.out.failed, /--detach.*--no-detach/);

    // Both --attach and --detach -> error.
    const attachConflict = runIo();
    await runnercli.runCli(
      ctx,
      ['--account', 'auto', '--attach', '--detach', '--cwd', ctx.home, '--', 'true'],
      attachConflict.io,
    );
    assert.match(attachConflict.out.failed, /--attach.*--detach/);
  } finally {
    process.exitCode = prevExitCode;
    if (prevEnv === undefined) delete process.env.KEYFLIP_RUN_DETACH;
    else process.env.KEYFLIP_RUN_DETACH = prevEnv;
  }
});

test('FAB-3830: --json detached output includes detached, recordPath, and queuePath; non-detached leaves JSON unchanged', async function () {
  const ctx = makeCtx();
  // Runner down: still returns JSON with detached: true, recordPath, queuePath.
  const downJson = runJsonIo();
  await runnercli.runCli(ctx, ['--owner', 'script:jdown', '--detach', '--cwd', ctx.home, '--', 'true'], downJson.io);
  assert.strictEqual(downJson.out.failed, null);
  const p1 = downJson.out.json;
  assert.strictEqual(p1.detached, true);
  assert.strictEqual(p1.recordPath, runner.jobFile(ctx, p1.job.id));
  assert.strictEqual(p1.queuePath, runner.queueFile(ctx, p1.job.id));
  assert.ok(fs.existsSync(p1.recordPath));
  assert.ok(fs.existsSync(p1.queuePath));
  assert.strictEqual(JSON.parse(fs.readFileSync(p1.recordPath, 'utf8')).id, p1.job.id);

  // Runner up: detached vs non-detached JSON shapes.
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
  try {
    const upDet = runJsonIo();
    await runnercli.runCli(
      ctx,
      ['--owner', 'script:jup', '--detach', '--cwd', ctx.home, '--', 'sleep', '60'],
      upDet.io,
    );
    assert.strictEqual(upDet.out.failed, null);
    assert.strictEqual(upDet.out.json.detached, true);
    assert.strictEqual(upDet.out.json.recordPath, runner.jobFile(ctx, upDet.out.json.job.id));
    assert.strictEqual(upDet.out.json.queuePath, runner.queueFile(ctx, upDet.out.json.job.id));
    assert.strictEqual(JSON.parse(fs.readFileSync(upDet.out.json.recordPath, 'utf8')).id, upDet.out.json.job.id);

    const upPlain = runJsonIo();
    await runnercli.runCli(ctx, ['--owner', 'script:jplain', '--cwd', ctx.home, '--', 'sleep', '60'], upPlain.io);
    assert.strictEqual(upPlain.out.failed, null);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(upPlain.out.json, 'detached'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(upPlain.out.json, 'recordPath'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(upPlain.out.json, 'queuePath'), false);
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-3830: run wait --poll-ms enforces bounds 100..60000 and is rejected on start form', async function () {
  const ctx = makeCtx();
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
  const prevExitCode = process.exitCode;
  try {
    const job = await runner.submit(ctx, { owner: 'script:waiter', cmd: ['true'], cwd: ctx.home, env: {} });
    fake.exitPid(job.pid, 7);
    await until(
      function () {
        const r = runner.readJob(ctx, job.id);
        return r && r.state === 'exited';
      },
      5000 * slow(),
      'job to exit',
    );

    for (const bad of ['99', '0', '-5', '60001', 'abc', '100.5']) {
      const io = runIo();
      await runnercli.runCli(ctx, ['wait', job.id, '--poll-ms', bad], io.io);
      assert.match(io.out.failed, /100.*60000/, 'expected bounds failure for ' + bad);
    }

    for (const okVal of ['100', '60000', null]) {
      const io = runIo();
      process.exitCode = 0;
      const args = okVal ? ['wait', job.id, '--poll-ms', okVal] : ['wait', job.id];
      await runnercli.runCli(ctx, args, io.io);
      assert.strictEqual(io.out.failed, null, 'expected success for ' + okVal);
      assert.strictEqual(process.exitCode, 7);
    }

    const startReject = runIo();
    await runnercli.runCli(
      ctx,
      ['--owner', 'script:x', '--poll-ms', '200', '--cwd', ctx.home, '--', 'true'],
      startReject.io,
    );
    assert.match(startReject.out.failed, /unknown option: --poll-ms/);
  } finally {
    process.exitCode = prevExitCode;
    ac.abort();
    await srv;
  }
});

test('FAB-3830: MCP keyflip_run_start supports optional detach boolean', async function () {
  const ctx = makeCtx();
  const list = await mcp.handle(ctx, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const startTool = list.result.tools.find((t) => t.name === 'keyflip_run_start');
  assert.ok(startTool);
  assert.strictEqual(startTool.inputSchema.properties.detach.type, 'boolean');

  const prevEnv = process.env.KEYFLIP_RUN_DETACH;
  try {
    // Even if env has KEYFLIP_RUN_DETACH=1, MCP without detach: true does not detach.
    process.env.KEYFLIP_RUN_DETACH = '1';
    const nonDetach = await mcp.handle(ctx, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'keyflip_run_start',
        arguments: { owner: 'script:mcp-nd', command: ['true'], cwd: ctx.home, confirm: true },
      },
    });
    assert.strictEqual(nonDetach.result.isError, true);
    assert.match(nonDetach.result.content[0].text, /the keyflip runner is not running/);

    // With detach: true and no runner up, returns immediately with queued job + recordPath/queuePath.
    delete process.env.KEYFLIP_RUN_DETACH;
    const t0 = Date.now();
    const det = await mcp.handle(ctx, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'keyflip_run_start',
        arguments: { owner: 'script:mcp-det', command: ['true'], cwd: ctx.home, detach: true, confirm: true },
      },
    });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 2000 * slow(), 'MCP detach took ' + elapsed + 'ms');
    assert.strictEqual(det.result.isError, false);
    const sc = det.result.structuredContent;
    assert.strictEqual(sc.detached, true);
    assert.strictEqual(sc.job.state, 'queued');
    assert.ok(fs.existsSync(sc.recordPath));
    assert.ok(fs.existsSync(sc.queuePath));
    assert.strictEqual(JSON.parse(fs.readFileSync(sc.recordPath, 'utf8')).id, sc.job.id);
  } finally {
    if (prevEnv === undefined) delete process.env.KEYFLIP_RUN_DETACH;
    else process.env.KEYFLIP_RUN_DETACH = prevEnv;
  }
});

test('FAB-3830: RUN_USAGE documents --detach, KEYFLIP_RUN_DETACH=1, and --poll-ms', function () {
  assert.match(runnercli.RUN_USAGE, /--detach/);
  assert.match(runnercli.RUN_USAGE, /KEYFLIP_RUN_DETACH=1/);
  assert.match(runnercli.RUN_USAGE, /--poll-ms/);
});

test('FAB-3830 + FAB-3819: a detached high submit needs a reason and writes why= to the run.priority event', async function () {
  const ctx = makeCtx();
  const refused = runIo();
  await runnercli.runCli(
    ctx,
    ['--owner', 'script:hi', '--detach', '--priority', 'high', '--cwd', ctx.home, '--', 'true'],
    refused.io,
  );
  assert.ok(refused.out.failed, 'high without a reason is refused');
  assert.match(String(refused.out.failed), /reason is required/);
  assert.deepStrictEqual(ledger.query(ctx, { kind: 'run.priority' }), []);

  const ok = runIo();
  await runnercli.runCli(
    ctx,
    [
      '--owner',
      'script:hi',
      '--detach',
      '--priority',
      'high',
      '--reason',
      'crash fix',
      '--cwd',
      ctx.home,
      '--',
      'true',
    ],
    ok.io,
  );
  assert.strictEqual(ok.out.failed, null);
  const id = ok.out.printed[0];
  assert.strictEqual(runner.readJob(ctx, id).priorityReason, 'crash fix');
  const evs = ledger.query(ctx, { job: id, kind: 'run.priority' });
  assert.strictEqual(evs.length, 1);
  assert.match(String(evs[0].reason), /why=crash fix/);
});
