// FAB-5077: `keyflip run heavy-wait enter|leave` temporarily uncounts a running job while its waiter pid
// sleeps on an external heavy slot, freeing a `runner.maxJobs` place without restarting the job.
import { test } from 'node:test';
import assert from 'node:assert';
import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx, slow } from './helpers.js';
import * as runner from '../src/runner.js';
import * as runnercli from '../src/runnercli.js';
import * as ledger from '../src/ledger.js';
import * as config from '../src/config.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');

function sleep(ms) {
  return new Promise(function (r) {
    setTimeout(r, ms);
  });
}

async function until(fn, ms, what) {
  const end = Date.now() + (ms || 5000) * slow();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting for ' + (what || 'condition'));
    await sleep(25);
  }
}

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

function runCliSubprocess(ctx, args, extraEnv) {
  return new Promise(function (resolve, reject) {
    const env = Object.assign(
      {},
      process.env,
      {
        HOME: ctx.home,
        KEYFLIP_CONFIG_DIR: ctx.configDir,
      },
      extraEnv || {},
    );
    const child = spawn(process.execPath, [BIN].concat(args), { env: env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

test('FAB-5077 AC1: heavy-wait enter on full maxJobs=2 frees places for an already-waiting third job and exposes heavyWaitSince', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 2);
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, {
    pollMs: 25,
    slowEveryMs: 100,
    handleSignals: false,
    signal: ac.signal,
    spawn: fake.spawn,
    deps: { pidAlive: () => true },
  });
  try {
    const j1 = await runner.submit(
      ctx,
      { owner: 'script:j1', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: 5000 },
    );
    const j2 = await runner.submit(
      ctx,
      { owner: 'script:j2', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: 5000 },
    );
    const j3 = await runner.submit(
      ctx,
      { owner: 'script:j3', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: 5000 },
    );
    assert.strictEqual(j1.state, 'running');
    assert.strictEqual(j2.state, 'running');
    assert.strictEqual(j3.state, 'waiting');
    assert.strictEqual(runner.slotsSummary(ctx).used, 2);

    // Invoke via a real separate CLI process so serve()'s slow tick / watcher picks up disk changes without
    // any in-process queueDirty shortcut.
    const r1 = await runCliSubprocess(ctx, ['run', 'heavy-wait', 'enter', j1.id, '--pid', '71001', '--json']);
    assert.strictEqual(r1.code, 0, r1.stderr);
    const p1 = JSON.parse(r1.stdout);
    assert.strictEqual(p1.result, 'light');
    assert.strictEqual(p1.job.light, true);
    assert.strictEqual(p1.job.lightBy, 'heavy-wait');

    const r2 = await runCliSubprocess(ctx, ['run', 'heavy-wait', 'enter', j2.id, '--pid', '71002', '--json']);
    assert.strictEqual(r2.code, 0, r2.stderr);

    const started3 = await until(
      () => {
        const r = runner.readJob(ctx, j3.id);
        return r && r.state === 'running' ? r : null;
      },
      3000,
      'already-waiting job j3 starts after heavy-wait enter',
    );
    assert.strictEqual(started3.state, 'running');
    assert.strictEqual(runner.slotsSummary(ctx).used, 1);

    const st1 = runner.status(ctx, j1.id, { alive: () => true });
    assert.strictEqual(st1.light, true);
    assert.strictEqual(st1.lightBy, 'heavy-wait');
    assert.ok(typeof st1.heavyWaitSince === 'string' && st1.heavyWaitSince.length > 0);

    const listJobs = runner.list(ctx, { running: true, fast: true }, { alive: () => true });
    const list1 = listJobs.find((j) => j.id === j1.id);
    const list3 = listJobs.find((j) => j.id === j3.id);
    assert.strictEqual(list1.heavyWaitSince, st1.heavyWaitSince);
    assert.strictEqual(list3.heavyWaitSince, null);

    const stOut = runIo();
    await runnercli.runCli(ctx, ['status', j1.id], stOut.io);
    assert.ok(stOut.out.printed.includes('  heavy wait since: ' + st1.heavyWaitSince));
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-5077 AC2: maxJobs=8 with all eight running jobs in heavy-wait admits a ninth counted job (used=1)', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 8);
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, {
    pollMs: 25,
    slowEveryMs: 100,
    handleSignals: false,
    signal: ac.signal,
    spawn: fake.spawn,
    deps: { pidAlive: () => true },
  });
  try {
    const waiters = [];
    for (let i = 0; i < 8; i++) {
      const job = await runner.submit(
        ctx,
        { owner: 'script:slot-' + i, cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
        { waitMs: 5000 },
      );
      assert.strictEqual(job.state, 'running');
      waiters.push(job);
    }
    assert.strictEqual(runner.slotsSummary(ctx).used, 8);
    for (let i = 0; i < waiters.length; i++) {
      const res = runner.heavyWait(ctx, waiters[i].id, true, 72000 + i);
      assert.strictEqual(res.result, 'light');
    }
    assert.strictEqual(runner.slotsSummary(ctx).used, 0);

    const ninth = await runner.submit(
      ctx,
      { owner: 'script:ninth', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: 5000 },
    );
    assert.strictEqual(ninth.state, 'running');
    assert.strictEqual(runner.slotsSummary(ctx).used, 1);
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-5077 AC3: heavy-wait leave restores counted class even above maxJobs without restarting pid and writes one ledger event per change', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, {
    pollMs: 25,
    slowEveryMs: 100,
    handleSignals: false,
    signal: ac.signal,
    spawn: fake.spawn,
    deps: { pidAlive: () => true },
  });
  try {
    const j1 = await runner.submit(
      ctx,
      { owner: 'script:j1', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: 5000 },
    );
    const originalPid = j1.pid;
    const enterRes = runner.heavyWait(ctx, j1.id, true, 73001);
    assert.strictEqual(enterRes.result, 'light');

    const j2 = await runner.submit(
      ctx,
      { owner: 'script:j2', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: 5000 },
    );
    assert.strictEqual(j2.state, 'running');
    assert.strictEqual(runner.slotsSummary(ctx).used, 1);

    const leaveRes = runner.heavyWait(ctx, j1.id, false, 73001);
    assert.strictEqual(leaveRes.result, 'counted');
    assert.strictEqual(leaveRes.record.light, false);
    assert.strictEqual(leaveRes.record.lightBy, null);
    assert.strictEqual(leaveRes.record.heavyWaits, undefined);
    assert.strictEqual(leaveRes.record.pid, originalPid);
    assert.strictEqual(runner.slotsSummary(ctx).used, 2);
    assert.strictEqual(runner.status(ctx, j1.id, { alive: () => true }).heavyWaitSince, null);

    const events = ledger.query(ctx, { job: j1.id, kind: 'job.class' });
    assert.strictEqual(events.length, 2);
    assert.strictEqual(events[0].result, 'light');
    assert.strictEqual(events[0].reason, 'heavy-wait');
    assert.strictEqual(events[1].result, 'counted');
    assert.strictEqual(events[1].reason, 'heavy-wait');
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-5077 AC4: explicit --light, lightPatterns, and nested parentJob jobs stay unchanged with no job.class events', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.lightPatterns', 'first:sleep');
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, {
    pollMs: 25,
    slowEveryMs: 100,
    handleSignals: false,
    signal: ac.signal,
    spawn: fake.spawn,
    deps: { pidAlive: () => true },
  });
  try {
    const explicitLight = await runner.submit(
      ctx,
      { owner: 'script:lit', cmd: ['node', '-e', '1'], cwd: ctx.home, light: true, env: {} },
      { waitMs: 5000 },
    );
    assert.strictEqual(explicitLight.light, true);
    assert.strictEqual(explicitLight.lightBy, null);

    const patLight = await runner.submit(
      ctx,
      { owner: 'script:pat', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: 5000 },
    );
    assert.strictEqual(patLight.light, true);
    assert.strictEqual(patLight.lightBy, 'pattern:first:sleep');

    const nested = await runner.submit(
      ctx,
      {
        owner: 'script:child',
        cmd: ['node', '-e', '2'],
        cwd: ctx.home,
        env: { KEYFLIP_JOB_ID: explicitLight.id },
      },
      { waitMs: 5000 },
    );
    assert.strictEqual(nested.parentJob, explicitLight.id);
    assert.strictEqual(nested.light, false);
    assert.strictEqual(nested.lightBy, null);

    for (const testCase of [
      { rec: explicitLight, expectedLight: true, expectedBy: null },
      { rec: patLight, expectedLight: true, expectedBy: 'pattern:first:sleep' },
      { rec: nested, expectedLight: false, expectedBy: null },
    ]) {
      const e = runner.heavyWait(ctx, testCase.rec.id, true, 74001);
      assert.strictEqual(e.result, 'unchanged');
      assert.strictEqual(e.record.light, testCase.expectedLight);
      assert.strictEqual(e.record.lightBy, testCase.expectedBy);
      assert.ok(e.record.heavyWaits && e.record.heavyWaits['74001']);

      const l = runner.heavyWait(ctx, testCase.rec.id, false, 74001);
      assert.strictEqual(l.result, 'unchanged');
      assert.strictEqual(l.record.light, testCase.expectedLight);
      assert.strictEqual(l.record.lightBy, testCase.expectedBy);
      assert.strictEqual(l.record.heavyWaits, undefined);
      assert.strictEqual(ledger.query(ctx, { job: testCase.rec.id, kind: 'job.class' }).length, 0);
    }
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-5077 AC5: watchHeavyWaits cleans dead pids, keeps EPERM/unknown pids waiting, and survives concurrent job exit', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 4);
  const fake = makeFakeSpawn();
  const pidState = new Map([
    [75001, true],
    [75002, 'eperm'],
    [75003, undefined],
    [75004, true],
    [75005, true],
  ]);
  const ac = new AbortController();
  const srv = runner.serve(ctx, {
    pollMs: 25,
    slowEveryMs: 80,
    handleSignals: false,
    signal: ac.signal,
    spawn: fake.spawn,
    deps: {
      pidAlive: function (pid) {
        const s = pidState.get(Number(pid));
        if (s === 'eperm') {
          const err = new Error('operation not permitted');
          err.code = 'EPERM';
          throw err;
        }
        return s;
      },
    },
  });
  try {
    const jDead = await runner.submit(
      ctx,
      { owner: 'script:dead', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: 5000 },
    );
    const jEperm = await runner.submit(
      ctx,
      { owner: 'script:eperm', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: 5000 },
    );
    const jUnknown = await runner.submit(
      ctx,
      { owner: 'script:unknown', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: 5000 },
    );
    const jExitRace = await runner.submit(
      ctx,
      { owner: 'script:race', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: 5000 },
    );

    runner.heavyWait(ctx, jDead.id, true, 75001);
    runner.heavyWait(ctx, jEperm.id, true, 75002);
    runner.heavyWait(ctx, jUnknown.id, true, 75003);
    runner.heavyWait(ctx, jExitRace.id, true, 75004);
    runner.heavyWait(ctx, jExitRace.id, true, 75005);

    // jExitRace exits with open waits while jDead's waiter dies.
    fake.exitPid(jExitRace.pid, 0);
    await until(() => runner.readJob(ctx, jExitRace.id).state === 'exited', 3000, 'jExitRace exited');
    assert.strictEqual(runner.readJob(ctx, jExitRace.id).heavyWaits, undefined);
    assert.strictEqual(runner.status(ctx, jExitRace.id, { alive: () => false }).heavyWaitSince, null);

    pidState.set(75001, false);
    const counted = await until(
      () => {
        const r = runner.readJob(ctx, jDead.id);
        return r && !r.light ? r : null;
      },
      3000,
      'dead waiter cleaned up on slow tick',
    );
    assert.strictEqual(counted.light, false);
    assert.strictEqual(counted.lightBy, null);
    assert.strictEqual(counted.heavyWaits, undefined);

    const deadEvents = ledger.query(ctx, { job: jDead.id, kind: 'job.class' });
    assert.strictEqual(deadEvents.length, 2);
    assert.strictEqual(deadEvents[1].result, 'counted');
    assert.strictEqual(deadEvents[1].reason, 'heavy-wait');

    // Give two more slow ticks to prove EPERM (throws) and unknown (undefined) waiters remain waiting.
    await sleep(220 * slow());
    assert.strictEqual(runner.readJob(ctx, jEperm.id).light, true);
    assert.ok(runner.readJob(ctx, jEperm.id).heavyWaits['75002']);
    assert.strictEqual(runner.readJob(ctx, jUnknown.id).light, true);
    assert.ok(runner.readJob(ctx, jUnknown.id).heavyWaits['75003']);
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-5077 AC6: two waits keep job light until second leaves, duplicate enter keeps oldest timestamp, and parallel CLI enters both land', async function () {
  const ctx = makeCtx();
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, {
    pollMs: 25,
    slowEveryMs: 200,
    handleSignals: false,
    signal: ac.signal,
    spawn: fake.spawn,
    deps: { pidAlive: () => true },
  });
  try {
    const job = await runner.submit(
      ctx,
      { owner: 'script:two', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: 5000 },
    );
    const t1 = Date.UTC(2026, 11, 15, 10, 0, 0);
    const t2 = Date.UTC(2026, 11, 15, 10, 1, 0);
    const t3 = Date.UTC(2026, 11, 15, 10, 2, 0);

    const e1 = runner.heavyWait(ctx, job.id, true, 76001, { nowMs: t1 });
    assert.strictEqual(e1.result, 'light');
    // Duplicate enter with same pid keeps t1 and writes no second ledger event.
    const dup = runner.heavyWait(ctx, job.id, true, 76001, { nowMs: t3 });
    assert.strictEqual(dup.result, 'unchanged');
    assert.strictEqual(dup.record.heavyWaits['76001'], new Date(t1).toISOString());

    const e2 = runner.heavyWait(ctx, job.id, true, 76002, { nowMs: t2 });
    assert.strictEqual(e2.result, 'unchanged');
    assert.strictEqual(runner.status(ctx, job.id, { alive: () => true }).heavyWaitSince, new Date(t1).toISOString());

    const l1 = runner.heavyWait(ctx, job.id, false, 76001, { nowMs: t3 });
    assert.strictEqual(l1.result, 'unchanged');
    assert.strictEqual(l1.record.light, true);
    assert.strictEqual(l1.record.lightBy, 'heavy-wait');
    assert.strictEqual(runner.status(ctx, job.id, { alive: () => true }).heavyWaitSince, new Date(t2).toISOString());

    const l2 = runner.heavyWait(ctx, job.id, false, 76002, { nowMs: t3 });
    assert.strictEqual(l2.result, 'counted');
    assert.strictEqual(l2.record.light, false);
    assert.strictEqual(l2.record.lightBy, null);
    assert.strictEqual(l2.record.heavyWaits, undefined);
    assert.strictEqual(ledger.query(ctx, { job: job.id, kind: 'job.class' }).length, 2);

    // Parallel CLI invocations via Promise.all both land in heavyWaits under updateJob lock.
    const [pA, pB] = await Promise.all([
      runCliSubprocess(ctx, ['run', 'heavy-wait', 'enter', job.id, '--pid', '76101', '--json']),
      runCliSubprocess(ctx, ['run', 'heavy-wait', 'enter', job.id, '--pid', '76102', '--json']),
    ]);
    assert.strictEqual(pA.code, 0, pA.stderr);
    assert.strictEqual(pB.code, 0, pB.stderr);
    const afterBoth = runner.readJob(ctx, job.id);
    assert.ok(afterBoth.heavyWaits && afterBoth.heavyWaits['76101']);
    assert.ok(afterBoth.heavyWaits && afterBoth.heavyWaits['76102']);
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-5077 AC7 & idle interaction: run light pins heavy-wait as manual, run unlight counts immediately, idle-light stays protected during heavy-wait', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.idleMinutes', 15);
  config.set(ctx, 'runner.idleCpuSec', 2);
  const fake = makeFakeSpawn();
  let nowMs = Date.UTC(2026, 11, 15, 12, 0, 0);
  const cpuSec = Object.create(null);
  const ac = new AbortController();
  const srv = runner.serve(ctx, {
    pollMs: 25,
    slowEveryMs: 200,
    idleSampleEveryMs: 0,
    handleSignals: false,
    signal: ac.signal,
    spawn: fake.spawn,
    deps: {
      nowMs: () => nowMs,
      pidAlive: (pid) => !!cpuSec[pid],
      groupAlive: (pgid) => !!cpuSec[pgid],
      ps: () =>
        fake.spawned.map((c) => ({
          pid: c.pid,
          ppid: 1,
          pgid: c.pid,
          etime: '1:00:00',
          ageSec: 3600,
          cpuSec: cpuSec[c.pid],
          command: 'sleep',
        })),
    },
  });
  try {
    // 1) run light pins heavy-wait as manual.
    const jPin = await runner.submit(
      ctx,
      { owner: 'script:pin', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: nowMs, waitMs: 5000 },
    );
    cpuSec[jPin.pid] = 10;
    runner.heavyWait(ctx, jPin.id, true, 77001, { nowMs: nowMs });
    const pinned = runner.setLight(ctx, jPin.id, true, { nowMs: nowMs });
    assert.strictEqual(pinned.light, true);
    assert.strictEqual(pinned.lightBy, 'manual');
    const afterPinLeave = runner.heavyWait(ctx, jPin.id, false, 77001, { nowMs: nowMs });
    assert.strictEqual(afterPinLeave.result, 'unchanged');
    assert.strictEqual(afterPinLeave.record.light, true);
    assert.strictEqual(afterPinLeave.record.lightBy, 'manual');

    // 2) run unlight counts immediately while leaving heavyWaits intact, then leave removes heavyWaits cleanly.
    const jUnlight = await runner.submit(
      ctx,
      { owner: 'script:unlight', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: nowMs, waitMs: 5000 },
    );
    cpuSec[jUnlight.pid] = 10;
    runner.heavyWait(ctx, jUnlight.id, true, 77002, { nowMs: nowMs });
    const unlit = runner.setLight(ctx, jUnlight.id, false, { nowMs: nowMs });
    assert.strictEqual(unlit.light, false);
    assert.strictEqual(unlit.lightBy, null);
    assert.ok(unlit.heavyWaits && unlit.heavyWaits['77002']);
    const afterUnlitLeave = runner.heavyWait(ctx, jUnlight.id, false, 77002, { nowMs: nowMs });
    assert.strictEqual(afterUnlitLeave.result, 'unchanged');
    assert.strictEqual(afterUnlitLeave.record.light, false);
    assert.strictEqual(afterUnlitLeave.record.heavyWaits, undefined);

    // 3) Idle-demoted job entering heavy-wait is NOT promoted back to counted by CPU activity while heavyWaits is non-empty.
    const jIdle = await runner.submit(
      ctx,
      { owner: 'script:idle', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: nowMs, waitMs: 5000 },
    );
    cpuSec[jIdle.pid] = 100;
    const idleState = {};
    await runner.checkIdle(ctx, idleState, {
      idleSampleEveryMs: 0,
      deps: {
        nowMs: () => nowMs,
        ps: () => [
          {
            pid: jIdle.pid,
            ppid: 1,
            pgid: jIdle.pid,
            etime: '1:00:00',
            ageSec: 3600,
            cpuSec: cpuSec[jIdle.pid],
            command: 'sleep',
          },
        ],
      },
    });
    nowMs += 15 * 60 * 1000;
    cpuSec[jIdle.pid] = 101;
    await runner.checkIdle(ctx, idleState, {
      idleSampleEveryMs: 0,
      deps: {
        nowMs: () => nowMs,
        ps: () => [
          {
            pid: jIdle.pid,
            ppid: 1,
            pgid: jIdle.pid,
            etime: '1:00:00',
            ageSec: 3600,
            cpuSec: cpuSec[jIdle.pid],
            command: 'sleep',
          },
        ],
      },
    });
    assert.strictEqual(runner.readJob(ctx, jIdle.id).lightBy, 'idle');

    runner.heavyWait(ctx, jIdle.id, true, 77003, { nowMs: nowMs });
    nowMs += 60 * 1000;
    cpuSec[jIdle.pid] = 120;
    const idleRes = await runner.checkIdle(ctx, idleState, {
      idleSampleEveryMs: 0,
      deps: {
        nowMs: () => nowMs,
        ps: () => [
          {
            pid: jIdle.pid,
            ppid: 1,
            pgid: jIdle.pid,
            etime: '1:00:00',
            ageSec: 3600,
            cpuSec: cpuSec[jIdle.pid],
            command: 'sleep',
          },
        ],
      },
    });
    assert.strictEqual(idleRes.counted, 0);
    assert.strictEqual(runner.readJob(ctx, jIdle.id).light, true);

    // 4) Old stored record without heavyWaits and finished record with leftover heavyWaits both report heavyWaitSince: null.
    const oldRec = {
      version: 1,
      id: 'j-20261201-000000-abcdef',
      owner: 'script:old',
      tool: 'script',
      ownerName: 'old',
      cmd: ['sleep', '1'],
      cwd: ctx.home,
      state: 'exited',
      heavyWaits: { 77999: '2026-12-01T00:00:00.000Z' },
    };
    fs.writeFileSync(runner.jobFile(ctx, oldRec.id), JSON.stringify(oldRec, null, 2) + '\n');
    assert.strictEqual(runner.status(ctx, oldRec.id, { alive: () => false }).heavyWaitSince, null);
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-5077 AC8: CLI defaults ($KEYFLIP_JOB_ID, ppid), output format, not-waiting, bad inputs exit 2, and --pid stays scoped to heavy-wait', async function () {
  const ctx = makeCtx();
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, {
    pollMs: 25,
    slowEveryMs: 200,
    handleSignals: false,
    signal: ac.signal,
    spawn: fake.spawn,
    deps: { pidAlive: () => true },
  });
  const prevExitCode = process.exitCode;
  const prevJobId = process.env.KEYFLIP_JOB_ID;
  try {
    const running = await runner.submit(
      ctx,
      { owner: 'script:cli', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: 5000 },
    );
    const ended = await runner.submit(
      ctx,
      { owner: 'script:ended', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { waitMs: 5000 },
    );
    fake.exitPid(ended.pid, 0);
    await until(() => runner.readJob(ctx, ended.id).state === 'exited', 3000, 'ended job exits');
    const endedBefore = fs.readFileSync(runner.jobFile(ctx, ended.id), 'utf8');

    // Usage help lists heavy-wait.
    const helpIo = runIo();
    await runnercli.runCli(ctx, ['--help'], helpIo.io);
    assert.match(helpIo.out.printed[0], /keyflip run heavy-wait enter\|leave \[<id>\] \[--pid <pid>\]/);

    // $KEYFLIP_JOB_ID and default ppid work and print expected format.
    process.env.KEYFLIP_JOB_ID = running.id;
    process.exitCode = undefined;
    const enterHuman = runIo();
    await runnercli.runCli(ctx, ['heavy-wait', 'enter'], enterHuman.io, { ppid: 78001 });
    assert.strictEqual(enterHuman.out.failed, null);
    assert.strictEqual(process.exitCode, undefined);
    assert.match(enterHuman.out.printed[0], new RegExp('^' + running.id + ' heavy-wait enter: '));

    const leaveHuman = runIo();
    await runnercli.runCli(ctx, ['heavy-wait', 'leave'], leaveHuman.io, { ppid: 78001 });
    assert.strictEqual(leaveHuman.out.failed, null);
    assert.strictEqual(process.exitCode, undefined);
    assert.match(leaveHuman.out.printed[0], new RegExp('^' + running.id + ' heavy-wait leave: '));

    // Leave for pid never entered: exit 0, result not-waiting, no ledger event added.
    const ledgerCountBefore = ledger.query(ctx, { job: running.id, kind: 'job.class' }).length;
    process.exitCode = undefined;
    const notWaiting = runJsonIo();
    await runnercli.runCli(ctx, ['heavy-wait', 'leave', running.id, '--pid', '78999', '--json'], notWaiting.io);
    assert.strictEqual(notWaiting.out.failed, null);
    assert.strictEqual(process.exitCode, undefined);
    assert.strictEqual(notWaiting.out.json.result, 'not-waiting');
    assert.strictEqual(ledger.query(ctx, { job: running.id, kind: 'job.class' }).length, ledgerCountBefore);

    // Bad inputs all exit 2 with a message and leave records untouched.
    delete process.env.KEYFLIP_JOB_ID;
    const runningBefore = fs.readFileSync(runner.jobFile(ctx, running.id), 'utf8');
    const badCases = [
      ['heavy-wait'],
      ['heavy-wait', 'enter'],
      ['heavy-wait', 'start', running.id],
      ['heavy-wait', 'enter', running.id, '--pid', '0'],
      ['heavy-wait', 'enter', running.id, '--pid', '1'],
      ['heavy-wait', 'enter', running.id, '--pid', 'abc'],
      ['heavy-wait', 'enter', running.id, '--pid', '-5'],
      ['heavy-wait', 'enter', running.id, '--pid', ''],
      ['heavy-wait', 'enter', running.id, '--pid'],
      ['heavy-wait', 'enter', running.id, '--pid', '0123'],
      ['heavy-wait', 'enter', running.id, '--pid', '+123'],
      ['heavy-wait', 'enter', running.id, '--pid', '123\n'],
      ['heavy-wait', 'enter', running.id, '--pid', '9'.repeat(30000)],
      ['heavy-wait', 'enter', running.id, '--bogus'],
      ['heavy-wait', 'enter', running.id, 'extra-pos'],
      ['heavy-wait', 'enter', 'j-20261215-000000-000000', '--pid', '78002'],
      ['heavy-wait', 'enter', 'not-an-id', '--pid', '78002'],
      ['heavy-wait', 'enter', ended.id, '--pid', '78002'],
    ];
    for (const argv of badCases) {
      process.exitCode = undefined;
      const badIo = runIo();
      await runnercli.runCli(ctx, argv, badIo.io);
      assert.ok(badIo.out.failed, 'expected failure for: ' + argv.join(' '));
      assert.strictEqual(process.exitCode, 2, 'expected exit 2 for: ' + argv.join(' '));
    }
    assert.strictEqual(fs.readFileSync(runner.jobFile(ctx, running.id), 'utf8'), runningBefore);
    assert.strictEqual(fs.readFileSync(runner.jobFile(ctx, ended.id), 'utf8'), endedBefore);

    // --pid is NOT accepted on `keyflip run` start form.
    const badStart = runIo();
    await runnercli.runCli(ctx, ['--owner', 'script:x', '--pid', '123', '--', 'true'], badStart.io);
    assert.match(badStart.out.failed, /unknown option: --pid/);
  } finally {
    process.exitCode = prevExitCode;
    if (prevJobId === undefined) delete process.env.KEYFLIP_JOB_ID;
    else process.env.KEYFLIP_JOB_ID = prevJobId;
    ac.abort();
    await srv;
  }
});
