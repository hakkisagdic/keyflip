// Flagging orphaned and over-long runner jobs (FAB-3191 / 20261208-keyflip-runner-sahipsiz-is).
// All checks use temp config dirs and injected deps (ps, nowMs, pidAlive, kill, fs, notifySend / fetch);
// zero real processes are started or signalled.
import { test } from 'node:test';
import assert from 'node:assert';
import EventEmitter from 'events';
import fs from 'fs';
import path from 'path';
import { makeCtx, slow } from './helpers.js';
import * as runner from '../src/runner.js';
import * as runnercli from '../src/runnercli.js';
import * as ledger from '../src/ledger.js';
import * as notify from '../src/notify.js';
import * as config from '../src/config.js';
import * as kfstate from '../src/kfstate.js';

let seq = 0;
function fakeJob(ctx, fields) {
  const id =
    'j-20261208-120000-' +
    String(100000 + seq++)
      .slice(-6)
      .replace(/\d/g, (d) => 'abcdef0123'[d]);
  const now = Date.UTC(2026, 11, 8, 12, 0, 0);
  const rec = Object.assign(
    {
      version: 1,
      id: id,
      owner: 'claude:x',
      tool: 'claude',
      ownerName: 'x',
      label: null,
      cmd: ['node', 'worker.js'],
      cwd: ctx.home,
      log: null,
      critical: false,
      criticalLock: null,
      criticalSelf: false,
      state: 'running',
      pid: 40000 + seq,
      pgid: 40000 + seq,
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

function readNotices(ctx, owner) {
  const file = runner.flagNoticeFile(ctx, owner);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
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

test('1. cwd under ~/.Trash/ or /Volumes/*/.Trashes/ is flagged cwd-in-trash once, stopped, logged, noticed, and notified', async function () {
  const ctx = makeCtx();
  const trashCwd = path.join(ctx.home, '.Trash', 'old-worktree');
  fs.mkdirSync(trashCwd, { recursive: true });
  const nowMs = Date.UTC(2026, 11, 8, 12, 5, 0);
  const job = fakeJob(ctx, {
    owner: 'claude:x',
    tool: 'claude',
    cwd: trashCwd,
    pid: 41001,
    pgid: 41001,
    startedAtMs: nowMs - 300 * 1000,
    startedAt: new Date(nowMs - 300 * 1000).toISOString(),
  });

  // Enable the 'runner' notification event through config + webhook fetch double.
  assert.ok(notify.KNOWN_EVENTS.indexOf('runner') !== -1, 'runner is in notify.KNOWN_EVENTS');
  const webhookCalls = [];
  notify.setConfig(ctx, { webhook: 'https://hook.example/runner', events: ['runner'] });
  const fakeFetch = async function (url, init) {
    webhookCalls.push({ url: url, body: JSON.parse(init.body) });
    return { ok: true, status: 200 };
  };

  let procAlive = true;
  const killCalls = [];
  const deps = {
    nowMs: () => nowMs,
    pidAlive: (pid) => pid === 41001 && procAlive,
    ps: [{ pid: 41001, ppid: 1, pgid: 41001, etime: '05:00', ageSec: 300, command: 'node worker.js' }],
    kill: function (target, sig) {
      killCalls.push([target, sig]);
      if (target === -41001 && sig === 'SIGTERM') procAlive = false;
    },
    graceMs: 10,
    fetch: fakeFetch,
  };

  const state = { lastChecked: {}, lastOwnerEtime: {} };
  const res = await runner.checkFlags(ctx, state, { deps: deps });
  assert.strictEqual(res.checked, 1);
  assert.strictEqual(res.flagged, 1);

  const after = runner.readJob(ctx, job.id);
  assert.ok(after.flags && after.flags['cwd-in-trash'], 'cwd-in-trash flag recorded with ISO timestamp');
  assert.strictEqual(after.stopReason, 'cwd-in-trash');
  assert.strictEqual(after.state, 'exited');
  assert.deepStrictEqual(killCalls, [[-41001, 'SIGTERM']], 'stopped via recorded process group');

  assert.ok(ledger.KINDS.indexOf('runner.flag') !== -1, 'runner.flag is in ledger.KINDS');
  const flagEvents = ledger.query(ctx, { job: job.id, kind: 'runner.flag' });
  assert.strictEqual(flagEvents.length, 1);
  assert.strictEqual(flagEvents[0].result, 'cwd-in-trash');
  assert.strictEqual(flagEvents[0].owner, 'claude:x');
  assert.strictEqual(flagEvents[0].tool, 'claude');

  const notices = readNotices(ctx, 'claude:x');
  assert.strictEqual(notices.length, 1);
  assert.strictEqual(path.basename(runner.flagNoticeFile(ctx, 'claude:x')), 'claude_x.flags.jsonl');
  assert.strictEqual(notices[0].reason, 'cwd-in-trash');
  assert.strictEqual(notices[0].stopped, true);

  assert.strictEqual(webhookCalls.length, 1);
  assert.strictEqual(webhookCalls[0].body.event, 'runner');
  assert.match(webhookCalls[0].body.payload.message, /cwd is in the Trash - stopped/);

  // Also verify /Volumes/*/.Trashes/ detection via injected fs.realpathSync.
  const volJob = fakeJob(ctx, {
    owner: 'agy:vol',
    tool: 'agy',
    cwd: '/Volumes/ExtSSD/.Trashes/501/deleted-wt',
    pid: 41002,
    pgid: 41002,
    startedAtMs: nowMs - 60 * 1000,
  });
  let volAlive = true;
  const volKills = [];
  const volNotify = [];
  await runner.checkFlags(
    ctx,
    { lastChecked: {}, lastOwnerEtime: {} },
    {
      deps: {
        nowMs: () => nowMs,
        pidAlive: (pid) => pid === 41002 && volAlive,
        ps: [{ pid: 41002, ppid: 1, pgid: 41002, etime: '01:00', ageSec: 60, command: 'node worker.js' }],
        kill: function (target, sig) {
          volKills.push([target, sig]);
          if (target === -41002) volAlive = false;
        },
        graceMs: 10,
        fs: {
          realpathSync: (p) => p,
        },
        notifySend: async (c, ev, payload) => {
          volNotify.push({ ev: ev, payload: payload });
          return { sent: true };
        },
      },
    },
  );
  assert.ok(runner.readJob(ctx, volJob.id).flags['cwd-in-trash']);
  assert.strictEqual(runner.readJob(ctx, volJob.id).stopReason, 'cwd-in-trash');
  assert.deepStrictEqual(volKills, [[-41002, 'SIGTERM']]);
  assert.strictEqual(volNotify.length, 1);
  assert.strictEqual(volNotify[0].ev, 'runner');
});

test('2. removed cwd (not in Trash) is flagged cwd-missing and NOT stopped', async function () {
  const ctx = makeCtx();
  const missingCwd = path.join(ctx.home, 'gone-worktree');
  const nowMs = Date.UTC(2026, 11, 8, 12, 10, 0);
  const job = fakeJob(ctx, {
    owner: 'codex:build',
    tool: 'codex',
    cwd: missingCwd,
    pid: 42001,
    pgid: 42001,
    startedAtMs: nowMs - 120 * 1000,
  });

  const kills = [];
  const notifies = [];
  const res = await runner.checkFlags(
    ctx,
    { lastChecked: {}, lastOwnerEtime: {} },
    {
      deps: {
        nowMs: () => nowMs,
        pidAlive: () => true,
        kill: (t, s) => kills.push([t, s]),
        notifySend: async (_c, ev, payload) => {
          notifies.push({ ev: ev, payload: payload });
          return { sent: true };
        },
      },
    },
  );
  assert.strictEqual(res.flagged, 1);
  const after = runner.readJob(ctx, job.id);
  assert.ok(after.flags['cwd-missing']);
  assert.strictEqual(after.state, 'running', 'job is NOT stopped');
  assert.strictEqual(after.stopReason, undefined);
  assert.deepStrictEqual(kills, []);
  assert.strictEqual(ledger.query(ctx, { job: job.id, kind: 'runner.flag' }).length, 1);
  assert.strictEqual(readNotices(ctx, 'codex:build').length, 1);
  assert.strictEqual(notifies.length, 1);
  assert.strictEqual(notifies[0].ev, 'runner');
});

test('3. owner-gone flags when ownerPid is dead or reused (>5s drift), throttles ps to 10m, and stays clean when alive with same start time', async function () {
  const ctx = makeCtx();
  const baseMs = Date.UTC(2026, 11, 8, 12, 0, 0);
  const ownerStartMs = baseMs - 10 * 60 * 1000;

  // Case A: ownerPid dead -> flagged owner-gone, not stopped, no ps call.
  const deadOwnerJob = fakeJob(ctx, {
    owner: 'claude:dead',
    tool: 'claude',
    pid: 43001,
    pgid: 43001,
    ownerPid: 7001,
    ownerStartedAtMs: ownerStartMs,
    startedAtMs: baseMs,
    light: false,
    lightBy: null,
  });
  const psCallsDead = [];
  const kills = [];
  await runner.checkFlags(
    ctx,
    { lastChecked: {}, lastOwnerEtime: {} },
    {
      deps: {
        nowMs: () => baseMs + 60 * 1000,
        pidAlive: (pid) => pid !== 7001,
        run: (cmd, args) => {
          psCallsDead.push([cmd].concat(args));
          return { code: 0, stdout: '' };
        },
        kill: (t, s) => kills.push([t, s]),
        notifySend: async () => ({ sent: true }),
      },
    },
  );
  const deadOwnerAfter = runner.readJob(ctx, deadOwnerJob.id);
  assert.ok(deadOwnerAfter.flags['owner-gone']);
  assert.strictEqual(deadOwnerAfter.state, 'running');
  assert.strictEqual(deadOwnerAfter.light, false);
  assert.strictEqual(deadOwnerAfter.lightBy, null);
  assert.strictEqual(deadOwnerAfter.flags['idle-light'], undefined);
  assert.deepStrictEqual(kills, []);
  assert.deepStrictEqual(psCallsDead, [], 'does not invoke ps when ownerPid is already dead');

  // Case B: ownerPid alive with same start time -> NOT flagged; ps called with -o etime= -p 7002 and throttled 10m.
  let nowMs = baseMs + 2 * 60 * 1000;
  const sameOwnerJob = fakeJob(ctx, {
    owner: 'claude:same',
    tool: 'claude',
    pid: 43002,
    pgid: 43002,
    ownerPid: 7002,
    ownerStartedAtMs: ownerStartMs,
    startedAtMs: baseMs,
  });
  const psCallsSame = [];
  const sameState = { lastChecked: {}, lastOwnerEtime: {} };
  const sameDeps = {
    nowMs: () => nowMs,
    pidAlive: () => true,
    run: (cmd, args) => {
      psCallsSame.push([cmd].concat(args));
      // Elapsed time matches ownerStartMs within 2s.
      const sec = Math.round((nowMs - ownerStartMs) / 1000);
      const mm = Math.floor(sec / 60);
      const ss = sec % 60;
      return { code: 0, stdout: String(mm).padStart(2, '0') + ':' + String(ss).padStart(2, '0') + '\n' };
    },
    notifySend: async () => ({ sent: true }),
  };
  await runner.checkFlags(ctx, sameState, { deps: sameDeps });
  assert.strictEqual(runner.readJob(ctx, sameOwnerJob.id).flags, undefined);
  assert.deepStrictEqual(psCallsSame, [['ps', '-o', 'etime=', '-p', '7002']]);

  // 2 minutes later: slow check runs again, but owner etime is throttled for 10 minutes -> no second ps call.
  nowMs += 2 * 60 * 1000;
  await runner.checkFlags(ctx, sameState, { deps: sameDeps });
  assert.strictEqual(psCallsSame.length, 1, 'etime check throttled to once every 10 minutes');
  assert.strictEqual(runner.readJob(ctx, sameOwnerJob.id).flags, undefined);

  // Case C: ownerPid alive, start time 1h off (PID reused) -> flagged owner-gone.
  nowMs += 10 * 60 * 1000;
  sameDeps.run = (cmd, args) => {
    psCallsSame.push([cmd].concat(args));
    return { code: 0, stdout: '00:10\n' }; // started 10s ago vs ownerStartMs >24m ago
  };
  await runner.checkFlags(ctx, sameState, { deps: sameDeps });
  assert.strictEqual(psCallsSame.length, 2);
  assert.ok(runner.readJob(ctx, sameOwnerJob.id).flags['owner-gone']);
  assert.strictEqual(runner.readJob(ctx, sameOwnerJob.id).state, 'running');
});

test('4. over-ceiling: per-tool table (script 24h), --max-hours 2, --max-hours 0, and config runner.maxRunHours=1', async function () {
  const ctx = makeCtx();
  const t0 = Date.UTC(2026, 11, 8, 0, 0, 0);
  const H = 3600 * 1000;

  assert.strictEqual(runner.resolveMaxRunMs(ctx, 'agy'), 6 * H);
  assert.strictEqual(runner.resolveMaxRunMs(ctx, 'kiro'), 6 * H);
  assert.strictEqual(runner.resolveMaxRunMs(ctx, 'qoder'), 6 * H);
  assert.strictEqual(runner.resolveMaxRunMs(ctx, 'codex'), 6 * H);
  assert.strictEqual(runner.resolveMaxRunMs(ctx, 'cursor'), 6 * H);
  assert.strictEqual(runner.resolveMaxRunMs(ctx, 'claude'), 12 * H);
  assert.strictEqual(runner.resolveMaxRunMs(ctx, 'claude-desktop'), 12 * H);
  assert.strictEqual(runner.resolveMaxRunMs(ctx, 'chatgpt'), 12 * H);
  assert.strictEqual(runner.resolveMaxRunMs(ctx, 'script'), 24 * H);
  assert.strictEqual(runner.resolveMaxRunMs(ctx, 'other'), 24 * H);

  // script job: 24h ceiling -> not flagged at 24h, flagged after 24h.
  const scriptJob = fakeJob(ctx, {
    owner: 'script:nightly',
    tool: 'script',
    startedAtMs: t0,
    maxRunMs: runner.resolveMaxRunMs(ctx, 'script'),
  });
  let nowMs = t0 + 24 * H;
  const notifies = [];
  const state = { lastChecked: {}, lastOwnerEtime: {} };
  const deps = {
    nowMs: () => nowMs,
    pidAlive: () => true,
    notifySend: async (_c, ev, p) => {
      notifies.push({ ev: ev, p: p });
      return { sent: true };
    },
  };
  await runner.checkFlags(ctx, state, { deps: deps });
  assert.strictEqual(runner.readJob(ctx, scriptJob.id).flags, undefined, 'not flagged at exact 24h boundary');

  nowMs = t0 + 24 * H + 1000;
  await runner.checkFlags(ctx, state, { deps: deps });
  assert.strictEqual(runner.readJob(ctx, scriptJob.id).flags, undefined, 'throttled within 1 minute');

  nowMs = t0 + 24 * H + 60 * 1000;
  await runner.checkFlags(ctx, state, { deps: deps });
  assert.ok(runner.readJob(ctx, scriptJob.id).flags['over-ceiling'], 'flagged after 24h');
  assert.match(notifies[0].p.message, /running 24 h, over its 24 h ceiling/);

  // --max-hours 2 and --max-hours 0 via resolveMaxRunMs & submit.
  assert.strictEqual(runner.resolveMaxRunMs(ctx, 'script', '2'), 2 * H);
  assert.strictEqual(runner.resolveMaxRunMs(ctx, 'script', '0'), 0);
  const twoHJob = fakeJob(ctx, {
    owner: 'claude:two',
    tool: 'claude',
    startedAtMs: t0,
    maxRunMs: runner.resolveMaxRunMs(ctx, 'claude', 2),
  });
  const zeroHJob = fakeJob(ctx, {
    owner: 'claude:zero',
    tool: 'claude',
    startedAtMs: t0,
    maxRunMs: runner.resolveMaxRunMs(ctx, 'claude', 0),
  });
  nowMs = t0 + 2 * H;
  await runner.checkFlags(ctx, state, { deps: deps });
  assert.strictEqual(runner.readJob(ctx, twoHJob.id).flags, undefined);
  nowMs = t0 + 2 * H + 60 * 1000;
  await runner.checkFlags(ctx, state, { deps: deps });
  assert.ok(runner.readJob(ctx, twoHJob.id).flags['over-ceiling']);

  nowMs = t0 + 1000 * H;
  await runner.checkFlags(ctx, state, { deps: deps });
  assert.strictEqual(runner.readJob(ctx, zeroHJob.id).flags, undefined, '--max-hours 0 never flags');

  // runner.maxRunHours=1 overrides the table; negative refused; unset restores table.
  assert.strictEqual(config.get(ctx, 'runner.maxRunHours'), null);
  assert.throws(() => config.set(ctx, 'runner.maxRunHours', '-1'), /must be >= 0/);
  config.set(ctx, 'runner.maxRunHours', '1');
  assert.strictEqual(config.get(ctx, 'runner.maxRunHours'), 1);
  assert.strictEqual(runner.resolveMaxRunMs(ctx, 'script'), 1 * H);
  const cfgJob = fakeJob(ctx, {
    owner: 'script:cfg',
    tool: 'script',
    startedAtMs: t0,
    maxRunMs: runner.resolveMaxRunMs(ctx, 'script'),
  });
  nowMs = t0 + H + 1000;
  await runner.checkFlags(ctx, { lastChecked: {}, lastOwnerEtime: {} }, { deps: deps });
  assert.ok(runner.readJob(ctx, cfgJob.id).flags['over-ceiling']);
  config.unset(ctx, 'runner.maxRunHours');
  assert.strictEqual(runner.resolveMaxRunMs(ctx, 'script'), 24 * H);
});

test('5. a second tick does not flag, notify, notice or ledger the same (job, reason) again', async function () {
  const ctx = makeCtx();
  const nowStart = Date.UTC(2026, 11, 8, 12, 0, 0);
  let nowMs = nowStart + 10 * 60 * 1000;
  const job = fakeJob(ctx, {
    owner: 'claude:dup',
    tool: 'claude',
    cwd: path.join(ctx.home, 'does-not-exist'),
    startedAtMs: nowStart,
    maxRunMs: 12 * 3600 * 1000,
  });

  const notifies = [];
  const state = { lastChecked: {}, lastOwnerEtime: {} };
  const deps = {
    nowMs: () => nowMs,
    pidAlive: () => true,
    notifySend: async (_c, ev, p) => {
      notifies.push({ ev: ev, p: p });
      return { sent: true };
    },
  };

  await runner.checkFlags(ctx, state, { deps: deps });
  nowMs += 2 * 60 * 1000; // past the 1-minute per-job throttle
  await runner.checkFlags(ctx, state, { deps: deps });

  assert.strictEqual(ledger.query(ctx, { job: job.id, kind: 'runner.flag' }).length, 1);
  assert.strictEqual(readNotices(ctx, 'claude:dup').length, 1);
  assert.strictEqual(notifies.length, 1);
});

test('6. enqueue records ownerPid from parent chain (keyflip run -> zsh -> kfrun python -> claude), none when absent, and --owner-pid wins', async function () {
  const ctx = makeCtx();
  const t0 = Date.UTC(2026, 11, 8, 12, 0, 0);

  const psTable = [
    { pid: 1, ppid: 0, pgid: 1, etime: '1-00:00:00', ageSec: 86400, command: '/sbin/launchd' },
    {
      pid: 200,
      ppid: 1,
      pgid: 200,
      etime: '01:00:00',
      ageSec: 3600,
      command: '/Users/someone/Library/Application Support/Claude/claude-code/2.1.0/claude --output-format stream-json',
    },
    { pid: 201, ppid: 200, pgid: 201, etime: '10:00', ageSec: 600, command: 'python3 kfrun.py' },
    { pid: 202, ppid: 201, pgid: 202, etime: '05:00', ageSec: 300, command: '/bin/zsh -c keyflip run' },
    { pid: 203, ppid: 202, pgid: 202, etime: '00:01', ageSec: 1, command: 'node bin/keyflip.js run' },
    { pid: 300, ppid: 1, pgid: 300, etime: '02:00', ageSec: 120, command: '/bin/zsh' },
    { pid: 301, ppid: 300, pgid: 300, etime: '00:01', ageSec: 1, command: 'node bin/keyflip.js run' },
  ];
  let psReads = 0;
  const deps = {
    ps: () => {
      psReads++;
      return psTable;
    },
    nowMs: () => t0,
  };

  const found = runner.findOwnerProcess(203, t0, null, deps);
  assert.strictEqual(psReads, 1, 'single process-table read at enqueue time');
  assert.deepStrictEqual(found, { ownerPid: 200, ownerStartedAtMs: t0 - 3600 * 1000 });

  assert.strictEqual(runner.findOwnerProcess(301, t0, null, deps), null, 'nothing found -> null');

  // Verify end-to-end through serve(fakeSpawn) + submit() + runnercli --owner-pid & --max-hours.
  const ac = new AbortController();
  let fakePid = 55000;
  const fakeSpawn = function () {
    const c = new EventEmitter();
    c.pid = ++fakePid;
    c.unref = function () {
      /* ignore */
    };
    return c;
  };
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fakeSpawn });
  try {
    const rChain = await runner.submit(
      ctx,
      { owner: 'claude:chain', cmd: ['sleep', '60'], cwd: ctx.home, callerPid: 203 },
      { deps: deps, nowMs: t0 },
    );
    assert.strictEqual(rChain.ownerPid, 200);
    assert.strictEqual(rChain.ownerStartedAtMs, t0 - 3600 * 1000);
    assert.strictEqual(rChain.maxRunMs, 12 * 3600 * 1000);

    const rNone = await runner.submit(
      ctx,
      { owner: 'script:noagent', cmd: ['sleep', '60'], cwd: ctx.home, callerPid: 301 },
      { deps: deps, nowMs: t0 },
    );
    assert.strictEqual('ownerPid' in rNone, false);
    assert.strictEqual('ownerStartedAtMs' in rNone, false);

    const rExplicit = await runner.submit(
      ctx,
      { owner: 'claude:override', cmd: ['sleep', '60'], cwd: ctx.home, callerPid: 203, ownerPid: 300, maxHours: '3' },
      { deps: deps, nowMs: t0 },
    );
    assert.strictEqual(rExplicit.ownerPid, 300);
    assert.strictEqual(rExplicit.ownerStartedAtMs, t0 - 120 * 1000);
    assert.strictEqual(rExplicit.maxRunMs, 3 * 3600 * 1000);

    const rEnv = await runner.submit(
      ctx,
      {
        owner: 'claude:env',
        cmd: ['sleep', '60'],
        cwd: ctx.home,
        callerPid: 203,
        env: { KEYFLIP_OWNER_PID: '300' },
      },
      { deps: deps, nowMs: t0 },
    );
    assert.strictEqual(rEnv.ownerPid, 300);

    const cliOut = runIo();
    await runnercli.runCli(
      ctx,
      ['--owner', 'claude:cli', '--owner-pid', '300', '--max-hours', '0', '--cwd', ctx.home, '--', 'sleep', '60'],
      cliOut.io,
    );
    assert.strictEqual(cliOut.out.failed, null);
    const cliJob = runner.readJob(ctx, cliOut.out.printed[0]);
    assert.strictEqual(cliJob.ownerPid, 300);
    assert.strictEqual(cliJob.maxRunMs, 0);
  } finally {
    ac.abort();
    await srv;
  }
});

test('7. a failing fs check inside serve() does not stop the runner loop', async function () {
  const ctx = makeCtx();
  const nowMs = Date.UTC(2026, 11, 8, 12, 0, 0);
  const job = fakeJob(ctx, {
    owner: 'script:fault',
    tool: 'script',
    pid: 47001,
    pgid: 47001,
    startedAtMs: nowMs - 30 * 3600 * 1000,
    maxRunMs: 24 * 3600 * 1000,
  });

  let fsCalls = 0;
  const notifies = [];
  const ac = new AbortController();
  const srv = runner.serve(ctx, {
    pollMs: 25,
    handleSignals: false,
    signal: ac.signal,
    deps: {
      nowMs: () => nowMs,
      pidAlive: () => true,
      ps: [{ pid: 47001, ppid: 1, pgid: 47001, etime: '1-06:00:00', ageSec: 30 * 3600, command: 'node x.js' }],
      fs: {
        realpathSync: function () {
          fsCalls++;
          throw new Error('EIO simulated disk error');
        },
      },
      notifySend: async (_c, ev, p) => {
        notifies.push({ ev: ev, p: p });
        return { sent: true };
      },
    },
  });
  try {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const cur = runner.readJob(ctx, job.id);
      if (fsCalls >= 1 && cur && cur.flags && cur.flags['over-ceiling']) break;
      await new Promise((r) => setTimeout(r, 25));
    }
  } finally {
    ac.abort();
    const res = await srv;
    assert.deepStrictEqual(res, { ok: true, stopped: true });
  }

  const after = runner.readJob(ctx, job.id);
  assert.ok(fsCalls >= 1, 'fs check ran in serve() slow tick');
  assert.strictEqual(after.flags['cwd-missing'], undefined, 'fs error did not falsely flag cwd-missing');
  assert.ok(after.flags['over-ceiling'], 'subsequent checks on the same tick still completed');
  assert.strictEqual(notifies.length, 1);
});

test('8. CLI list/status show FLAG(...) next to state, --json includes flags, and keyflip state shows flagged block', async function () {
  const ctx = makeCtx();
  const t0 = Date.UTC(2026, 11, 8, 12, 0, 0);
  const flaggedAt = new Date(t0).toISOString();
  const j1 = fakeJob(ctx, {
    owner: 'claude:flagged',
    tool: 'claude',
    pid: 48001,
    pgid: 48001,
    light: false,
    lightBy: null,
    flags: { 'owner-gone': flaggedAt, 'over-ceiling': flaggedAt },
  });
  const j2 = fakeJob(ctx, {
    owner: 'script:clean',
    tool: 'script',
    pid: 48002,
    pgid: 48002,
  });

  const listHuman = runIo();
  await runnercli.runCli(ctx, ['list'], listHuman.io);
  assert.strictEqual(listHuman.out.failed, null);
  const line1 = listHuman.out.printed.find((l) => l.indexOf(j1.id) !== -1);
  const line2 = listHuman.out.printed.find((l) => l.indexOf(j2.id) !== -1);
  assert.match(line1, /\brunning FLAG\(owner-gone,over-ceiling\)/);
  assert.match(line1, /starter process gone \(session may live\)/);
  assert.ok(line2.indexOf('FLAG(') === -1);

  const statusHuman = runIo();
  await runnercli.runCli(ctx, ['status', j1.id], statusHuman.io);
  assert.match(statusHuman.out.printed[0], /\brunning FLAG\(owner-gone,over-ceiling\)/);

  const listJson = runIo();
  listJson.io.JSON_MODE = true;
  await runnercli.runCli(ctx, ['list'], listJson.io);
  assert.deepStrictEqual(listJson.out.json.jobs.find((j) => j.id === j1.id).flags, {
    'owner-gone': flaggedAt,
    'over-ceiling': flaggedAt,
  });

  const statusJson = runIo();
  statusJson.io.JSON_MODE = true;
  await runnercli.runCli(ctx, ['status', j1.id], statusJson.io);
  assert.deepStrictEqual(statusJson.out.json.job.flags, { 'owner-gone': flaggedAt, 'over-ceiling': flaggedAt });

  const st = await kfstate.state(ctx, {
    accounts: () => ({}),
    pendingSwitch: () => null,
    loginHealth: () => null,
    agent: () => null,
  });
  assert.strictEqual(st.flagged.length, 1);
  assert.deepStrictEqual(st.flagged[0], {
    id: j1.id,
    owner: 'claude:flagged',
    flags: { 'owner-gone': flaggedAt, 'over-ceiling': flaggedAt },
    reasons: ['owner-gone', 'over-ceiling'],
  });
  assert.deepStrictEqual(st.jobs.find((j) => j.id === j1.id).flags, {
    'owner-gone': flaggedAt,
    'over-ceiling': flaggedAt,
  });
  assert.strictEqual('flags' in st.jobs.find((j) => j.id === j2.id), false, 'unflagged job stays slim');
});

// ---- FAB-3801: submit and the runner loop must not scan the whole process table or every job record -----------

test('FAB-3801: findOwnerProcess asks ps about one pid per hop, never for the whole table', function () {
  const rows = {
    203: '  203   202   202       00:01 node bin/keyflip.js run',
    202: '  202   201   202       05:00 /bin/zsh -c keyflip run',
    201: '  201   200   201       10:00 python3 kfrun.py',
    200: '  200     1   200    01:00:00 /Applications/Claude.app/claude-code/2.1.0/claude --output-format stream-json',
  };
  const calls = [];
  const deps = {
    run: function (cmd, args) {
      calls.push(args.join(' '));
      const pid = Number(args[args.length - 1]);
      return { code: rows[pid] ? 0 : 1, stdout: rows[pid] ? rows[pid] + '\n' : '' };
    },
  };
  const t0 = Date.UTC(2026, 11, 11, 4, 0, 0);
  const found = runner.findOwnerProcess(203, t0, null, deps);
  assert.deepStrictEqual(found, { ownerPid: 200, ownerStartedAtMs: t0 - 3600 * 1000 });
  assert.strictEqual(calls.length, 4, calls.join(' | '));
  calls.forEach(function (c) {
    assert.ok(!/-ax/.test(c), 'no whole-table ps: ' + c);
    assert.match(c, /-p \d+$/);
  });
  // explicit owner pid: one call
  calls.length = 0;
  assert.strictEqual(runner.findOwnerProcess(203, t0, 201, deps).ownerPid, 201);
  assert.strictEqual(calls.length, 1);
});

test('FAB-3801: checkFlags with opts.ids reads only those records', async function () {
  const ctx = makeCtx();
  const now = Date.UTC(2026, 11, 8, 12, 0, 0);
  const tracked = fakeJob(ctx, { startedAtMs: now - 13 * 3600 * 1000 });
  const untracked = fakeJob(ctx, { startedAtMs: now - 13 * 3600 * 1000 });
  const deps = { nowMs: () => now, pidAlive: () => true, ps: [], kill: function () {}, graceMs: 10 };
  const res = await runner.checkFlags(ctx, { lastChecked: {}, lastOwnerEtime: {} }, { deps: deps, ids: [tracked.id] });
  assert.strictEqual(res.checked, 1);
  assert.ok(runner.readJob(ctx, tracked.id).flags['over-ceiling'], 'the tracked job is flagged');
  assert.ok(!(runner.readJob(ctx, untracked.id).flags || {})['over-ceiling'], 'a record not passed in is not read');
});

test('FAB-3801: waitingAhead reads the queue, a parked job carries its slot count, a request is picked up at once', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', '1');
  const ac = new AbortController();
  let fakePid = 61000;
  const fakeSpawn = function () {
    const c = new EventEmitter();
    c.pid = ++fakePid;
    c.unref = function () {};
    return c;
  };
  const alive = { pidAlive: () => true, groupAlive: () => true, ps: [] };
  // The queue watcher is injected: real file events can lag by many seconds on a loaded machine (that made this
  // test flaky). The tick is 60 s, so only the watcher callback can pick a request up within the bound below.
  let onEvent = null;
  let closed = false;
  const fakeWatch = function (_dir, cb) {
    onEvent = cb;
    return {
      close() {
        closed = true;
      },
    };
  };
  const srv = runner.serve(ctx, {
    pollMs: 60000,
    handleSignals: false,
    signal: ac.signal,
    spawn: fakeSpawn,
    deps: alive,
    watch: fakeWatch,
  });
  const pump = setInterval(function () {
    if (onEvent) onEvent('rename', 'request');
  }, 50);
  const k = slow();
  try {
    assert.strictEqual(typeof onEvent, 'function', 'serve armed the queue watcher');
    const t = Date.now();
    const first = await runner.submit(
      ctx,
      { owner: 'claude:a', cmd: ['sleep', '60'], cwd: ctx.home },
      { deps: alive, waitMs: 4000 * k },
    );
    assert.strictEqual(first.state, 'running');
    const second = await runner.submit(
      ctx,
      { owner: 'claude:b', cmd: ['sleep', '60'], cwd: ctx.home },
      { deps: alive, waitMs: 4000 * k },
    );
    const third = await runner.submit(
      ctx,
      { owner: 'claude:c', cmd: ['sleep', '60'], cwd: ctx.home },
      { deps: alive, waitMs: 4000 * k },
    );
    assert.ok(Date.now() - t < 3500 * k, 'picked up through the queue watcher: ' + (Date.now() - t) + ' ms');
    assert.strictEqual(second.state, 'waiting');
    assert.deepStrictEqual(second.waitSlots, { used: 1, max: 1 });
    assert.strictEqual(runner.waitingAhead(ctx, second.id), 0);
    assert.strictEqual(runner.waitingAhead(ctx, third.id), 1);
  } finally {
    clearInterval(pump);
    ac.abort();
    await srv;
  }
  assert.ok(closed, 'the watcher is closed when the runner stops');
});
