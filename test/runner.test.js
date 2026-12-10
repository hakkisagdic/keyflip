// The keyflip runner: jobs live under the runner (not the caller), stop signals only the recorded
// process group, critical sections are reported by `keyflip state`, a restarted runner re-adopts its
// jobs, and the at-risk scan lists only descendants of an app's main process. Every process a test
// starts is recorded by pid and stopped by that pid (or its recorded group) before the test ends.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx, psSkipReason } from './helpers.js';
import * as runner from '../src/runner.js';
import * as ledger from '../src/ledger.js';
import * as kfstate from '../src/kfstate.js';
import * as runnercli from '../src/runnercli.js';
import * as mcp from '../src/mcp.js';
import * as notify from '../src/notify.js';
import * as config from '../src/config.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
const POSIX = process.platform !== 'win32';
// The runner proves a recorded pid is still its own with `ps`. Where `ps` cannot be executed at all (the kit gate
// sandbox denies it) a runner never reports itself as serving, so the tests that start a real one are skipped
// there, with the reason in the output, instead of waiting out their timeout.
const NEEDS_PS = POSIX ? psSkipReason() : 'POSIX-only: runner process groups';

function sleep(ms) {
  return new Promise(function (r) {
    setTimeout(r, ms);
  });
}
async function until(fn, ms, what) {
  const end = Date.now() + (ms || 5000);
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting for ' + (what || 'condition'));
    await sleep(50);
  }
}
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}
function groupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}
function psOf(pid) {
  const r = spawnSync('ps', ['-o', 'ppid=,pgid=', '-p', String(pid)], { encoding: 'utf8' });
  const m = /(\d+)\s+(\d+)/.exec(r.stdout || '');
  return m ? { ppid: parseInt(m[1], 10), pgid: parseInt(m[2], 10) } : null;
}

function envFor(ctx) {
  return Object.assign({}, process.env, { HOME: ctx.home, KEYFLIP_CONFIG_DIR: ctx.configDir });
}

// A real `keyflip run serve` for this test's config dir. Returns the child; stopRunner ends it by pid.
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
async function stopRunner(child) {
  child.kill('SIGTERM');
  await child.exited;
}

// Stop every job of this config dir that is still running, by its recorded group.
function cleanupJobs(t, ctx) {
  t.after(async function () {
    // Only jobs a runner started in this test (fake records carry no runnerPid), and only while their
    // own leader is still alive: never a group whose id might have been reused.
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

// A detached `sleep` the test owns: its own group, killed by pid in t.after.
function ownSleep(t, secs) {
  const c = spawn('sleep', [String(secs || 600)], { detached: true, stdio: 'ignore' });
  t.after(function () {
    if (alive(c.pid)) process.kill(c.pid, 'SIGKILL');
  });
  return c;
}

let seq = 0;
function fakeJob(ctx, fields) {
  const id =
    'j-20261201-120000-' +
    String(100000 + seq++)
      .slice(-6)
      .replace(/\d/g, (d) => 'abcdef0123'[d]);
  const rec = Object.assign(
    {
      version: 1,
      id: id,
      owner: 'script:fake',
      tool: 'script',
      ownerName: 'fake',
      label: null,
      cmd: ['sleep', '600'],
      cwd: ctx.home,
      log: null,
      critical: false,
      criticalLock: null,
      criticalSelf: false,
      state: 'running',
      startedAt: new Date().toISOString(),
      startedAtMs: Date.now(),
      exitCode: null,
      signal: null,
    },
    fields,
  );
  fs.mkdirSync(path.join(runner.runnerDir(ctx), 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(runner.runnerDir(ctx), 'jobs', id + '.json'), JSON.stringify(rec));
  return rec;
}

function jobKinds(ctx, id) {
  return ledger.query(ctx, { job: id }).map(function (e) {
    return e.kind;
  });
}

test(
  'a job started from a short-lived parent keeps running after it exits, under the runner, in its own group',
  { skip: NEEDS_PS },
  async function (t) {
    const ctx = makeCtx();
    cleanupJobs(t, ctx);
    const rn = await startRunner(t, ctx);
    // The caller: a throwaway shell running the CLI. spawnSync returns only after both have exited.
    const r = spawnSync(
      '/bin/sh',
      ['-c', '"$0" "$1" run --owner kiro:test --label smoke --json -- sleep 30', process.execPath, BIN],
      {
        env: envFor(ctx),
        encoding: 'utf8',
      },
    );
    assert.strictEqual(r.status, 0, r.stderr);
    const job = JSON.parse(r.stdout).job;
    assert.strictEqual(job.state, 'running');
    assert.strictEqual(job.owner, 'kiro:test');
    assert.strictEqual(job.tool, 'kiro');
    assert.ok(alive(job.pid), 'the job outlived its caller');
    const ps = psOf(job.pid);
    assert.strictEqual(ps.ppid, rn.pid, 'the job is a child of the runner, not of the caller');
    assert.strictEqual(ps.pgid, job.pid, 'the job leads its own process group');
    assert.notStrictEqual(ps.pgid, psOf(process.pid).pgid);
    assert.strictEqual(job.pgid, job.pid);

    const st = await kfstate.state(ctx, { accounts: () => ({}), pendingSwitch: () => null, loginHealth: () => null });
    assert.deepStrictEqual(
      st.jobs.map((j) => j.id),
      [job.id],
      'keyflip state shows the running job',
    );
    assert.strictEqual(st.runner.pid, rn.pid);

    const s = await runner.stop(ctx, job.id, { graceMs: 3000 });
    assert.strictEqual(s.stopped, true);
    assert.ok(!groupAlive(job.pgid), 'the job group is gone');
    const done = await until(
      () => {
        const j = runner.readJob(ctx, job.id);
        return j.state === 'exited' && j;
      },
      5000,
      'the runner to record the exit',
    );
    assert.strictEqual(done.signal, 'SIGTERM');
    // finish() sets the record state first and appends job.exit just after: wait for the event, never read once.
    await until(() => jobKinds(ctx, job.id).includes('job.exit'), 3000, 'the job.exit event');
    assert.deepStrictEqual(jobKinds(ctx, job.id), ['job.start', 'job.stop', 'job.exit'], 'one event per job step');
    // `wait` on a job a signal ended is never a success: 128 + SIGTERM.
    const w = spawnSync(process.execPath, [BIN, 'run', 'wait', job.id], { env: envFor(ctx), encoding: 'utf8' });
    assert.strictEqual(w.status, 143, w.stdout + w.stderr);
    await stopRunner(rn);
    assert.strictEqual(runner.runnerState(ctx).alive, false);
  },
);

test(
  'a restarted runner re-adopts a live job and closes one that died meanwhile as lost',
  { skip: NEEDS_PS },
  async function (t) {
    const ctx = makeCtx();
    cleanupJobs(t, ctx);
    const a = await startRunner(t, ctx);
    const job = await runner.submit(ctx, { owner: 'script:adopt', cmd: ['sleep', '600'], cwd: ctx.home });
    assert.strictEqual(job.state, 'running');
    await stopRunner(a);
    assert.ok(alive(job.pid), 'the job survives the runner stopping');
    // A record left "running" whose process is gone (it died while no runner was up).
    const gone = spawnSync('true');
    const dead = fakeJob(ctx, { pid: gone.pid, pgid: gone.pid });
    // A request made while no runner served, 20 minutes ago: never started late.
    const stale = fakeJob(ctx, {
      state: 'queued',
      pid: null,
      pgid: null,
      requestedAt: new Date(Date.now() - 20 * 60e3).toISOString(),
    });
    fs.mkdirSync(path.join(runner.runnerDir(ctx), 'queue'), { recursive: true });
    fs.writeFileSync(
      path.join(runner.runnerDir(ctx), 'queue', stale.id + '.json'),
      JSON.stringify({ id: stale.id, env: {} }),
    );

    const b = await startRunner(t, ctx);
    const st = await until(() => runner.readJob(ctx, stale.id).state === 'failed', 20000, 'the stale request');
    assert.ok(st);
    assert.match(runner.readJob(ctx, stale.id).error, /stale request/);
    assert.ok(!jobKinds(ctx, stale.id).includes('job.start'), 'a stale request is never started');
    assert.deepStrictEqual(
      fs.readdirSync(path.join(runner.runnerDir(ctx), 'queue')),
      [],
      'its environment is off the disk',
    );
    assert.strictEqual(runner.readJob(ctx, job.id).state, 'running', 're-adopted');
    const lost = await until(() => runner.readJob(ctx, dead.id).state === 'lost', 20000, 'lost');
    assert.ok(lost);
    await until(() => jobKinds(ctx, dead.id).includes('job.exit'), 20000, 'the lost job.exit event');
    assert.deepStrictEqual(jobKinds(ctx, dead.id), ['job.exit']);

    await runner.stop(ctx, job.id, { graceMs: 3000 });
    const ended = await until(
      () => {
        const j = runner.readJob(ctx, job.id);
        return j.state === 'exited' && j;
      },
      20000,
      'the adopted exit',
    );
    assert.strictEqual(ended.exitUnknown, true, 'an adopted job has no exit status to report');
    assert.strictEqual(runnercli.exitCodeOf(ended), 1, 'so wait does not call it a success');
    await until(() => jobKinds(ctx, job.id).includes('job.exit'), 20000, 'the adopted job.exit event');
    assert.deepStrictEqual(jobKinds(ctx, job.id), ['job.start', 'job.stop', 'job.exit']);
    await stopRunner(b);
  },
);

test('stop signals only the recorded process group, and refuses a reused pid', { skip: NEEDS_PS }, async function (t) {
  const ctx = makeCtx();
  const mine = ownSleep(t);
  const other = ownSleep(t);
  await until(() => psOf(mine.pid) && psOf(other.pid), 60000, 'the sleeps');
  const rec = fakeJob(ctx, { pid: mine.pid, pgid: mine.pid });
  const calls = [];
  const kill = function (pid, sig) {
    calls.push([pid, sig]);
    return process.kill(pid, sig);
  };
  const r = await runner.stop(ctx, rec.id, { graceMs: 60000 }, { kill: kill });
  assert.strictEqual(r.stopped, true);
  assert.ok(calls.length >= 1);
  calls.forEach(function (c) {
    assert.strictEqual(c[0], -mine.pid, 'only the recorded group is signalled');
  });
  await until(() => !alive(mine.pid), 60000, 'the job to end');
  assert.ok(alive(other.pid), 'a process outside the group is untouched');
  // No runner: stop closes the record itself, one job.stop and one job.exit.
  assert.strictEqual(runner.readJob(ctx, rec.id).state, 'exited');
  assert.deepStrictEqual(jobKinds(ctx, rec.id), ['job.stop', 'job.exit']);

  // The recorded leader pid now belongs to a process started long after the job: nothing is sent.
  const reused = fakeJob(ctx, { pid: other.pid, pgid: other.pid, startedAtMs: Date.now() - 3600e3 });
  calls.length = 0;
  const r2 = await runner.stop(ctx, reused.id, { graceMs: 0 }, { kill: kill });
  assert.strictEqual(r2.stopped, false);
  assert.match(r2.reason, /reused/);
  assert.deepStrictEqual(calls, []);
  assert.ok(alive(other.pid));
});

test(
  'critical sections (flag, enter/leave, a lock made by the job tree) are reported by keyflip state',
  { skip: !POSIX && 'POSIX-only: runner process groups' },
  async function () {
    const ctx = makeCtx();
    const lockDir = path.join(ctx.home, 'locks');
    fs.mkdirSync(lockDir);
    const self = fakeJob(ctx, { pid: 1001, pgid: 1001, owner: 'codex:self', tool: 'codex' });
    const flag = fakeJob(ctx, { pid: 1002, pgid: 1002, critical: true });
    const own = fakeJob(ctx, { pid: 1003, pgid: 1003, criticalLock: path.join(lockDir, 'own.lock') });
    const child = fakeJob(ctx, { pid: 1004, pgid: 1004, criticalLock: path.join(lockDir, 'child.lock') });
    const foreign = fakeJob(ctx, { pid: 1005, pgid: 1005, criticalLock: path.join(lockDir, 'foreign.lock') });
    const fresh = fakeJob(ctx, {
      pid: 1006,
      pgid: 1006,
      criticalLock: path.join(lockDir, 'fresh.lock'),
      startedAtMs: Date.now() - 1000,
    });
    const stale = fakeJob(ctx, {
      pid: 1007,
      pgid: 1007,
      criticalLock: path.join(lockDir, 'stale.lock'),
      startedAtMs: Date.now() + 60000,
    });
    const absent = fakeJob(ctx, { pid: 1008, pgid: 1008, criticalLock: path.join(lockDir, 'absent.lock') });
    fs.writeFileSync(own.criticalLock, JSON.stringify({ pid: 1003 }));
    fs.writeFileSync(child.criticalLock, '4242\n'); // a grandchild of job 1004 wrote it
    fs.writeFileSync(foreign.criticalLock, '9999\n'); // some other process holds it
    fs.writeFileSync(fresh.criticalLock, 'held\n'); // no pid: made after the job started
    fs.writeFileSync(stale.criticalLock, 'held\n'); // no pid: older than the job
    const ps = [
      { pid: 1004, ppid: 1, pgid: 1004, etime: '01:00', ageSec: 60, command: 'make' },
      { pid: 4241, ppid: 1004, pgid: 4241, etime: '00:30', ageSec: 30, command: 'sh' },
      { pid: 4242, ppid: 4241, pgid: 4241, etime: '00:20', ageSec: 20, command: 'git push' },
      { pid: 9999, ppid: 1, pgid: 9999, etime: '00:10', ageSec: 10, command: 'other' },
    ];
    const deps = {
      accounts: () => ({ claude: { cli: 'work', desktop: null } }),
      pendingSwitch: () => null,
      loginHealth: () => null,
      proc: { ps: ps, alive: () => true },
    };

    runner.critical(ctx, self.id, true);
    let st = await kfstate.state(ctx, deps);
    const crit = function (s) {
      return s.critical
        .map(function (c) {
          return c.id + ':' + c.reasons.join(',');
        })
        .sort();
    };
    assert.deepStrictEqual(
      crit(st),
      [self.id + ':self', flag.id + ':flag', own.id + ':lock', child.id + ':lock', fresh.id + ':lock'].sort(),
    );
    assert.deepStrictEqual(st.accounts, { claude: { cli: 'work', desktop: null } });
    [foreign, stale, absent].forEach(function (j) {
      assert.ok(!st.critical.some((c) => c.id === j.id), j.id + ' is not critical');
    });

    runner.critical(ctx, self.id, false);
    st = await kfstate.state(ctx, deps);
    assert.ok(!st.critical.some((c) => c.id === self.id), 'leave ends it');
    assert.deepStrictEqual(jobKinds(ctx, self.id), ['job.critical.enter', 'job.critical.leave']);
    assert.deepStrictEqual(
      st.recent.map((e) => e.kind),
      ['job.critical.enter', 'job.critical.leave'],
      'state carries the recent ledger events',
    );
  },
);

test('orphans-at-risk lists only descendants of the app main process, not its helpers or anything else', function () {
  const ctx = makeCtx();
  const ps = [
    '    1     0     1 10-00:00:00 /sbin/launchd',
    '  100     1   100    02:00:00 /Applications/Claude.app/Contents/MacOS/Claude',
    '  101   100   100    02:00:00 /Applications/Claude.app/Contents/Frameworks/Claude Helper (Renderer).app/Contents/MacOS/Claude Helper (Renderer) --type=renderer',
    '  200   100   200    01:00:00 /Users/someone/Library/Application Support/Claude/claude-code/2.1.0/claude --output-format stream-json',
    '  201   200   201       30:00 /bin/zsh -c make bt-heavy',
    '  202   201   201       29:59 make bt-heavy',
    '  300     1   300    05:00:00 /usr/bin/some-daemon',
    '  301   300   300    05:00:00 sleep 999',
    '  400     1   400    03:00:00 /Applications/Kiro.app/Contents/MacOS/Electron',
    '  401   400   401       10:00 node build.js',
  ].join('\n');
  const deps = {
    ps: () => ps,
    cwdOf: function (pid) {
      return '/work/' + pid;
    },
  };
  const claude = runner.orphansAtRisk(ctx, { tool: 'claude-desktop' }, deps);
  assert.strictEqual(claude.length, 1);
  assert.deepStrictEqual(claude[0].app, { pid: 100, bundle: 'Claude.app' });
  assert.deepStrictEqual(
    claude[0].processes.map((p) => p.pid),
    [200, 201, 202],
  );
  assert.strictEqual(claude[0].processes[2].cwd, '/work/202');
  assert.strictEqual(claude[0].processes[1].age, '30:00');
  assert.strictEqual(claude[0].processes[1].ageSec, 1800);
  const kiro = runner.orphansAtRisk(ctx, { tool: 'kiro' }, deps);
  assert.deepStrictEqual(
    kiro[0].processes.map((p) => p.pid),
    [401],
  );
  const all = runner.orphansAtRisk(ctx, {}, deps);
  assert.deepStrictEqual(all.map((a) => a.tool).sort(), ['claude-desktop', 'kiro']);
  all.forEach(function (a) {
    a.processes.forEach(function (p) {
      assert.ok([300, 301, 101].indexOf(p.pid) === -1, 'never an unrelated process or the app itself');
    });
  });
  assert.throws(() => runner.orphansAtRisk(ctx, { tool: 'script' }, deps), /no app to scan/);
});

test('owner, routing and a runner that is not serving', async function () {
  assert.deepStrictEqual(runner.parseOwner('codex:nightly'), {
    owner: 'codex:nightly',
    tool: 'codex',
    name: 'nightly',
  });
  assert.throws(() => runner.parseOwner('vim:x'), /tool one of/);
  assert.throws(() => runner.parseOwner('kiro'), /needs a session or name/);
  assert.strictEqual(runnercli.isRunnerInvocation(['work']), false, 'run <account> stays a parallel session');
  assert.strictEqual(runnercli.isRunnerInvocation(['work', '--', 'list']), false);
  assert.strictEqual(runnercli.isRunnerInvocation(['--owner', 'kiro:x', '--', 'ls']), true);
  assert.strictEqual(runnercli.isRunnerInvocation(['--owner=kiro:x', '--', 'ls']), true);
  assert.strictEqual(runnercli.isRunnerInvocation(['list', '--running']), true);
  assert.strictEqual(runnercli.isRunnerInvocation(['orphans-at-risk']), true);
  const ctx = makeCtx();
  await assert.rejects(runner.submit(ctx, { owner: 'script:x', cmd: ['true'] }), (e) => e.code === 'RUNNER_DOWN');
  assert.throws(() => runner.status(ctx, '../../etc/passwd'), /not a job id/);
});

test('MCP: the runner, ledger and state tools are listed; start and stop need confirm=true', async function () {
  const ctx = makeCtx();
  const list = await mcp.handle(ctx, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = list.result.tools.map((t) => t.name);
  [
    'keyflip_run_list',
    'keyflip_run_status',
    'keyflip_ledger_query',
    'keyflip_state',
    'keyflip_run_start',
    'keyflip_run_stop',
  ].forEach(function (n) {
    assert.ok(names.indexOf(n) !== -1, n + ' is listed');
  });
  const byName = (n) => list.result.tools.find((t) => t.name === n);
  ['keyflip_run_list', 'keyflip_run_status', 'keyflip_ledger_query', 'keyflip_state'].forEach(function (n) {
    assert.strictEqual(byName(n).annotations.readOnlyHint, true, n + ' is read-only');
  });
  for (const n of ['keyflip_run_start', 'keyflip_run_stop']) {
    assert.strictEqual(byName(n).annotations.readOnlyHint, false);
    const r = await mcp.handle(ctx, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: n,
        arguments:
          n === 'keyflip_run_start' ? { owner: 'agy:x', command: ['true'] } : { id: 'j-20261201-120000-abcdef' },
      },
    });
    assert.strictEqual(r.result.isError, true);
    assert.match(r.result.content[0].text, /confirm=true/);
  }
  ledger.append(ctx, { kind: 'autoswitch.tick', tool: 'claude', result: 'below' });
  const q = await mcp.handle(ctx, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'keyflip_ledger_query', arguments: { kind: 'autoswitch' } },
  });
  assert.strictEqual(q.result.structuredContent.events.length, 1);
});

test(
  'a stale runner.json (crashed runner, pid reused) does not count as a serving runner',
  { skip: !POSIX && 'POSIX-only: runner process groups' },
  async function (t) {
    const ctx = makeCtx();
    const other = ownSleep(t);
    fs.mkdirSync(runner.runnerDir(ctx), { recursive: true });
    fs.writeFileSync(
      path.join(runner.runnerDir(ctx), 'runner.json'),
      JSON.stringify({ pid: other.pid, startedAtMs: Date.now() }),
    );
    assert.strictEqual(runner.runnerState(ctx).alive, false, 'a live pid that is not `run serve`');
    const rec = { pid: other.pid, startedAtMs: Date.now() };
    assert.strictEqual(
      runner.isRunnerProcess(rec, { procInfo: () => ({ ageSec: 0, command: 'node keyflip.js run serve' }) }),
      true,
    );
    assert.strictEqual(
      runner.isRunnerProcess(rec, { procInfo: () => ({ ageSec: 3600, command: 'node keyflip.js run serve' }) }),
      false,
      'a runner started long before the recorded time is another one',
    );
    await assert.rejects(runner.submit(ctx, { owner: 'script:x', cmd: ['true'] }), (e) => e.code === 'RUNNER_DOWN');
  },
);

test('a request the runner does not pick up is withdrawn: the queue file (and its environment) leaves the disk', async function () {
  const ctx = makeCtx();
  await assert.rejects(
    runner.submit(
      ctx,
      { owner: 'script:x', cmd: ['true'], cwd: ctx.home, env: { SECRET_ENV: 'x' } },
      { assumeRunner: 99999, waitMs: 200 },
    ),
    /did not pick the job up/,
  );
  assert.deepStrictEqual(fs.readdirSync(path.join(runner.runnerDir(ctx), 'queue')), []);
  const j = runner.allJobs(ctx)[0];
  assert.strictEqual(j.state, 'failed');
});

test(
  'stop refuses a group whose leader has exited unless forced, then signals only that group',
  { skip: !POSIX && 'POSIX-only: runner process groups' },
  async function (t) {
    const ctx = makeCtx();
    // A leader that leaves a member behind in its own group, then exits.
    const sh = spawn('/bin/sh', ['-c', 'sleep 30 & exit 0'], { detached: true, stdio: 'ignore' });
    const pgid = sh.pid;
    t.after(function () {
      if (groupAlive(pgid)) process.kill(-pgid, 'SIGKILL');
    });
    await new Promise((r) => sh.once('exit', r));
    assert.ok(groupAlive(pgid), 'the member is still running');
    const rec = fakeJob(ctx, { pid: pgid, pgid: pgid });
    const r = await runner.stop(ctx, rec.id, { graceMs: 2000 });
    assert.strictEqual(r.stopped, false);
    assert.match(r.reason, /--force/);
    assert.ok(groupAlive(pgid));
    const r2 = await runner.stop(ctx, rec.id, { graceMs: 2000, forceGroup: true });
    assert.strictEqual(r2.stopped, true);
    assert.ok(!groupAlive(pgid));
  },
);

test('wait exit codes, a dead job is never critical, and an account named like a subcommand keeps its meaning', function () {
  assert.strictEqual(runnercli.exitCodeOf({ exitCode: 3 }), 3);
  assert.strictEqual(runnercli.exitCodeOf({ exitCode: null, signal: 'SIGKILL' }), 137);
  assert.strictEqual(runnercli.exitCodeOf({ exitCode: null, signal: null, state: 'lost' }), 1);
  const gone = spawnSync('true');
  const c = runner.criticalOf({ state: 'running', pid: gone.pid, pgid: gone.pid, critical: true });
  assert.strictEqual(c.critical, false, 'a stale running record does not hold a switch back');
  assert.strictEqual(
    runnercli.isRunnerInvocation(['list'], (n) => n === 'list'),
    false,
  );
  assert.strictEqual(
    runnercli.isRunnerInvocation(['list'], () => false),
    true,
  );
  assert.strictEqual(
    runnercli.isRunnerInvocation(['--owner', 'kiro:x', '--', 'ls'], () => true),
    true,
  );
});

// FAB-2223: an option `keyflip run` does not know is refused instead of silently dropped; --env KEY=VALUE works.
function runIo() {
  const out = { printed: [], failed: null };
  return {
    out,
    io: {
      JSON_MODE: false,
      print: (l) => out.printed.push(l),
      jsonOut: () => {},
      fail: (m) => {
        out.failed = m;
      },
    },
  };
}
test('FAB-2223: keyflip run refuses an unknown option and starts nothing', async function () {
  const ctx = makeCtx();
  const r = runIo();
  await runnercli.runCli(ctx, ['--owner', 'test:x', '--envv', 'A=1', '--', 'true'], r.io);
  assert.match(r.out.failed, /unknown option: --envv/);
  assert.deepStrictEqual(r.out.printed, []);
});
test('FAB-2223: --env needs KEY=VALUE and refuses the login and API-key names', async function () {
  const ctx = makeCtx();
  for (const bad of ['NOEQUALS', '1BAD=x', 'ANTHROPIC_API_KEY=sk-x', 'CLAUDE_CODE_OAUTH_TOKEN=x']) {
    const r = runIo();
    await runnercli.runCli(ctx, ['--owner', 'test:x', '--env', bad, '--', 'true'], r.io);
    assert.ok(r.out.failed, bad + ' is refused');
    assert.ok(!/sk-x/.test(r.out.failed), 'the value is never echoed');
  }
});
test(
  'FAB-2223: --env KEY=VALUE reaches the job (and the value is not in the job record)',
  { skip: NEEDS_PS },
  async function (t) {
    const ctx = makeCtx();
    cleanupJobs(t, ctx);
    await startRunner(t, ctx);
    const r = runIo();
    await runnercli.runCli(
      ctx,
      [
        '--owner',
        'script:env',
        '--env',
        'KF_E2E_PROBE=hello42',
        '--',
        process.execPath,
        '-e',
        'console.log(process.env.KF_E2E_PROBE)',
      ],
      r.io,
    );
    assert.strictEqual(r.out.failed, null);
    const id = r.out.printed[0];
    let rec;
    for (let i = 0; i < 100; i++) {
      rec = runner.status(ctx, id);
      if (rec.state !== 'running' && rec.state !== 'queued') break;
      await new Promise((res) => setTimeout(res, 50));
    }
    assert.ok(fs.readFileSync(rec.log, 'utf8').indexOf('hello42') !== -1, 'the job saw the variable');
    assert.ok(JSON.stringify(rec).indexOf('hello42') === -1, 'the value is not recorded');
  },
);

test('FAB-3190: archiveDone moves old finished records to jobs-done and list --all includes them', async function () {
  const ctx = makeCtx();
  const nowMs = Date.UTC(2026, 11, 8, 12, 0, 0);
  const oldIds = [];
  for (let i = 0; i < 300; i++) {
    const rec = fakeJob(ctx, {
      state: 'exited',
      exitCode: 0,
      endedAt: new Date(nowMs - (49 + i) * 3600e3).toISOString(),
    });
    oldIds.push(rec.id);
  }
  const recentIds = [];
  for (let i = 0; i < 5; i++) {
    const rec = fakeJob(ctx, {
      state: 'exited',
      exitCode: 0,
      endedAt: new Date(nowMs - (10 + i) * 60e3).toISOString(),
    });
    recentIds.push(rec.id);
  }
  const runningIds = [];
  for (let i = 0; i < 2; i++) {
    const rec = fakeJob(ctx, {
      state: 'running',
      pid: 10000 + i,
      pgid: 10000 + i,
      endedAt: null,
    });
    runningIds.push(rec.id);
  }

  const res = runner.archiveDone(ctx, { nowMs: nowMs });
  assert.deepStrictEqual(res, { moved: 300, kept: 7 });

  const jobsPath = path.join(runner.runnerDir(ctx), 'jobs');
  const donePath = path.join(runner.runnerDir(ctx), 'jobs-done');
  assert.deepStrictEqual(
    fs.readdirSync(jobsPath).sort(),
    recentIds
      .concat(runningIds)
      .map((id) => id + '.json')
      .sort(),
  );
  assert.deepStrictEqual(fs.readdirSync(donePath).sort(), oldIds.map((id) => id + '.json').sort());
  if (POSIX) {
    assert.strictEqual(fs.statSync(donePath).mode & 0o777, 0o700);
  }

  assert.deepStrictEqual(
    runner
      .list(ctx, { running: true })
      .map((j) => j.id)
      .sort(),
    runningIds.slice().sort(),
  );
  assert.strictEqual(runner.list(ctx).length, 7);
  assert.strictEqual(runner.list(ctx, { all: true }).length, 307);

  const r1 = runIo();
  await runnercli.runCli(ctx, ['list'], r1.io);
  assert.strictEqual(r1.out.failed, null);
  assert.strictEqual(r1.out.printed.length, 7);

  const r2 = runIo();
  await runnercli.runCli(ctx, ['list', '--all'], r2.io);
  assert.strictEqual(r2.out.failed, null);
  assert.strictEqual(r2.out.printed.length, 307);

  assert.match(runnercli.RUN_USAGE, /--all/);
});

test('FAB-3190: single-id lookups read from jobs-done while updateJob stays on jobs/', async function () {
  const ctx = makeCtx();
  const nowMs = Date.UTC(2026, 11, 8, 12, 0, 0);
  const logsDir = path.join(runner.runnerDir(ctx), 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const rec = fakeJob(ctx, {
    state: 'exited',
    exitCode: 0,
    endedAt: new Date(nowMs - 72 * 3600e3).toISOString(),
  });
  const logFile = path.join(logsDir, rec.id + '.log');
  fs.writeFileSync(logFile, 'line-1\nline-2\n');

  assert.deepStrictEqual(runner.archiveDone(ctx, { nowMs: nowMs }), { moved: 1, kept: 0 });
  assert.ok(fs.existsSync(logFile), 'log file stays in logs/');

  const st = runner.status(ctx, rec.id);
  assert.strictEqual(st.id, rec.id);
  assert.strictEqual(st.state, 'exited');

  assert.deepStrictEqual(runner.logs(ctx, rec.id), {
    id: rec.id,
    file: logFile,
    lines: ['line-1', 'line-2'],
  });

  const w = await runner.wait(ctx, rec.id);
  assert.strictEqual(w.done, true);
  assert.strictEqual(w.record.id, rec.id);

  const s = await runner.stop(ctx, rec.id);
  assert.strictEqual(s.stopped, false);
  assert.strictEqual(s.reason, 'not running (exited)');
  assert.strictEqual(s.record.id, rec.id);
  assert.strictEqual(fs.existsSync(path.join(runner.runnerDir(ctx), 'jobs', rec.id + '.json')), false);

  assert.throws(() => runner.critical(ctx, rec.id, true), /no such job/);
  assert.strictEqual(fs.existsSync(path.join(runner.runnerDir(ctx), 'jobs', rec.id + '.json')), false);
});

test('FAB-3190: archiveDone skips locked, live, corrupt and recent records, honors keepDoneHours', function () {
  const ctx = makeCtx();
  const nowMs = Date.UTC(2026, 11, 8, 12, 0, 0);
  const jobsPath = path.join(runner.runnerDir(ctx), 'jobs');
  const donePath = path.join(runner.runnerDir(ctx), 'jobs-done');

  const locked = fakeJob(ctx, {
    state: 'exited',
    exitCode: 0,
    endedAt: new Date(nowMs - 72 * 3600e3).toISOString(),
  });
  fs.mkdirSync(path.join(jobsPath, locked.id + '.json.lock'));

  const oldRunning = fakeJob(ctx, {
    state: 'running',
    pid: 20001,
    pgid: 20001,
    startedAt: new Date(nowMs - 10 * 24 * 3600e3).toISOString(),
    startedAtMs: nowMs - 10 * 24 * 3600e3,
    endedAt: null,
  });
  const tenDaysAgo = new Date(nowMs - 10 * 24 * 3600e3);
  fs.utimesSync(path.join(jobsPath, oldRunning.id + '.json'), tenDaysAgo, tenDaysAgo);

  const oldQueued = fakeJob(ctx, {
    state: 'queued',
    pid: null,
    pgid: null,
    requestedAt: new Date(nowMs - 10 * 24 * 3600e3).toISOString(),
    endedAt: null,
  });
  fs.utimesSync(path.join(jobsPath, oldQueued.id + '.json'), tenDaysAgo, tenDaysAgo);

  const oldMtimeNoEnded = fakeJob(ctx, {
    state: 'failed',
    endedAt: null,
  });
  const oldMtime = new Date(nowMs - 72 * 3600e3);
  fs.utimesSync(path.join(jobsPath, oldMtimeNoEnded.id + '.json'), oldMtime, oldMtime);

  const freshMtimeNoEnded = fakeJob(ctx, {
    state: 'failed',
    endedAt: null,
  });
  const freshMtime = new Date(nowMs - 3600e3);
  fs.utimesSync(path.join(jobsPath, freshMtimeNoEnded.id + '.json'), freshMtime, freshMtime);

  const corruptId = 'j-20261201-120000-dead00';
  fs.writeFileSync(path.join(jobsPath, corruptId + '.json'), '{not-valid-json');

  const res = runner.archiveDone(ctx, { nowMs: nowMs });
  assert.deepStrictEqual(res, { moved: 1, kept: 5 });
  assert.ok(fs.existsSync(path.join(donePath, oldMtimeNoEnded.id + '.json')));
  for (const id of [locked.id, oldRunning.id, oldQueued.id, freshMtimeNoEnded.id, corruptId]) {
    assert.ok(fs.existsSync(path.join(jobsPath, id + '.json')), id + ' stays in jobs/');
  }

  fs.writeFileSync(path.join(ctx.configDir, 'config.json'), JSON.stringify({ 'runner.keepDoneHours': 12 }));
  const dayOld = fakeJob(ctx, {
    state: 'exited',
    exitCode: 0,
    endedAt: new Date(nowMs - 24 * 3600e3).toISOString(),
  });
  assert.deepStrictEqual(runner.archiveDone(ctx, { nowMs: nowMs, keepMs: 36 * 3600e3 }), { moved: 0, kept: 6 });
  assert.ok(fs.existsSync(path.join(jobsPath, dayOld.id + '.json')));

  assert.deepStrictEqual(runner.archiveDone(ctx, { nowMs: nowMs }), { moved: 1, kept: 5 });
  assert.ok(fs.existsSync(path.join(donePath, dayOld.id + '.json')));
});

test('FAB-3190: serve() runs archiveDone periodically', async function () {
  const ctx = makeCtx();
  const old = fakeJob(ctx, {
    state: 'exited',
    exitCode: 0,
    endedAt: new Date(Date.now() - 72 * 3600e3).toISOString(),
  });
  const liveFile = path.join(runner.runnerDir(ctx), 'jobs', old.id + '.json');
  const doneFile = path.join(runner.runnerDir(ctx), 'jobs-done', old.id + '.json');
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal });
  try {
    await until(() => fs.existsSync(doneFile) && !fs.existsSync(liveFile), 5000, 'periodic archive');
  } finally {
    ac.abort();
    await srv;
  }
  assert.ok(fs.existsSync(doneFile));
  assert.strictEqual(fs.existsSync(liveFile), false);
});

function deadPid() {
  return spawnSync(process.execPath, ['-e', '']).pid;
}

test('serve sends a single job-lost notification for multiple dead jobs and caps list at 5', async function () {
  const ctx = makeCtx();
  const pids = [deadPid(), deadPid()];
  const j1 = fakeJob(ctx, {
    owner: 'kiro:build',
    label: 'nightly',
    pid: pids[0],
    pgid: pids[0],
    cmd: ['/usr/bin/env', 'SECRET_KEY=leaked'],
    account: 'alice',
    accountDir: '/secret/dir',
  });
  const j2 = fakeJob(ctx, { owner: 'script:sync', label: null, pid: pids[1], pgid: pids[1] });
  const calls = [];
  const ac = new AbortController();
  const p = runner.serve(ctx, {
    signal: ac.signal,
    handleSignals: false,
    pollMs: 50,
    deps: {
      notify: async function (c, ev, payload) {
        calls.push({ c, ev, payload });
      },
    },
  });
  await until(() => calls.length === 1, 5000, 'single job-lost notify call');
  ac.abort();
  const res = await p;
  assert.strictEqual(res.ok, true);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].ev, 'job-lost');
  assert.strictEqual(calls[0].payload.count, 2);
  assert.match(calls[0].payload.message, /2 job\(s\) ended while no runner was up/);
  assert.strictEqual(calls[0].payload.jobs.length, 2);
  assert.deepStrictEqual(Object.keys(calls[0].payload.jobs[0]).sort(), ['endedAt', 'id', 'label', 'owner']);
  assert.strictEqual(calls[0].payload.jobs[0].id, j1.id);
  assert.strictEqual(calls[0].payload.jobs[1].id, j2.id);
  const serialized = JSON.stringify(calls[0].payload);
  assert.strictEqual(serialized.indexOf('SECRET_KEY'), -1);
  assert.strictEqual(serialized.indexOf('/secret/dir'), -1);
  assert.strictEqual(runner.readJob(ctx, j1.id).state, 'lost');
  assert.strictEqual(runner.readJob(ctx, j2.id).state, 'lost');

  // 7 dead jobs -> count: 7, jobs capped at 5
  const ctx7 = makeCtx();
  for (let i = 0; i < 7; i++) {
    const dp = deadPid();
    fakeJob(ctx7, { owner: 'script:batch', pid: dp, pgid: dp });
  }
  const calls7 = [];
  const ac7 = new AbortController();
  const p7 = runner.serve(ctx7, {
    signal: ac7.signal,
    handleSignals: false,
    pollMs: 50,
    deps: {
      notify: async function (c, ev, payload) {
        calls7.push({ ev, payload });
      },
    },
  });
  await until(() => calls7.length === 1, 5000, 'batch job-lost notify');
  ac7.abort();
  await p7;
  assert.strictEqual(calls7[0].payload.count, 7);
  assert.strictEqual(calls7[0].payload.jobs.length, 5);
});

test('serve sends no job-lost notification when there are no lost jobs and survives notify failures', async function () {
  const ctxEmpty = makeCtx();
  let called = 0;
  const acEmpty = new AbortController();
  const pEmpty = runner.serve(ctxEmpty, {
    signal: acEmpty.signal,
    handleSignals: false,
    pollMs: 50,
    deps: {
      notify: async function () {
        called += 1;
      },
    },
  });
  await sleep(100);
  acEmpty.abort();
  await pEmpty;
  assert.strictEqual(called, 0);

  // Sync throw and async rejection from notify must not crash serve or block lost state / ledger writes.
  for (const mode of ['throw', 'reject']) {
    const ctxErr = makeCtx();
    const d1 = deadPid();
    const d2 = deadPid();
    const j1 = fakeJob(ctxErr, { pid: d1, pgid: d1 });
    const j2 = fakeJob(ctxErr, { pid: d2, pgid: d2 });
    const acErr = new AbortController();
    const pErr = runner.serve(ctxErr, {
      signal: acErr.signal,
      handleSignals: false,
      pollMs: 50,
      deps: {
        notify:
          mode === 'throw'
            ? function () {
                throw new Error('sync boom');
              }
            : async function () {
                throw new Error('async boom');
              },
      },
    });
    await sleep(100);
    acErr.abort();
    const res = await pErr;
    assert.strictEqual(res.ok, true);
    assert.strictEqual(runner.readJob(ctxErr, j1.id).state, 'lost');
    assert.strictEqual(runner.readJob(ctxErr, j2.id).state, 'lost');
    assert.deepStrictEqual(jobKinds(ctxErr, j1.id), ['job.exit']);
    assert.deepStrictEqual(jobKinds(ctxErr, j2.id), ['job.exit']);
    assert.strictEqual(ledger.query(ctxErr, { job: j1.id })[0].result, 'lost');
  }

  // Real notify wiring through serve does not break when command/webhook are unconfigured.
  const ctxReal = makeCtx();
  notify.setConfig(ctxReal, { events: ['job-lost'] });
  const dp = deadPid();
  const j = fakeJob(ctxReal, { pid: dp, pgid: dp });
  const acReal = new AbortController();
  const pReal = runner.serve(ctxReal, { signal: acReal.signal, handleSignals: false, pollMs: 50 });
  await sleep(100);
  acReal.abort();
  await pReal;
  assert.strictEqual(runner.readJob(ctxReal, j.id).state, 'lost');
});

test('keyflip run service --check exits 1 when runner is down, 0 without --check, and 0 when alive', async function () {
  const ctx = makeCtx();
  const downCheck = spawnSync(process.execPath, [BIN, 'run', 'service', '--check'], {
    env: envFor(ctx),
    encoding: 'utf8',
  });
  assert.strictEqual(downCheck.status, 1, downCheck.stdout + downCheck.stderr);
  assert.match(downCheck.stdout, /not running/);

  const downJson = spawnSync(process.execPath, [BIN, 'run', 'service', '--check', '--json'], {
    env: envFor(ctx),
    encoding: 'utf8',
  });
  assert.strictEqual(downJson.status, 1, downJson.stdout + downJson.stderr);
  const parsed = JSON.parse(downJson.stdout);
  assert.strictEqual(parsed.runner.alive, false);

  const downPlain = spawnSync(process.execPath, [BIN, 'run', 'service'], {
    env: envFor(ctx),
    encoding: 'utf8',
  });
  assert.strictEqual(downPlain.status, 0, downPlain.stdout + downPlain.stderr);

  // In-process live runner: service --check leaves exitCode unset (0).
  const ac = new AbortController();
  const p = runner.serve(ctx, { signal: ac.signal, handleSignals: false, pollMs: 50 });
  const prevExitCode = process.exitCode;
  try {
    process.exitCode = undefined;
    const r = runIo();
    await runnercli.runCli(ctx, ['service', '--check'], r.io);
    assert.strictEqual(r.out.failed, null);
    assert.strictEqual(process.exitCode, undefined);
    assert.match(r.out.printed[0], /serving \(pid /);
  } finally {
    process.exitCode = prevExitCode;
    ac.abort();
    await p;
  }
});

test('runCli service --check sets exitCode 1 when no runner is alive, 0/unset without --check', async function () {
  const ctx = makeCtx();
  const prevExitCode = process.exitCode;
  try {
    process.exitCode = undefined;
    const rPlain = runIo();
    await runnercli.runCli(ctx, ['service'], rPlain.io);
    assert.strictEqual(rPlain.out.failed, null);
    assert.ok(process.exitCode === undefined || process.exitCode === 0);

    process.exitCode = undefined;
    const rCheck = runIo();
    await runnercli.runCli(ctx, ['service', '--check'], rCheck.io);
    assert.strictEqual(rCheck.out.failed, null);
    assert.strictEqual(process.exitCode, 1);
  } finally {
    process.exitCode = prevExitCode;
  }
});

test('FAB-3317: runner.keepDoneHours config key governs archiveDone and defaults to 48 h', function () {
  const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);

  // Default 48 h applies when no value is set.
  const ctxDefault = makeCtx();
  const doneDefault = path.join(runner.runnerDir(ctxDefault), 'jobs-done');
  const jobsDefault = path.join(runner.runnerDir(ctxDefault), 'jobs');
  const rec50h = fakeJob(ctxDefault, {
    state: 'exited',
    exitCode: 0,
    endedAt: new Date(nowMs - 50 * 3600e3).toISOString(),
  });
  const rec40h = fakeJob(ctxDefault, {
    state: 'exited',
    exitCode: 0,
    endedAt: new Date(nowMs - 40 * 3600e3).toISOString(),
  });
  assert.deepStrictEqual(runner.archiveDone(ctxDefault, { nowMs: nowMs }), { moved: 1, kept: 1 });
  assert.ok(fs.existsSync(path.join(doneDefault, rec50h.id + '.json')));
  assert.ok(fs.existsSync(path.join(jobsDefault, rec40h.id + '.json')));

  // config.set(ctx, 'runner.keepDoneHours', 24) moves 30 h old record and keeps 20 h old record.
  const ctx = makeCtx();
  const doneDir = path.join(runner.runnerDir(ctx), 'jobs-done');
  const jobsDir = path.join(runner.runnerDir(ctx), 'jobs');
  assert.strictEqual(config.set(ctx, 'runner.keepDoneHours', 24), 24);
  const rec30h = fakeJob(ctx, {
    state: 'exited',
    exitCode: 0,
    endedAt: new Date(nowMs - 30 * 3600e3).toISOString(),
  });
  const rec20h = fakeJob(ctx, {
    state: 'exited',
    exitCode: 0,
    endedAt: new Date(nowMs - 20 * 3600e3).toISOString(),
  });
  assert.deepStrictEqual(runner.archiveDone(ctx, { nowMs: nowMs }), { moved: 1, kept: 1 });
  assert.ok(fs.existsSync(path.join(doneDir, rec30h.id + '.json')));
  assert.ok(fs.existsSync(path.join(jobsDir, rec20h.id + '.json')));

  // 0 archives finished records immediately.
  assert.strictEqual(config.set(ctx, 'runner.keepDoneHours', 0), 0);
  const recRecent = fakeJob(ctx, {
    state: 'exited',
    exitCode: 0,
    endedAt: new Date(nowMs - 1000).toISOString(),
  });
  assert.deepStrictEqual(runner.archiveDone(ctx, { nowMs: nowMs }), { moved: 2, kept: 0 });
  assert.ok(fs.existsSync(path.join(doneDir, rec20h.id + '.json')));
  assert.ok(fs.existsSync(path.join(doneDir, recRecent.id + '.json')));

  // Negative and non-number values are refused by config.set.
  assert.throws(() => config.set(ctx, 'runner.keepDoneHours', -1), /must be >= 0/);
  assert.throws(() => config.set(ctx, 'runner.keepDoneHours', 'not-a-number'), /expected a number/);
});
