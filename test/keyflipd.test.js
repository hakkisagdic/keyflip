// keyflipd (the one supervisor), the agent's own model chain, its skills and tool permissions, the
// "needs human" stop, and the read-only UI endpoint. Everything runs on fakes: no child process, no
// launchctl, no model and no browser is reached, no account is switched and no app is quit.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import http from 'http';
import { EventEmitter } from 'events';
import { makeCtx } from './helpers.js';
import * as d from '../src/keyflipd.js';
import * as daemoncli from '../src/daemoncli.js';
import * as needshuman from '../src/needshuman.js';
import * as resetread from '../src/resetread.js';
import * as agentmodel from '../src/agentmodel.js';
import * as toolloop from '../src/kfagent/toolloop.js';
import * as skills from '../src/kfagent/skills.js';
import * as sup from '../src/kfsupervisor.js';
import * as profiles from '../src/profiles.js';
import * as pace from '../src/pace.js';
import * as ledger from '../src/ledger.js';
import * as config from '../src/config.js';
import * as doctor from '../src/doctor.js';
import * as schedule from '../src/schedule.js';

const NOW = Date.parse('2026-12-02T22:30:00Z');
const DAY = 24 * 3600 * 1000;

// ---- fakes ------------------------------------------------------------------------------------------

function fakeSpawner() {
  let nextPid = 50000;
  const spawned = [];
  const fn = function (exec, args, opts) {
    const c = new EventEmitter();
    c.pid = nextPid++;
    c.exec = exec;
    c.args = args;
    c.env = opts && opts.env;
    c.signals = [];
    c.alive = true;
    c.kill = function (sig) {
      c.signals.push(sig || 'SIGTERM');
      if (!c.alive) return true;
      c.alive = false;
      setImmediate(function () {
        c.emit('exit', null, sig || 'SIGTERM');
      });
      return true;
    };
    c.exitWith = function (code) {
      c.alive = false;
      c.emit('exit', code, null);
    };
    spawned.push(c);
    return c;
  };
  fn.spawned = spawned;
  return fn;
}

function fakeTimers() {
  let t = NOW;
  let id = 0;
  const timers = {};
  return {
    now: function () {
      return t;
    },
    setTimer: function (fn, ms) {
      id++;
      timers[id] = { fn: fn, at: t + ms };
      return id;
    },
    clearTimer: function (h) {
      delete timers[h];
    },
    advance: async function (ms) {
      t += ms;
      for (;;) {
        const due = Object.keys(timers)
          .filter((k) => timers[k].at <= t)
          .sort((a, b) => timers[a].at - timers[b].at);
        if (!due.length) break;
        const tm = timers[due[0]];
        delete timers[due[0]];
        await tm.fn();
      }
      await new Promise((r) => setImmediate(r));
    },
    pending: function () {
      return Object.keys(timers).length;
    },
  };
}

function seed(names) {
  const ctx = makeCtx();
  names.forEach(function (n) {
    profiles.write(ctx.configDir, { name: n, oauthAccount: { emailAddress: n + '@example.test' } });
    ctx.store.setProfile(
      n,
      JSON.stringify({ claudeAiOauth: { accessToken: 'at-' + n, refreshToken: 'rt-' + n, expiresAt: NOW + DAY } }),
    );
  });
  return ctx;
}

function paceDeps() {
  return {
    nowMs: NOW,
    infos: {
      low: { status: 'ok', usage: { sevenDay: { pct: 5, resetsAt: new Date(NOW + 2.5 * DAY).toISOString() } } },
      high: { status: 'ok', usage: { sevenDay: { pct: 96, resetsAt: new Date(NOW + 4.5 * DAY).toISOString() } } },
    },
    resets: {},
    history: [],
    jobs: [],
    desktopAccount: null,
  };
}

const SELF = { exec: '/usr/bin/false-node', args: ['/x/keyflip.js'] };

// ---- the supervisor ---------------------------------------------------------------------------------

test('daemon: starts every part, restarts a service that exits, never doubles a periodic run, stops all', async function () {
  const ctx = makeCtx();
  const spawn = fakeSpawner();
  const tm = fakeTimers();
  const s = d.createSupervisor(ctx, {
    spawn: spawn,
    self: SELF,
    parts: ['refresh', 'refresh-due', 'runner', 'agent', 'usage'],
    now: tm.now,
    setTimer: tm.setTimer,
    clearTimer: tm.clearTimer,
  });
  const snap = await s.start();
  assert.deepStrictEqual(Object.keys(snap.parts), ['refresh', 'refresh-due', 'runner', 'agent', 'usage']);
  Object.keys(snap.parts).forEach(function (n) {
    assert.strictEqual(snap.parts[n].state, 'running', n);
    assert.ok(snap.parts[n].pid > 0, n);
  });
  // each part runs the right command, marked with its part name
  const argsOf = (n) => spawn.spawned.find((c) => c.env.KEYFLIP_DAEMON_PART === n).args;
  assert.deepStrictEqual(argsOf('runner'), ['/x/keyflip.js', 'run', 'serve']);
  assert.deepStrictEqual(argsOf('agent'), ['/x/keyflip.js', 'agent', 'run']);
  assert.deepStrictEqual(argsOf('usage'), ['/x/keyflip.js', 'quota', '--all', '--live', '--json']);
  assert.deepStrictEqual(argsOf('refresh-due'), ['/x/keyflip.js', 'refresh', '--all', '--due']);
  assert.match(argsOf('refresh')[0], /bin[/\\]keyflip-refresh\.js$/);
  // the state file is what `daemon status` reads
  assert.strictEqual(d.readState(ctx).parts.agent.state, 'running');

  // a service that dies is restarted after its back-off
  const agent1 = spawn.spawned.find((c) => c.env.KEYFLIP_DAEMON_PART === 'agent');
  agent1.exitWith(1);
  assert.strictEqual(s.snapshot().parts.agent.state, 'waiting');
  await tm.advance(5000);
  const agent2 = spawn.spawned.filter((c) => c.env.KEYFLIP_DAEMON_PART === 'agent');
  assert.strictEqual(agent2.length, 2, 'restarted once');
  assert.strictEqual(s.snapshot().parts.agent.state, 'running');
  assert.strictEqual(s.snapshot().parts.agent.restarts, 1);
  assert.strictEqual(ledger.query(ctx, { kind: 'daemon.part' })[0].surface, 'agent');

  // a periodic run still going is not started again when its cadence comes round
  const usageRuns = () => spawn.spawned.filter((c) => c.env.KEYFLIP_DAEMON_PART === 'usage').length;
  assert.strictEqual(usageRuns(), 1);
  const usage1 = spawn.spawned.find((c) => c.env.KEYFLIP_DAEMON_PART === 'usage');
  usage1.exitWith(0);
  assert.strictEqual(s.snapshot().parts.usage.state, 'waiting');
  await tm.advance(30 * 60000);
  assert.strictEqual(usageRuns(), 2, 'runs again on its cadence');

  // stop: every running child gets SIGTERM, every part ends stopped, no timer is left behind
  const live = spawn.spawned.filter((c) => c.alive);
  const end = await s.stop({ waitMs: 1000 });
  live.forEach(function (c) {
    assert.deepStrictEqual(c.signals, ['SIGTERM']);
  });
  Object.keys(end.parts).forEach(function (n) {
    assert.strictEqual(end.parts[n].state, 'stopped', n);
  });
  // timers left: only the hard-kill guards that were cleared on exit; nothing restarts after stop
  const before = spawn.spawned.length;
  await tm.advance(60 * 60000);
  assert.strictEqual(spawn.spawned.length, before, 'nothing starts after stop');
});

// ---- periodic intervals are read again on every round ----------------------------------------------

function periodicNames(spawn, name) {
  return spawn.spawned.filter((c) => c.env.KEYFLIP_DAEMON_PART === name).length;
}

test('daemon: a changed conv interval re-plans a waiting part from the end of its last run (K1)', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'daemon.convMinutes', 360);
  const spawn = fakeSpawner();
  const tm = fakeTimers();
  const s = d.createSupervisor(ctx, {
    spawn: spawn,
    self: SELF,
    parts: ['conv-index'],
    now: tm.now,
    setTimer: tm.setTimer,
    clearTimer: tm.clearTimer,
  });
  await s.start();
  assert.strictEqual(periodicNames(spawn, 'conv-index'), 1);
  const child = spawn.spawned.find((c) => c.env.KEYFLIP_DAEMON_PART === 'conv-index');
  child.exitWith(0);
  assert.strictEqual(s.snapshot().parts['conv-index'].everyMinutes, 360);
  const ended = tm.now();
  config.set(ctx, 'daemon.convMinutes', 30);
  await tm.advance(61000);
  const waiting = s.snapshot().parts['conv-index'];
  assert.strictEqual(waiting.everyMinutes, 30, 'the new interval is in the state');
  assert.strictEqual(Date.parse(waiting.nextRunAt), ended + 30 * 60000, 'counted from when the wait began');
  await tm.advance(30 * 60000 - 61000);
  assert.strictEqual(periodicNames(spawn, 'conv-index'), 2, 'exactly one run at the new interval');
  await s.stop({ waitMs: 10 });
});

test('daemon: a change after the new interval would already be due starts the part at once (K2)', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'daemon.convMinutes', 360);
  const spawn = fakeSpawner();
  const tm = fakeTimers();
  const s = d.createSupervisor(ctx, {
    spawn: spawn,
    self: SELF,
    parts: ['conv-index'],
    now: tm.now,
    setTimer: tm.setTimer,
    clearTimer: tm.clearTimer,
  });
  await s.start();
  spawn.spawned.find((c) => c.env.KEYFLIP_DAEMON_PART === 'conv-index').exitWith(0);
  await tm.advance(45 * 60000);
  config.set(ctx, 'daemon.convMinutes', 30);
  await tm.advance(61000);
  assert.strictEqual(periodicNames(spawn, 'conv-index'), 2, 'started once at the first check');
  await tm.advance(30 * 60000);
  assert.strictEqual(periodicNames(spawn, 'conv-index'), 2, 'the old 30-minute timer was cleared, not duplicated');
  await s.stop({ waitMs: 10 });
});

test('daemon: raising the interval while waiting skips the old moment (K3)', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'daemon.convMinutes', 30);
  const spawn = fakeSpawner();
  const tm = fakeTimers();
  const s = d.createSupervisor(ctx, {
    spawn: spawn,
    self: SELF,
    parts: ['conv-index'],
    now: tm.now,
    setTimer: tm.setTimer,
    clearTimer: tm.clearTimer,
  });
  await s.start();
  spawn.spawned.find((c) => c.env.KEYFLIP_DAEMON_PART === 'conv-index').exitWith(0);
  const ended = tm.now();
  config.set(ctx, 'daemon.convMinutes', 360);
  await tm.advance(61000);
  assert.strictEqual(Date.parse(s.snapshot().parts['conv-index'].nextRunAt), ended + 360 * 60000);
  await tm.advance(30 * 60000 - 61000);
  assert.strictEqual(periodicNames(spawn, 'conv-index'), 1, 'nothing at the old 30 minutes');
  await tm.advance(330 * 60000);
  assert.strictEqual(periodicNames(spawn, 'conv-index'), 2, 'one run at 360 minutes');
  await s.stop({ waitMs: 10 });
});

test('daemon: a change while the part runs starts nothing; the next wait uses it (K4)', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'daemon.convMinutes', 30);
  const spawn = fakeSpawner();
  const tm = fakeTimers();
  const s = d.createSupervisor(ctx, {
    spawn: spawn,
    self: SELF,
    parts: ['conv-index'],
    now: tm.now,
    setTimer: tm.setTimer,
    clearTimer: tm.clearTimer,
  });
  await s.start();
  const child = spawn.spawned.find((c) => c.env.KEYFLIP_DAEMON_PART === 'conv-index');
  config.set(ctx, 'daemon.convMinutes', 60);
  await tm.advance(31 * 60000); // inside the part's 60-minute run limit
  assert.strictEqual(periodicNames(spawn, 'conv-index'), 1, 'never a second copy while one is alive');
  const ended = tm.now();
  child.exitWith(0);
  const waiting = s.snapshot().parts['conv-index'];
  assert.strictEqual(waiting.everyMinutes, 60, 'the run picked the new number up when it ended');
  assert.strictEqual(Date.parse(waiting.nextRunAt), ended + 60 * 60000);
  await s.stop({ waitMs: 10 });
});

test('daemon: a broken interval keeps the last good number and does not stop the other parts (K5)', async function () {
  const ctx = makeCtx();
  const orig = d.PARTS.usage.every;
  try {
    d.PARTS.usage.every = function () {
      throw new Error('bad every');
    };
    assert.strictEqual(d.readEvery(ctx, 'usage', 45), 45, 'a throwing every keeps the last good number');
    assert.strictEqual(d.readEvery(ctx, 'usage', null), 30, 'no last good number: 30');
    d.PARTS.usage.every = () => 'abc';
    assert.strictEqual(d.readEvery(ctx, 'usage', 45), 45, 'text');
    d.PARTS.usage.every = () => 0;
    assert.strictEqual(d.readEvery(ctx, 'usage', 45), 45, 'zero');
    d.PARTS.usage.every = () => -7;
    assert.strictEqual(d.readEvery(ctx, 'usage', 45), 45, 'negative');
    d.PARTS.usage.every = () => 60;
    assert.strictEqual(d.readEvery(ctx, 'usage', 45), 60, 'a good number is taken');

    d.PARTS.usage.every = function () {
      throw new Error('bad every');
    };
    config.set(ctx, 'daemon.convMinutes', 30);
    const spawn = fakeSpawner();
    const tm = fakeTimers();
    const s = d.createSupervisor(ctx, {
      spawn: spawn,
      self: SELF,
      parts: ['usage', 'conv-index'],
      now: tm.now,
      setTimer: tm.setTimer,
      clearTimer: tm.clearTimer,
    });
    await s.start();
    spawn.spawned.find((c) => c.env.KEYFLIP_DAEMON_PART === 'usage').exitWith(0);
    spawn.spawned.find((c) => c.env.KEYFLIP_DAEMON_PART === 'conv-index').exitWith(0);
    assert.strictEqual(s.snapshot().parts.usage.everyMinutes, 30, 'the broken part starts at the fallback');
    config.set(ctx, 'daemon.convMinutes', 60);
    await tm.advance(61000);
    assert.strictEqual(s.snapshot().parts['conv-index'].everyMinutes, 60, 'the good part still follows its change');
    assert.strictEqual(s.snapshot().parts.usage.everyMinutes, 30, 'the broken part keeps its last good number');
    await s.stop({ waitMs: 10 });
  } finally {
    d.PARTS.usage.every = orig;
  }
});

test('daemon: a part waiting out a failed start keeps its back-off when the interval changes (K6)', async function () {
  const ctx = makeCtx();
  const tm = fakeTimers();
  const spawn = function () {
    throw new Error('no spawn');
  };
  const s = d.createSupervisor(ctx, {
    spawn: spawn,
    self: SELF,
    parts: ['usage'],
    now: tm.now,
    setTimer: tm.setTimer,
    clearTimer: tm.clearTimer,
  });
  await s.start();
  const started = tm.now();
  const waiting = s.snapshot().parts.usage;
  assert.strictEqual(waiting.state, 'waiting');
  assert.strictEqual(
    Date.parse(waiting.nextRunAt),
    started + 10 * 60000,
    'the failed-start back-off, capped at 10 min',
  );
  config.set(ctx, 'daemon.usageMinutes', 60);
  await tm.advance(61000);
  const after = s.snapshot().parts.usage;
  assert.strictEqual(after.everyMinutes, 30, 'the back-off was not re-planned from the new interval');
  assert.strictEqual(Date.parse(after.nextRunAt), started + 10 * 60000, 'the back-off moment is kept');
  await s.stop({ waitMs: 10 });
});

test('daemon: an unchanged interval over ten checks writes no state and keeps the part timer (K7)', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'daemon.convMinutes', 30);
  const spawn = fakeSpawner();
  const tm = fakeTimers();
  const s = d.createSupervisor(ctx, {
    spawn: spawn,
    self: SELF,
    parts: ['conv-index'],
    now: tm.now,
    setTimer: tm.setTimer,
    clearTimer: tm.clearTimer,
  });
  await s.start();
  spawn.spawned.find((c) => c.env.KEYFLIP_DAEMON_PART === 'conv-index').exitWith(0);
  const file = d.statePath(ctx);
  const inode = fs.statSync(file).ino;
  const timer = s.parts['conv-index'].timer;
  assert.ok(timer, 'the part is waiting on its timer');
  await tm.advance(10 * 60000); // ten 60-second checks
  assert.strictEqual(fs.statSync(file).ino, inode, 'the state file was not rewritten');
  assert.strictEqual(s.parts['conv-index'].timer, timer, 'the same timer is still waiting');
  await s.stop({ waitMs: 10 });
});

test('daemon: after stop no check can start a part even if the interval changed just before (K8)', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'daemon.convMinutes', 30);
  const spawn = fakeSpawner();
  const tm = fakeTimers();
  const s = d.createSupervisor(ctx, {
    spawn: spawn,
    self: SELF,
    parts: ['conv-index'],
    now: tm.now,
    setTimer: tm.setTimer,
    clearTimer: tm.clearTimer,
  });
  await s.start();
  spawn.spawned.find((c) => c.env.KEYFLIP_DAEMON_PART === 'conv-index').exitWith(0);
  config.set(ctx, 'daemon.convMinutes', 60); // changed, but no check has run yet
  await s.stop({ waitMs: 10 });
  assert.strictEqual(tm.pending(), 0, 'stop clears the check too, so the process can end');
  const before = spawn.spawned.length;
  await tm.advance(120 * 60000);
  assert.strictEqual(spawn.spawned.length, before, 'nothing starts after stop');
  assert.strictEqual(tm.pending(), 0, 'no timer is left behind');
});

test('daemon: a check that falls into a launch under way plans no second start', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'daemon.convMinutes', 360);
  const spawn = fakeSpawner();
  const tm = fakeTimers();
  const part = d.PARTS['conv-index'];
  const orig = part.argv;
  const s = d.createSupervisor(ctx, {
    spawn: spawn,
    self: SELF,
    parts: ['conv-index'],
    now: tm.now,
    setTimer: tm.setTimer,
    clearTimer: tm.clearTimer,
  });
  try {
    await s.start();
    spawn.spawned[0].exitWith(0);
    const held = [];
    part.argv = () => new Promise((resolve) => held.push(resolve));
    await tm.advance(360 * 60000); // the part's timer fires; its command is still being put together
    assert.strictEqual(held.length, 1);
    config.set(ctx, 'daemon.convMinutes', 30);
    await tm.advance(60000);
    assert.strictEqual(held.length, 1, 'the check leaves a part alone while it is being started');
    held.forEach((resolve) => resolve(SELF));
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(periodicNames(spawn, 'conv-index'), 2, 'one new run');
    spawn.spawned[1].exitWith(0);
    assert.strictEqual(s.snapshot().parts['conv-index'].everyMinutes, 30, 'the next wait uses the new number');
  } finally {
    part.argv = orig;
    await s.stop({ waitMs: 10 });
  }
});

test('daemon: a periodic run over its time limit is stopped; the back-off grows and is capped', async function () {
  const ctx = makeCtx();
  const spawn = fakeSpawner();
  const tm = fakeTimers();
  const s = d.createSupervisor(ctx, {
    spawn: spawn,
    self: SELF,
    parts: ['usage', 'runner'],
    now: tm.now,
    setTimer: tm.setTimer,
    clearTimer: tm.clearTimer,
  });
  await s.start();
  const usage = spawn.spawned.find((c) => c.env.KEYFLIP_DAEMON_PART === 'usage');
  await tm.advance(10 * 60000);
  assert.deepStrictEqual(usage.signals, ['SIGTERM'], 'over its limit: stopped');
  // the runner was up 10 min (a stable run: the back-off starts over at 5 s), then keeps failing at
  // once: 5 s, 10 s, 20 s … capped at 10 min
  const waits = [];
  for (let i = 0; i < 9; i++) {
    const r = spawn.spawned.filter((c) => c.env.KEYFLIP_DAEMON_PART === 'runner').pop();
    r.exitWith(1);
    waits.push(Date.parse(s.snapshot().parts.runner.nextRunAt) - tm.now());
    await tm.advance(waits[waits.length - 1]);
  }
  assert.deepStrictEqual(waits, [5000, 5000, 10000, 20000, 40000, 80000, 160000, 320000, 600000]);
  await s.stop({ waitMs: 10 });
});

test('daemon run: one per config dir, serves the UI on loopback, and stops its parts on the signal', async function () {
  const ctx = makeCtx();
  const spawn = fakeSpawner();
  const ac = new AbortController();
  let ready = null;
  const p = d.run(ctx, {
    spawn: spawn,
    self: SELF,
    parts: ['runner', 'agent'],
    port: 0,
    signal: ac.signal,
    stopWaitMs: 500,
    uiDeps: {
      quota: async () => [],
      pace: async () => ({ accounts: [], next: null, desktop: null }),
      loginNotices: () => [],
    },
    onReady: function (x) {
      ready = x;
    },
  });
  while (!ready) await new Promise((r) => setTimeout(r, 5));
  assert.ok(ready.ui && ready.ui.url, 'UI served');
  const st = d.status(ctx, { run: () => ({ code: 1, stdout: '' }), platform: 'linux' });
  assert.strictEqual(st.alive, true);
  assert.strictEqual(st.ui.url, ready.ui.url);
  // the UI address survives later state writes (a part exiting rewrites the state file)
  spawn.spawned.find((c) => c.env.KEYFLIP_DAEMON_PART === 'runner').exitWith(1);
  assert.strictEqual(d.readState(ctx).parts.runner.state, 'waiting');
  assert.strictEqual(d.status(ctx, { run: () => ({ code: 1, stdout: '' }), platform: 'linux' }).ui.url, ready.ui.url);
  // a second supervisor on a config dir another live daemon holds does not start
  const other = makeCtx();
  fs.writeFileSync(d.statePath(other), JSON.stringify({ pid: process.ppid, parts: {} }));
  const again = await d.run(other, {
    spawn: spawn,
    self: SELF,
    parts: ['runner'],
    port: 0,
    signal: ac.signal,
    procCommand: () => 'node /x/keyflip.js daemon run',
  });
  assert.deepStrictEqual([again.ok, again.reason], [false, 'already running']);
  // a stale pid now held by another program does not block a start
  const stale = makeCtx();
  fs.writeFileSync(d.statePath(stale), JSON.stringify({ pid: process.ppid, parts: {} }));
  const ac2 = new AbortController();
  ac2.abort();
  const fresh = await d.run(stale, {
    spawn: fakeSpawner(),
    self: SELF,
    parts: ['runner'],
    port: 0,
    signal: ac2.signal,
    stopWaitMs: 100,
    procCommand: () => '/usr/sbin/someotherd',
  });
  assert.strictEqual(fresh.ok, true);
  ac.abort();
  const r = await p;
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.parts.runner.state, 'stopped');
  assert.strictEqual(r.parts.agent.state, 'stopped');
  assert.strictEqual(fs.existsSync(d.statePath(ctx)), false, 'state file removed on a clean stop');
  const kinds = ledger.query(ctx, {}).map((e) => e.kind);
  assert.ok(kinds.indexOf('daemon.start') !== -1 && kinds.indexOf('daemon.stop') !== -1);
});

// ---- launchd: start folds the separate jobs in, stop gives them back ---------------------------------

test('daemon start/stop: folds the loaded legacy jobs (-w) and loads exactly those again on stop', function () {
  const ctx = makeCtx({ platform: 'darwin' });
  const la = path.join(ctx.home, 'Library', 'LaunchAgents');
  fs.mkdirSync(la, { recursive: true });
  ['com.keyflip.refresh-daemon', 'com.keyflip.refresh', 'com.keyflip.conv-index', 'com.keyflip.autoswitch'].forEach(
    function (l) {
      fs.writeFileSync(path.join(la, l + '.plist'), '<plist/>');
    },
  );
  const loadedSet = new Set(['com.keyflip.refresh-daemon', 'com.keyflip.conv-index', 'com.keyflip.autoswitch']);
  const calls = [];
  const run = function (cmd, args) {
    calls.push([cmd].concat(args).join(' '));
    if (cmd === 'launchctl' && args[0] === 'list')
      return loadedSet.has(args[1]) ? { code: 0, stdout: '"Label" = "' + args[1] + '";' } : { code: 113, stdout: '' };
    if (cmd === 'launchctl' && args[0] === 'unload') loadedSet.delete(path.basename(args[args.length - 1], '.plist'));
    if (cmd === 'launchctl' && args[0] === 'load') loadedSet.add(path.basename(args[args.length - 1], '.plist'));
    return { code: 0, stdout: '' };
  };
  const script = path.join(ctx.home, 'keyflip.js');
  fs.writeFileSync(script, '');
  const r = d.start(ctx, { run: run, platform: 'darwin', script: script, execPath: process.execPath });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.deepStrictEqual(r.folded.sort(), [
    'com.keyflip.conv-index',
    'com.keyflip.refresh',
    'com.keyflip.refresh-daemon',
  ]);
  assert.strictEqual(r.autoswitch, 'left alone');
  assert.ok(calls.indexOf('launchctl unload -w ' + path.join(la, 'com.keyflip.refresh-daemon.plist')) !== -1);
  assert.ok(!calls.some((c) => /unload.*autoswitch/.test(c)), 'the autoswitch service is never touched');
  assert.ok(calls.indexOf('launchctl load -w ' + d.plistPath(ctx.home)) !== -1);
  const plist = fs.readFileSync(d.plistPath(ctx.home), 'utf8');
  assert.match(plist, /<string>dev\.keyflip\.daemon<\/string>/);
  assert.match(plist, /<string>daemon<\/string>\s*<string>run<\/string>/);
  assert.match(plist, /KeepAlive/);
  // conv-index was scheduled, so the daemon now runs it too
  assert.ok(d.partNames(ctx).indexOf('conv-index') !== -1);
  // while folded in, the separate jobs refuse to install next to the daemon
  const sched = schedule;
  const si = sched.install(ctx, { job: 'refresh', interval: 15, run: run });
  assert.strictEqual(si.ok, false);
  assert.match(si.reason, /keyflip daemon stop/);
  // a second start keeps the first record: stop still restores what the FIRST start unloaded
  const r2 = d.start(ctx, { run: run, platform: 'darwin', script: script, execPath: process.execPath });
  assert.strictEqual(r2.ok, true);
  const stop = d.stop(ctx, { run: run });
  assert.strictEqual(stop.existed, true);
  assert.deepStrictEqual(stop.restored.sort(), ['com.keyflip.conv-index', 'com.keyflip.refresh-daemon']);
  assert.ok(!stop.restored.includes('com.keyflip.refresh'), 'a job that was not loaded stays unloaded');
  assert.strictEqual(fs.existsSync(d.plistPath(ctx.home)), false);
  assert.strictEqual(d.readRecord(ctx), null);
  // off macOS: says so, changes nothing
  const lin = d.start(makeCtx(), { run: run, platform: 'linux' });
  assert.strictEqual(lin.reason, 'unsupported');
});

test('daemon start: when launchd does not take the daemon, the old jobs are left running and nothing stays', function () {
  const ctx = makeCtx({ platform: 'darwin' });
  const la = path.join(ctx.home, 'Library', 'LaunchAgents');
  fs.mkdirSync(la, { recursive: true });
  fs.writeFileSync(path.join(la, 'com.keyflip.refresh-daemon.plist'), '<plist/>');
  const calls = [];
  const run = function (cmd, args) {
    calls.push([cmd].concat(args).join(' '));
    if (cmd === 'launchctl' && args[0] === 'list')
      return args[1] === 'com.keyflip.refresh-daemon'
        ? { code: 0, stdout: '"Label" = "com.keyflip.refresh-daemon";' }
        : { code: 113, stdout: '' };
    if (cmd === 'launchctl' && args[0] === 'load')
      return { code: 5, stdout: '', stderr: 'Load failed: 5: Input/output error' };
    return { code: 0, stdout: '' };
  };
  const script = path.join(ctx.home, 'keyflip.js');
  fs.writeFileSync(script, '');
  const r = d.start(ctx, { run: run, platform: 'darwin', script: script, execPath: process.execPath });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'load-failed');
  assert.ok(!calls.some((c) => /unload -w .*refresh-daemon/.test(c)), 'the old job was never unloaded');
  assert.strictEqual(fs.existsSync(d.plistPath(ctx.home)), false);
  assert.strictEqual(d.readRecord(ctx), null);
});

test('daemon: a periodic run that ignores SIGTERM past its limit is killed', async function () {
  const ctx = makeCtx();
  const tm = fakeTimers();
  const kids = [];
  const spawn = function () {
    const c = new EventEmitter();
    c.pid = 61000 + kids.length;
    c.signals = [];
    c.kill = function (sig) {
      c.signals.push(sig);
      if (sig === 'SIGKILL') setImmediate(() => c.emit('exit', null, 'SIGKILL'));
      return true;
    };
    kids.push(c);
    return c;
  };
  const s = d.createSupervisor(ctx, {
    spawn: spawn,
    self: SELF,
    parts: ['usage'],
    now: tm.now,
    setTimer: tm.setTimer,
    clearTimer: tm.clearTimer,
  });
  await s.start();
  await tm.advance(10 * 60000);
  assert.deepStrictEqual(kids[0].signals, ['SIGTERM']);
  await tm.advance(30000);
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(kids[0].signals, ['SIGTERM', 'SIGKILL']);
  assert.strictEqual(s.snapshot().parts.usage.state, 'waiting');
  await s.stop({ waitMs: 10 });
});

test('agent model: a refresh token or a credential blob is refused as a subscription login too', function () {
  assert.strictEqual(agentmodel.isSubscriptionToken('sk-ant-ort01-abc'), true);
  assert.strictEqual(agentmodel.isSubscriptionToken('{"claudeAiOauth":{"accessToken":"x"}}'), true);
  assert.strictEqual(agentmodel.isSubscriptionToken('sk-ant-api03-abc'), false);
  assert.strictEqual(agentmodel.isSubscriptionToken('ks-key'), false);
});

// ---- no model reachable: the deterministic parts still run -----------------------------------------

test('agent: with no model reachable anywhere, renew and quota still run and the summary waits', async function () {
  const ctx = seed(['low', 'high']);
  config.set(ctx, 'agent.summaryHour', 0); // the summary is due at any hour, whatever the test machine's zone
  let renewed = 0;
  let posts = 0;
  const t = await sup.tick(ctx, {
    nowMs: NOW,
    health: async () => ({ rows: [], notices: [] }),
    renew: async function () {
      renewed++;
      return { renewals: [{ account: 'low' }] };
    },
    syncBack: () => [],
    syncForward: () => [],
    jobs: async () => [],
    tools: async () => [],
    pace: (c) => pace.pace(c, paceDeps()),
    useModel: true,
    // every source refuses: keysmith has no profile, ollama is off, claude-api has no profile
    post: async function () {
      posts++;
      throw new Error('should not be called');
    },
  });
  assert.strictEqual(renewed, 1);
  assert.strictEqual(t.steps.renew, 'ok');
  assert.strictEqual(t.steps.pace, 'ok');
  assert.strictEqual(t.next.account, 'low');
  assert.match(t.steps.model, /^unreachable: keysmith: no provider profile 'keysmith-agent'/);
  assert.match(t.steps.model, /ollama: agent\.ollamaModel is not set/);
  assert.match(t.steps.model, /claude-api: no provider profile 'claude-api'/);
  assert.strictEqual(posts, 0);
  // the daily summary is written with the facts; its wording waits for a model
  assert.strictEqual(t.steps.summary, 'ok');
  assert.strictEqual(t.summary.model, null);
  assert.ok(t.summary.waiting);
  const text = fs.readFileSync(t.summary.file, 'utf8');
  assert.match(text, /low: used 5%/);
  assert.ok(!/example\.test/.test(text), 'no email in the summary');
  assert.strictEqual(ledger.query(ctx, { kind: 'agent.summary' })[0].result, 'facts-only');
  // the next tick the same day tries the wording again (the model is still down: facts stay)
  const t2 = await sup.tick(ctx, {
    nowMs: NOW + 600000,
    health: async () => ({ rows: [], notices: [] }),
    renew: async () => ({ renewals: [] }),
    syncBack: () => [],
    syncForward: () => [],
    jobs: async () => [],
    tools: async () => [],
    pace: (c) => pace.pace(c, paceDeps()),
    useModel: true,
    summarize: async () => ({ ok: true, text: 'All quiet; low takes new work.', model: 'cheap' }),
    ask: async () => ({ ok: false, reason: 'down' }),
  });
  assert.strictEqual(t2.summary.model, 'cheap');
  assert.match(fs.readFileSync(t2.summary.file, 'utf8'), /^All quiet; low takes new work\./);
});

test('agent model: keysmith first, then the local model, then a Claude API key; never a subscription token', async function () {
  const ctx = seed([]);
  fs.mkdirSync(path.join(ctx.configDir, 'providers'), { recursive: true });
  fs.writeFileSync(
    path.join(ctx.configDir, 'providers', 'keysmith-agent.json'),
    JSON.stringify({ name: 'keysmith-agent', baseUrl: 'http://127.0.0.1:8787' }),
  );
  ctx.store.setProfile('provider__keysmith-agent', 'ks-test-key');
  fs.writeFileSync(
    path.join(ctx.configDir, 'providers', 'claude-api.json'),
    JSON.stringify({ name: 'claude-api', baseUrl: 'https://api.anthropic.com' }),
  );
  ctx.store.setProfile('provider__claude-api', 'sk-ant-oat01-subscriptiontokenvalue');
  config.set(ctx, 'agent.ollamaModel', 'qwen3:8b');
  const urls = [];
  const post = async function (url, body, headers) {
    urls.push(url + ' ' + body.model + ' ' + (headers.authorization ? 'key' : 'nokey'));
    if (/8787/.test(url)) throw new Error('llm endpoint unreachable (connect ECONNREFUSED)');
    return { choices: [{ message: { content: 'put new work on low' } }] };
  };
  const r = await agentmodel.complete(ctx, 'sys', 'table', { post: post });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.via, 'ollama');
  assert.strictEqual(r.model, 'qwen3:8b');
  assert.deepStrictEqual(urls, [
    'http://127.0.0.1:8787/v1/chat/completions cheap key',
    'http://127.0.0.1:11434/v1/chat/completions qwen3:8b nokey',
  ]);
  // the Claude API candidate holding a subscription token is refused before any call
  const list = await agentmodel.candidates(ctx);
  const api = list.find((c) => c.name === 'claude-api');
  assert.strictEqual(api.ok, false);
  assert.match(api.reason, /subscription OAuth token/);
  // the agent's advice goes through the same chain
  const a = await sup.askModel(ctx, 'table', { post: post });
  assert.deepStrictEqual([a.ok, a.via, a.text], [true, 'ollama', 'put new work on low']);
});

// ---- skills and the tool permission model ----------------------------------------------------------

test('skills: the task skills load with their allowed tools; keyflip skill is the base', function () {
  const ctx = makeCtx();
  const s = skills.load(ctx);
  assert.ok(s.base && s.base.name, 'the keyflip skill');
  ['collect-quotas', 'renew-logins', 'desktop-move', 'daily-summary'].forEach(function (n) {
    assert.ok(s.tasks[n], n);
    assert.ok(s.tasks[n].allowedTools.length, n + ' names its tools');
  });
  // every tool a shipped skill names exists in the registry and is permitted
  const reg = toolloop.registry(ctx, {});
  Object.keys(s.tasks).forEach(function (n) {
    s.tasks[n].allowedTools.forEach(function (t) {
      // switch_account answers a person only (agent-switch.test.js)
      const opts = { person: t === 'switch_account' };
      assert.ok(toolloop.permitted(s.tasks[n], reg, t, opts).ok, n + ': ' + t);
    });
  });
  // an owner skill overrides by name
  const dir = path.join(ctx.configDir, 'agent-skills', 'daily-summary');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    '---\nname: daily-summary\ndescription: mine\nallowed-tools: notices\n---\nbody',
  );
  const s2 = skills.load(ctx);
  assert.strictEqual(s2.tasks['daily-summary'].origin, 'owner');
  assert.deepStrictEqual(s2.tasks['daily-summary'].allowedTools, ['notices']);
});

test('tool loop: allowed tools run, others are denied, no tool can spend money or move the app', async function () {
  const ctx = makeCtx();
  fs.mkdirSync(path.join(ctx.configDir, 'providers'), { recursive: true });
  fs.writeFileSync(
    path.join(ctx.configDir, 'providers', 'keysmith-agent.json'),
    JSON.stringify({ name: 'keysmith-agent', baseUrl: 'http://127.0.0.1:8787' }),
  );
  ctx.store.setProfile('provider__keysmith-agent', 'ks-test-key');
  let turn = 0;
  const seenTools = [];
  const post = async function (url, body) {
    turn++;
    seenTools.push((body.tools || []).map((t) => t.function.name).sort());
    if (turn === 1)
      return {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                { id: 'a', function: { name: 'pace', arguments: '{}' } },
                { id: 'b', function: { name: 'renew_logins', arguments: '{}' } },
                { id: 'c', function: { name: 'failover_on', arguments: '{}' } },
                { id: 'd', function: { name: 'desktop_recommend', arguments: '{"to":"low","reason":"5% used"}' } },
              ],
            },
          },
        ],
      };
    return { choices: [{ message: { content: 'move the app to low' } }] };
  };
  let renewed = 0;
  const r = await toolloop.runSkill(ctx, {
    skill: 'desktop-move',
    post: post,
    deps: {
      pace: async () => ({ accounts: [], next: null, desktop: { action: 'move', to: 'low' } }),
      renew: async () => {
        renewed++;
        return {};
      },
    },
  });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.text, 'move the app to low');
  assert.deepStrictEqual(seenTools[0], ['desktop_recommend', 'notices', 'pace']);
  assert.deepStrictEqual(
    r.calls.map((c) => c.tool + ':' + c.result),
    [
      'pace:ok',
      'renew_logins:denied: not in the skill allowed-tools',
      'failover_on:denied: unknown tool',
      'desktop_recommend:ok',
    ],
  );
  assert.strictEqual(renewed, 0);
  // the recommendation is a notice for a person, not a move
  const n = needshuman.list(ctx);
  assert.strictEqual(n.length, 1);
  assert.strictEqual(n[0].kind, 'desktop-move');
  assert.match(n[0].fix, /keyflip switch low/);
  // no registered tool is of a money class
  const reg = toolloop.registry(ctx, {});
  Object.keys(reg).forEach(function (k) {
    if (reg[k].risk === 'switch') {
      // and one that changes the account runs for no skill of the loop
      assert.strictEqual(toolloop.permitted({ allowedTools: [k] }, reg, k).ok, false, k);
      return;
    }
    assert.ok(['read', 'recommend', 'renew'].indexOf(reg[k].risk) !== -1, k);
  });
});

// ---- the browser step that meets a person-only page -------------------------------------------------

test('needs human: a sign-in or CAPTCHA page stops the browser reading and writes a notice', async function () {
  assert.strictEqual(needshuman.classify({ text: '<form><input type="password" name="p"></form>' }), 'password');
  assert.strictEqual(
    needshuman.classify({ text: '<title>Just a moment...</title><div class="cf-turnstile">' }),
    'captcha',
  );
  assert.strictEqual(needshuman.classify({ url: 'https://claude.ai/login?returnTo=/settings' }), 'password');
  assert.strictEqual(needshuman.classify({ text: 'Authorize access to your account' }), 'oauth-consent');
  assert.strictEqual(
    needshuman.classify({ text: '{"error":"password required"}', contentType: 'application/json' }),
    null,
  );
  assert.strictEqual(needshuman.classify({ text: '<html>usage</html>' }), null);

  const ctx = makeCtx();
  const findSession = () => ({ cookie: 'sessionKey=x', org: 'org-1' });
  const html = (status, body, url) => ({
    ok: status < 300,
    status: status,
    url: url,
    headers: { get: (k) => (k === 'content-type' ? 'text/html; charset=utf-8' : null) },
    text: async () => body,
    json: async () => {
      throw new Error('not json');
    },
  });
  // Cloudflare's bot check
  const r1 = await resetread.webUsage(ctx, 'low', {
    findSession: findSession,
    webFetch: async () =>
      html(403, '<title>Just a moment...</title><script src="https://challenges.cloudflare.com/x"></script>'),
  });
  assert.strictEqual(r1.usage, null);
  assert.strictEqual(r1.needsHuman, 'captcha');
  // a redirect to the sign-in page (200, HTML)
  let filled = false;
  const r2 = await resetread.webUsage(ctx, 'high', {
    findSession: findSession,
    webFetch: async function (url, opts) {
      if (opts && opts.method && opts.method !== 'GET') filled = true;
      return html(200, '<h1>Log in</h1><input type="password">', 'https://claude.ai/login');
    },
  });
  assert.strictEqual(r2.needsHuman, 'password');
  assert.strictEqual(filled, false, 'nothing is posted to the sign-in page');
  const list = needshuman.list(ctx);
  assert.deepStrictEqual(list.map((n) => n.account + ':' + n.kind).sort(), ['high:password', 'low:captcha']);
  assert.ok(list.every((n) => /will not type, solve or approve/.test(n.text)));
  const ev = ledger.query(ctx, { kind: 'needs-human' });
  assert.strictEqual(ev.length, 2);
  // the same page again the same day: one notice, counted, no new ledger line
  await resetread.webUsage(ctx, 'low', {
    findSession: findSession,
    webFetch: async () => html(403, '<div class="cf-turnstile"></div>'),
  });
  assert.strictEqual(needshuman.list(ctx).find((n) => n.account === 'low').count, 2);
  assert.strictEqual(ledger.query(ctx, { kind: 'needs-human' }).length, 2);
  // an ordinary failure is not a notice
  const r3 = await resetread.webUsage(makeCtx(), 'x', {
    findSession: findSession,
    webFetch: async () => ({
      ok: false,
      status: 500,
      headers: { get: () => 'application/json' },
      text: async () => '{}',
    }),
  });
  assert.strictEqual(r3.needsHuman, undefined);
  assert.match(r3.reason, /answered 500/);
});

// ---- the UI data endpoint --------------------------------------------------------------------------

function get(url, headers, method) {
  return new Promise(function (resolve, reject) {
    const u = new URL(url);
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: u.pathname, method: method || 'GET', headers: headers || {} },
      function (res) {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode, body: b, type: res.headers['content-type'] }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('ui: GET /api/state returns quota, pace and notices; loopback only; read-only', async function () {
  const ctx = seed(['low', 'high']);
  needshuman.raise(ctx, {
    key: 'k1',
    source: 'browser',
    kind: 'captcha',
    account: 'low',
    text: 'a CAPTCHA',
    fix: 'sign in',
  });
  const deps = {
    quota: async () => [{ tool: 'claude', account: 'low', pool: '7d', used: 5, resetsAt: null, source: 'cached' }],
    pace: (c) => pace.pace(c, paceDeps()),
    loginNotices: () => [
      { key: 'claude-cli/high/cli', account: 'high', text: 'Claude CLI — high needs you now', fix: 'keyflip add high' },
    ],
  };
  const data = await d.uiData(ctx, deps);
  assert.deepStrictEqual(data.quota[0], {
    tool: 'claude',
    account: 'low',
    pool: '7d',
    used: 5,
    resetsAt: null,
    source: 'cached',
    reason: null,
  });
  assert.strictEqual(data.pace.next.account, 'low');
  assert.ok(data.pace.accounts.find((a) => a.account === 'high').recommendation);
  assert.deepStrictEqual(
    data.notices.map((n) => n.kind),
    ['captcha', 'login'],
  );
  assert.ok(!/@example\.test/.test(JSON.stringify(data)), 'no email address in the data');

  const ui = await d.serveUi(ctx, { port: 0, deps: deps });
  try {
    const r = await get(ui.url + '/api/state');
    assert.strictEqual(r.status, 200);
    assert.match(r.type, /application\/json/);
    const j = JSON.parse(r.body);
    assert.ok(Array.isArray(j.quota) && j.pace && Array.isArray(j.notices));
    const page = await get(ui.url + '/');
    assert.strictEqual(page.status, 200);
    assert.ok(!/<button|<form/i.test(page.body), 'the page has no buttons or forms');
    assert.strictEqual((await get(ui.url + '/api/state', { host: 'evil.example' })).status, 403);
    assert.strictEqual((await get(ui.url + '/api/state', {}, 'POST')).status, 405);
  } finally {
    await new Promise((r) => ui.server.close(r));
  }
});

// ---- status, the CLI and doctor --------------------------------------------------------------------

test('daemon status / doctor: not installed is said plainly; a dead daemon is a problem', async function () {
  const ctx = makeCtx();
  const out = [];
  const io = {
    JSON_MODE: false,
    print: (s) => out.push(s),
    jsonOut: (o) => out.push(JSON.stringify(o)),
    fail: (s) => out.push('FAIL ' + s),
  };
  const noLaunchd = { run: () => ({ code: 1, stdout: '' }), platform: 'linux' };
  await daemoncli.daemonCli(ctx, ['status'], io, { launchd: noLaunchd });
  assert.match(out[0], /not running/);
  assert.ok(
    out.some((l) => /^ {2}agent {7}down/.test(l)),
    out.join('\n'),
  );

  let r = await doctor.diagnose(ctx, { platform: 'linux' });
  let c = r.checks.find((x) => x.name === 'daemon');
  assert.ok(c, 'doctor has a daemon section');
  assert.strictEqual(c.ok, null);
  assert.match(c.fix, /keyflip daemon start/);

  // installed (plist on disk) but no live process
  const dctx = makeCtx({ platform: 'darwin' });
  fs.mkdirSync(path.dirname(d.plistPath(dctx.home)), { recursive: true });
  fs.writeFileSync(d.plistPath(dctx.home), '<plist/>');
  r = await doctor.diagnose(dctx, { platform: 'darwin' });
  c = r.checks.find((x) => x.name === 'daemon');
  assert.strictEqual(c.ok, false);
  assert.match(c.detail, /installed but not running/);

  // notices show in status and clear by key
  needshuman.raise(ctx, { key: 'k9', source: 'browser', kind: 'password', text: 'sign-in page' });
  out.length = 0;
  await daemoncli.daemonCli(ctx, ['notices'], io, {});
  assert.match(out[0], /k9/);
  out.length = 0;
  await daemoncli.daemonCli(ctx, ['clear', 'k9'], io, {});
  assert.deepStrictEqual(out, ['cleared k9']);
  assert.strictEqual(needshuman.list(ctx).length, 0);
});

test('daemon status / doctor: a periodic part whose last run failed is named, not shown as waiting for the next', async function () {
  const ctx = makeCtx();
  const live = process.pid;
  const row = (state, lastExit) => ({ state: state, pid: state === 'running' ? live : null, lastExit: lastExit });
  const exit = (code, signal) => ({ code: code, signal: signal || null, at: '2026-01-01T00:00:00.000Z' });
  const write = function (usage, sampled) {
    const parts = {};
    d.partNames(ctx).forEach(function (n) {
      // a service part keeps the exit of the run before its restart: that is no failed run
      parts[n] = d.PARTS[n].kind === 'service' ? row('running', exit(1)) : row('waiting', exit(0));
    });
    parts.usage = usage;
    parts['limit-watch'] = sampled;
    fs.writeFileSync(d.statePath(ctx), JSON.stringify({ pid: live, startedAt: '2026-01-01T00:00:00Z', parts: parts }));
  };
  const check = async () => (await doctor.diagnose(ctx, { platform: 'linux' })).checks.find((x) => x.name === 'daemon');
  write(row('waiting', exit(1)), row('waiting', exit(null, 'SIGTERM')));
  let c = await check();
  assert.strictEqual(c.ok, 'warn');
  assert.match(c.detail, /the last run failed: usage \(exit 1\), limit-watch \(signal SIGTERM\)/);
  assert.strictEqual(c.fix, 'keyflip daemon logs usage');
  const out = [];
  await daemoncli.daemonCli(
    ctx,
    ['status'],
    { print: (s) => out.push(s) },
    { launchd: { run: () => ({ code: 1, stdout: '' }), platform: 'linux' } },
  );
  assert.deepStrictEqual(
    out.filter((l) => /LAST RUN FAILED/.test(l)).map((l) => l.trim().split(/\s+/)[0]),
    ['usage', 'limit-watch'],
  );
  write(row('waiting', exit(0)), row('running', exit(0)));
  c = await check();
  assert.strictEqual(c.ok, true, c.detail);
});

test('state files the daemon and the agent write at the top of configDir are never accounts', async function () {
  const ctx = seed(['low']);
  // write each one the way its own module does
  needshuman.raise(ctx, { key: 'k', source: 'browser', kind: 'captcha', text: 'x' });
  await sup.tick(ctx, {
    nowMs: NOW,
    health: async () => ({ rows: [] }),
    renew: async () => ({ renewals: [] }),
    syncBack: () => [],
    syncForward: () => [],
    jobs: async () => [],
    tools: async () => [],
    pace: (c) => pace.pace(c, paceDeps()),
    useModel: false,
  });
  const s = d.createSupervisor(ctx, { spawn: fakeSpawner(), self: SELF, parts: ['runner'] });
  await s.start();
  await s.stop({ waitMs: 10 });
  ['daemon-record.json', 'agent-loop.json', 'pace-state.json', 'reset-cache.json', 'desktop-manual.json'].forEach(
    function (f) {
      fs.writeFileSync(path.join(ctx.configDir, f), '{}');
    },
  );
  assert.ok(fs.existsSync(d.statePath(ctx)) && fs.existsSync(needshuman.filePath(ctx)));
  assert.ok(fs.existsSync(path.join(ctx.configDir, sup.STATE_FILE)));
  assert.deepStrictEqual(profiles.list(ctx.configDir), ['low']);
});

test('doctor: token renewal counts keyflipd refresh-due as the renewal job', async function () {
  const ctx = seed(['low']);
  fs.writeFileSync(
    d.statePath(ctx),
    JSON.stringify({
      pid: process.pid,
      startedAt: new Date().toISOString(),
      parts: { 'refresh-due': { kind: 'periodic', state: 'waiting' } },
    }),
  );
  const r = await doctor.diagnose(ctx, { platform: 'linux' });
  const c = r.checks.find((x) => x.name === 'token renewal');
  assert.strictEqual(c.ok, true, JSON.stringify(c));
  assert.match(c.detail, /keyflipd/);
});

test('daemon start again: a failed re-start puts the old daemon back, else gives the folded jobs back', function () {
  const ctx = makeCtx({ platform: 'darwin' });
  const la = path.join(ctx.home, 'Library', 'LaunchAgents');
  fs.mkdirSync(la, { recursive: true });
  fs.writeFileSync(path.join(la, 'com.keyflip.refresh-daemon.plist'), '<plist/>');
  const loadedSet = new Set(['com.keyflip.refresh-daemon']);
  let daemonLoads = 'ok'; // 'ok' | 'fail'
  const run = function (cmd, args) {
    const label = args[1] && path.basename(args[args.length - 1], '.plist');
    if (cmd === 'launchctl' && args[0] === 'list')
      return loadedSet.has(args[1]) ? { code: 0, stdout: '"Label" = "' + args[1] + '";' } : { code: 113, stdout: '' };
    if (cmd === 'launchctl' && args[0] === 'unload') loadedSet.delete(label);
    if (cmd === 'launchctl' && args[0] === 'load') {
      if (label === d.LABEL && daemonLoads === 'fail') return { code: 5, stdout: '', stderr: 'Load failed' };
      loadedSet.add(label);
    }
    return { code: 0, stdout: '' };
  };
  const script = path.join(ctx.home, 'keyflip.js');
  fs.writeFileSync(script, '');
  const o = { run: run, platform: 'darwin', script: script, execPath: process.execPath };
  assert.strictEqual(d.start(ctx, o).ok, true);
  assert.deepStrictEqual([...loadedSet].sort(), [d.LABEL]);
  const firstPlist = fs.readFileSync(d.plistPath(ctx.home), 'utf8');
  // launchd refuses every load of the daemon now: the folded job comes back, the record goes
  daemonLoads = 'fail';
  const r = d.start(ctx, o);
  assert.strictEqual(r.ok, false);
  assert.match(r.detail, /separate jobs were loaded again: com\.keyflip\.refresh-daemon/);
  assert.ok(loadedSet.has('com.keyflip.refresh-daemon'), 'renewals keep running');
  assert.strictEqual(d.readRecord(ctx), null);
  assert.strictEqual(fs.existsSync(d.plistPath(ctx.home)), false);
  assert.ok(firstPlist.length > 0);
});
