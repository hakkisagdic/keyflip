// The runner's own timing of its passes and event loop (FAB-3938): loop-stats.json, `keyflip state`, `keyflip run status
// --runner` and the runner.slow ledger event. The process table is injected; no real process is started or signalled.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx, slow, assertPrivateMode } from './helpers.js';
import * as runner from '../src/runner.js';
import * as runnercli from '../src/runnercli.js';
import * as runnermcp from '../src/runnermcp.js';
import * as kfstate from '../src/kfstate.js';
import * as ledger from '../src/ledger.js';
import * as config from '../src/config.js';
import { createLoopStats, readLoopStats, fmtLoopStats, statsFile, p95Of } from '../src/runnerloopstats.js';

const MIN = 60 * 1000;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const stateDeps = { accounts: () => ({}), pendingSwitch: () => null, loginHealth: () => null, agent: () => null };

async function until(what, fn) {
  for (let i = 0; i < 400 * slow(); i++) {
    if (fn()) return;
    await wait(10);
  }
  assert.fail('never happened: ' + what);
}

function runningJob(ctx) {
  const id = 'j-20261222-120000-abcdef';
  const t = Date.now();
  const rec = {
    version: 1,
    id: id,
    owner: 'claude:loop',
    tool: 'claude',
    cmd: ['node', 'worker.js'],
    cwd: ctx.home,
    state: 'running',
    pid: 51001,
    pgid: 51001,
    startedAt: new Date(t).toISOString(),
    startedAtMs: t,
  };
  fs.mkdirSync(path.join(runner.runnerDir(ctx), 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(runner.runnerDir(ctx), 'jobs', id + '.json'), JSON.stringify(rec));
  return rec;
}

// serve() with an injected process table; `cpu` answers the idle pass's narrow ps.
function serveWith(ctx, cpu, more) {
  const ac = new AbortController();
  const done = runner.serve(
    ctx,
    Object.assign(
      {
        pollMs: 20,
        handleSignals: false,
        signal: ac.signal,
        watch: () => ({ close() {} }),
        deps: { pidAlive: () => true, groupAlive: () => true, ps: [], psCpu: cpu, notifySend: async () => ({}) },
      },
      more,
    ),
  );
  return async () => {
    ac.abort();
    await done;
  };
}

// createLoopStats on clocks the test moves.
function clocked(dir, opts) {
  const clock = { mono: 5000, wall: Date.UTC(2026, 11, 22, 12, 0, 0) };
  const stats = createLoopStats(dir, Object.assign({ now: () => clock.mono, wallMs: () => clock.wall }, opts));
  const advance = (ms) => {
    clock.mono += ms;
    clock.wall += ms;
  };
  return { stats: stats, clock: clock, advance: advance };
}

const readFile = (ctx) => {
  try {
    return JSON.parse(fs.readFileSync(statsFile(runner.runnerDir(ctx)), 'utf8'));
  } catch {
    return null;
  }
};

test('serve: a pass that waits 300 ms for ps is measured, and the file appears after the write interval', async function () {
  const ctx = makeCtx();
  runningJob(ctx);
  const cpu = () => wait(300).then(() => [{ pid: 51001, pgid: 51001, cpuSec: 1 }]);
  const stop = serveWith(ctx, cpu, { loopStats: { sampleEveryMs: 20, writeEveryMs: 200 } });
  try {
    assert.strictEqual(readFile(ctx), null, 'no file before the interval');
    await until('an idle pass in the file', () => (readFile(ctx) || { idlePassMs: {} }).idlePassMs.count > 0);
    const st = readFile(ctx);
    assert.ok(st.idlePassMs.last >= 299, 'idle pass took ' + st.idlePassMs.last);
    assert.ok(st.idlePassMs.max >= st.idlePassMs.last);
    assert.ok(st.flagPassMs.count > 0 && st.loopDelayMs.count > 0);
    assert.strictEqual(typeof st.idlePassMs.p95, 'number');
    assert.ok(Date.parse(st.idlePassMs.since) <= Date.parse(st.at));
    assertPrivateMode(statsFile(runner.runnerDir(ctx)));
  } finally {
    await stop();
  }
});

test('serve: a pass that is due while the last one is busy is counted, and does not start', async function () {
  const ctx = makeCtx();
  runningJob(ctx);
  let calls = 0;
  let release = null;
  const cpu = function () {
    calls++;
    return new Promise((r) => (release = () => r([])));
  };
  // The flag pass comes only once here, so the skips are the idle pass's own.
  const stop = serveWith(ctx, cpu, {
    slowEveryMs: 3600 * 1000,
    idleSampleEveryMs: 40,
    psTimeoutMs: 60000,
    loopStats: { sampleEveryMs: 20, writeEveryMs: 40 },
  });
  try {
    await until('two skips', () => (readFile(ctx) || {}).overlapSkips >= 2);
    assert.strictEqual(calls, 1);
    assert.strictEqual(readFile(ctx).idlePassMs.count, 0);
  } finally {
    if (release) release();
    await stop();
  }
});

test('serve: a blocked event loop shows as loop delay', async function () {
  const ctx = makeCtx();
  const stop = serveWith(ctx, () => [], { loopStats: { sampleEveryMs: 20, writeEveryMs: 40 } });
  try {
    await until('a first file', () => (readFile(ctx) || { loopDelayMs: {} }).loopDelayMs.count > 0);
    const end = performance.now() + 200;
    while (performance.now() < end);
    await until('the delay in the file', () => readFile(ctx).loopDelayMs.max >= 150);
  } finally {
    await stop();
  }
  const after = fs.readFileSync(statsFile(runner.runnerDir(ctx)), 'utf8');
  await wait(100);
  assert.strictEqual(
    fs.readFileSync(statsFile(runner.runnerDir(ctx)), 'utf8'),
    after,
    'a stopped runner writes no more',
  );
});

test('p95 and max over a known series; the window drops old samples and keeps a bounded count', function () {
  assert.strictEqual(p95Of([]), null);
  assert.strictEqual(p95Of([7]), 7);
  assert.strictEqual(p95Of(Array.from({ length: 100 }, (_, i) => 100 - i)), 95);

  const { stats, clock, advance } = clocked('/nonexistent', { maxSamples: 50 });
  for (let i = 1; i <= 20; i++) stats.record('idlePassMs', i);
  assert.deepStrictEqual(stats.summary().idlePassMs, {
    last: 20,
    p95: 19,
    max: 20,
    count: 20,
    since: new Date(clock.wall).toISOString(),
  });
  assert.deepStrictEqual(stats.summary().flagPassMs, { last: null, p95: null, max: null, count: 0, since: null });

  advance(40 * MIN);
  stats.record('idlePassMs', 5);
  assert.strictEqual(stats.summary().idlePassMs.max, 20);
  advance(21 * MIN); // the first twenty are now 61 minutes old
  assert.strictEqual(stats.summary().idlePassMs.count, 1);
  assert.strictEqual(stats.summary().idlePassMs.max, 5);
  assert.strictEqual(stats.summary().idlePassMs.since, new Date(clock.wall - 21 * MIN).toISOString());

  for (let i = 0; i < 80; i++) stats.record('idlePassMs', i);
  assert.strictEqual(stats.summary().idlePassMs.count, 50);
});

test('the file is written at most once per interval, and what a write costs is in the next one', function () {
  const ctx = makeCtx();
  const dir = runner.runnerDir(ctx);
  fs.mkdirSync(dir, { recursive: true });
  const { stats, advance } = clocked(dir);
  assert.strictEqual(stats.maybeWrite(), false);
  advance(59 * 1000);
  assert.strictEqual(stats.maybeWrite(), false);
  advance(1000);
  assert.strictEqual(stats.maybeWrite(), true);
  assert.strictEqual(readFile(ctx).writeMs, null);
  assert.strictEqual(stats.maybeWrite(), false);
  advance(MIN);
  assert.strictEqual(stats.maybeWrite(), true);
  assert.strictEqual(readFile(ctx).writeMs, 0); // the clock of this test stands still during a write
});

test('keyflip state, its MCP tool and run status --runner show the numbers; a missing or old file is unknown', async function () {
  const ctx = makeCtx();
  const dir = runner.runnerDir(ctx);
  const cli = async function (json) {
    const out = { printed: [], json: null, failed: null };
    await runnercli.runCli(ctx, ['status', '--runner'], {
      JSON_MODE: !!json,
      print: (l) => out.printed.push(l),
      jsonOut: (o) => (out.json = o),
      fail: (m) => (out.failed = m),
    });
    assert.strictEqual(out.failed, null);
    return out;
  };
  const block = async () => (await kfstate.state(ctx, stateDeps)).runnerLoop;

  assert.deepStrictEqual(await block(), { status: 'unknown', reason: 'missing', ageSec: null });
  assert.deepStrictEqual((await cli()).printed, ['runner loop: unknown (missing loop-stats.json)']);

  fs.mkdirSync(dir, { recursive: true });
  const write = function (ageMs) {
    const c = clocked(dir, { wallMs: () => Date.now() - ageMs });
    [10, 20, 400].forEach((ms) => c.stats.record('idlePassMs', ms));
    c.stats.record('loopDelayMs', 3.26);
    c.stats.skip();
    c.advance(MIN);
    assert.ok(c.stats.maybeWrite());
  };
  write(20 * 1000);
  const st = await block();
  assert.strictEqual(st.status, 'ok');
  assert.ok(st.ageSec >= 20 && st.ageSec < 20 + 60 * slow());
  assert.deepStrictEqual(st.idlePassMs, { last: 400, p95: 400, max: 400 });
  assert.deepStrictEqual(st.loopDelayMs, { last: 3.3, p95: 3.3, max: 3.3 });
  assert.strictEqual(st.flagPassMs, null);
  assert.strictEqual(st.overlapSkips, 1);
  const human = await cli();
  assert.strictEqual(human.printed.length, 1);
  assert.match(
    human.printed[0],
    /^runner loop: idle pass 400\/400\/400 ms, flag pass not measured yet, loop delay 3\/3\/3 ms \(last\/p95\/max; 1 overlapping passes skipped; \d+ s old\)$/,
  );
  assert.strictEqual((await cli(true)).json.runnerLoop.status, 'ok');
  const tool = runnermcp.mcpTools.find((t) => t.name === 'keyflip_state');
  assert.strictEqual((await tool.run(ctx, {})).runnerLoop.idlePassMs.max, 400);

  write(5 * MIN + 5000);
  const old = await block();
  assert.strictEqual(old.status, 'unknown');
  assert.strictEqual(old.reason, 'stale');
  assert.ok(old.ageSec > 300);
  assert.ok(!('idlePassMs' in old), 'old numbers are left out');
  assert.match((await cli()).printed[0], /unknown \(stale/);

  fs.writeFileSync(statsFile(dir), '{"at":');
  assert.strictEqual((await block()).reason, 'unreadable');
  assert.match(fmtLoopStats(null), /unknown/);
  assert.strictEqual(readLoopStats(path.join(dir, 'none')).status, 'unknown');
});

test('runner.slow: one event in ten minutes over all series, above the limits only', function () {
  const seen = [];
  const { stats, advance } = clocked('/nonexistent', {
    limits: () => ({ passMs: 30000, loopMs: 2000 }),
    onSlow: (ev) => seen.push(ev),
  });
  stats.record('idlePassMs', 30000);
  stats.record('loopDelayMs', 2000);
  stats.record('flagPassMs', 2500); // the loop's limit is not the pass's
  assert.deepStrictEqual(seen, []);
  stats.record('loopDelayMs', 2500.4);
  assert.deepStrictEqual(seen, [{ series: 'loopDelayMs', ms: 2500, p95: 2500 }]);
  advance(9 * MIN);
  stats.record('idlePassMs', 90000);
  assert.strictEqual(seen.length, 1);
  advance(MIN);
  stats.record('idlePassMs', 90000);
  assert.strictEqual(seen.length, 2);
  assert.strictEqual(seen[1].series, 'idlePassMs');

  const off = [];
  const never = clocked('/nonexistent', { limits: () => ({ passMs: 0, loopMs: 0 }), onSlow: (ev) => off.push(ev) });
  never.stats.record('idlePassMs', 1e9);
  assert.deepStrictEqual(off, []);
});

test('serve: a slow pass is one runner.slow event in the ledger, with the configured limit', async function () {
  const ctx = makeCtx();
  runningJob(ctx);
  assert.strictEqual(config.get(ctx, 'runner.slowPassSec'), 30);
  assert.strictEqual(config.get(ctx, 'runner.slowLoopMs'), 2000);
  config.set(ctx, 'runner.slowPassSec', '0.05');
  config.set(ctx, 'runner.slowLoopMs', '0');
  let calls = 0;
  const cpu = function () {
    calls++;
    return wait(100).then(() => []);
  };
  const stop = serveWith(ctx, cpu, { idleSampleEveryMs: 0, loopStats: { sampleEveryMs: 20, writeEveryMs: 40 } });
  try {
    await until('three slow passes', () => calls >= 4);
  } finally {
    await stop();
  }
  const events = ledger.query(ctx, { kind: 'runner.slow' });
  assert.strictEqual(events.length, 1);
  assert.match(events[0].reason, /^series=(idle|flag)PassMs ms=\d+ p95=\d+$/);
  assert.strictEqual(events[0].surface, 'runner');
  assert.strictEqual(events[0].pid, process.pid);
});
