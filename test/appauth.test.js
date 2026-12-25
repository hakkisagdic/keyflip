import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import * as appauth from '../src/appauth.js';
import * as profiles from '../src/profiles.js';
import { tmpdir } from './helpers.js';

function setup() {
  const home = tmpdir();
  const appDataDir = path.join(home, 'Library', 'Application Support', 'Claude');
  fs.mkdirSync(appDataDir, { recursive: true });
  const cfg = path.join(appDataDir, 'config.json');
  fs.writeFileSync(
    cfg,
    JSON.stringify({
      locale: 'en-US',
      'oauth:tokenCache': 'TOKEN-A-V1',
      'oauth:tokenCacheV2': 'TOKEN-A-V2',
      keep: 'me',
    }),
  );
  const cookies = path.join(appDataDir, 'Cookies');
  fs.writeFileSync(cookies, 'sessionKey COOKIES-A'); // stands in for the SQLite session DB
  const ctx = {
    home: home,
    platform: 'darwin',
    appDataDir: appDataDir,
    configDir: path.join(home, '.config', 'keyflip'),
    now: function () {
      return '2026-01-01T00:00:00.000Z';
    },
  };
  return { ctx: ctx, cfg: cfg, cookies: cookies };
}

test('snapshotToProfile captures the desktop app login tokens', function () {
  const s = setup();
  const r = appauth.snapshotToProfile(s.ctx, 'A');
  assert.strictEqual(r.ok, true);
  assert.ok(appauth.hasProfile(s.ctx, 'A'));
  const snap = JSON.parse(fs.readFileSync(appauth.profilePath(s.ctx, 'A'), 'utf8'));
  assert.strictEqual(snap['oauth:tokenCacheV2'], 'TOKEN-A-V2');
  assert.strictEqual(snap['oauth:tokenCache'], 'TOKEN-A-V1');
});

test('applyFromProfile restores tokens, preserves other keys, and backs up', function () {
  const s = setup();
  appauth.snapshotToProfile(s.ctx, 'A');
  // app is now logged in as B
  fs.writeFileSync(
    s.cfg,
    JSON.stringify({
      locale: 'en-US',
      'oauth:tokenCache': 'TOKEN-B-V1',
      'oauth:tokenCacheV2': 'TOKEN-B-V2',
      keep: 'me',
      extra: 1,
    }),
  );
  const r = appauth.applyFromProfile(s.ctx, 'A');
  assert.strictEqual(r.ok, true);
  const cfg = JSON.parse(fs.readFileSync(s.cfg, 'utf8'));
  assert.strictEqual(cfg['oauth:tokenCacheV2'], 'TOKEN-A-V2'); // restored A
  assert.strictEqual(cfg.extra, 1); // unrelated keys kept
  assert.strictEqual(cfg.keep, 'me');
  const bdir = path.join(s.ctx.configDir, 'backups');
  assert.ok(
    fs.readdirSync(bdir).some(function (n) {
      return n.indexOf('config-') === 0;
    }),
    'config backup made',
  );
});

test('a switch into a clone writes both files there and leaves the main app alone', function () {
  const s = setup();
  appauth.snapshotToProfile(s.ctx, 'A');
  const other = JSON.stringify({ 'oauth:tokenCache': 'TOKEN-B-V1', keep: 'me' });
  fs.writeFileSync(s.cfg, other);
  fs.writeFileSync(s.cookies, 'sessionKey COOKIES-B');
  const clone = path.join(s.ctx.home, 'clone');
  fs.mkdirSync(clone);
  // Once as a clone that was never opened, once with the settings that keyflip puts there.
  for (const own of [null, { disableAutoUpdates: true }]) {
    if (own) fs.writeFileSync(path.join(clone, 'config.json'), JSON.stringify(own));
    const r = appauth.applyFromProfile(s.ctx, 'A', { instanceUserDataDir: clone });
    assert.strictEqual(r.ok, true, r.reason);
    const tokens = { 'oauth:tokenCache': 'TOKEN-A-V1', 'oauth:tokenCacheV2': 'TOKEN-A-V2' };
    assert.deepStrictEqual(
      JSON.parse(fs.readFileSync(path.join(clone, 'config.json'), 'utf8')),
      Object.assign({}, own, tokens),
    );
    assert.strictEqual(fs.readFileSync(path.join(clone, 'Cookies'), 'utf8'), 'sessionKey COOKIES-A');
    assert.strictEqual(fs.readFileSync(s.cfg, 'utf8'), other);
    assert.strictEqual(fs.readFileSync(s.cookies, 'utf8'), 'sessionKey COOKIES-B');
  }
});

test('applyFromProfile is not-ok when the profile has no saved desktop login', function () {
  const s = setup();
  assert.strictEqual(appauth.applyFromProfile(s.ctx, 'nope').ok, false);
});

test('snapshot/apply are no-ops without the desktop app (non-macOS)', function () {
  const s = setup();
  s.ctx.appDataDir = null;
  assert.strictEqual(appauth.snapshotToProfile(s.ctx, 'A').ok, false);
  assert.strictEqual(appauth.applyFromProfile(s.ctx, 'A').ok, false);
});

test('snapshotToProfile is not-ok when config.json has no token', function () {
  const s = setup();
  fs.writeFileSync(s.cfg, JSON.stringify({ locale: 'en-US' }));
  assert.strictEqual(appauth.snapshotToProfile(s.ctx, 'A').ok, false);
});

test('snapshot captures the Cookies DB and apply restores it (the real login)', function () {
  const s = setup();
  appauth.snapshotToProfile(s.ctx, 'A'); // captures COOKIES-A
  assert.ok(fs.existsSync(appauth.profileCookiesPath(s.ctx, 'A')));
  // app later logged in as B
  fs.writeFileSync(s.cookies, 'sessionKey COOKIES-B');
  fs.writeFileSync(path.join(path.dirname(s.cookies), 'Cookies-journal'), 'B-journal');
  const r = appauth.applyFromProfile(s.ctx, 'A');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(fs.readFileSync(s.cookies, 'utf8'), 'sessionKey COOKIES-A'); // session restored
  assert.strictEqual(fs.existsSync(path.join(path.dirname(s.cookies), 'Cookies-journal')), false); // stale journal removed
});

test('signOutApp deletes the Cookies DB and strips tokens (with backups)', function () {
  const s = setup();
  const r = appauth.signOutApp(s.ctx);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(fs.existsSync(s.cookies), false); // real login removed
  const cfg = JSON.parse(fs.readFileSync(s.cfg, 'utf8'));
  assert.strictEqual('oauth:tokenCacheV2' in cfg, false);
  assert.strictEqual(cfg.keep, 'me');
  const bdir = path.join(s.ctx.configDir, 'backups');
  const names = fs.readdirSync(bdir);
  assert.ok(
    names.some(function (n) {
      return n.indexOf('config-') === 0;
    }),
    'config backed up',
  );
  assert.ok(
    names.some(function (n) {
      return n.indexOf('cookies-') === 0;
    }),
    'cookies backed up',
  );
});

test('signOutApp still signs out when only cookies exist (no tokens in config)', function () {
  const s = setup();
  fs.writeFileSync(s.cfg, JSON.stringify({ locale: 'en-US' })); // tokens already gone
  const r = appauth.signOutApp(s.ctx);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(fs.existsSync(s.cookies), false);
});

test('app-login snapshots live in app/ and do NOT pollute profiles.list()', function () {
  const s = setup();
  profiles.write(s.ctx.configDir, { name: 'alice', email: 'a@x.com' });
  appauth.snapshotToProfile(s.ctx, 'alice');
  assert.deepStrictEqual(profiles.list(s.ctx.configDir), ['alice']); // no phantom 'alice.app'
  assert.ok(appauth.hasProfile(s.ctx, 'alice'));
});

test('detectActiveOrg returns the org with the most recent allowlist timestamp', function () {
  const s = setup();
  fs.writeFileSync(
    s.cfg,
    JSON.stringify({
      'oauth:tokenCacheV2': 'T',
      'dxt:allowlistLastUpdated:ORG-GMAIL': '2026-07-01T12:00:00.000Z',
      'dxt:allowlistLastUpdated:ORG-YAHOO': '2026-07-01T19:00:00.000Z',
    }),
  );
  assert.strictEqual(appauth.detectActiveOrg(s.ctx), 'ORG-YAHOO');
});

test('detectActiveOrg returns null when there is no app store', function () {
  const s = setup();
  s.ctx.appDataDir = null;
  assert.strictEqual(appauth.detectActiveOrg(s.ctx), null);
});

test('applyFromProfile clears a stale counterpart key (no mismatched V1/V2)', function () {
  const s = setup();
  fs.mkdirSync(path.dirname(appauth.profilePath(s.ctx, 'A')), { recursive: true });
  fs.writeFileSync(appauth.profilePath(s.ctx, 'A'), JSON.stringify({ 'oauth:tokenCache': 'A-V1' })); // only V1
  fs.writeFileSync(appauth.profileCookiesPath(s.ctx, 'A'), 'sessionKey A'); // valid session snapshot
  fs.writeFileSync(s.cfg, JSON.stringify({ 'oauth:tokenCache': 'B-V1', 'oauth:tokenCacheV2': 'B-V2', keep: 'me' })); // app on B, both keys
  const r = appauth.applyFromProfile(s.ctx, 'A');
  assert.strictEqual(r.ok, true);
  const cfg = JSON.parse(fs.readFileSync(s.cfg, 'utf8'));
  assert.strictEqual(cfg['oauth:tokenCache'], 'A-V1');
  assert.strictEqual('oauth:tokenCacheV2' in cfg, false); // stale B-V2 removed
  assert.strictEqual(cfg.keep, 'me');
});

test('snapshot reports cookies:"incomplete" when the live DB lacks the session cookie', function () {
  const s = setup();
  fs.writeFileSync(s.cookies, 'only activitySessionId here'); // fresh login not yet flushed
  const r = appauth.snapshotToProfile(s.ctx, 'A');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.cookies, 'incomplete');
});

test('a cookie file that was only half written does not replace a saved login', function () {
  const s = setup();
  // Three pages by its header, with the cookie's name on the second. sqlite3 is made up and reads nothing.
  const jar = Buffer.alloc(3 * 4096);
  jar.write('SQLite format 3\0', 0, 'latin1');
  jar.writeUInt16BE(4096, 16);
  jar.writeUInt32BE(7, 24);
  jar.writeUInt32BE(3, 28);
  jar.writeUInt32BE(7, 92);
  jar.write('sessionKey EXAMPLE', 4200, 'latin1');
  const save = function (bytes) {
    fs.writeFileSync(s.cookies, bytes);
    return appauth.snapshotToProfile(s.ctx, 'A', { run: () => ({ code: 1, stdout: '', stderr: '' }) });
  };
  assert.strictEqual(save(jar).cookies, 'ok', 'a whole one is saved');
  const r = save(jar.subarray(0, 6000));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.cookies, 'kept');
  assert.ok(fs.readFileSync(appauth.profileCookiesPath(s.ctx, 'A')).equals(jar), 'the saved one is as it was');
});

test('applyFromProfile refuses to restore a snapshot without a session cookie', function () {
  const s = setup();
  fs.writeFileSync(s.cookies, 'no session here');
  appauth.snapshotToProfile(s.ctx, 'A'); // incomplete snapshot
  const before = fs.readFileSync(s.cfg, 'utf8');
  const r = appauth.applyFromProfile(s.ctx, 'A');
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /no session cookie/);
  assert.strictEqual(fs.readFileSync(s.cfg, 'utf8'), before); // nothing was touched
});

function encryptV10(text, password) {
  const key = crypto.pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1');
  const c = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  return Buffer.concat([Buffer.from('v10'), c.update(text, 'utf8'), c.final()]).toString('base64');
}

test('decryptBlob round-trips an Electron safeStorage (v10) blob', function () {
  const blob = encryptV10('{"hello":"world"}', 'pw123');
  assert.strictEqual(appauth.decryptBlob(blob, 'pw123'), '{"hello":"world"}');
  assert.strictEqual(appauth.decryptBlob(blob, 'wrong'), null);
  assert.strictEqual(appauth.decryptBlob('bm90LXYxMA==', 'pw123'), null); // not v10
});

test("detectAppAccount identifies org/account/email from the app's own data", function () {
  const s = setup();
  const ORG = '48ebd0e4-4225-4565-93b1-beb21171933e',
    ACCT = '99b327a0-bd81-4e43-b2ef-ee618d301400';
  const obj = {};
  obj['oauth:tokenCacheV2'] = encryptV10('{"org":"' + ORG + '","scopes":[]}', 'pw123');
  obj['dxt:allowlistLastUpdated:' + ORG] = '2026-07-01T00:00:00.000Z';
  fs.writeFileSync(s.cfg, JSON.stringify(obj));
  fs.mkdirSync(path.join(s.ctx.appDataDir, 'claude-code-sessions', ACCT, ORG), { recursive: true });
  const lam = path.join(s.ctx.appDataDir, 'local-agent-mode-sessions', ACCT, ORG);
  fs.mkdirSync(lam, { recursive: true });
  fs.writeFileSync(path.join(lam, 'x.json'), JSON.stringify({ oauthAccount: { emailAddress: 'y@yahoo.com' } }));
  s.ctx.safeStoragePassword = 'pw123';
  const det = appauth.detectAppAccount(s.ctx);
  assert.ok(det);
  assert.strictEqual(det.org, ORG);
  assert.strictEqual(det.account, ACCT);
  assert.strictEqual(det.email, 'y@yahoo.com');
});

test('detectAppAccount reports no-token-cache (no Keychain access) when the blob is not v10', function () {
  const s = setup(); // plain 'TOKEN-A-V2' — not a v10 blob, no allowlist keys
  s.ctx.safeStoragePassword = null; // if it (wrongly) reached the keychain, this proves it didn't need to
  const det = appauth.detectAppAccount(s.ctx);
  assert.strictEqual(det.org, null);
  assert.strictEqual(det.reason, 'no-token-cache');
});

test('detectAppAccount FALLS BACK to the allowlist org when the token cannot be decrypted', function () {
  const s = setup();
  const ORG = '11111111-2222-3333-4444-555555555555',
    ACCT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  // Non-decryptable token cache, but the config's allowlist still names the active org.
  const cfg = { 'oauth:tokenCacheV2': 'not-a-v10-blob' };
  cfg['dxt:allowlistLastUpdated:' + ORG] = '2026-07-05T00:00:00.000Z';
  fs.writeFileSync(s.cfg, JSON.stringify(cfg));
  fs.mkdirSync(path.join(s.ctx.appDataDir, 'claude-code-sessions', ACCT, ORG), { recursive: true });
  const lam = path.join(s.ctx.appDataDir, 'local-agent-mode-sessions', ACCT, ORG);
  fs.mkdirSync(lam, { recursive: true });
  fs.writeFileSync(path.join(lam, 'x.json'), JSON.stringify({ oauthAccount: { emailAddress: 'z@x.com' } }));
  const det = appauth.detectAppAccount(s.ctx);
  assert.strictEqual(det.org, ORG, 'org recovered from the allowlist');
  assert.strictEqual(det.account, ACCT, 'account recovered by org->folder match');
  assert.strictEqual(det.email, 'z@x.com');
  assert.strictEqual(det.reason, 'no-token-cache');
});

test('detectAppAccount reports keychain-locked when the token is v10 but the key is unavailable', function () {
  const s = setup();
  const ORG = '77777777-8888-9999-0000-111111111111';
  const cfg2 = { 'oauth:tokenCacheV2': encryptV10('{"org":"' + ORG + '"}', 'realpw') };
  cfg2['dxt:allowlistLastUpdated:' + ORG] = '2026-07-05T00:00:00.000Z';
  fs.writeFileSync(s.cfg, JSON.stringify(cfg2));
  s.ctx.safeStoragePassword = null; // simulate a locked/denied keychain
  const det = appauth.detectAppAccount(s.ctx);
  assert.strictEqual(det.org, ORG, 'still names the org from the allowlist');
  assert.strictEqual(det.reason, 'keychain-locked');
});

test('detectAppAccount on Linux decrypts via the safeStorage password (the same v10 path as macOS, NOT win32 DPAPI)', function () {
  const s = setup();
  s.ctx.platform = 'linux'; // Linux uses libsecret for the key but the SAME v10 blob format
  const ORG = '48ebd0e4-4225-4565-93b1-beb21171933e',
    ACCT = '99b327a0-bd81-4e43-b2ef-ee618d301400';
  const obj = {};
  obj['oauth:tokenCacheV2'] = encryptV10('{"org":"' + ORG + '","scopes":[]}', 'linuxpw');
  obj['dxt:allowlistLastUpdated:' + ORG] = '2026-07-01T00:00:00.000Z';
  fs.writeFileSync(s.cfg, JSON.stringify(obj));
  fs.mkdirSync(path.join(s.ctx.appDataDir, 'claude-code-sessions', ACCT, ORG), { recursive: true });
  const lam = path.join(s.ctx.appDataDir, 'local-agent-mode-sessions', ACCT, ORG);
  fs.mkdirSync(lam, { recursive: true });
  fs.writeFileSync(path.join(lam, 'x.json'), JSON.stringify({ oauthAccount: { emailAddress: 'linux@x.com' } }));
  s.ctx.safeStoragePassword = 'linuxpw'; // injected libsecret key (secret-tool would return this)
  const det = appauth.detectAppAccount(s.ctx);
  assert.strictEqual(det.org, ORG);
  assert.strictEqual(det.account, ACCT);
  assert.strictEqual(det.email, 'linux@x.com');
});

test('applyFromProfile round-trips on Linux (the apply side is file-copy — platform-agnostic)', function () {
  const s = setup();
  s.ctx.platform = 'linux';
  appauth.snapshotToProfile(s.ctx, 'A');
  fs.writeFileSync(
    s.cfg,
    JSON.stringify({
      locale: 'en-US',
      'oauth:tokenCache': 'TOKEN-B-V1',
      'oauth:tokenCacheV2': 'TOKEN-B-V2',
      keep: 'me',
    }),
  );
  const r = appauth.applyFromProfile(s.ctx, 'A');
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(JSON.parse(fs.readFileSync(s.cfg, 'utf8'))['oauth:tokenCacheV2'], 'TOKEN-A-V2');
});

test('detectAppAccount reports no-desktop-config when there is no app data dir', function () {
  const s = setup();
  s.ctx.appDataDir = null;
  const det = appauth.detectAppAccount(s.ctx);
  assert.strictEqual(det.reason, 'no-desktop-config');
  assert.strictEqual(det.org, null);
});

test('detectAppAccount does NOT surface a stale allowlist org when the app is signed OUT', function () {
  const s = setup();
  const ORG = '33333333-4444-5555-6666-777777777777';
  const cfg = { 'oauth:tokenCacheV2': 'not-a-v10-blob' };
  cfg['dxt:allowlistLastUpdated:' + ORG] = '2026-07-05T00:00:00.000Z';
  fs.writeFileSync(s.cfg, JSON.stringify(cfg));
  fs.writeFileSync(s.cookies, 'logged-out-no-session-cookie'); // no sessionKey => signed out
  const det = appauth.detectAppAccount(s.ctx);
  assert.strictEqual(det.org, null, 'a signed-out app must not present the stale allowlist org');
});

test('detectAppAccount returns unresolved-org (not a stale org) when the token names an unlisted account', function () {
  const s = setup();
  const STALE = '88888888-8888-8888-8888-888888888888',
    FRESH = '99999999-9999-9999-9999-999999999999';
  // The token decrypts to FRESH (brand-new account, not in the allowlist / no folder yet),
  // while a DIFFERENT account (STALE) holds the most-recent allowlist timestamp.
  const cfg = { 'oauth:tokenCacheV2': encryptV10('{"org":"' + FRESH + '"}', 'pw123') };
  cfg['dxt:allowlistLastUpdated:' + STALE] = '2026-07-05T00:00:00.000Z';
  fs.writeFileSync(s.cfg, JSON.stringify(cfg));
  s.ctx.safeStoragePassword = 'pw123';
  const det = appauth.detectAppAccount(s.ctx);
  assert.notStrictEqual(det.org, STALE, 'must not confidently claim the stale allowlist org');
  assert.strictEqual(det.org, null);
  assert.strictEqual(det.reason, 'unresolved-org');
});

// Windows: the app's token cache is AES-256-GCM under a DPAPI-protected master key (no Keychain).
// The macOS path is untouched; this covers the gated win32 branch with an injected DPAPI decryptor.
import crypto from 'crypto';
import os from 'os';
test('decryptAppBlobWin recovers a v10 AES-256-GCM token cache via the DPAPI master key', function () {
  const key = crypto.randomBytes(32);
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const ct = Buffer.concat([c.update(Buffer.from('org-abc-uuid'), 'utf8'), c.final()]);
  const blob = Buffer.concat([Buffer.from('v10'), nonce, ct, c.getAuthTag()]).toString('base64');
  const appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-winapp-'));
  fs.writeFileSync(
    path.join(appDataDir, 'Local State'),
    JSON.stringify({
      os_crypt: { encrypted_key: Buffer.concat([Buffer.from('DPAPI'), Buffer.from('enc')]).toString('base64') },
    }),
  );
  const ctx = {
    platform: 'win32',
    appDataDir: appDataDir,
    dpapi: function () {
      return key;
    },
  };
  assert.strictEqual(appauth.decryptAppBlobWin(ctx, blob), 'org-abc-uuid');
  assert.strictEqual(appauth.isEncBlob(blob), true, 'v10/v11 prefix recognized');
  assert.strictEqual(appauth.decryptAppBlobWin(ctx, 'not-encrypted'), null);
});

// ---- liveAppSession: is the app signed in RIGHT NOW? ----
// The failure this exists for: config.json's token cache decrypts fine and names the
// gmail org, yet the app opens on its sign-in screen, because the app re-mints that
// cache from its claude.ai session cookie and the cookie is gone from the jar.
import { execFileSync } from 'child_process';
import { SQLITE_SKIP } from './sqlite.js';

const CHROME_EPOCH_OFFSET_S = 11644473600;
function cookieDb(file, rows) {
  const sql =
    'CREATE TABLE cookies(name TEXT, host_key TEXT, expires_utc INTEGER, encrypted_value BLOB);' +
    rows
      .map(function (r) {
        return (
          "INSERT INTO cookies VALUES('" +
          r.name +
          "','" +
          (r.host || '.claude.ai') +
          "'," +
          Math.round((r.expiresSec + CHROME_EPOCH_OFFSET_S) * 1e6) +
          ",X'763130');"
        );
      })
      .join('');
  execFileSync('sqlite3', [file, sql]);
}
function appCtxWithCookies(dir) {
  return { home: dir, platform: 'darwin', appDataDir: dir, configDir: path.join(dir, 'cfg') };
}

test('liveAppSession reads a real cookie jar: signed in, with the session expiry', { skip: SQLITE_SKIP }, function () {
  const dir = tmpdir();
  cookieDb(path.join(dir, 'Cookies'), [
    { name: 'lastActiveOrg', expiresSec: 1800000000 },
    { name: 'sessionKey', expiresSec: 1790000000 },
  ]);
  const r = appauth.liveAppSession(appCtxWithCookies(dir), {});
  assert.strictEqual(r.signedIn, true);
  assert.strictEqual(r.checked, 'query');
  assert.strictEqual(r.expiresAt, new Date(1790000000 * 1000).toISOString());
});

test('liveAppSession says signed OUT when the session row was deleted', { skip: SQLITE_SKIP }, function () {
  const dir = tmpdir();
  const file = path.join(dir, 'Cookies');
  cookieDb(file, [{ name: 'sessionKey', expiresSec: 1790000000 }]);
  assert.strictEqual(appauth.liveAppSession(appCtxWithCookies(dir), {}).signedIn, true, 'before the delete');
  execFileSync('sqlite3', [file, "DELETE FROM cookies WHERE name LIKE 'session%';"]);
  const r = appauth.liveAppSession(appCtxWithCookies(dir), {});
  assert.strictEqual(r.signedIn, false, 'a queried jar is the truth, not what bytes linger');
  assert.strictEqual(r.checked, 'query');
  assert.strictEqual(r.expiresAt, null);
});

test('liveAppSession ignores a session cookie for a different site', { skip: SQLITE_SKIP }, function () {
  const dir = tmpdir();
  cookieDb(path.join(dir, 'Cookies'), [{ name: 'sessionKey', host: '.example.com', expiresSec: 1790000000 }]);
  assert.strictEqual(appauth.liveAppSession(appCtxWithCookies(dir), {}).signedIn, false);
});

test('liveAppSession falls back to the plaintext name scan when sqlite3 cannot read the jar', function () {
  const dir = tmpdir();
  fs.writeFileSync(path.join(dir, 'Cookies'), 'sessionKey NOT-A-REAL-DB'); // fixtures + exotic installs
  const r = appauth.liveAppSession(appCtxWithCookies(dir), {});
  assert.strictEqual(r.signedIn, true);
  assert.strictEqual(r.checked, 'scan');
});

test('liveAppSession: no jar at all is not signed in, and never throws', function () {
  const r = appauth.liveAppSession(appCtxWithCookies(tmpdir()), {});
  assert.strictEqual(r.signedIn, false);
  assert.strictEqual(r.reason, 'no-cookie-db');
  assert.strictEqual(appauth.liveAppSession({ platform: 'linux' }, {}).signedIn, false, 'no appDataDir');
});

test('readLiveTokenCache decrypts v10 config cache read-only and reports missing/locked/corrupt states', function () {
  const s = setup();
  const payload = JSON.stringify({ 'acct-alpha:org-alpha:user:profile': { token: 'DT-LIVE-1', expiresAt: 2000000 } });
  const cfgText = JSON.stringify({ 'oauth:tokenCacheV2': encryptV10(payload, 'pw-live'), keep: 'yes' });
  fs.writeFileSync(s.cfg, cfgText);
  s.ctx.safeStoragePassword = 'pw-live';

  const ok = appauth.readLiveTokenCache(s.ctx);
  assert.strictEqual(ok.note, null);
  assert.strictEqual(ok.cache['acct-alpha:org-alpha:user:profile'].token, 'DT-LIVE-1');
  assert.strictEqual(fs.readFileSync(s.cfg, 'utf8'), cfgText, 'config.json stays untouched');

  s.ctx.safeStoragePassword = null;
  const locked = appauth.readLiveTokenCache(s.ctx);
  assert.strictEqual(locked.cache, null);
  assert.match(locked.note, /Safe Storage key/);

  s.ctx.safeStoragePassword = 'wrong';
  const badPw = appauth.readLiveTokenCache(s.ctx);
  assert.strictEqual(badPw.cache, null);
  assert.match(badPw.note, /decrypted/);

  fs.writeFileSync(s.cfg, JSON.stringify({ keep: 'yes' }));
  const empty = appauth.readLiveTokenCache(s.ctx);
  assert.strictEqual(empty.cache, null);
  assert.match(empty.note, /no token cache/);
});

// FAB-4800: the token of one account beside the cookie of another would be saved as a login of the first one.
test('applyFromProfile leaves the login that was there when the cookies cannot be written', function (t) {
  const s = setup();
  fs.chmodSync(s.cfg, 0o640);
  fs.chmodSync(s.cookies, 0o600);
  appauth.snapshotToProfile(s.ctx, 'A');
  const other = JSON.stringify({ keep: 'me', 'oauth:tokenCacheV2': 'TOKEN-B-V2' });
  fs.writeFileSync(s.cfg, other);
  fs.writeFileSync(s.cookies, 'sessionKey COOKIES-B');
  const now = () => [fs.readFileSync(s.cfg, 'utf8'), fs.readFileSync(s.cookies, 'utf8')];
  const files = fs.readdirSync(s.ctx.appDataDir).sort();
  const own = { copyFileSync: fs.copyFileSync, writeFileSync: fs.writeFileSync, renameSync: fs.renameSync };
  t.after(() => Object.assign(fs, own));
  const fails = (name, at) =>
    function () {
      const file = String(arguments[at]);
      if (!file.startsWith(s.cookies)) return own[name].apply(fs, arguments);
      if (name === 'writeFileSync') own[name].call(fs, file, 'sess'); // the disk is full half way
      throw Object.assign(new Error('made up'), { code: 'ENOSPC' });
    };
  for (const broken of [['writeFileSync'], ['writeFileSync', 'renameSync'], ['renameSync', 'writeInPlace']]) {
    fs.copyFileSync = fails('copyFileSync', 1);
    if (broken.includes('writeFileSync')) fs.writeFileSync = fails('writeFileSync', 0);
    if (broken.includes('renameSync')) fs.renameSync = fails('renameSync', 1);
    if (broken.includes('writeInPlace'))
      fs.writeFileSync = function (file) {
        if (file === s.cookies) throw Object.assign(new Error('made up'), { code: 'EBUSY' });
        return own.writeFileSync.apply(fs, arguments);
      };
    const r = appauth.applyFromProfile(s.ctx, 'A');
    Object.assign(fs, own);
    assert.strictEqual(r.ok, false, broken.join());
    assert.match(r.reason, /could not be put in place .*the app keeps the login it had/);
    assert.deepStrictEqual(now(), [other, 'sessionKey COOKIES-B'], broken.join());
    assert.deepStrictEqual(fs.readdirSync(s.ctx.appDataDir).sort(), files, 'no copy of a cookie is left');
  }
  assert.strictEqual(appauth.applyFromProfile(s.ctx, 'A').ok, true);
  assert.match(now().join(), /TOKEN-A-V2[^]*COOKIES-A/);
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(s.cfg).mode & 0o777, 0o640);
    assert.strictEqual(fs.statSync(s.cookies).mode & 0o777, 0o600);
  }
});

// Windows: Claude or a virus scanner holds a file open, so it cannot be replaced, and writing into it stops half way.
test('applyFromProfile puts back what a write that failed has damaged, and says so when it cannot', function (t) {
  const own = { writeFileSync: fs.writeFileSync, renameSync: fs.renameSync };
  t.after(() => Object.assign(fs, own));
  const other = JSON.stringify({ keep: 'me', 'oauth:tokenCacheV2': 'TOKEN-B-V2' });
  // file: which one; times: how many writes into it stop half way.
  const apply = function (file, times, cookiesBefore) {
    const s = setup();
    appauth.snapshotToProfile(s.ctx, 'A');
    own.writeFileSync(s.cfg, other);
    if (cookiesBefore === null) fs.rmSync(s.cookies);
    else own.writeFileSync(s.cookies, cookiesBefore);
    const bad = s[file];
    let left = times;
    fs.renameSync = function (from, to) {
      if (to === bad) throw Object.assign(new Error('made up'), { code: 'EPERM' });
      return own.renameSync(from, to);
    };
    fs.writeFileSync = function (to, data) {
      if (to !== bad || left-- <= 0) return own.writeFileSync.apply(fs, arguments);
      own.writeFileSync(to, String(data).slice(0, 5));
      throw Object.assign(new Error('made up'), { code: 'EBUSY' });
    };
    const r = appauth.applyFromProfile(s.ctx, 'A');
    Object.assign(fs, own);
    assert.strictEqual(r.ok, false);
    assert.match(r.reason, /^the saved desktop login for 'A' could not be put in place \(EBUSY\); /);
    assert.deepStrictEqual(
      fs.readdirSync(s.ctx.appDataDir).filter((n) => n.includes('.tmp-')),
      [],
      'no copy of a login is left',
    );
    const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null);
    return Object.assign(s, { reason: r.reason, now: [read(s.cfg), read(s.cookies)] });
  };
  const B = 'sessionKey COOKIES-B';
  for (const file of ['cookies', 'cfg'])
    for (const before of [B, null]) {
      const s = apply(file, 1, before);
      assert.deepStrictEqual(s.now, [other, before], file);
      assert.match(s.reason, /; the app keeps the login it had$/);
    }

  const c = apply('cookies', 9, B);
  assert.deepStrictEqual(c.now, [other, 'sessi'], 'the token of the other account is not beside it');
  assert.doesNotMatch(c.reason, /keeps the login it had|over that file/);
  assert.ok(c.reason.includes(c.cookies + ' could not be put back either and may be damaged'), c.reason);
  assert.match(c.reason, /Quit Claude and run the same command again, or sign in in Claude once/);
  // What it says to do works.
  assert.strictEqual(appauth.applyFromProfile(c.ctx, 'A').ok, true);

  const d = apply('cfg', 9, B);
  assert.strictEqual(d.now[1], B);
  assert.doesNotMatch(d.reason, /keeps the login it had/);
  assert.ok(d.reason.includes(d.cfg + ' could not be put back either and may be damaged'), d.reason);
  const copy = /Quit Claude, copy (.*) over that file and run the same command again/.exec(d.reason);
  assert.strictEqual(fs.readFileSync(copy[1], 'utf8'), other);
  fs.copyFileSync(copy[1], d.cfg);
  assert.strictEqual(appauth.applyFromProfile(d.ctx, 'A').ok, true);
});

test(
  'Ctrl+C does not leave the token of one account beside the cookie of another',
  { skip: process.platform === 'win32' },
  function () {
    const s = setup();
    appauth.snapshotToProfile(s.ctx, 'A');
    fs.writeFileSync(s.cfg, JSON.stringify({ 'oauth:tokenCacheV2': 'TOKEN-B-V2' }));
    fs.writeFileSync(s.cookies, 'sessionKey COOKIES-B');
    const file = path.join(s.ctx.home, 'apply.mjs');
    // The signal comes when the first of the two files is in place, and is given time to arrive.
    fs.writeFileSync(
      file,
      `import fs from 'fs';
import * as appauth from ${JSON.stringify(new URL('../src/appauth.js', import.meta.url).href)};
const rename = fs.renameSync;
let sent = false;
fs.renameSync = function (a, b) {
  rename(a, b);
  if (sent || !/(config\\.json|Cookies)$/.test(String(b))) return;
  sent = true;
  process.kill(process.pid, 'SIGINT');
  const t = Date.now();
  while (Date.now() - t < 200);
};
const ctx = ${JSON.stringify({ platform: 'darwin', home: s.ctx.home, configDir: s.ctx.configDir, appDataDir: s.ctx.appDataDir })};
ctx.now = () => '2026-01-01T00:00:00.000Z';
console.log(appauth.applyFromProfile(ctx, 'A').ok);
setTimeout(() => console.log('still running'), 3000);
`,
    );
    const r = spawnSync(process.execPath, [file], { encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL' });
    assert.strictEqual(r.signal, 'SIGINT', r.stderr);
    assert.strictEqual(r.stdout, 'true\n');
    assert.match(fs.readFileSync(s.cfg, 'utf8'), /TOKEN-A-V2/);
    assert.match(fs.readFileSync(s.cookies, 'utf8'), /COOKIES-A/);
  },
);
