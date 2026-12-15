import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess, { spawn, spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import * as runner from '../src/runner.js';
import { runCli } from '../src/runnercli.js';
import { mcpTools } from '../src/runnermcp.js';
import * as config from '../src/config.js';
import * as slowlog from '../src/slowlog.js';
import { slow } from './helpers.js';

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-fast-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ctx = { home, configDir: path.join(home, 'config'), platform: process.platform };
  fs.mkdirSync(path.join(ctx.configDir, 'runner', 'jobs'), { recursive: true });
  return ctx;
}

function record(ctx, n, extra = {}, dir = 'jobs') {
  const id = 'j-20261212-120000-' + n.toString(16).padStart(6, '0');
  const rec = {
    id,
    state: 'running',
    owner: 'script:test',
    tool: 'script',
    pid: 42,
    pgid: 42,
    startedAtMs: Date.now(),
    cmd: ['work'],
    ...extra,
  };
  const folder = path.join(ctx.configDir, 'runner', dir);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, id + '.json'), JSON.stringify(rec));
  return rec;
}

function runnerRecord(ctx, pid, startedAtMs = Date.now()) {
  fs.writeFileSync(path.join(ctx.configDir, 'runner', 'runner.json'), JSON.stringify({ pid, startedAtMs }));
}

function noProcess() {
  assert.fail('fast listing must never start a child process');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function groupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM';
  }
}

function ioCapture() {
  let value;
  const lines = [];
  return {
    io: {
      JSON_MODE: true,
      jsonOut: (v) => {
        value = v;
      },
      print: (v) => lines.push(v),
      fail: assert.fail,
    },
    get value() {
      return value;
    },
    lines,
  };
}

test('fast list uses signal zero, boot time and conservative foreign locks without ps or writes', (t) => {
  const ctx = fixture(t);
  const nowMs = Date.now();
  const lock = path.join(ctx.home, 'critical.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: 43 }));
  const rec = record(ctx, 1, { startedAtMs: nowMs - 1000, criticalLock: lock });
  const file = runner.jobFile(ctx, rec.id);
  const before = fs.readFileSync(file, 'utf8');
  runnerRecord(ctx, 42, nowMs - 1000);
  const deps = {
    nowMs,
    uptime: () => 100,
    kill: (_pid, signal) => {
      assert.equal(signal, 0);
    },
    run: noProcess,
  };
  const [job] = runner.list(ctx, { fast: true }, deps);
  assert.equal(job.alive, true);
  assert.equal(job.inCritical, true);
  assert.deepEqual(job.criticalReasons, ['lock-unverified']);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  const state = runner.runnerState(ctx, { ...deps, fast: true });
  assert.equal(state.alive, true);
  assert.equal(state.checked, 'pid');
  runnerRecord(ctx, 42, nowMs - 200000);
  assert.equal(runner.runnerState(ctx, { ...deps, fast: true }).alive, false);
  const [dead] = runner.list(
    ctx,
    { fast: true },
    {
      ...deps,
      kill: () => {
        throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      },
    },
  );
  assert.equal(dead.inCritical, true, 'a foreign lock remains unverified even if the recorded leader is gone');
  assert.deepEqual(dead.criticalReasons, ['lock-unverified']);
});

test('fast list preserves unknown pid/start/boot probes and treats EPERM as alive', (t) => {
  const ctx = fixture(t);
  const nowMs = Date.now();
  record(ctx, 1, { startedAtMs: nowMs - 1000, critical: true });
  const base = { nowMs, uptime: () => 100, run: noProcess };
  for (const code of ['EACCES', 'EIO', undefined]) {
    const jobs = runner.list(
      ctx,
      { fast: true },
      {
        ...base,
        kill: () => {
          throw Object.assign(new Error('probe'), { code });
        },
      },
    );
    assert.equal(jobs[0].alive, null);
    assert.equal(jobs[0].state, 'running');
    assert.equal(jobs[0].inCritical, true);
  }
  for (const [code, expected] of [
    ['EPERM', true],
    ['ESRCH', false],
  ]) {
    const [job] = runner.list(
      ctx,
      { fast: true },
      {
        ...base,
        kill: () => {
          throw Object.assign(new Error('probe'), { code });
        },
      },
    );
    assert.equal(job.alive, expected);
  }
  record(ctx, 2, { startedAtMs: null });
  record(ctx, 3, { startedAtMs: nowMs - 200000 });
  record(ctx, 4, { pid: null });
  const jobs = runner.list(ctx, { fast: true }, { ...base, kill: () => {} });
  assert.deepEqual(
    jobs.map((j) => j.alive),
    [true, null, false, null],
  );
  assert.equal(runner.list(ctx, { fast: true }, { ...base, kill: () => {}, uptime: () => NaN })[0].alive, null);
});

test('CLI and MCP read all 4005 record files once and retain global slots under filters', async (t) => {
  const ctx = fixture(t);
  for (let i = 0; i < 4005; i++)
    record(ctx, i, {
      state: i < 4000 ? 'exited' : 'running',
      pid: null,
      owner: i === 4000 ? 'script:chosen' : 'script:other',
    });
  const read = fs.readFileSync;
  let counts = new Map();
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    if (String(file).startsWith(path.join(ctx.configDir, 'runner', 'jobs') + path.sep))
      counts.set(String(file), (counts.get(String(file)) || 0) + 1);
    return read.call(this, file, ...args);
  });
  const calls = [];
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    t.mock.method(childProcess, name, () => {
      calls.push(name);
      throw new Error('child process forbidden');
    });
  }
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const out = ioCapture();
  await runCli(ctx, ['list', '--running', '--owner', 'script:chosen'], out.io);
  assert.equal(out.value.jobs.length, 1);
  assert.equal(out.value.runner.slots.used, 5);
  assert.equal(out.value.runner.checked, 'pid');
  assert.equal(counts.size, 4005);
  assert.ok([...counts.values()].every((n) => n === 1));
  counts = new Map();
  const result = await mcpTools.find((x) => x.name === 'keyflip_run_list').run(ctx, { owner: 'script:chosen' });
  assert.equal(result.jobs.length, 1);
  assert.equal(result.runner.slots.used, 5);
  assert.equal(result.runner.checked, 'pid');
  assert.equal(counts.size, 4005);
  assert.ok([...counts.values()].every((n) => n === 1));
  assert.deepEqual(calls, []);
});

test(
  'slow CLI leaves exactly one argument-free log before it is killed after a six-second record read',
  { timeout: 15000 * slow() },
  async (t) => {
    const ctx = fixture(t);
    record(ctx, 1, { state: 'exited' });
    const source = `
    import fs from 'node:fs';
    import path from 'node:path';
    import { runCli } from ${JSON.stringify(new URL('../src/runnercli.js', import.meta.url).href)};
    const ctx = JSON.parse(process.env.TEST_CTX);
    const read = fs.readFileSync;
    let delayed = false;
    fs.readFileSync = function(file, ...args) {
      if (!delayed && String(file).startsWith(path.join(ctx.configDir, 'runner', 'jobs') + path.sep)) {
        delayed = true;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6000);
      }
      return read.call(this, file, ...args);
    };
    await runCli(ctx, ['list', '--owner', 'private-owner-argument'], {
      JSON_MODE: true,
      jsonOut() { process.stdout.write('ready\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000); },
      fail(message) { throw new Error(message); },
    });
  `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, HOME: ctx.home, KEYFLIP_CONFIG_DIR: ctx.configDir, TEST_CTX: JSON.stringify(ctx) },
    });
    const closed = once(child, 'close');
    try {
      const ready = await Promise.race([
        once(child.stdout, 'data', { signal: t.signal }).then(([buf]) => buf.toString()),
        closed.then(() => {
          throw new Error('CLI exited before output');
        }),
      ]);
      assert.equal(ready, 'ready\n');
      const file = path.join(ctx.configDir, 'logs', 'slow-commands.jsonl');
      const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
      assert.equal(lines.length, 1);
      const row = JSON.parse(lines[0]);
      assert.equal(row.command, 'run');
      assert.equal(row.subcommand, 'list');
      assert.ok(row.steps.records >= 5000);
      assert.equal(lines[0].includes('private-owner-argument'), false);
      assert.deepEqual(Object.keys(row).sort(), ['command', 'steps', 'subcommand', 'time']);
    } finally {
      child.kill('SIGTERM');
      await closed;
    }
  },
);

test('CLI run list --json never invokes a sleeping ps on PATH', async (t) => {
  const ctx = fixture(t);
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const closed = once(child, 'close');
  try {
    runnerRecord(ctx, child.pid);
    const lock = path.join(ctx.home, 'critical.lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: child.pid + 1 }));
    record(ctx, 1, { pid: child.pid, pgid: child.pid, criticalLock: lock });
    const stubDir = path.join(ctx.home, 'bin');
    fs.mkdirSync(stubDir);
    const marker = path.join(ctx.home, 'ps-started');
    fs.writeFileSync(
      path.join(stubDir, 'ps'),
      '#!' +
        process.execPath +
        '\n' +
        'require("node:fs").writeFileSync(process.env.PS_MARKER, "started"); setTimeout(() => {}, ' +
        60000 * slow() +
        ');\n',
      { mode: 0o700 },
    );
    const start = Date.now();
    const result = spawnSync(process.execPath, ['bin/keyflip.js', 'run', 'list', '--json'], {
      cwd: process.cwd(),
      timeout: 4500 * slow(),
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: ctx.home,
        KEYFLIP_CONFIG_DIR: ctx.configDir,
        KEYFLIP_VCS: 'off',
        PATH: stubDir + path.delimiter + process.env.PATH,
        PS_MARKER: marker,
      },
    });
    assert.equal(fs.existsSync(marker), false, 'ps was never started');
    assert.equal(result.status, 0, result.stderr);
    assert.ok(Date.now() - start < 5000 * slow());
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.runner.checked, 'pid');
    assert.equal(payload.jobs[0].alive, true);
    assert.deepEqual(payload.jobs[0].criticalReasons, ['lock-unverified']);
  } finally {
    child.kill('SIGTERM');
    await closed;
  }
});

test('archive pass preserves every file and all three tiers support status/logs and list flags', async (t) => {
  const ctx = fixture(t);
  const nowMs = Date.now();
  const ended = (days) => ({ state: 'exited', endedAt: new Date(nowMs - days * 86400000).toISOString() });
  const recent = record(ctx, 1, ended(0.1));
  const done = record(ctx, 2, ended(2));
  const old = record(ctx, 3, ended(8));
  const older = record(ctx, 4, ended(9), 'jobs-done');
  record(ctx, 5, { pid: null, startedAtMs: nowMs - 10 * 86400000 });
  const logDir = path.join(ctx.configDir, 'runner', 'logs');
  fs.mkdirSync(logDir);
  fs.writeFileSync(path.join(logDir, old.id + '.log'), 'archived output\n');
  runner.archiveDone(ctx, { nowMs });
  const files = (dir) => fs.readdirSync(path.join(ctx.configDir, 'runner', dir));
  assert.equal(files('jobs').length + files('jobs-done').length + files('jobs-archive').length, 5);
  assert.deepEqual(files('jobs-archive').sort(), [old, older].map((r) => r.id + '.json').sort());
  assert.deepEqual(
    runner.list(ctx, { fast: true }).map((r) => r.id),
    [recent.id, 'j-20261212-120000-000005'],
  );
  assert.equal(runner.list(ctx, { fast: true, all: true }).length, 3);
  assert.equal(runner.list(ctx, { fast: true, archive: true }).length, 5);
  assert.equal(runner.status(ctx, old.id).id, old.id);
  assert.deepEqual(runner.logs(ctx, old.id).lines, ['archived output']);
  const out = ioCapture();
  await runCli(ctx, ['list', '--archive'], out.io);
  assert.equal(out.value.jobs.length, 5);
  const mcp = await mcpTools.find((x) => x.name === 'keyflip_run_list').run(ctx, { archive: true });
  assert.equal(mcp.jobs.length, 5);
  assert.equal(runner.status(ctx, done.id).state, 'exited');
});

test('full process failure, empty output and timeout cannot free a lock or stop a running job', async (t) => {
  const ctx = fixture(t);
  const lock = path.join(ctx.home, 'critical.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: 43 }));
  const rec = record(ctx, 1, { criticalLock: lock });
  runnerRecord(ctx, rec.pid);
  const failures = [
    undefined,
    { code: 1 },
    { code: 0, stdout: '' },
    { code: 0, stdout: 'garbage' },
    { code: 0, stdout: '42 1 42 00:01 00:00 work', timedOut: true },
  ];
  for (const failure of failures) {
    const deps = {
      pidAlive: () => true,
      groupAlive: () => true,
      alive: () => true,
      run: (_cmd, _args, _input, opts) => {
        assert.equal(opts.timeoutMs, 10000);
        return failure;
      },
      kill: noProcess,
    };
    assert.equal(runner.leaderCheck(rec, deps), 'unknown');
    assert.equal(runner.runnerState(ctx, deps).alive, null);
    assert.equal(runner.runnerState(ctx, deps).checked, 'process');
    assert.equal(runner.lockHeldBy(rec, deps), true);
    assert.equal(runner.criticalOf(rec, deps).critical, true);
    const stopped = await runner.stop(ctx, rec.id, {}, deps);
    assert.equal(stopped.stopped, false);
    assert.equal(runner.readJob(ctx, rec.id).state, 'running');
  }
  const deps = {
    pidAlive: () => true,
    run: () => {
      throw new Error('ps failed');
    },
  };
  assert.equal(runner.leaderCheck(rec, deps), 'unknown');
  assert.equal(runner.lockHeldBy(rec, deps), true);
  const good = {
    pidAlive: () => true,
    alive: () => true,
    nowMs: rec.startedAtMs + 1000,
    ps: [
      { pid: 42, ppid: 1, pgid: 42, ageSec: 1, command: 'work' },
      { pid: 43, ppid: 42, pgid: 42, ageSec: 1, command: 'child' },
    ],
  };
  assert.equal(runner.leaderCheck(rec, good), 'same');
  assert.deepEqual(runner.list(ctx, {}, good)[0].criticalReasons, ['lock']);
  good.ps[1].ppid = 1;
  good.ps[1].pgid = 43;
  assert.equal(runner.lockHeldBy(rec, good), false);
});

test('new retention and slow-command settings have validated defaults', (t) => {
  const ctx = fixture(t);
  for (const [key, expected] of [
    ['runner.keepDoneHours', 12],
    ['runner.archiveDays', 7],
    ['log.slowCommandMs', 5000],
  ]) {
    assert.equal(config.get(ctx, key), expected);
    assert.throws(() => config.set(ctx, key, -1));
  }
  assert.equal(config.set(ctx, 'log.slowCommandMs', 0), 0);
});

test('a runner re-adopts a job whose process check timed out, without reporting it lost', async (t) => {
  const ctx = fixture(t);
  const rec = record(ctx, 1);
  const controller = new AbortController();
  const serving = runner.serve(ctx, {
    signal: controller.signal,
    handleSignals: false,
    pollMs: 60000,
    spawn: noProcess,
    deps: {
      pidAlive: () => true,
      groupAlive: () => true,
      run: () => ({ code: 1, stdout: '', timedOut: true }),
      notify: noProcess,
    },
  });
  try {
    assert.equal(runner.readJob(ctx, rec.id).state, 'running');
  } finally {
    controller.abort();
    await serving;
  }
  assert.equal(runner.readJob(ctx, rec.id).state, 'running');
});

test('an unknown runner is never reported as down by a plain submit, service or detached submit', async (t) => {
  const ctx = fixture(t);
  runnerRecord(ctx, 42);
  const deps = { pidAlive: () => true, run: () => ({ code: 1, timedOut: true }) };
  await assert.rejects(
    runner.submit(ctx, { owner: 'script:test', cmd: ['work'], cwd: ctx.home }, { deps, waitMs: 150 }),
    (e) => /did not pick the job up/.test(e.message) && e.code !== 'RUNNER_DOWN',
  );
  const rec = await runner.submit(ctx, { owner: 'script:test', cmd: ['work'], detach: true, cwd: ctx.home }, { deps });
  assert.equal(rec.runnerAlive, null);
  assert.equal(runner.readJob(ctx, rec.id).runnerAlive, undefined, 'transient runner status is not persisted');
  assert.equal(rec.state, 'queued');
  const out = ioCapture();
  out.io.JSON_MODE = false;
  await runCli(ctx, ['service'], out.io, deps);
  assert.match(out.lines[0], /unknown/);
  assert.doesNotMatch(out.lines[0], /not running/);
});

test('unknown runner: submit queues the job and succeeds when a runner picks it up', async (t) => {
  const ctx = fixture(t);
  runnerRecord(ctx, 42);
  const deps = { pidAlive: () => true, run: () => ({ code: 1, timedOut: true }) };
  const queueDir = path.join(ctx.configDir, 'runner', 'queue');
  const picker = (async function () {
    const deadline = Date.now() + 3000 * slow();
    while (Date.now() < deadline) {
      let files = [];
      try {
        files = fs.readdirSync(queueDir).filter((f) => f.endsWith('.json'));
      } catch {
        /* not written yet */
      }
      if (files.length) {
        const id = files[0].slice(0, -'.json'.length);
        const file = runner.jobFile(ctx, id);
        for (let i = 0; i < 100; i++) {
          try {
            const cur = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (cur.state === 'queued') {
              cur.state = 'running';
              cur.pid = process.pid;
              cur.pgid = 0;
              fs.writeFileSync(file, JSON.stringify(cur));
              return true;
            }
          } catch {
            /* the submit may still be writing it */
          }
          await sleep(5);
        }
      }
      await sleep(5);
    }
    return false;
  })();
  const rec = await runner.submit(
    ctx,
    { owner: 'script:test', cmd: ['work'], cwd: ctx.home },
    { deps, waitMs: 2000 * slow() },
  );
  assert.equal(await picker, true, 'the fake runner saw the queue file');
  assert.equal(rec.state, 'running');
});

test('unknown runner: a job nobody picks is withdrawn with the ordinary pickup error', async (t) => {
  const ctx = fixture(t);
  runnerRecord(ctx, 42);
  const deps = { pidAlive: () => true, run: () => ({ code: 1, timedOut: true }) };
  await assert.rejects(
    runner.submit(ctx, { owner: 'script:test', cmd: ['work'], cwd: ctx.home }, { deps, waitMs: 200 * slow() }),
    (e) => /did not pick the job up/.test(e.message) && e.code !== 'RUNNER_DOWN',
  );
  assert.deepEqual(fs.readdirSync(path.join(ctx.configDir, 'runner', 'queue')), []);
  assert.equal(runner.allJobs(ctx)[0].state, 'failed');
});

test(
  'fast list follows a live process group after the recorded leader has exited',
  { skip: process.platform === 'win32' && 'POSIX-only: process groups' },
  async (t) => {
    const ctx = fixture(t);
    const sh = spawn('/bin/sh', ['-c', 'sleep 30 & exit 0'], { detached: true, stdio: 'ignore' });
    const pgid = sh.pid;
    t.after(function () {
      if (groupAlive(pgid)) {
        try {
          process.kill(-pgid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }
    });
    await once(sh, 'exit');
    assert.ok(groupAlive(pgid), 'a member is still running in the group');
    record(ctx, 1, { pid: pgid, pgid: pgid, startedAtMs: Date.now(), criticalSelf: true });
    const [job] = runner.list(ctx, { fast: true }, { nowMs: Date.now() });
    assert.equal(job.alive, true);
    assert.equal(job.inCritical, true);
    try {
      process.kill(-pgid, 'SIGKILL');
    } catch {
      /* already gone */
    }
    for (let i = 0; i < 100 && groupAlive(pgid); i++) await sleep(20);
    const [dead] = runner.list(ctx, { fast: true }, { nowMs: Date.now() });
    assert.equal(dead.alive, false);
  },
);

test('keyflip state prints unknown for a runner whose process cannot be verified', async (t) => {
  const ctx = fixture(t);
  runnerRecord(ctx, process.pid);
  const stubDir = path.join(ctx.home, 'bin');
  fs.mkdirSync(stubDir);
  fs.writeFileSync(path.join(stubDir, 'ps'), '#!' + process.execPath + '\nprocess.exit(0);\n', { mode: 0o700 });
  const r = spawnSync(process.execPath, ['bin/keyflip.js', 'state'], {
    cwd: process.cwd(),
    timeout: 4500 * slow(),
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: ctx.home,
      KEYFLIP_CONFIG_DIR: ctx.configDir,
      KEYFLIP_VCS: 'off',
      PATH: stubDir + path.delimiter + process.env.PATH,
    },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Runner\s+unknown/m);
  assert.doesNotMatch(r.stdout, /^Runner\s+not running/m);
});

test(
  'run serve exits non-zero and never says "already serving" when the recorded pid cannot be verified',
  { skip: process.platform === 'win32' && 'POSIX-only: process groups' },
  async (t) => {
    const ctx = fixture(t);
    // A live child of this test stands in for the recorded runner; only its own pid is stopped afterwards.
    const holder = spawn('sleep', ['60'], { stdio: 'ignore' });
    t.after(function () {
      try {
        process.kill(holder.pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    });
    const runnerJson = path.join(ctx.configDir, 'runner', 'runner.json');
    runnerRecord(ctx, holder.pid);
    const before = fs.readFileSync(runnerJson, 'utf8');
    const stubDir = path.join(ctx.home, 'bin');
    fs.mkdirSync(stubDir);
    // `ps` answers nothing, so serve cannot verify the recorded pid: unknown, never "already serving".
    fs.writeFileSync(path.join(stubDir, 'ps'), '#!' + process.execPath + '\nprocess.exit(0);\n', { mode: 0o700 });
    const child = spawn(process.execPath, ['bin/keyflip.js', 'run', 'serve'], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        HOME: ctx.home,
        KEYFLIP_CONFIG_DIR: ctx.configDir,
        KEYFLIP_VCS: 'off',
        PATH: stubDir + path.delimiter + process.env.PATH,
      },
    });
    t.after(function () {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
    });
    child.stderr.on('data', (d) => {
      out += d;
    });
    const code = await new Promise(function (resolve, reject) {
      const timer = setTimeout(function () {
        child.kill('SIGKILL');
        reject(new Error('run serve did not exit after an unverifiable pid: ' + out));
      }, 15000 * slow());
      child.once('exit', function (c) {
        clearTimeout(timer);
        resolve(c);
      });
    });
    assert.notEqual(code, 0, 'an unverifiable runner is not "already serving": ' + out);
    assert.doesNotMatch(out, /already serving/);
    assert.match(out, /could not be verified/, out);
    assert.equal(fs.readFileSync(runnerJson, 'utf8'), before, 'runner.json still names the recorded pid');
  },
);

function fakeTimers({ withUnref = true } = {}) {
  let now = 0;
  let nextId = 1;
  const scheduled = [];
  const cleared = [];
  const active = new Map();
  let unrefCalls = 0;
  return {
    get now() {
      return now;
    },
    set now(v) {
      now = v;
    },
    scheduled,
    cleared,
    active,
    get unrefCalls() {
      return unrefCalls;
    },
    deps: {
      nowMs: () => now,
      setTimeout: (fn, ms) => {
        const id = nextId++;
        const handle = withUnref
          ? {
              id,
              unref() {
                unrefCalls += 1;
              },
            }
          : id;
        const entry = { id, fn, ms, handle };
        scheduled.push(entry);
        active.set(handle, entry);
        return handle;
      },
      clearTimeout: (handle) => {
        cleared.push(handle);
        active.delete(handle);
      },
    },
    fireNext() {
      const entry = active.values().next().value;
      assert.ok(entry, 'expected an active scheduled timer');
      active.delete(entry.handle);
      entry.fn();
      return entry;
    },
  };
}

test('slow logger writes during an unfinished command, once, without arguments; caps history', (t) => {
  const ctx = fixture(t);
  config.set(ctx, 'log.slowCommandMs', 10);
  const timers = fakeTimers({ withUnref: true });
  const log = slowlog.start(ctx, 'run', 'list', timers.deps);
  assert.equal(timers.scheduled.length, 1);
  assert.equal(timers.scheduled[0].ms, 10);
  assert.equal(timers.unrefCalls, 1);
  log.step('records');
  timers.now = 10;
  const fired = timers.fireNext();
  const file = path.join(ctx.configDir, 'logs', 'slow-commands.jsonl');
  const first = fs.readFileSync(file, 'utf8');
  log.step('process checks');
  log.step('output');
  log.finish();
  assert.equal(fs.readFileSync(file, 'utf8'), first);
  const row = JSON.parse(first);
  assert.deepEqual(Object.keys(row).sort(), ['command', 'steps', 'subcommand', 'time']);
  assert.equal(row.command, 'run');
  assert.equal(row.subcommand, 'list');
  assert.ok(row.steps.records >= 5, 'records ' + row.steps.records);
  assert.equal(row.steps.records, 10);
  assert.deepEqual(timers.cleared, [fired.handle]);
  assert.equal(timers.active.size, 0);

  fs.writeFileSync(file, first.repeat(1000));
  const capTimers = fakeTimers({ withUnref: true });
  const blocked = slowlog.start(ctx, 'run', 'list', capTimers.deps);
  blocked.step('records');
  capTimers.now = 20;
  blocked.step('output');
  blocked.finish();
  assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 1000);
  assert.equal(capTimers.active.size, 0);

  config.set(ctx, 'log.slowCommandMs', 60000);
  fs.unlinkSync(file);
  const defaultDeps = slowlog.start(ctx, 'run', 'list');
  defaultDeps.step('records');
  defaultDeps.finish();
  assert.equal(fs.existsSync(file), false);

  config.set(ctx, 'log.slowCommandMs', 0);
  const off = slowlog.start(ctx, 'run', 'list');
  off.step('records');
  off.finish();
  assert.equal(fs.existsSync(file), false);
});

test('slow logger reschedules early ticks, clears timer on write, and handles timer handles without unref', (t) => {
  const ctx = fixture(t);
  config.set(ctx, 'log.slowCommandMs', 100);
  const timers = fakeTimers({ withUnref: false });
  const log = slowlog.start(ctx, 'run', 'list', timers.deps);
  assert.equal(timers.scheduled.length, 1);
  assert.equal(timers.scheduled[0].ms, 100);
  const file = path.join(ctx.configDir, 'logs', 'slow-commands.jsonl');

  log.step('records');
  timers.now = 35;
  timers.fireNext();
  assert.equal(fs.existsSync(file), false);
  assert.equal(timers.scheduled.length, 2);
  assert.equal(timers.scheduled[1].ms, 65);
  assert.equal(timers.cleared.length, 0);

  timers.now = 99.6;
  timers.fireNext();
  assert.equal(fs.existsSync(file), false);
  assert.equal(timers.scheduled.length, 3);
  assert.equal(timers.scheduled[2].ms, 1);
  assert.equal(timers.cleared.length, 0);

  timers.now = 100;
  const finalTick = timers.fireNext();
  assert.equal(fs.existsSync(file), true);
  const content = fs.readFileSync(file, 'utf8');
  const lines = content.trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).steps.records, 100);
  assert.equal(timers.scheduled.length, 3);
  assert.deepEqual(timers.cleared, [finalTick.handle]);
  assert.equal(timers.active.size, 0);

  timers.now = 250;
  finalTick.fn();
  assert.equal(fs.readFileSync(file, 'utf8'), content);
  assert.equal(timers.scheduled.length, 3);
  assert.equal(timers.cleared.length, 1);

  log.finish();
  assert.equal(fs.readFileSync(file, 'utf8'), content);
  assert.equal(timers.cleared.length, 1);
});

test('slow logger writes nothing and clears timer when finishing before limit, even if a late tick fires', (t) => {
  const ctx = fixture(t);
  config.set(ctx, 'log.slowCommandMs', 50);
  const timers = fakeTimers({ withUnref: false });
  const log = slowlog.start(ctx, 'run', 'list', timers.deps);
  const firstTick = timers.scheduled[0];
  const file = path.join(ctx.configDir, 'logs', 'slow-commands.jsonl');

  log.step('records');
  timers.now = 20;
  log.finish();
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(timers.cleared, [firstTick.handle]);
  assert.equal(timers.active.size, 0);

  timers.now = 100;
  firstTick.fn();
  assert.equal(fs.existsSync(file), false);
  assert.equal(timers.scheduled.length, 1);
  assert.equal(timers.cleared.length, 1);
});

test('slow logger accumulates repeated step visits and ignores step and finish calls after finish', (t) => {
  const ctx = fixture(t);
  config.set(ctx, 'log.slowCommandMs', 50);
  const timers = fakeTimers({ withUnref: false });
  const log = slowlog.start(ctx, 'run', 'list', timers.deps);
  const file = path.join(ctx.configDir, 'logs', 'slow-commands.jsonl');

  log.step('records');
  timers.now = 15;
  log.step('process checks');
  timers.now = 25;
  log.step('records');
  timers.now = 45;
  log.step('records');
  timers.now = 60;
  log.finish();

  const before = fs.readFileSync(file, 'utf8');
  const lines = before.trim().split('\n');
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]).steps, { records: 50, 'process checks': 10 });
  assert.deepEqual(timers.cleared, [timers.scheduled[0].handle]);
  assert.equal(timers.active.size, 0);

  timers.now = 200;
  log.step('after-finish');
  log.finish();
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(timers.cleared.length, 1);
  assert.equal(timers.scheduled.length, 1);

  fs.unlinkSync(file);
  const timers2 = fakeTimers({ withUnref: false });
  const fast = slowlog.start(ctx, 'run', 'list', timers2.deps);
  fast.step('records');
  timers2.now = 10;
  fast.finish();
  timers2.now = 200;
  fast.step('after-finish');
  fast.finish();
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(timers2.cleared, [timers2.scheduled[0].handle]);
  assert.equal(timers2.active.size, 0);
});

test('slow logger swallows filesystem write errors when logs path is blocked', (t) => {
  const ctx = fixture(t);
  config.set(ctx, 'log.slowCommandMs', 10);
  const blockedLogs = path.join(ctx.configDir, 'logs');
  fs.writeFileSync(blockedLogs, 'blocked');

  const timers = fakeTimers({ withUnref: false });
  const log = slowlog.start(ctx, 'run', 'list', timers.deps);
  log.step('records');
  timers.now = 15;
  assert.doesNotThrow(() => timers.fireNext());
  assert.deepEqual(timers.cleared, [timers.scheduled[0].handle]);
  assert.equal(timers.scheduled.length, 1);
  assert.equal(timers.active.size, 0);
  timers.now = 30;
  assert.doesNotThrow(() => {
    log.step('output');
    log.finish();
  });
  assert.equal(fs.readFileSync(blockedLogs, 'utf8'), 'blocked');

  const timers2 = fakeTimers({ withUnref: false });
  const log2 = slowlog.start(ctx, 'run', 'list', timers2.deps);
  log2.step('records');
  timers2.now = 20;
  assert.doesNotThrow(() => log2.step('output'));
  assert.doesNotThrow(() => log2.finish());
  assert.deepEqual(timers2.cleared, [timers2.scheduled[0].handle]);
  assert.equal(timers2.active.size, 0);
  assert.equal(fs.readFileSync(blockedLogs, 'utf8'), 'blocked');
});

// ---- FAB-4915 slice 2: lock probes and archive collisions ---------------------------------------------

test('lock: a folder lock uses its creation time, ENOENT is not held, EACCES stays unverified', (t) => {
  const ctx = fixture(t);
  const nowMs = Date.now();
  const deps = { nowMs, uptime: () => 100, kill: () => {}, run: noProcess, alive: () => true };

  const olderJobLock = path.join(ctx.home, 'job-now.lock');
  fs.mkdirSync(olderJobLock);
  const newer = record(ctx, 21, { startedAtMs: nowMs - 60000, criticalLock: olderJobLock });
  const newerJob = runner.list(ctx, { fast: true }, deps).find((j) => j.id === newer.id);
  assert.deepEqual(newerJob.criticalReasons, ['lock'], 'a folder made during the job holds it');

  const newerJobLock = path.join(ctx.home, 'job-older.lock');
  fs.mkdirSync(newerJobLock);
  const older = record(ctx, 22, { startedAtMs: nowMs + 60000, criticalLock: newerJobLock });
  const olderJob = runner.list(ctx, { fast: true }, deps).find((j) => j.id === older.id);
  assert.equal(olderJob.inCritical, false, 'a folder that predates the job does not hold it');

  const goneLock = path.join(ctx.home, 'gone.lock');
  fs.writeFileSync(goneLock, JSON.stringify({ pid: 9 }));
  const gone = record(ctx, 23, { startedAtMs: nowMs - 1000, criticalLock: goneLock });
  t.mock.method(fs, 'openSync', () => {
    throw Object.assign(new Error('gone'), { code: 'ENOENT' });
  });
  const goneJob = runner.list(ctx, { fast: true }, deps).find((j) => j.id === gone.id);
  assert.equal(goneJob.inCritical, false, 'a lock that vanished between stat and open is not held');
  t.mock.restoreAll();

  const deniedLock = path.join(ctx.home, 'denied.lock');
  fs.writeFileSync(deniedLock, JSON.stringify({ pid: 9 }));
  const denied = record(ctx, 24, { startedAtMs: nowMs - 1000, criticalLock: deniedLock });
  t.mock.method(fs, 'openSync', () => {
    throw Object.assign(new Error('denied'), { code: 'EACCES' });
  });
  const deniedJob = runner.list(ctx, { fast: true }, deps).find((j) => j.id === denied.id);
  assert.deepEqual(deniedJob.criticalReasons, ['lock-unverified']);
});

test('archive: an existing target is never overwritten and both copies survive', (t) => {
  const ctx = fixture(t);
  const nowMs = Date.now();
  const doneDir = path.join(ctx.configDir, 'runner', 'jobs-done');
  fs.mkdirSync(doneDir, { recursive: true });

  const rec = record(ctx, 31, {
    state: 'exited',
    exitCode: 0,
    pid: null,
    pgid: null,
    endedAt: new Date(nowMs - 48 * 3600e3).toISOString(),
  });
  const archiveTarget = path.join(doneDir, rec.id + '.json');
  fs.writeFileSync(archiveTarget, JSON.stringify(Object.assign({}, rec, { endedAt: new Date(nowMs).toISOString() })));
  const keptTarget = fs.readFileSync(archiveTarget, 'utf8');

  const first = runner.archiveDone(ctx, { nowMs: nowMs });
  assert.equal(first.moved, 0);
  assert.ok(fs.existsSync(path.join(ctx.configDir, 'runner', 'jobs', rec.id + '.json')), 'the source stays');
  assert.equal(fs.readFileSync(archiveTarget, 'utf8'), keptTarget, 'the archive was not overwritten');

  const twin = record(ctx, 32, {
    state: 'exited',
    exitCode: 0,
    pid: null,
    pgid: null,
    endedAt: new Date(nowMs - 48 * 3600e3).toISOString(),
  });
  const twinPath = path.join(ctx.configDir, 'runner', 'jobs', twin.id + '.json');
  const twinRaw = fs.readFileSync(twinPath, 'utf8');
  fs.writeFileSync(path.join(doneDir, twin.id + '.json'), twinRaw);
  const second = runner.archiveDone(ctx, { nowMs: nowMs });
  assert.equal(second.moved, 1);
  assert.equal(fs.existsSync(twinPath), false, 'an identical copy is deduplicated');
  assert.equal(fs.readFileSync(path.join(doneDir, twin.id + '.json'), 'utf8'), twinRaw);
});

test(
  'lock: a named pipe in place of the lock file is unverified and never opened',
  { skip: process.platform === 'win32' },
  (t) => {
    const ctx = fixture(t);
    const pipe = path.join(ctx.home, 'job.lock');
    assert.equal(spawnSync('mkfifo', [pipe]).status, 0);
    const rec = record(ctx, 91, { criticalLock: pipe });
    // in a process of its own: opening a pipe without a writer would block this one for ever
    const r = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "import { criticalOf } from './src/runner.js';" +
          'console.log(JSON.stringify(criticalOf(JSON.parse(process.argv[1]), { alive: () => true })));',
        JSON.stringify(rec),
      ],
      { cwd: path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), encoding: 'utf8', timeout: 8000 * slow() },
    );
    assert.equal(r.status, 0, 'ended by ' + r.signal + ' ' + r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { critical: true, reasons: ['lock-unverified'] });
  },
);
