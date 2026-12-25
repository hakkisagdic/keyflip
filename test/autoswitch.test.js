import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as autosw from '../src/autoswitch.js';
import * as links from '../src/links.js';
import * as core from '../src/core.js';
import { makeCtx, writeClaude, tmpdir, slow } from './helpers.js';
import * as _session from '../src/session.js';
import * as _groups from '../src/groups.js';
import * as history from '../src/history.js';
import { cmdAutoswitch } from '../src/cli.js';
import * as resetread from '../src/resetread.js';
import * as _desktoprestart from '../src/desktoprestart.js';
import * as _config from '../src/config.js';
import * as _journal from '../src/kfagent/journal.js';

function login(ctx, email, uid, tok) {
  writeClaude(ctx, { oauthAccount: { emailAddress: email }, userID: uid });
  ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: tok } }));
}
function loginAged(ctx, email, uid, tok, expiresAt) {
  writeClaude(ctx, { oauthAccount: { emailAddress: email }, userID: uid });
  ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: tok, expiresAt } }));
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

test('autoswitch refreshes an aged 401 live token via claude -p and reads percentage without switching', async function () {
  const t0 = Date.parse('2026-11-29T19:00:00Z');
  function setup() {
    const ctx = makeCtx();
    login(ctx, 'a@x.com', 'u1', 'TA');
    core.addCurrent(ctx);
    loginAged(ctx, 'b@x.com', 'u2', 'TB-OLD', t0 - 60_000);
    core.addCurrent(ctx);
    return ctx;
  }
  function makeRun(ctx, calls) {
    return function (cmd, args, input, opts) {
      calls.push({ cmd, args, input, opts });
      ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: 'TB-NEW', expiresAt: t0 + 3_600_000 } }));
      return { code: 0, stdout: 'ok', stderr: '' };
    };
  }
  const f = usageFetch({ 'TB-NEW': 4, TA: 8 });

  const ctx = setup();
  const runCalls = [];
  const r = await autosw.tick(ctx, {
    threshold: 95,
    fetch: f,
    run: makeRun(ctx, runCalls),
    nowMs: t0,
    cacheTtlMs: 60_000,
  });
  assert.strictEqual(r.state, 'below');
  assert.strictEqual(r.headroom, 96);
  assert.strictEqual(core.currentEmail(ctx), 'b@x.com');
  assert.strictEqual(runCalls.length, 1);
  assert.strictEqual(runCalls[0].cmd, 'claude');
  assert.strictEqual(runCalls[0].args[0], '-p');
  assert.strictEqual(autosw.readState(ctx)?.activeBlind, undefined);

  // Also verify CLI output prints the refreshed percentage instead of waiting.
  const ctxCli = setup();
  const cliCalls = [];
  ctxCli.fetch = f;
  ctxCli.run = makeRun(ctxCli, cliCalls);
  ctxCli.nowMs = t0;
  const printed = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    printed.push(String(chunk));
    return true;
  };
  try {
    await cmdAutoswitch(ctxCli, ['--once']);
  } finally {
    process.stdout.write = origWrite;
  }
  const out = printed.join('');
  assert.match(out, /4% used/);
  assert.strictEqual(cliCalls.length, 1);
});

test('autoswitch switches with reason active-token-expired after 2 consecutive blind ticks and rate-limits refresh', async function () {
  const t0 = Date.parse('2026-11-29T19:00:00Z');
  const ctx = makeCtx();
  login(ctx, 'a@x.com', 'u1', 'TA');
  core.addCurrent(ctx);
  loginAged(ctx, 'b@x.com', 'u2', 'TB-OLD', t0 - 60_000);
  core.addCurrent(ctx); // b active
  let runCalls = 0;
  const failingRun = function () {
    runCalls += 1;
    return { code: 1, stdout: '', stderr: 'auth failed' };
  };
  const f = usageFetch({ TA: 8 });

  const r1 = await autosw.tick(ctx, { threshold: 95, fetch: f, run: failingRun, nowMs: t0, cacheTtlMs: 0 });
  assert.strictEqual(r1.state, 'unknown');
  assert.strictEqual(r1.usageStatus, 'expired');
  assert.strictEqual(r1.refreshAttempted, true);
  assert.strictEqual(r1.activeBlind, 1);
  assert.strictEqual(core.currentEmail(ctx), 'b@x.com');
  assert.strictEqual(runCalls, 1);
  assert.strictEqual(autosw.readState(ctx).activeBlind, 1);

  // 5 minutes later (within the 10-minute refresh cooldown): no second cheap call, switches on tick 2.
  const r2 = await autosw.tick(ctx, {
    threshold: 95,
    fetch: f,
    run: failingRun,
    nowMs: t0 + 5 * 60_000,
    cacheTtlMs: 0,
  });
  assert.strictEqual(r2.state, 'switched');
  assert.strictEqual(r2.switchedTo.name, 'a');
  assert.strictEqual(r2.basis, 'active-token-expired');
  assert.strictEqual(core.currentEmail(ctx), 'a@x.com');
  assert.strictEqual(runCalls, 1, 'refresh call is rate-limited to once per 10 minutes');

  const events = history.readEvents(ctx);
  assert.ok(
    events.some(function (e) {
      return e.kind === 'autoswitch' && e.from === 'b' && e.to === 'a' && e.reason === 'active-token-expired';
    }),
    'journal records active-token-expired',
  );
});

test('autoswitch reports no candidate when active expired for 2 ticks and others are unknown or 100%', async function () {
  const t0 = Date.parse('2026-11-29T19:00:00Z');
  const ctx = makeCtx();
  login(ctx, 'a@x.com', 'u1', 'TA');
  core.addCurrent(ctx);
  login(ctx, 'c@x.com', 'u3', 'TC');
  core.addCurrent(ctx);
  loginAged(ctx, 'b@x.com', 'u2', 'TB-OLD', t0 - 60_000);
  core.addCurrent(ctx); // b active

  let runCalls = 0;
  ctx.run = function () {
    runCalls += 1;
    return { code: 1, stdout: '', stderr: 'auth failed' };
  };
  ctx.fetch = async function (url, opts) {
    const tok = opts.headers.Authorization.replace('Bearer ', '');
    if (tok === 'TA') {
      return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: 100 } }) };
    }
    if (tok === 'TC') {
      return { ok: false, status: 429, headers: { get: () => '120' } };
    }
    return { ok: false, status: 401 };
  };

  async function runCliOnce(atMs) {
    ctx.nowMs = atMs;
    const printed = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk) => {
      printed.push(String(chunk));
      return true;
    };
    try {
      await cmdAutoswitch(ctx, ['--once']);
    } finally {
      process.stdout.write = origWrite;
    }
    return printed.join('');
  }

  const out1 = await runCliOnce(t0);
  assert.match(out1, /active login expired, refreshing/);
  assert.doesNotMatch(out1, /endpoint offline or unreadable/);
  assert.strictEqual(core.currentEmail(ctx), 'b@x.com');

  const out2 = await runCliOnce(t0 + 5 * 60_000);
  assert.match(out2, /active login expired, no candidate/);
  assert.match(out2, /no candidate/);
  assert.strictEqual(core.currentEmail(ctx), 'b@x.com');
  assert.strictEqual(runCalls, 1);
});

test('autoswitch stays on active after 1 expired tick and resets blind counter on numeric reading', async function () {
  const t0 = Date.parse('2026-11-29T19:00:00Z');
  const ctx = makeCtx();
  login(ctx, 'a@x.com', 'u1', 'TA');
  core.addCurrent(ctx);
  loginAged(ctx, 'b@x.com', 'u2', 'TB-OLD', t0 - 60_000);
  core.addCurrent(ctx);

  let runCalls = 0;
  const failingRun = function () {
    runCalls += 1;
    return { code: 1, stdout: '', stderr: 'auth failed' };
  };
  let activeOk = false;
  const f = async function (url, opts) {
    const tok = opts.headers.Authorization.replace('Bearer ', '');
    if (tok === 'TA') return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: 10 } }) };
    if (activeOk) return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: 20 } }) };
    return { ok: false, status: 401 };
  };

  // Tick 1: expired + aged for ONE tick only -> no switch, activeBlind === 1.
  const r1 = await autosw.tick(ctx, { threshold: 95, fetch: f, run: failingRun, nowMs: t0, cacheTtlMs: 0 });
  assert.strictEqual(r1.state, 'unknown');
  assert.strictEqual(r1.activeBlind, 1);
  assert.strictEqual(autosw.readState(ctx).activeBlind, 1);
  assert.strictEqual(core.currentEmail(ctx), 'b@x.com');
  assert.strictEqual(runCalls, 1);

  // Tick 2: numeric reading -> resets activeBlind.
  activeOk = true;
  const r2 = await autosw.tick(ctx, {
    threshold: 95,
    fetch: f,
    run: failingRun,
    nowMs: t0 + 2 * 60_000,
    cacheTtlMs: 0,
  });
  assert.strictEqual(r2.state, 'below');
  assert.strictEqual(autosw.readState(ctx)?.activeBlind, undefined);

  // Tick 3: > 10 minutes after t0, expired again -> starts from 1 again and refreshes again.
  activeOk = false;
  const r3 = await autosw.tick(ctx, {
    threshold: 95,
    fetch: f,
    run: failingRun,
    nowMs: t0 + 12 * 60_000,
    cacheTtlMs: 0,
  });
  assert.strictEqual(r3.state, 'unknown');
  assert.strictEqual(r3.activeBlind, 1);
  assert.strictEqual(runCalls, 2);
  assert.strictEqual(core.currentEmail(ctx), 'b@x.com');
});

test('autoswitch never runs cheap refresh or switches on throttled or pending status', async function () {
  const t0 = Date.parse('2026-11-29T19:00:00Z');

  // Subcase A: throttled (429)
  const ctxThrot = makeCtx();
  login(ctxThrot, 'a@x.com', 'u1', 'TA');
  core.addCurrent(ctxThrot);
  loginAged(ctxThrot, 'b@x.com', 'u2', 'TB-OLD', t0 - 60_000);
  core.addCurrent(ctxThrot);
  let runCallsA = 0;
  const runA = function () {
    runCallsA += 1;
    return { code: 0, stdout: 'ok', stderr: '' };
  };
  const f429 = async function (url, opts) {
    const tok = opts.headers.Authorization.replace('Bearer ', '');
    if (tok === 'TA') return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: 8 } }) };
    return { ok: false, status: 429, headers: { get: () => '120' } };
  };
  const ra1 = await autosw.tick(ctxThrot, { threshold: 95, fetch: f429, run: runA, nowMs: t0, cacheTtlMs: 0 });
  const ra2 = await autosw.tick(ctxThrot, {
    threshold: 95,
    fetch: f429,
    run: runA,
    nowMs: t0 + 30_000,
    cacheTtlMs: 0,
  });
  assert.strictEqual(ra1.state, 'unknown');
  assert.strictEqual(ra1.usageStatus, 'throttled');
  assert.strictEqual(ra2.state, 'unknown');
  assert.strictEqual(ra2.usageStatus, 'throttled');
  assert.strictEqual(runCallsA, 0);
  assert.strictEqual(core.currentEmail(ctxThrot), 'b@x.com');
  assert.strictEqual(autosw.readState(ctxThrot), null);

  // Subcase B: pending (usage lock held by another live process)
  const ctxPend = makeCtx();
  login(ctxPend, 'a@x.com', 'u1', 'TA');
  core.addCurrent(ctxPend);
  loginAged(ctxPend, 'b@x.com', 'u2', 'TB-OLD', t0 - 60_000);
  core.addCurrent(ctxPend);
  fs.writeFileSync(
    path.join(ctxPend.configDir, '.lock-usage'),
    JSON.stringify({ pid: process.ppid || process.pid, at: Date.now(), token: 'other' }),
  );
  let runCallsB = 0;
  const runB = function () {
    runCallsB += 1;
    return { code: 0, stdout: 'ok', stderr: '' };
  };
  const rp1 = await autosw.tick(ctxPend, {
    threshold: 95,
    fetch: usageFetch({ 'TB-OLD': 10, TA: 8 }),
    run: runB,
    nowMs: t0,
    cacheTtlMs: 0,
    lockTimeoutMs: 30,
  });
  const rp2 = await autosw.tick(ctxPend, {
    threshold: 95,
    fetch: usageFetch({ 'TB-OLD': 10, TA: 8 }),
    run: runB,
    nowMs: t0 + 30_000,
    cacheTtlMs: 0,
    lockTimeoutMs: 30,
  });
  assert.strictEqual(rp1.state, 'unknown');
  assert.strictEqual(rp1.usageStatus, 'pending');
  assert.strictEqual(rp2.state, 'unknown');
  assert.strictEqual(rp2.usageStatus, 'pending');
  assert.strictEqual(runCallsB, 0);
  assert.strictEqual(core.currentEmail(ctxPend), 'b@x.com');
  assert.strictEqual(autosw.readState(ctxPend), null);
});

test('class sweep: blind active account on failover path switches out after 2 ticks without calling claude -p', async function () {
  const t0 = Date.parse('2026-11-29T19:00:00Z');
  const ctx = makeCtx();
  login(ctx, 'a@x.com', 'u1', 'TA');
  core.addCurrent(ctx);
  loginAged(ctx, 'b@x.com', 'u2', 'TB-OLD', t0 - 60_000);
  core.addCurrent(ctx);

  let engaged = { engaged: true };
  const releasedLog = [];
  const fo = {
    state: () => engaged,
    engage: async () => ({ ok: true, state: engaged }),
    release: async (info) => {
      releasedLog.push(info);
      engaged = null;
      return { ok: true };
    },
  };
  let runCalls = 0;
  const runFn = function () {
    runCalls += 1;
    return { code: 0, stdout: 'ok', stderr: '' };
  };

  // Tick 1: active blind (401), candidate exhausted (99%) -> stays on failover, activeBlind === 1, no claude -p call.
  const r1 = await autosw.tick(ctx, {
    threshold: 95,
    fetch: usageFetch({ TA: 99 }),
    run: runFn,
    nowMs: t0,
    cacheTtlMs: 0,
    failover: fo,
  });
  assert.strictEqual(r1.state, 'failover');
  assert.strictEqual(runCalls, 0);
  assert.strictEqual(autosw.readState(ctx).activeBlind, 1);

  // Tick 2: active still blind (401), candidate recovered (10%) -> switches to a and releases failover.
  const r2 = await autosw.tick(ctx, {
    threshold: 95,
    fetch: usageFetch({ TA: 10 }),
    run: runFn,
    nowMs: t0 + 5 * 60_000,
    cacheTtlMs: 0,
    failover: fo,
  });
  assert.strictEqual(r2.state, 'switched');
  assert.strictEqual(r2.switchedTo.name, 'a');
  assert.strictEqual(r2.failoverReleased, true);
  assert.strictEqual(r2.basis, 'active-token-expired');
  assert.strictEqual(runCalls, 0);
  assert.strictEqual(releasedLog.length, 1);
  const events = history.readEvents(ctx);
  assert.ok(
    events.some(function (e) {
      return e.kind === 'autoswitch' && e.from === 'b' && e.to === 'a' && e.reason === 'active-token-expired';
    }),
  );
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
  fs.writeFileSync(path.join(ctx.configDir, 'app', 'fri.json'), '{"oauth:tokenCacheV2":"x"}');
  fs.writeFileSync(path.join(ctx.configDir, 'app', 'fri.cookies'), 'sessionKey');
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

test('K2: an early switch asks nothing of Claude Desktop for an account whose saved login has no session cookie', async function () {
  const ctx = pairEarly({ appDataDir: true });
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  fs.writeFileSync(path.join(ctx.configDir, 'app', 'fri.json'), '{"oauth:tokenCacheV2":"x"}');
  fs.writeFileSync(path.join(ctx.configDir, 'app', 'fri.cookies'), 'no login here');
  const r = await autosw.tick(
    ctx,
    earlyOpts({
      fetch: weeklyFetch({ TS: { pct: 10, resetsAt: SUN }, TF: { pct: 40, resetsAt: FRI } }),
      run: () => ({ code: 0, stdout: '' }),
      isDesktopRunning: () => true,
      listProcesses: () => [],
    }),
  );
  assert.deepStrictEqual([r.state, r.desktopRequested], ['switched', false]);
  assert.strictEqual(_desktoprestart.readPending(ctx), null);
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

test('tick runs surfacesteps.onTick even when Claude stays below threshold, and skips when antigravity is absent', async function () {
  const ctx = pairEarly();
  const calls = [];
  const r1 = await autosw.tick(
    ctx,
    earlyOpts({
      fetch: weeklyFetch({ TS: { pct: 10, resetsAt: SUN }, TF: { pct: 40, resetsAt: SUN } }),
      surfaceSteps: {
        onTick: async function () {
          calls.push('tick');
          return { antigravity: { event: 'agy-switched' }, event: 'agy-switched' };
        },
      },
    }),
  );
  assert.strictEqual(r1.state, 'below');
  assert.deepStrictEqual(calls, ['tick']);
  assert.strictEqual(r1.surfaces.event, 'agy-switched');

  // With default config (autoswitch.surfaces = 'claude'), real surfacesteps.onTick is a no-op
  const ctx2 = pairEarly();
  const r2 = await autosw.tick(
    ctx2,
    earlyOpts({ fetch: weeklyFetch({ TS: { pct: 10, resetsAt: SUN }, TF: { pct: 40, resetsAt: SUN } }) }),
  );
  assert.strictEqual(r2.state, 'below');
  assert.strictEqual(r2.surfaces, undefined);
});

test('formatLocalIso formats fixed clock with explicit offset or IANA timeZone', function () {
  const ts = Date.parse('2026-12-15T23:30:05.000Z');
  assert.strictEqual(autosw.formatLocalIso(ts, { offsetMinutes: 180 }), '2026-12-16T02:30:05+03:00');
  assert.strictEqual(autosw.formatLocalIso(ts, { timeZone: 'Europe/Istanbul' }), '2026-12-16T02:30:05+03:00');
  assert.strictEqual(autosw.formatLocalIso(ts, { offsetMinutes: -300 }), '2026-12-15T18:30:05-05:00');
  assert.strictEqual(autosw.formatLocalIso(ts, { offsetMinutes: 0 }), '2026-12-15T23:30:05+00:00');
});

test('runBoundedTick watchdog kills a stuck tick, releases lock, preserves pending switch for next tick', async function () {
  const ctx = twoAccounts();
  let nowMs = Date.parse('2026-12-16T02:00:00Z');
  // Seed a pending desktop switch and an open pre-swap journal (turn_edge)
  _desktoprestart.request(
    ctx,
    { kind: 'account', target: 'a', reason: 'app quota', source: _desktoprestart.DESKTOP_QUOTA_SOURCE },
    { nowMs: nowMs },
  );
  const j = _journal.open(ctx, { target: 'a', nowMs: nowMs });
  _journal.advance(ctx, j.id, 'prepare', { status: 'done', nextStep: 'notice', nowMs: nowMs });

  let scheduledCb = null;
  let scheduledMs = null;
  const fakeSetTimer = (fn, ms) => {
    scheduledCb = fn;
    scheduledMs = ms;
    return 'fake-timer-1';
  };
  const fakeClearTimer = () => {};

  const p = autosw.runBoundedTick(
    ctx,
    async (setStep) => {
      setStep('usage');
      return new Promise(() => {}); // hangs forever
    },
    {
      now: () => nowMs,
      setTimer: fakeSetTimer,
      clearTimer: fakeClearTimer,
      pid: 4242,
    },
  );
  assert.strictEqual(scheduledMs, 240 * 1000, 'default watchdog bound is 240s');
  // Lock file exists while tick is running
  assert.ok(fs.existsSync(path.join(ctx.configDir, autosw.TICK_LOCK_FILE)));

  // Let runFn's microtask execute setStep('usage') before watchdog fires
  await Promise.resolve();
  // Advance fake clock 240s and fire fake timer
  nowMs += 240 * 1000;
  scheduledCb();
  const res = await p;
  assert.strictEqual(res.state, 'timeout');
  assert.strictEqual(res.timedOut, true);
  assert.strictEqual(res.exitCode, 124);
  assert.strictEqual(res.line, 'tick timed out at step usage after 240s');
  assert.strictEqual(fs.existsSync(path.join(ctx.configDir, autosw.TICK_LOCK_FILE)), false, 'lock released on timeout');
  assert.strictEqual(_journal.listOpen(ctx).length, 0, 'pre-swap journal closed');
  assert.strictEqual(_journal.read(ctx, j.id).result, 'tick-timeout');

  // Pending switch survived the killed tick and is picked up by the next tick
  const pend = _desktoprestart.readPending(ctx);
  assert.ok(pend && pend.actions[0].target === 'a', 'pending switch preserved');
  let appliedTo = null;
  const nextRes = await autosw.runBoundedTick(
    ctx,
    async () =>
      _desktoprestart.processPending(ctx, {
        nowMs: nowMs + 1000,
        isRunning: () => false,
        kinds: {
          account: (_c, target) => {
            appliedTo = target;
            return { ok: true };
          },
        },
      }),
    { now: () => nowMs + 1000, pid: 4243 },
  );
  assert.strictEqual(nextRes.state, 'ok');
  assert.strictEqual(nextRes.value.state, 'applied');
  assert.strictEqual(appliedTo, 'a');

  // tickMaxSeconds = 0 disables the watchdog
  _config.set(ctx, 'autoswitch.tickMaxSeconds', '0');
  let timerCalled = false;
  const noWatchdog = await autosw.runBoundedTick(ctx, async () => 'done', {
    setTimer: () => {
      timerCalled = true;
      return 't';
    },
    clearTimer: () => {},
  });
  assert.strictEqual(timerCalled, false);
  assert.strictEqual(noWatchdog.value, 'done');
});

test('tick lock skips live previous tick, reclaims dead PID, and refuses steal when pidAlive is unknown', async function () {
  const ctx = twoAccounts();
  const t0 = Date.parse('2026-12-16T03:00:00Z');
  const h1 = autosw.acquireTickLock(ctx, { nowMs: t0, pid: 7777 });
  assert.strictEqual(h1.acquired, true);

  let bodyRan = false;
  const skipped = await autosw.runBoundedTick(
    ctx,
    async () => {
      bodyRan = true;
    },
    {
      now: () => t0 + 18 * 1000,
      pidAlive: (p) => p === 7777,
      pid: 8888,
    },
  );
  assert.strictEqual(bodyRan, false);
  assert.strictEqual(skipped.state, 'skipped');
  assert.strictEqual(skipped.skipped, true);
  assert.strictEqual(skipped.line, 'tick skipped: previous tick pid 7777 running for 18s');

  // Unknown pidAlive (null or throws) must NOT steal the lock
  const unknownNotStolen = autosw.acquireTickLock(ctx, {
    nowMs: t0 + 30 * 1000,
    pidAlive: () => null,
    pid: 8888,
  });
  assert.strictEqual(unknownNotStolen.acquired, false);
  assert.strictEqual(unknownNotStolen.unknown, true);

  // Dead PID -> lock reclaimed cleanly
  const reclaimed = autosw.acquireTickLock(ctx, {
    nowMs: t0 + 30 * 1000,
    pidAlive: () => false,
    pid: 8888,
  });
  assert.strictEqual(reclaimed.acquired, true);
  assert.strictEqual(reclaimed.pid, 8888);
  assert.strictEqual(autosw.releaseTickLock(ctx, h1), false, 'old handle cannot delete new lock');
  assert.strictEqual(autosw.releaseTickLock(ctx, reclaimed), true);
});

test('CLI sister place: autoswitch.unknownTarget never vs guarded and anti-ping-pong', async function () {
  const t0 = Date.parse('2026-12-16T04:00:00Z');
  const ctx = makeCtx();
  login(ctx, 'a@example.com', 'u1', 'TA');
  core.addCurrent(ctx);
  login(ctx, 'b@example.com', 'u2', 'TB');
  core.addCurrent(ctx); // b active, a candidate
  const notices = [];
  const fetchWithUnknownA = (bPct) => async (_url, o) => {
    const tok = o.headers.Authorization.replace('Bearer ', '');
    if (tok === 'TA') return { ok: false, status: 503, headers: { get: () => null } };
    return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: bPct } }) };
  };
  // Default 'never': active b at 100%, candidate a unreadable (503) -> no switch, notifies once
  const r1 = await autosw.tick(ctx, {
    nowMs: t0,
    cacheTtlMs: 0,
    fetch: fetchWithUnknownA(100),
    notify: async (_ev, msg) => notices.push(msg),
  });
  assert.strictEqual(r1.state, 'no-candidate');
  assert.strictEqual(r1.reason, 'no readable target');
  assert.strictEqual(core.currentEmail(ctx), 'b@example.com');
  assert.strictEqual(notices.length, 1);

  // 'guarded': active b at 100%, sole candidate a unreadable & healthy history -> switches to a
  _config.set(ctx, 'autoswitch.unknownTarget', 'guarded');
  const r2 = await autosw.tick(ctx, {
    nowMs: t0 + 1000,
    cacheTtlMs: 0,
    fetch: fetchWithUnknownA(100),
    notify: async (_ev, msg) => notices.push(msg),
  });
  assert.strictEqual(r2.state, 'switched');
  assert.strictEqual(r2.switchedTo.name, 'a');
  assert.strictEqual(r2.lastResort, true);

  // Next tick: a reads 100% -> stops without switching back to b (no ping-pong)
  const r3 = await autosw.tick(ctx, {
    nowMs: t0 + 60 * 1000,
    cacheTtlMs: 0,
    fetch: usageFetch({ TA: 100, TB: 100 }),
    notify: async (_ev, msg) => notices.push(msg),
  });
  assert.strictEqual(r3.state, 'no-candidate');
  assert.strictEqual(r3.pingPongStopped, true);
  assert.strictEqual(core.currentEmail(ctx), 'a@example.com', 'must not ping-pong back to b');
  assert.strictEqual(notices.length, 2);
});

test('superviseTickProcess kills a child blocked in a sync spawnSync loop, preserves pending switch, and cleans lock', async function () {
  const ctx = twoAccounts();
  let nowMs = Date.parse('2026-12-16T05:00:00Z');
  _desktoprestart.request(
    ctx,
    { kind: 'account', target: 'a', reason: 'app quota', source: _desktoprestart.DESKTOP_QUOTA_SOURCE },
    { nowMs: nowMs },
  );
  const j = _journal.open(ctx, { target: 'a', nowMs: nowMs });
  _journal.advance(ctx, j.id, 'prepare', { status: 'done', nextStep: 'notice', nowMs: nowMs });

  // Child writes its current step to KEYFLIP_AUTOSWITCH_STEP_FILE, then blocks the event loop
  // completely in a synchronous spawnSync call (where an in-process setTimeout could never fire).
  const childCode = [
    "const fs = require('fs');",
    "const { spawnSync } = require('child_process');",
    "fs.writeFileSync(process.env.KEYFLIP_AUTOSWITCH_STEP_FILE, 'usage\\n');",
    "spawnSync(process.execPath, ['-e', 'setTimeout(function () {}, 30000)']);",
  ].join(' ');

  const tStart = Date.now();
  const res = await autosw.superviseTickProcess(
    ctx,
    { exec: process.execPath, args: ['-e', childCode] },
    {
      tickMaxSeconds: 1,
      graceMs: 100,
      noSignalHandlers: true,
      stdio: 'ignore',
      now: () => {
        nowMs += 1000;
        return nowMs;
      },
    },
  );
  const wallMs = Date.now() - tStart;
  assert.ok(
    wallMs < Math.min(10000 * slow(), 25000),
    'supervisor must kill blocked child well before 30s grandchild sleep, took ' + wallMs + 'ms',
  );
  assert.strictEqual(res.state, 'timeout');
  assert.strictEqual(res.timedOut, true);
  assert.strictEqual(res.step, 'usage');
  assert.strictEqual(res.exitCode, 124);
  assert.match(res.line, /^tick timed out at step usage after \d+s$/);
  assert.strictEqual(fs.existsSync(path.join(ctx.configDir, autosw.TICK_LOCK_FILE)), false, 'lock released on timeout');
  assert.strictEqual(_journal.listOpen(ctx).length, 0, 'pre-swap journal closed');
  assert.strictEqual(_journal.read(ctx, j.id).result, 'tick-timeout');
  const pend = _desktoprestart.readPending(ctx);
  assert.ok(pend && pend.actions[0].target === 'a', 'pending switch preserved for next tick');
});

test('tick lock reclaims reused PID, refuses unknown PID identity, and avoids pid 0 running for 0s on corrupt lock', async function () {
  const ctx = twoAccounts();
  const t0 = Date.parse('2026-12-16T05:10:00Z');
  const lockFile = path.join(ctx.configDir, autosw.TICK_LOCK_FILE);

  // 1. Live PID whose process identity does NOT match keyflip (reused PID) -> reclaimed cleanly
  fs.writeFileSync(
    lockFile,
    JSON.stringify({
      pid: 9001,
      startedAt: t0 - 3600 * 1000,
      token: 'old-tok',
      procStart: 'Mon Dec 15 00:00:00 2026',
    }) + '\n',
  );
  const reclaimed = autosw.acquireTickLock(ctx, {
    nowMs: t0,
    pid: 9002,
    pidAlive: () => true,
    pidMatchesLock: () => false,
  });
  assert.strictEqual(reclaimed.acquired, true, 'reused PID lock must be reclaimed');
  assert.strictEqual(reclaimed.pid, 9002);
  assert.strictEqual(autosw.releaseTickLock(ctx, reclaimed), true);

  // 2. Live PID whose identity is unknown (e.g. ps failed/unavailable) -> refuse steal
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 9003, startedAt: t0 - 120 * 1000, token: 'tok-3' }) + '\n');
  const unknownId = autosw.acquireTickLock(ctx, {
    nowMs: t0,
    pid: 9004,
    pidAlive: () => true,
    pidMatchesLock: () => null,
  });
  assert.strictEqual(unknownId.acquired, false);
  assert.strictEqual(unknownId.unknown, true);
  fs.rmSync(lockFile, { force: true });

  // 3. Fresh corrupt/unparseable lock file -> honest unknown-lock line, never "pid 0 running for 0s"
  fs.writeFileSync(lockFile, '{corrupt');
  const skipped = await autosw.runBoundedTick(ctx, async () => 'should-not-run', { now: () => Date.now() });
  assert.strictEqual(skipped.state, 'skipped');
  assert.strictEqual(skipped.skipped, true);
  assert.strictEqual(skipped.unknown, true);
  assert.match(skipped.line, /^tick skipped: lock state unknown \(/);
  assert.doesNotMatch(skipped.line, /pid 0 running for 0s/);
  fs.rmSync(lockFile, { force: true });
});

test('cmdAutoswitch --once exits non-zero unconditionally via exit hook even when argv[1] is not keyflip.js and offline', async function () {
  const ctx = twoAccounts();
  let exitCode = null;
  let scheduledCb = null;
  ctx.tickMaxSeconds = 1;
  ctx.exit = (code) => {
    exitCode = code;
  };
  ctx.setTimer = (fn) => {
    scheduledCb = fn;
    return 't1';
  };
  ctx.clearTimer = () => {};
  ctx.fetch = () =>
    new Promise(() => {
      // Never resolves; fires watchdog synchronously via scheduledCb below
    });
  const printed = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    printed.push(String(chunk));
    return true;
  };
  try {
    const runP = cmdAutoswitch(ctx, ['--once']);
    for (let i = 0; i < 10 && !scheduledCb; i++) await Promise.resolve();
    assert.ok(scheduledCb, 'watchdog timer scheduled');
    scheduledCb();
    await runP;
  } finally {
    process.stdout.write = origWrite;
  }
  assert.strictEqual(exitCode, 124);
  assert.match(printed.join(''), /tick timed out at step/);
  process.exitCode = 0;
});
