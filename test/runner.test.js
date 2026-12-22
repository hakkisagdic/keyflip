// The keyflip runner: jobs live under the runner (not the caller), stop signals only the recorded
// process group, critical sections are reported by `keyflip state`, a restarted runner re-adopts its
// jobs, and the at-risk scan lists only descendants of an app's main process. Every process a test
// starts is recorded by pid and stopped by that pid (or its recorded group) before the test ends.
import { test } from 'node:test';
import assert from 'node:assert';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx, psSkipReason, slow } from './helpers.js';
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

// Generous upper bound for submit() pickup polling so machine load does not cause false timeouts
// (submit() returns as soon as the job record leaves 'queued').
const RUNNER_WAIT_MS = 30000;

function sleep(ms) {
  return new Promise(function (r) {
    setTimeout(r, ms);
  });
}
// Deadlines scale with the machine's load (FAB-3681): in a full gate beside other suites a 20 s wait ran out.
async function until(fn, ms, what) {
  const end = Date.now() + (ms || 5000) * slow();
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
    assert.strictEqual(done.exitCode, 143);
    assert.strictEqual(done.signal, null);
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
    assert.strictEqual(ended.exitCode, 143, 'an adopted job keeps its exit code via the exit file');
    assert.strictEqual(ended.signal, null);
    assert.strictEqual(ended.exitUnknown, undefined);
    assert.strictEqual(runnercli.exitCodeOf(ended), 143, 'wait reports 128 + SIGTERM');
    // The other process writes the record first and removes the file right after, so wait for it.
    await until(() => !fs.existsSync(ended.exitFile), 20000, 'the exit file to be removed after finish');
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
    'keyflip_run_prio',
  ].forEach(function (n) {
    assert.ok(names.indexOf(n) !== -1, n + ' is listed');
  });
  const byName = (n) => list.result.tools.find((t) => t.name === n);
  ['keyflip_run_list', 'keyflip_run_status', 'keyflip_ledger_query', 'keyflip_state'].forEach(function (n) {
    assert.strictEqual(byName(n).annotations.readOnlyHint, true, n + ' is read-only');
  });
  for (const n of ['keyflip_run_start', 'keyflip_run_stop', 'keyflip_run_prio']) {
    assert.strictEqual(byName(n).annotations.readOnlyHint, false);
    const r = await mcp.handle(ctx, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: n,
        arguments:
          n === 'keyflip_run_start'
            ? { owner: 'agy:x', command: ['true'] }
            : n === 'keyflip_run_prio'
              ? { id: 'j-20261201-120000-abcdef', priority: 'high' }
              : { id: 'j-20261201-120000-abcdef' },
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
  { skip: NEEDS_PS },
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
      endedAt: new Date(nowMs - (49 + i / 10) * 3600e3).toISOString(),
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

test('FAB-3317: runner.keepDoneHours config key governs archiveDone and defaults to 12 h', function () {
  const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);

  // Default 12 h applies when no value is set.
  const ctxDefault = makeCtx();
  const doneDefault = path.join(runner.runnerDir(ctxDefault), 'jobs-done');
  const jobsDefault = path.join(runner.runnerDir(ctxDefault), 'jobs');
  const rec13h = fakeJob(ctxDefault, {
    state: 'exited',
    exitCode: 0,
    endedAt: new Date(nowMs - 13 * 3600e3).toISOString(),
  });
  const rec11h = fakeJob(ctxDefault, {
    state: 'exited',
    exitCode: 0,
    endedAt: new Date(nowMs - 11 * 3600e3).toISOString(),
  });
  assert.deepStrictEqual(runner.archiveDone(ctxDefault, { nowMs: nowMs }), { moved: 1, kept: 1 });
  assert.ok(fs.existsSync(path.join(doneDefault, rec13h.id + '.json')));
  assert.ok(fs.existsSync(path.join(jobsDefault, rec11h.id + '.json')));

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

// ---- FAB-3535: runner.maxJobs concurrent-job ceiling ------------------------------------------------

function makeFakeSpawn() {
  let nextPid = 60000;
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

function runJsonIo() {
  const out = { printed: [], json: null, failed: null };
  return {
    out,
    io: {
      JSON_MODE: true,
      print: (l) => out.printed.push(l),
      jsonOut: (obj) => {
        out.json = obj;
      },
      fail: (m) => {
        out.failed = m;
      },
    },
  };
}

function writeQueueReq(ctx, id, env) {
  const qdir = path.join(runner.runnerDir(ctx), 'queue');
  fs.mkdirSync(qdir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(qdir, id + '.json'), JSON.stringify({ id: id, env: env || {} }) + '\n');
}

function queueHas(ctx, id) {
  return fs.existsSync(path.join(runner.runnerDir(ctx), 'queue', id + '.json'));
}

test('FAB-3535 AC1: maxJobs 0 starts all three requests without waiting', async function () {
  const ctx = makeCtx();
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
  try {
    const j1 = await runner.submit(ctx, { owner: 'script:a', cmd: ['sleep', '60'], cwd: ctx.home, env: {} });
    const j2 = await runner.submit(ctx, { owner: 'script:b', cmd: ['sleep', '60'], cwd: ctx.home, env: {} });
    const j3 = await runner.submit(ctx, { owner: 'script:c', cmd: ['sleep', '60'], cwd: ctx.home, env: {} });
    assert.strictEqual(j1.state, 'running');
    assert.strictEqual(j2.state, 'running');
    assert.strictEqual(j3.state, 'running');
    assert.strictEqual(fake.spawned.length, 3);
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-3535 AC2: maxJobs 2 holds 3rd as waiting (queue file kept, single job.wait), starts on exit or ceiling raise', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 2);
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
  try {
    const t0 = Date.now();
    const j1 = await runner.submit(
      ctx,
      { owner: 'script:one', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: t0 },
    );
    const j2 = await runner.submit(
      ctx,
      { owner: 'script:two', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: t0 + 10 },
    );
    const j3 = await runner.submit(
      ctx,
      { owner: 'script:three', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: t0 + 20 },
    );
    assert.strictEqual(j1.state, 'running');
    assert.strictEqual(j2.state, 'running');
    assert.strictEqual(j3.state, 'waiting');
    assert.ok(typeof j3.waitingSince === 'string' && j3.waitingSince.length > 0);
    assert.strictEqual(queueHas(ctx, j3.id), true, 'waiting job keeps its queue file');

    // Multiple passes do not duplicate job.wait.
    await sleep(100);
    assert.deepStrictEqual(jobKinds(ctx, j3.id), ['job.wait']);

    // When one of the first two exits, j3 starts on the next pass.
    fake.exitPid(j1.pid, 0);
    const j3Started = await until(
      () => {
        const cur = runner.readJob(ctx, j3.id);
        return cur && cur.state === 'running' ? cur : null;
      },
      3000,
      'waiting job to start after slot frees',
    );
    assert.strictEqual(queueHas(ctx, j3.id), false, 'queue file removed once started');
    assert.ok(j3Started.pid > 0);
    await until(() => jobKinds(ctx, j3.id).includes('job.start'), 2000, 'job.start ledger event');
    assert.deepStrictEqual(jobKinds(ctx, j3.id), ['job.wait', 'job.start']);

    // Raising runner.maxJobs takes effect on the next pass with no restart.
    const j4 = await runner.submit(
      ctx,
      { owner: 'script:four', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: t0 + 30 },
    );
    assert.strictEqual(j4.state, 'waiting');
    config.set(ctx, 'runner.maxJobs', 3);
    await until(
      () => {
        const cur = runner.readJob(ctx, j4.id);
        return cur && cur.state === 'running';
      },
      3000,
      'waiting job to start after maxJobs raised',
    );
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-3535 AC3: FIFO order — with A running and B, C waiting, B starts before C', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
  try {
    const t0 = Date.now();
    const a = await runner.submit(
      ctx,
      { owner: 'script:A', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: t0 },
    );
    const b = await runner.submit(
      ctx,
      { owner: 'script:B', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: t0 + 10 },
    );
    const c = await runner.submit(
      ctx,
      { owner: 'script:C', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: t0 + 20 },
    );
    assert.strictEqual(a.state, 'running');
    assert.strictEqual(b.state, 'waiting');
    assert.strictEqual(c.state, 'waiting');

    fake.exitPid(a.pid, 0);
    await until(() => runner.readJob(ctx, b.id).state === 'running', 3000, 'B starts first');
    await sleep(80);
    assert.strictEqual(runner.readJob(ctx, c.id).state, 'waiting', 'C stays waiting while B holds the slot');

    fake.exitPid(runner.readJob(ctx, b.id).pid, 0);
    await until(() => runner.readJob(ctx, c.id).state === 'running', 3000, 'C starts after B');
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-3535 AC4: nested KEYFLIP_JOB_ID of live job bypasses ceiling; finished/unknown parent counts normally', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
  try {
    const t0 = Date.now();
    const finishedParent = fakeJob(ctx, { state: 'exited', exitCode: 0, endedAt: new Date(t0 - 1000).toISOString() });
    const parent = await runner.submit(
      ctx,
      { owner: 'script:parent', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: t0 },
    );
    assert.strictEqual(parent.state, 'running');

    // Top-level job waits while parent holds the 1 slot.
    const topWaiter = await runner.submit(
      ctx,
      { owner: 'script:waiter', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: t0 + 10 },
    );
    assert.strictEqual(topWaiter.state, 'waiting');

    // Nested job starts immediately even with ceiling 1/1 and a queued waiter, recording parentJob.
    const nested = await runner.submit(
      ctx,
      { owner: 'agy:child', cmd: ['sleep', '60'], cwd: ctx.home, env: { KEYFLIP_JOB_ID: parent.id } },
      { nowMs: t0 + 20 },
    );
    assert.strictEqual(nested.state, 'running');
    assert.strictEqual(nested.parentJob, parent.id);

    // A nested job does not consume a top-level slot; slots.used remains 1.
    assert.strictEqual(runner.slotsSummary(ctx).used, 1);

    // Finished or unknown KEYFLIP_JOB_ID counts normally and waits.
    const fromFinished = await runner.submit(
      ctx,
      {
        owner: 'script:exited-parent',
        cmd: ['sleep', '60'],
        cwd: ctx.home,
        env: { KEYFLIP_JOB_ID: finishedParent.id },
      },
      { nowMs: t0 + 30 },
    );
    assert.strictEqual(fromFinished.state, 'waiting');
    assert.strictEqual(fromFinished.parentJob, null);

    const fromUnknown = await runner.submit(
      ctx,
      {
        owner: 'script:unknown-parent',
        cmd: ['sleep', '60'],
        cwd: ctx.home,
        env: { KEYFLIP_JOB_ID: 'j-20261201-000000-000000' },
      },
      { nowMs: t0 + 40 },
    );
    assert.strictEqual(fromUnknown.state, 'waiting');
    assert.strictEqual(fromUnknown.parentJob, null);
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-3535 AC5: light jobs start at once at ceiling and do not count (submit, CLI --light, MCP light)', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
  try {
    const t0 = Date.now();
    // Start a light job first: it does not consume the 1 slot.
    const l1 = await runner.submit(
      ctx,
      { owner: 'script:light1', cmd: ['sleep', '60'], cwd: ctx.home, light: true, env: {} },
      { nowMs: t0 },
    );
    assert.strictEqual(l1.state, 'running');
    assert.strictEqual(l1.light, true);

    // One counted job runs together with l1 under maxJobs 1.
    const counted = await runner.submit(
      ctx,
      { owner: 'script:heavy', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: t0 + 10 },
    );
    assert.strictEqual(counted.state, 'running');
    assert.strictEqual(runner.slotsSummary(ctx).used, 1);

    // A second light job runs at once at the ceiling.
    const cliOut = runIo();
    await runnercli.runCli(
      ctx,
      ['--owner', 'script:cli-light', '--light', '--cwd', ctx.home, '--', 'sleep', '10'],
      cliOut.io,
    );
    assert.strictEqual(cliOut.out.failed, null);
    const cliJob = runner.readJob(ctx, cliOut.out.printed[0]);
    assert.strictEqual(cliJob.state, 'running');
    assert.strictEqual(cliJob.light, true);

    // MCP keyflip_run_start passes light: true through.
    const mcpRes = await mcp.handle(ctx, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'keyflip_run_start',
        arguments: { owner: 'script:mcp-light', command: ['sleep', '10'], cwd: ctx.home, light: true, confirm: true },
      },
    });
    assert.strictEqual(mcpRes.result.isError, false);
    const mcpJob = mcpRes.result.structuredContent.job;
    assert.strictEqual(mcpJob.state, 'running');
    assert.strictEqual(mcpJob.light, true);

    // A second counted job waits because ceiling 1/1 is held by `counted`.
    const waiting = await runner.submit(
      ctx,
      { owner: 'script:waiting', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: t0 + 20 },
    );
    assert.strictEqual(waiting.state, 'waiting');
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-3535 AC6: waiting job older than STALE_REQUEST_MS is not failed, while old queued job still fails', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  const fake = makeFakeSpawn();
  const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);
  const ac = new AbortController();
  const srv = runner.serve(ctx, {
    pollMs: 25,
    handleSignals: false,
    signal: ac.signal,
    spawn: fake.spawn,
    deps: { nowMs: () => nowMs },
  });
  try {
    const holder = await runner.submit(
      ctx,
      { owner: 'script:holder', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: nowMs },
    );
    assert.strictEqual(holder.state, 'running');

    // An old waiting record (accepted 30 min ago) with its queue file is NOT failed as stale.
    const oldWait = fakeJob(ctx, {
      state: 'waiting',
      pid: null,
      pgid: null,
      startedAt: null,
      startedAtMs: null,
      requestedAt: new Date(nowMs - 30 * 60 * 1000).toISOString(),
      waitingSince: new Date(nowMs - 30 * 60 * 1000).toISOString(),
    });
    writeQueueReq(ctx, oldWait.id, {});

    // An old queued record (never seen by a runner, 30 min old) IS failed as stale.
    const oldQueued = fakeJob(ctx, {
      state: 'queued',
      pid: null,
      pgid: null,
      startedAt: null,
      startedAtMs: null,
      requestedAt: new Date(nowMs - 30 * 60 * 1000).toISOString(),
    });
    writeQueueReq(ctx, oldQueued.id, {});

    await until(() => runner.readJob(ctx, oldQueued.id).state === 'failed', 3000, 'stale queued job failed');
    assert.match(runner.readJob(ctx, oldQueued.id).error, /stale request/);
    assert.strictEqual(runner.readJob(ctx, oldWait.id).state, 'waiting', 'old waiting job stays waiting');

    // Freeing the slot starts the old waiting job.
    fake.exitPid(holder.pid, 0);
    await until(() => runner.readJob(ctx, oldWait.id).state === 'running', 3000, 'old waiting job starts');
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-3535 AC7: submit(), CLI output, list/status JSON and text visibility for waiting jobs', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
  const prevExitCode = process.exitCode;
  try {
    const t0 = Date.now();
    const r1 = await runner.submit(
      ctx,
      { owner: 'script:busy', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: t0, waitMs: RUNNER_WAIT_MS },
    );
    assert.strictEqual(r1.state, 'running');

    // submit() returns record in waiting state without throwing or withdrawing.
    const r2 = await runner.submit(
      ctx,
      { owner: 'script:w1', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: t0 + 10, waitMs: RUNNER_WAIT_MS },
    );
    assert.strictEqual(r2.state, 'waiting');
    assert.strictEqual(queueHas(ctx, r2.id), true);

    // CLI submit prints job id, waiting line with (1/1 busy, 1 ahead), log line, and exits 0.
    process.exitCode = undefined;
    const cliStart = runIo();
    await runnercli.runCli(ctx, ['--owner', 'script:w2', '--cwd', ctx.home, '--', 'sleep', '60'], cliStart.io);
    assert.strictEqual(cliStart.out.failed, null);
    assert.ok(process.exitCode === undefined || process.exitCode === 0, 'waiting CLI start exits 0');
    const w2Id = cliStart.out.printed[0];
    assert.match(w2Id, /^j-/);
    assert.strictEqual(cliStart.out.printed[1], '  waiting for a runner slot (1/1 busy, 1 ahead)');
    assert.match(cliStart.out.printed[2], /^ {2}log: /);

    // CLI list text shows slots header and waiting age without exit=-.
    const listText = runIo();
    await runnercli.runCli(ctx, ['list'], listText.io);
    assert.strictEqual(listText.out.failed, null);
    assert.strictEqual(listText.out.printed[0], 'slots: 1/1 busy, 2 waiting');
    const waitingLine = listText.out.printed.find((l) => l.indexOf(r2.id) !== -1);
    assert.ok(waitingLine, 'waiting job in list output');
    assert.match(waitingLine, /waiting \(\d+[smh]/);
    assert.strictEqual(waitingLine.indexOf('exit='), -1, 'waiting job must not show exit=');

    // list --json and status --json include waitingSince, parentJob, light, and runner.slots.
    const listJson = runJsonIo();
    await runnercli.runCli(ctx, ['list', '--json'], listJson.io);
    assert.deepStrictEqual(listJson.out.json.runner.slots, { max: 1, used: 1, waiting: 2 });
    const wItem = listJson.out.json.jobs.find((j) => j.id === r2.id);
    assert.strictEqual(typeof wItem.waitingSince, 'string');
    assert.strictEqual(wItem.parentJob, null);
    assert.strictEqual(wItem.light, false);

    const statusJson = runJsonIo();
    await runnercli.runCli(ctx, ['status', w2Id, '--json'], statusJson.io);
    assert.strictEqual(statusJson.out.json.job.state, 'waiting');
    assert.strictEqual(typeof statusJson.out.json.job.waitingSince, 'string');
    assert.strictEqual(statusJson.out.json.job.parentJob, null);
    assert.strictEqual(statusJson.out.json.job.light, false);
  } finally {
    process.exitCode = prevExitCode;
    ac.abort();
    await srv;
  }
});

test('FAB-3535 AC8: restart starts waiting job with queue file once slot is free and fails one missing queue file', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);

  const wWithFile = fakeJob(ctx, {
    state: 'waiting',
    pid: null,
    pgid: null,
    startedAt: null,
    startedAtMs: null,
    requestedAt: new Date(nowMs - 5000).toISOString(),
    waitingSince: new Date(nowMs - 4000).toISOString(),
  });
  writeQueueReq(ctx, wWithFile.id, {});

  const wMissingFile = fakeJob(ctx, {
    state: 'waiting',
    pid: null,
    pgid: null,
    startedAt: null,
    startedAtMs: null,
    requestedAt: new Date(nowMs - 5000).toISOString(),
    waitingSince: new Date(nowMs - 4000).toISOString(),
  });

  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, {
    pollMs: 25,
    handleSignals: false,
    signal: ac.signal,
    spawn: fake.spawn,
    deps: { nowMs: () => nowMs },
  });
  try {
    await until(
      () => runner.readJob(ctx, wWithFile.id).state === 'running',
      3000,
      'waiting job with queue file started after restart',
    );
    const lost = runner.readJob(ctx, wMissingFile.id);
    assert.strictEqual(lost.state, 'failed');
    assert.strictEqual(lost.error, 'lost while waiting for a slot (request file missing)');
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-3535 AC9: stop on waiting job closes it, removes queue file, sends no signal; wait keeps waiting until done', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
  try {
    const t0 = Date.now();
    const j1 = await runner.submit(
      ctx,
      { owner: 'script:busy', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: t0 },
    );
    const j2 = await runner.submit(
      ctx,
      { owner: 'script:cancel', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: t0 + 10 },
    );
    const j3 = await runner.submit(
      ctx,
      { owner: 'script:waited', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: t0 + 20 },
    );
    assert.strictEqual(j2.state, 'waiting');
    assert.strictEqual(j3.state, 'waiting');

    let killCalled = false;
    const stopRes = await runner.stop(
      ctx,
      j2.id,
      { by: 'cli' },
      {
        kill: function () {
          killCalled = true;
        },
      },
    );
    assert.strictEqual(stopRes.stopped, true);
    assert.strictEqual(killCalled, false, 'no signal sent when stopping a waiting job');
    assert.strictEqual(queueHas(ctx, j2.id), false, 'queue file removed on stop');
    const stoppedRec = runner.readJob(ctx, j2.id);
    assert.strictEqual(stoppedRec.state, 'exited');
    assert.ok(stoppedRec.stopRequested && typeof stoppedRec.stopRequested.at === 'string');

    // Start waiting for j3 while it is still in state 'waiting' (pid: null).
    const waitPromise = runner.wait(ctx, j3.id, { pollMs: 25, timeoutMs: 5000 });
    await sleep(80);
    // Free j1's slot: j2 must never start, j3 starts and waitPromise resolves once j3 exits.
    fake.exitPid(j1.pid, 0);
    await until(() => runner.readJob(ctx, j3.id).state === 'running', 3000, 'j3 starts');
    assert.strictEqual(runner.readJob(ctx, j2.id).state, 'exited', 'stopped waiting job never starts');
    fake.exitPid(runner.readJob(ctx, j3.id).pid, 0);
    const waited = await waitPromise;
    assert.strictEqual(waited.done, true);
    assert.strictEqual(waited.record.id, j3.id);
    assert.strictEqual(waited.record.state, 'exited');
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-3535 AC10: adopted running jobs from an earlier runner count against runner.maxJobs', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);
  const adoptedPid = 44001;
  const adopted = fakeJob(ctx, {
    state: 'running',
    pid: adoptedPid,
    pgid: adoptedPid,
    startedAt: new Date(nowMs - 10000).toISOString(),
    startedAtMs: nowMs - 10000,
  });
  let adoptedAlive = true;
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, {
    pollMs: 25,
    handleSignals: false,
    signal: ac.signal,
    spawn: fake.spawn,
    deps: {
      nowMs: () => nowMs,
      pidAlive: (pid) => (pid === adoptedPid ? adoptedAlive : false),
      groupAlive: (pgid) => (pgid === adoptedPid ? adoptedAlive : false),
      ps: () =>
        adoptedAlive
          ? [{ pid: adoptedPid, ppid: 1, pgid: adoptedPid, etime: '00:10', ageSec: 10, command: 'sleep' }]
          : [],
    },
  });
  try {
    const queued = await runner.submit(
      ctx,
      { owner: 'script:after-adopt', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: nowMs },
    );
    assert.strictEqual(queued.state, 'waiting', 'adopted job fills the 1 slot so new job waits');
    assert.strictEqual(runner.readJob(ctx, adopted.id).state, 'running');

    // Once the adopted job dies, the waiting job starts on the next pass.
    adoptedAlive = false;
    await until(
      () => runner.readJob(ctx, queued.id).state === 'running',
      5000,
      'waiting job starts once adopted job exits',
    );
  } finally {
    ac.abort();
    await srv;
  }
});

// ---- FAB-3562: adopted runner job exit codes -----------------------------------------------------

test(
  'FAB-3562 AC1: POSIX wrapper writes 0, 1, 7 (mode 0600) for true, false, sh -c exit 7 and exits with the same code',
  { skip: !POSIX && 'POSIX-only: /bin/sh wrapper' },
  function () {
    const ctx = makeCtx();
    const dir = path.join(ctx.home, 'wrap-ac1');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    const cases = [
      { name: 'true', cmd: ['true'], expected: 0 },
      { name: 'false', cmd: ['false'], expected: 1 },
      { name: 'exit7', cmd: ['/bin/sh', '-c', 'exit 7'], expected: 7 },
    ];
    for (const c of cases) {
      const ef = path.join(dir, c.name + '.exit');
      const r = spawnSync(runner.WRAPPER_SHELL, runner.wrapperArgv(ef, c.cmd), { encoding: 'utf8' });
      assert.strictEqual(r.status, c.expected, c.name + ' exit status');
      assert.strictEqual(r.signal, null, c.name + ' signal');
      assert.strictEqual(fs.readFileSync(ef, 'utf8').trim(), String(c.expected), c.name + ' exit file');
      assert.strictEqual(fs.statSync(ef).mode & 0o777, 0o600, c.name + ' exit file mode');
    }

    // Also works when PATH is empty in the job environment.
    const emptyPathEf = path.join(dir, 'empty-path.exit');
    const emptyPathCmd = fs.existsSync('/usr/bin/true') ? ['/usr/bin/true'] : ['/bin/sh', '-c', 'exit 0'];
    const rEmpty = spawnSync(runner.WRAPPER_SHELL, runner.wrapperArgv(emptyPathEf, emptyPathCmd), {
      env: {},
      encoding: 'utf8',
    });
    assert.strictEqual(rEmpty.status, 0);
    assert.strictEqual(fs.readFileSync(emptyPathEf, 'utf8').trim(), '0');

    // No temp files left behind.
    const leftovers = fs.readdirSync(dir).filter((f) => f.includes('.tmp.'));
    assert.deepStrictEqual(leftovers, []);
  },
);

test(
  'FAB-3562 AC2: command killed by SIGTERM sent to its group dies promptly and wrapper writes 143',
  { skip: !POSIX && 'POSIX-only: /bin/sh wrapper' },
  async function (t) {
    const ctx = makeCtx();
    const dir = path.join(ctx.home, 'wrap-ac2');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const ef = path.join(dir, 'sigterm.exit');

    const child = spawn(runner.WRAPPER_SHELL, runner.wrapperArgv(ef, ['sleep', '30']), {
      detached: true,
      stdio: 'ignore',
    });
    t.after(function () {
      if (child.pid && groupAlive(child.pid)) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }
    });

    const exited = new Promise(function (resolve, reject) {
      const timer = setTimeout(function () {
        reject(new Error('timed out waiting for wrapped sleep to die on SIGTERM'));
      }, 5000 * slow());
      child.once('exit', function (code, signal) {
        clearTimeout(timer);
        resolve({ code: code, signal: signal });
      });
    });

    await sleep(150);
    process.kill(-child.pid, 'SIGTERM');
    const res = await exited;

    assert.strictEqual(res.code, 143);
    assert.strictEqual(res.signal, null);
    assert.strictEqual(groupAlive(child.pid), false, 'process group died');
    assert.strictEqual(fs.readFileSync(ef, 'utf8').trim(), '143');
    assert.strictEqual(fs.statSync(ef).mode & 0o777, 0o600);
  },
);

test('FAB-3562 AC3/AC4: fresh serve() finishes adopted jobs with exitFile code (incl. 128+n), removes exitFile, falls back to exitUnknown when missing/corrupt', async function () {
  const ctx = makeCtx();
  const exits = runner.exitsDir(ctx);
  fs.mkdirSync(exits, { recursive: true, mode: 0o700 });

  const nowMs = Date.UTC(2026, 11, 10, 19, 46, 0);
  const alivePids = new Set([45001, 45002, 45003, 45004]);
  const j3 = fakeJob(ctx, { state: 'running', pid: 45001, pgid: 45001, startedAtMs: nowMs - 10000 });
  const jSig = fakeJob(ctx, { state: 'running', pid: 45002, pgid: 45002, startedAtMs: nowMs - 10000 });
  const jMissing = fakeJob(ctx, { state: 'running', pid: 45003, pgid: 45003, startedAtMs: nowMs - 10000 });
  const jCorrupt = fakeJob(ctx, { state: 'running', pid: 45004, pgid: 45004, startedAtMs: nowMs - 10000 });
  const jGoneWithFile = fakeJob(ctx, { state: 'running', pid: 45005, pgid: 45005, startedAtMs: nowMs - 10000 });

  j3.exitFile = runner.exitFile(ctx, j3.id);
  jSig.exitFile = runner.exitFile(ctx, jSig.id);
  jMissing.exitFile = runner.exitFile(ctx, jMissing.id);
  jCorrupt.exitFile = runner.exitFile(ctx, jCorrupt.id);
  jGoneWithFile.exitFile = runner.exitFile(ctx, jGoneWithFile.id);
  for (const j of [j3, jSig, jMissing, jCorrupt, jGoneWithFile]) {
    fs.writeFileSync(path.join(runner.runnerDir(ctx), 'jobs', j.id + '.json'), JSON.stringify(j));
  }

  fs.writeFileSync(j3.exitFile, '3\n', { mode: 0o600 });
  fs.writeFileSync(jSig.exitFile, '143\n', { mode: 0o600 });
  fs.writeFileSync(jCorrupt.exitFile, 'garbage\n', { mode: 0o600 });
  fs.writeFileSync(jGoneWithFile.exitFile, '3\n', { mode: 0o600 });

  const notifies = [];
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, {
    pollMs: 25,
    handleSignals: false,
    signal: ac.signal,
    spawn: fake.spawn,
    deps: {
      nowMs: () => nowMs,
      pidAlive: (pid) => alivePids.has(pid),
      groupAlive: (pgid) => alivePids.has(pgid),
      ps: () =>
        Array.from(alivePids).map((pid) => ({
          pid: pid,
          ppid: 1,
          pgid: pid,
          etime: '00:10',
          ageSec: 10,
          command: 'sh',
        })),
      notify: async function (_c, ev, payload) {
        notifies.push({ ev: ev, payload: payload });
      },
    },
  });

  try {
    const goneRec = await until(
      () => {
        const r = runner.readJob(ctx, jGoneWithFile.id);
        return r && r.state === 'exited' ? r : null;
      },
      3000,
      'gone job with exitFile to finish as exited',
    );
    assert.strictEqual(goneRec.exitCode, 3);
    assert.strictEqual(goneRec.signal, null);
    assert.strictEqual(goneRec.exitUnknown, undefined);
    assert.strictEqual(fs.existsSync(jGoneWithFile.exitFile), false, 'gone job exit file removed');
    assert.strictEqual(notifies.length, 0, 'no job-lost notify when exitFile recovered the exit code');

    alivePids.clear();

    for (const id of [j3.id, jSig.id, jMissing.id, jCorrupt.id]) {
      await until(() => runner.readJob(ctx, id).state === 'exited', 5000, id + ' to finish');
    }

    const r3 = runner.readJob(ctx, j3.id);
    assert.strictEqual(r3.exitCode, 3);
    assert.strictEqual(r3.signal, null);
    assert.strictEqual(r3.exitUnknown, undefined);
    assert.strictEqual(fs.existsSync(j3.exitFile), false, 'j3 exit file removed');
    await until(() => jobKinds(ctx, j3.id).includes('job.exit'), 3000, 'j3 job.exit');
    assert.strictEqual(ledger.query(ctx, { job: j3.id, kind: 'job.exit' })[0].result, 'exit:3');

    const rSig = runner.readJob(ctx, jSig.id);
    assert.strictEqual(rSig.exitCode, 143);
    assert.strictEqual(rSig.signal, null);
    assert.strictEqual(rSig.exitUnknown, undefined);
    assert.strictEqual(runnercli.exitCodeOf(rSig), 143);
    assert.strictEqual(fs.existsSync(jSig.exitFile), false, 'jSig exit file removed');
    await until(() => jobKinds(ctx, jSig.id).includes('job.exit'), 3000, 'jSig job.exit');
    assert.strictEqual(ledger.query(ctx, { job: jSig.id, kind: 'job.exit' })[0].result, 'exit:143');

    const rMissing = runner.readJob(ctx, jMissing.id);
    assert.strictEqual(rMissing.exitCode, null);
    assert.strictEqual(rMissing.signal, null);
    assert.strictEqual(rMissing.exitUnknown, true);
    await until(() => jobKinds(ctx, jMissing.id).includes('job.exit'), 3000, 'jMissing job.exit');
    assert.strictEqual(ledger.query(ctx, { job: jMissing.id, kind: 'job.exit' })[0].result, 'exit:unknown');

    const rCorrupt = runner.readJob(ctx, jCorrupt.id);
    assert.strictEqual(rCorrupt.exitCode, null);
    assert.strictEqual(rCorrupt.signal, null);
    assert.strictEqual(rCorrupt.exitUnknown, true);
    assert.strictEqual(fs.existsSync(jCorrupt.exitFile), false, 'corrupt exit file removed after finish');
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-3562 AC4/AC5: serve() spawns via /bin/sh wrapper, records exitFile, keeps exit event as source of truth, removes exitFile', async function () {
  const ctx = makeCtx();
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
  try {
    const job = await runner.submit(ctx, {
      owner: 'script:wrap',
      cmd: ['echo', 'hello', '--flag'],
      cwd: ctx.home,
      env: {},
    });
    assert.strictEqual(job.state, 'running');
    assert.strictEqual(job.exitFile, runner.exitFile(ctx, job.id));
    if (POSIX) {
      assert.strictEqual(fs.statSync(runner.exitsDir(ctx)).mode & 0o777, 0o700);
    }
    assert.strictEqual(fake.spawned.length, 1);
    assert.deepStrictEqual(fake.spawned[0].cmd, [
      runner.WRAPPER_SHELL,
      '-c',
      runner.WRAPPER_SCRIPT,
      'keyflip-job',
      job.exitFile,
      'echo',
      'hello',
      '--flag',
    ]);

    // Write a different value to exitFile to prove child 'exit' event remains source of truth for own children.
    fs.writeFileSync(job.exitFile, '99\n', { mode: 0o600 });
    fake.exitPid(job.pid, 0);
    const ended = await until(
      () => {
        const r = runner.readJob(ctx, job.id);
        return r && r.state === 'exited' ? r : null;
      },
      3000,
      'own child job to exit',
    );
    assert.strictEqual(ended.exitCode, 0);
    assert.strictEqual(ended.signal, null);
    assert.strictEqual(ended.exitUnknown, undefined);
    assert.strictEqual(fs.existsSync(job.exitFile), false, 'exit file removed after own child finishes');
  } finally {
    ac.abort();
    await srv;
  }
});

// ---- FAB-3570: runner.lightPatterns ------------------------------------------------------------------

test('FAB-3570 AC1: lightPatternMatch matches plain globs and first:<name> across wrapped commands', function () {
  const pats = '*-bekci.sh,wake-watch.sh,bekle-dosya.sh,first:sleep';
  assert.strictEqual(
    runner.lightPatternMatch(
      ['/usr/bin/env', 'PATH=/usr/bin:/bin', '/bin/zsh', '-c', 'cd ~/Projects/x; zsh .fleet/mac/wake-watch.sh'],
      pats,
    ),
    'wake-watch.sh',
  );
  assert.strictEqual(runner.lightPatternMatch(['bash', '/h/s2/fabrika/owner-ok-bekci.sh'], pats), '*-bekci.sh');
  assert.strictEqual(runner.lightPatternMatch(['fider-bekci.sh'], pats), '*-bekci.sh');
  assert.strictEqual(
    runner.lightPatternMatch(['/bin/zsh', '-c', 'bash /h/bekle-dosya.sh 3600 /x'], pats),
    'bekle-dosya.sh',
  );
  assert.strictEqual(runner.lightPatternMatch(['sleep', '60'], pats), 'first:sleep');
  assert.strictEqual(runner.lightPatternMatch(['/bin/zsh', '-c', 'sleep 600'], pats), 'first:sleep');
  assert.strictEqual(runner.lightPatternMatch(['/bin/zsh', '-c', 'cd /x && sleep 5; ls'], pats), 'first:sleep');
  assert.strictEqual(
    runner.lightPatternMatch(['/usr/bin/env', 'FOO=1', '/bin/bash', '-c', 'cd /x; sleep 5'], pats),
    'first:sleep',
  );
  assert.strictEqual(runner.lightPatternMatch(['/bin/zsh', '-c', 'make test; sleep 5'], pats), null);
  assert.strictEqual(runner.lightPatternMatch(['node', 'bekci.js'], pats), null);
  assert.strictEqual(runner.lightPatternMatch(['sleep', '60'], ''), null);
  assert.strictEqual(runner.lightPatternMatch(['sleep', '60'], ' , '), null);

  assert.strictEqual(runner.lightPatternMatch(['abc.sh'], 'a?c.sh'), 'a?c.sh');
  assert.strictEqual(runner.lightPatternMatch(['ac.sh'], 'a?c.sh'), null);
  assert.strictEqual(runner.lightPatternMatch(['wake-watchXsh'], 'wake-watch.sh'), null);
  assert.strictEqual(runner.lightPatternMatch(['/bin/zsh', '-c', 'bash "/h/owner-ok-bekci.sh"'], pats), '*-bekci.sh');
});

test('FAB-3570 AC2/AC3: pattern-matched submit sets light/lightBy, bypasses full ceiling, --light keeps lightBy null, non-matching waits', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  config.set(ctx, 'runner.lightPatterns', '*-bekci.sh,wake-watch.sh,bekle-dosya.sh,first:sleep');
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
  try {
    const t0 = Date.now();
    // Non-matching job fills the 1/1 ceiling.
    const heavy = await runner.submit(
      ctx,
      { owner: 'script:heavy', cmd: ['node', 'build.js'], cwd: ctx.home, env: {} },
      { nowMs: t0 },
    );
    assert.strictEqual(heavy.state, 'running');
    assert.strictEqual(heavy.light, false);
    assert.strictEqual(heavy.lightBy, null);
    assert.strictEqual(runner.slotsSummary(ctx).used, 1);

    // Pattern-matched job without --light starts at once and does not consume a slot.
    const watchJob = await runner.submit(
      ctx,
      {
        owner: 'script:watch',
        cmd: ['/usr/bin/env', 'PATH=/usr/bin', '/bin/zsh', '-c', 'cd ~/Projects/x; zsh .fleet/mac/wake-watch.sh'],
        cwd: ctx.home,
        env: {},
      },
      { nowMs: t0 + 10 },
    );
    assert.strictEqual(watchJob.state, 'running');
    assert.strictEqual(watchJob.light, true);
    assert.strictEqual(watchJob.lightBy, 'pattern:wake-watch.sh');
    assert.strictEqual(runner.slotsSummary(ctx).used, 1);
    assert.strictEqual(runner.status(ctx, watchJob.id).lightBy, 'pattern:wake-watch.sh');

    // first:sleep pattern also starts immediately without --light.
    const sleepJob = await runner.submit(
      ctx,
      { owner: 'script:sleep', cmd: ['/bin/zsh', '-c', 'cd /x && sleep 5; ls'], cwd: ctx.home, env: {} },
      { nowMs: t0 + 20 },
    );
    assert.strictEqual(sleepJob.state, 'running');
    assert.strictEqual(sleepJob.light, true);
    assert.strictEqual(sleepJob.lightBy, 'pattern:first:sleep');
    assert.strictEqual(runner.slotsSummary(ctx).used, 1);

    // Explicit light: true / --light keeps lightBy: null even when cmd matches a pattern.
    const explicitLight = await runner.submit(
      ctx,
      { owner: 'script:explicit', cmd: ['sleep', '10'], cwd: ctx.home, light: true, env: {} },
      { nowMs: t0 + 30 },
    );
    assert.strictEqual(explicitLight.state, 'running');
    assert.strictEqual(explicitLight.light, true);
    assert.strictEqual(explicitLight.lightBy, null);

    const cliOut = runIo();
    await runnercli.runCli(
      ctx,
      ['--owner', 'script:cli-light', '--light', '--cwd', ctx.home, '--', 'sleep', '10'],
      cliOut.io,
    );
    assert.strictEqual(cliOut.out.failed, null);
    const cliJob = runner.readJob(ctx, cliOut.out.printed[0]);
    assert.strictEqual(cliJob.state, 'running');
    assert.strictEqual(cliJob.light, true);
    assert.strictEqual(cliJob.lightBy, null);

    // Non-matching job stays counted and waits behind the full ceiling.
    const nonMatching = await runner.submit(
      ctx,
      { owner: 'script:nonmatch', cmd: ['node', 'bekci.js'], cwd: ctx.home, env: {} },
      { nowMs: t0 + 40 },
    );
    assert.strictEqual(nonMatching.state, 'waiting');
    assert.strictEqual(nonMatching.light, false);
    assert.strictEqual(nonMatching.lightBy, null);

    // Decided once at submit: clearing runner.lightPatterns leaves existing jobs light and applies only to new submits.
    config.set(ctx, 'runner.lightPatterns', '');
    const oldWatch = runner.readJob(ctx, watchJob.id);
    assert.strictEqual(oldWatch.light, true);
    assert.strictEqual(oldWatch.lightBy, 'pattern:wake-watch.sh');

    const newWatch = await runner.submit(
      ctx,
      { owner: 'script:after-clear', cmd: ['wake-watch.sh'], cwd: ctx.home, env: {} },
      { nowMs: t0 + 50 },
    );
    assert.strictEqual(newWatch.state, 'waiting');
    assert.strictEqual(newWatch.light, false);
    assert.strictEqual(newWatch.lightBy, null);

    // Config read error degrades to no patterns without throwing.
    fs.writeFileSync(path.join(ctx.configDir, 'config.json'), '{bad');
    const corruptCfgJob = await runner.submit(
      ctx,
      { owner: 'script:corrupt-cfg', cmd: ['wake-watch.sh'], cwd: ctx.home, env: {} },
      { nowMs: t0 + 60 },
    );
    assert.strictEqual(corruptCfgJob.state, 'running');
    assert.strictEqual(corruptCfgJob.light, false);
    assert.strictEqual(corruptCfgJob.lightBy, null);
  } finally {
    ac.abort();
    await srv;
  }
});

// ---- FAB-3662: runner job priority (high | normal | low) ------------------------------------------

function readQueueReq(ctx, id) {
  return JSON.parse(fs.readFileSync(path.join(runner.runnerDir(ctx), 'queue', id + '.json'), 'utf8'));
}

test('FAB-3662: priority ordering (high > normal > low) with FIFO tie-breaking and queue file field', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
  const deadline = 10000 * slow();
  try {
    const t0 = Date.now();
    const holder = await runner.submit(
      ctx,
      { owner: 'script:holder', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: t0 },
    );
    assert.strictEqual(holder.state, 'running');
    assert.strictEqual(holder.priority, 'normal');

    const jLow = await runner.submit(
      ctx,
      { owner: 'script:low', cmd: ['sleep', '60'], cwd: ctx.home, priority: 'low', env: {} },
      { nowMs: t0 + 10 },
    );
    const jNorm1 = await runner.submit(
      ctx,
      { owner: 'script:norm1', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: t0 + 20 },
    );
    const jNorm2 = await runner.submit(
      ctx,
      { owner: 'script:norm2', cmd: ['sleep', '60'], cwd: ctx.home, priority: 'normal', env: {} },
      { nowMs: t0 + 30 },
    );
    const jHigh1 = await runner.submit(
      ctx,
      {
        owner: 'script:high1',
        cmd: ['sleep', '60'],
        cwd: ctx.home,
        priority: 'high',
        reason: 'urgent batch 1',
        env: {},
      },
      { nowMs: t0 + 40 },
    );
    const jHigh2 = await runner.submit(
      ctx,
      {
        owner: 'script:high2',
        cmd: ['sleep', '60'],
        cwd: ctx.home,
        priority: 'high',
        reason: 'urgent batch 2',
        env: {},
      },
      { nowMs: t0 + 50 },
    );

    assert.strictEqual(jLow.state, 'waiting');
    assert.strictEqual(jNorm1.state, 'waiting');
    assert.strictEqual(jNorm2.state, 'waiting');
    assert.strictEqual(jHigh1.state, 'waiting');
    assert.strictEqual(jHigh2.state, 'waiting');

    // queue/<id>.json carries priority.
    assert.strictEqual(readQueueReq(ctx, jLow.id).priority, 'low');
    assert.strictEqual(readQueueReq(ctx, jNorm1.id).priority, 'normal');
    assert.strictEqual(readQueueReq(ctx, jHigh1.id).priority, 'high');

    // waitingAhead follows priority first, then arrival order.
    assert.strictEqual(runner.waitingAhead(ctx, jHigh1.id), 0);
    assert.strictEqual(runner.waitingAhead(ctx, jHigh2.id), 1);
    assert.strictEqual(runner.waitingAhead(ctx, jNorm1.id), 2);
    assert.strictEqual(runner.waitingAhead(ctx, jNorm2.id), 3);
    assert.strictEqual(runner.waitingAhead(ctx, jLow.id), 4);

    // High starts write one run.priority ledger event; normal/low do not.
    const high1Evs = ledger.query(ctx, { job: jHigh1.id, kind: 'run.priority' });
    assert.strictEqual(high1Evs.length, 1);
    assert.strictEqual(high1Evs[0].result, 'none->high');
    assert.match(high1Evs[0].reason, /from=none to=high by=script:high1 why=urgent batch 1/);
    assert.strictEqual(ledger.query(ctx, { job: jNorm1.id, kind: 'run.priority' }).length, 0);
    assert.strictEqual(ledger.query(ctx, { job: jLow.id, kind: 'run.priority' }).length, 0);

    // Release slots one at a time and verify exact start order: high1 -> high2 -> norm1 -> norm2 -> low.
    const expectedOrder = [jHigh1, jHigh2, jNorm1, jNorm2, jLow];
    let currentRunningPid = holder.pid;
    for (let i = 0; i < expectedOrder.length; i++) {
      const nextJob = expectedOrder[i];
      fake.exitPid(currentRunningPid, 0);
      const started = await until(
        () => {
          const r = runner.readJob(ctx, nextJob.id);
          return r && r.state === 'running' ? r : null;
        },
        deadline,
        nextJob.owner + ' to start next',
      );
      for (let k = i + 1; k < expectedOrder.length; k++) {
        assert.strictEqual(
          runner.readJob(ctx, expectedOrder[k].id).state,
          'waiting',
          expectedOrder[k].owner + ' stays waiting while ' + nextJob.owner + ' holds slot',
        );
      }
      currentRunningPid = started.pid;
    }
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-3662: run prio promotes/demotes waiting and queued jobs, writes ledger audit, resolves --by, refuses running/finished', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
  const deadline = 10000 * slow();
  const prevOwnerEnv = process.env.KEYFLIP_RUN_OWNER;
  delete process.env.KEYFLIP_RUN_OWNER;
  try {
    const t0 = Date.now();
    const running = await runner.submit(
      ctx,
      { owner: 'script:running', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: t0 },
    );
    const w1 = await runner.submit(
      ctx,
      { owner: 'script:w1', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: t0 + 10 },
    );
    const w2 = await runner.submit(
      ctx,
      { owner: 'script:w2', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: t0 + 20 },
    );
    assert.strictEqual(runner.waitingAhead(ctx, w1.id), 0);
    assert.strictEqual(runner.waitingAhead(ctx, w2.id), 1);

    // Promote w2 via CLI with explicit --by.
    const cliPrio = runIo();
    await runnercli.runCli(
      ctx,
      ['prio', w2.id, 'high', '--by', 'claude:boss', '--reason', 'unblock release'],
      cliPrio.io,
    );
    assert.strictEqual(cliPrio.out.failed, null);
    assert.match(cliPrio.out.printed[0], /priority normal -> high \(by claude:boss\)/);
    assert.strictEqual(runner.waitingAhead(ctx, w2.id), 0);
    assert.strictEqual(runner.waitingAhead(ctx, w1.id), 1);

    const w2Evs = ledger.query(ctx, { job: w2.id, kind: 'run.priority' });
    assert.strictEqual(w2Evs.length, 1);
    assert.strictEqual(w2Evs[0].job_id, w2.id);
    assert.strictEqual(w2Evs[0].result, 'normal->high');
    assert.strictEqual(w2Evs[0].reason, 'from=normal to=high by=claude:boss why=unblock release');

    // Demoting w2 back to low via MCP uses KEYFLIP_RUN_OWNER default when `by` is omitted.
    process.env.KEYFLIP_RUN_OWNER = 'kiro:triage';
    const mcpDemote = await mcp.handle(ctx, {
      jsonrpc: '2.0',
      id: 41,
      method: 'tools/call',
      params: { name: 'keyflip_run_prio', arguments: { id: w2.id, priority: 'low', confirm: true } },
    });
    assert.strictEqual(mcpDemote.result.isError, false);
    assert.strictEqual(mcpDemote.result.structuredContent.from, 'high');
    assert.strictEqual(mcpDemote.result.structuredContent.to, 'low');
    assert.strictEqual(mcpDemote.result.structuredContent.by, 'kiro:triage');
    assert.strictEqual(runner.waitingAhead(ctx, w1.id), 0);
    assert.strictEqual(runner.waitingAhead(ctx, w2.id), 1);

    // Without KEYFLIP_RUN_OWNER and without --by, falls back to the job's owner; same normal->normal writes no event.
    delete process.env.KEYFLIP_RUN_OWNER;
    const beforeW1Count = ledger.query(ctx, { job: w1.id, kind: 'run.priority' }).length;
    const sameRes = runner.prio(ctx, w1.id, 'normal');
    assert.strictEqual(sameRes.by, 'script:w1');
    assert.strictEqual(sameRes.changed, false);
    assert.strictEqual(ledger.query(ctx, { job: w1.id, kind: 'run.priority' }).length, beforeW1Count);

    // Promote w2 again so w2 starts before w1 when running exits.
    const promoteAgain = await mcp.handle(ctx, {
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: {
        name: 'keyflip_run_prio',
        arguments: { id: w2.id, priority: 'high', reason: 'promote again', confirm: true },
      },
    });
    assert.strictEqual(promoteAgain.result.isError, false);
    assert.strictEqual(promoteAgain.result.structuredContent.by, 'script:w2');
    assert.strictEqual(runner.waitingAhead(ctx, w2.id), 0);

    // Queued job (written on disk, not yet picked up) can also have its priority changed.
    const queuedOnly = fakeJob(ctx, {
      state: 'queued',
      pid: null,
      pgid: null,
      startedAt: null,
      startedAtMs: null,
      requestedAt: new Date(t0 + 30).toISOString(),
    });
    const qRes = runner.prio(ctx, queuedOnly.id, 'high', { by: 'script:ops', reason: 'queued boost' });
    assert.strictEqual(qRes.job.priority, 'high');
    assert.strictEqual(qRes.from, 'normal');

    // Refused on running job.
    assert.throws(() => runner.prio(ctx, running.id, 'high', { reason: 'urgent' }), /state is running/);
    const cliRunErr = runIo();
    await runnercli.runCli(ctx, ['prio', running.id, 'high', '--reason', 'urgent'], cliRunErr.io);
    assert.match(cliRunErr.out.failed, /state is running/);

    // Refused on exited and archived jobs.
    const doneJob = fakeJob(ctx, { state: 'exited', exitCode: 0, endedAt: new Date(t0 - 1000).toISOString() });
    assert.throws(() => runner.prio(ctx, doneJob.id, 'high', { reason: 'urgent' }), /state is exited/);

    const archivedJob = fakeJob(ctx, {
      state: 'exited',
      exitCode: 0,
      endedAt: new Date(t0 - 60 * 3600e3).toISOString(),
    });
    runner.archiveDone(ctx, { nowMs: t0, keepMs: 3600e3 });
    assert.throws(() => runner.prio(ctx, archivedJob.id, 'high', { reason: 'urgent' }), /state is exited/);

    // Free running's slot -> w2 starts before w1.
    fake.exitPid(running.pid, 0);
    await until(() => runner.readJob(ctx, w2.id).state === 'running', deadline, 'promoted w2 starts first');
    assert.strictEqual(runner.readJob(ctx, w1.id).state, 'waiting');
  } finally {
    if (prevOwnerEnv === undefined) delete process.env.KEYFLIP_RUN_OWNER;
    else process.env.KEYFLIP_RUN_OWNER = prevOwnerEnv;
    ac.abort();
    await srv;
  }
});

test('FAB-3662: legacy record without priority is treated as normal in status, list, and ordering', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  const t0 = Date.UTC(2026, 11, 11, 1, 0, 0);

  const holder = fakeJob(ctx, {
    state: 'running',
    pid: 46001,
    pgid: 46001,
    startedAt: new Date(t0 - 1000).toISOString(),
    startedAtMs: t0 - 1000,
  });
  const legacyWait = fakeJob(ctx, {
    owner: 'script:legacy',
    state: 'waiting',
    pid: null,
    pgid: null,
    startedAt: null,
    startedAtMs: null,
    requestedAt: new Date(t0).toISOString(),
    waitingSince: new Date(t0).toISOString(),
  });
  const lowWait = fakeJob(ctx, {
    owner: 'script:low',
    state: 'waiting',
    priority: 'low',
    pid: null,
    pgid: null,
    startedAt: null,
    startedAtMs: null,
    requestedAt: new Date(t0 - 500).toISOString(),
    waitingSince: new Date(t0 - 500).toISOString(),
  });
  const highWait = fakeJob(ctx, {
    owner: 'script:high',
    state: 'waiting',
    priority: 'high',
    pid: null,
    pgid: null,
    startedAt: null,
    startedAtMs: null,
    requestedAt: new Date(t0 + 500).toISOString(),
    waitingSince: new Date(t0 + 500).toISOString(),
  });

  // A waiting job always keeps its request file in the queue (waitingAhead reads the queue, FAB-3801).
  const qdir = path.join(runner.runnerDir(ctx), 'queue');
  fs.mkdirSync(qdir, { recursive: true });
  [legacyWait, lowWait, highWait].forEach(function (j) {
    fs.writeFileSync(path.join(qdir, j.id + '.json'), JSON.stringify({ id: j.id, env: {} }) + '\n');
  });

  // Ensure the legacy record file truly omits `priority`.
  const legacyPath = path.join(runner.runnerDir(ctx), 'jobs', legacyWait.id + '.json');
  const legacyRaw = JSON.parse(fs.readFileSync(legacyPath, 'utf8'));
  assert.strictEqual(Object.prototype.hasOwnProperty.call(legacyRaw, 'priority'), false);

  assert.strictEqual(runner.status(ctx, legacyWait.id).priority, 'normal');
  assert.strictEqual(runner.status(ctx, holder.id).priority, 'normal');
  assert.strictEqual(runner.waitingAhead(ctx, highWait.id), 0);
  assert.strictEqual(runner.waitingAhead(ctx, legacyWait.id), 1);
  assert.strictEqual(runner.waitingAhead(ctx, lowWait.id), 2);

  const listJson = runJsonIo();
  await runnercli.runCli(ctx, ['list', '--json'], listJson.io);
  assert.strictEqual(listJson.out.json.jobs.find((j) => j.id === legacyWait.id).priority, 'normal');
});

test('FAB-3662: validation, CLI/MCP display, waitingAhead message, and ceiling/non-preemption invariants', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
  try {
    const t0 = Date.now();
    // Invalid priorities are refused by CLI, submit(), and MCP.
    const bogusCli = runIo();
    await runnercli.runCli(
      ctx,
      ['--owner', 'script:bad', '--priority', 'bogus', '--cwd', ctx.home, '--', 'true'],
      bogusCli.io,
    );
    assert.match(bogusCli.out.failed, /invalid priority 'bogus'/);
    assert.match(bogusCli.out.failed, /usage: keyflip run/);

    await assert.rejects(
      runner.submit(ctx, { owner: 'script:bad2', cmd: ['true'], cwd: ctx.home, priority: 'urgent', env: {} }),
      /invalid priority 'urgent'/,
    );

    const bogusMcp = await mcp.handle(ctx, {
      jsonrpc: '2.0',
      id: 50,
      method: 'tools/call',
      params: {
        name: 'keyflip_run_start',
        arguments: { owner: 'script:bad-mcp', command: ['true'], cwd: ctx.home, priority: 'bogus', confirm: true },
      },
    });
    assert.strictEqual(bogusMcp.result.isError, true);
    assert.match(bogusMcp.result.content[0].text, /invalid priority/);

    // High-priority job fills the 1/1 slot when started on an empty ceiling.
    const runningHigh = await runner.submit(
      ctx,
      { owner: 'script:run-high', cmd: ['sleep', '60'], cwd: ctx.home, priority: 'high', reason: 'fill slot', env: {} },
      { nowMs: t0 },
    );
    assert.strictEqual(runningHigh.state, 'running');
    assert.strictEqual(runningHigh.priority, 'high');

    // Submitting a normal job and then a high job: neither exceeds maxJobs=1 nor preempts runningHigh;
    // CLI high job reports 0 ahead because it jumps ahead of the normal waiter.
    const normalWaiter = await runner.submit(
      ctx,
      { owner: 'script:norm-wait', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: t0 + 10 },
    );
    assert.strictEqual(normalWaiter.state, 'waiting');

    const cliHigh = runIo();
    await runnercli.runCli(
      ctx,
      [
        '--owner',
        'script:cli-high',
        '--priority',
        'high',
        '--reason',
        'jump queue',
        '--cwd',
        ctx.home,
        '--',
        'sleep',
        '60',
      ],
      cliHigh.io,
    );
    assert.strictEqual(cliHigh.out.failed, null);
    const cliHighId = cliHigh.out.printed[0];
    assert.strictEqual(cliHigh.out.printed[1], '  waiting for a runner slot (1/1 busy, 0 ahead)');
    assert.strictEqual(runner.slotsSummary(ctx).used, 1, 'priority never exceeds runner.maxJobs');
    assert.strictEqual(runner.readJob(ctx, runningHigh.id).state, 'running', 'priority never preempts running job');

    // MCP keyflip_run_start passes priority: 'low' through.
    const mcpLow = await mcp.handle(ctx, {
      jsonrpc: '2.0',
      id: 51,
      method: 'tools/call',
      params: {
        name: 'keyflip_run_start',
        arguments: { owner: 'script:mcp-low', command: ['sleep', '60'], cwd: ctx.home, priority: 'low', confirm: true },
      },
    });
    assert.strictEqual(mcpLow.result.isError, false);
    const mcpLowJob = mcpLow.result.structuredContent.job;
    assert.strictEqual(mcpLowJob.state, 'waiting');
    assert.strictEqual(mcpLowJob.priority, 'low');

    // run list displays prio=high / prio=low on running/waiting jobs and omits prio=normal.
    const listText = runIo();
    await runnercli.runCli(ctx, ['list'], listText.io);
    const runLine = listText.out.printed.find((l) => l.indexOf(runningHigh.id) !== -1);
    const highLine = listText.out.printed.find((l) => l.indexOf(cliHighId) !== -1);
    const normLine = listText.out.printed.find((l) => l.indexOf(normalWaiter.id) !== -1);
    const lowLine = listText.out.printed.find((l) => l.indexOf(mcpLowJob.id) !== -1);
    assert.match(runLine, /\brunning prio=high\b/);
    assert.match(highLine, /\bwaiting \([^)]+\) prio=high\b/);
    assert.strictEqual(normLine.indexOf('prio='), -1);
    assert.match(lowLine, /\bwaiting \([^)]+\) prio=low\b/);

    // run status and --json include priority.
    const statusText = runIo();
    await runnercli.runCli(ctx, ['status', cliHighId], statusText.io);
    assert.ok(statusText.out.printed.includes('  priority: high'));

    const statusJson = runJsonIo();
    await runnercli.runCli(ctx, ['status', mcpLowJob.id, '--json'], statusJson.io);
    assert.strictEqual(statusJson.out.json.job.priority, 'low');

    const listJson = runJsonIo();
    await runnercli.runCli(ctx, ['list', '--json'], listJson.io);
    assert.strictEqual(listJson.out.json.jobs.find((j) => j.id === cliHighId).priority, 'high');
    assert.strictEqual(listJson.out.json.jobs.find((j) => j.id === normalWaiter.id).priority, 'normal');
    assert.strictEqual(listJson.out.json.jobs.find((j) => j.id === mcpLowJob.id).priority, 'low');

    // Help text mentions --priority and run prio.
    const helpIo = runIo();
    await runnercli.runCli(ctx, ['--help'], helpIo.io);
    assert.match(helpIo.out.printed[0], /--priority high\|normal\|low/);
    assert.match(helpIo.out.printed[0], /keyflip run prio <id> <high\|normal\|low>/);
  } finally {
    ac.abort();
    await srv;
  }
});

// ---- FAB-3651: in-place light classification and idle CPU windows -------------------------------------

const FAB3651_WAIT_MS = 30000;

test('FAB-3651 AC2: run light/unlight reclasses a running job in place, prints lightBy, audits once, and missing/ended ids exit 2', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, {
    pollMs: 25,
    slowEveryMs: 50,
    handleSignals: false,
    signal: ac.signal,
    spawn: fake.spawn,
    deps: { ps: [] },
  });
  const prevExitCode = process.exitCode;
  try {
    const holder = await runner.submit(
      ctx,
      { owner: 'script:holder', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: FAB3651_WAIT_MS, deps: { ps: [] } },
    );
    const waiting = await runner.submit(
      ctx,
      { owner: 'script:waiting', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: FAB3651_WAIT_MS, deps: { ps: [] } },
    );
    const over = await runner.submit(
      ctx,
      { owner: 'script:over', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: FAB3651_WAIT_MS, deps: { ps: [] } },
    );
    assert.strictEqual(waiting.state, 'waiting');
    assert.strictEqual(over.state, 'waiting');
    const originalPid = holder.pid;
    await until(() => queueHas(ctx, waiting.id), FAB3651_WAIT_MS, 'the waiting slot holder is accepted');
    await until(() => queueHas(ctx, over.id), FAB3651_WAIT_MS, 'second waiter accepted by the runner');

    process.exitCode = undefined;
    const lightOut = runIo();
    await runnercli.runCli(ctx, ['light', holder.id], lightOut.io);
    assert.strictEqual(lightOut.out.failed, null);
    assert.strictEqual(process.exitCode, undefined);
    const lit = await until(
      () => {
        const r = runner.readJob(ctx, waiting.id);
        return r && r.state === 'running' ? r : null;
      },
      FAB3651_WAIT_MS,
      'waiting job gets the manually freed slot',
    );
    assert.strictEqual(lit.id, waiting.id);
    assert.deepStrictEqual(
      [runner.readJob(ctx, holder.id).id, runner.readJob(ctx, holder.id).pid],
      [holder.id, originalPid],
      'light neither replaced nor restarted the holder',
    );
    assert.strictEqual(runner.readJob(ctx, holder.id).light, true);
    assert.strictEqual(runner.readJob(ctx, holder.id).lightBy, 'manual');
    assert.strictEqual(runner.slotsSummary(ctx).used, 1);
    let events = ledger.query(ctx, { job: holder.id, kind: 'job.class' });
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].result, 'light');
    assert.strictEqual(events[0].reason, 'manual');

    const listOut = runIo();
    await runnercli.runCli(ctx, ['list'], listOut.io);
    assert.match(
      listOut.out.printed.find((l) => l.includes(holder.id)),
      /\blightBy=manual\b/,
    );

    const unlightOut = runIo();
    await runnercli.runCli(ctx, ['unlight', holder.id], unlightOut.io);
    assert.strictEqual(unlightOut.out.failed, null);
    await until(
      () => runner.slotsSummary(ctx).used === 2,
      FAB3651_WAIT_MS,
      'unlight counts against the ceiling on the next pass',
    );
    assert.strictEqual(runner.readJob(ctx, holder.id).light, false);
    assert.strictEqual(runner.readJob(ctx, holder.id).lightBy, null);
    assert.strictEqual(runner.readJob(ctx, holder.id).pid, originalPid);
    assert.strictEqual(
      runner.readJob(ctx, over.id).state,
      'waiting',
      'temporary use over max never evicts a running job',
    );
    events = ledger.query(ctx, { job: holder.id, kind: 'job.class' });
    assert.strictEqual(events.length, 2);
    assert.strictEqual(events[1].result, 'counted');

    const missingId = 'j-20261211-000000-000000';
    for (const testCase of [
      { id: missingId, sub: 'light', message: /no such job/ },
      { id: holder.id, sub: 'unlight', ended: true, message: /not running/ },
    ]) {
      if (testCase.ended) fake.exitPid(holder.pid, 0);
      process.exitCode = undefined;
      const bad = runIo();
      await runnercli.runCli(ctx, [testCase.sub, testCase.id], bad.io);
      assert.match(bad.out.failed, testCase.message);
      assert.strictEqual(process.exitCode, 2);
    }
  } finally {
    process.exitCode = prevExitCode;
    ac.abort();
    await srv;
  }
});

test('FAB-3651 AC1: fake process CPU demotes an idle group, admits a waiter, and counts it again when busy without stopping it', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  config.set(ctx, 'runner.idleMinutes', 15);
  config.set(ctx, 'runner.idleCpuSec', 2);
  const fake = makeFakeSpawn();
  let nowMs = Date.UTC(2026, 11, 11, 12, 0, 0);
  const cpuSec = Object.create(null);
  const captured = Object.create(null);
  const ac = new AbortController();
  const srv = runner.serve(ctx, {
    pollMs: 25,
    slowEveryMs: 50,
    idleSampleEveryMs: 0,
    handleSignals: false,
    signal: ac.signal,
    spawn: fake.spawn,
    deps: {
      nowMs: () => nowMs,
      pidAlive: (pid) => !!cpuSec[pid],
      groupAlive: (pgid) => !!cpuSec[pgid],
      ps: () => {
        return fake.spawned.map((c) => {
          if (typeof cpuSec[c.pid] === 'number') captured[c.pid] = cpuSec[c.pid];
          return {
            pid: c.pid,
            ppid: 1,
            pgid: c.pid,
            etime: '1:00:00',
            ageSec: 3600,
            cpuSec: cpuSec[c.pid],
            command: 'sleep',
          };
        });
      },
    },
  });
  try {
    const holder = await runner.submit(
      ctx,
      { owner: 'script:idle', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: nowMs, waitMs: FAB3651_WAIT_MS, deps: { ps: [] } },
    );
    cpuSec[holder.pid] = 100;
    const waiter = await runner.submit(
      ctx,
      { owner: 'script:waiter', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: nowMs, waitMs: FAB3651_WAIT_MS, deps: { ps: [] } },
    );
    assert.strictEqual(waiter.state, 'waiting');
    await until(() => queueHas(ctx, waiter.id), FAB3651_WAIT_MS, 'idle test waiter accepted by the runner');
    const originalPid = holder.pid;
    await until(() => captured[holder.pid] === 100, FAB3651_WAIT_MS, 'initial cumulative CPU sample');

    nowMs += 15 * 60 * 1000;
    cpuSec[holder.pid] = 101.9;
    const demoted = await until(
      () => {
        const r = runner.readJob(ctx, holder.id);
        const w = runner.readJob(ctx, waiter.id);
        return r && r.light && w && w.state === 'running' ? r : null;
      },
      FAB3651_WAIT_MS,
      'low group CPU over the configured window demotes in place',
    );
    assert.strictEqual(demoted.lightBy, 'idle');
    assert.ok(demoted.flags['idle-light']);
    assert.strictEqual(demoted.pid, originalPid);
    assert.strictEqual(demoted.state, 'running');
    assert.strictEqual(runner.readJob(ctx, waiter.id).state, 'running', 'demoted group gives its slot to the waiter');
    const classes = ledger.query(ctx, { job: holder.id, kind: 'job.class' });
    assert.strictEqual(classes.length, 1);
    assert.strictEqual(classes[0].result, 'light');
    assert.strictEqual(classes[0].reason, 'idle');

    nowMs += 60 * 1000;
    cpuSec[holder.pid] = 104;
    await until(() => !runner.readJob(ctx, holder.id).light, FAB3651_WAIT_MS, 'busy group counts again');
    const active = runner.readJob(ctx, holder.id);
    assert.strictEqual(active.pid, originalPid);
    assert.strictEqual(active.state, 'running');
    assert.strictEqual(active.lightBy, null);
    assert.strictEqual(active.flags['idle-light'], undefined);
    assert.strictEqual(runner.slotsSummary(ctx).used, 2, 'reactivation may temporarily exceed max');
    assert.strictEqual(ledger.query(ctx, { job: holder.id, kind: 'job.class' }).length, 2);
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-3651 review: run light on an idle-demoted job pins it as manual, so a CPU burst does not count it again', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  config.set(ctx, 'runner.idleMinutes', 15);
  config.set(ctx, 'runner.idleCpuSec', 2);
  const fake = makeFakeSpawn();
  let nowMs = Date.UTC(2026, 11, 11, 12, 0, 0);
  const cpuSec = Object.create(null);
  const captured = Object.create(null);
  const ac = new AbortController();
  const srv = runner.serve(ctx, {
    pollMs: 25,
    slowEveryMs: 50,
    idleSampleEveryMs: 0,
    handleSignals: false,
    signal: ac.signal,
    spawn: fake.spawn,
    deps: {
      nowMs: () => nowMs,
      pidAlive: (pid) => !!cpuSec[pid],
      groupAlive: (pgid) => !!cpuSec[pgid],
      ps: () =>
        fake.spawned.map((c) => {
          if (typeof cpuSec[c.pid] === 'number') captured[c.pid] = cpuSec[c.pid];
          return {
            pid: c.pid,
            ppid: 1,
            pgid: c.pid,
            etime: '1:00:00',
            ageSec: 3600,
            cpuSec: cpuSec[c.pid],
            command: 'sleep',
          };
        }),
    },
  });
  try {
    const holder = await runner.submit(
      ctx,
      { owner: 'script:idle', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: nowMs, waitMs: FAB3651_WAIT_MS, deps: { ps: [] } },
    );
    cpuSec[holder.pid] = 100;
    await until(() => captured[holder.pid] === 100, FAB3651_WAIT_MS, 'initial cumulative CPU sample');
    nowMs += 15 * 60 * 1000;
    cpuSec[holder.pid] = 101.9;
    await until(() => runner.readJob(ctx, holder.id).lightBy === 'idle', FAB3651_WAIT_MS, 'idle demotion');

    const pinned = runner.setLight(ctx, holder.id, true);
    assert.strictEqual(pinned.light, true);
    assert.strictEqual(pinned.lightBy, 'manual');
    assert.strictEqual(pinned.flags['idle-light'], undefined);
    const classes = ledger.query(ctx, { job: holder.id, kind: 'job.class' });
    assert.strictEqual(classes.length, 2);
    assert.strictEqual(classes[1].reason, 'manual');

    // A pinned job is no longer measured: an idle pass over it with a busy CPU reading makes no ps call and counts
    // nothing (checked directly, so the result does not depend on the serve loop's timing under load).
    nowMs += 60 * 1000;
    cpuSec[holder.pid] = 120;
    let psCalls = 0;
    const pass = await runner.checkIdle(
      ctx,
      {},
      {
        ids: [holder.id],
        deps: {
          nowMs: () => nowMs,
          ps: () => {
            psCalls++;
            return [
              {
                pid: holder.pid,
                ppid: 1,
                pgid: holder.pid,
                etime: '1:00:00',
                ageSec: 3600,
                cpuSec: 120,
                command: 'sleep',
              },
            ];
          },
        },
      },
    );
    assert.deepStrictEqual(pass, { demoted: 0, counted: 0 });
    assert.strictEqual(psCalls, 0);
    const after = runner.readJob(ctx, holder.id);
    assert.strictEqual(after.light, true, 'a manually pinned job is not counted again by CPU');
    assert.strictEqual(after.lightBy, 'manual');
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-3651 AC1: a busy group is never demoted and an incomplete or unavailable CPU window stays counted', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.idleMinutes', 15);
  config.set(ctx, 'runner.idleCpuSec', 2);
  const busy = fakeJob(ctx, { pid: 47011, pgid: 47011, parentJob: null });
  const child = { pid: 47012, ppid: 47011, pgid: 47011, cpuSec: 5, command: 'worker' };
  let nowMs = Date.UTC(2026, 11, 11, 12, 0, 0);
  let table = [{ pid: busy.pid, ppid: 1, pgid: busy.pgid, cpuSec: 100, command: 'worker' }, child];
  const state = {};
  const opts = { deps: { nowMs: () => nowMs, ps: () => table }, idleSampleEveryMs: 0 };

  await runner.checkIdle(ctx, state, opts);
  nowMs += 16 * 60 * 1000;
  table[0].cpuSec = 101.9;
  child.cpuSec = 10;
  await runner.checkIdle(ctx, state, opts);
  assert.ok(!runner.readJob(ctx, busy.id).light, 'group CPU sums all its processes');

  nowMs += 15 * 60 * 1000;
  await runner.checkIdle(ctx, state, opts);
  assert.strictEqual(runner.readJob(ctx, busy.id).light, true);
  nowMs += 15 * 60 * 1000;
  table[0].cpuSec = 112;
  await runner.checkIdle(ctx, state, opts);
  assert.strictEqual(runner.readJob(ctx, busy.id).light, false);

  table = [];
  nowMs += 60 * 60 * 1000;
  await runner.checkIdle(ctx, state, opts);
  assert.ok(!runner.readJob(ctx, busy.id).light, 'missing CPU evidence never means idle');
});

test('FAB-3651 AC1: the CPU column of macOS ps (fractional seconds) is read', function () {
  assert.strictEqual(runner.cpuTimeSec('0:00.01'), 0.01);
  assert.strictEqual(runner.cpuTimeSec('265:29.33'), 265 * 60 + 29.33);
  assert.strictEqual(runner.cpuTimeSec('1-02:03:04.50'), (24 + 2) * 3600 + 3 * 60 + 4.5);
  assert.strictEqual(runner.cpuTimeSec('12:07'), 12 * 60 + 7);
  assert.strictEqual(runner.cpuTimeSec('n/a'), null);
  const table = runner.processTable({
    ps: () =>
      '  4101     1  4101   01:00:00   265:29.33 /bin/sh -c sleep 600\n  4102  4101  4101   01:00:00     0:00.01 sleep 600\n',
  });
  assert.deepStrictEqual(
    table.map((p) => [p.pid, p.cpuSec, p.command]),
    [
      [4101, 265 * 60 + 29.33, '/bin/sh -c sleep 600'],
      [4102, 0.01, 'sleep 600'],
    ],
  );
});

test('FAB-3651 AC1: sampled every minute like the runner, a waiter is demoted after the window and a slow worker is not', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.idleMinutes', 15);
  config.set(ctx, 'runner.idleCpuSec', 2);
  const waiter = fakeJob(ctx, { pid: 47101, pgid: 47101, parentJob: null });
  const worker = fakeJob(ctx, { pid: 47201, pgid: 47201, parentJob: null });
  let nowMs = Date.UTC(2026, 11, 11, 12, 0, 0);
  const table = [
    { pid: waiter.pid, ppid: 1, pgid: waiter.pgid, cpuSec: 50, command: 'sleep loop' },
    { pid: worker.pid, ppid: 1, pgid: worker.pgid, cpuSec: 50, command: 'worker' },
  ];
  const state = {};
  const opts = { deps: { nowMs: () => nowMs, ps: () => table } }; // the runner's own 60 s sampling interval
  await runner.checkIdle(ctx, state, opts);
  for (let minute = 1; minute <= 14; minute++) {
    nowMs += 60 * 1000;
    table[0].cpuSec += 0.1; // 1.5 s over 15 minutes: idle
    table[1].cpuSec += 0.2; // 3 s over 15 minutes: busy
    await runner.checkIdle(ctx, state, opts);
    assert.ok(!runner.readJob(ctx, waiter.id).light, 'not demoted before the window is full (minute ' + minute + ')');
  }
  nowMs += 60 * 1000;
  table[0].cpuSec += 0.1;
  table[1].cpuSec += 0.2;
  await runner.checkIdle(ctx, state, opts);
  assert.strictEqual(
    runner.readJob(ctx, waiter.id).light,
    true,
    'a 15-minute window of minute samples demotes the waiter',
  );
  assert.strictEqual(runner.readJob(ctx, waiter.id).lightBy, 'idle');
  for (let minute = 1; minute <= 30; minute++) {
    nowMs += 60 * 1000;
    table[1].cpuSec += 0.2;
    await runner.checkIdle(ctx, state, opts);
  }
  assert.ok(!runner.readJob(ctx, worker.id).light, 'a worker using 3 s per 15 minutes stays counted');
});

// ---- FAB-3895: non-blocking async checkIdle, tracked-id scoping, parsePs modes, queueDirty ----------

test('FAB-3895: async ps does not block serve() pickup and hung ps is abandoned after timeout', async function () {
  const k = slow();
  // Part A: 3 s async ps leaves serve() pickup responsive within 500 ms * slow().
  const ctxA = makeCtx();
  config.set(ctxA, 'runner.idleMinutes', 15);
  config.set(ctxA, 'runner.idleCpuSec', 2);
  const fakeA = makeFakeSpawn();
  let nowA = Date.UTC(2026, 11, 11, 13, 0, 0);
  const psArgsSeen = [];
  const timers = [];
  let pendingPs = 0;
  const acA = new AbortController();
  const srvA = runner.serve(ctxA, {
    pollMs: 25,
    idleSampleEveryMs: 0,
    handleSignals: false,
    signal: acA.signal,
    spawn: fakeA.spawn,
    // the system's folder events can be many seconds late on a loaded machine
    watch: function (_dir, cb) {
      const iv = setInterval(cb, 25);
      return { close: () => clearInterval(iv) };
    },
    deps: {
      nowMs: () => nowA,
      pidAlive: () => true,
      groupAlive: () => true,
      ps: (args) => {
        psArgsSeen.push(args);
        pendingPs++;
        return new Promise((resolve) => {
          const t = setTimeout(() => {
            pendingPs--;
            resolve(
              fakeA.spawned.map((c) => ({
                pid: c.pid,
                ppid: 1,
                pgid: c.pid,
                cpuSec: 5,
              })),
            );
          }, 3000);
          if (typeof t.unref === 'function') t.unref();
          timers.push(t);
        });
      },
    },
  });
  try {
    const first = await runner.submit(
      ctxA,
      { owner: 'script:holder', cmd: ['sleep', '60'], cwd: ctxA.home, env: {} },
      { nowMs: nowA, waitMs: RUNNER_WAIT_MS, deps: { ps: [] } },
    );
    assert.strictEqual(first.state, 'running');
    await until(() => psArgsSeen.length >= 1, 2000, 'checkIdle started narrow async ps');
    assert.deepStrictEqual(psArgsSeen[0], ['-ax', '-o', 'pid=,pgid=,time=']);
    assert.ok(pendingPs >= 1, 'slow async ps is still outstanding');

    const tPickup = Date.now();
    const second = await runner.submit(
      ctxA,
      { owner: 'script:queued', cmd: ['sleep', '60'], cwd: ctxA.home, env: {} },
      { nowMs: nowA, waitMs: RUNNER_WAIT_MS, deps: { ps: [] } },
    );
    const pickupMs = Date.now() - tPickup;
    assert.strictEqual(second.state, 'running');
    assert.ok(pickupMs < 500 * k, 'queued job picked up within 500 ms * slow(), took ' + pickupMs + ' ms');
    assert.ok(pendingPs >= 1, 'pickup finished while slow async ps was still pending');
  } finally {
    timers.forEach(clearTimeout);
    acA.abort();
    await srvA;
  }

  // Part B: a ps that never answers is abandoned after timeout, nothing is demoted, and the next pass runs.
  const ctxB = makeCtx();
  config.set(ctxB, 'runner.idleMinutes', 15);
  config.set(ctxB, 'runner.idleCpuSec', 2);
  const fakeB = makeFakeSpawn();
  let nowB = Date.UTC(2026, 11, 11, 13, 0, 0);
  let callsB = 0;
  let holderPid = null;
  const acB = new AbortController();
  const srvB = runner.serve(ctxB, {
    pollMs: 25,
    idleSampleEveryMs: 0,
    idlePsTimeoutMs: 120 * k,
    handleSignals: false,
    signal: acB.signal,
    spawn: fakeB.spawn,
    deps: {
      nowMs: () => nowB,
      pidAlive: () => true,
      groupAlive: () => true,
      ps: () => {
        callsB++;
        if (callsB === 1) return new Promise(() => {});
        return holderPid ? [{ pid: holderPid, pgid: holderPid, cpuSec: 10 }] : [];
      },
    },
  });
  try {
    const holder = await runner.submit(
      ctxB,
      { owner: 'script:hang-test', cmd: ['sleep', '60'], cwd: ctxB.home, env: {} },
      { nowMs: nowB, waitMs: RUNNER_WAIT_MS, deps: { ps: [] } },
    );
    holderPid = holder.pid;
    await until(() => callsB >= 2, 3000, 'next idle pass ran after hung ps timed out');
    assert.ok(!runner.readJob(ctxB, holder.id).light, 'timeout pass never demotes');
    // Wait one tick for pass 2 baseline to settle, then advance past idleMinutes so pass 3 demotes.
    await sleep(60);
    nowB += 15 * 60 * 1000;
    const demoted = await until(
      () => {
        const r = runner.readJob(ctxB, holder.id);
        return r && r.light ? r : null;
      },
      3000,
      'subsequent idle pass after timeout demotes normally',
    );
    assert.strictEqual(demoted.lightBy, 'idle');
  } finally {
    acB.abort();
    await srvB;
  }
});

test('FAB-3895: checkIdle makes zero ps calls across passes when no eligible job exists', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.lightPatterns', 'wake-watch.sh');
  const fake = makeFakeSpawn();
  let nowMs = Date.UTC(2026, 11, 11, 14, 0, 0);
  let psCalls = 0;
  const ac = new AbortController();
  const srv = runner.serve(ctx, {
    pollMs: 25,
    idleSampleEveryMs: 60 * 1000,
    handleSignals: false,
    signal: ac.signal,
    spawn: fake.spawn,
    deps: {
      nowMs: () => nowMs,
      pidAlive: () => true,
      groupAlive: () => true,
      ps: () => {
        psCalls++;
        return [];
      },
    },
  });
  try {
    const lightJob = await runner.submit(
      ctx,
      { owner: 'script:explicit-light', cmd: ['sleep', '60'], cwd: ctx.home, light: true, env: {} },
      { nowMs: nowMs, deps: { ps: [] } },
    );
    await runner.submit(
      ctx,
      { owner: 'script:pattern-light', cmd: ['wake-watch.sh'], cwd: ctx.home, env: {} },
      { nowMs: nowMs, deps: { ps: [] } },
    );
    await runner.submit(
      ctx,
      { owner: 'script:nested-child', cmd: ['sleep', '60'], cwd: ctx.home, env: { KEYFLIP_JOB_ID: lightJob.id } },
      { nowMs: nowMs, deps: { ps: [] } },
    );
    for (let pass = 0; pass < 5; pass++) {
      nowMs += 60 * 1000;
      await sleep(40);
    }
    assert.strictEqual(psCalls, 0, 'serve() made zero ps calls with no eligible jobs');
  } finally {
    ac.abort();
    await srv;
  }

  // Also check direct checkIdle() calls with 0 running jobs and ineligible jobs over multiple passes.
  const state = {};
  for (let pass = 0; pass < 5; pass++) {
    nowMs += 60 * 1000;
    const res = await runner.checkIdle(ctx, state, {
      deps: {
        nowMs: () => nowMs,
        ps: () => {
          psCalls++;
          return [];
        },
      },
    });
    assert.deepStrictEqual(res, { demoted: 0, counted: 0 });
  }
  assert.strictEqual(psCalls, 0, 'direct checkIdle() made zero ps calls across 5 passes');
});

test('FAB-3895: checkIdle reads only tracked ids and never calls allJobs from serve()', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.idleMinutes', 15);
  config.set(ctx, 'runner.idleCpuSec', 2);
  const fake = makeFakeSpawn();
  let nowMs = Date.UTC(2026, 11, 11, 15, 0, 0);
  let allJobsSpyCalls = 0;
  let trackedPid = null;
  const ac = new AbortController();
  const srv = runner.serve(ctx, {
    pollMs: 25,
    idleSampleEveryMs: 60 * 1000,
    archiveEveryMs: 60 * 60 * 1000,
    handleSignals: false,
    signal: ac.signal,
    spawn: fake.spawn,
    deps: {
      nowMs: () => nowMs,
      pidAlive: () => true,
      groupAlive: () => true,
      allJobs: () => {
        allJobsSpyCalls++;
        return [];
      },
      ps: () => {
        const rows = [{ pid: 49999, pgid: 49999, cpuSec: 1 }];
        if (trackedPid) rows.push({ pid: trackedPid, pgid: trackedPid, cpuSec: 1 });
        return rows;
      },
    },
  });

  const jobsPath = path.join(runner.runnerDir(ctx), 'jobs');
  const untracked = fakeJob(ctx, { pid: 49999, pgid: 49999, parentJob: null });
  const origReaddirSync = fs.readdirSync;
  let jobsDirReads = 0;
  try {
    const tracked = await runner.submit(
      ctx,
      { owner: 'script:tracked', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: nowMs, deps: { ps: [] } },
    );
    trackedPid = tracked.pid;

    fs.readdirSync = function (p, ...rest) {
      if (path.resolve(String(p)) === path.resolve(jobsPath)) jobsDirReads++;
      return origReaddirSync.call(this, p, ...rest);
    };

    for (let m = 0; m < 17; m++) {
      nowMs += 60 * 1000;
      await sleep(35);
    }
    const trackedAfter = await until(
      () => {
        const r = runner.readJob(ctx, tracked.id);
        return r && r.light ? r : null;
      },
      3000,
      'tracked job demoted by checkIdle',
    );
    assert.strictEqual(trackedAfter.lightBy, 'idle');
    assert.ok(!runner.readJob(ctx, untracked.id).light, 'untracked job on disk was never read or demoted');
    assert.strictEqual(jobsDirReads, 0, 'serve() never scanned jobs/ via allJobs after startup');
    assert.strictEqual(allJobsSpyCalls, 0);
  } finally {
    fs.readdirSync = origReaddirSync;
    ac.abort();
    await srv;
  }

  // Direct checkIdle with opts.ids never calls deps.allJobs and ignores untracked records.
  const direct = await runner.checkIdle(
    ctx,
    {},
    {
      ids: [untracked.id],
      idleSampleEveryMs: 0,
      deps: {
        nowMs: () => nowMs,
        allJobs: () => {
          allJobsSpyCalls++;
          return [];
        },
        ps: () => [{ pid: 49999, pgid: 49999, cpuSec: 1 }],
      },
    },
  );
  assert.deepStrictEqual(direct, { demoted: 0, counted: 0 });
  assert.strictEqual(allJobsSpyCalls, 0);
});

test('FAB-3895: parsePs handles empty commands, "-" time, and time-like commands in procRow mode', function () {
  // hasCpu = true: empty command with no trailing whitespace and '-' time placeholder
  const withCpu = runner.parsePs(
    [
      '  4101     1  4101   01:00:00   265:29.33',
      '  4102     1  4102   01:00:00   - <defunct>',
      '  4103     1  4103   01:00:00   -',
      '  4104     1  4104   01:00:00   0:05.00   ',
    ].join('\n'),
    true,
  );
  assert.deepStrictEqual(
    withCpu.map((p) => [p.pid, p.cpuSec, p.command]),
    [
      [4101, 265 * 60 + 29.33, ''],
      [4102, null, '<defunct>'],
      [4103, null, ''],
      [4104, 5, ''],
    ],
  );

  // hasCpu = false and procRow: command starting with a time-like token keeps its full command
  const noCpu = runner.parsePs(
    ['  203   202   202   00:01 12:00 worker --flag', '  204   202   202   00:01 1-02:03 worker'].join('\n'),
    false,
  );
  assert.deepStrictEqual(
    noCpu.map((p) => [p.pid, p.cpuSec, p.command]),
    [
      [203, null, '12:00 worker --flag'],
      [204, null, '1-02:03 worker'],
    ],
  );

  const row = runner.procRow(203, {
    run: () => ({ code: 0, stdout: '  203   202   202   00:01 12:00 worker --flag\n' }),
  });
  assert.strictEqual(row.cpuSec, null);
  assert.strictEqual(row.command, '12:00 worker --flag');

  // processTable's own ps call uses hasCpu = true positionally
  const procTableRows = runner.processTable({
    run: () => ({
      code: 0,
      stdout: '  5101     1  5101   00:10   0:01.25\n  5102     1  5102   00:10   - <defunct>\n',
    }),
  });
  assert.strictEqual(procTableRows[0].cpuSec, 1.25);
  assert.strictEqual(procTableRows[0].command, '');
  assert.strictEqual(procTableRows[1].cpuSec, null);
  assert.strictEqual(procTableRows[1].command, '<defunct>');

  // Auto-detect for raw deps.ps string: empty command at EOL and strict cpuTimeSec pattern
  const autoRows = runner.processTable({
    ps: [
      '  6101     1  6101   00:10   0:05.25',
      '  6102     1  6102   00:10   1-02:03 worker',
      '  6103     1  6103   00:10   1-02:03:04 worker',
    ].join('\n'),
  });
  assert.deepStrictEqual(
    autoRows.map((p) => [p.pid, p.cpuSec, p.command]),
    [
      [6101, 5.25, ''],
      [6102, null, '1-02:03 worker'],
      [6103, 93784, 'worker'],
    ],
  );
});

test('FAB-3895: demotion drains the queue on completion while re-count does not', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  config.set(ctx, 'runner.idleMinutes', 15);
  config.set(ctx, 'runner.idleCpuSec', 2);
  const fake = makeFakeSpawn();
  let nowMs = Date.UTC(2026, 11, 11, 16, 0, 0);
  const cpuSec = Object.create(null);
  let onWatch = null;
  const ac = new AbortController();
  const srv = runner.serve(ctx, {
    pollMs: 25,
    slowEveryMs: 60 * 1000,
    idleSampleEveryMs: 60 * 1000,
    handleSignals: false,
    signal: ac.signal,
    spawn: fake.spawn,
    watch: function (_dir, cb) {
      onWatch = cb;
      return { close() {} };
    },
    deps: {
      nowMs: () => nowMs,
      pidAlive: () => true,
      groupAlive: () => true,
      ps: () =>
        fake.spawned
          .filter((c) => typeof cpuSec[c.pid] === 'number')
          .map((c) => ({ pid: c.pid, pgid: c.pid, cpuSec: cpuSec[c.pid] })),
    },
  });

  const qPath = path.join(runner.runnerDir(ctx), 'queue');
  const origReaddirSync = fs.readdirSync;
  let queueReads = 0;
  const pump = setInterval(() => {
    if (onWatch) onWatch('rename', 'request');
  }, 25);
  try {
    const holder = await runner.submit(
      ctx,
      { owner: 'script:holder', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: nowMs, deps: { ps: [] } },
    );
    cpuSec[holder.pid] = 100;
    const waiter = await runner.submit(
      ctx,
      { owner: 'script:waiter', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: nowMs, waitMs: RUNNER_WAIT_MS, deps: { ps: [] } },
    );
    assert.strictEqual(waiter.state, 'waiting');
    await until(() => queueHas(ctx, waiter.id), 3000, 'waiter queued');
    clearInterval(pump);

    // Baseline at t0, then advance past 15 min: demotion drains the queue immediately (not waiting 60 s for slow tick).
    nowMs += 60 * 1000;
    await sleep(60);
    nowMs += 15 * 60 * 1000;
    cpuSec[holder.pid] = 101;
    await until(
      () => {
        const h = runner.readJob(ctx, holder.id);
        const w = runner.readJob(ctx, waiter.id);
        return h && h.light && w && w.state === 'running';
      },
      2000,
      'demotion drained the queue and started the waiter',
    );

    // Re-count: spike CPU and spy on queueDir readdirSync to verify drainQueue() is NOT called.
    fs.readdirSync = function (p, ...rest) {
      if (path.resolve(String(p)) === path.resolve(qPath)) queueReads++;
      return origReaddirSync.call(this, p, ...rest);
    };
    nowMs += 60 * 1000;
    cpuSec[holder.pid] = 110;
    await until(() => !runner.readJob(ctx, holder.id).light, 2000, 'busy holder re-counted');
    await sleep(60);
    assert.strictEqual(queueReads, 0, 're-count must not trigger drainQueue()');
  } finally {
    clearInterval(pump);
    fs.readdirSync = origReaddirSync;
    ac.abort();
    await srv;
  }
});

test('FAB-3895: checkIdle and checkFlags share one narrow async ps call within the same minute', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.idleMinutes', 15);
  config.set(ctx, 'runner.idleCpuSec', 2);
  config.set(ctx, 'runner.orphanIdleMin', 15);
  const tStart = Date.UTC(2026, 11, 11, 17, 0, 0);
  const nowMs = tStart + 20 * 60 * 1000;
  const logFile = path.join(runner.runnerDir(ctx), 'logs', 'shared.log');
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, 'idle\n');
  const job = fakeJob(ctx, {
    owner: 'claude:shared',
    pid: 57001,
    pgid: 57001,
    log: logFile,
    startedAtMs: tStart,
    startedAt: new Date(tStart).toISOString(),
    flags: { 'owner-gone': new Date(tStart + 60000).toISOString() },
  });

  let psCalls = 0;
  const ac = new AbortController();
  const srv = runner.serve(ctx, {
    pollMs: 25,
    handleSignals: false,
    signal: ac.signal,
    deps: {
      nowMs: () => nowMs,
      pidAlive: () => true,
      groupAlive: () => true,
      fs: {
        realpathSync: (p) => p,
        statSync: () => ({ size: 5, mtimeMs: tStart }),
      },
      notifySend: async () => ({ sent: true }),
      ps: async (args) => {
        if (Array.isArray(args) && args.indexOf('pid=,pgid=,time=') !== -1) {
          psCalls++;
          await sleep(30);
          return [{ pid: 57001, pgid: 57001, cpuSec: 0.5 }];
        }
        return [{ pid: 57001, ppid: 1, pgid: 57001, etime: '20:00', ageSec: 1200, command: 'node' }];
      },
    },
  });
  try {
    await until(
      () => {
        const r = runner.readJob(ctx, job.id);
        return r && r.orphanStopAt;
      },
      3000,
      'checkFlags scheduled orphanStopAt using shared ps table',
    );
    await sleep(60);
    assert.strictEqual(psCalls, 1, 'checkIdle and checkFlags shared a single ps call in the same minute');
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-3895: FAB-3801 load acceptance — 0 ps calls with no eligible jobs, and timeout + watcher pickup under slow ps', async function () {
  const k = slow();

  // (a) With no eligible running job, over 5 idle passes the runner calls ps zero times.
  const ctxA = makeCtx();
  let nowA = Date.UTC(2026, 11, 11, 18, 0, 0);
  let psCallsA = 0;
  const fakeA = makeFakeSpawn();
  const acA = new AbortController();
  const srvA = runner.serve(ctxA, {
    pollMs: 25,
    slowEveryMs: 60 * 1000,
    idleSampleEveryMs: 60 * 1000,
    handleSignals: false,
    signal: acA.signal,
    // the system's folder events can be many seconds late on a loaded machine, and the slow pass is off here
    watch: function (_dir, cb) {
      const iv = setInterval(cb, 25);
      return { close: () => clearInterval(iv) };
    },
    spawn: fakeA.spawn,
    deps: {
      nowMs: () => nowA,
      pidAlive: () => true,
      groupAlive: () => true,
      ps: () => {
        psCallsA++;
        return [];
      },
    },
  });
  try {
    const parent = await runner.submit(
      ctxA,
      { owner: 'claude:light', cmd: ['sleep', '60'], cwd: ctxA.home, light: true },
      { nowMs: nowA, waitMs: Math.max(RUNNER_WAIT_MS, 6000 * k), deps: { ps: [] } },
    );
    await runner.submit(
      ctxA,
      { owner: 'claude:child', cmd: ['sleep', '60'], cwd: ctxA.home, env: { KEYFLIP_JOB_ID: parent.id } },
      { nowMs: nowA, waitMs: Math.max(RUNNER_WAIT_MS, 6000 * k), deps: { ps: [] } },
    );
    for (let i = 0; i < 5; i++) {
      nowA += 60 * 1000;
      await sleep(35);
    }
    assert.strictEqual(psCallsA, 0, '5 idle passes with no eligible jobs made 0 ps calls');
  } finally {
    acA.abort();
    await srvA;
  }

  // (b) With eligible jobs and a ps exceeding the timeout, pass ends at timeout, nothing demotes,
  //     and a queued job is picked up via the queue watcher while ps is outstanding.
  const ctxB = makeCtx();
  config.set(ctxB, 'runner.idleMinutes', 15);
  config.set(ctxB, 'runner.idleCpuSec', 2);
  const tStart = Date.UTC(2026, 11, 11, 18, 0, 0);
  const nowB = tStart + 20 * 60 * 1000;
  const eligible = fakeJob(ctxB, {
    owner: 'claude:eligible',
    pid: 58001,
    pgid: 58001,
    startedAtMs: tStart,
    startedAt: new Date(tStart).toISOString(),
  });
  const fakeB = makeFakeSpawn();
  let onEvent = null;
  const fakeWatch = function (_dir, cb) {
    onEvent = cb;
    return { close() {} };
  };
  let psStartedAt = 0;
  let psSettled = false;
  let psResolvedAt = 0;
  const timers = [];
  const acB = new AbortController();
  const srvB = runner.serve(ctxB, {
    pollMs: 60000,
    idleSampleEveryMs: 60000,
    idlePsTimeoutMs: 200 * k,
    handleSignals: false,
    signal: acB.signal,
    spawn: fakeB.spawn,
    watch: fakeWatch,
    deps: {
      nowMs: () => nowB,
      pidAlive: () => true,
      groupAlive: () => true,
      ps: (args) => {
        if (Array.isArray(args) && args.indexOf('pid=,pgid=,time=') !== -1) {
          psStartedAt = Date.now();
          return new Promise((resolve) => {
            const t = setTimeout(() => {
              psSettled = true;
              psResolvedAt = Date.now();
              resolve([{ pid: eligible.pid, pgid: eligible.pgid, cpuSec: 0 }]);
            }, 1500 * k);
            if (typeof t.unref === 'function') t.unref();
            timers.push(t);
          });
        }
        return [{ pid: eligible.pid, ppid: 1, pgid: eligible.pgid, etime: '20:00', ageSec: 1200, command: 'sleep' }];
      },
    },
  });
  const pump = setInterval(() => {
    if (onEvent) onEvent('rename', 'request');
  }, 25);
  try {
    await until(() => psStartedAt > 0, 2000, 'idle check started slow ps');
    assert.strictEqual(psSettled, false, 'slow ps is outstanding');
    const tPickup = Date.now();
    const queued = await runner.submit(
      ctxB,
      { owner: 'claude:watcher-fast', cmd: ['sleep', '60'], cwd: ctxB.home },
      { nowMs: nowB, waitMs: RUNNER_WAIT_MS, deps: { ps: [] } },
    );
    assert.strictEqual(queued.state, 'running');
    assert.ok(Date.now() - tPickup < 500 * k, 'queued job picked up via watcher while ps was outstanding');
    assert.strictEqual(psSettled, false, 'pickup completed before slow ps settled');

    // Wait past the 200*k timeout (still well before 1500*k): nothing was demoted.
    await sleep(300 * k);
    assert.strictEqual(psSettled, false, 'idle pass timed out before 1500 ms * slow() ps resolved');
    assert.ok(!runner.readJob(ctxB, eligible.id).light, 'timed-out pass demoted nothing');
    assert.strictEqual(psResolvedAt, 0);
  } finally {
    clearInterval(pump);
    timers.forEach(clearTimeout);
    acB.abort();
    await srvB;
  }
});

// ---- FAB-3897: parent waiting on running child counts as light ----------------------------------------

test('FAB-3897: maxJobs 1 parent + running child keeps 1 counted slot, logs job.light/job.unlight, and displays lightBy=child', async function () {
  const k = slow();
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
  try {
    const parent = await runner.submit(
      ctx,
      { owner: 'script:parent', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: 2000 * k },
    );
    assert.strictEqual(parent.state, 'running');
    assert.strictEqual(runner.slotsSummary(ctx).used, 1);

    const child = await runner.submit(
      ctx,
      { owner: 'agy:child', cmd: ['sleep', '60'], cwd: ctx.home, env: { KEYFLIP_JOB_ID: parent.id } },
      { waitMs: 2000 * k },
    );
    assert.strictEqual(child.state, 'running');
    assert.strictEqual(child.parentJob, parent.id);

    const parentWhileChild = await until(
      () => {
        const r = runner.readJob(ctx, parent.id);
        return r && r.light ? r : null;
      },
      2000,
      'parent becomes light while child runs',
    );
    assert.strictEqual(parentWhileChild.light, true);
    assert.strictEqual(parentWhileChild.lightBy, 'child');
    assert.strictEqual(runner.slotsSummary(ctx).used, 1, 'only one counted slot in use (child)');

    const listOut = runIo();
    await runnercli.runCli(ctx, ['list'], listOut.io);
    const parentLine = listOut.out.printed.find((l) => l.includes(parent.id));
    assert.ok(parentLine, 'parent appears in run list');
    assert.match(parentLine, /\blightBy=child\b/);

    const statusOut = runIo();
    await runnercli.runCli(ctx, ['status', parent.id], statusOut.io);
    assert.ok(
      statusOut.out.printed.some((l) => l.includes('light: true (by child)')),
      'run status prints light: true (by child)',
    );

    const statusJsonOut = runJsonIo();
    await runnercli.runCli(ctx, ['status', parent.id, '--json'], statusJsonOut.io);
    assert.strictEqual(statusJsonOut.out.json.job.light, true);
    assert.strictEqual(statusJsonOut.out.json.job.lightBy, 'child');

    const lightEvents = ledger.query(ctx, { job: parent.id, kind: 'job.light' });
    assert.strictEqual(lightEvents.length, 1);
    assert.strictEqual(lightEvents[0].result, 'light');
    assert.strictEqual(lightEvents[0].reason, 'by=child child=' + child.id);
    assert.strictEqual(lightEvents[0].surface, 'runner');
    assert.strictEqual(lightEvents[0].owner, parent.owner);
    assert.strictEqual(lightEvents[0].tool, parent.tool);
    assert.strictEqual(lightEvents[0].pid, parent.pid);

    const third = await runner.submit(
      ctx,
      { owner: 'script:third', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: 100 * k },
    );
    assert.strictEqual(third.state, 'waiting');
    await until(() => queueHas(ctx, third.id), 2000, 'third job queued as waiting');

    fake.exitPid(child.pid, 0);
    await until(() => runner.readJob(ctx, child.id).state === 'exited', 2000, 'child exited');
    const parentAfterChild = await until(
      () => {
        const r = runner.readJob(ctx, parent.id);
        return r && !r.light ? r : null;
      },
      2000,
      'parent returns to counted after child ends',
    );
    assert.strictEqual(parentAfterChild.light, false);
    assert.strictEqual(parentAfterChild.lightBy, null);
    assert.strictEqual(runner.slotsSummary(ctx).used, 1);

    const unlightEvents = ledger.query(ctx, { job: parent.id, kind: 'job.unlight' });
    assert.strictEqual(unlightEvents.length, 1);
    assert.strictEqual(unlightEvents[0].result, 'counted');
    assert.strictEqual(unlightEvents[0].reason, 'by=child child=' + child.id);
    assert.strictEqual(unlightEvents[0].surface, 'runner');
    assert.strictEqual(unlightEvents[0].owner, parent.owner);
    assert.strictEqual(unlightEvents[0].tool, parent.tool);
    assert.strictEqual(unlightEvents[0].pid, parent.pid);

    await sleep(60 * k);
    assert.strictEqual(runner.readJob(ctx, third.id).state, 'waiting', 'third job waits while parent holds slot');

    fake.exitPid(parent.pid, 0);
    await until(() => runner.readJob(ctx, third.id).state === 'running', 2000, 'third job starts after parent exits');
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-3897: light child drains queue immediately, over-maxJobs parent stays running and claims next free slot before queued jobs', async function () {
  const k = slow();
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, {
    pollMs: 25,
    slowEveryMs: 60000,
    handleSignals: false,
    signal: ac.signal,
    spawn: fake.spawn,
  });
  try {
    const parent = await runner.submit(
      ctx,
      { owner: 'script:parent', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: 2000 * k },
    );
    assert.strictEqual(parent.state, 'running');
    const parentPid = parent.pid;

    const other = await runner.submit(
      ctx,
      { owner: 'script:other', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: 100 * k },
    );
    const third = await runner.submit(
      ctx,
      { owner: 'script:third', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: 100 * k },
    );
    assert.strictEqual(other.state, 'waiting');
    assert.strictEqual(third.state, 'waiting');
    await until(() => queueHas(ctx, other.id) && queueHas(ctx, third.id), 2000, 'waiters accepted');

    // Light child triggers parent light(child) and immediately drains queue so `other` starts without waiting 60s.
    const lightChild = await runner.submit(
      ctx,
      {
        owner: 'agy:light-child',
        cmd: ['sleep', '60'],
        cwd: ctx.home,
        light: true,
        env: { KEYFLIP_JOB_ID: parent.id },
      },
      { waitMs: 2000 * k },
    );
    assert.strictEqual(lightChild.state, 'running');
    await until(
      () => {
        const p = runner.readJob(ctx, parent.id);
        const o = runner.readJob(ctx, other.id);
        return p && p.lightBy === 'child' && o && o.state === 'running';
      },
      2000,
      'other waiter starts immediately when parent becomes light(child)',
    );
    const otherRunning = runner.readJob(ctx, other.id);
    assert.strictEqual(runner.slotsSummary(ctx).used, 1);
    assert.strictEqual(runner.readJob(ctx, third.id).state, 'waiting');

    // Light child ends -> parent becomes counted again (2/1), never stopped, third still waits.
    fake.exitPid(lightChild.pid, 0);
    await until(() => !runner.readJob(ctx, parent.id).light, 2000, 'parent returns to counted');
    const pAfter = runner.readJob(ctx, parent.id);
    assert.strictEqual(pAfter.state, 'running');
    assert.strictEqual(pAfter.pid, parentPid);
    assert.strictEqual(pAfter.lightBy, null);
    assert.strictEqual(runner.slotsSummary(ctx).used, 2, 'temporary over-max never stops parent');
    assert.strictEqual(runner.readJob(ctx, third.id).state, 'waiting');

    // Other ends -> freed slot goes to parent (used 1/1); third STILL waits until parent ends.
    fake.exitPid(otherRunning.pid, 0);
    await until(() => runner.readJob(ctx, other.id).state === 'exited', 2000, 'other exited');
    await sleep(80 * k);
    assert.strictEqual(runner.slotsSummary(ctx).used, 1);
    assert.strictEqual(runner.readJob(ctx, third.id).state, 'waiting');

    fake.exitPid(parent.pid, 0);
    await until(() => runner.readJob(ctx, third.id).state === 'running', 2000, 'third starts once parent exits');
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-3897: explicitly light and manually pinned parents stay light after child ends', async function () {
  const k = slow();
  const ctx = makeCtx();
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
  try {
    const explicitParent = await runner.submit(
      ctx,
      { owner: 'script:explicit', cmd: ['sleep', '60'], cwd: ctx.home, light: true, env: {} },
      { waitMs: 2000 * k },
    );
    const child1 = await runner.submit(
      ctx,
      { owner: 'agy:c1', cmd: ['sleep', '60'], cwd: ctx.home, env: { KEYFLIP_JOB_ID: explicitParent.id } },
      { waitMs: 2000 * k },
    );
    assert.strictEqual(runner.readJob(ctx, explicitParent.id).light, true);
    assert.strictEqual(runner.readJob(ctx, explicitParent.id).lightBy, null);
    fake.exitPid(child1.pid, 0);
    await until(() => runner.readJob(ctx, child1.id).state === 'exited', 2000, 'child1 exited');
    await sleep(60 * k);
    const expAfter = runner.readJob(ctx, explicitParent.id);
    assert.strictEqual(expAfter.light, true);
    assert.strictEqual(expAfter.lightBy, null);
    assert.strictEqual(ledger.query(ctx, { job: explicitParent.id, kind: 'job.light' }).length, 0);
    assert.strictEqual(ledger.query(ctx, { job: explicitParent.id, kind: 'job.unlight' }).length, 0);

    // Heavy parent demoted by child then pinned via `run light` stays light(manual) after child ends.
    const pinnedParent = await runner.submit(
      ctx,
      { owner: 'script:pinned', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: 2000 * k },
    );
    const child2 = await runner.submit(
      ctx,
      { owner: 'agy:c2', cmd: ['sleep', '60'], cwd: ctx.home, env: { KEYFLIP_JOB_ID: pinnedParent.id } },
      { waitMs: 2000 * k },
    );
    await until(() => runner.readJob(ctx, pinnedParent.id).lightBy === 'child', 2000, 'pinnedParent lightBy child');
    const pinned = runner.setLight(ctx, pinnedParent.id, true);
    assert.strictEqual(pinned.light, true);
    assert.strictEqual(pinned.lightBy, 'manual');
    fake.exitPid(child2.pid, 0);
    await until(() => runner.readJob(ctx, child2.id).state === 'exited', 2000, 'child2 exited');
    await sleep(60 * k);
    const pinAfter = runner.readJob(ctx, pinnedParent.id);
    assert.strictEqual(pinAfter.light, true);
    assert.strictEqual(pinAfter.lightBy, 'manual');
    assert.strictEqual(ledger.query(ctx, { job: pinnedParent.id, kind: 'job.unlight' }).length, 0);
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-3897: two running children keep parent light until both end', async function () {
  const k = slow();
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 2);
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
  try {
    const parent = await runner.submit(
      ctx,
      { owner: 'script:parent2', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: 2000 * k },
    );
    const c1 = await runner.submit(
      ctx,
      { owner: 'agy:c1', cmd: ['sleep', '60'], cwd: ctx.home, env: { KEYFLIP_JOB_ID: parent.id } },
      { waitMs: 2000 * k },
    );
    await until(() => runner.readJob(ctx, parent.id).lightBy === 'child', 2000, 'light after first child');
    const c2 = await runner.submit(
      ctx,
      { owner: 'agy:c2', cmd: ['sleep', '60'], cwd: ctx.home, env: { KEYFLIP_JOB_ID: parent.id } },
      { waitMs: 2000 * k },
    );
    assert.strictEqual(c1.state, 'running');
    assert.strictEqual(c2.state, 'running');
    assert.strictEqual(ledger.query(ctx, { job: parent.id, kind: 'job.light' }).length, 1);

    fake.exitPid(c1.pid, 0);
    await until(() => runner.readJob(ctx, c1.id).state === 'exited', 2000, 'first child exited');
    await sleep(60 * k);
    assert.strictEqual(runner.readJob(ctx, parent.id).light, true);
    assert.strictEqual(runner.readJob(ctx, parent.id).lightBy, 'child');
    assert.strictEqual(ledger.query(ctx, { job: parent.id, kind: 'job.unlight' }).length, 0);

    fake.exitPid(c2.pid, 0);
    await until(() => runner.readJob(ctx, c2.id).state === 'exited', 2000, 'second child exited');
    await until(() => !runner.readJob(ctx, parent.id).light, 2000, 'parent counted after both children end');
    const pEnd = runner.readJob(ctx, parent.id);
    assert.strictEqual(pEnd.light, false);
    assert.strictEqual(pEnd.lightBy, null);
    const unlit = ledger.query(ctx, { job: parent.id, kind: 'job.unlight' });
    assert.strictEqual(unlit.length, 1);
    assert.strictEqual(unlit[0].reason, 'by=child child=' + c2.id);
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-3897: non-running or unknown parentJob changes nothing, uses zero ps/allJobs, and reconciles on startup adoption', async function () {
  const k = slow();

  // Direct check: exited parent, waiting parent, unknown parentJob -> no changes, no ledger events.
  const ctxA = makeCtx();
  const exitedParent = fakeJob(ctxA, { state: 'exited', exitCode: 0, endedAt: '2026-12-11T12:00:00.000Z' });
  const waitingParent = fakeJob(ctxA, { state: 'waiting', pid: null, pgid: null });
  const childOfExited = fakeJob(ctxA, { pid: 59001, pgid: 59001, parentJob: exitedParent.id });
  const childOfWaiting = fakeJob(ctxA, { pid: 59002, pgid: 59002, parentJob: waitingParent.id });
  const childOfUnknown = fakeJob(ctxA, { pid: 59003, pgid: 59003, parentJob: 'j-20261201-000000-000000' });
  const direct = runner.reconcileChildLight(
    ctxA,
    [exitedParent.id, waitingParent.id, childOfExited.id, childOfWaiting.id, childOfUnknown.id],
    {
      ps: () => {
        throw new Error('ps must not be called');
      },
    },
  );
  assert.deepStrictEqual(direct, { demoted: 0, counted: 0 });
  assert.ok(!runner.readJob(ctxA, exitedParent.id).light);
  assert.ok(!runner.readJob(ctxA, waitingParent.id).light);
  assert.strictEqual(ledger.query(ctxA, { kind: 'job' }).length, 0);

  // Serve loop: parent+child lifecycle uses 0 ps calls and 0 jobs/ readdirSync scans after startup.
  const ctxB = makeCtx();
  const fake = makeFakeSpawn();
  let psCalls = 0;
  const jobsPath = path.join(runner.runnerDir(ctxB), 'jobs');
  const origReaddirSync = fs.readdirSync;
  let jobsDirReads = 0;
  const ac = new AbortController();
  const srv = runner.serve(ctxB, {
    pollMs: 25,
    slowEveryMs: 60000,
    idleSampleEveryMs: 60000,
    handleSignals: false,
    signal: ac.signal,
    spawn: fake.spawn,
    deps: {
      pidAlive: () => true,
      groupAlive: () => true,
      ps: () => {
        psCalls++;
        return [];
      },
    },
  });
  try {
    const parent = await runner.submit(
      ctxB,
      { owner: 'script:p', cmd: ['sleep', '60'], cwd: ctxB.home, env: {} },
      { waitMs: 2000 * k },
    );
    fs.readdirSync = function (p, ...rest) {
      if (path.resolve(String(p)) === path.resolve(jobsPath)) jobsDirReads++;
      return origReaddirSync.call(this, p, ...rest);
    };
    const child = await runner.submit(
      ctxB,
      { owner: 'agy:c', cmd: ['sleep', '60'], cwd: ctxB.home, env: { KEYFLIP_JOB_ID: parent.id } },
      { waitMs: 2000 * k },
    );
    await until(() => runner.readJob(ctxB, parent.id).lightBy === 'child', 2000, 'parent light by child');
    fake.exitPid(child.pid, 0);
    await until(() => !runner.readJob(ctxB, parent.id).light, 2000, 'parent unlit after child exit');
    assert.strictEqual(psCalls, 0);
    assert.strictEqual(jobsDirReads, 0);
  } finally {
    fs.readdirSync = origReaddirSync;
    ac.abort();
    await srv;
  }

  // Startup re-adoption: stale lightBy=child (child gone while down) is unlit; live adopted child lights heavy parent.
  const ctxC = makeCtx();
  const nowC = Date.UTC(2026, 11, 11, 19, 0, 0);
  const startedAtMsC = nowC - 60000;
  const staleParent = fakeJob(ctxC, {
    pid: 59101,
    pgid: 59101,
    startedAtMs: startedAtMsC,
    light: true,
    lightBy: 'child',
  });
  const liveParent = fakeJob(ctxC, { pid: 59102, pgid: 59102, startedAtMs: startedAtMsC, light: false, lightBy: null });
  const liveChild = fakeJob(ctxC, { pid: 59103, pgid: 59103, startedAtMs: startedAtMsC, parentJob: liveParent.id });
  const livePids = { 59101: true, 59102: true, 59103: true };
  const acC = new AbortController();
  const srvC = runner.serve(ctxC, {
    pollMs: 25,
    handleSignals: false,
    signal: acC.signal,
    deps: {
      nowMs: () => nowC,
      pidAlive: (pid) => !!livePids[pid],
      groupAlive: (pgid) => !!livePids[pgid],
      ps: [
        { pid: 59101, ppid: 1, pgid: 59101, etime: '01:00', ageSec: 60, command: 'sleep' },
        { pid: 59102, ppid: 1, pgid: 59102, etime: '01:00', ageSec: 60, command: 'sleep' },
        { pid: 59103, ppid: 1, pgid: 59103, etime: '01:00', ageSec: 60, command: 'sleep' },
      ],
    },
  });
  try {
    await until(
      () => !runner.readJob(ctxC, staleParent.id).light && runner.readJob(ctxC, liveParent.id).lightBy === 'child',
      2000,
      'startup adoption reconciles child-light state',
    );
    assert.strictEqual(runner.readJob(ctxC, liveChild.id).state, 'running');
    const staleUnlit = ledger.query(ctxC, { job: staleParent.id, kind: 'job.unlight' });
    assert.strictEqual(staleUnlit.length, 1);
    assert.strictEqual(staleUnlit[0].reason, 'by=child');
    const liveLit = ledger.query(ctxC, { job: liveParent.id, kind: 'job.light' });
    assert.strictEqual(liveLit.length, 1);
    assert.strictEqual(liveLit[0].reason, 'by=child child=' + liveChild.id);
  } finally {
    acC.abort();
    await srvC;
  }
});

test('FAB-3897 R2.1: heavy parent starting after its child reconciles as light(child) and keeps 1 counted slot', async function () {
  const k = slow();
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
  try {
    const blocker = await runner.submit(
      ctx,
      { owner: 'script:blocker', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: 2000 * k },
    );
    assert.strictEqual(blocker.state, 'running');
    assert.strictEqual(runner.slotsSummary(ctx).used, 1);

    const parent = await runner.submit(
      ctx,
      { owner: 'script:parent-late', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: 100 * k },
    );
    assert.strictEqual(parent.state, 'waiting');

    const child = await runner.submit(
      ctx,
      { owner: 'agy:child-first', cmd: ['sleep', '60'], cwd: ctx.home, env: { KEYFLIP_JOB_ID: parent.id } },
      { waitMs: 2000 * k },
    );
    assert.strictEqual(child.state, 'running');
    assert.strictEqual(child.parentJob, parent.id);

    const parentLight = await until(
      () => {
        const r = runner.readJob(ctx, parent.id);
        return r && r.state === 'running' && r.lightBy === 'child' ? r : null;
      },
      2000,
      'parent starts and reconciles to light(child)',
    );
    assert.ok(child.startedAtMs <= parentLight.startedAtMs, 'child started first');

    fake.exitPid(blocker.pid, 0);
    await until(() => runner.readJob(ctx, blocker.id).state === 'exited', 2000, 'blocker exited');
    assert.strictEqual(runner.slotsSummary(ctx).used, 1, 'only child uses the 1 counted slot');
    const pSnap = runner.readJob(ctx, parent.id);
    assert.strictEqual(pSnap.light, true);
    assert.strictEqual(pSnap.lightBy, 'child');
    const lightEvs = ledger.query(ctx, { job: parent.id, kind: 'job.light' });
    assert.strictEqual(lightEvs.length, 1);
    assert.strictEqual(lightEvs[0].reason, 'by=child child=' + child.id);

    const third = await runner.submit(
      ctx,
      { owner: 'script:third', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: 100 * k },
    );
    assert.strictEqual(third.state, 'waiting');

    fake.exitPid(child.pid, 0);
    await until(() => !runner.readJob(ctx, parent.id).light, 2000, 'parent returns to counted after child exits');
    assert.strictEqual(runner.slotsSummary(ctx).used, 1);
    assert.strictEqual(runner.readJob(ctx, third.id).state, 'waiting');

    fake.exitPid(parentLight.pid, 0);
    await until(() => runner.readJob(ctx, third.id).state === 'running', 2000, 'third starts after parent exits');
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-3897 R2.2: second child of already-light parent waits for a slot instead of bypassing ceiling', async function () {
  const k = slow();

  // (a) Heavy parent with two children under maxJobs 1: child2 must wait until child1 finishes.
  const ctxA = makeCtx();
  config.set(ctxA, 'runner.maxJobs', 1);
  const fakeA = makeFakeSpawn();
  const acA = new AbortController();
  const srvA = runner.serve(ctxA, { pollMs: 25, handleSignals: false, signal: acA.signal, spawn: fakeA.spawn });
  try {
    const parent = await runner.submit(
      ctxA,
      { owner: 'script:parent', cmd: ['sleep', '60'], cwd: ctxA.home, env: {} },
      { waitMs: 2000 * k },
    );
    const child1 = await runner.submit(
      ctxA,
      { owner: 'agy:c1', cmd: ['sleep', '60'], cwd: ctxA.home, env: { KEYFLIP_JOB_ID: parent.id } },
      { waitMs: 2000 * k },
    );
    await until(() => runner.readJob(ctxA, parent.id).lightBy === 'child', 2000, 'parent light by child1');
    assert.strictEqual(runner.slotsSummary(ctxA).used, 1);

    const child2 = await runner.submit(
      ctxA,
      { owner: 'agy:c2', cmd: ['sleep', '60'], cwd: ctxA.home, env: { KEYFLIP_JOB_ID: parent.id } },
      { waitMs: 100 * k },
    );
    assert.strictEqual(child2.state, 'waiting');
    await sleep(60 * k);
    assert.strictEqual(runner.readJob(ctxA, child2.id).state, 'waiting', 'child2 waits while parent is already light');
    assert.strictEqual(runner.slotsSummary(ctxA).used, 1);

    fakeA.exitPid(child1.pid, 0);
    const c2Run = await until(
      () => {
        const r = runner.readJob(ctxA, child2.id);
        return r && r.state === 'running' ? r : null;
      },
      2000,
      'child2 starts once child1 exits',
    );
    assert.strictEqual(runner.readJob(ctxA, parent.id).lightBy, 'child');
    assert.strictEqual(runner.slotsSummary(ctxA).used, 1);

    fakeA.exitPid(c2Run.pid, 0);
    await until(() => !runner.readJob(ctxA, parent.id).light, 2000, 'parent counted after child2 exits');
    assert.strictEqual(runner.slotsSummary(ctxA).used, 1);
  } finally {
    acA.abort();
    await srvA;
  }

  // (b) Explicit-light parent under maxJobs 1 with full slot: child must wait.
  const ctxB = makeCtx();
  config.set(ctxB, 'runner.maxJobs', 1);
  const fakeB = makeFakeSpawn();
  const acB = new AbortController();
  const srvB = runner.serve(ctxB, { pollMs: 25, handleSignals: false, signal: acB.signal, spawn: fakeB.spawn });
  try {
    const blocker = await runner.submit(
      ctxB,
      { owner: 'script:blocker', cmd: ['sleep', '60'], cwd: ctxB.home, env: {} },
      { waitMs: 2000 * k },
    );
    const lightParent = await runner.submit(
      ctxB,
      { owner: 'script:light-parent', cmd: ['sleep', '60'], cwd: ctxB.home, light: true, env: {} },
      { waitMs: 2000 * k },
    );
    const childOfLight = await runner.submit(
      ctxB,
      { owner: 'agy:child-of-light', cmd: ['sleep', '60'], cwd: ctxB.home, env: { KEYFLIP_JOB_ID: lightParent.id } },
      { waitMs: 100 * k },
    );
    assert.strictEqual(childOfLight.state, 'waiting');
    assert.strictEqual(runner.slotsSummary(ctxB).used, 1);

    fakeB.exitPid(blocker.pid, 0);
    await until(
      () => runner.readJob(ctxB, childOfLight.id).state === 'running',
      2000,
      'child of light parent starts after blocker exits',
    );
    assert.strictEqual(runner.slotsSummary(ctxB).used, 1);
    assert.strictEqual(runner.readJob(ctxB, lightParent.id).light, true);
    assert.strictEqual(runner.readJob(ctxB, lightParent.id).lightBy, null);
  } finally {
    acB.abort();
    await srvB;
  }
});

test('FAB-3897 R2.3/R2.4: drainQueue tracks used delta in O(1) without O(K*N) reads and uses a bounded extra pass', async function () {
  const k = slow();

  // (a) N=20 already-running jobs, K=8 queued jobs in one drain pass -> linear jobs/ reads, exact used count.
  const ctxA = makeCtx();
  config.set(ctxA, 'runner.maxJobs', 30);
  const nowA = Date.UTC(2026, 11, 11, 19, 30, 0);
  const seeded = [];
  const psRows = [];
  for (let i = 0; i < 20; i++) {
    const pid = 57100 + i;
    seeded.push(fakeJob(ctxA, { pid: pid, pgid: pid, startedAtMs: nowA - 60000 }));
    psRows.push({ pid: pid, ppid: 1, pgid: pid, etime: '01:00', ageSec: 60, command: 'sleep' });
  }
  const targetParent = seeded[0];
  const fakeA = makeFakeSpawn();
  let onEvent = null;
  const fakeWatch = function (_dir, cb) {
    onEvent = cb;
    return { close() {} };
  };
  const acA = new AbortController();
  const srvA = runner.serve(ctxA, {
    pollMs: 60000,
    slowEveryMs: 60000,
    idleSampleEveryMs: 60000,
    handleSignals: false,
    signal: acA.signal,
    spawn: fakeA.spawn,
    watch: fakeWatch,
    deps: {
      nowMs: () => nowA,
      pidAlive: () => true,
      groupAlive: () => true,
      ps: psRows,
    },
  });

  const origReadFileSync = fs.readFileSync;
  const jobsPath = path.resolve(runner.runnerDir(ctxA), 'jobs');
  let jobsFileReads = 0;
  try {
    await until(() => typeof onEvent === 'function', 2000, 'watch registered');
    await sleep(40 * k);

    for (let j = 0; j < 7; j++) {
      await runner.submit(
        ctxA,
        { owner: 'script:batch-' + j, cmd: ['sleep', '60'], cwd: ctxA.home, env: {} },
        { detach: true, assumeRunner: process.pid, nowMs: nowA + j, deps: { ps: [] } },
      );
    }
    await runner.submit(
      ctxA,
      { owner: 'agy:batch-child', cmd: ['sleep', '60'], cwd: ctxA.home, env: { KEYFLIP_JOB_ID: targetParent.id } },
      { detach: true, assumeRunner: process.pid, nowMs: nowA + 10, deps: { ps: [] } },
    );

    fs.readFileSync = function (p, ...rest) {
      if (path.dirname(path.resolve(String(p))) === jobsPath) jobsFileReads++;
      return origReadFileSync.call(this, p, ...rest);
    };
    onEvent('rename', 'batch');
    await until(
      () => fakeA.spawned.length === 8 && runner.readJob(ctxA, targetParent.id).lightBy === 'child',
      2000,
      'all 8 queued jobs started in one drain',
    );
    fs.readFileSync = origReadFileSync;

    assert.strictEqual(runner.slotsSummary(ctxA).used, 27, '20 seeded + 7 normal + 1 child - 1 demoted parent = 27');
    assert.ok(jobsFileReads < 80, 'expected linear O(N + K) jobs reads, got ' + jobsFileReads);
  } finally {
    fs.readFileSync = origReadFileSync;
    acA.abort();
    await srvA;
  }

  // (b) Bounded extra pass: light child demotes heavy parent and starts waiting job in one drain invocation.
  const ctxB = makeCtx();
  config.set(ctxB, 'runner.maxJobs', 1);
  const fakeB = makeFakeSpawn();
  let onEventB = null;
  const fakeWatchB = function (_dir, cb) {
    onEventB = cb;
    return { close() {} };
  };
  const acB = new AbortController();
  const srvB = runner.serve(ctxB, {
    pollMs: 60000,
    slowEveryMs: 60000,
    idleSampleEveryMs: 60000,
    handleSignals: false,
    signal: acB.signal,
    spawn: fakeB.spawn,
    watch: fakeWatchB,
  });
  try {
    await until(() => typeof onEventB === 'function', 2000, 'watchB registered');
    const p = await runner.submit(
      ctxB,
      { owner: 'script:p', cmd: ['sleep', '60'], cwd: ctxB.home, env: {} },
      { detach: true, assumeRunner: process.pid, deps: { ps: [] } },
    );
    onEventB('rename', p.id);
    await until(() => runner.readJob(ctxB, p.id).state === 'running', 2000, 'parent running');

    const waiter = await runner.submit(
      ctxB,
      { owner: 'script:waiter', cmd: ['sleep', '60'], cwd: ctxB.home, env: {} },
      { detach: true, assumeRunner: process.pid, deps: { ps: [] } },
    );
    onEventB('rename', waiter.id);
    await until(() => runner.readJob(ctxB, waiter.id).state === 'waiting', 2000, 'waiter waiting');

    const lightChild = await runner.submit(
      ctxB,
      { owner: 'agy:lc', cmd: ['sleep', '60'], cwd: ctxB.home, light: true, env: { KEYFLIP_JOB_ID: p.id } },
      { detach: true, assumeRunner: process.pid, deps: { ps: [] } },
    );
    onEventB('rename', lightChild.id);
    await until(
      () => runner.readJob(ctxB, p.id).lightBy === 'child' && runner.readJob(ctxB, waiter.id).state === 'running',
      2000,
      'bounded extra pass starts waiter immediately after light child demotes parent',
    );
    assert.strictEqual(runner.slotsSummary(ctxB).used, 1);
  } finally {
    acB.abort();
    await srvB;
  }
});

test('FAB-3897 R2.5: startup adoption with dead and live child of light(child) parent writes no spurious job.unlight', async function () {
  const ctx = makeCtx();
  const nowMs = Date.UTC(2026, 11, 11, 19, 45, 0);
  const startedAtMs = nowMs - 60000;
  const parentId = 'j-20261211-190000-000001';
  const deadChildId = 'j-20261211-190000-000002';
  const liveChildId = 'j-20261211-190000-000003';

  const writeSeed = (id, extra) => {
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
        startedAt: new Date(startedAtMs).toISOString(),
        startedAtMs: startedAtMs,
        exitCode: null,
        signal: null,
      },
      extra,
    );
    const file = runner.jobFile(ctx, id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(rec));
  };

  writeSeed(parentId, { pid: 59201, pgid: 59201, light: true, lightBy: 'child' });
  writeSeed(deadChildId, { pid: 59202, pgid: 59202, parentJob: parentId });
  writeSeed(liveChildId, { pid: 59203, pgid: 59203, parentJob: parentId });

  const livePids = { 59201: true, 59203: true };
  const ac = new AbortController();
  const srv = runner.serve(ctx, {
    pollMs: 25,
    handleSignals: false,
    signal: ac.signal,
    deps: {
      nowMs: () => nowMs,
      pidAlive: (pid) => !!livePids[pid],
      groupAlive: (pgid) => !!livePids[pgid],
      ps: [
        { pid: 59201, ppid: 1, pgid: 59201, etime: '01:00', ageSec: 60, command: 'sleep' },
        { pid: 59203, ppid: 1, pgid: 59203, etime: '01:00', ageSec: 60, command: 'sleep' },
      ],
    },
  });
  try {
    await until(
      () => runner.readJob(ctx, deadChildId).state === 'lost' && runner.readJob(ctx, liveChildId).state === 'running',
      2000,
      'startup adoption finished',
    );
    const parent = runner.readJob(ctx, parentId);
    assert.strictEqual(parent.light, true);
    assert.strictEqual(parent.lightBy, 'child');
    assert.strictEqual(ledger.query(ctx, { job: parentId, kind: 'job.unlight' }).length, 0);
    assert.strictEqual(ledger.query(ctx, { job: parentId, kind: 'job.light' }).length, 0);
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-3897 H1: childFromIdle, onlyIfChildLight, and child+heavy-wait handoff', function () {
  const ctx = makeCtx();
  // 1) idle-demoted parent with a running child transitions to lightBy=child (clearing flags.idle-light)
  // and becomes counted again when the child ends.
  const idleParent = fakeJob(ctx, {
    pid: 59301,
    pgid: 59301,
    light: true,
    lightBy: 'idle',
    flags: { 'idle-light': '2026-12-11T12:00:00.000Z' },
  });
  const child = fakeJob(ctx, { pid: 59302, pgid: 59302, parentJob: idleParent.id });
  runner.reconcileChildLight(ctx, [idleParent.id, child.id], {});
  const promoted = runner.readJob(ctx, idleParent.id);
  assert.strictEqual(promoted.light, true);
  assert.strictEqual(promoted.lightBy, 'child');
  assert.strictEqual(promoted.flags && promoted.flags['idle-light'], undefined);

  runner.reconcileChildLight(ctx, [idleParent.id], { endedChildOf: { [idleParent.id]: child.id } });
  const afterChild = runner.readJob(ctx, idleParent.id);
  assert.strictEqual(afterChild.light, false);
  assert.strictEqual(afterChild.lightBy, null);

  // 2) onlyIfChildLight never unlights a manual or idle parent when no child runs.
  const manualParent = fakeJob(ctx, { pid: 59303, pgid: 59303, light: true, lightBy: 'manual' });
  const pureIdle = fakeJob(ctx, {
    pid: 59304,
    pgid: 59304,
    light: true,
    lightBy: 'idle',
    flags: { 'idle-light': '2026-12-11T12:00:00.000Z' },
  });
  runner.reconcileChildLight(ctx, [manualParent.id, pureIdle.id], {});
  assert.strictEqual(runner.readJob(ctx, manualParent.id).light, true);
  assert.strictEqual(runner.readJob(ctx, manualParent.id).lightBy, 'manual');
  assert.strictEqual(runner.readJob(ctx, pureIdle.id).light, true);
  assert.strictEqual(runner.readJob(ctx, pureIdle.id).lightBy, 'idle');

  // 3) child-light parent that entered heavy-wait hands off to lightBy=heavy-wait when child exits,
  // and returns to counted on heavy-wait leave.
  const hwParent = fakeJob(ctx, { pid: 59305, pgid: 59305, light: true, lightBy: 'child' });
  runner.heavyWait(ctx, hwParent.id, true, 79001);
  runner.reconcileChildLight(ctx, [hwParent.id], {});
  const handed = runner.readJob(ctx, hwParent.id);
  assert.strictEqual(handed.light, true);
  assert.strictEqual(handed.lightBy, 'heavy-wait');
  assert.strictEqual(ledger.query(ctx, { job: hwParent.id, kind: 'job.unlight' }).length, 0);

  runner.heavyWait(ctx, hwParent.id, false, 79001);
  const done = runner.readJob(ctx, hwParent.id);
  assert.strictEqual(done.light, false);
  assert.strictEqual(done.lightBy, null);
});
