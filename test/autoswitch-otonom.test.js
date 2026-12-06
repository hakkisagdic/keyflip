// The unattended policy "soonest weekly reset first, switch at the threshold, come back when it has room":
// the tick and the read-only plan (autoswitchplan.js) on the same readings, so the two cannot drift.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as autosw from '../src/autoswitch.js';
import * as asplan from '../src/autoswitchplan.js';
import * as core from '../src/core.js';
import * as desktophold from '../src/desktophold.js';
import * as _mcp from '../src/mcp.js';
import { makeCtx, writeClaude } from './helpers.js';

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');

const NOW = Date.parse('2026-12-04T19:00:00Z');
const FRI = '2026-12-07T01:00:00Z'; // the active account: its window resets first
const SUN = '2026-12-11T10:00:00Z';
const LATER = '2026-12-14T01:00:00Z';

function login(ctx, email, uid, tok) {
  writeClaude(ctx, { oauthAccount: { emailAddress: email }, userID: uid });
  ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: tok } }));
}
// tok -> { pct, resetsAt }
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
        return { five_hour: { utilization: 0 }, seven_day: seven };
      },
    };
  };
}
// 'sun' saved first, 'fri' active
function pair(extra) {
  const ctx = makeCtx();
  login(ctx, 'sun@example.test', 'u1', 'TS');
  core.addCurrent(ctx);
  if (extra) {
    login(ctx, 'dead@example.test', 'u3', 'TD');
    core.addCurrent(ctx);
  }
  login(ctx, 'fri@example.test', 'u2', 'TF');
  core.addCurrent(ctx);
  return ctx;
}
function opts(fetch, more) {
  return Object.assign(
    {
      threshold: 99,
      strategy: 'soonest-reset',
      soonestMarginHours: 6,
      warnPoints: 2,
      nowMs: NOW,
      cacheTtlMs: 0,
      resetRead: { web: false, seed: '' },
      limitSignal: false,
      service: false,
      desktop: false,
    },
    { fetch: fetch },
    more || {},
  );
}
async function both(ctx, fetch, more) {
  const p = await asplan.plan(ctx, opts(fetch, more));
  const r = await autosw.tick(ctx, opts(fetch, more));
  return { p: p.decision, r: r };
}

test('below the threshold: stay; the plan names the account the threshold move would take', async function () {
  const ctx = pair();
  const f = weeklyFetch({ TF: { pct: 80, resetsAt: FRI }, TS: { pct: 0, resetsAt: SUN } });
  const { p, r } = await both(ctx, f);
  assert.strictEqual(p.action, 'stay');
  assert.strictEqual(p.next, 'sun');
  assert.strictEqual(r.state, 'below');
  assert.strictEqual(core.currentEmail(ctx), 'fri@example.test');
});

test('the plan writes nothing: no switch, no autoswitch state, no warning record', async function () {
  const ctx = pair();
  const f = weeklyFetch({ TF: { pct: 99, resetsAt: FRI }, TS: { pct: 0, resetsAt: SUN } });
  const p = await asplan.plan(ctx, opts(f));
  assert.strictEqual(p.decision.action, 'switch');
  assert.strictEqual(core.currentEmail(ctx), 'fri@example.test');
  assert.strictEqual(autosw.readState(ctx), null);
  assert.strictEqual(autosw.readWarn(ctx), null);
});

test('warning once per crossing, naming the target; cleared when usage drops back', async function () {
  const ctx = pair();
  const at = function (pct) {
    return weeklyFetch({ TF: { pct: pct, resetsAt: FRI }, TS: { pct: 0, resetsAt: SUN } });
  };
  const { p, r } = await both(ctx, at(97));
  assert.strictEqual(r.state, 'below');
  assert.deepStrictEqual(r.approaching, { account: 'fri', used: 97, threshold: 99, target: 'sun' });
  assert.deepStrictEqual(p.approaching, { account: 'fri', used: 97, threshold: 99, target: 'sun' });
  const r2 = await autosw.tick(ctx, opts(at(98)));
  assert.strictEqual(r2.approaching, undefined, 'once per crossing');
  const r3 = await autosw.tick(ctx, opts(at(90)));
  assert.strictEqual(r3.approaching, undefined);
  assert.strictEqual(autosw.readWarn(ctx), null, 'cleared under the warning level');
  const r4 = await autosw.tick(ctx, opts(at(97)));
  assert.strictEqual(r4.approaching.target, 'sun', 'warns again on the next crossing');
  // warnPoints 0 = off
  const ctx2 = pair();
  const r5 = await autosw.tick(ctx2, opts(at(97), { warnPoints: 0 }));
  assert.strictEqual(r5.approaching, undefined);
});

test('at the threshold: move; back to the account it left once that one has room (window unchanged)', async function () {
  const ctx = pair();
  const s1 = await both(ctx, weeklyFetch({ TF: { pct: 99, resetsAt: FRI }, TS: { pct: 0, resetsAt: SUN } }));
  assert.strictEqual(s1.p.action, 'switch');
  assert.strictEqual(s1.p.target, 'sun');
  assert.strictEqual(s1.r.state, 'switched');
  assert.strictEqual(s1.r.switchedTo.name, 'sun');
  assert.strictEqual(autosw.readState(ctx).primary, 'fri');
  // still full: stay on sun
  const s2 = await both(ctx, weeklyFetch({ TF: { pct: 99.5, resetsAt: FRI }, TS: { pct: 3, resetsAt: SUN } }));
  assert.strictEqual(s2.p.action, 'stay');
  assert.strictEqual(s2.r.state, 'below');
  // the owner resets fri (usage drops, window unchanged): it is the soonest-resetting account with room again
  const s3 = await both(ctx, weeklyFetch({ TF: { pct: 0, resetsAt: FRI }, TS: { pct: 5, resetsAt: SUN } }));
  assert.strictEqual(s3.p.action, 'return');
  assert.strictEqual(s3.p.target, 'fri');
  assert.strictEqual(s3.r.state, 'switched-back');
  assert.strictEqual(core.currentEmail(ctx), 'fri@example.test');
});

test('soonest-reset: no return to an account whose window now resets later than the active one', async function () {
  const ctx = pair();
  await autosw.tick(ctx, opts(weeklyFetch({ TF: { pct: 99, resetsAt: FRI }, TS: { pct: 0, resetsAt: SUN } })));
  assert.strictEqual(core.currentEmail(ctx), 'sun@example.test');
  // fri was reset AND its window moved past sun's: sun is spent first
  const s = await both(ctx, weeklyFetch({ TF: { pct: 0, resetsAt: LATER }, TS: { pct: 5, resetsAt: SUN } }));
  assert.strictEqual(s.p.action, 'stay');
  assert.match(s.p.returnHeld, /not returning to fri/);
  assert.strictEqual(s.r.state, 'below');
  assert.match(s.r.returnHeld, /not returning to fri/);
  assert.strictEqual(core.currentEmail(ctx), 'sun@example.test');
  // strategy best keeps the old behaviour: back to the primary
  const r = await autosw.tick(
    ctx,
    opts(weeklyFetch({ TF: { pct: 0, resetsAt: LATER }, TS: { pct: 5, resetsAt: SUN } }), { strategy: 'best' }),
  );
  assert.strictEqual(r.state, 'switched-back');
});

test('hysteresis: an account left near the threshold is not taken back by the early move', async function () {
  const ctx = pair();
  await autosw.tick(ctx, opts(weeklyFetch({ TF: { pct: 99, resetsAt: FRI }, TS: { pct: 0, resetsAt: SUN } })));
  autosw.clearState(ctx); // no switch-back record: only the early move could pick fri
  const s = await both(ctx, weeklyFetch({ TF: { pct: 95, resetsAt: FRI }, TS: { pct: 10, resetsAt: SUN } }));
  assert.strictEqual(s.p.action, 'stay');
  assert.strictEqual(s.r.state, 'below');
  assert.strictEqual(core.currentEmail(ctx), 'sun@example.test');
  // with real room (>= the switch-back floor) the early move takes it
  const s2 = await both(ctx, weeklyFetch({ TF: { pct: 60, resetsAt: FRI }, TS: { pct: 10, resetsAt: SUN } }));
  assert.strictEqual(s2.p.action, 'early');
  assert.strictEqual(s2.p.target, 'fri');
  assert.strictEqual(s2.r.state, 'switched');
  assert.strictEqual(s2.r.early, true);
});

test('after the weekly reset: the account that now resets first is spent first (early move)', async function () {
  const ctx = pair();
  const s = await both(ctx, weeklyFetch({ TF: { pct: 0, resetsAt: LATER }, TS: { pct: 30, resetsAt: SUN } }));
  assert.strictEqual(s.p.action, 'early');
  assert.strictEqual(s.p.target, 'sun');
  assert.strictEqual(s.r.state, 'switched');
  assert.strictEqual(s.r.switchedTo.name, 'sun');
});

test('a dead saved login is never a target, even when its usage reads well', async function () {
  const ctx = pair(true);
  const deadLogin = function (c, name) {
    return name === 'dead' ? 'dead: saved login expired, refresh rejected (run: keyflip login dead)' : null;
  };
  const f = weeklyFetch({
    TF: { pct: 99, resetsAt: FRI },
    TS: { pct: 50, resetsAt: SUN },
    TD: { pct: 0, resetsAt: '2026-12-05T01:00:00Z' },
  });
  const s = await both(ctx, f, { deadLogin: deadLogin });
  assert.strictEqual(s.p.action, 'switch');
  assert.strictEqual(s.p.target, 'sun');
  assert.strictEqual(s.r.state, 'switched');
  assert.strictEqual(s.r.switchedTo.name, 'sun');
  assert.ok(
    s.r.skippedCandidates.some(function (k) {
      return k.name === 'dead';
    }),
  );
  const p = await asplan.plan(ctx, opts(f, { deadLogin: deadLogin }));
  const dead = p.accounts.find(function (a) {
    return a.name === 'dead';
  });
  assert.strictEqual(dead.runnable, false);
  assert.match(dead.why, /refresh rejected/);
});

test('a saved login that is a copy of the live token is never a target (duplicate credential)', async function () {
  const ctx = pair();
  ctx.store.setProfile('sun', ctx.store.getProfile('fri')); // sun's saved login is fri's token
  ctx.store.setProfile('longlived__fri', ctx.store.getProfile('fri')); // the token was minted for fri
  const f = weeklyFetch({ TF: { pct: 99, resetsAt: FRI }, TS: { pct: 0, resetsAt: SUN } });
  const s = await both(ctx, f);
  assert.strictEqual(s.p.action, 'no-candidate');
  assert.notStrictEqual(s.r.state, 'switched');
  assert.ok(
    s.r.skippedCandidates.some(function (k) {
      return k.name === 'sun' && /^duplicate credential/.test(k.reason);
    }),
  );
  const p = await asplan.plan(ctx, opts(f));
  const sun = p.accounts.find(function (a) {
    return a.name === 'sun';
  });
  assert.strictEqual(sun.runnable, false);
  assert.match(sun.why, /^duplicate credential: the saved CLI login of sun is the same token as fri's/);
});

test('no account with room: stay, never a paid API', async function () {
  const ctx = pair();
  const f = weeklyFetch({ TF: { pct: 100, resetsAt: FRI }, TS: { pct: 100, resetsAt: SUN } });
  const s = await both(ctx, f);
  assert.strictEqual(s.p.action, 'no-candidate');
  assert.match(s.p.reason, /no paid API/);
  assert.strictEqual(s.r.state, 'no-candidate');
  assert.strictEqual(core.currentEmail(ctx), 'fri@example.test');
});

test('what-if readings: --assume name=pct[@ISO]', async function () {
  assert.deepStrictEqual(asplan.parseAssume(['fri=99']), { fri: { pct: 99 } });
  assert.deepStrictEqual(asplan.parseAssume(['fri=0']), { fri: { pct: 0 } });
  assert.deepStrictEqual(asplan.parseAssume(['fri=100']), { fri: { pct: 100 } });
  assert.deepStrictEqual(asplan.parseAssume(['fri=99.5']), { fri: { pct: 99.5 } });
  assert.deepStrictEqual(asplan.parseAssume(['fri=0@2026-12-14T01:00:00Z']), {
    fri: { pct: 0, resetsAt: '2026-12-14T01:00:00.000Z' },
  });
  assert.throws(function () {
    asplan.parseAssume(['fri']);
  }, /bad --assume/);
  assert.throws(function () {
    asplan.parseAssume(['fri=1@not-a-date']);
  }, /bad reset time/);
  assert.throws(function () {
    asplan.parseAssume(['fri=150']);
  }, /percent must be 0\.\.100/);
  assert.throws(function () {
    asplan.parseAssume(['fri=100.1']);
  }, /percent must be 0\.\.100/);
  assert.throws(function () {
    asplan.parseAssume(['fri=-1']);
  }, /percent must be 0\.\.100/);
  const ctx = pair();
  const f = weeklyFetch({ TF: { pct: 80, resetsAt: FRI }, TS: { pct: 0, resetsAt: SUN } });
  const p = await asplan.plan(ctx, opts(f, { assume: asplan.parseAssume(['fri=99']) }));
  assert.strictEqual(p.decision.action, 'switch');
  assert.strictEqual(p.decision.target, 'sun');
  assert.deepStrictEqual(p.assumed, ['fri']);
  await assert.rejects(function () {
    return asplan.plan(ctx, opts(f, { assume: asplan.parseAssume(['nosuch=50']) }));
  }, /unknown account in --assume: nosuch \(known: fri, sun\)/);
  await assert.rejects(function () {
    return asplan.plan(ctx, opts(f, { assume: asplan.parseAssume(['fri=99', 'nosuch=50']) }));
  }, /unknown account in --assume: nosuch \(known: fri, sun\)/);
});

test('CLI: keyflip autoswitch plan --assume rejects out-of-range pct and unknown accounts', function () {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-assume-'));
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{}');
    const runCli = function (args) {
      return spawnSync(process.execPath, [BIN].concat(args), {
        encoding: 'utf8',
        env: Object.assign({}, process.env, {
          HOME: home,
          USERPROFILE: home,
          XDG_CONFIG_HOME: path.join(home, '.config'),
          KEYFLIP_CONFIG_DIR: path.join(home, '.config', 'keyflip'),
          APPDATA: path.join(home, 'AppData', 'Roaming'),
          KEYFLIP_TEST_OFFLINE: '1',
          KEYFLIP_TEST_CLAUDE: 'stopped',
          KEYFLIP_APP_BUNDLE: path.join(home, 'no-such-Claude.app'),
        }),
      });
    };

    const r1 = runCli(['autoswitch', 'plan', '--assume', 'nosuch=50']);
    assert.strictEqual(r1.status, 1);
    assert.match(r1.stderr, /unknown account/);
    assert.strictEqual(r1.stdout.trim(), '');

    const r2 = runCli(['autoswitch', 'plan', '--assume', 'nosuch=50', '--json']);
    assert.strictEqual(r2.status, 1);
    assert.match(r2.stderr, /unknown account/);
    const parsed = JSON.parse(r2.stdout);
    assert.match(parsed.error.message, /unknown account/);
    assert.strictEqual(parsed.autoswitchPlan, undefined);

    const r3 = runCli(['autoswitch', 'plan', '--assume', 'fri=150']);
    assert.strictEqual(r3.status, 1);
    assert.match(r3.stderr, /percent must be 0\.\.100/);
    assert.strictEqual(r3.stdout.trim(), '');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('desktop: an early (soonest-reset) move may go to a fuller account; a manual hold still wins', function () {
  const ctx = makeCtx();
  const usedPct = function (n) {
    return { fri: 0, sun: 30 }[n];
  };
  assert.match(
    desktophold.refuseAuto(ctx, 'sun', { current: 'fri', usedPct: usedPct }),
    /fuller/,
    'a plain automatic move never goes to a fuller account',
  );
  assert.strictEqual(desktophold.refuseAuto(ctx, 'sun', { current: 'fri', usedPct: usedPct, early: true }), null);
  desktophold.recordManual(ctx, 'fri', { nowMs: NOW });
  assert.match(
    desktophold.refuseAuto(ctx, 'sun', { current: 'fri', usedPct: usedPct, early: true, nowMs: NOW + 1000 }),
    /by hand/,
  );
});

test('MCP: a read-only plan tool, and the service takes soonest-reset', async function () {
  const planTool = _mcp.TOOLS.find(function (t) {
    return t.name === 'keyflip_autoswitch_plan';
  });
  assert.ok(planTool, 'keyflip_autoswitch_plan exists');
  assert.strictEqual(planTool.annotations.readOnlyHint, true);
  const svcTool = _mcp.TOOLS.find(function (t) {
    return t.name === 'keyflip_autoswitch_service';
  });
  assert.ok(svcTool.inputSchema.properties.strategy.enum.indexOf('soonest-reset') !== -1);
  const ctx = pair();
  ctx.fetch = weeklyFetch({ TF: { pct: 80, resetsAt: FRI }, TS: { pct: 0, resetsAt: SUN } });
  const out = await planTool.run(ctx, { assume: ['fri=99'] });
  assert.strictEqual(out.autoswitchPlan.decision.action, 'switch');
  assert.strictEqual(core.currentEmail(ctx), 'fri@example.test', 'the tool switched nothing');
  assert.ok(!fs.existsSync(path.join(ctx.configDir, '.autoswitch-state.json')));
});
