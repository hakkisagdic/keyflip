// FAB-4800 slice 2: after a Desktop restart that interrupted working sessions, record their
// Desktop session ids so a Claude Desktop scheduled task can offer to resume them. No test touches
// the real app or the real config: every restart side effect is injected.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx, assertPrivateMode, homeEnv, slow } from './helpers.js';
import * as config from '../src/config.js';
import * as dr from '../src/desktoprestart.js';
import * as autoswitch from '../src/autoswitch.js';
import * as desktopflow from '../src/kfagent/desktopflow.js';
import * as journal from '../src/kfagent/journal.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');

function resumePath(ctx) {
  return path.join(ctx.configDir, 'desktop-resume.json');
}

function fakeApp(opts) {
  opts = opts || {};
  const log = [];
  let running = opts.running !== false;
  return {
    log: log,
    deps: {
      isRunning: () => running,
      quit: () => {
        log.push('quit');
        running = false;
      },
      open: () => {
        log.push('open');
        running = true;
      },
      notify: async () => {},
      detector: {
        name: 'fake',
        check: () =>
          opts.busy
            ? { busy: true, reason: 'a session is working', sessions: opts.sessions || [], skipped: opts.skipped || 0 }
            : { busy: false, reason: 'idle', sessions: [], skipped: 0 },
      },
      kinds: {
        account: (ctx, target) => {
          log.push('apply:' + target);
          return { ok: true };
        },
      },
      waitMs: 20,
      pollMs: 2,
      tickMs: 1,
      sleep: async () => {},
    },
  };
}

function sessionFile(ctx, pid, body) {
  const dir = path.join(ctx.home, '.claude', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, pid + '.json'), JSON.stringify(Object.assign({ pid: pid }, body)));
}

function ledgerEvents(ctx) {
  const dir = path.join(ctx.configDir, 'ledger');
  let files = [];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  files
    .filter((f) => f.endsWith('.jsonl'))
    .forEach((f) => {
      fs.readFileSync(path.join(dir, f), 'utf8')
        .split('\n')
        .filter(Boolean)
        .forEach((line) => {
          try {
            out.push(JSON.parse(line));
          } catch {
            /* ignore */
          }
        });
    });
  return out;
}

test('a legacy restart records the busy session ids it interrupted, once, mode 0600', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  const T = 10 * 3600 * 1000;
  dr.request(ctx, { kind: 'account', target: 'gmail', exhausted: true }, { nowMs: T });
  const a = fakeApp({
    busy: true,
    sessions: ['sess-a', 'sess-b', 'sess-a'],
    skipped: 1,
  });
  const deps = Object.assign({}, a.deps, { nowMs: T, desktopAccount: () => 'old' });
  assert.strictEqual((await dr.processPending(ctx, deps)).state, 'deferred');
  const done = await dr.processPending(ctx, Object.assign({}, deps, { nowMs: T + 4 * 60 * 1000 }));
  assert.strictEqual(done.state, 'restarted');
  const p = resumePath(ctx);
  assertPrivateMode(p, 'desktop resume record');
  const rec = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.deepStrictEqual(rec.sessions, ['sess-a', 'sess-b'], 'deduped ids; a busy session without an id is skipped');
  assert.strictEqual(rec.skipped, 1, 'a busy session without hostSessionId is counted, not listed');
  assert.strictEqual(rec.from, 'old');
  assert.strictEqual(rec.to, 'gmail');
  assert.strictEqual(rec.at, T + 4 * 60 * 1000);
  const events = ledgerEvents(ctx).filter((e) => e.kind === 'desktop.resume-pending');
  assert.strictEqual(events.length, 1, 'one ledger event per record');
  assert.strictEqual(events[0].account, 'gmail');
});

test('the DEFAULT detector passes the interrupted session ids on to the record (FAB-4800)', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  const T = 10 * 3600 * 1000;
  // two pids that are alive: this test and its parent
  sessionFile(ctx, process.pid, { entrypoint: 'claude-desktop', status: 'busy', hostSessionId: 'local_real' });
  sessionFile(ctx, process.ppid, { entrypoint: 'claude-desktop', status: 'busy' });
  dr.request(ctx, { kind: 'account', target: 'gmail', exhausted: true }, { nowMs: T });
  const a = fakeApp();
  delete a.deps.detector;
  const run = () => assert.fail('a busy session answers first: no program is started');
  const deps = Object.assign({}, a.deps, { nowMs: T, desktopAccount: () => 'old', run: run });
  assert.strictEqual((await dr.processPending(ctx, deps)).state, 'deferred');
  assert.strictEqual(fs.existsSync(resumePath(ctx)), false);
  const done = await dr.processPending(ctx, Object.assign({}, deps, { nowMs: T + 4 * 60 * 1000 }));
  assert.strictEqual(done.state, 'restarted');
  const rec = JSON.parse(fs.readFileSync(resumePath(ctx), 'utf8'));
  assert.deepStrictEqual(rec.sessions, ['local_real']);
  assert.strictEqual(rec.skipped, 1);
});

test('sessions cut by a restart whose swap failed are recorded too, with no new account (FAB-4800)', async function () {
  for (const failed of [
    { ok: false, reason: 'made up' },
    { ok: false, outgoingUnsaved: true, reason: 'made up' },
  ]) {
    const ctx = makeCtx({ platform: 'darwin' });
    const T = 10 * 3600 * 1000;
    dr.request(ctx, { kind: 'account', target: 'gmail', exhausted: true }, { nowMs: T });
    const a = fakeApp({ busy: true, sessions: ['sess-a'] });
    a.deps.kinds = { account: () => failed };
    const deps = Object.assign({}, a.deps, { desktopAccount: () => 'old' });
    assert.strictEqual((await dr.processPending(ctx, Object.assign({ nowMs: T }, deps))).state, 'deferred');
    const done = await dr.processPending(ctx, Object.assign({ nowMs: T + 4 * 60 * 1000 }, deps));
    assert.strictEqual(done.state, 'apply-failed');
    assert.deepStrictEqual(a.log, ['quit', 'open']);
    const got = dr.resumePending(ctx, { nowMs: T + 5 * 60 * 1000 });
    assert.deepStrictEqual([got.sessions, got.from, got.to], [['sess-a'], 'old', null]);
  }
});

test('the sessions a restart cuts are written down before Claude quits, and taken back when it stays (FAB-4800)', async function () {
  const T = 10 * 3600 * 1000;
  const later = T + 4 * 60 * 1000;
  for (const quits of [true, false]) {
    const ctx = makeCtx({ platform: 'darwin' });
    const earlier = { at: T, from: 'x', to: 'old', sessions: ['earlier'], skipped: 1 };
    fs.writeFileSync(resumePath(ctx), JSON.stringify(earlier));
    dr.request(ctx, { kind: 'account', target: 'gmail', exhausted: true }, { nowMs: T });
    const a = fakeApp({ busy: true, sessions: ['sess-a'], skipped: 1 });
    const quit = a.deps.quit;
    let atQuit = null;
    a.deps.quit = function () {
      atQuit = JSON.parse(fs.readFileSync(resumePath(ctx), 'utf8')).sessions;
      if (quits) quit();
    };
    const deps = Object.assign({}, a.deps, { desktopAccount: () => 'old' });
    await dr.processPending(ctx, Object.assign({ nowMs: T }, deps));
    const done = await dr.processPending(ctx, Object.assign({ nowMs: later }, deps));
    assert.strictEqual(done.state, quits ? 'restarted' : 'quit-failed');
    assert.deepStrictEqual(atQuit, ['earlier', 'sess-a'], 'a process killed from here on loses nothing');
    const got = dr.resumePending(ctx, { nowMs: later });
    if (quits) assert.deepStrictEqual([got.sessions, got.to, got.skipped], [['earlier', 'sess-a'], 'gmail', 2]);
    else {
      const left = JSON.parse(fs.readFileSync(resumePath(ctx), 'utf8'));
      assert.deepStrictEqual([left.sessions, left.to, left.skipped], [['earlier'], 'old', 1], 'nothing was cut');
    }
    assert.strictEqual(ledgerEvents(ctx).filter((e) => e.kind === 'desktop.resume-pending').length, quits ? 1 : 0);
  }
});

test('the template of the resume task is there and holds no path of a machine (FAB-4800)', function () {
  const text = fs.readFileSync(path.join(__dirname, '..', 'docs', 'desktop-resume-task.md'), 'utf8');
  const prompt = text.split('\n').filter((l) => l.startsWith('>'));
  assert.ok(prompt.length > 5, 'the instruction itself, not only words about it');
  for (const part of ['keyflip desktop resume-pending --json', '--ack <id>', 'switching: true'])
    assert.ok(prompt.join('\n').includes(part), part);
  const ignored = config.get(makeCtx(), 'desktop.ignoreBusyTaskNames')[0];
  assert.ok(text.includes('`' + ignored + '`'), 'its name is the one that never counts as busy');
  assert.doesNotMatch(text, /\/Users\/|\/home\/|\/private\/|\/var\/|[A-Za-z]:\\/);
});

test('no record on a busy deferral, a failed quit, or desktop.resumeAfterSwitch=false', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  const T = 10 * 3600 * 1000;
  dr.request(ctx, { kind: 'account', target: 'gmail' }, { nowMs: T });
  const busy = fakeApp({ busy: true, sessions: ['s1'] });
  assert.strictEqual(
    (await dr.processPending(ctx, Object.assign({}, busy.deps, { nowMs: T, maxAgeMs: 0 }))).state,
    'deferred',
  );
  assert.strictEqual(fs.existsSync(resumePath(ctx)), false, 'a deferral records nothing');

  dr.request(ctx, { kind: 'account', target: 'gmail', exhausted: true }, { nowMs: T });
  const stuck = fakeApp();
  stuck.deps.quit = () => {};
  assert.strictEqual(
    (await dr.processPending(ctx, Object.assign({}, stuck.deps, { nowMs: T + 4 * 60 * 1000 }))).state,
    'quit-failed',
  );
  assert.strictEqual(fs.existsSync(resumePath(ctx)), false, 'a failed quit records nothing');

  config.set(ctx, 'desktop.resumeAfterSwitch', false);
  const ok = fakeApp({ busy: true, sessions: ['s2'] });
  dr.request(ctx, { kind: 'account', target: 'gmail', exhausted: true }, { nowMs: T });
  assert.strictEqual((await dr.processPending(ctx, Object.assign({}, ok.deps, { nowMs: T }))).state, 'deferred');
  assert.strictEqual(
    (await dr.processPending(ctx, Object.assign({}, ok.deps, { nowMs: T + 4 * 60 * 1000 }))).state,
    'restarted',
  );
  assert.strictEqual(fs.existsSync(resumePath(ctx)), false, 'the switch is off: nothing is written');
});

test('resume-pending: switching, ack one/both, 24 h expiry, and a damaged record', async function () {
  const ctx = makeCtx();
  const T = 20 * 3600 * 1000;
  fs.writeFileSync(resumePath(ctx), JSON.stringify({ at: T, from: 'old', to: 'new', sessions: ['s1', 's2'] }), {
    mode: 0o600,
  });
  const before = dr.resumePending(ctx, { nowMs: T + 1000 });
  assert.deepStrictEqual(before.sessions, ['s1', 's2']);
  assert.strictEqual(before.switching, false);

  const one = dr.resumePending(ctx, { nowMs: T + 1000, ack: ['s1'] });
  assert.deepStrictEqual(one.sessions, ['s2']);
  const two = dr.resumePending(ctx, { nowMs: T + 1000, ack: ['s2'] });
  assert.deepStrictEqual(two.sessions, []);
  assert.strictEqual(fs.existsSync(resumePath(ctx)), false, 'the last ack removes the file');

  fs.writeFileSync(resumePath(ctx), JSON.stringify({ at: T, from: 'old', to: 'new', sessions: ['s3'] }), {
    mode: 0o600,
  });
  dr.request(ctx, { kind: 'account', target: 'next' }, { nowMs: T + 1000 });
  const switching = dr.resumePending(ctx, { nowMs: T + 1000 });
  assert.strictEqual(switching.switching, true);
  assert.deepStrictEqual(switching.sessions, []);
  dr.clearPending(ctx, dr.readPending(ctx));

  assert.deepStrictEqual(
    dr.resumePending(ctx, { nowMs: T + 25 * 3600 * 1000 }).sessions,
    [],
    'older than 24 h is gone',
  );
  assert.strictEqual(fs.existsSync(resumePath(ctx)), false);

  fs.writeFileSync(resumePath(ctx), '{not json', { mode: 0o600 });
  assert.strictEqual(dr.resumePending(ctx, { nowMs: T }).damaged, true);
});

test('the journaled agent restart records ids captured at its turn edge', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  const T = 10 * 3600 * 1000;
  let running = true;
  let current = 'old';
  dr.request(
    ctx,
    { kind: 'account', target: 'gmail', reason: 'manual', source: dr.DESKTOP_MANUAL_SOURCE },
    { nowMs: T },
  );
  const r = await dr.processPending(ctx, {
    isRunning: () => running,
    quit: async () => {
      running = false;
      return { result: 'closed' };
    },
    open: () => {
      running = true;
    },
    notify: async () => {},
    hasDesktopLogin: () => true,
    desktopAccount: () => current,
    kinds: {
      account: (c, target) => {
        current = target;
        return { ok: true };
      },
    },
    sessions: async () => [
      { entrypoint: 'claude-desktop', status: 'busy', hostSessionId: 'agent-a', pid: 1 },
      { entrypoint: 'claude-desktop', status: 'waiting', hostSessionId: 'agent-b', pid: 2 },
      { entrypoint: 'claude-desktop', status: 'idle', hostSessionId: 'idle-one', pid: 3 },
      { entrypoint: 'cli', status: 'busy', hostSessionId: 'cli-one', pid: 4 },
    ],
    nowMs: T,
    turnWaitSeconds: 0,
    gate: false,
    waitMs: 20,
    pollMs: 2,
  });
  assert.strictEqual(r.state, 'restarted');
  const rec = JSON.parse(fs.readFileSync(resumePath(ctx), 'utf8'));
  assert.deepStrictEqual(rec.sessions, ['agent-a', 'agent-b']);
  assert.strictEqual(rec.from, 'old');
  assert.strictEqual(rec.to, 'gmail');
});

// ---- every end of the agent's flow after the quit (FAB-4800) ----

// An app whose account is spent asks for the switch itself: that goes through the agent with desktop.agent off too.
const T0 = 10 * 3600 * 1000;
function spentApp(ctx, over) {
  const s = { running: true, current: 'old', log: [] };
  dr.request(
    ctx,
    { kind: 'account', target: 'gmail', reason: 'autoswitch', source: dr.DESKTOP_QUOTA_SOURCE, exhausted: true },
    { nowMs: T0 },
  );
  s.deps = Object.assign(
    {
      isRunning: () => s.running,
      quit: () => {
        s.log.push('quit');
        s.running = false;
      },
      open: () => {
        s.log.push('open');
        s.running = true;
      },
      notify: async () => {},
      hasDesktopLogin: () => true,
      desktopAccount: () => s.current,
      kinds: {
        account: (c, target) => {
          s.current = target;
          return { ok: true };
        },
      },
      // They work until Claude is closed; nobody has started them again after it.
      sessions: async () =>
        s.log.length
          ? []
          : [
              { entrypoint: 'claude-desktop', status: 'busy', hostSessionId: 'cut-a', pid: 1 },
              { entrypoint: 'claude-desktop', status: 'busy', pid: 2 },
            ],
      gate: false,
      waitMs: 20,
      openWaitMs: 20,
      pollMs: 2,
    },
    over && over(s),
  );
  s.tick = (min) => dr.processPending(ctx, Object.assign({ nowMs: T0 + min * 60 * 1000 }, s.deps));
  return s;
}
const refuse = (extra) => () => ({
  kinds: { account: () => Object.assign({ ok: false, reason: 'made up' }, extra) },
});
// The app comes up on a third account; the way back works or not.
const lands = (back) => (s) => ({
  kinds: {
    account: (c, target) => {
      if (target === 'old' && !back) return { ok: false, reason: 'made up' };
      s.current = target === 'old' ? 'old' : 'third';
      return { ok: true };
    },
  },
});

for (const end of [
  { name: 'the login could not be put in place', over: refuse(), result: 'apply-failed', to: null },
  { name: 'the old login was not saved', over: refuse({ outgoingUnsaved: true }), result: 'apply-failed', to: null },
  { name: 'rolled back', over: lands(true), result: 'rolled-back', to: null },
  { name: 'stopped', over: lands(false), result: 'stopped', to: null },
  { name: 'sign-in refused', over: () => ({ signedIn: async () => false }), result: 'sign-in-needed', to: 'gmail' },
])
  test('the agent records the sessions it cut, however the switch ended: ' + end.name, async function () {
    const ctx = makeCtx({ platform: 'darwin' });
    const s = spentApp(ctx, end.over);
    assert.strictEqual((await s.tick(0)).state, 'deferred', 'the busy session gets its grace');
    assert.strictEqual(fs.existsSync(resumePath(ctx)), false);
    await s.tick(4);
    assert.strictEqual(journal.listAll(ctx)[0].result, end.result);
    assert.deepStrictEqual(s.log.slice(0, 2), ['quit', 'open']);
    const got = dr.resumePending(ctx, { nowMs: T0 + 5 * 60 * 1000 });
    assert.deepStrictEqual([got.sessions, got.skipped, got.from, got.to], [['cut-a'], 1, 'old', end.to]);
  });

test('an aborted flow records the sessions it had cut (FAB-4800)', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  const s = spentApp(ctx);
  await s.tick(0);
  const open = s.deps.open;
  s.deps.open = () => {
    throw new Error('made-up crash');
  };
  await assert.rejects(s.tick(4), /made-up crash/);
  s.deps.open = open;
  const r = await desktopflow.abortFlow(ctx, {
    isRunning: s.deps.isRunning,
    quit: s.deps.quit,
    open: open,
    apply: s.deps.kinds.account,
    detect: () => ({ profile: s.current }),
    openWaitMs: 20,
    pollMs: 2,
    now: () => T0 + 5 * 60 * 1000,
  });
  assert.strictEqual(r.aborted, true, r.reason);
  const rec = JSON.parse(fs.readFileSync(resumePath(ctx), 'utf8'));
  assert.deepStrictEqual([rec.sessions, rec.from, rec.to], [['cut-a'], 'old', null]);
});

test('a tick killed in the middle of the quit records the sessions only when Claude is gone (FAB-4800)', function () {
  for (const up of [true, false]) {
    const ctx = makeCtx({ platform: 'darwin' });
    ctx.run = () => ({ code: 0, stdout: up ? '4242 /Applications/Claude.app/Contents/MacOS/Claude\n' : '1 /sbin/x\n' });
    const j = journal.open(ctx, { target: 'gmail', nowMs: T0 });
    journal.advance(ctx, j.id, 'turn_edge', { nextStep: 'quit', nowMs: T0, busySessions: ['cut-a'] });
    autoswitch.closePreSwapJournalsOnTimeout(ctx, 'made up', T0 + 1000);
    assert.strictEqual(journal.read(ctx, j.id).result, 'tick-timeout');
    assert.strictEqual(fs.existsSync(resumePath(ctx)), !up, 'Claude running: ' + up);
  }
});

function appDataSession(ctx, hostId, body) {
  const dir = path.join(ctx.appDataDir, 'claude-code-sessions', 'acct', 'org');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, hostId + '.json'), JSON.stringify(body || {}));
}

test('scheduled-task runs do not count as busy; a normal busy session still does', function () {
  const nameCtx = makeCtx();
  sessionFile(nameCtx, 201, {
    entrypoint: 'claude-desktop',
    status: 'busy',
    name: 'keyflip-desktop-resume',
    hostSessionId: 'task-name',
  });
  assert.strictEqual(
    dr.sessionsDetector({ pidAlive: () => true }).check(nameCtx).busy,
    false,
    'no scheduled-task record: the ignored task name still works as a fallback',
  );

  const taskCtx = makeCtx({ appDataDir: true });
  sessionFile(taskCtx, 202, {
    entrypoint: 'claude-desktop',
    status: 'busy',
    hostSessionId: 'task-record',
  });
  appDataSession(taskCtx, 'task-record', { scheduledTaskId: 'sched-1' });
  assert.strictEqual(
    dr.sessionsDetector({ pidAlive: () => true }).check(taskCtx).busy,
    false,
    'a scheduledTaskId copy marks a task run',
  );

  const continuedCtx = makeCtx({ appDataDir: true });
  sessionFile(continuedCtx, 203, {
    entrypoint: 'claude-desktop',
    status: 'busy',
    name: 'normal work',
    hostSessionId: 'cont-1',
  });
  appDataSession(continuedCtx, 'cont-1', { scheduledTaskId: 'sched-2', scheduledRunContinued: true });
  const continued = dr.sessionsDetector({ pidAlive: () => true }).check(continuedCtx);
  assert.strictEqual(continued.busy, true, 'a continued scheduled run is normal work');
  assert.deepStrictEqual(continued.sessions, ['cont-1']);

  const busyCtx = makeCtx();
  sessionFile(busyCtx, 204, {
    entrypoint: 'claude-desktop',
    status: 'busy',
    name: 'normal work',
    sessionId: 'cli-id-never-recorded',
    hostSessionId: 'normal-1',
  });
  const r = dr.sessionsDetector({ pidAlive: () => true }).check(busyCtx);
  assert.strictEqual(r.busy, true, 'a normal busy session still holds the restart back');
  assert.deepStrictEqual(r.sessions, ['normal-1'], 'only hostSessionId is recorded, never sessionId');

  const noIdCtx = makeCtx();
  sessionFile(noIdCtx, 205, { entrypoint: 'claude-desktop', status: 'busy', name: 'no id' });
  const noId = dr.sessionsDetector({ pidAlive: () => true }).check(noIdCtx);
  assert.strictEqual(noId.busy, true);
  assert.deepStrictEqual(noId.sessions, []);
  assert.strictEqual(noId.skipped, 1, 'a busy session without hostSessionId is counted as skipped');
});

test('with a session record, a continued scheduled run is busy whatever its name (FAB-4800)', function () {
  const ctx = makeCtx({ appDataDir: true });
  sessionFile(ctx, 301, {
    entrypoint: 'claude-desktop',
    status: 'busy',
    name: 'keyflip-desktop-resume',
    hostSessionId: 'cont-name',
  });
  appDataSession(ctx, 'cont-name', { scheduledTaskId: 'sched-3', scheduledRunContinued: true });
  const r = dr.sessionsDetector({ pidAlive: () => true }).check(ctx);
  assert.strictEqual(r.busy, true, 'the record decides: a continued run is busy even with the ignored name');
  assert.deepStrictEqual(r.sessions, ['cont-name']);
});

test('a busy session with no session record falls back to the ignored names, also when the store exists (FAB-5035)', function () {
  const ctxA = makeCtx({ appDataDir: true });
  fs.mkdirSync(path.join(ctxA.appDataDir, 'claude-code-sessions', 'acct', 'org'), { recursive: true });
  sessionFile(ctxA, 401, {
    entrypoint: 'claude-desktop',
    status: 'busy',
    name: 'keyflip-desktop-resume',
    hostSessionId: 'local_not_in_store',
  });
  assert.strictEqual(
    dr.sessionsDetector({ pidAlive: () => true }).check(ctxA).busy,
    false,
    'an empty store folder with no record falls back to the ignored task name',
  );

  const ctxB = makeCtx({ appDataDir: true });
  fs.mkdirSync(path.join(ctxB.appDataDir, 'claude-code-sessions', 'acct', 'org'), { recursive: true });
  sessionFile(ctxB, 402, {
    entrypoint: 'claude-desktop',
    status: 'busy',
    name: 'normal work',
    hostSessionId: 'local_missing_2',
  });
  const missing = dr.sessionsDetector({ pidAlive: () => true }).check(ctxB);
  assert.strictEqual(missing.busy, true, 'a missing record never makes a session idle by itself');
  assert.deepStrictEqual(missing.sessions, ['local_missing_2']);

  const ctxC = makeCtx({ appDataDir: true });
  const dirC = path.join(ctxC.appDataDir, 'claude-code-sessions', 'acct', 'org');
  fs.mkdirSync(dirC, { recursive: true });
  fs.writeFileSync(path.join(dirC, 'local_broken.json'), '{not json');
  sessionFile(ctxC, 403, {
    entrypoint: 'claude-desktop',
    status: 'busy',
    name: 'keyflip-desktop-resume',
    hostSessionId: 'local_broken',
  });
  assert.strictEqual(
    dr.sessionsDetector({ pidAlive: () => true }).check(ctxC).busy,
    false,
    'a record copy that is not valid JSON counts as missing',
  );

  const ctxD = makeCtx({ appDataDir: true });
  sessionFile(ctxD, 404, {
    entrypoint: 'claude-desktop',
    status: 'busy',
    name: 'keyflip-desktop-resume',
    hostSessionId: 'local_array',
  });
  appDataSession(ctxD, 'local_array', []);
  assert.strictEqual(
    dr.sessionsDetector({ pidAlive: () => true }).check(ctxD).busy,
    false,
    'a record copy that is not an object counts as missing',
  );

  const ctxE = makeCtx({ appDataDir: true });
  fs.mkdirSync(path.join(ctxE.appDataDir, 'claude-code-sessions', 'acct', 'org'), { recursive: true });
  sessionFile(ctxE, 405, {
    entrypoint: 'claude-desktop',
    status: 'busy',
    name: 'keyflip-desktop-resume',
    hostSessionId: 'local_no_list',
  });
  assert.strictEqual(
    dr.sessionsDetector({ pidAlive: () => true, ignoreTaskNames: [] }).check(ctxE).busy,
    true,
    'the fallback honours the configured list; nothing is ignored by default',
  );
});

test('the journaled restart drops a recordless ignored-name session from the resume ids (FAB-5035)', async function () {
  const ctx = makeCtx({ platform: 'darwin', appDataDir: true });
  fs.mkdirSync(path.join(ctx.appDataDir, 'claude-code-sessions', 'acct', 'org'), { recursive: true });
  const T = 10 * 3600 * 1000;
  let running = true;
  let current = 'old';
  dr.request(
    ctx,
    { kind: 'account', target: 'gmail', reason: 'manual', source: dr.DESKTOP_MANUAL_SOURCE },
    { nowMs: T },
  );
  const r = await dr.processPending(ctx, {
    isRunning: () => running,
    quit: async () => {
      running = false;
      return { result: 'closed' };
    },
    open: () => {
      running = true;
    },
    notify: async () => {},
    hasDesktopLogin: () => true,
    desktopAccount: () => current,
    kinds: {
      account: (c, target) => {
        current = target;
        return { ok: true };
      },
    },
    sessions: async () => [
      { entrypoint: 'claude-desktop', status: 'busy', hostSessionId: 'agent-a', pid: 1 },
      {
        entrypoint: 'claude-desktop',
        status: 'busy',
        name: 'keyflip-desktop-resume',
        hostSessionId: 'local_not_in_store',
        pid: 5,
      },
    ],
    nowMs: T,
    turnWaitSeconds: 0,
    gate: false,
    waitMs: 20,
    pollMs: 2,
  });
  assert.strictEqual(r.state, 'restarted');
  const rec = JSON.parse(fs.readFileSync(resumePath(ctx), 'utf8'));
  assert.deepStrictEqual(rec.sessions, ['agent-a'], 'the recordless ignored-name session is not recorded for resume');
});

test('a busy detector answer with no ids still holds the restart back', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  const T = 10 * 3600 * 1000;
  let running = true;
  let current = 'old';
  dr.request(
    ctx,
    { kind: 'account', target: 'gmail', reason: 'manual', source: dr.DESKTOP_MANUAL_SOURCE },
    { nowMs: T },
  );
  const r = await dr.processPending(ctx, {
    isRunning: () => running,
    quit: async () => {
      running = false;
      return { result: 'closed' };
    },
    open: () => {
      running = true;
    },
    notify: async () => {},
    hasDesktopLogin: () => true,
    desktopAccount: () => current,
    kinds: {
      account: (c, target) => {
        current = target;
        return { ok: true };
      },
    },
    detector: {
      name: 'fake',
      check: () => ({ busy: true, reason: 'two sessions are working', sessions: [], skipped: 2 }),
    },
    nowMs: T,
    turnWaitSeconds: 3600,
    gate: false,
    waitMs: 20,
    pollMs: 2,
  });
  assert.strictEqual(r.state, 'deferred', 'a busy verdict without ids must never look idle');
  assert.strictEqual(fs.existsSync(resumePath(ctx)), false);
});

test("a second restart keeps the first record's unacked ids (merge, not replace)", function () {
  const ctx = makeCtx();
  const T = 10 * 3600 * 1000;
  dr.writeResumeRecord(ctx, { sessions: ['s1'], skipped: 1, from: 'a', to: 'b' }, { nowMs: T });
  dr.writeResumeRecord(ctx, { sessions: ['s2', 's1'], skipped: 2, from: 'b', to: 'c' }, { nowMs: T + 3600 * 1000 });
  const rec = JSON.parse(fs.readFileSync(resumePath(ctx), 'utf8'));
  assert.deepStrictEqual(rec.sessions, ['s1', 's2'], 'the live union keeps the unacked first-restart id');
  assert.strictEqual(rec.skipped, 3, 'skipped counts from both restarts are summed');
  assert.strictEqual(rec.from, 'b');
  assert.strictEqual(rec.to, 'c');
  assert.strictEqual(rec.at, T + 3600 * 1000);
});

test('a damaged record and a failed ack write are reported, never hidden as no sessions', function () {
  const ctx = makeCtx();
  const T = 10 * 3600 * 1000;
  fs.mkdirSync(resumePath(ctx));
  assert.strictEqual(dr.resumePending(ctx, { nowMs: T }).damaged, true, 'a non-ENOENT read error is damage');
  fs.rmdirSync(resumePath(ctx));

  dr.writeResumeRecord(ctx, { sessions: ['s1', 's2'], to: 'b' }, { nowMs: T });
  fs.chmodSync(ctx.configDir, 0o500);
  try {
    const r = dr.resumePending(ctx, { ack: ['s1'], nowMs: T + 1000 });
    assert.match(String(r.error), /ack/i, 'a failed ack write is an error');
  } finally {
    fs.chmodSync(ctx.configDir, 0o700);
  }
  const rec = JSON.parse(fs.readFileSync(resumePath(ctx), 'utf8'));
  assert.deepStrictEqual(rec.sessions, ['s1', 's2'], 'the unacked record still holds both ids');
});

test('CLI: a plain read takes no claude-desktop lock and reports switching (FAB-4800)', function () {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'keyflip-resume-lock-'));
  const cfgDir = path.join(home, '.config', 'keyflip');
  fs.mkdirSync(cfgDir, { recursive: true });
  const lock = path.join(cfgDir, '.lock-claude-desktop');
  try {
    fs.writeFileSync(
      path.join(cfgDir, 'desktop-resume.json'),
      JSON.stringify({ at: Date.now(), from: 'a', to: 'b', sessions: ['s1'] }),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      path.join(cfgDir, '.desktop-restart.json'),
      JSON.stringify({ actions: [{ kind: 'account', target: 'b' }], since: Date.now() }),
      { mode: 0o600 },
    );
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now(), token: 'test-held' }), {
      mode: 0o600,
    });
    const read = spawnSync(process.execPath, [BIN, 'desktop', 'resume-pending', '--json'], {
      encoding: 'utf8',
      timeout: 20000 * slow(),
      env: homeEnv(home),
    });
    assert.strictEqual(read.status, 0, read.stderr);
    assert.strictEqual(JSON.parse(read.stdout).switching, true, 'a switch holding the lock is not a lock error');
    assert.ok(fs.existsSync(lock), 'a read never takes or releases the switch lock');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('CLI: --ack with no id and any unknown option or word are usage errors with exit 1 (FAB-4800)', function () {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'keyflip-resume-use-'));
  fs.mkdirSync(path.join(home, '.config', 'keyflip'), { recursive: true });
  try {
    const cases = [
      ['desktop', 'resume-pending', '--ack'],
      ['desktop', 'resume-pending', '--ack', '--json'],
      ['desktop', 'resume-pending', '--bogus'],
      ['desktop', 'resume-pending', 'extra'],
    ];
    for (const args of cases) {
      const r = spawnSync(process.execPath, [BIN].concat(args), { encoding: 'utf8', env: homeEnv(home) });
      assert.strictEqual(r.status, 1, args.join(' ') + ' — ' + r.stderr);
      assert.match(r.stderr, /usage:/, args.join(' ') + ' names the usage');
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('CLI: resume-pending --json reports the record and exits 1 on a damaged file', function () {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'keyflip-resume-'));
  const cfgDir = path.join(home, '.config', 'keyflip');
  fs.mkdirSync(cfgDir, { recursive: true });
  const file = path.join(cfgDir, 'desktop-resume.json');
  try {
    fs.writeFileSync(file, JSON.stringify({ at: Date.now(), from: 'a', to: 'b', sessions: ['s1'] }), {
      mode: 0o600,
    });
    const ok = spawnSync(process.execPath, [BIN, 'desktop', 'resume-pending', '--json'], {
      encoding: 'utf8',
      env: homeEnv(home),
    });
    assert.strictEqual(ok.status, 0, ok.stderr);
    const out = JSON.parse(ok.stdout);
    assert.strictEqual(out.switching, false);
    assert.deepStrictEqual(out.sessions, ['s1']);

    fs.writeFileSync(file, '{broken', { mode: 0o600 });
    const bad = spawnSync(process.execPath, [BIN, 'desktop', 'resume-pending', '--json'], {
      encoding: 'utf8',
      env: homeEnv(home),
    });
    assert.strictEqual(bad.status, 1, 'a damaged record is an error');
    assert.match(bad.stdout, /error/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
