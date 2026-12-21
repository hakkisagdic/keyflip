// The 14-day trial, the 7-day grace, seats and the value ledger (FAB-3368, src/license.js). Fixed clocks,
// throwaway keys, temp homes; no network anywhere.
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as license from '../src/license.js';
import * as history from '../src/history.js';
import * as panel from '../src/panel.js';
import * as profiles from '../src/profiles.js';
import * as teampool from '../src/teampool.js';
import { makeCtx, homeEnv, assertPrivateMode, tmpdir } from './helpers.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
const EXPIRY = '2026-06-10T00:00:00.000Z';

function keys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  license.setPublicKey(publicKey.export({ format: 'der', type: 'spki' }).toString('base64'));
  return privateKey;
}
// A context whose clock the test moves: at(ctx, '2026-06-01').
function clockCtx(start) {
  const ctx = makeCtx({ now: () => ctx.time });
  ctx.time = start;
  return ctx;
}
function licensed(ctx, priv, fields) {
  license.activate(ctx, {
    token: license.makeLicense(priv, Object.assign({ tier: 'pro', email: 'a@b.co', expiry: EXPIRY }, fields), {
      now: ctx.now,
    }),
  });
}
function paywall(value, fn) {
  const prev = process.env.KEYFLIP_LICENSING;
  if (value) process.env.KEYFLIP_LICENSING = '1';
  else delete process.env.KEYFLIP_LICENSING;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.KEYFLIP_LICENSING;
    else process.env.KEYFLIP_LICENSING = prev;
    license.setPublicKey(license.PUBKEY_B64);
  }
}

test('trial: pro for 14 days, once, and never longer by moving the clock back', function () {
  paywall(true, function () {
    const ctx = clockCtx('2026-06-01T00:00:00.000Z');
    assert.throws(() => license.requireTier(ctx, 'fleet'), /try it for 14 days: keyflip license trial/);
    const t = license.startTrial(ctx);
    assert.deepStrictEqual([t.tier, t.expiry, t.daysLeft], ['pro', '2026-06-15T00:00:00.000Z', 14]);
    assertPrivateMode(license.trialPath(ctx));
    assert.strictEqual(license.requireTier(ctx, 'fleet'), true);
    assert.throws(() => license.requireTier(ctx, 'vault'), /needs the team plan \(keyflip license activate \.\.\.\)$/);
    const s = license.status(ctx);
    assert.deepStrictEqual([s.tier, s.valid, s.reason, s.trial], ['pro', true, 'trial', true]);

    ctx.time = '2026-06-15T00:00:00.000Z';
    assert.strictEqual(license.tier(ctx), 'pro', 'the last moment still counts');
    ctx.time = '2026-06-15T00:00:00.001Z';
    assert.strictEqual(license.tier(ctx), 'free');
    assert.strictEqual(license.status(ctx).reason, 'trial-over');
    assert.throws(() => license.requireTier(ctx, 'fleet'), /needs the pro plan \(keyflip license activate \.\.\.\)$/);
    assert.throws(() => license.startTrial(ctx), /already used \(it started 2026-06-01\)/);
    ctx.time = '2026-05-31T00:00:00.000Z';
    assert.strictEqual(license.tier(ctx), 'free', 'a clock before the start opens nothing');

    fs.writeFileSync(license.trialPath(ctx), 'not json');
    assert.strictEqual(license.tier(ctx), 'free');
    assert.throws(() => license.startTrial(ctx), /already used$/);
    assert.deepStrictEqual(profiles.list(ctx.configDir), [], 'its file never lists as an account');
  });
});

test('trial: refused while the paywall is off or a paid plan is in force, and it consumes nothing', function () {
  paywall(false, function () {
    const ctx = clockCtx('2026-06-01T00:00:00.000Z');
    assert.throws(() => license.startTrial(ctx), /paywall is off/);
    assert.strictEqual(fs.existsSync(license.trialPath(ctx)), false);
  });
  paywall(true, function () {
    const ctx = clockCtx('2026-06-01T00:00:00.000Z');
    licensed(ctx, keys(), { tier: 'team' });
    assert.throws(() => license.startTrial(ctx), /already has the team plan/);
    assert.strictEqual(fs.existsSync(license.trialPath(ctx)), false);
  });
});

test('grace: the tier stays for 7 days after the expiry, says so, and then ends', function () {
  paywall(true, function () {
    const ctx = clockCtx('2026-06-01T00:00:00.000Z');
    licensed(ctx, keys());
    assert.strictEqual(license.status(ctx).daysLeft, 9);
    assert.strictEqual(license.graceNotice(ctx, 'fleet'), null);

    ctx.time = '2026-06-17T00:00:00.000Z'; // expiry + 7 days exactly
    const s = license.status(ctx);
    assert.deepStrictEqual([s.valid, s.reason, s.graceEndsAt], [false, 'expired', '2026-06-17T00:00:00.000Z']);
    assert.strictEqual(license.tier(ctx), 'pro');
    assert.strictEqual(license.requireTier(ctx, 'fleet'), true);
    assert.match(
      license.graceNotice(ctx, 'fleet'),
      /expired on 2026-06-10; paid features keep working until 2026-06-17/,
    );
    assert.strictEqual(license.graceNotice(ctx, 'list'), null, 'a free command is not nagged');

    ctx.time = '2026-06-17T00:00:00.001Z';
    assert.strictEqual(license.tier(ctx), 'free');
    assert.strictEqual(license.status(ctx).graceEndsAt, null);
    assert.throws(() => license.requireTier(ctx, 'fleet'), /needs the pro plan/);
  });
  paywall(false, function () {
    const ctx = clockCtx('2026-06-01T00:00:00.000Z');
    licensed(ctx, keys());
    ctx.time = '2026-06-12T00:00:00.000Z';
    assert.strictEqual(license.graceNotice(ctx, 'fleet'), null, 'nothing is gated, so nothing is said');
  });
});

test('grace does not let an expired license be activated', function () {
  const ctx = clockCtx('2026-06-12T00:00:00.000Z');
  const priv = keys();
  assert.throws(() => licensed(ctx, priv), /not valid \(expired\)/);
  license.setPublicKey(license.PUBKEY_B64);
});

test('seats: signed, tamper-proof, and absent from every license that does not state them', function () {
  const priv = keys();
  const now = () => '2026-06-01T00:00:00.000Z';
  const mint = (seats) =>
    license.makeLicense(priv, { tier: 'team', email: 'a@b.co', expiry: null, seats: seats }, { now });
  assert.strictEqual(license.verify(mint(5), { now }).seats, 5);
  const old = mint(undefined);
  assert.strictEqual(license.verify(old, { now }).seats, null);
  assert.strictEqual(
    Buffer.from(old.split('.')[0], 'base64url').toString(),
    '{"email":"a@b.co","expiry":null,"issued":"2026-06-01T00:00:00.000Z","tier":"team"}',
    'the bytes of a license made before seats existed',
  );
  const more = JSON.parse(Buffer.from(mint(5).split('.')[0], 'base64url').toString());
  more.seats = 500;
  const forged = Buffer.from(JSON.stringify(more)).toString('base64url') + '.' + mint(5).split('.')[1];
  assert.strictEqual(license.verify(forged, { now }).reason, 'bad-signature');
  [0, -1, 1.5, '5', 1e9].forEach(function (bad) {
    const v = license.verify(mint(bad), { now });
    assert.deepStrictEqual([v.valid, v.reason], [false, 'bad-seats'], String(bad));
  });
  license.setPublicKey(license.PUBKEY_B64);
});

test('seats: a team pool takes no more members than the license covers, only while the paywall is on', function () {
  const setup = function () {
    const ctx = clockCtx('2026-06-01T00:00:00.000Z');
    licensed(ctx, keys(), { tier: 'team', seats: 2 });
    const o = { dir: tmpdir(), pool: 'acme', passphrase: 'FAKE-pool-passphrase', owner: 'one@x.com' };
    ctx.store.setProfile('one', JSON.stringify({ claudeAiOauth: { accessToken: 'FAKE-one' } }));
    profiles.write(ctx.configDir, { name: 'one', email: 'one@x.com', oauthAccount: {}, savedAt: ctx.now() });
    teampool.publish(ctx, o);
    const add = (id, role) => teampool.addMember(ctx, Object.assign({}, o, { id: id, role: role || 'member' })).length;
    const base = teampool.members(ctx, o).length;
    return { ctx: ctx, add: add, base: base, o: o };
  };
  paywall(true, function () {
    const s = setup();
    assert.strictEqual(s.base, 1);
    assert.strictEqual(s.add('two@x.com'), 2);
    assert.strictEqual(s.add('two@x.com', 'owner'), 2, 'a new role is not a new seat');
    assert.throws(
      () => s.add('three@x.com'),
      (e) => e.code === 'SEATS_EXCEEDED' && /covers 2 seats; this would be member 3/.test(e.message),
    );
    assert.strictEqual(teampool.members(s.ctx, s.o).length, 2, 'the pool is unchanged');
  });
  paywall(false, function () {
    const s = setup();
    s.add('two@x.com');
    assert.strictEqual(s.add('three@x.com'), 3);
  });
});

test('value ledger: counts what the history records, per month, and writes nothing while the paywall is off', function () {
  const ctx = clockCtx('2026-05-31T23:00:00.000Z');
  const ev = (kind) => history.recordEvent(ctx, { kind: kind, from: 'a', to: 'b' });
  paywall(false, () => ev('autoswitch'));
  assert.strictEqual(fs.existsSync(license.valuePath(ctx)), false);
  paywall(true, function () {
    ev('autoswitch');
    ctx.time = '2026-06-01T00:00:00.000Z';
    [
      'autoswitch',
      'proxy-failover',
      'autoswitch-early',
      'autoswitch-desktop',
      'failover-engage',
      'autoswitch-return',
    ].forEach(ev);
  });
  const v = license.valueSummary(ctx);
  assert.deepStrictEqual(v, {
    month: '2026-06',
    thisMonth: { limitSwitches: 2, earlySwitches: 1, desktopSwitches: 1, apiFailovers: 1 },
    total: { limitSwitches: 3, earlySwitches: 1, desktopSwitches: 1, apiFailovers: 1 },
    since: '2026-05-31T23:00:00.000Z',
  });
  assertPrivateMode(license.valuePath(ctx));
  fs.appendFileSync(license.valuePath(ctx), '{"at":"2026-06-01T0');
  assert.strictEqual(license.valueSummary(ctx).total.limitSwitches, 3, 'a torn last line is skipped');
  assert.strictEqual(history.readEvents(ctx).length, 8, 'the history itself is as before');
});

test('panel: the plan is a figure only while the paywall is on, without the address', function () {
  const ctx = clockCtx('2026-06-12T00:00:00.000Z');
  const plan = () => panel.viewState(ctx, panel.buildState(ctx)).kpis.find((k) => k.id === 'plan');
  assert.strictEqual(paywall(false, plan), undefined);
  paywall(true, function () {
    assert.deepStrictEqual([plan().value, plan().sub], ['free', 'no license']);
    ctx.time = '2026-06-01T00:00:00.000Z';
    licensed(ctx, keys());
    assert.strictEqual(plan().sub, 'until 2026-06-10');
    ctx.time = '2026-06-12T00:00:00.000Z';
    assert.deepStrictEqual([plan().value, plan().sub, plan().tone], ['pro', 'expired; works until 2026-06-17', 'hi']);
    assert.strictEqual(JSON.stringify(panel.viewState(ctx, panel.buildState(ctx))).indexOf('a@b.co'), -1);
  });
});

test('CLI: trial, usage and status; nothing changes while the paywall is off', function () {
  const home = tmpdir();
  const run = function (args, on) {
    const env = Object.assign(homeEnv(home), { KEYFLIP_VCS: 'off' });
    delete env.KEYFLIP_LICENSING;
    if (on) env.KEYFLIP_LICENSING = '1';
    return spawnSync(process.execPath, [BIN].concat(args), { encoding: 'utf8', env: env });
  };
  const off = run(['license', 'trial']);
  assert.strictEqual(off.status, 1);
  assert.match(off.stderr, /paywall is off/);
  assert.match(run(['license', 'usage']).stdout, /Nothing is counted while the paywall is off/);
  assert.strictEqual(run(['cost', '--json']).status, 0, 'a paid command stays open');
  const locked = run(['cost', '--json'], true);
  assert.strictEqual(locked.status, 1);
  assert.match(locked.stderr, /keyflip license trial/);
  assert.match(run(['license', 'trial'], true).stdout, /the pro plan is open for 14 days/);
  assert.strictEqual(run(['cost', '--json'], true).status, 0);
  const st = JSON.parse(run(['license', 'status', '--json'], true).stdout.trim().split('\n').pop());
  assert.deepStrictEqual([st.plan, st.trial, st.reason, st.seats], ['pro', true, 'trial', null]);
});
