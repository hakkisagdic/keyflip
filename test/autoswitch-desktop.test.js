// Autoswitch watches the Claude desktop app's own account and, at its threshold, records a pending
// desktop switch for the journaled agent flow. Fakes only: no real account, no app, no network.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as autosw from '../src/autoswitch.js';
import * as core from '../src/core.js';
import * as config from '../src/config.js';
import * as journal from '../src/kfagent/journal.js';
import * as ledger from '../src/ledger.js';
import * as dr from '../src/desktoprestart.js';
import * as history from '../src/history.js';
import * as notify from '../src/notify.js';
import { makeCtx, writeClaude } from './helpers.js';

function login(ctx, email, uid, tok) {
  writeClaude(ctx, { oauthAccount: { emailAddress: email }, userID: uid });
  ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: tok } }));
}
// a, b, c saved; the CLI ends on `cliOn`. Every listed profile also has a saved desktop login.
function accounts(t, cliOn, desktopLogins) {
  const ctx = makeCtx({ appDataDir: true });
  t.after(function () {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });
  const order = ['a', 'b', 'c'];
  const toks = { a: 'TA', b: 'TB', c: 'TC' };
  order.forEach(function (n, i) {
    login(ctx, n + '@x.com', 'u' + (i + 1), toks[n]);
    core.addCurrent(ctx);
  });
  login(ctx, cliOn + '@x.com', 'u' + (order.indexOf(cliOn) + 1), toks[cliOn]);
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  (desktopLogins || order).forEach(function (n) {
    fs.writeFileSync(path.join(ctx.configDir, 'app', n + '.json'), '{"oauth:tokenCacheV2":"x"}');
    fs.writeFileSync(path.join(ctx.configDir, 'app', n + '.cookies'), 'sessionKey');
  });
  return ctx;
}
// pct = utilization per access token
function usageFetch(pctByToken) {
  return async function (url, o) {
    const tok = o.headers.Authorization.replace('Bearer ', '');
    const pct = pctByToken[tok];
    if (pct === undefined) return { ok: false, status: 401 };
    return {
      ok: true,
      status: 200,
      json: async function () {
        return { five_hour: { utilization: pct } };
      },
    };
  };
}
function opts(over) {
  return Object.assign(
    {
      threshold: 95,
      strategy: 'best',
      nowMs: 1,
      cacheTtlMs: 0,
      desktopAccount: () => 'b',
      resolveIdentity: false,
      limitSignal: false,
      performSwitch: function () {
        throw new Error('the CLI must not be switched');
      },
    },
    over,
  );
}

function fakeApp(over) {
  over = over || {};
  const log = [];
  let running = over.running !== false;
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
      notify: async (_event, msg) => {
        log.push('notify:' + msg);
      },
      detector: {
        name: 'fake',
        check: () => (over.busy ? { busy: true, reason: over.busy } : { busy: false, reason: 'idle' }),
      },
      kinds: {
        account: (_ctx, target) => {
          log.push('apply:account:' + target + ':' + (running ? 'RUNNING' : 'closed'));
          return { ok: true };
        },
      },
      ui: null,
      waitMs: 30,
      pollMs: 5,
    },
  };
}

test('app account at 100%, CLI at 5%: a pending desktop switch to the best other profile, CLI untouched', async function (t) {
  const ctx = accounts(t, 'a'); // CLI on a (5%), app on b (100%)
  const r = await autosw.tick(ctx, opts({ fetch: usageFetch({ TA: 5, TB: 100, TC: 20 }) }));
  assert.strictEqual(r.state, 'below', 'the CLI result keeps its own state');
  assert.strictEqual(r.desktop.state, 'requested');
  assert.strictEqual(r.desktop.account, 'b');
  assert.strictEqual(r.desktop.target, 'a', 'best strategy: a has the most headroom');
  const pend = dr.readPending(ctx);
  assert.strictEqual(pend.actions.length, 1);
  assert.strictEqual(pend.actions[0].target, 'a');
  assert.strictEqual(pend.actions[0].source, 'desktop-quota');
  assert.strictEqual(pend.actions[0].reason, 'app quota');
  assert.strictEqual(core.currentEmail(ctx), 'a@x.com', 'the CLI active profile is unchanged');
});

test('an account whose saved desktop sign-in claude.ai refused is not picked: the next best is', async function (t) {
  const ctx = accounts(t, 'a');
  fs.mkdirSync(path.join(ctx.configDir, 'freshness'), { recursive: true });
  fs.writeFileSync(
    path.join(ctx.configDir, 'freshness', 'app-refused.json'),
    JSON.stringify({ a: { signedInAt: 5, at: '2026-12-23T15:47:48.000Z' } }),
  );
  const r = await autosw.tick(ctx, opts({ fetch: usageFetch({ TA: 5, TB: 100, TC: 20 }) }));
  assert.strictEqual(r.desktop.state, 'requested');
  assert.strictEqual(r.desktop.target, 'c');
});

test('an account whose saved desktop login has no session cookie is not picked: the next best is', async function (t) {
  const ctx = accounts(t, 'a');
  fs.writeFileSync(path.join(ctx.configDir, 'app', 'a.cookies'), 'no login here');
  const r = await autosw.tick(ctx, opts({ fetch: usageFetch({ TA: 5, TB: 100, TC: 20 }) }));
  assert.deepStrictEqual([r.desktop.state, r.desktop.target], ['requested', 'c']);
});

test('next-available picks the next profile in rotation order after the app account', async function (t) {
  const ctx = accounts(t, 'a');
  const r = await autosw.tick(ctx, opts({ strategy: 'next-available', fetch: usageFetch({ TA: 5, TB: 100, TC: 20 }) }));
  assert.strictEqual(r.desktop.state, 'requested');
  assert.strictEqual(r.desktop.target, 'c');
});

test('the status line says the agent switches it at a turn edge, whatever desktop.agent says', async function (t) {
  const ctx = accounts(t, 'a');
  const r = await autosw.tick(ctx, opts({ fetch: usageFetch({ TA: 5, TB: 100, TC: 20 }) }));
  assert.match(r.desktop.line, /turn edge, waiting up to 20 min/);
  assert.strictEqual(config.get(ctx, 'desktop.agent'), false, 'the flag is never switched on silently');
});

test('CLI at 100%, app below its threshold: the CLI result is what it was, with no desktop request', async function (t) {
  const fetch = usageFetch({ TA: 100, TB: 10, TC: 30 });
  const calls = [];
  const sw = (ctx) =>
    function (name) {
      calls.push(name);
      return core.performSwitch(ctx, name);
    };
  // baseline: the desktop evaluation switched off
  const c1 = accounts(t, 'a');
  const base = await autosw.tick(
    c1,
    opts({ fetch: fetch, performSwitch: sw(c1), desktop: false, desktopAccount: () => 'c' }),
  );
  // same scenario with it on (the app sits on c, which has headroom)
  const c2 = accounts(t, 'a');
  const on = await autosw.tick(c2, opts({ fetch: fetch, performSwitch: sw(c2), desktopAccount: () => 'c' }));
  assert.strictEqual(base.state, 'switched');
  assert.deepStrictEqual(on, base, 'byte-identical CLI result');
  assert.strictEqual(on.desktop, undefined);
  assert.strictEqual(dr.readPending(c2), null, 'autoswitch itself writes no desktop request after a CLI switch');
  assert.strictEqual(calls.length, 2);
});

test('CLI below and app below: desktop reports below and writes nothing', async function (t) {
  const ctx = accounts(t, 'a');
  const r = await autosw.tick(ctx, opts({ fetch: usageFetch({ TA: 5, TB: 40, TC: 20 }) }));
  assert.strictEqual(r.desktop.state, 'below');
  assert.strictEqual(r.desktop.headroom, 60);
  assert.strictEqual(dr.readPending(ctx), null);
});

test('no other profile with headroom and a desktop login: no-target, nothing written', async function (t) {
  const ctx = accounts(t, 'a');
  // everyone is over the line
  const r = await autosw.tick(ctx, opts({ fetch: usageFetch({ TA: 97, TB: 100, TC: 99 }) }));
  assert.strictEqual(r.desktop.state, 'no-target');
  assert.match(r.desktop.line, /no other account with a desktop login has headroom/);
  assert.strictEqual(dr.readPending(ctx), null);
  // headroom exists, but only on profiles that have no desktop login
  const ctx2 = accounts(t, 'a', ['b']);
  const r2 = await autosw.tick(ctx2, opts({ fetch: usageFetch({ TA: 5, TB: 100, TC: 20 }) }));
  assert.strictEqual(r2.desktop.state, 'no-target');
  assert.strictEqual(dr.readPending(ctx2), null);
  assert.strictEqual(core.currentEmail(ctx2), 'a@x.com');
});

test('an account a person chose while the switch waited for the lock stays, and no failover starts (FAB-4800)', async function (t) {
  const ctx = accounts(t, 'a');
  const r = await autosw.tick(
    ctx,
    opts({
      desktopAccount: () => null,
      fetch: usageFetch({ TA: 100, TB: 20, TC: 30 }),
      performSwitch: function (name, from) {
        core.performSwitch(ctx, 'c'); // `keyflip c` had the lock until now
        return autosw.switchFrom(ctx, name, from);
      },
      failover: {
        enabled: true,
        state: () => null,
        engage: () => assert.fail('the paid failover must not start'),
      },
    }),
  );
  assert.deepStrictEqual([r.state, r.target, r.waitUntil], ['deferred', 'b', undefined], JSON.stringify(r));
  assert.match(r.reason, /moved to c while this switch waited/);
  assert.strictEqual(core.currentEmail(ctx), 'c@x.com');
});

test("a person's pending request comes before the app quota, whatever account it is for (FAB-4800)", async function (t) {
  const ctx = accounts(t, 'a');
  dr.request(ctx, { kind: 'account', target: 'c', reason: 'keyflip_switch' }, { nowMs: 1 });
  const r = await autosw.tick(ctx, opts({ fetch: usageFetch({ TA: 5, TB: 100, TC: 99 }) })); // c is over the threshold
  assert.deepStrictEqual([r.desktop.state, r.desktop.target, r.desktop.pending], ['requested', 'c', true]);
  assert.strictEqual(dr.readPending(ctx).actions[0].target, 'c');
});

test('an unknown app account, or an unreadable reading, never switches anything', async function (t) {
  const ctx = accounts(t, 'a');
  const none = await autosw.tick(ctx, opts({ desktopAccount: () => null, fetch: usageFetch({ TA: 5, TB: 100 }) }));
  assert.strictEqual(none.desktop.state, 'unknown');
  const blind = await autosw.tick(ctx, opts({ fetch: usageFetch({ TA: 5, TC: 20 }) })); // b answers 401
  assert.strictEqual(blind.desktop.state, 'unknown');
  assert.strictEqual(dr.readPending(ctx), null);
});

test('autoswitch.appThreshold: default 95 for the app, independent of autoswitch.threshold', async function (t) {
  const ctx = accounts(t, 'a');
  const fetch = usageFetch({ TA: 5, TB: 96, TC: 20 }); // app at 96% used
  const follow = await autosw.tick(ctx, opts({ fetch: fetch }));
  assert.strictEqual(follow.desktop.threshold, 95, 'unset: the app default');
  assert.strictEqual(follow.desktop.state, 'requested');
  dr.clearPending(ctx, dr.readPending(ctx));
  config.set(ctx, 'autoswitch.threshold', '50');
  const cliOnly = await autosw.tick(ctx, opts({ fetch: usageFetch({ TA: 5, TB: 80, TC: 20 }) }));
  assert.strictEqual(cliOnly.desktop.threshold, 95, 'the CLI threshold does not move the app threshold');
  assert.strictEqual(cliOnly.desktop.state, 'below');
  // Exactly at the default (95 %) counts, with the CLI at 5 %.
  const atEdge = await autosw.tick(ctx, opts({ fetch: usageFetch({ TA: 5, TB: 95, TC: 20 }) }));
  assert.strictEqual(atEdge.desktop.state, 'requested', 'app at 95 % with the CLI at 5 % moves the app');
  assert.strictEqual(dr.readPending(ctx).actions.length, 1, 'exactly one pending desktop switch');
  dr.clearPending(ctx, dr.readPending(ctx));
  config.set(ctx, 'autoswitch.appThreshold', '100');
  const own = await autosw.tick(ctx, opts({ fetch: fetch }));
  assert.strictEqual(own.desktop.threshold, 100);
  assert.strictEqual(own.desktop.state, 'below');
  assert.strictEqual(dr.readPending(ctx), null);
});

test('a waiting request is kept, not re-chosen every tick; a recent completed flow blocks a new one', async function (t) {
  const ctx = accounts(t, 'a');
  const first = await autosw.tick(ctx, opts({ fetch: usageFetch({ TA: 5, TB: 99, TC: 20 }) }));
  assert.strictEqual(first.desktop.target, 'a');
  const since = dr.readPending(ctx).since;
  // c is now the better target, but the request already waiting for a valid one is not rewritten
  const again = await autosw.tick(ctx, opts({ nowMs: 2, fetch: usageFetch({ TA: 60, TB: 99, TC: 1 }) }));
  assert.strictEqual(again.desktop.state, 'requested');
  assert.strictEqual(again.desktop.target, 'a');
  assert.strictEqual(dr.readPending(ctx).since, since);

  // cooldown after a completed flow (desktop.minSwitchIntervalHours)
  const ctx2 = accounts(t, 'a');
  const j = journal.open(ctx2, { target: 'a', nowMs: 1 });
  journal.close(ctx2, j.id, 'completed', { nowMs: 1 });
  const cd = await autosw.tick(ctx2, opts({ nowMs: 2, fetch: usageFetch({ TA: 5, TB: 99, TC: 20 }) }));
  assert.strictEqual(cd.desktop.state, 'cooldown');
  assert.strictEqual(dr.readPending(ctx2), null);
});

test('a request raised at 99% is marked exhausted once the app account reaches 100% (FAB-4800)', async function (t) {
  const ctx = accounts(t, 'a');
  const first = await autosw.tick(ctx, opts({ fetch: usageFetch({ TA: 5, TB: 99, TC: 20 }) }));
  assert.strictEqual(first.desktop.state, 'requested');
  const before = dr.readPending(ctx);
  assert.ok(!before.actions[0].exhausted, '99 % is not exhausted');
  const later = await autosw.tick(ctx, opts({ nowMs: 2, fetch: usageFetch({ TA: 5, TB: 100, TC: 20 }) }));
  assert.strictEqual(later.desktop.state, 'requested');
  const after = dr.readPending(ctx);
  assert.strictEqual(after.actions[0].target, 'a');
  assert.strictEqual(after.actions[0].exhausted, true, 'the waiting request now gets the exhausted grace');
  assert.strictEqual(after.since, before.since, 'the wait is not restarted');
});

test('a switch already in its journaled flow is marked exhausted once the app account reaches 100% (FAB-5034)', async function (t) {
  const ctx = accounts(t, 'a');
  const r1 = await autosw.tick(ctx, opts({ nowMs: 1, fetch: usageFetch({ TA: 5, TB: 96, TC: 20 }) }));
  assert.strictEqual(r1.desktop.state, 'requested');
  const before = dr.readPending(ctx);
  assert.ok(!before.actions[0].exhausted, '96 % is not exhausted');

  const j = journal.open(ctx, { target: 'a', nowMs: 1 });
  journal.advance(ctx, j.id, 'turn_edge', {
    status: 'waiting',
    nextStep: 'turn_edge',
    nowMs: 1,
    turnWaitStartedAt: 1,
  });

  // Below 100% (99%), the open flow stays unmarked.
  const r2 = await autosw.tick(ctx, opts({ nowMs: 2, fetch: usageFetch({ TA: 5, TB: 99, TC: 20 }) }));
  assert.strictEqual(r2.desktop.state, 'requested');
  assert.strictEqual(r2.desktop.inFlight, true);
  assert.strictEqual(r2.desktop.target, 'a');
  assert.ok(!dr.readPending(ctx).actions[0].exhausted, '99 % keeps exhausted unset');

  // Unreadable usage (401) returns unknown and leaves the pending record untouched.
  const r3a = await autosw.tick(ctx, opts({ nowMs: 3, fetch: usageFetch({ TA: 5, TC: 20 }) }));
  assert.strictEqual(r3a.desktop.state, 'unknown');
  assert.ok(!dr.readPending(ctx).actions[0].exhausted);
  assert.strictEqual(dr.readPending(ctx).since, before.since);

  // Fetch error/timeout returns unknown and leaves the pending record untouched.
  const r3b = await autosw.tick(
    ctx,
    opts({
      nowMs: 3,
      fetch: async function () {
        throw new Error('timeout');
      },
    }),
  );
  assert.strictEqual(r3b.desktop.state, 'unknown');
  assert.ok(!dr.readPending(ctx).actions[0].exhausted);
  assert.strictEqual(dr.readPending(ctx).since, before.since);

  // Reaching 100% marks the pending action exhausted while keeping target, since, and open flow.
  const r4 = await autosw.tick(ctx, opts({ nowMs: 4, fetch: usageFetch({ TA: 5, TB: 100, TC: 20 }) }));
  assert.strictEqual(r4.desktop.state, 'requested');
  assert.strictEqual(r4.desktop.inFlight, true);
  assert.strictEqual(r4.desktop.target, 'a');
  assert.match(r4.desktop.line, /switch to a in progress/);
  const after = dr.readPending(ctx);
  assert.strictEqual(after.actions[0].exhausted, true);
  assert.strictEqual(after.actions[0].target, 'a');
  assert.strictEqual(after.since, before.since);
  assert.strictEqual(journal.listOpen(ctx).length, 1);

  // A second 100% tick is idempotent and does not rewrite the pending file.
  const pendingFile = path.join(ctx.configDir, dr.PENDING_FILE);
  fs.utimesSync(pendingFile, new Date(1700000000000), new Date(1700000000000));
  const mtimeBefore = fs.statSync(pendingFile).mtimeMs;
  const rawBefore = fs.readFileSync(pendingFile, 'utf8');
  const r5 = await autosw.tick(ctx, opts({ nowMs: 5, fetch: usageFetch({ TA: 5, TB: 100, TC: 20 }) }));
  assert.strictEqual(r5.desktop.state, 'requested');
  assert.strictEqual(r5.desktop.inFlight, true);
  assert.strictEqual(journal.listOpen(ctx).length, 1);
  assert.strictEqual(dr.readPending(ctx).actions[0].exhausted, true);
  assert.strictEqual(fs.statSync(pendingFile).mtimeMs, mtimeBefore);
  assert.strictEqual(fs.readFileSync(pendingFile, 'utf8'), rawBefore);

  // Open flow with missing pending record returns requested/inFlight and creates no pending file.
  dr.clearPending(ctx, dr.readPending(ctx));
  assert.strictEqual(dr.readPending(ctx), null);
  const r6 = await autosw.tick(ctx, opts({ nowMs: 6, fetch: usageFetch({ TA: 5, TB: 100, TC: 20 }) }));
  assert.strictEqual(r6.desktop.state, 'requested');
  assert.strictEqual(r6.desktop.inFlight, true);
  assert.strictEqual(dr.readPending(ctx), null);

  // Active-account-changed & full-target guards: a spent flow target or active account is not in pool.
  const ctx2 = accounts(t, 'c');
  const s1 = await autosw.tick(ctx2, opts({ nowMs: 1, fetch: usageFetch({ TA: 5, TB: 96, TC: 20 }) }));
  assert.strictEqual(s1.desktop.state, 'requested');
  const j2 = journal.open(ctx2, { target: 'a', nowMs: 1 });
  journal.advance(ctx2, j2.id, 'turn_edge', {
    status: 'waiting',
    nextStep: 'turn_edge',
    nowMs: 1,
    turnWaitStartedAt: 1,
  });
  const sMoved = await autosw.tick(
    ctx2,
    opts({
      nowMs: 2,
      desktopAccount: () => 'a',
      fetch: usageFetch({ TA: 100, TB: 100, TC: 100 }),
    }),
  );
  assert.strictEqual(sMoved.desktop.state, 'no-target');
  assert.ok(!dr.readPending(ctx2).actions[0].exhausted);
  const sFullTarget = await autosw.tick(ctx2, opts({ nowMs: 3, fetch: usageFetch({ TA: 100, TB: 100, TC: 20 }) }));
  assert.strictEqual(sFullTarget.desktop.inFlight, undefined);
  assert.strictEqual(sFullTarget.desktop.target, 'c');
});

test('chain: a flow opened at 96% gets the exhausted grace once the app account reaches 100%, and stays deferred without it (FAB-5034)', async function (t) {
  const T = 10 * 3600 * 1000;

  // Part A: app reaches 100% while the journaled flow is waiting at turn_edge.
  const ctx = accounts(t, 'a');
  const fa = fakeApp({ busy: 'Desktop Claude Code session(s) working: proj (busy)' });
  const t1 = await autosw.tick(ctx, opts({ nowMs: T, fetch: usageFetch({ TA: 5, TB: 96, TC: 20 }) }));
  assert.strictEqual(t1.desktop.state, 'requested');
  assert.ok(!dr.readPending(ctx).actions[0].exhausted);

  const p1 = await dr.processPending(ctx, Object.assign({}, fa.deps, { nowMs: T }));
  assert.strictEqual(p1.state, 'deferred');
  assert.match(p1.reason, /waiting at turn edge/);
  assert.strictEqual(journal.listOpen(ctx).length, 1);
  assert.strictEqual(fa.log.filter((l) => l === 'quit').length, 0);

  const t2 = await autosw.tick(ctx, opts({ nowMs: T + 30 * 1000, fetch: usageFetch({ TA: 5, TB: 100, TC: 20 }) }));
  assert.strictEqual(t2.desktop.state, 'requested');
  assert.strictEqual(t2.desktop.inFlight, true);
  assert.strictEqual(dr.readPending(ctx).actions[0].exhausted, true);

  const p2 = await dr.processPending(ctx, Object.assign({}, fa.deps, { nowMs: T + 60 * 1000 }));
  assert.strictEqual(p2.state, 'deferred');
  assert.match(p2.reason, /exhausted busy-session grace/);
  assert.strictEqual(fa.log.filter((l) => l === 'quit').length, 0);

  const p3 = await dr.processPending(ctx, Object.assign({}, fa.deps, { nowMs: T + 4 * 60 * 1000 }));
  assert.strictEqual(p3.state, 'restarted');
  assert.strictEqual(fa.log.filter((l) => l === 'quit').length, 1);
  assert.strictEqual(dr.readPending(ctx), null);
  assert.strictEqual(journal.listOpen(ctx).length, 0);

  // Part B: control without a 100% tick (account stays at 96%).
  const ctx2 = accounts(t, 'a');
  const fa2 = fakeApp({ busy: 'Desktop Claude Code session(s) working: proj (busy)' });
  const c1 = await autosw.tick(ctx2, opts({ nowMs: T, fetch: usageFetch({ TA: 5, TB: 96, TC: 20 }) }));
  assert.strictEqual(c1.desktop.state, 'requested');

  const cp1 = await dr.processPending(ctx2, Object.assign({}, fa2.deps, { nowMs: T }));
  assert.strictEqual(cp1.state, 'deferred');
  assert.match(cp1.reason, /waiting at turn edge/);

  const c2 = await autosw.tick(ctx2, opts({ nowMs: T + 30 * 1000, fetch: usageFetch({ TA: 5, TB: 96, TC: 20 }) }));
  assert.strictEqual(c2.desktop.state, 'requested');
  assert.strictEqual(c2.desktop.inFlight, true);
  assert.ok(!dr.readPending(ctx2).actions[0].exhausted);

  const cp2 = await dr.processPending(ctx2, Object.assign({}, fa2.deps, { nowMs: T + 60 * 1000 }));
  assert.strictEqual(cp2.state, 'deferred');
  assert.match(cp2.reason, /waiting at turn edge/);

  const cp3 = await dr.processPending(ctx2, Object.assign({}, fa2.deps, { nowMs: T + 270 * 1000 }));
  assert.strictEqual(cp3.state, 'deferred');
  assert.match(cp3.reason, /waiting at turn edge/);
  assert.strictEqual(fa2.log.filter((l) => l === 'quit').length, 0);
});

test('100% used overrides the minimum switch interval; 99% still waits for it', async function (t) {
  const ctx = accounts(t, 'a');
  const j = journal.open(ctx, { target: 'a', nowMs: 1 });
  journal.close(ctx, j.id, 'completed', { nowMs: 1 });
  const full = await autosw.tick(ctx, opts({ nowMs: 2, fetch: usageFetch({ TA: 5, TB: 100, TC: 20 }) }));
  assert.strictEqual(full.desktop.state, 'requested');
  assert.strictEqual(full.desktop.intervalOverridden, true);
  assert.match(full.desktop.line, /exhausted: interval overridden/);
  const pend = dr.readPending(ctx);
  assert.strictEqual(pend.actions[0].target, 'a');
  assert.strictEqual(pend.actions[0].exhausted, true);
  const events = ledger.query(ctx, { kind: 'desktop.switch' });
  assert.match(events[events.length - 1].reason, /exhausted: interval overridden/);

  // Below 100% the anti ping-pong interval still applies exactly as before.
  const ctx2 = accounts(t, 'a');
  const j2 = journal.open(ctx2, { target: 'a', nowMs: 1 });
  journal.close(ctx2, j2.id, 'completed', { nowMs: 1 });
  const nearly = await autosw.tick(ctx2, opts({ nowMs: 2, fetch: usageFetch({ TA: 5, TB: 99, TC: 20 }) }));
  assert.strictEqual(nearly.desktop.state, 'cooldown');
  assert.strictEqual(dr.readPending(ctx2), null);
});

test('100% used still honours stopped and quit-failed guards hidden behind a newer completed flow (FAB-5033)', async function (t) {
  const T = 10 * 3600 * 1000;

  // Subcase 1: stopped behind completed
  const ctx = accounts(t, 'a');
  const j1 = journal.open(ctx, { target: 'a', nowMs: T - 2 * 3600 * 1000 });
  journal.close(ctx, j1.id, 'stopped', { nowMs: T - 2 * 3600 * 1000 });
  const j2 = journal.open(ctx, { target: 'a', nowMs: T - 3600 * 1000 });
  journal.close(ctx, j2.id, 'completed', { nowMs: T - 3600 * 1000 });
  const r = await autosw.tick(ctx, opts({ nowMs: T, fetch: usageFetch({ TA: 5, TB: 100, TC: 20 }) }));
  assert.strictEqual(r.desktop.state, 'cooldown');
  assert.match(r.desktop.reason, /stopped switch/);
  assert.strictEqual(dr.readPending(ctx), null);

  // Subcase 2: quit-failed behind completed
  const ctx2 = accounts(t, 'a');
  const q1 = journal.open(ctx2, { target: 'a', nowMs: T - 10 * 60 * 1000 });
  journal.close(ctx2, q1.id, 'quit-failed', { nowMs: T - 10 * 60 * 1000 });
  const q2 = journal.open(ctx2, { target: 'a', nowMs: T - 5 * 60 * 1000 });
  journal.close(ctx2, q2.id, 'completed', { nowMs: T - 5 * 60 * 1000 });
  const r2 = await autosw.tick(ctx2, opts({ nowMs: T, fetch: usageFetch({ TA: 5, TB: 100, TC: 20 }) }));
  assert.strictEqual(r2.desktop.state, 'cooldown');
  assert.match(r2.desktop.reason, /did not quit last time/);
  assert.strictEqual(dr.readPending(ctx2), null);
});

test('the injected request seam receives the action with its desktop-quota marker', async function (t) {
  const ctx = accounts(t, 'a');
  const seen = [];
  const r = await autosw.tick(
    ctx,
    opts({
      fetch: usageFetch({ TA: 5, TB: 100, TC: 20 }),
      requestDesktop: function (to, action) {
        seen.push({ to: to.name, action: action });
        return true;
      },
    }),
  );
  assert.strictEqual(r.desktop.state, 'requested');
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].to, 'a');
  assert.strictEqual(seen[0].action.source, 'desktop-quota');
  assert.strictEqual(seen[0].action.email, null, 'names only, never an e-mail');
  assert.strictEqual(dr.readPending(ctx), null, 'the seam replaces the default writer');
});

test('limit (guarded): the app account is spent, the only other app-captured account is unreadable -> switch to it', async function (t) {
  const ctx = accounts(t, 'a', ['a', 'b']); // c has no desktop login
  config.set(ctx, 'autoswitch.appThreshold', '100');
  config.set(ctx, 'autoswitch.unknownTarget', 'guarded');
  const r = await autosw.tick(ctx, opts({ fetch: usageFetch({ TB: 100 }) })); // a and c unreadable (401)
  assert.strictEqual(r.desktop.state, 'requested');
  assert.strictEqual(r.desktop.target, 'a');
  assert.strictEqual(r.desktop.lastResort, true);
  const pend = dr.readPending(ctx);
  assert.strictEqual(pend.actions.length, 1);
  assert.strictEqual(pend.actions[0].target, 'a');
  assert.match(pend.actions[0].reason, /last resort/);
  const led = ledger.query(ctx, { kind: 'desktop.switch' });
  const evs = Array.isArray(led) ? led : led.events || led.rows || [];
  assert.strictEqual(evs.length, 1);
  assert.match(evs[0].reason, /last resort/);
});

test('limit: a readable account with room still wins over an unreadable one', async function (t) {
  const ctx = accounts(t, 'c');
  const r = await autosw.tick(ctx, opts({ fetch: usageFetch({ TB: 100, TC: 20 }) })); // a unreadable
  assert.strictEqual(r.desktop.target, 'c');
  assert.notStrictEqual(r.desktop.lastResort, true);
});

test('limit: no account at all with a desktop login -> stay', async function (t) {
  const ctx = accounts(t, 'a', ['b']);
  const r = await autosw.tick(ctx, opts({ fetch: usageFetch({ TB: 100 }) }));
  assert.strictEqual(r.desktop.state, 'no-target');
  assert.strictEqual(dr.readPending(ctx), null);
});

test('app account under 100% with a 100 threshold -> stay, an unreadable account is not touched', async function (t) {
  const ctx = accounts(t, 'a');
  config.set(ctx, 'autoswitch.appThreshold', '100');
  const r = await autosw.tick(ctx, opts({ fetch: usageFetch({ TB: 97 }) }));
  assert.strictEqual(r.desktop.state, 'below');
  assert.strictEqual(dr.readPending(ctx), null);
});

test('unknownTarget default (never): sole unknown candidate -> no readable target + one notice per 60m episode', async function (t) {
  const ctx = accounts(t, 'a', ['a', 'b']);
  const notices = [];
  const t0 = Date.parse('2026-12-16T00:00:00Z');
  const runAt = (nowMs) =>
    autosw.tick(
      ctx,
      opts({
        nowMs: nowMs,
        fetch: usageFetch({ TB: 100 }),
        notify: async (ev, msg) => notices.push({ ev, msg, nowMs }),
      }),
    );

  const r1 = await runAt(t0);
  const r2 = await runAt(t0 + 2 * 60 * 1000);
  const r3 = await runAt(t0 + 20 * 60 * 1000);
  assert.strictEqual(r1.desktop.state, 'no-target');
  assert.match(r1.desktop.reason, /no readable target/);
  assert.match(r1.desktop.line, /no readable target/);
  assert.strictEqual(dr.readPending(ctx), null);
  assert.strictEqual(notices.length, 1, 'three ticks within 60 min emit only 1 owner notice');
  assert.strictEqual(r2.desktop.ownerNotified, false);
  assert.strictEqual(r3.desktop.ownerNotified, false);

  const r4 = await runAt(t0 + 61 * 60 * 1000);
  assert.strictEqual(r4.desktop.ownerNotified, true);
  assert.strictEqual(notices.length, 2, 'second notice allowed after 60 minutes');
});

test('unknownTarget guarded: blocks unknown candidate seen at 100% in last 5h and blocks unreadable history', async function (t) {
  const ctx = accounts(t, 'a', ['a', 'b']);
  config.set(ctx, 'autoswitch.unknownTarget', 'guarded');
  const t0 = Date.parse('2026-12-16T06:00:00Z');
  const notices = [];
  ctx.now = () => new Date(t0 - 2 * 3600 * 1000).toISOString();
  history.recordUsage(ctx, 'a', { status: 'ok', usage: { fiveHour: { pct: 100 } } });

  const blocked = await autosw.tick(
    ctx,
    opts({
      nowMs: t0,
      fetch: usageFetch({ TB: 100 }),
      notify: async (ev, msg) => notices.push({ ev, msg }),
    }),
  );
  assert.strictEqual(blocked.desktop.state, 'no-target');
  assert.match(blocked.desktop.reason, /seen at 100% in last 5h/);
  assert.strictEqual(dr.readPending(ctx), null);
  assert.strictEqual(notices.length, 1);

  // Older than 5h (5h + 1s ago) is allowed again
  const allowed = await autosw.tick(
    ctx,
    opts({
      nowMs: t0 + 3 * 3600 * 1000 + 2000,
      fetch: usageFetch({ TB: 100 }),
      notify: async (ev, msg) => notices.push({ ev, msg }),
    }),
  );
  assert.strictEqual(allowed.desktop.state, 'requested');
  assert.strictEqual(allowed.desktop.target, 'a');

  // Corrupt/unreadable usage history file -> safe side refuses switch
  const ctxBad = accounts(t, 'c', ['a', 'b']);
  config.set(ctxBad, 'autoswitch.unknownTarget', 'guarded');
  fs.writeFileSync(history.usageFile(ctxBad), '{not-json\n');
  const badRes = await autosw.tick(ctxBad, opts({ nowMs: t0, fetch: usageFetch({ TC: 5, TB: 100 }) }));
  assert.strictEqual(badRes.desktop.state, 'no-target');
  assert.match(badRes.desktop.reason, /usage history unreadable/);
});

test('unknownTarget guarded: after move, new account reading 100% or unreadable stops without ping-pong', async function (t) {
  // Case 1: after move to 'a', 'a' reads 100% -> do not switch back to 'b' (even if 'b' reads 20%)
  const ctx1 = accounts(t, 'c', ['a', 'b']);
  config.set(ctx1, 'autoswitch.unknownTarget', 'guarded');
  const t0 = Date.parse('2026-12-16T08:00:00Z');
  const notices1 = [];
  const move1 = await autosw.tick(
    ctx1,
    opts({
      nowMs: t0,
      fetch: usageFetch({ TC: 5, TB: 100 }),
      notify: async (ev, msg) => notices1.push(msg),
    }),
  );
  assert.strictEqual(move1.desktop.state, 'requested');
  assert.strictEqual(move1.desktop.target, 'a');
  dr.clearPending(ctx1, dr.readPending(ctx1));

  const after100 = await autosw.tick(
    ctx1,
    opts({
      nowMs: t0 + 60 * 1000,
      desktopAccount: () => 'a',
      fetch: usageFetch({ TC: 5, TA: 100, TB: 20 }),
      notify: async (ev, msg) => notices1.push(msg),
    }),
  );
  assert.strictEqual(after100.desktop.state, 'no-target');
  assert.strictEqual(after100.desktop.pingPongStopped, true);
  assert.strictEqual(dr.readPending(ctx1), null, 'must not switch back to b');
  assert.strictEqual(notices1.length, 1);

  // Case 2: after move to 'a', first reading of 'a' fails (?) and old 'b' is still 100% -> stop, no ping-pong
  const ctx2 = accounts(t, 'c', ['a', 'b']);
  config.set(ctx2, 'autoswitch.unknownTarget', 'guarded');
  const notices2 = [];
  const move2 = await autosw.tick(
    ctx2,
    opts({
      nowMs: t0,
      fetch: usageFetch({ TC: 5, TB: 100 }),
      notify: async (ev, msg) => notices2.push(msg),
    }),
  );
  assert.strictEqual(move2.desktop.target, 'a');
  dr.clearPending(ctx2, dr.readPending(ctx2));

  const afterUnreadable = await autosw.tick(
    ctx2,
    opts({
      nowMs: t0 + 60 * 1000,
      desktopAccount: () => 'a',
      fetch: usageFetch({ TC: 5, TB: 100 }), // TA still 401/unknown
      notify: async (ev, msg) => notices2.push(msg),
    }),
  );
  assert.strictEqual(afterUnreadable.desktop.state, 'no-target');
  assert.strictEqual(afterUnreadable.desktop.pingPongStopped, true);
  assert.strictEqual(dr.readPending(ctx2), null);
  assert.strictEqual(notices2.length, 1);
});

test('unknownTarget owner notice respects notify opt-in config and does not consume cooldown on failed delivery', async function (t) {
  const t0 = Date.parse('2026-12-16T09:00:00Z');
  const ctx = accounts(t, 'c', ['a', 'b']);
  let webhookCalls = 0;
  let webhookStatus = 500;
  const fakeFetch = async (url, o) => {
    if (String(url).indexOf('hooks.example.test') !== -1) {
      webhookCalls += 1;
      return { ok: webhookStatus < 400, status: webhookStatus };
    }
    return usageFetch({ TC: 5, TB: 100 })(url, o);
  };

  // 1. 'quota' NOT opted in (only ['switch']) -> never notifies, never triggers real sinks
  notify.setConfig(ctx, { webhook: 'https://hooks.example.test/kf', events: ['switch'], desktop: false });
  const rDisabled = await autosw.tick(ctx, opts({ nowMs: t0, fetch: fakeFetch }));
  assert.strictEqual(rDisabled.desktop.state, 'no-target');
  assert.strictEqual(rDisabled.desktop.ownerNotified, false);
  assert.strictEqual(webhookCalls, 0);

  // 2. 'quota' opted in, delivery fails (HTTP 500) -> ownerNotified: false, cooldown NOT consumed
  notify.setConfig(ctx, { webhook: 'https://hooks.example.test/kf', events: ['quota'], desktop: false });
  const rFail = await autosw.tick(ctx, opts({ nowMs: t0 + 60 * 1000, fetch: fakeFetch }));
  assert.strictEqual(rFail.desktop.ownerNotified, false);
  assert.strictEqual(webhookCalls, 1);

  // 3. 1 minute later delivery succeeds (HTTP 200) -> ownerNotified: true
  webhookStatus = 200;
  const rOk = await autosw.tick(ctx, opts({ nowMs: t0 + 120 * 1000, fetch: fakeFetch }));
  assert.strictEqual(rOk.desktop.ownerNotified, true);
  assert.strictEqual(webhookCalls, 2);

  // 4. 1 minute later inside 60m cooldown -> throttled
  const rThrottled = await autosw.tick(ctx, opts({ nowMs: t0 + 180 * 1000, fetch: fakeFetch }));
  assert.strictEqual(rThrottled.desktop.ownerNotified, false);
  assert.strictEqual(webhookCalls, 2);
});

test('wasExhaustedRecently skips isolated corrupt history lines while refusing completely corrupt or unreadable history', async function (t) {
  const t0 = Date.parse('2026-12-16T10:00:00Z');

  // 1. One corrupt line + valid non-100% history for target 'a' -> guarded switch proceeds
  const ctxCleanWithNoise = accounts(t, 'c', ['a', 'b']);
  config.set(ctxCleanWithNoise, 'autoswitch.unknownTarget', 'guarded');
  fs.mkdirSync(ctxCleanWithNoise.configDir, { recursive: true });
  fs.writeFileSync(
    history.usageFile(ctxCleanWithNoise),
    [
      '{"partial_corrupt_line',
      JSON.stringify({ at: new Date(t0 - 1800 * 1000).toISOString(), account: 'a', status: 'ok', fiveHour: 40 }),
      JSON.stringify({ at: new Date(t0 - 1800 * 1000).toISOString(), account: 'b', status: 'ok', fiveHour: 100 }),
    ].join('\n') + '\n',
  );
  const okMove = await autosw.tick(
    ctxCleanWithNoise,
    opts({ nowMs: t0, fetch: usageFetch({ TC: 5, TB: 100 }), notify: async () => ({ sent: true }) }),
  );
  assert.strictEqual(okMove.desktop.state, 'requested');
  assert.strictEqual(okMove.desktop.target, 'a');

  // 2. One corrupt line + valid 100% reading for 'a' within 5h -> still blocked
  const ctxExhaustedWithNoise = accounts(t, 'c', ['a', 'b']);
  config.set(ctxExhaustedWithNoise, 'autoswitch.unknownTarget', 'guarded');
  fs.mkdirSync(ctxExhaustedWithNoise.configDir, { recursive: true });
  fs.writeFileSync(
    history.usageFile(ctxExhaustedWithNoise),
    [
      '{"partial_corrupt_line',
      JSON.stringify({ at: new Date(t0 - 1800 * 1000).toISOString(), account: 'a', status: 'ok', fiveHour: 100 }),
    ].join('\n') + '\n',
  );
  const blockedMove = await autosw.tick(
    ctxExhaustedWithNoise,
    opts({ nowMs: t0, fetch: usageFetch({ TC: 5, TB: 100 }), notify: async () => ({ sent: true }) }),
  );
  assert.strictEqual(blockedMove.desktop.state, 'no-target');
  assert.match(blockedMove.desktop.reason, /seen at 100% in last 5h/);

  // 3. Unreadable history path (directory instead of file) -> safe side blocks
  const ctxDir = accounts(t, 'c', ['a', 'b']);
  config.set(ctxDir, 'autoswitch.unknownTarget', 'guarded');
  fs.mkdirSync(history.usageFile(ctxDir), { recursive: true });
  const dirRes = await autosw.tick(
    ctxDir,
    opts({ nowMs: t0, fetch: usageFetch({ TC: 5, TB: 100 }), notify: async () => ({ sent: true }) }),
  );
  assert.strictEqual(dirRes.desktop.state, 'no-target');
  assert.match(dirRes.desktop.reason, /usage history unreadable/);
});
