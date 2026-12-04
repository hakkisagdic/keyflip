// FAB-2435: under launchd the daemon's long-running services met one Keychain fault (a `security`
// timeout on a loaded machine) and then read every account as "no saved CLI login" until a restart:
// the store's file fallback was sticky for the life of the process, and every caller turned the
// Keychain error into "no login". These tests pin the fix: the fallback is a short pause, a timed-out
// read is asked again, and a Keychain error is "keychain unreadable" everywhere, never "no login".
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { HybridStore, KeychainStore, FileStore, MemoryStore } from '../src/stores/index.js';
import * as accountdir from '../src/accountdir.js';
import * as pace from '../src/pace.js';
import * as usage from '../src/usage.js';
import * as loginhealth from '../src/loginhealth.js';
import * as profiles from '../src/profiles.js';
import * as update from '../src/update.js';
import { makeCtx, tmpdir } from './helpers.js';

const NOW = 1800000000000;

function oauth(tok) {
  return JSON.stringify({ claudeAiOauth: { accessToken: tok, scopes: ['user:inference', 'user:profile'] } });
}

function keychainErr() {
  const e = new Error('Keychain read of "keyflip:x" failed: timed out (keychain locked or waiting on a prompt?)');
  e.code = 'EKEYCHAIN';
  return e;
}

// A store whose Keychain can be broken and mended between calls.
class FlakyStore extends MemoryStore {
  constructor() {
    super();
    this.type = 'keychain';
    this.broken = false;
  }
  getProfile(name) {
    if (this.broken) throw keychainErr();
    return super.getProfile(name);
  }
}

// A fake `security` runner: a shared item map, and a switch that makes reads time out.
function fakeSecurity(items) {
  const st = { items: items || {}, timeouts: 0, calls: 0 };
  st.run = function (cmd, args) {
    st.calls++;
    if (args[0] === 'find-generic-password') {
      if (st.timeouts > 0) {
        st.timeouts--;
        return { code: null, stdout: '', stderr: '', timedOut: true };
      }
      const svc = args[args.indexOf('-s') + 1];
      if (!(svc in st.items)) return { code: 44, stdout: '', stderr: '', timedOut: false };
      return { code: 0, stdout: st.items[svc] + '\n', stderr: '', timedOut: false };
    }
    return { code: 0, stdout: '', stderr: '', timedOut: false };
  };
  return st;
}

function hybrid(sec, clock) {
  const home = tmpdir();
  return new HybridStore(
    new KeychainStore({ account: 'me', runner: sec.run }),
    new FileStore({ credsFilePath: path.join(home, 'creds.json'), profileCredDir: path.join(home, 'creds') }),
    { retryMs: 60000, now: clock },
  );
}

test('one timed-out read is asked again before it counts as a Keychain failure', function () {
  const sec = fakeSecurity({ 'keyflip:a': 'A1' });
  sec.timeouts = 1;
  const kc = new KeychainStore({ account: 'me', runner: sec.run });
  assert.strictEqual(kc.getProfile('a'), 'A1');
  assert.strictEqual(sec.calls, 2);
  sec.timeouts = 2;
  assert.throws(
    () => kc.getProfile('a'),
    (e) => e.code === 'EKEYCHAIN' && /timed out/.test(e.message),
  );
});

test('the file fallback after a Keychain fault is a pause, not for the life of the process', function () {
  let t = NOW;
  const sec = fakeSecurity({ 'keyflip:a': 'A1', 'keyflip:b': 'B1' });
  const s = hybrid(sec, () => t);
  sec.timeouts = 2; // both tries of the first read time out
  assert.throws(
    () => s.getProfile('a'),
    (e) => e.code === 'EKEYCHAIN',
  );
  assert.strictEqual(s.fallback, true);
  // Inside the pause a profile without a file copy is the Keychain error again: never a silent null.
  assert.throws(
    () => s.getProfile('b'),
    (e) => e.code === 'EKEYCHAIN',
  );
  t += 60001; // the pause is over: the Keychain is asked again and answers
  assert.strictEqual(s.fallback, false);
  assert.strictEqual(s.getProfile('b'), 'B1');
  assert.strictEqual(s.getProfile('a'), 'A1');
});

test('an unreadable Keychain is "keychain unreadable" for the job picker, never "no saved CLI login"', async function () {
  const store = new FlakyStore();
  const ctx = makeCtx({ store: store });
  ['freeskynet', 'yahoo'].forEach(function (n) {
    profiles.write(ctx.configDir, {
      name: n,
      email: n + '@example.com',
      oauthAccount: { emailAddress: n + '@example.com' },
    });
    store.setProfile(n, oauth('T-' + n));
  });
  assert.deepStrictEqual(accountdir.loginState(ctx, 'yahoo'), { kind: 'oauth', unreadable: null });
  store.broken = true;
  const ls = accountdir.loginState(ctx, 'yahoo');
  assert.strictEqual(ls.kind, null);
  assert.match(ls.unreadable, /timed out/);
  const rows = await pace.readAccounts(ctx, { infos: {}, nowMs: NOW, deadReason: () => null });
  rows.forEach(function (r) {
    assert.strictEqual(r.runnable, false);
    assert.ok(r.unreadable, r.account + ' carries the Keychain error');
    const why = accountdir.notRunnableReason(r);
    assert.match(why, /keychain unreadable/);
    assert.doesNotMatch(why, /no saved CLI login/);
  });
  const p = pace.pick(pace.compute(rows, { nowMs: NOW }), {}, { nowMs: NOW });
  assert.strictEqual(p.account, null);
  assert.match(p.reason, /freeskynet: keychain unreadable/);
  assert.doesNotMatch(p.reason, /no saved CLI login/);
  // A genuinely missing login still says so.
  const gone = accountdir.notRunnableReason({ account: 'x', runnable: false });
  assert.strictEqual(gone, 'x: no saved CLI login');
});

test('a usage read that meets an unreadable Keychain keeps the last reading and leaves the shared cache alone', async function () {
  const store = new FlakyStore();
  const ctx = makeCtx({ store: store });
  store.setProfile('a', oauth('TA'));
  const f = async function () {
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ seven_day: { utilization: 40, resets_at: null } }),
    };
  };
  const r1 = await usage.usageForProfiles(ctx, ['a'], { fetch: f, nowMs: NOW, cacheTtlMs: 0 });
  assert.strictEqual(r1.a.status, 'ok');
  const cacheFile = path.join(ctx.configDir, '.usage-cache.json');
  const before = fs.readFileSync(cacheFile, 'utf8');
  store.broken = true;
  const r2 = await usage.usageForProfiles(ctx, ['a'], { fetch: f, nowMs: NOW + 120000, cacheTtlMs: 0 });
  assert.strictEqual(r2.a.status, 'keychain-unreadable');
  assert.notStrictEqual(r2.a.status, 'no-creds');
  assert.ok(r2.a.lastGood, 'the last good reading rides along');
  assert.strictEqual(fs.readFileSync(cacheFile, 'utf8'), before, 'no "no login" written over the shared cache');
});

test('login health names an unreadable Keychain as its own state, not an unknown or missing login', async function () {
  const store = new FlakyStore();
  const ctx = makeCtx({ store: store });
  profiles.write(ctx.configDir, { name: 'yahoo', email: 'y@example.com', oauthAccount: {} });
  store.setProfile('yahoo', oauth('TY'));
  store.broken = true;
  const h = await loginhealth.collect(ctx, {
    noDefaults: true,
    now: NOW,
    home: tmpdir(),
    env: {},
    keysmithConfig: path.join(tmpdir(), 'none', 'config.json'),
    sessionReport: () => ({ accounts: [], stale: null }),
    kiroAccounts: () => [],
    kiroKeys: () => [],
    antigravityCaptures: () => [],
    codexCaptures: () => [],
  });
  const r = h.rows.find((x) => x.provider === 'claude-cli' && x.account === 'yahoo');
  assert.strictEqual(r.status, 'keychain-unreadable');
  assert.match(r.reason, /Keychain could not be read \(.*timed out/);
  assert.strictEqual(r.needsHumanWithin72h, false);
});

test('after an upgrade the installed daemon job is rewritten and reloaded by the new binary', function () {
  const home = tmpdir();
  assert.deepStrictEqual(update.servicesAfterUpgrade(home, 'darwin'), []);
  const la = path.join(home, 'Library', 'LaunchAgents');
  fs.mkdirSync(la, { recursive: true });
  fs.writeFileSync(path.join(la, 'dev.keyflip.daemon.plist'), '<plist/>');
  assert.deepStrictEqual(update.servicesAfterUpgrade(home, 'darwin'), [['daemon', 'start']]);
  assert.deepStrictEqual(update.servicesAfterUpgrade(home, 'linux'), []);
});
