// FAB-2122: run every account to its real limit, switch at exhaustion. Everything on fakes: no account is
// switched, no job runs, no network.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as ls from '../src/limitswitch.js';
import * as lock from '../src/lock.js';
import * as pace from '../src/pace.js';
import * as pacecli from '../src/pacecli.js';
import * as profiles from '../src/profiles.js';
import * as ledger from '../src/ledger.js';

const NOW = Date.parse('2026-12-03T12:00:00Z');
const DAY = 24 * 3600 * 1000;

function blob(tag) {
  return JSON.stringify({
    claudeAiOauth: { accessToken: 'at-' + tag, refreshToken: 'rt-' + tag, expiresAt: NOW + DAY },
  });
}
function seed(names) {
  const ctx = makeCtx();
  names.forEach(function (n) {
    profiles.write(ctx.configDir, { name: n, oauthAccount: { emailAddress: n + '@example.test' } });
    ctx.store.setProfile(n, blob(n));
  });
  return ctx;
}
function info(pct, resetMs) {
  if (pct === null) return { status: 'unsupported', usage: null };
  return { status: 'ok', usage: { sevenDay: { pct: pct, resetsAt: new Date(resetMs).toISOString() } } };
}
// freeskynet (the one that just hit the limit), gmail 100 %, a sooner and a later account, a blind one
function deps(extra) {
  return Object.assign(
    {
      nowMs: NOW,
      infos: {
        spent: info(100, NOW + 1 * DAY),
        full: info(100, NOW + 3 * DAY),
        soon: info(40, NOW + 2 * DAY),
        late: info(70, NOW + 5 * DAY),
        blind: info(null),
      },
      resets: {},
      history: [],
      jobs: [],
      desktopAccount: null,
    },
    extra || {},
  );
}
const NAMES = ['spent', 'full', 'soon', 'late', 'blind'];

test('detect: the real usage-limit shapes, with the reset time', function () {
  const a = ls.detect('Claude AI usage limit reached|1796300000', { nowMs: 1796000000000 });
  assert.strictEqual(a.limit, true);
  assert.strictEqual(a.untilMs, 1796300000 * 1000);
  const b = ls.detect("You've hit your limit · resets 3pm (Europe/Istanbul)", { nowMs: NOW });
  assert.strictEqual(b.limit, true);
  assert.ok(b.untilMs > NOW);
  assert.strictEqual(ls.detect('Weekly limit reached ∙ resets Dec 4 at 10am (UTC)', { nowMs: NOW }).limit, true);
  assert.strictEqual(ls.detect('5-hour limit reached', { nowMs: NOW }).limit, true);
});

test('detect: a per-minute 429, an API-credit message and ordinary text are not a spent account', function () {
  assert.strictEqual(ls.detect('API Error: 429 {"type":"rate_limit_error"}').limit, false);
  assert.strictEqual(ls.detect('API Error: 429 {"type":"rate_limit_error"}').kind, 'rate');
  assert.strictEqual(ls.detect('Your credit balance is too low to access the Anthropic API').limit, false);
  assert.strictEqual(ls.detect('the job finished; usage was fine').limit, false);
  assert.strictEqual(ls.detect('').limit, false);
});

test('rank: headroom first, the LATEST reset first; blind accounts only as the last resort', async function () {
  const ctx = seed(NAMES);
  const r = await ls.pickNext(ctx, 'spent', deps());
  // full is at 100 % (rests); late resets in 5 d, soon in 2 d: the later reset first; blind is kept back
  assert.deepStrictEqual(
    r.order.map(function (x) {
      return x.account;
    }),
    ['late', 'soon'],
  );
  assert.strictEqual(r.account, 'late');
  assert.ok(r.skipped.some((s) => /^blind: usage unreadable/.test(s)));
  assert.ok(r.skipped.some((s) => /^full:/.test(s)));
});

test('rank: when nothing readable is left the unreadable account (yahoo) is the last resort', async function () {
  const ctx = seed(NAMES);
  const d = deps({ infos: Object.assign(deps().infos, { soon: info(100, NOW + DAY), late: info(100, NOW + DAY) }) });
  const r = await ls.pickNext(ctx, 'spent', d);
  assert.strictEqual(r.account, 'blind');
  assert.strictEqual(r.order[0].readable, false);
});

test('rank: no account left -> null, with the reasons', async function () {
  const ctx = seed(['spent', 'full']);
  const r = await ls.pickNext(ctx, 'spent', deps());
  assert.strictEqual(r.account, null);
  assert.match(r.reason, /no account has quota left/);
});

test('thresholds are off in run-to-limit mode: 99 % is not resting, only 100 % is', async function () {
  const ctx = seed(['x']);
  const base = deps({ accounts: ['x'], infos: { x: info(99, NOW + DAY) } });
  const normal = await pace.pace(ctx, Object.assign({}, base, { strategy: 'pace' }));
  assert.strictEqual(normal.accounts[0].recommendation, 'rest'); // the 5 % reserve
  process.env.KEYFLIP_SWITCH_ON_LIMIT = '1';
  try {
    const lim = await pace.pace(ctx, Object.assign({}, base, { strategy: 'pace' }));
    assert.notStrictEqual(lim.accounts[0].recommendation, 'rest');
    assert.strictEqual(lim.settings.hardStopPct, 100);
    assert.strictEqual(lim.settings.reservePct, 0);
    const full = await pace.pace(ctx, Object.assign({}, base, { infos: { x: info(100, NOW + DAY) } }));
    assert.strictEqual(full.accounts[0].recommendation, 'rest');
  } finally {
    delete process.env.KEYFLIP_SWITCH_ON_LIMIT;
  }
});

test('headless: a limit marks the account spent, picks the next and copies the session so --resume works', async function () {
  const ctx = seed(NAMES);
  const from = path.join(ctx.home, 'from');
  const to = path.join(ctx.home, 'to');
  const cwd = '/work/proj';
  const key = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  const sid = '11111111-2222-3333-4444-555555555555';
  fs.mkdirSync(path.join(from, 'projects', key, sid), { recursive: true });
  fs.writeFileSync(path.join(from, 'projects', key, sid + '.jsonl'), '{"a":1}\n');
  fs.writeFileSync(path.join(from, 'projects', key, sid, 'side.txt'), 'x');
  const r = await ls.switchHeadless(
    ctx,
    {
      from: 'spent',
      text: 'Claude AI usage limit reached|' + Math.floor((NOW + DAY) / 1000),
      sessionId: sid,
      cwd: cwd,
      owner: 'claude:cli-t',
    },
    Object.assign(deps(), { fromDir: from, toDir: to }),
  );
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.account, 'late');
  assert.strictEqual(r.transfer.copied, true);
  assert.strictEqual(fs.readFileSync(path.join(to, 'projects', key, sid + '.jsonl'), 'utf8'), '{"a":1}\n');
  assert.ok(fs.existsSync(path.join(to, 'projects', key, sid, 'side.txt')));
  assert.ok(pace.readState(ctx).spent.spent);
  const ev = ledger.query(ctx, { kind: 'limit.switch' });
  assert.strictEqual(ev.length, 1);
  assert.match(ev[0].reason, /spent -> late/);
});

test('headless: a session with no transcript yet is reported (rerun from scratch), a bad id is refused', async function () {
  const ctx = seed(NAMES);
  const dirs = { fromDir: path.join(ctx.home, 'a'), toDir: path.join(ctx.home, 'b') };
  const t = await ls.transferSession(ctx, { from: 'spent', to: 'late', sessionId: 'abc', cwd: '/x' }, dirs);
  assert.strictEqual(t.copied, false);
  assert.match(t.reason, /no transcript yet/);
  const bad = await ls.transferSession(ctx, { from: 'spent', to: 'late', sessionId: '../etc' }, dirs);
  assert.match(bad.reason, /no valid session id/);
});

test('headless: output that is no limit answer switches nothing', async function () {
  const ctx = seed(NAMES);
  const r = await ls.switchHeadless(ctx, { from: 'spent', text: 'all done' }, deps());
  assert.strictEqual(r.ok, false);
  assert.deepStrictEqual(pace.readState(ctx).spent, {});
});

test('never the paid API: with no account left nothing is switched and no failover is touched', async function () {
  const ctx = seed(['spent', 'full']);
  const r = await ls.switchHeadless(ctx, { from: 'spent', text: "You've hit your limit" }, deps());
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.switched, false);
  assert.strictEqual(ledger.query(ctx, { kind: 'limit.switch' })[0].result, 'no-account');
  const src = fs.readFileSync(new URL('../src/limitswitch.js', import.meta.url), 'utf8');
  assert.ok(!/failover|provider\.js|ANTHROPIC_API_KEY/.test(src.replace(/\/\/.*$/gm, '')));
});

test('interactive: the live login is swapped to the next account; a non-live session account is left alone', async function () {
  const ctx = seed(NAMES);
  const calls = [];
  const d = Object.assign(deps(), {
    activeAccount: 'spent',
    performSwitch: function (c, name, o) {
      calls.push([name, o.reason]);
    },
  });
  const r = await ls.switchInPlace(
    ctx,
    { account: 'spent', text: "You've hit your weekly limit", entrypoint: 'claude-desktop' },
    d,
  );
  assert.strictEqual(r.switched, true);
  assert.strictEqual(r.account, 'late');
  assert.strictEqual(r.desktop, true);
  assert.deepStrictEqual(
    calls.map((c) => c[0]),
    ['late'],
  );
  assert.match(
    ledger.query(ctx, { kind: 'limit.switch' })[0].reason,
    /desktop Code tab needs: keyflip late --only app/,
  );
  const other = await ls.switchInPlace(
    ctx,
    { account: 'full', text: "You've hit your weekly limit" },
    Object.assign({}, d, { activeAccount: 'spent' }),
  );
  assert.strictEqual(other.switched, false);
  assert.strictEqual(calls.length, 1);
});

test('hook: stop-failure swaps in place only in run-to-limit mode', async function () {
  const ctx = seed(NAMES);
  const calls = [];
  const io = {
    print() {},
    fail: (m) => {
      throw new Error(m);
    },
  };
  const limit = Object.assign(deps(), { activeAccount: 'spent', performSwitch: (c, n) => calls.push(n) });
  const stdin = JSON.stringify({ hook_event_name: 'StopFailure', error: "You've hit your weekly limit" });
  await pacecli.paceCli(ctx, ['hook', 'stop-failure'], io, {
    env: { KEYFLIP_ACCOUNT: 'spent' },
    stdin: stdin,
    limit: limit,
  });
  assert.deepStrictEqual(calls, []); // off: only the 429 is recorded
  assert.ok(pace.readState(ctx).spent.spent);
  await pacecli.paceCli(ctx, ['hook', 'stop-failure'], io, {
    env: { KEYFLIP_ACCOUNT: 'spent', KEYFLIP_SWITCH_ON_LIMIT: '1' },
    stdin: stdin,
    limit: limit,
  });
  assert.deepStrictEqual(calls, ['late']);
});

test('hook: the limit of a session with a login of its own is not put on the live account', async function () {
  const stdin = JSON.stringify({ hook_event_name: 'StopFailure', error: "You've hit your weekly limit" });
  for (const [own, counts] of [
    [{}, true],
    [{ ANTHROPIC_AUTH_TOKEN: 'FAKE-not-a-token' }, false],
    [{ CLAUDE_CODE_OAUTH_TOKEN: 'FAKE-not-a-token' }, false],
  ]) {
    const ctx = seed(NAMES);
    ctx.store.setLive(blob('spent'));
    const calls = [];
    await pacecli.paceCli(
      ctx,
      ['hook', 'stop-failure'],
      { print() {}, fail() {} },
      {
        env: Object.assign({ KEYFLIP_SWITCH_ON_LIMIT: '1' }, own),
        stdin: stdin,
        limit: Object.assign(deps(), { activeAccount: 'spent', performSwitch: (c, n) => calls.push(n) }),
      },
    );
    assert.deepStrictEqual(calls, counts ? ['late'] : [], Object.keys(own).join());
    assert.strictEqual(!!(pace.readState(ctx).spent || {}).spent, counts, Object.keys(own).join());
  }
});

test('watch: a transcript limit line on the live login swaps once; the same line never swaps twice', async function () {
  const ctx = seed(NAMES);
  const calls = [];
  const d = Object.assign(deps(), {
    activeAccount: 'spent',
    performSwitch: (c, n) => calls.push(n),
    limitSignal: async () => ({
      at: new Date(NOW - 60000).toISOString(),
      resetsAt: new Date(NOW + DAY).toISOString(),
      kind: 'seven_day',
    }),
  });
  assert.strictEqual((await ls.watch(ctx, { nowMs: NOW }, d)).state, 'off');
  const r = await ls.watch(ctx, { nowMs: NOW, force: true }, d);
  assert.strictEqual(r.state, 'switched');
  assert.deepStrictEqual(calls, ['late']);
  const again = await ls.watch(ctx, { nowMs: NOW, force: true }, d);
  assert.strictEqual(again.state, 'idle');
  assert.deepStrictEqual(calls, ['late']);
});

test('watch: a live reading at 100 % counts as exhausted; 99 % does not', async function () {
  const ctx = seed(NAMES);
  const calls = [];
  const base = Object.assign(deps(), {
    activeAccount: 'spent',
    performSwitch: (c, n) => calls.push(n),
    limitSignal: async () => null,
  });
  const at99 = await ls.watch(
    ctx,
    { nowMs: NOW, force: true },
    Object.assign({}, base, { readings: [{ account: 'spent', used: 99 }] }),
  );
  assert.strictEqual(at99.state, 'idle');
  const at100 = await ls.watch(
    ctx,
    { nowMs: NOW, force: true },
    Object.assign({}, base, {
      readings: [{ account: 'spent', used: 100, resetsAt: new Date(NOW + DAY).toISOString() }],
    }),
  );
  assert.strictEqual(at100.state, 'switched');
  assert.deepStrictEqual(calls, ['late']);
});

test('switchInPlace and stop-failure hook defer cleanly when pace-pick lock is held; watch retries on next tick', async function () {
  const ctx = seed(NAMES);
  const calls = [];
  const baseDeps = Object.assign(deps(), {
    activeAccount: 'spent',
    performSwitch: (c, n) => calls.push(n),
    limitSignal: async () => ({
      at: new Date(NOW - 60000).toISOString(),
      resetsAt: new Date(NOW + DAY).toISOString(),
      kind: 'seven_day',
    }),
  });

  const spyLock = function (acquireImpl) {
    const seen = [];
    return {
      calls: seen,
      lock: {
        acquire: function (configDir, opts) {
          seen.push(Object.assign({}, opts));
          return acquireImpl(configDir, opts);
        },
      },
    };
  };
  const busyAcquire = async function () {
    const err = new Error('lock busy');
    err.code = 'ELOCKED';
    throw err;
  };

  const held = await lock.acquire(ctx.configDir, { resource: 'pace-pick' });
  try {
    const swSpy = spyLock(lock.acquire);
    const r = await ls.switchInPlace(
      ctx,
      { account: 'spent', text: "You've hit your weekly limit" },
      Object.assign({}, baseDeps, { lockTimeoutMs: 150, lock: swSpy.lock }),
    );
    assert.deepStrictEqual(
      swSpy.calls.filter((o) => o && o.resource === 'pace-pick'),
      [{ resource: 'pace-pick', timeoutMs: 150 }],
    );
    assert.deepStrictEqual(r, { ok: false, switched: false, deferred: true, reason: 'deferred: lock busy' });
    assert.deepStrictEqual(calls, []);
    assert.deepStrictEqual(pace.readState(ctx).spent, {});
    assert.strictEqual(ledger.query(ctx, { since: '24h' }).length, 0);

    const defaultSpy = spyLock(busyAcquire);
    const rDefault = await ls.switchInPlace(
      ctx,
      { account: 'spent', text: "You've hit your weekly limit", source: 'limit-hook' },
      Object.assign({}, baseDeps, { lock: defaultSpy.lock }),
    );
    assert.strictEqual(ls.HOOK_LOCK_BUDGET_MS, 2000);
    assert.deepStrictEqual(
      defaultSpy.calls.filter((o) => o && o.resource === 'pace-pick'),
      [{ resource: 'pace-pick', timeoutMs: ls.HOOK_LOCK_BUDGET_MS }],
    );
    assert.deepStrictEqual(rDefault, { ok: false, switched: false, deferred: true, reason: 'deferred: lock busy' });
    assert.deepStrictEqual(calls, []);
    assert.deepStrictEqual(pace.readState(ctx).spent, {});
    assert.strictEqual(ledger.query(ctx, { since: '24h' }).length, 0);

    await assert.rejects(
      () =>
        ls.switchInPlace(
          ctx,
          { account: 'spent', text: "You've hit your weekly limit", source: 'limit-hook' },
          Object.assign({}, baseDeps, {
            lock: {
              acquire: async () => {
                throw new Error('EACCES: lock dir unreadable');
              },
            },
          }),
        ),
      /EACCES/,
    );

    let failed = null;
    const io = {
      print() {},
      fail: (m) => {
        failed = m;
      },
    };
    const stderrBuf = [];
    const stderr = { write: (s) => stderrBuf.push(String(s)) };
    const stdin = JSON.stringify({ hook_event_name: 'StopFailure', error: "You've hit your weekly limit" });
    const prevExit = process.exitCode;
    try {
      process.exitCode = undefined;
      const hookSpy = spyLock(lock.acquire);
      await pacecli.paceCli(ctx, ['hook', 'stop-failure'], io, {
        env: { KEYFLIP_ACCOUNT: 'spent', KEYFLIP_SWITCH_ON_LIMIT: '1' },
        stdin: stdin,
        lockTimeoutMs: 150,
        stderr: stderr,
        limit: Object.assign({}, baseDeps, { lock: hookSpy.lock }),
      });
      assert.strictEqual(process.exitCode, undefined, 'hook keeps exit 0');
      assert.deepStrictEqual(
        hookSpy.calls.filter((o) => o && o.resource === 'pace-pick'),
        [{ resource: 'pace-pick', timeoutMs: 150 }],
      );
      assert.strictEqual(failed, null);
      assert.match(stderrBuf.join(''), /deferred: lock busy/);
      assert.deepStrictEqual(calls, []);
      assert.deepStrictEqual(pace.readState(ctx).spent, {});

      const hookDefaultBuf = [];
      const hookDefaultSpy = spyLock(busyAcquire);
      await pacecli.paceCli(ctx, ['hook', 'stop-failure'], io, {
        env: { KEYFLIP_ACCOUNT: 'spent', KEYFLIP_SWITCH_ON_LIMIT: '1' },
        stdin: stdin,
        stderr: { write: (s) => hookDefaultBuf.push(String(s)) },
        limit: Object.assign({}, baseDeps, { lock: hookDefaultSpy.lock }),
      });
      assert.strictEqual(process.exitCode, undefined, 'hook keeps exit 0');
      assert.deepStrictEqual(
        hookDefaultSpy.calls.filter((o) => o && o.resource === 'pace-pick'),
        [{ resource: 'pace-pick', timeoutMs: 2000 }],
      );
      assert.match(hookDefaultBuf.join(''), /deferred: lock busy/);
      assert.deepStrictEqual(pace.readState(ctx).spent, {});

      const hookOffBuf = [];
      const hookOffSpy = spyLock(busyAcquire);
      await pacecli.paceCli(ctx, ['hook', 'stop-failure'], io, {
        env: { KEYFLIP_ACCOUNT: 'spent', KEYFLIP_SWITCH_ON_LIMIT: '0' },
        stdin: stdin,
        lockTimeoutMs: 150,
        stderr: { write: (s) => hookOffBuf.push(String(s)) },
        lock: hookOffSpy.lock,
        limit: baseDeps,
      });
      assert.strictEqual(process.exitCode, undefined, 'hook keeps exit 0');
      assert.deepStrictEqual(
        hookOffSpy.calls.filter((o) => o && o.resource === 'pace-pick'),
        [{ resource: 'pace-pick', timeoutMs: 150 }],
      );
      assert.match(hookOffBuf.join(''), /deferred: lock busy/);
      assert.deepStrictEqual(pace.readState(ctx).spent, {});

      const hookOffDefaultBuf = [];
      const hookOffDefaultSpy = spyLock(busyAcquire);
      await pacecli.paceCli(ctx, ['hook', 'stop-failure'], io, {
        env: { KEYFLIP_ACCOUNT: 'spent', KEYFLIP_SWITCH_ON_LIMIT: '0' },
        stdin: stdin,
        stderr: { write: (s) => hookOffDefaultBuf.push(String(s)) },
        lock: hookOffDefaultSpy.lock,
        limit: baseDeps,
      });
      assert.strictEqual(process.exitCode, undefined, 'hook keeps exit 0');
      assert.deepStrictEqual(
        hookOffDefaultSpy.calls.filter((o) => o && o.resource === 'pace-pick'),
        [{ resource: 'pace-pick', timeoutMs: 2000 }],
      );
      assert.match(hookOffDefaultBuf.join(''), /deferred: lock busy/);
      assert.deepStrictEqual(pace.readState(ctx).spent, {});
    } finally {
      process.exitCode = prevExit;
    }

    const watchSpy = spyLock(lock.acquire);
    const wr = await ls.watch(
      ctx,
      { nowMs: NOW, force: true },
      Object.assign({}, baseDeps, { lockTimeoutMs: 150, lock: watchSpy.lock }),
    );
    assert.deepStrictEqual(
      watchSpy.calls.filter((o) => o && o.resource === 'pace-pick'),
      [{ resource: 'pace-pick', timeoutMs: 150 }],
    );
    assert.strictEqual(wr.state, 'deferred');
    assert.strictEqual(wr.deferred, true);
    assert.ok(!fs.existsSync(path.join(ctx.configDir, 'limit-watch.json')), 'missed mark not marked handled');
  } finally {
    held.release();
  }

  const wr2 = await ls.watch(ctx, { nowMs: NOW, force: true }, baseDeps);
  assert.strictEqual(wr2.state, 'switched');
  assert.deepStrictEqual(calls, ['late']);
});
