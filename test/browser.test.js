// Tests for Phase 2/3 browser-session management (src/browser.js). The live
// claude.ai calls and real Cookies-DB writes can't be unit-tested, so we cover
// the browser catalog, Keychain key read, the v10 cookie decrypt/parse (with an
// encrypt fixture), and the destructive-op guards.
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import * as browser from '../src/browser.js';

// Encrypt like Chromium's macOS v10 scheme so we can round-trip parseCookieRows.
function encV10(plain, password) {
  const key = crypto.pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1');
  const c = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  return Buffer.concat([Buffer.from('v10'), c.update(Buffer.from(plain)), c.final()]);
}
function row(name, plain, pw) {
  return name + "\x01X'" + encV10(plain, pw).toString('hex') + "'";
}

test('installed() returns only browsers whose Cookies DB exists', function () {
  const got = browser.installed('/Users/x', {
    exists: function (p) {
      return p.indexOf('Chrome') !== -1;
    },
  });
  assert.deepStrictEqual(
    got.map(function (b) {
      return b.id;
    }),
    ['chrome'],
  );
});

test('catalog maps each browser to its Safe Storage Keychain service', function () {
  const c = browser.catalog('/Users/x');
  assert.strictEqual(c.chrome.service, 'Chrome Safe Storage');
  assert.strictEqual(c.brave.service, 'Brave Safe Storage');
  assert.strictEqual(c.edge.service, 'Microsoft Edge Safe Storage');
  assert.strictEqual(c.arc.service, 'Arc Safe Storage');
});

test('safeKey reads the browser key from the login Keychain', function () {
  const b = browser.catalog('/Users/x').chrome;
  const key = browser.safeKey(b, function (cmd, args) {
    assert.strictEqual(cmd, '/usr/bin/security');
    assert.ok(args.indexOf('Chrome Safe Storage') !== -1);
    return { code: 0, stdout: 'THEKEY\n' };
  });
  assert.strictEqual(key, 'THEKEY');
  assert.strictEqual(
    browser.safeKey(b, function () {
      return { code: 44, stdout: '' };
    }),
    null,
  );
});

test('parseCookieRows decrypts v10 cookies and extracts lastActiveOrg', function () {
  const pw = 'pw';
  const rows = [row('lastActiveOrg', 'org-uuid-abc', pw), row('sessionKey', 'sk-value-xyz', pw)].join('\n');
  const parsed = browser.parseCookieRows(rows, pw);
  assert.ok(parsed);
  assert.strictEqual(parsed.org, 'org-uuid-abc');
  assert.ok(parsed.cookie.indexOf('lastActiveOrg=org-uuid-abc') !== -1);
  assert.ok(parsed.cookie.indexOf('sessionKey=sk-value-xyz') !== -1);
});

test('parseCookieRows also strips the 32-byte domain-hash prefix (newer Chromium)', function () {
  const pw = 'pw';
  const key = crypto.pbkdf2Sync(pw, 'saltysalt', 1003, 16, 'sha1');
  const c = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  const plain = Buffer.concat([crypto.randomBytes(32), Buffer.from('real-org')]);
  const enc = Buffer.concat([Buffer.from('v10'), c.update(plain), c.final()]);
  const parsed = browser.parseCookieRows("lastActiveOrg\x01X'" + enc.toString('hex') + "'", pw);
  assert.strictEqual(parsed.org, 'real-org');
});

test('parseCookieRows returns null when nothing decrypts', function () {
  assert.strictEqual(browser.parseCookieRows('', 'pw'), null);
  assert.strictEqual(browser.parseCookieRows("bad\x01X'00'", 'pw'), null);
});

test('clearClaudeCookies refuses while the browser is running (guard)', function () {
  const b = browser.catalog('/Users/x').chrome;
  const r = browser.clearClaudeCookies(b, {
    run: function (cmd) {
      return cmd.indexOf('pgrep') !== -1 ? { code: 0, stdout: '4242' } : { code: 0 };
    },
  });
  assert.deepStrictEqual(r, { ok: false, reason: 'browser-running' });
});

test('clearClaudeCookies reports no-cookies-db when the DB is absent', function () {
  const b = { id: 'x', cookies: '/no/such/Cookies', proc: 'X' };
  const r = browser.clearClaudeCookies(b, {
    force: true,
    run: function () {
      return { code: 0 };
    },
  });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'no-cookies-db');
});

test('quit issues an osascript "quit" for the browser app', function () {
  const b = browser.catalog('/Users/x').chrome;
  let called = null;
  browser.quit(b, function (cmd, args) {
    called = { cmd: cmd, args: args };
    return { code: 0 };
  });
  assert.strictEqual(called.cmd, '/usr/bin/osascript');
  assert.ok(called.args.join(' ').indexOf('tell application "Google Chrome" to quit') !== -1);
});

// ---- browser-session snapshot/restore (gap #1: browser sync on switch) ----
import fs from 'fs';
import os from 'os';
import path from 'path';

function tmpCookiesFile() {
  const p = path.join(os.tmpdir(), 'keyflip-test-cookies-' + process.pid + '-' + Math.floor(Math.random() * 1e6));
  fs.writeFileSync(p, 'sqlite-db-bytes');
  return p;
}

test('sessionStorePath keys a saved session by account + browser', function () {
  const p = browser.sessionStorePath('/cfg', 'work', 'chrome');
  assert.strictEqual(p, path.join('/cfg', 'browser-sessions', 'work__chrome.sql'));
});

test('snapshotClaudeCookies returns the INSERT SQL sqlite3 emits', function () {
  const b = { id: 'chrome', cookies: tmpCookiesFile(), proc: 'Google Chrome' };
  const sql = browser.snapshotClaudeCookies(b, {
    run: function (cmd, args) {
      assert.strictEqual(cmd, 'sqlite3');
      assert.ok(args.join(' ').indexOf('.mode insert cookies') !== -1);
      return { code: 0, stdout: "INSERT INTO cookies VALUES('claude.ai','sessionKey',X'deadbeef');\n" };
    },
  });
  assert.ok(sql.indexOf('INSERT INTO cookies') !== -1);
  fs.rmSync(b.cookies, { force: true });
});

test('snapshotClaudeCookies returns null when the Cookies DB is missing', function () {
  const b = { id: 'chrome', cookies: '/no/such/Cookies', proc: 'Google Chrome' };
  assert.strictEqual(
    browser.snapshotClaudeCookies(b, {
      run: function () {
        return { code: 0 };
      },
    }),
    null,
  );
});

test('restoreClaudeCookies refuses while the browser runs (unless force)', function () {
  const b = { id: 'chrome', cookies: tmpCookiesFile(), proc: 'Google Chrome' };
  const r = browser.restoreClaudeCookies(b, 'INSERT ...', {
    run: function (cmd) {
      return cmd.indexOf('pgrep') !== -1 ? { code: 0, stdout: '99' } : { code: 0 };
    },
  });
  assert.deepStrictEqual(r, { ok: false, reason: 'browser-running' });
  fs.rmSync(b.cookies, { force: true });
});

test('restoreClaudeCookies (force) backs up, then DELETEs + replays the snapshot', function () {
  const b = { id: 'chrome', cookies: tmpCookiesFile(), proc: 'Google Chrome' };
  let script = null;
  const r = browser.restoreClaudeCookies(b, "INSERT INTO cookies VALUES('claude.ai');", {
    force: true,
    run: function (cmd, args, input) {
      script = input;
      return { code: 0 };
    },
  });
  assert.strictEqual(r.ok, true);
  assert.ok(fs.existsSync(r.backup), 'a backup of the Cookies DB is taken first');
  assert.ok(script.indexOf('DELETE FROM cookies') !== -1);
  assert.ok(script.indexOf('INSERT INTO cookies') !== -1);
  fs.rmSync(b.cookies, { force: true });
  fs.rmSync(r.backup, { force: true });
});

test('restoreClaudeCookies refuses an empty snapshot', function () {
  const b = { id: 'chrome', cookies: tmpCookiesFile(), proc: 'Google Chrome' };
  assert.deepStrictEqual(browser.restoreClaudeCookies(b, '', { force: true }), { ok: false, reason: 'no-snapshot' });
  fs.rmSync(b.cookies, { force: true });
});

test('saveSession then loadSession round-trips a snapshot through the store', function () {
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-store-'));
  const b = { id: 'chrome', cookies: tmpCookiesFile(), proc: 'Google Chrome' };
  const runner = function () {
    return { code: 0, stdout: "INSERT INTO cookies VALUES('claude.ai');" };
  };
  assert.strictEqual(browser.saveSession(cfg, 'work', b, { run: runner }), true);
  const loaded = browser.loadSession(cfg, 'work', b);
  assert.ok(loaded.indexOf('INSERT INTO cookies') !== -1);
  assert.strictEqual(browser.loadSession(cfg, 'other', b), null); // unknown account
  fs.rmSync(b.cookies, { force: true });
  fs.rmSync(cfg, { recursive: true, force: true });
});

// #37: one Chromium profile holds ONE claude.ai account, so a second account needs a second
// profile. catalog() expands a browser into one entry per profile in Local State; the default
// profile keeps the bare id so every existing capture (`<account>__chrome.sql`) still resolves.
test('catalog() expands a browser into one entry per Chrome profile, Default keeping the bare id', function () {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-profiles-'));
  const dataDir = path.join(home, 'Library', 'Application Support', 'Google', 'Chrome');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'Local State'),
    JSON.stringify({
      profile: {
        info_cache: {
          Default: { name: 'Hakkı' },
          'Profile 2': { name: 'Work' },
        },
      },
    }),
  );
  const c = browser.catalog(home);
  assert.strictEqual(c.chrome.id, 'chrome', 'the default profile keeps the id every capture uses');
  assert.strictEqual(c.chrome.cookies, path.join(dataDir, 'Default', 'Cookies'));
  const second = c['chrome-Profile-2'];
  assert.ok(second, 'the named profile is discovered under a filesystem-safe id');
  assert.strictEqual(second.cookies, path.join(dataDir, 'Profile 2', 'Cookies'));
  assert.strictEqual(second.name, 'Chrome (Work)');
  assert.strictEqual(second.service, 'Chrome Safe Storage', 'all profiles share the browser key');
  assert.strictEqual(second.proc, 'Google Chrome');
  fs.rmSync(home, { recursive: true, force: true });
});

test('catalog() degrades to Default alone when Local State is missing or unreadable', function () {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-nolstate-'));
  const c = browser.catalog(home);
  assert.strictEqual(c.chrome.id, 'chrome');
  assert.strictEqual(
    Object.keys(c).filter(function (k) {
      return k.indexOf('chrome') === 0;
    }).length,
    1,
    'no invented profiles without evidence',
  );
  fs.rmSync(home, { recursive: true, force: true });
});

// ---- extra Chrome user-data-dir (--browser-dir): a second instance, never the main Chrome ----
test('dirEntry() targets an extra user-data-dir with the Chrome key and snapshot id', function () {
  const b = browser.dirEntry('/Users/x', '/Users/x/agent/chrome-admin', {
    exists: function () {
      return false;
    },
    readFile: function () {
      return JSON.stringify({ profile: { last_used: 'Profile 2' } });
    },
  });
  assert.strictEqual(b.id, 'chrome', 'restores <account>__chrome.sql, the snapshot taken from Chrome');
  assert.strictEqual(b.userDataDir, '/Users/x/agent/chrome-admin');
  assert.strictEqual(b.cookies, '/Users/x/agent/chrome-admin/Profile 2/Cookies');
  assert.strictEqual(b.service, 'Chrome Safe Storage');
  assert.strictEqual(b.account, 'Chrome');
});

test('dirEntry() refuses a default browser data dir (that is the main browser)', function () {
  assert.throws(function () {
    browser.dirEntry('/Users/x', '/Users/x/Library/Application Support/Google/Chrome', {
      exists: function () {
        return false;
      },
    });
  }, /default Chrome data dir/);
  assert.throws(function () {
    browser.dirEntry('/Users/x', '/tmp/x', { platform: 'win32' });
  }, /macOS only/);
});

test('isRunning() on an extra instance sees only the browser process with that --user-data-dir', function () {
  const b = { platform: 'darwin', proc: 'Google Chrome', userDataDir: '/Users/x/agent/chrome-admin' };
  const ps = function (lines) {
    return function (cmd, args) {
      assert.strictEqual(cmd, '/bin/ps', 'never pgrep -x: that matches the main Chrome too');
      assert.deepStrictEqual(args, ['-axww', '-o', 'command=']);
      return { code: 0, stdout: lines.join('\n') };
    };
  };
  const main = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  assert.strictEqual(browser.isRunning(b, ps([main])), false, 'the main Chrome alone is not the instance');
  assert.strictEqual(
    browser.isRunning(
      b,
      ps([main, main + ' --user-data-dir=/Users/x/agent/chrome-admin --remote-debugging-port=9333']),
    ),
    true,
  );
  assert.strictEqual(
    browser.isRunning(b, ps([main + ' Helper --type=renderer --user-data-dir=/Users/x/agent/chrome-admin'])),
    false,
    'a leftover helper is not the browser',
  );
  assert.strictEqual(
    browser.isRunning(b, ps([main + ' --user-data-dir=/Users/x/agent/chrome-admin-2'])),
    false,
    'a different dir with the same prefix does not count',
  );
  assert.strictEqual(
    browser.isRunning(b, function () {
      return { code: 1, stdout: '' };
    }),
    true,
    'cannot tell -> running (the safe answer)',
  );
});

test('quit() and reopen() never act on an extra instance', function () {
  const b = { platform: 'darwin', proc: 'Google Chrome', userDataDir: '/Users/x/agent/chrome-admin' };
  const never = function () {
    throw new Error('must not run anything for an extra instance');
  };
  assert.strictEqual(browser.quit(b, never).code, 1);
  assert.strictEqual(browser.reopen(b, never).code, 1);
});
