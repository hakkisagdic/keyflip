// Auto-stopping idle owner-gone runner jobs (FAB-3844; log-tick and stalled-log cases FAB-3892).
// All checks use temp config dirs and injected deps (nowMs, ps/run, fs, pidAlive, groupAlive, kill, notifySend);
// zero real processes are started or signalled.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx, slow } from './helpers.js';
import * as runner from '../src/runner.js';
import * as runnercli from '../src/runnercli.js';
import * as ledger from '../src/ledger.js';
import * as config from '../src/config.js';

let seq = 0;
function fakeJob(ctx, fields) {
  const id =
    'j-20261211-120000-' +
    String(100000 + seq++)
      .slice(-6)
      .replace(/\d/g, (d) => 'abcdef0123'[d]);
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  const rec = Object.assign(
    {
      version: 1,
      id: id,
      owner: 'claude:orphan',
      tool: 'claude',
      ownerName: 'orphan',
      label: null,
      cmd: ['node', 'worker.js'],
      cwd: ctx.home,
      log: null,
      critical: false,
      criticalLock: null,
      criticalSelf: false,
      state: 'running',
      pid: 50000 + seq,
      pgid: 50000 + seq,
      startedAt: new Date(now).toISOString(),
      startedAtMs: now,
      maxRunMs: 12 * 3600 * 1000,
      exitCode: null,
      signal: null,
    },
    fields,
  );
  fs.mkdirSync(path.join(runner.runnerDir(ctx), 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(runner.runnerDir(ctx), 'jobs', id + '.json'), JSON.stringify(rec));
  return rec;
}

function makeLogStatFs(logStateByPath) {
  return {
    realpathSync: (p) => p,
    statSync: (p) => {
      const entry = logStateByPath[p];
      if (!entry) {
        const err = new Error('ENOENT: ' + p);
        // @ts-ignore
        err.code = 'ENOENT';
        throw err;
      }
      if (entry instanceof Error) throw entry;
      return { size: entry.size, mtimeMs: entry.mtimeMs };
    },
  };
}

function makeDynamicPs(jobs, getNowMs, getCpuRows) {
  return function (args) {
    if (Array.isArray(args) && args.indexOf('pid=,pgid=,time=') !== -1) {
      const rows = getCpuRows();
      if (rows instanceof Error) throw rows;
      return rows;
    }
    const nowMs = getNowMs();
    return jobs.map((j) => ({
      pid: j.pid,
      ppid: 1,
      pgid: j.pgid,
      etime: '00:00',
      ageSec: Math.max(0, Math.round((nowMs - j.startedAtMs) / 1000)),
      command: 'node worker.js',
    }));
  };
}

function runIo() {
  const out = { printed: [], json: null, failed: null };
  return {
    out: out,
    io: {
      JSON_MODE: false,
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

function fmtLocalHHMM(iso) {
  const d = new Date(iso);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

test('config: runner.orphanIdleMin and runner.orphanGraceMin defaults, bounds, tampered fallback, and RUN_USAGE', function () {
  const ctx = makeCtx();
  const cpath = config.configPath(ctx);

  assert.strictEqual(config.get(ctx, 'runner.orphanIdleMin'), 120);
  assert.strictEqual(config.set(ctx, 'runner.orphanIdleMin', 0), 0);
  assert.strictEqual(config.set(ctx, 'runner.orphanIdleMin', '60'), 60);
  assert.strictEqual(config.get(ctx, 'runner.orphanIdleMin'), 60);
  assert.strictEqual(config.set(ctx, 'runner.orphanIdleMin', 10080), 10080);
  for (const bad of [-1, 10081, '1.5', 'abc', null, undefined]) {
    assert.throws(() => config.set(ctx, 'runner.orphanIdleMin', bad));
  }
  fs.writeFileSync(cpath, JSON.stringify({ 'runner.orphanIdleMin': -5 }));
  assert.strictEqual(config.get(ctx, 'runner.orphanIdleMin'), 120);
  fs.writeFileSync(cpath, JSON.stringify({ 'runner.orphanIdleMin': 20000 }));
  assert.strictEqual(config.get(ctx, 'runner.orphanIdleMin'), 120);

  assert.strictEqual(config.get(ctx, 'runner.orphanGraceMin'), 10);
  assert.strictEqual(config.set(ctx, 'runner.orphanGraceMin', 1), 1);
  assert.strictEqual(config.set(ctx, 'runner.orphanGraceMin', '15'), 15);
  assert.strictEqual(config.get(ctx, 'runner.orphanGraceMin'), 15);
  assert.strictEqual(config.set(ctx, 'runner.orphanGraceMin', 240), 240);
  for (const bad of [0, -1, 241, '1.5', 'abc', null, undefined]) {
    assert.throws(() => config.set(ctx, 'runner.orphanGraceMin', bad));
  }
  fs.writeFileSync(cpath, JSON.stringify({ 'runner.orphanGraceMin': 0 }));
  assert.strictEqual(config.get(ctx, 'runner.orphanGraceMin'), 10);
  fs.writeFileSync(cpath, JSON.stringify({ 'runner.orphanGraceMin': 999 }));
  assert.strictEqual(config.get(ctx, 'runner.orphanGraceMin'), 10);

  const desc = config.describe();
  assert.ok(desc['runner.orphanIdleMin'] && desc['runner.orphanIdleMin'].help.length > 0);
  assert.ok(desc['runner.orphanGraceMin'] && desc['runner.orphanGraceMin'].help.length > 0);
  assert.match(runnercli.RUN_USAGE, /runner\.orphanIdleMin/);
  assert.match(runnercli.RUN_USAGE, /runner\.orphanGraceMin/);
});

test('CPU time parsing (cpuTimeSec) and per-pgid aggregation (parsePsCpu)', function () {
  assert.ok(Math.abs(runner.cpuTimeSec('0:00.12') - 0.12) < 1e-6);
  assert.ok(Math.abs(runner.cpuTimeSec('0:04.99') - 4.99) < 1e-6);
  assert.ok(Math.abs(runner.cpuTimeSec('12:34.56') - (12 * 60 + 34.56)) < 1e-6);
  assert.strictEqual(runner.cpuTimeSec('00:00:05'), 5);
  assert.strictEqual(runner.cpuTimeSec('01:02:03'), 3723);
  assert.strictEqual(runner.cpuTimeSec('1-02:03:04'), 93784);
  assert.strictEqual(runner.cpuTimeSec('bogus'), null);

  const map = runner.parsePsCpu(['  101   101   0:01.50', '  102   101   0:02.25', '  201   201  00:00:08'].join('\n'));
  assert.ok(map);
  assert.ok(Math.abs(map[101] - 3.75) < 1e-6);
  assert.strictEqual(map[201], 8);
  assert.strictEqual(runner.parsePsCpu(''), null);
});

test('Case 1 (stop): owner-gone idle 121 min with <5s CPU notifies, sets orphanStopAt, stops after grace, and shares one ps call', async function () {
  const ctx = makeCtx();
  const M = 60 * 1000;
  const tStart = Date.UTC(2026, 11, 11, 10, 0, 0);
  let nowMs = tStart + 121 * M;
  const log1 = path.join(ctx.configDir, 'runner', 'logs', 'job1.log');
  const log2 = path.join(ctx.configDir, 'runner', 'logs', 'job2.log');

  const job1 = fakeJob(ctx, {
    owner: 'claude:idle-one',
    pid: 51001,
    pgid: 51001,
    log: log1,
    startedAtMs: tStart,
    startedAt: new Date(tStart).toISOString(),
    flags: { 'owner-gone': new Date(tStart + 5 * M).toISOString() },
  });
  const job2 = fakeJob(ctx, {
    owner: 'claude:idle-two',
    pid: 51002,
    pgid: 51002,
    log: log2,
    startedAtMs: tStart,
    startedAt: new Date(tStart).toISOString(),
    flags: { 'owner-gone': new Date(tStart + 5 * M).toISOString() },
  });

  const logs = {
    [log1]: { size: 120, mtimeMs: tStart },
    [log2]: { size: 200, mtimeMs: tStart },
  };

  let job1Alive = true;
  let job2Alive = true;
  let cpuPsCalls = 0;
  const kills = [];
  const notifies = [];
  const k = slow();

  const basePs = makeDynamicPs(
    [job1, job2],
    () => nowMs,
    () => {
      cpuPsCalls++;
      return '  51001  51001  0:00.20\n  51002  51002  0:01.00\n';
    },
  );
  const deps = {
    nowMs: () => nowMs,
    fs: makeLogStatFs(logs),
    ps: basePs,
    pidAlive: (pid) => (pid === 51001 ? job1Alive : pid === 51002 ? job2Alive : false),
    groupAlive: (pgid) => (pgid === 51001 ? job1Alive : pgid === 51002 ? job2Alive : false),
    kill: (target, sig) => {
      kills.push([target, sig]);
      if (target === -51001 && sig === 'SIGTERM') job1Alive = false;
      if (target === -51002 && sig === 'SIGTERM') job2Alive = false;
    },
    graceMs: 10 * k,
    notifySend: async (_c, ev, payload) => {
      notifies.push({ ev: ev, payload: payload });
      return { sent: true };
    },
  };

  const state = { lastChecked: {}, lastOwnerEtime: {} };

  // Check 1 at t0: schedules orphanStopAt = t0 + 10m, notifies once per job, no stop, single ps CPU call.
  const t0 = nowMs;
  await runner.checkFlags(ctx, state, { deps: deps });
  assert.strictEqual(cpuPsCalls, 1, 'one ps CPU call per checkFlags pass across multiple owner-gone jobs');
  assert.deepStrictEqual(kills, [], 'no stop on first idle check');

  const after1 = runner.readJob(ctx, job1.id);
  assert.strictEqual(after1.state, 'running');
  assert.strictEqual(after1.orphanIdleSince, new Date(t0).toISOString());
  assert.strictEqual(after1.orphanStopAt, new Date(t0 + 10 * M).toISOString());

  const j1Notifies1 = notifies.filter((n) => n.payload.id === job1.id);
  assert.strictEqual(j1Notifies1.length, 1);
  assert.strictEqual(j1Notifies1[0].ev, 'runner');
  assert.match(j1Notifies1[0].payload.message, /10\s*min/);

  const j1Events1 = ledger.query(ctx, { job: job1.id });
  assert.strictEqual(j1Events1.filter((e) => e.kind === 'job.orphan-idle').length, 1);
  const idleEv = j1Events1.find((e) => e.kind === 'job.orphan-idle');
  assert.strictEqual(idleEv.job_id, job1.id);
  assert.strictEqual(idleEv.owner, job1.owner);
  assert.match(idleEv.reason, /121m/);

  // Intermediate check at t0 + 5m: still before orphanStopAt -> no stop, no extra notice/event.
  nowMs = t0 + 5 * M;
  await runner.checkFlags(ctx, state, { deps: deps });
  assert.deepStrictEqual(kills, []);
  assert.strictEqual(notifies.filter((n) => n.payload.id === job1.id).length, 1);
  assert.strictEqual(ledger.query(ctx, { job: job1.id, kind: 'job.orphan-idle' }).length, 1);

  // Check at t0 + 10m: at orphanStopAt -> stops both jobs with stopReason orphan-idle.
  nowMs = t0 + 10 * M;
  await runner.checkFlags(ctx, state, { deps: deps });
  assert.deepStrictEqual(kills, [
    [-51001, 'SIGTERM'],
    [-51002, 'SIGTERM'],
  ]);

  const afterStop = runner.readJob(ctx, job1.id);
  assert.strictEqual(afterStop.state, 'exited');
  assert.strictEqual(afterStop.stopReason, 'orphan-idle');
  assert.strictEqual(afterStop.stopRequested.by, 'runner');
  assert.strictEqual(afterStop.signal, 'SIGTERM');
  assert.ok(afterStop.endedAt);

  const j1Notifies2 = notifies.filter((n) => n.payload.id === job1.id);
  assert.strictEqual(j1Notifies2.length, 2, 'two notifications total (idle warning + stop)');
  assert.strictEqual(j1Notifies2[1].payload.reason, 'orphan-stop');
  assert.strictEqual(j1Notifies2[1].payload.stopped, true);

  const kinds = ledger.query(ctx, { job: job1.id }).map((e) => e.kind);
  const idleIdx = kinds.indexOf('job.orphan-idle');
  const stopIdx = kinds.indexOf('job.orphan-stop');
  assert.ok(idleIdx !== -1 && stopIdx > idleIdx, 'ledger has job.orphan-idle then job.orphan-stop: ' + kinds.join(','));
});

test('Case 2 (busy): owner-gone whose log grows across checks is never stopped, warns once, writes job.orphan-busy once', async function () {
  const ctx = makeCtx();
  const M = 60 * 1000;
  const tStart = Date.UTC(2026, 11, 11, 10, 0, 0);
  let nowMs = tStart + 10 * M;
  const logFile = path.join(ctx.configDir, 'runner', 'logs', 'busy.log');

  const job = fakeJob(ctx, {
    owner: 'claude:busy',
    pid: 52001,
    pgid: 52001,
    log: logFile,
    startedAtMs: tStart,
    startedAt: new Date(tStart).toISOString(),
    flags: { 'owner-gone': new Date(tStart + 5 * M).toISOString() },
  });

  const logs = { [logFile]: { size: 100, mtimeMs: tStart + 5 * M } };
  const kills = [];
  const notifies = [];
  const deps = {
    nowMs: () => nowMs,
    fs: makeLogStatFs(logs),
    ps: makeDynamicPs(
      [job],
      () => nowMs,
      () => '  52001  52001  0:01.00\n',
    ),
    pidAlive: () => true,
    groupAlive: () => true,
    kill: (t, s) => kills.push([t, s]),
    notifySend: async (_c, ev, payload) => {
      notifies.push({ ev: ev, payload: payload });
      return { sent: true };
    },
  };

  const state = { lastChecked: {}, lastOwnerEtime: {} };
  await runner.checkFlags(ctx, state, { deps: deps });

  for (let step = 1; step <= 4; step++) {
    nowMs += 40 * M;
    logs[logFile].size += 50;
    logs[logFile].mtimeMs = nowMs - 1000;
    await runner.checkFlags(ctx, state, { deps: deps });
  }

  const after = runner.readJob(ctx, job.id);
  assert.strictEqual(after.state, 'running');
  assert.ok(after.flags['owner-gone']);
  assert.ok(!after.orphanStopAt);
  assert.ok(!after.orphanIdleSince);
  assert.deepStrictEqual(kills, []);
  assert.strictEqual(notifies.length, 1, 'exactly one warning notification across checks');
  assert.strictEqual(notifies[0].payload.reason, 'orphan-busy');
  assert.strictEqual(notifies[0].payload.stopped, false);
  assert.strictEqual(ledger.query(ctx, { job: job.id, kind: 'job.orphan-busy' }).length, 1);
});

test('Case 3 (recovers): log growth, CPU burst, or critical enter before orphanStopAt clears fields and writes job.orphan-active', async function () {
  const ctx = makeCtx();
  const M = 60 * 1000;
  const tStart = Date.UTC(2026, 11, 11, 10, 0, 0);
  let nowMs = tStart + 125 * M;

  const logA = path.join(ctx.configDir, 'runner', 'logs', 'rec-log.log');
  const logB = path.join(ctx.configDir, 'runner', 'logs', 'rec-cpu.log');
  const logC = path.join(ctx.configDir, 'runner', 'logs', 'rec-crit.log');

  const jobLog = fakeJob(ctx, {
    owner: 'claude:rec-log',
    pid: 53001,
    pgid: 53001,
    log: logA,
    startedAtMs: tStart,
    flags: { 'owner-gone': new Date(tStart + M).toISOString() },
  });
  const jobCpu = fakeJob(ctx, {
    owner: 'claude:rec-cpu',
    pid: 53002,
    pgid: 53002,
    log: logB,
    startedAtMs: tStart,
    flags: { 'owner-gone': new Date(tStart + M).toISOString() },
  });
  const jobCrit = fakeJob(ctx, {
    owner: 'claude:rec-crit',
    pid: 53003,
    pgid: 53003,
    log: logC,
    startedAtMs: tStart,
    flags: { 'owner-gone': new Date(tStart + M).toISOString() },
  });

  const logs = {
    [logA]: { size: 100, mtimeMs: tStart },
    [logB]: { size: 100, mtimeMs: tStart },
    [logC]: { size: 100, mtimeMs: tStart },
  };
  let cpuB = '0:01.00';
  const kills = [];
  const notifies = [];
  const deps = {
    nowMs: () => nowMs,
    fs: makeLogStatFs(logs),
    ps: makeDynamicPs(
      [jobLog, jobCpu, jobCrit],
      () => nowMs,
      () => `  53001  53001  0:00.50\n  53002  53002  ${cpuB}\n  53003  53003  0:00.50\n`,
    ),
    pidAlive: () => true,
    groupAlive: () => true,
    kill: (t, s) => kills.push([t, s]),
    notifySend: async (_c, ev, payload) => {
      notifies.push({ ev: ev, payload: payload });
      return { sent: true };
    },
  };

  const state = { lastChecked: {}, lastOwnerEtime: {} };
  await runner.checkFlags(ctx, state, { deps: deps });

  for (const j of [jobLog, jobCpu, jobCrit]) {
    const r = runner.readJob(ctx, j.id);
    assert.ok(r.orphanIdleSince, j.id + ' got orphanIdleSince');
    assert.ok(r.orphanStopAt, j.id + ' got orphanStopAt');
  }

  // Before orphanStopAt: log grows on jobLog, CPU increases >= 5s on jobCpu, critical entered on jobCrit.
  nowMs += 4 * M;
  logs[logA].size = 240;
  logs[logA].mtimeMs = nowMs;
  cpuB = '0:06.50';
  runner.critical(ctx, jobCrit.id, true);

  await runner.checkFlags(ctx, state, { deps: deps });
  // Advance past the original stopAt as well: still nothing stopped.
  nowMs += 10 * M;
  await runner.checkFlags(ctx, state, { deps: deps });

  assert.deepStrictEqual(kills, []);
  for (const j of [jobLog, jobCpu, jobCrit]) {
    const r = runner.readJob(ctx, j.id);
    assert.strictEqual(r.state, 'running');
    assert.strictEqual(r.orphanIdleSince, null, j.id + ' orphanIdleSince cleared');
    assert.strictEqual(r.orphanStopAt, null, j.id + ' orphanStopAt cleared');
    assert.strictEqual(ledger.query(ctx, { job: j.id, kind: 'job.orphan-active' }).length, 1);
    assert.strictEqual(ledger.query(ctx, { job: j.id, kind: 'job.orphan-stop' }).length, 0);
  }
});

test('silent job computing is NOT idle (multi-process group sum and window CPU delta)', async function () {
  const ctx = makeCtx();
  const M = 60 * 1000;
  const tStart = Date.UTC(2026, 11, 11, 10, 0, 0);
  let nowMs = tStart;

  const logSum = path.join(ctx.configDir, 'runner', 'logs', 'sum.log');
  const logDeltaBusy = path.join(ctx.configDir, 'runner', 'logs', 'delta-busy.log');
  const logDeltaIdle = path.join(ctx.configDir, 'runner', 'logs', 'delta-idle.log');

  const jobSum = fakeJob(ctx, {
    owner: 'claude:sum',
    pid: 54001,
    pgid: 54001,
    log: logSum,
    startedAtMs: tStart,
    flags: { 'owner-gone': new Date(tStart).toISOString() },
  });
  const jobDeltaBusy = fakeJob(ctx, {
    owner: 'claude:delta-busy',
    pid: 54002,
    pgid: 54002,
    log: logDeltaBusy,
    startedAtMs: tStart,
    flags: { 'owner-gone': new Date(tStart).toISOString() },
  });
  const jobDeltaIdle = fakeJob(ctx, {
    owner: 'claude:delta-idle',
    pid: 54003,
    pgid: 54003,
    log: logDeltaIdle,
    startedAtMs: tStart,
    flags: { 'owner-gone': new Date(tStart).toISOString() },
  });

  const logs = {
    [logSum]: { size: 10, mtimeMs: tStart },
    [logDeltaBusy]: { size: 10, mtimeMs: tStart },
    [logDeltaIdle]: { size: 10, mtimeMs: tStart },
  };
  let busySec = '0:30.00';
  let idleSec = '0:30.00';
  const kills = [];
  const notifies = [];
  const deps = {
    nowMs: () => nowMs,
    fs: makeLogStatFs(logs),
    ps: makeDynamicPs(
      [jobSum, jobDeltaBusy, jobDeltaIdle],
      () => nowMs,
      () =>
        [
          '  54001  54001  0:03.00',
          '  54011  54001  0:03.00',
          `  54002  54002  ${busySec}`,
          `  54003  54003  ${idleSec}`,
        ].join('\n'),
    ),
    pidAlive: () => true,
    groupAlive: () => true,
    kill: (t, s) => kills.push([t, s]),
    notifySend: async (_c, ev, payload) => {
      notifies.push({ ev: ev, payload: payload });
      return { sent: true };
    },
  };

  const state = { lastChecked: {}, lastOwnerEtime: {} };
  // Baseline observation at tStart for delta jobs (both have 30s cumulative CPU, log unchanged 0m so neither is idle).
  await runner.checkFlags(ctx, state, { deps: deps, ids: [jobDeltaBusy.id, jobDeltaIdle.id] });

  // Advance 121 min:
  // - jobSum has 6.00s across two PIDs in its pgid (first observation, >= 5s) -> NOT idle
  // - jobDeltaBusy gained 6.00s (30 -> 36) in window -> NOT idle
  // - jobDeltaIdle gained 2.00s (30 -> 32 < 5s) in window -> IS idle
  nowMs = tStart + 121 * M;
  busySec = '0:36.00';
  idleSec = '0:32.00';
  await runner.checkFlags(ctx, state, { deps: deps });

  assert.strictEqual(runner.readJob(ctx, jobSum.id).orphanStopAt, undefined);
  assert.strictEqual(runner.readJob(ctx, jobDeltaBusy.id).orphanStopAt, undefined);
  assert.ok(runner.readJob(ctx, jobDeltaIdle.id).orphanStopAt, 'delta < 5s over window becomes idle');
  assert.strictEqual(notifies.length, 1);
  assert.strictEqual(notifies[0].payload.id, jobDeltaIdle.id);
  assert.deepStrictEqual(kills, []);
});

test('critical section, alive owner, orphanIdleMin=0, and fs/ps errors never stop or crash', async function () {
  const ctx = makeCtx();
  const M = 60 * 1000;
  const tStart = Date.UTC(2026, 11, 11, 10, 0, 0);
  let nowMs = tStart + 200 * M;

  const logCrit = path.join(ctx.configDir, 'runner', 'logs', 'crit.log');
  const logAlive = path.join(ctx.configDir, 'runner', 'logs', 'alive.log');
  const logOff = path.join(ctx.configDir, 'runner', 'logs', 'off.log');

  const jobCrit = fakeJob(ctx, {
    owner: 'claude:crit',
    pid: 55001,
    pgid: 55001,
    log: logCrit,
    critical: true,
    startedAtMs: tStart,
    flags: { 'owner-gone': new Date(tStart).toISOString() },
  });
  const jobAlive = fakeJob(ctx, {
    owner: 'claude:alive',
    pid: 55002,
    pgid: 55002,
    ownerPid: 77001,
    ownerStartedAtMs: tStart - M,
    log: logAlive,
    startedAtMs: tStart,
  });
  const logs = {
    [logCrit]: { size: 10, mtimeMs: tStart },
    [logAlive]: { size: 10, mtimeMs: tStart },
    [logOff]: { size: 10, mtimeMs: tStart },
  };
  const notifies = [];
  const kills = [];
  const deps = {
    nowMs: () => nowMs,
    fs: makeLogStatFs(logs),
    ps: makeDynamicPs(
      [jobCrit, jobAlive],
      () => nowMs,
      () => '  55001  55001  0:00.00\n  55002  55002  0:00.00\n',
    ),
    run: (cmd, args) => {
      if (cmd === 'ps' && args.indexOf('etime=') !== -1) {
        const sec = Math.round((nowMs - (tStart - M)) / 1000);
        const hh = Math.floor(sec / 3600);
        const mm = Math.floor((sec % 3600) / 60);
        const ss = sec % 60;
        return {
          code: 0,
          stdout:
            String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0') + ':' + String(ss).padStart(2, '0') + '\n',
        };
      }
      return { code: 0, stdout: '' };
    },
    pidAlive: () => true,
    groupAlive: () => true,
    kill: (t, s) => kills.push([t, s]),
    notifySend: async (_c, ev, payload) => {
      notifies.push({ ev: ev, payload: payload });
      return { sent: true };
    },
  };

  const state = { lastChecked: {}, lastOwnerEtime: {} };
  await runner.checkFlags(ctx, state, { deps: deps });
  assert.strictEqual(notifies.length, 0);
  assert.deepStrictEqual(kills, []);
  assert.strictEqual(ledger.query(ctx, { kind: 'job.orphan-idle' }).length, 0);

  // runner.orphanIdleMin = 0 disables both idle and busy notifications/stops.
  config.set(ctx, 'runner.orphanIdleMin', 0);
  const jobOff = fakeJob(ctx, {
    owner: 'claude:off',
    pid: 55003,
    pgid: 55003,
    log: logOff,
    startedAtMs: tStart,
    flags: { 'owner-gone': new Date(tStart).toISOString() },
  });
  await runner.checkFlags(ctx, state, { deps: deps });
  nowMs += 5 * M;
  logs[logOff].size = 999;
  logs[logOff].mtimeMs = nowMs;
  await runner.checkFlags(ctx, state, { deps: deps });
  assert.strictEqual(notifies.length, 0);
  assert.strictEqual(ledger.query(ctx, { job: jobOff.id }).length, 0);

  // Re-enable and verify fs/ps errors never throw or stop.
  config.set(ctx, 'runner.orphanIdleMin', 120);
  const errDeps = {
    nowMs: () => nowMs + 200 * M,
    fs: {
      realpathSync: (p) => p,
      statSync: () => {
        throw new Error('EIO');
      },
    },
    run: () => ({ code: 1, stdout: '' }),
    pidAlive: () => true,
    kill: (t, s) => kills.push([t, s]),
    notifySend: async () => ({ sent: true }),
  };
  await runner.checkFlags(ctx, { lastChecked: {}, lastOwnerEtime: {} }, { deps: errDeps, ids: [jobOff.id] });
  assert.deepStrictEqual(kills, []);
});

test('CLI run list shows idle-stop-at=<HH:MM>, run status and --json include orphanIdleSince/orphanStopAt', async function () {
  const ctx = makeCtx();
  const idleSince = '2026-12-11T12:00:00.000Z';
  const stopAt = '2026-12-11T12:10:00.000Z';

  const jIdle = fakeJob(ctx, {
    owner: 'claude:cli-idle',
    pid: 56001,
    pgid: 56001,
    flags: { 'owner-gone': '2026-12-11T10:00:00.000Z' },
    orphanIdleSince: idleSince,
    orphanStopAt: stopAt,
  });
  const jClean = fakeJob(ctx, {
    owner: 'claude:cli-clean',
    pid: 56002,
    pgid: 56002,
  });

  const expectedHHMM = fmtLocalHHMM(stopAt);
  const listHuman = runIo();
  await runnercli.runCli(ctx, ['list'], listHuman.io);
  assert.strictEqual(listHuman.out.failed, null);
  const lineIdle = listHuman.out.printed.find((l) => l.indexOf(jIdle.id) !== -1);
  const lineClean = listHuman.out.printed.find((l) => l.indexOf(jClean.id) !== -1);
  assert.ok(lineIdle && lineIdle.indexOf('idle-stop-at=' + expectedHHMM) !== -1, 'list line: ' + lineIdle);
  assert.ok(lineClean && lineClean.indexOf('idle-stop-at=') === -1, 'clean line: ' + lineClean);

  const statusHuman = runIo();
  await runnercli.runCli(ctx, ['status', jIdle.id], statusHuman.io);
  assert.strictEqual(statusHuman.out.failed, null);
  assert.ok(statusHuman.out.printed.some((l) => l.indexOf(idleSince) !== -1));
  assert.ok(statusHuman.out.printed.some((l) => l.indexOf(stopAt) !== -1));

  const listJson = runIo();
  listJson.io.JSON_MODE = true;
  await runnercli.runCli(ctx, ['list'], listJson.io);
  const jIdleJson = listJson.out.json.jobs.find((j) => j.id === jIdle.id);
  const jCleanJson = listJson.out.json.jobs.find((j) => j.id === jClean.id);
  assert.strictEqual(jIdleJson.orphanIdleSince, idleSince);
  assert.strictEqual(jIdleJson.orphanStopAt, stopAt);
  assert.strictEqual(jCleanJson.orphanIdleSince, null);
  assert.strictEqual(jCleanJson.orphanStopAt, null);

  const statusJson = runIo();
  statusJson.io.JSON_MODE = true;
  await runnercli.runCli(ctx, ['status', jIdle.id], statusJson.io);
  assert.strictEqual(statusJson.out.json.job.orphanIdleSince, idleSince);
  assert.strictEqual(statusJson.out.json.job.orphanStopAt, stopAt);
});

test('FAB-3892 waiting: owner-gone job whose log gets a line every 10 min is not stopped for 3 h', async function () {
  const ctx = makeCtx();
  const M = 60 * 1000;
  const tStart = Date.UTC(2026, 11, 11, 10, 0, 0);
  const iso = (ms) => new Date(ms).toISOString();
  let nowMs = tStart;
  const log = path.join(ctx.configDir, 'runner', 'logs', 'wait.log');

  const job = fakeJob(ctx, {
    owner: 'script:drive-job',
    pid: 53001,
    pgid: 53001,
    log,
    startedAtMs: tStart,
    startedAt: iso(tStart),
    flags: { 'owner-gone': iso(tStart + 5 * M) },
  });

  const logs = { [log]: { size: 80, mtimeMs: tStart } };
  const kills = [];
  const deps = {
    nowMs: () => nowMs,
    fs: makeLogStatFs(logs),
    ps: makeDynamicPs(
      [job],
      () => nowMs,
      () => '  53001  53001  0:00.40\n',
    ),
    pidAlive: () => true,
    groupAlive: () => true,
    kill: (t, s) => kills.push([t, s]),
    notifySend: async () => ({ sent: true }),
  };

  const state = { lastChecked: {}, lastOwnerEtime: {} };

  for (let m = 0; m <= 180; m++) {
    nowMs = tStart + m * M;
    if (m > 0 && m % 10 === 0) {
      logs[log].size += 60;
      logs[log].mtimeMs = nowMs;
    }
    await runner.checkFlags(ctx, state, { deps: deps });
    const rec = runner.readJob(ctx, job.id);
    assert.strictEqual(rec.state, 'running', 'minute ' + m);
    assert.ok(!rec.orphanStopAt, 'minute ' + m);
  }

  assert.deepStrictEqual(kills, [], 'no kill was sent');
  assert.strictEqual(ledger.query(ctx, { job: job.id, kind: 'job.orphan-idle' }).length, 0);
  assert.strictEqual(ledger.query(ctx, { job: job.id, kind: 'job.orphan-busy' }).length, 1);
});

test('FAB-3892 stalled: owner-gone job whose log stops changing is scheduled 120 min after its last line and stopped after grace', async function () {
  const ctx = makeCtx();
  const M = 60 * 1000;
  const tStart = Date.UTC(2026, 11, 11, 10, 0, 0);
  const iso = (ms) => new Date(ms).toISOString();
  let nowMs = tStart;
  const log = path.join(ctx.configDir, 'runner', 'logs', 'stall.log');

  const job = fakeJob(ctx, {
    owner: 'script:drive-job',
    pid: 53002,
    pgid: 53002,
    log,
    startedAtMs: tStart,
    startedAt: iso(tStart),
    flags: { 'owner-gone': iso(tStart + 5 * M) },
  });

  const logs = { [log]: { size: 80, mtimeMs: tStart } };
  let alive = true;
  const kills = [];
  const notifies = [];
  const k = slow();
  const deps = {
    nowMs: () => nowMs,
    fs: makeLogStatFs(logs),
    ps: makeDynamicPs(
      [job],
      () => nowMs,
      () => '  53002  53002  0:00.40\n',
    ),
    pidAlive: () => alive,
    groupAlive: () => alive,
    kill: (t, s) => {
      kills.push([t, s]);
      if (t === -53002 && s === 'SIGTERM') alive = false;
    },
    graceMs: 10 * k,
    notifySend: async (_c, ev, payload) => {
      notifies.push({ ev: ev, payload: payload });
      return { sent: true };
    },
  };

  const state = { lastChecked: {}, lastOwnerEtime: {} };
  let firstScheduledMinute = null;

  for (let m = 0; m <= 170; m++) {
    nowMs = tStart + m * M;
    if (m > 0 && m <= 30 && m % 10 === 0) {
      logs[log].size += 60;
      logs[log].mtimeMs = nowMs;
    }
    await runner.checkFlags(ctx, state, { deps: deps });
    const rec = runner.readJob(ctx, job.id);
    if (rec.orphanStopAt && firstScheduledMinute === null) firstScheduledMinute = m;
    if (rec.state !== 'running') {
      assert.strictEqual(m, 160, 'group gets SIGTERM at the stop time (minute 160)');
      break;
    }
    if (m === 149) assert.ok(!rec.orphanStopAt, 'not scheduled at minute 149');
  }

  assert.strictEqual(firstScheduledMinute, 150, 'scheduled 120 min after the last log line (minute 30)');
  const after = runner.readJob(ctx, job.id);
  assert.strictEqual(after.orphanStopAt, iso(tStart + 160 * M));
  assert.deepStrictEqual(kills[0], [-53002, 'SIGTERM']);
  assert.strictEqual(after.state, 'exited');
  assert.strictEqual(after.stopReason, 'orphan-idle');
  const kinds = ledger.query(ctx, { job: job.id }).map((e) => e.kind);
  assert.strictEqual(kinds.filter((x) => x === 'job.orphan-idle').length, 1);
  assert.strictEqual(kinds.filter((x) => x === 'job.orphan-stop').length, 1);
  assert.ok(kinds.indexOf('job.orphan-idle') < kinds.indexOf('job.orphan-stop'));
});
