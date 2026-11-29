import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as autosw from '../src/autoswitch.js';
import * as links from '../src/links.js';
import * as core from '../src/core.js';
import { makeCtx, writeClaude, tmpdir } from './helpers.js';
import * as _session from '../src/session.js';
import * as _groups from '../src/groups.js';
import * as history from '../src/history.js';
import * as resetread from '../src/resetread.js';
import * as _desktoprestart from '../src/desktoprestart.js';

function login(ctx, email, uid, tok) {
  writeClaude(ctx, { oauthAccount: { emailAddress: email }, userID: uid });
  ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: tok } }));
}
function twoAccounts() {
  const ctx = makeCtx();
  login(ctx, 'a@x.com', 'u1', 'TA');
  core.addCurrent(ctx);
  login(ctx, 'b@x.com', 'u2', 'TB');
  core.addCurrent(ctx); // b active
  return ctx;
}
function usageFetch(pctByToken) {
  return async function (url, opts) {
    const tok = opts.headers.Authorization.replace('Bearer ', '');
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
function threeAccounts() {
  const ctx = makeCtx();
  login(ctx, 'a@x.com', 'u1', 'TA');
  core.addCurrent(ctx);
  login(ctx, 'b@x.com', 'u2', 'TB');
  core.addCurrent(ctx);
  login(ctx, 'c@x.com', 'u3', 'TC');
  core.addCurrent(ctx); // c active
  return ctx;
}

test('autoswitch tick stays put below the threshold', async function () {
  const ctx = twoAccounts();
  const r = await autosw.tick(ctx, { threshold: 90, fetch: usageFetch({ TB: 50, TA: 10 }), nowMs: 1, cacheTtlMs: 0 });
  assert.strictEqual(r.state, 'below');
  assert.strictEqual(core.currentEmail(ctx), 'b@x.com'); // unchanged
});

test('autoswitch tick switches when the threshold is crossed', async function () {
  const ctx = twoAccounts(); // active b (TB)
  const r = await autosw.tick(ctx, { threshold: 90, fetch: usageFetch({ TB: 95, TA: 10 }), nowMs: 1, cacheTtlMs: 0 });
  assert.strictEqual(r.state, 'switched');
  assert.strictEqual(r.switchedTo.name, 'a');
  assert.strictEqual(core.currentEmail(ctx), 'a@x.com'); // CLI credential swapped
});

test('autoswitch tick skips disabled accounts', async function () {
  const ctx = threeAccounts(); // c active
  core.setProfileEnabled(ctx, 'a', false);
  const r = await autosw.tick(ctx, {
    threshold: 90,
    fetch: usageFetch({ TC: 95, TA: 5, TB: 40 }),
    nowMs: 1,
    cacheTtlMs: 0,
  });
  assert.strictEqual(r.state, 'switched');
  assert.strictEqual(r.switchedTo.name, 'b', 'disabled account a was skipped in favor of enabled account b');
});

test('autoswitch tick automatically switches back when the primary account recovers', async function () {
  const ctx = twoAccounts(); // b is primary/active
  // Tick 1: b is at 95% (5% headroom) -> switches to a (10% used = 90% headroom)
  const r1 = await autosw.tick(ctx, { threshold: 90, fetch: usageFetch({ TB: 95, TA: 10 }), nowMs: 1, cacheTtlMs: 0 });
  assert.strictEqual(r1.state, 'switched');
  assert.strictEqual(r1.switchedTo.name, 'a');
  assert.strictEqual(core.currentEmail(ctx), 'a@x.com');

  // Tick 2: b is still at 85% (15% headroom < 20% recovery floor) -> stays on a
  const r2 = await autosw.tick(ctx, { threshold: 90, fetch: usageFetch({ TB: 85, TA: 20 }), nowMs: 2, cacheTtlMs: 0 });
  assert.strictEqual(r2.state, 'below');
  assert.strictEqual(core.currentEmail(ctx), 'a@x.com');

  // Tick 3: b window resets to 10% utilization (90% headroom >= 20% recovery floor) -> switches back to b!
  const r3 = await autosw.tick(ctx, { threshold: 90, fetch: usageFetch({ TB: 10, TA: 25 }), nowMs: 3, cacheTtlMs: 0 });
  assert.strictEqual(r3.state, 'switched-back');
  assert.strictEqual(r3.switchedTo.name, 'b');
  assert.strictEqual(core.currentEmail(ctx), 'b@x.com');
  assert.strictEqual(autosw.readState(ctx), null, 'switch-back state cleared after returning to primary');
});

test('autoswitch tick reports no-candidate when every alternative is exhausted', async function () {
  const ctx = twoAccounts();
  const r = await autosw.tick(ctx, {
    threshold: 90,
    strategy: 'best',
    fetch: usageFetch({ TB: 99 }),
    nowMs: 1,
    cacheTtlMs: 0,
  });
  // candidate 'a' returns 401 -> unknown -> 'best' finds nothing
  assert.strictEqual(r.state, 'no-candidate');
  assert.strictEqual(core.currentEmail(ctx), 'b@x.com');
});

test('autoswitch tick with a group scopes rotation to the tagged pool (overrides strategy)', async function () {
  const ctx = threeAccounts();
  _groups.addTag(ctx, 'a', 'work'); // only 'a' is in group 'work'
  // 'best' alone would prefer b (5% used, most headroom), but group 'work' restricts the pool to a.
  const r = await autosw.tick(ctx, {
    threshold: 90,
    strategy: 'best',
    group: 'work',
    fetch: usageFetch({ TC: 95, TA: 40, TB: 5 }),
    nowMs: 1,
    cacheTtlMs: 0,
  });
  assert.strictEqual(r.state, 'switched');
  assert.strictEqual(
    r.switchedTo.name,
    'a',
    'switched to the in-group account, not the higher-headroom out-of-group one',
  );
  assert.strictEqual(core.currentEmail(ctx), 'a@x.com');
});

test('autoswitch tick with an empty/unknown group reports no-candidate (nothing switched)', async function () {
  const ctx = threeAccounts();
  const r = await autosw.tick(ctx, {
    threshold: 90,
    group: 'nobody',
    fetch: usageFetch({ TC: 95, TA: 10, TB: 10 }),
    nowMs: 1,
    cacheTtlMs: 0,
  });
  assert.strictEqual(r.state, 'no-candidate');
  assert.strictEqual(core.currentEmail(ctx), 'c@x.com'); // unchanged
});

test('autoswitch tick treats throttled/unknown usage as unknown (never switches blind)', async function () {
  const ctx = twoAccounts();
  const f429 = async function () {
    return { ok: false, status: 429 };
  };
  const r = await autosw.tick(ctx, { threshold: 90, fetch: f429, nowMs: 1, cacheTtlMs: 0 });
  assert.strictEqual(r.state, 'unknown');
});

test('autoswitch does NOT ping-pong when the only alternative is also over threshold', async function () {
  const ctx = twoAccounts(); // active b
  // active b=95 (over), candidate a=92 (also over) -> must stay put, not switch
  const r = await autosw.tick(ctx, { threshold: 90, fetch: usageFetch({ TB: 95, TA: 92 }), nowMs: 1, cacheTtlMs: 0 });
  assert.strictEqual(r.state, 'no-candidate');
  assert.strictEqual(core.currentEmail(ctx), 'b@x.com');
});

test('autoswitch reports no-candidate when the alternative is app-only (no CLI creds)', async function () {
  const ctx = twoAccounts(); // a and b both have CLI creds
  ctx.store.delProfile('a'); // make 'a' app-only (no CLI credential)
  const r = await autosw.tick(ctx, { threshold: 90, fetch: usageFetch({ TB: 99, TA: 5 }), nowMs: 1, cacheTtlMs: 0 });
  assert.strictEqual(r.state, 'no-candidate'); // a is filtered out; no other candidate
  assert.strictEqual(core.currentEmail(ctx), 'b@x.com');
});

// ---- soonest-reset: early switch to the account whose weekly window resets first ----
const NOW = Date.parse('2026-12-01T12:00:00Z');
const FRI = '2026-12-04T10:00:00Z';
const SUN = '2026-12-06T10:00:00Z';
// tok -> { pct, resetsAt? } (resetsAt omitted = the reading carries no weekly reset)
function weeklyFetch(byToken) {
  return async function (url, opts) {
    const tok = opts.headers.Authorization.replace('Bearer ', '');
    const v = byToken[tok];
    if (!v) return { ok: false, status: 401 };
    const seven = { utilization: v.pct };
    if (v.resetsAt) seven.resets_at = v.resetsAt;
    return {
      ok: true,
      status: 200,
      json: async function () {
        return { five_hour: { utilization: v.pct }, seven_day: seven };
      },
    };
  };
}
function pairEarly(ctxOpts) {
  const ctx = makeCtx(ctxOpts);
  login(ctx, 'fri@example.test', 'u1', 'TF');
  core.addCurrent(ctx); // 'fri'
  login(ctx, 'sun@example.test', 'u2', 'TS');
  core.addCurrent(ctx); // 'sun' (active)
  return ctx;
}
function earlyOpts(extra) {
  return Object.assign(
    {
      threshold: 95,
      strategy: 'soonest-reset',
      soonestMarginHours: 6,
      nowMs: NOW,
      cacheTtlMs: 0,
      resetRead: { web: false, seed: '' },
      limitSignal: false,
    },
    extra || {},
  );
}

test('K2: soonest-reset switches early to a candidate resetting 6+ h before the active one', async function () {
  const ctx = pairEarly();
  const r = await autosw.tick(
    ctx,
    earlyOpts({ fetch: weeklyFetch({ TS: { pct: 10, resetsAt: SUN }, TF: { pct: 40, resetsAt: FRI } }) }),
  );
  assert.strictEqual(r.state, 'switched');
  assert.strictEqual(r.early, true);
  assert.strictEqual(r.switchedTo.name, 'fri');
  assert.strictEqual(core.currentEmail(ctx), 'fri@example.test', 'CLI credential swapped');
  const ev = history.readEvents(ctx).filter(function (e) {
    return e.kind === 'autoswitch-early';
  });
  assert.strictEqual(ev.length, 1);
  assert.deepStrictEqual([ev[0].from, ev[0].to], ['sun', 'fri']);
  assert.match(ev[0].reason, /soonest-reset: fri's weekly window resets .* 48 h before sun's/);
  assert.strictEqual(autosw.readState(ctx), null, 'no switch-back state: nothing to return to');
  // next tick: on 'fri', whose reset is the soonest -> stays
  const r2 = await autosw.tick(
    ctx,
    earlyOpts({ fetch: weeklyFetch({ TS: { pct: 10, resetsAt: SUN }, TF: { pct: 40, resetsAt: FRI } }) }),
  );
  assert.strictEqual(r2.state, 'below');
});

test('K2: no early switch with margin 0, a reset gap within the margin, or an unknown/estimated reset', async function () {
  const fetchBoth = weeklyFetch({ TS: { pct: 10, resetsAt: SUN }, TF: { pct: 40, resetsAt: FRI } });
  // margin 0 = off
  let ctx = pairEarly();
  let r = await autosw.tick(ctx, earlyOpts({ fetch: fetchBoth, soonestMarginHours: 0 }));
  assert.strictEqual(r.state, 'below');
  assert.strictEqual(core.currentEmail(ctx), 'sun@example.test');
  // gap of 5 h with margin 6
  ctx = pairEarly();
  r = await autosw.tick(
    ctx,
    earlyOpts({
      fetch: weeklyFetch({ TS: { pct: 10, resetsAt: '2026-12-04T15:00:00Z' }, TF: { pct: 40, resetsAt: FRI } }),
    }),
  );
  assert.strictEqual(r.state, 'below');
  // candidate reset unknown (no reading, no cache, no seed)
  ctx = pairEarly();
  r = await autosw.tick(ctx, earlyOpts({ fetch: weeklyFetch({ TS: { pct: 10, resetsAt: SUN }, TF: { pct: 40 } }) }));
  assert.strictEqual(r.state, 'below');
  // active reset unknown: never switch away from it
  ctx = pairEarly();
  r = await autosw.tick(ctx, earlyOpts({ fetch: weeklyFetch({ TS: { pct: 10 }, TF: { pct: 40, resetsAt: FRI } }) }));
  assert.strictEqual(r.state, 'below');
  // candidate reset only estimated (an old cache value rolled +7 d) or seeded: ordering only, never an early switch
  ctx = pairEarly();
  resetread.remember(ctx, 'fri', '2026-11-27T10:00:00Z', 'live', NOW - 5 * 24 * 3600 * 1000);
  r = await autosw.tick(ctx, earlyOpts({ fetch: weeklyFetch({ TS: { pct: 10, resetsAt: SUN }, TF: { pct: 40 } }) }));
  assert.strictEqual(r.state, 'below');
  ctx = pairEarly();
  r = await autosw.tick(
    ctx,
    earlyOpts({
      fetch: weeklyFetch({ TS: { pct: 10, resetsAt: SUN }, TF: { pct: 40 } }),
      resetRead: { web: false, seed: 'fri=' + FRI },
    }),
  );
  assert.strictEqual(r.state, 'below');
  // strategy best never switches early (unchanged behaviour)
  ctx = pairEarly();
  r = await autosw.tick(ctx, earlyOpts({ fetch: fetchBoth, strategy: 'best' }));
  assert.strictEqual(r.state, 'below');
  assert.strictEqual(core.currentEmail(ctx), 'sun@example.test');
});

test('K2: an early switch only writes a Claude Desktop request record, never restarts it', async function () {
  const ctx = pairEarly({ appDataDir: true });
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  fs.writeFileSync(path.join(ctx.configDir, 'app', 'fri.json'), '{}');
  const calls = [];
  const run = function (cmd, args) {
    calls.push(cmd + ' ' + (args || []).join(' '));
    return { code: 0, stdout: '' };
  };
  const r = await autosw.tick(
    ctx,
    earlyOpts({
      fetch: weeklyFetch({ TS: { pct: 10, resetsAt: SUN }, TF: { pct: 40, resetsAt: FRI } }),
      run: run,
      isDesktopRunning: function () {
        return true;
      },
      listProcesses: function () {
        return [];
      },
    }),
  );
  assert.strictEqual(r.state, 'switched');
  assert.strictEqual(r.desktopRequested, true);
  const pend = _desktoprestart.readPending(ctx);
  assert.ok(pend, 'a pending request record');
  assert.deepStrictEqual(
    pend.actions.map(function (a) {
      return [a.kind, a.target, a.reason];
    }),
    [['account', 'fri', 'autoswitch-early']],
  );
  assert.ok(
    !calls.some(function (c) {
      return /osascript|^open |quit|kill/.test(c);
    }),
    'no quit/open/kill: ' + calls.join(' | '),
  );
});

test('soonest-reset over the threshold: a candidate without a live reset is ordered by the reader (cache)', async function () {
  const ctx = makeCtx();
  login(ctx, 'sun@example.test', 'u1', 'TS');
  core.addCurrent(ctx);
  login(ctx, 'fri@example.test', 'u2', 'TF');
  core.addCurrent(ctx);
  login(ctx, 'act@example.test', 'u3', 'TA');
  core.addCurrent(ctx); // 'act' active, rotation order: sun, fri
  resetread.remember(ctx, 'fri', FRI, 'live', NOW - 3600 * 1000);
  const r = await autosw.tick(
    ctx,
    earlyOpts({
      fetch: weeklyFetch({ TA: { pct: 99, resetsAt: SUN }, TS: { pct: 10, resetsAt: SUN }, TF: { pct: 50 } }),
    }),
  );
  assert.strictEqual(r.state, 'switched');
  assert.ok(!r.early);
  assert.strictEqual(r.switchedTo.name, 'fri', 'Friday (from the cache) before Sunday');
});

test('an optional surfacesteps module is called after a switch; absent it is a no-op', async function () {
  const seen = [];
  const ctx = pairEarly();
  const r = await autosw.tick(
    ctx,
    earlyOpts({
      fetch: weeklyFetch({ TS: { pct: 10, resetsAt: SUN }, TF: { pct: 40, resetsAt: FRI } }),
      surfaceSteps: {
        afterSwitch: async function (c, ev) {
          seen.push(ev);
          return { antigravity: 'skipped' };
        },
      },
    }),
  );
  assert.strictEqual(r.state, 'switched');
  assert.deepStrictEqual([seen[0].from, seen[0].to, seen[0].early], ['sun', 'fri', true]);
  assert.deepStrictEqual(r.surfaces, { antigravity: 'skipped' });
  const ctx2 = pairEarly();
  const r2 = await autosw.tick(
    ctx2,
    earlyOpts({ fetch: weeklyFetch({ TS: { pct: 10, resetsAt: SUN }, TF: { pct: 40, resetsAt: FRI } }) }),
  );
  assert.strictEqual(r2.state, 'switched');
  assert.strictEqual(r2.surfaces, undefined);
});

// ---- directory links ----
test('link set/lookup resolves through ancestors; remove unlinks', function () {
  const ctx = makeCtx();
  const repo = path.join(tmpdir(), 'repo');
  const deep = path.join(repo, 'src', 'lib');
  fs.mkdirSync(deep, { recursive: true });
  links.set(ctx, repo, 'work');
  assert.strictEqual(links.lookup(ctx, deep).name, 'work'); // ancestor walk
  assert.strictEqual(links.lookup(ctx, repo).name, 'work');
  assert.strictEqual(links.lookup(ctx, tmpdir()), null);
  assert.strictEqual(links.remove(ctx, repo), true);
  assert.strictEqual(links.lookup(ctx, deep), null);
  assert.strictEqual(links.remove(ctx, repo), false);
});

test('run --share-history shares projects/ into the session (opt-in)', function (t) {
  if (process.platform === 'win32') return t.skip('symlink semantics differ on Windows');
  const session = _session;
  const ctx = makeCtx();
  login(ctx, 'a@x.com', 'u1', 'TA');
  core.addCurrent(ctx);
  fs.mkdirSync(path.join(ctx.home, '.claude', 'projects'), { recursive: true });
  const plain = session.prepareSession(ctx, 'a', { share: true });
  assert.ok(!fs.existsSync(path.join(plain, 'projects')), 'projects NOT shared by default');
  const withHist = session.prepareSession(ctx, 'a', { share: true, shareHistory: true });
  assert.ok(fs.lstatSync(path.join(withHist, 'projects')).isSymbolicLink(), 'projects shared with --share-history');
});
