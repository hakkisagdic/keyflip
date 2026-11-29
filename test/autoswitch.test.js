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
import { cmdAutoswitch } from '../src/cli.js';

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
