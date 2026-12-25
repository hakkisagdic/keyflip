// Frictionless sign-ins: the login health table, never losing a good capture, restore-capture, and
// the daemon's renewal pass. Every path that would touch a real app, Keychain or network is a fake.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import _child_process from 'child_process';
import { fileURLToPath } from 'url';
import * as appauth from '../src/appauth.js';
import * as browser from '../src/browser.js';
import * as capturekeep from '../src/capturekeep.js';
import * as core from '../src/core.js';
import * as history from '../src/history.js';
import * as loginhealth from '../src/loginhealth.js';
import * as profiles from '../src/profiles.js';
import * as refresh from '../src/refresh.js';
import { makeCtx } from './helpers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');
const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const DAY = 86400000;

function clockCtx(over) {
  let t = NOW;
  const ctx = makeCtx(
    Object.assign(
      {
        appDataDir: true,
        now: function () {
          t += 1; // every call a new millisecond: distinct backup stamps
          return new Date(t).toISOString();
        },
      },
      over || {},
    ),
  );
  if (ctx.appDataDir) fs.mkdirSync(ctx.appDataDir, { recursive: true });
  return ctx;
}

function appLogin(ctx, token, cookieText) {
  fs.writeFileSync(
    path.join(ctx.appDataDir, 'config.json'),
    JSON.stringify({ 'oauth:tokenCache': token + '-V1', 'oauth:tokenCacheV2': token + '-V2' }),
  );
  fs.writeFileSync(path.join(ctx.appDataDir, 'Cookies'), cookieText);
}

function oauthBlob(o) {
  return JSON.stringify({
    claudeAiOauth: Object.assign({ accessToken: 'at-' + Math.random(), scopes: ['user:inference', 'user:profile'] }, o),
  });
}

// Fakes for every probe collect() would otherwise run on the machine.
function quietProbes(extra) {
  return Object.assign(
    {
      noDefaults: true,
      now: NOW,
      home: fs.mkdtempSync(path.join(os.tmpdir(), 'kf-health-home-')),
      env: {},
      keysmithConfig: path.join(os.tmpdir(), 'no-such-keysmith', 'config.json'),
      sessionReport: function () {
        return { accounts: [], stale: null };
      },
      kiroAccounts: function () {
        return [];
      },
      kiroKeys: function () {
        return [];
      },
      antigravityCaptures: function () {
        return [];
      },
      codexCaptures: function () {
        return [];
      },
    },
    extra || {},
  );
}

// ---- 1. a desktop capture without sessionKey is refused and the old one kept ----------------------

test('a desktop capture without sessionKey is refused and the saved one is kept', function () {
  const ctx = clockCtx();
  appLogin(ctx, 'GOOD', 'sessionKey GOOD-COOKIES');
  assert.strictEqual(appauth.snapshotToProfile(ctx, 'freeskynet').cookies, 'ok');
  const savedCfg = fs.readFileSync(appauth.profilePath(ctx, 'freeskynet'), 'utf8');
  const savedCk = fs.readFileSync(appauth.profileCookiesPath(ctx, 'freeskynet'), 'utf8');

  appLogin(ctx, 'SIGNEDOUT', 'only activitySessionId here'); // the app lost its session
  const r = appauth.snapshotToProfile(ctx, 'freeskynet');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.refused, true);
  assert.strictEqual(r.cookies, 'kept');
  assert.match(r.reason, /sessionKey/);
  assert.strictEqual(fs.readFileSync(appauth.profilePath(ctx, 'freeskynet'), 'utf8'), savedCfg);
  assert.strictEqual(fs.readFileSync(appauth.profileCookiesPath(ctx, 'freeskynet'), 'utf8'), savedCk);
  // nothing staged is left behind next to the capture
  const left = fs.readdirSync(path.join(ctx.configDir, 'app')).filter((n) => n.indexOf('.new-') !== -1);
  assert.deepStrictEqual(left, []);
  // the saved login still restores
  assert.strictEqual(appauth.applyFromProfile(ctx, 'freeskynet').ok, true);
});

test('a first desktop capture without sessionKey is still saved as incomplete (nothing to lose)', function () {
  const ctx = clockCtx();
  appLogin(ctx, 'NEW', 'no session yet');
  const r = appauth.snapshotToProfile(ctx, 'fresh');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.cookies, 'incomplete');
});

test('overwriting a desktop capture keeps the previous one in a dated backup (keeps 3 aged, young wait)', function () {
  const ctx = clockCtx({ platform: 'darwin' });
  for (let i = 0; i < 6; i++) {
    appLogin(ctx, 'T' + i, 'sessionKey C' + i);
    assert.strictEqual(appauth.snapshotToProfile(ctx, 'acct').cookies, 'ok');
  }
  // All 5 backups are young (< 7 days), so all 5 wait.
  const b = capturekeep.list(ctx, 'acct', 'app');
  assert.strictEqual(b.length, 5);
  assert.deepStrictEqual(b[0].files, ['app.json', 'cookies']);
  // newest backup = the capture before the current one
  assert.strictEqual(fs.readFileSync(path.join(b[0].dir, 'cookies'), 'utf8'), 'sessionKey C4');
  const mode = fs.statSync(path.join(b[0].dir, 'cookies')).mode & 0o777;
  if (process.platform !== 'win32') assert.strictEqual(mode, 0o600);
  // an identical re-capture adds no backup
  appauth.snapshotToProfile(ctx, 'acct');
  assert.strictEqual(capturekeep.list(ctx, 'acct', 'app')[0].stamp, b[0].stamp);

  // Once backups age past 7 days, pruning keeps capturekeep.KEEP (3) and moves older ones to Trash.
  const oldTime = new Date(Date.now() - 10 * DAY);
  b.forEach(function (entry) {
    fs.utimesSync(entry.dir, oldTime, oldTime);
  });
  appLogin(ctx, 'T6', 'sessionKey C6');
  assert.strictEqual(appauth.snapshotToProfile(ctx, 'acct').cookies, 'ok');
  assert.strictEqual(capturekeep.list(ctx, 'acct', 'app').length, capturekeep.KEEP);
  assert.strictEqual(fs.readdirSync(path.join(ctx.home, '.Trash')).length, 3);
});

// ---- 2. restore-capture brings back the backup ----------------------------------------------------

test('restore-capture brings back the desktop backup (and backs up what it replaces)', function () {
  const ctx = clockCtx();
  appLogin(ctx, 'OLD', 'sessionKey OLD');
  appauth.snapshotToProfile(ctx, 'acct');
  appLogin(ctx, 'NEW', 'sessionKey NEW');
  appauth.snapshotToProfile(ctx, 'acct');
  assert.strictEqual(fs.readFileSync(appauth.profileCookiesPath(ctx, 'acct'), 'utf8'), 'sessionKey NEW');

  const r = capturekeep.restore(ctx, 'acct', 'app', {});
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(fs.readFileSync(appauth.profileCookiesPath(ctx, 'acct'), 'utf8'), 'sessionKey OLD');
  assert.match(fs.readFileSync(appauth.profilePath(ctx, 'acct'), 'utf8'), /OLD-V2/);
  // the NEW capture it replaced is now the newest backup
  assert.strictEqual(
    fs.readFileSync(path.join(capturekeep.list(ctx, 'acct', 'app')[0].dir, 'cookies'), 'utf8'),
    'sessionKey NEW',
  );
});

test('restore-capture --from picks the backup of that date; an unknown date is refused', function () {
  const ctx = clockCtx();
  capturekeep.backup(ctx, 'acct', 'cli', { 'cli.json': oauthBlob({ refreshToken: 'rt-1' }) });
  const stamp = capturekeep.list(ctx, 'acct', 'cli')[0].stamp;
  assert.strictEqual(capturekeep.restore(ctx, 'acct', 'cli', { from: '2026-12-01' }).ok, true);
  assert.match(ctx.store.getProfile('acct'), /rt-1/);
  assert.strictEqual(capturekeep.restore(ctx, 'acct', 'cli', { from: '2020-01-01' }).ok, false);
  assert.ok(stamp.indexOf('2026-12-01T12-00-00') === 0);
});

test('restore-capture never puts back a backup without a sessionKey', function () {
  const ctx = clockCtx();
  capturekeep.backup(ctx, 'acct', 'app', { 'app.json': '{}', cookies: 'no session' });
  const r = capturekeep.restore(ctx, 'acct', 'app', {});
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /sessionKey/);
});

test('CLI: restore-capture --list and --surface cli restore the saved credential', function () {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-restore-'));
  const configDir = path.join(home, '.config', 'keyflip');
  fs.mkdirSync(configDir, { recursive: true });
  const ctx = { configDir: configDir, now: () => '2026-11-30T09:00:00.000Z' };
  const old = oauthBlob({ refreshToken: 'rt-old' });
  capturekeep.backup(ctx, 'acct', 'cli', { 'cli.json': old });
  profiles.write(configDir, { name: 'acct', email: 'a@example.com', oauthAccount: {} });
  const env = Object.assign({}, process.env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    KEYFLIP_CONFIG_DIR: configDir,
    KEYFLIP_TEST_CLAUDE: 'stopped',
  });
  // a credentials FILE makes the spawned CLI use the file store (no Keychain)
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), oauthBlob({ refreshToken: 'live' }));
  const list = _child_process.spawnSync(process.execPath, [BIN, 'restore-capture', 'acct', '--list', '--json'], {
    encoding: 'utf8',
    env: env,
  });
  assert.strictEqual(list.status, 0, list.stderr);
  const lj = JSON.parse(list.stdout.trim().split('\n').pop());
  assert.strictEqual(lj.backups.length, 1);
  assert.strictEqual(lj.backups[0].surface, 'cli');
  const res = _child_process.spawnSync(
    process.execPath,
    [BIN, 'restore-capture', 'acct', '--surface', 'cli', '--from', '2026-11-30'],
    {
      encoding: 'utf8',
      env: env,
    },
  );
  assert.strictEqual(res.status, 0, res.stderr);
  assert.match(res.stdout, /restored acct's cli capture/);
  const stored = fs.readFileSync(path.join(configDir, 'creds', 'acct.cred'), 'utf8');
  assert.match(stored, /rt-old/);
});

// ---- CLI and browser captures follow the same rule -------------------------------------------------

test('a CLI login without a refresh token never replaces a renewable saved one', function () {
  const ctx = clockCtx({ appDataDir: undefined });
  ctx.store.setProfile('acct', oauthBlob({ refreshToken: 'rt-good', expiresAt: NOW + 3600000 }));
  fs.writeFileSync(ctx.claudeConfigPath, JSON.stringify({ oauthAccount: { emailAddress: 'a@example.com' } }));
  ctx.store.setLive(oauthBlob({ refreshToken: '', expiresAt: NOW + 3600000 }));
  assert.throws(
    function () {
      core.saveAs(ctx, 'acct');
    },
    function (e) {
      return e.code === 'ECAPTUREREFUSED';
    },
  );
  assert.match(ctx.store.getProfile('acct'), /rt-good/);
  // a renewable login does replace it, and the old one is backed up
  ctx.store.setLive(oauthBlob({ refreshToken: 'rt-new', expiresAt: NOW + 3600000 }));
  core.saveAs(ctx, 'acct');
  assert.match(ctx.store.getProfile('acct'), /rt-new/);
  const b = capturekeep.list(ctx, 'acct', 'cli');
  assert.strictEqual(b.length, 1);
  assert.match(fs.readFileSync(path.join(b[0].dir, 'cli.json'), 'utf8'), /rt-good/);
});

test('a one-year token may replace a normal login (it is renewal-free)', function () {
  assert.strictEqual(
    capturekeep.cliVerdict(
      oauthBlob({ refreshToken: 'rt' }),
      JSON.stringify({ claudeAiOauth: { accessToken: 'll', scopes: ['user:inference'], expiresAt: NOW + 300 * DAY } }),
    ).ok,
    true,
  );
});

test('a browser session without sessionKey never replaces a saved one', function () {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-brw-'));
  const configDir = path.join(home, 'cfg');
  const cookies = path.join(home, 'Cookies');
  fs.writeFileSync(cookies, 'x');
  const b = { id: 'chrome', name: 'Chrome', cookies: cookies };
  let rows = "INSERT INTO cookies VALUES('.claude.ai','sessionKey',X'00');";
  const fake = { run: () => ({ code: 0, stdout: rows, stderr: '' }) };
  assert.strictEqual(browser.saveSession(configDir, 'acct', b, fake), true);
  rows = "INSERT INTO cookies VALUES('.claude.ai','cf_clearance',X'00');";
  assert.strictEqual(browser.saveSession(configDir, 'acct', b, fake), false);
  assert.match(browser.loadSession(configDir, 'acct', b), /sessionKey/);
});

test('a saved browser session that cannot be read just now is not written over', function () {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-brw-'));
  const configDir = path.join(home, 'cfg');
  const cookies = path.join(home, 'Cookies');
  fs.writeFileSync(cookies, 'x');
  const b = { id: 'chrome', name: 'Chrome', cookies: cookies };
  const good = "INSERT INTO cookies VALUES('.claude.ai','sessionKey',X'00');";
  let rows = good;
  const fake = { run: () => ({ code: 0, stdout: rows, stderr: '' }) };
  assert.strictEqual(browser.saveSession(configDir, 'acct', b, fake), true);
  const real = fs.readFileSync;
  for (const next of ["INSERT INTO cookies VALUES('.claude.ai','cf_clearance',X'00');", good.replace('00', '01')]) {
    rows = next;
    fs.readFileSync = function (p, ...rest) {
      if (String(p).startsWith(configDir) && /\.sql$/.test(String(p)))
        throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
      return real.call(fs, p, ...rest);
    };
    try {
      assert.strictEqual(browser.saveSession(configDir, 'acct', b, fake), false);
    } finally {
      fs.readFileSync = real;
    }
    assert.strictEqual(browser.loadSession(configDir, 'acct', b), good);
  }
});

// ---- 3. health: 72 h, long-lived, unknowns ----------------------------------------------------------

test('health marks an OAuth login that ends in 2 days as "needs human in 72 h"', async function () {
  const ctx = clockCtx({ appDataDir: undefined });
  profiles.write(ctx.configDir, { name: 'freeskynet', email: 'f@example.com', oauthAccount: {} });
  profiles.write(ctx.configDir, { name: 'signin', email: 's@example.com', oauthAccount: {} });
  ctx.store.setProfile('freeskynet', oauthBlob({ refreshToken: '', expiresAt: NOW + 2 * DAY }));
  ctx.store.setProfile(
    'signin',
    oauthBlob({ refreshToken: 'rt', expiresAt: NOW + 3600000, refreshTokenExpiresAt: NOW + 2 * DAY }),
  );
  const h = await loginhealth.collect(ctx, quietProbes());
  ['freeskynet', 'signin'].forEach(function (n) {
    const r = h.rows.find((x) => x.provider === 'claude-cli' && x.account === n);
    assert.strictEqual(r.status, 'needs-human', n);
    assert.strictEqual(r.needsHumanWithin72h, true, n);
    assert.strictEqual(r.kind, 'oauth');
    assert.match(r.next, /keyflip renew --long-lived /);
  });
  const n = h.notices.find((x) => x.account === 'freeskynet');
  assert.ok(n, 'a notice names the account');
  assert.strictEqual(n.surface, 'cli');
  assert.match(n.fix, /keyflip renew --long-lived freeskynet/);
});

test('health shows long-lived CLI tokens as renewal-free, and flags accounts without one', async function () {
  const ctx = clockCtx({ appDataDir: undefined });
  profiles.write(ctx.configDir, { name: 'yahoo', email: 'y@example.com', oauthAccount: {} });
  profiles.write(ctx.configDir, { name: 'plain', email: 'p@example.com', oauthAccount: {} });
  ctx.store.setProfile('yahoo', oauthBlob({ refreshToken: 'rt', expiresAt: NOW - DAY }));
  ctx.store.setProfile(
    'longlived__yahoo',
    JSON.stringify({ claudeAiOauth: { accessToken: 'll', scopes: ['user:inference'], expiresAt: NOW + 300 * DAY } }),
  );
  ctx.store.setProfile('plain', oauthBlob({ refreshToken: 'rt', expiresAt: NOW + 3600000 }));
  const h = await loginhealth.collect(ctx, quietProbes());
  const y = h.rows.find((x) => x.provider === 'claude-cli' && x.account === 'yahoo');
  assert.strictEqual(y.kind, 'long-lived');
  assert.strictEqual(y.renewal, 'not-needed');
  assert.strictEqual(y.renewableWithoutHuman, true);
  assert.strictEqual(y.status, 'ok');
  assert.strictEqual(y.needsHumanWithin72h, false);
  const p = h.rows.find((x) => x.provider === 'claude-cli' && x.account === 'plain');
  assert.strictEqual(p.status, 'unknown'); // renews itself, but its sign-in end is not stored
  assert.strictEqual(p.renewal, 'automatic');
  assert.ok(p.flags.indexOf('no-long-lived-token') !== -1);
  assert.strictEqual(p.next, 'keyflip renew --long-lived plain');
});

test('health lists every provider; what it cannot read is unknown with a reason, never ok', async function () {
  const ctx = clockCtx({ appDataDir: undefined });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-health-'));
  fs.mkdirSync(path.join(home, '.copilot'));
  fs.mkdirSync(path.join(home, '.qoder'));
  fs.mkdirSync(path.join(home, '.gemini'));
  const ks = path.join(home, 'keysmith.json');
  fs.writeFileSync(
    ks,
    JSON.stringify({
      adapters: {
        evren: { kind: 'http', apiKey: 'k' },
        qoder: { kind: 'cli', bin: '/x/qodercli' },
        off: { kind: 'http', disabled: true },
      },
    }),
  );
  const h = await loginhealth.collect(
    ctx,
    quietProbes({
      home: home,
      keysmithConfig: ks,
      sessionReport: function () {
        return { accounts: [{ name: 'a', app: { state: 'unreadable' }, browsers: [] }], stale: null };
      },
      kiroAccounts: function () {
        return [
          { name: 'k1', email: 'k@example.com', cli: { expiresAt: new Date(NOW - DAY).toISOString() }, ide: null },
        ];
      },
      codexCaptures: function () {
        throw new Error('boom');
      },
    }),
  );
  const seen = new Set(h.rows.map((r) => r.provider));
  loginhealth.PROVIDERS.forEach(function (p) {
    assert.ok(seen.has(p.id), 'missing provider row: ' + p.id);
  });
  h.rows.forEach(function (r) {
    if (r.status === 'unknown') assert.ok(r.reason, 'unknown without a reason: ' + r.provider);
  });
  const byP = (id) => h.rows.filter((r) => r.provider === id);
  assert.strictEqual(byP('copilot')[0].status, 'unknown');
  assert.strictEqual(byP('qoder')[0].status, 'unknown');
  assert.strictEqual(byP('gemini')[0].status, 'unknown');
  assert.strictEqual(byP('claude-app')[0].status, 'unknown');
  assert.strictEqual(byP('codex')[0].status, 'unknown');
  assert.match(byP('codex')[0].reason, /boom/);
  const kiro = byP('kiro-cli')[0];
  assert.strictEqual(kiro.status, 'needs-human');
  assert.match(kiro.next, /keyflip kiro apikey add k1/);
  const ksRows = byP('keysmith');
  assert.strictEqual(ksRows.find((r) => r.account === 'evren').status, 'ok');
  assert.strictEqual(ksRows.find((r) => r.account === 'qoder').status, 'unknown');
  assert.strictEqual(ksRows.find((r) => r.account === 'off').status, 'disabled');
  // never a key value in the table
  assert.doesNotMatch(JSON.stringify(h), /"k"/);
});

// ---- 4. notices once a day, to the ledger and the state file --------------------------------------

test('a login that needs a human raises one notice per day, in the ledger and keyflip state', async function () {
  const ctx = clockCtx({ appDataDir: undefined });
  profiles.write(ctx.configDir, { name: 'acct', email: 'a@example.com', oauthAccount: {} });
  ctx.store.setProfile('acct', oauthBlob({ refreshToken: '', expiresAt: NOW + DAY }));
  const sent = [];
  const notify = async (c, ev, payload) => sent.push([ev, payload]);
  const h = await loginhealth.collect(ctx, quietProbes());
  const first = await loginhealth.publish(ctx, h, { notify: notify, now: NOW });
  const again = await loginhealth.publish(ctx, h, { notify: notify, now: NOW + 3600000 });
  const nextDay = await loginhealth.publish(ctx, h, { notify: notify, now: NOW + DAY });
  assert.strictEqual(first.length, 1);
  assert.strictEqual(again.length, 0);
  assert.strictEqual(nextDay.length, 1);
  assert.strictEqual(sent.length, 2);
  assert.strictEqual(sent[0][0], 'login-needs-human');
  const ev = history.readEvents(ctx).filter((e) => e.kind === 'login-needs-human');
  assert.strictEqual(ev.length, 2);
  assert.strictEqual(ev[0].account, 'acct');
  assert.strictEqual(ev[0].surface, 'cli');
  const st = loginhealth.readState(ctx);
  assert.strictEqual(st.notices.length, 1);
  assert.match(st.notices[0].fix, /keyflip renew --long-lived acct/);
  // the state files are not mistaken for accounts
  assert.deepStrictEqual(profiles.list(ctx.configDir), ['acct']);
});

test('login-needs-human is not a default notify event (no desktop banner unless enabled)', async function () {
  const notify = await import('../src/notify.js');
  assert.strictEqual(notify.KNOWN_EVENTS.indexOf('login-needs-human'), -1);
});

// ---- 5. renewals: one ledger event each; a failure deletes nothing --------------------------------

test('a refresh failure writes a ledger event and deletes nothing', async function () {
  const ctx = clockCtx({ appDataDir: undefined });
  profiles.write(ctx.configDir, { name: 'acct', email: 'a@example.com', oauthAccount: {} });
  const blob = oauthBlob({ refreshToken: 'rt', expiresAt: NOW + 60000 });
  ctx.store.setProfile('acct', blob);
  const before = fs.readdirSync(ctx.configDir).sort();
  const r = await loginhealth.renewTick(ctx, {
    now: NOW,
    app: false,
    notify: null,
    refreshDue: async function () {
      return {
        results: [
          { account: 'acct', status: 'dead', error: 'invalid_grant' },
          { account: 'other', status: 'fresh' },
        ],
      };
    },
    collect: quietProbes(),
  });
  assert.strictEqual(r.renewals.length, 1);
  const ev = history.readEvents(ctx).filter((e) => e.kind === 'login-renewal');
  assert.strictEqual(ev.length, 1);
  assert.strictEqual(ev[0].provider, 'claude-cli');
  assert.strictEqual(ev[0].account, 'acct');
  assert.strictEqual(ev[0].result, 'dead');
  assert.strictEqual(ctx.store.getProfile('acct'), blob);
  assert.ok(profiles.exists(ctx.configDir, 'acct'));
  const after = fs.readdirSync(ctx.configDir);
  before.forEach((f) => assert.ok(after.indexOf(f) !== -1, 'deleted: ' + f));
  // the failure shows in the table as the last renewal
  const st = loginhealth.readState(ctx);
  assert.strictEqual(st.renewals['claude-cli/acct'].result, 'dead');
});

test('the app re-capture pass is refused without sessionKey and leaves the saved copy', async function () {
  const ctx = clockCtx();
  profiles.write(ctx.configDir, { name: 'acct', email: 'a@example.com', oauthAccount: { organizationUuid: 'org-1' } });
  appLogin(ctx, 'GOOD', 'sessionKey GOOD');
  appauth.snapshotToProfile(ctx, 'acct');
  const saved = fs.readFileSync(appauth.profileCookiesPath(ctx, 'acct'), 'utf8');
  appLogin(ctx, 'BAD', 'signed out');
  const future = new Date(Date.now() + 60000);
  fs.utimesSync(path.join(ctx.appDataDir, 'Cookies'), future, future); // the live jar is newer
  const fakeAppauth = Object.assign({}, appauth, {
    detectAppAccount: () => ({ org: 'org-1', reason: null }),
  });
  const r = await loginhealth.recaptureApp(ctx, { appauth: fakeAppauth, isAppRunning: () => false, now: NOW });
  assert.strictEqual(r.result, 'refused');
  assert.strictEqual(fs.readFileSync(appauth.profileCookiesPath(ctx, 'acct'), 'utf8'), saved);
  const running = await loginhealth.recaptureApp(ctx, { appauth: fakeAppauth, isAppRunning: () => true, now: NOW });
  assert.strictEqual(running.result, 'skipped');
});

test('the daemon runs the renewal pass at most every 15 minutes', async function () {
  const ctx = clockCtx({ appDataDir: undefined });
  let passes = 0;
  const lh = Object.assign({}, loginhealth, {
    renewTick: async function () {
      passes++;
      return { renewals: [], notices: [] };
    },
  });
  const opts = { tick: async function () {}, loginhealth: lh };
  await refresh.daemonTick(ctx, opts);
  await refresh.daemonTick(ctx, opts);
  assert.strictEqual(passes, 1);
});

// ---- the live table from the CLI (temp HOME: no real login is read) -------------------------------

test('CLI: keyflip health --json lists every provider', function () {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-health-cli-'));
  fs.mkdirSync(path.join(home, '.config', 'keyflip'), { recursive: true });
  const res = _child_process.spawnSync(process.execPath, [BIN, 'health', '--json'], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      KEYFLIP_CONFIG_DIR: path.join(home, '.config', 'keyflip'),
      KEYFLIP_TEST_CLAUDE: 'stopped',
    }),
  });
  assert.strictEqual(res.status, 0, res.stderr);
  const j = JSON.parse(res.stdout.trim().split('\n').pop());
  const seen = new Set(j.rows.map((r) => r.provider));
  loginhealth.PROVIDERS.forEach((p) => assert.ok(seen.has(p.id), p.id));
  j.rows.forEach((r) => assert.ok(r.status !== 'unknown' || r.reason));
});

// ---- review round 1 regressions ------------------------------------------------------------------

test('restoring the OLDEST backup while 3 are kept does not prune it away first', function () {
  const ctx = clockCtx({ platform: 'darwin' });
  fs.writeFileSync(path.join(ctx.configDir, 'config.json'), JSON.stringify({ 'backups.trashAfterDays': 0 }));
  for (let i = 0; i < 4; i++) {
    appLogin(ctx, 'T' + i, 'sessionKey C' + i);
    appauth.snapshotToProfile(ctx, 'acct');
  }
  const all = capturekeep.list(ctx, 'acct', 'app');
  assert.strictEqual(all.length, 3);
  const oldest = all[all.length - 1];
  const want = fs.readFileSync(path.join(oldest.dir, 'cookies'), 'utf8');
  const r = capturekeep.restore(ctx, 'acct', 'app', { from: oldest.stamp });
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(fs.readFileSync(appauth.profileCookiesPath(ctx, 'acct'), 'utf8'), want);
});

test('a refreshable CLI login whose sign-in end is not stored is unknown, never ok', async function () {
  const ctx = clockCtx({ appDataDir: undefined });
  profiles.write(ctx.configDir, { name: 'acct', email: 'a@example.com', oauthAccount: {} });
  ctx.store.setProfile('acct', oauthBlob({ refreshToken: 'rt', expiresAt: NOW + 3600000 }));
  const h = await loginhealth.collect(ctx, quietProbes());
  const r = h.rows.find((x) => x.provider === 'claude-cli');
  assert.strictEqual(r.status, 'unknown');
  assert.match(r.reason, /not stored/);
  assert.strictEqual(r.next, 'keyflip renew --long-lived acct');
});

test('the app re-capture never writes a login into another profile of the same org', async function () {
  const ctx = clockCtx();
  profiles.write(ctx.configDir, { name: 'a', email: 'a@example.com', oauthAccount: { organizationUuid: 'team' } });
  profiles.write(ctx.configDir, { name: 'b', email: 'b@example.com', oauthAccount: { organizationUuid: 'team' } });
  appLogin(ctx, 'C', 'sessionKey C');
  const fake = Object.assign({}, appauth, {
    detectAppAccount: () => ({ org: 'team', email: 'c@example.com', reason: null }),
  });
  const r = await loginhealth.recaptureApp(ctx, { appauth: fake, isAppRunning: () => false, now: NOW });
  assert.strictEqual(r.result, 'skipped');
  assert.strictEqual(fs.existsSync(appauth.profileCookiesPath(ctx, 'a')), false);
  assert.strictEqual(fs.existsSync(appauth.profileCookiesPath(ctx, 'b')), false);
});

test('the daemon asks the Keychain at most once per changed jar, and backs off a day after a refusal', async function () {
  const ctx = clockCtx({ platform: 'darwin' });
  profiles.write(ctx.configDir, { name: 'a', email: 'a@example.com', oauthAccount: { organizationUuid: 'o' } });
  appLogin(ctx, 'A', 'sessionKey A');
  let asks = 0;
  const deps = {
    isAppRunning: () => false,
    now: NOW,
    readSafeStorage: async function () {
      asks++;
      return null; // denied
    },
  };
  assert.strictEqual((await loginhealth.recaptureApp(ctx, deps)).reason, 'keychain-locked');
  assert.strictEqual((await loginhealth.recaptureApp(ctx, deps)).reason, 'keychain refused earlier');
  assert.strictEqual(asks, 1);
  // a day later, granted: identified once; the same jar is not looked at again
  const ok = Object.assign({}, deps, {
    now: NOW + 2 * DAY,
    readSafeStorage: async function () {
      asks++;
      return 'pw';
    },
    appauth: Object.assign({}, appauth, {
      detectAppAccount: (c) => ({
        org: 'o',
        email: 'a@example.com',
        reason: c.safeStoragePassword === 'pw' ? null : 'x',
      }),
    }),
  });
  assert.strictEqual((await loginhealth.recaptureApp(ctx, ok)).result, 'refreshed');
  assert.strictEqual((await loginhealth.recaptureApp(ctx, ok)).result, 'unchanged');
  assert.strictEqual(asks, 2);
});

test('an unanswered Keychain dialog pauses the app re-capture for hours, not a day; a skipped read does not pause it', async function () {
  const ctx = clockCtx({ platform: 'darwin' });
  appLogin(ctx, 'A', 'sessionKey A');
  const state = () => JSON.parse(fs.readFileSync(loginhealth.healthPath(ctx), 'utf8'));
  let answer = { code: 1, stdout: '', timedOut: true, skipped: true };
  let asks = 0;
  const at = async (ms) =>
    (
      await loginhealth.recaptureApp(ctx, {
        isAppRunning: () => false,
        now: NOW + ms,
        allowKeychainPrompt: true,
        run: () => (asks++, answer),
        appauth: Object.assign({}, appauth, { detectAppAccount: () => ({ org: null, reason: 'x' }) }),
      })
    ).reason;
  assert.strictEqual(await at(0), 'keychain-no-answer');
  answer = { code: 1, stdout: '', timedOut: true };
  assert.strictEqual(await at(0), 'keychain-no-answer', 'a skipped read showed no dialog, so the next pass asks');
  for (let pass = 1; pass < 16; pass++)
    assert.strictEqual(await at(pass * 15 * 60000), 'keychain did not answer earlier');
  assert.strictEqual(asks, 2);
  answer = { code: 0, stdout: 'pw\n' };
  assert.strictEqual(await at(4 * 3600000), 'x', 'after the pause the key is read');
  assert.strictEqual(asks, 3);
  assert.strictEqual(state().appRecaptureAskAfter, null, 'an answer ends the pause');
  assert.strictEqual(state().appRecaptureBlockedUntil, undefined);

  appLogin(ctx, 'A', 'sessionKey B');
  fs.utimesSync(appauth.cookiesPath(ctx), new Date(), new Date(Date.now() + 60000));
  answer = { code: 128, stdout: '' }; // a refusal still holds for a day
  assert.strictEqual(await at(5 * 3600000), 'keychain-locked');
  assert.strictEqual(await at(10 * 3600000), 'keychain refused earlier');
  assert.strictEqual(asks, 4);
});

test('the renewal pass builds its table without asking the Keychain for the app key', async function () {
  const ctx = clockCtx({ appDataDir: undefined });
  let seen;
  await loginhealth.renewTick(ctx, {
    now: NOW,
    app: false,
    notify: null,
    refreshDue: async () => ({ results: [] }),
    collect: quietProbes({
      sessionReport: function (c) {
        seen = c.safeStoragePassword;
        return { accounts: [], stale: null };
      },
    }),
  });
  assert.strictEqual(seen, null);
});

// ---- Copilot CLI login health (FAB-3529) -----------------------------------------------------------

test('health reports Copilot CLI account when signed in, and logged-out when missing user, keychain token, or 401', async function () {
  const ctx = clockCtx({ appDataDir: undefined });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-health-cop-'));
  const copDir = path.join(home, '.copilot');
  fs.mkdirSync(copDir, { recursive: true });

  // 1. Signed in with config.json + keychain token present
  fs.writeFileSync(
    path.join(copDir, 'config.json'),
    '// copilot config\n{"extra_sentinel":"do-not-leak-98765","lastLoggedInUser":{"host":"https://github.com","login":"octodev"}}\n',
  );
  const hOk = await loginhealth.collect(
    ctx,
    quietProbes({
      home: home,
      keychain: () => 'fake-kc-tok',
    }),
  );
  const rOk = hOk.rows.find((r) => r.provider === 'copilot');
  assert.strictEqual(rOk.account, 'octodev');
  assert.strictEqual(rOk.status, 'unknown');
  assert.strictEqual(rOk.needsHumanWithin72h, false);
  assert.strictEqual(JSON.stringify(hOk).includes('do-not-leak-98765'), false);

  // 2. Missing keychain token -> logged-out
  const hNoKc = await loginhealth.collect(
    ctx,
    quietProbes({
      home: home,
      keychain: () => null,
    }),
  );
  const rNoKc = hNoKc.rows.find((r) => r.provider === 'copilot');
  assert.strictEqual(rNoKc.account, 'octodev');
  assert.strictEqual(rNoKc.status, 'logged-out');
  assert.strictEqual(rNoKc.needsHumanWithin72h, true);
  assert.strictEqual(rNoKc.next, 'copilot login');
  assert.strictEqual(rNoKc.reason, 'signed out: run `copilot login`');
  assert.ok(
    hNoKc.notices.some((n) => n.provider === 'copilot' && n.account === 'octodev' && n.fix === 'copilot login'),
  );

  // 3. Cached 401 -> logged-out even if keychain has a stale token
  const hCached401 = await loginhealth.collect(
    ctx,
    quietProbes({
      home: home,
      keychain: () => 'fake-kc-tok',
      toolUsage: {
        copilot: {
          login: 'octodev',
          used: null,
          signedOut: true,
          reason: 'signed out: run `copilot login`',
        },
      },
    }),
  );
  const r401 = hCached401.rows.find((r) => r.provider === 'copilot');
  assert.strictEqual(r401.account, 'octodev');
  assert.strictEqual(r401.status, 'logged-out');
  assert.strictEqual(r401.needsHumanWithin72h, true);
  assert.strictEqual(r401.next, 'copilot login');

  // 4. Missing lastLoggedInUser in config.json -> logged-out
  fs.writeFileSync(path.join(copDir, 'config.json'), '// signed out\n{"telemetry":false}\n');
  const hNoUser = await loginhealth.collect(ctx, quietProbes({ home: home }));
  const rNoUser = hNoUser.rows.find((r) => r.provider === 'copilot');
  assert.strictEqual(rNoUser.status, 'logged-out');
  assert.strictEqual(rNoUser.needsHumanWithin72h, true);
  assert.strictEqual(rNoUser.next, 'copilot login');
});

// FAB-3513: an agy capture held back after a failed post-switch reading needs a person.
test('health marks an agy capture whose login failed after a switch as needs-human', async function () {
  const ctx = clockCtx({ appDataDir: undefined });
  const caps = function () {
    return [{ tool: 'antigravity', slug: 'acct-b', email: 'b@example.com', surfaces: ['cli'] }];
  };
  const held = await loginhealth.collect(
    ctx,
    quietProbes({
      antigravityCaptures: caps,
      antigravityLoginFailed: function () {
        return { at: '2026-01-01T12:00:00.000Z', reason: 'x' };
      },
    }),
  );
  const r = held.rows.find((x) => x.provider === 'antigravity' && x.account === 'acct-b');
  assert.strictEqual(r.status, 'needs-human');
  assert.strictEqual(r.needsHumanWithin72h, true);
  assert.strictEqual(r.renewal, 'human');
  assert.strictEqual(r.next, 'sign in to Antigravity as b@example.com, then: keyflip antigravity capture acct-b');
  assert.match(r.reason, /no agy reading after a switch at 2026-01-01T12:00:00.000Z/);

  const plain = await loginhealth.collect(ctx, quietProbes({ antigravityCaptures: caps }));
  const none = await loginhealth.collect(
    ctx,
    quietProbes({
      antigravityCaptures: caps,
      antigravityLoginFailed: function () {
        return null;
      },
    }),
  );
  const throws = await loginhealth.collect(
    ctx,
    quietProbes({
      antigravityCaptures: caps,
      antigravityLoginFailed: function () {
        throw new Error('disk');
      },
    }),
  );
  const pick = (h) => h.rows.find((x) => x.provider === 'antigravity' && x.account === 'acct-b');
  assert.deepStrictEqual(pick(none), pick(plain));
  assert.deepStrictEqual(pick(throws), pick(plain));
  assert.notStrictEqual(pick(plain).status, 'needs-human');
});

test('FAB-3513: health marks a saved Kiro CLI login that was refused after a switch as needs-human, the IDE login not', async function () {
  const ctx = clockCtx({ appDataDir: undefined });
  const later = new Date(NOW + 30 * 86400000).toISOString();
  const accounts = () => [
    { name: 'dead', email: 'dead@example.com', cli: { expiresAt: later }, ide: { expiresAt: later } },
    { name: 'fine', email: 'fine@example.com', cli: { expiresAt: later }, ide: null },
  ];
  const asked = [];
  const collect = (failed) =>
    loginhealth.collect(ctx, quietProbes({ kiroAccounts: accounts, kiroLoginFailed: failed }));
  const pick = (h, p, a) => h.rows.find((x) => x.provider === p && x.account === a);
  const held = await collect(function (c, name, ms) {
    asked.push(name);
    assert.strictEqual(ms, NOW);
    return name === 'dead' ? { at: '2026-01-01T12:00:00.000Z', reason: 'x' } : null;
  });
  const r = pick(held, 'kiro-cli', 'dead');
  assert.deepStrictEqual([r.status, r.needsHumanWithin72h, r.renewal], ['needs-human', true, 'human']);
  assert.match(r.reason, /was refused after a switch at 2026-01-01T12:00:00.000Z; .* 24 hours or until it is captured/);
  assert.strictEqual(r.next, 'sign in to Kiro CLI as dead@example.com, then: keyflip kiro capture dead');
  assert.ok(held.notices.some((n) => n.key === 'kiro-cli/dead/cli' && n.fix === r.next));
  assert.deepStrictEqual(asked, ['dead', 'fine'], 'asked for the CLI login only');
  const throws = await collect(function () {
    throw new Error('disk');
  });
  for (const h of [throws, await collect(undefined)])
    assert.notStrictEqual(pick(h, 'kiro-cli', 'dead').status, 'needs-human');
  assert.notStrictEqual(pick(held, 'kiro-ide', 'dead').status, 'needs-human');
  assert.notStrictEqual(pick(held, 'kiro-cli', 'fine').status, 'needs-human');

  // the real probe reads the hold file next to the saved login
  const dir = path.join(ctx.configDir, 'surfaces', 'kiro', 'dead');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ name: 'dead', cli: { expiresAt: later } }));
  fs.writeFileSync(path.join(dir, 'cli-token.json'), '{"access_token":"FAKE-token"}');
  const kiro = await import('../src/kiro.js');
  assert.strictEqual(kiro.markLoginFailed(ctx, 'dead', NOW - 1000), true);
  const probes = quietProbes();
  ['noDefaults', 'kiroAccounts'].forEach((k) => delete probes[k]);
  const real = await loginhealth.collect(ctx, probes);
  assert.match(pick(real, 'kiro-cli', 'dead').reason, /was refused after a switch/);
});
