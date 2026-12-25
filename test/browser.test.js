// Tests for Phase 2/3 browser-session management (src/browser.js). The live
// claude.ai calls and real Cookies-DB writes can't be unit-tested, so we cover
// the browser catalog, Keychain key read, the v10 cookie decrypt/parse (with an
// encrypt fixture), and the destructive-op guards.
import './setup.js';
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

// ---- the Claude extension's folders in a profile (FAB-648) ----

const EXT = 'fcoeoabgfenejglbffodgkkbkcdhcgfn';
const LOCAL = 'Local Extension Settings/' + EXT;
const SYNC = 'Sync Extension Settings/' + EXT;
const IDB = 'IndexedDB/chrome-extension_' + EXT + '_0.indexeddb.leveldb';
const BLOB = 'IndexedDB/chrome-extension_' + EXT + '_0.indexeddb.blob';
const BAK = '.keyflip-bak';
const NEW = '.keyflip-new';
const CUT_AT = Math.floor(Date.now() / 1000) - 3600; // when the older keyflip wrote its note

// A made-up profile, as an older keyflip left it. put(folder, whose, when): by default written before the note.
function extensionWorld() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-ext-'));
  const w = { cfg: path.join(root, 'cfg'), profile: path.join(root, 'Default'), running: false };
  fs.mkdirSync(w.profile, { recursive: true });
  w.b = { id: 'chrome', name: 'Chrome', proc: 'Google Chrome', cookies: path.join(w.profile, 'Cookies') };
  w.notePath = path.join(w.cfg, 'browser-sessions', 'chrome.ext-owner.json');
  w.put = function (rel, whose, when) {
    const file = path.join(w.profile, rel, 'nested', '000003.log');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, whose);
    fs.utimesSync(file, when || CUT_AT - 60, when || CUT_AT - 60);
  };
  w.whose = function (rel) {
    const file = path.join(w.profile, rel, 'nested', '000003.log');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  };
  w.note = function (text) {
    fs.mkdirSync(path.dirname(w.notePath), { recursive: true });
    fs.writeFileSync(w.notePath, typeof text === 'string' ? text : JSON.stringify(text));
    fs.utimesSync(w.notePath, CUT_AT, CUT_AT);
  };
  w.cut = (absent, stores) =>
    w.note({ account: null, restoring: { from: { known: true, account: 'own' }, absent: absent, stores: stores } });
  w.run = () => (w.running ? { code: 0, stdout: '4242\n' } : { code: 1, stdout: '' });
  w.undo = () => browser.undoCutRestore(w.cfg, w.b, w.run);
  w.leftovers = () => fs.readdirSync(w.profile, { recursive: true }).filter((f) => /keyflip-/.test(String(f)));
  return w;
}

test('hasClaudeExtension(): any of its folders in the profile, on the macOS and the Windows layout', function () {
  for (const rel of [LOCAL, SYNC, IDB, BLOB]) {
    const w = extensionWorld();
    const win = { id: 'chrome', platform: 'win32', cookies: path.join(w.profile, 'Network', 'Cookies') };
    assert.deepStrictEqual([w.b, win].map(browser.hasClaudeExtension), [false, false]);
    w.put(rel, 'own');
    assert.deepStrictEqual([w.b, win].map(browser.hasClaudeExtension), [true, true], rel);
  }
  const other = extensionWorld();
  other.put('Local Extension Settings/' + 'a'.repeat(32), 'another extension');
  assert.strictEqual(browser.hasClaudeExtension(other.b), false);
});

test('undoCutRestore(): cut at any step, the own folders go back to their place', function () {
  // Per step: what has been renamed when it was cut. LOCAL and the IndexedDB are own, SYNC only comes with the copy.
  const steps = [
    [],
    [[LOCAL, LOCAL + BAK]],
    [
      [LOCAL, LOCAL + BAK],
      [LOCAL + NEW, LOCAL],
    ],
    [
      [LOCAL, LOCAL + BAK],
      [LOCAL + NEW, LOCAL],
      [SYNC + NEW, SYNC],
    ],
    [
      [LOCAL, LOCAL + BAK],
      [LOCAL + NEW, LOCAL],
      [SYNC + NEW, SYNC],
      [IDB, IDB + BAK],
      [BLOB, BLOB + BAK],
    ],
  ];
  steps.forEach(function (renames, i) {
    const w = extensionWorld();
    [LOCAL, IDB, BLOB].forEach((rel) => w.put(rel, 'own'));
    [LOCAL + NEW, SYNC + NEW].forEach((rel) => w.put(rel, 'copy'));
    w.cut([SYNC], [LOCAL, SYNC]);
    renames.forEach(([a, z]) => fs.renameSync(path.join(w.profile, a), path.join(w.profile, z)));
    assert.strictEqual(w.undo(), null, 'step ' + i);
    assert.deepStrictEqual([LOCAL, SYNC, IDB, BLOB].map(w.whose), ['own', null, 'own', 'own'], 'step ' + i);
    assert.deepStrictEqual(w.leftovers(), [], 'step ' + i);
    assert.ok(!fs.existsSync(w.notePath), 'step ' + i);
  });
});

test('undoCutRestore(): what was written in that place since is never replaced, and the own folder is kept', function () {
  const w = extensionWorld();
  w.put(LOCAL + BAK, 'own');
  w.put(LOCAL, 'written since', CUT_AT + 60);
  w.put(SYNC, 'written since', CUT_AT + 60);
  w.cut([SYNC], [LOCAL, SYNC]);
  assert.strictEqual(w.undo(), null);
  assert.deepStrictEqual([LOCAL, LOCAL + BAK, SYNC].map(w.whose), ['written since', 'own', 'written since']);
  assert.strictEqual(w.undo(), null, 'and so it stays');
  assert.deepStrictEqual([LOCAL, LOCAL + BAK].map(w.whose), ['written since', 'own']);

  // Cut before its first rename: what is there is the browser's, however old its files are.
  const early = extensionWorld();
  early.put(LOCAL, 'written since');
  early.put(LOCAL + NEW, 'copy');
  early.cut([LOCAL], [LOCAL]);
  assert.strictEqual(early.undo(), null);
  assert.strictEqual(early.whose(LOCAL), 'written since');
  assert.deepStrictEqual(early.leftovers(), []);
});

test('undoCutRestore(): the two IndexedDB folders are one database and stay together', function () {
  const w = extensionWorld();
  w.put(IDB + BAK, 'own');
  w.put(BLOB + BAK, 'own');
  w.put(IDB, 'written since', CUT_AT + 60);
  w.cut([], [IDB]);
  assert.strictEqual(w.undo(), null);
  assert.deepStrictEqual([IDB, BLOB, IDB + BAK, BLOB + BAK].map(w.whose), ['written since', null, 'own', 'own']);
});

test('undoCutRestore(): with no note or a damaged one only an empty place is filled', function () {
  for (const text of [null, '', '{"account":nu', 'null', '7']) {
    const w = extensionWorld();
    if (text !== null) w.note(text);
    w.put(LOCAL + BAK, 'own');
    w.put(SYNC + BAK, 'own');
    w.put(SYNC, 'whose?');
    assert.strictEqual(w.undo(), null, String(text));
    assert.deepStrictEqual([LOCAL, SYNC, SYNC + BAK].map(w.whose), ['own', 'whose?', 'own'], String(text));
  }
});

test('undoCutRestore(): of a finished restore only the leftovers go', function () {
  const w = extensionWorld();
  w.put(LOCAL, 'copy');
  w.put(LOCAL + BAK, 'the account before');
  w.put(IDB + BAK, 'the account before');
  w.note({ account: 'other' });
  assert.strictEqual(w.undo(), null);
  assert.deepStrictEqual([LOCAL, IDB].map(w.whose), ['copy', null]);
  assert.deepStrictEqual(w.leftovers(), []);
});

test('undoCutRestore(): it still works after the account that the note names was removed', function () {
  const w = extensionWorld();
  w.put(LOCAL + BAK, 'own');
  w.put(LOCAL, 'copy');
  w.cut([], [LOCAL]);
  assert.deepStrictEqual(browser.forgetAccount(w.cfg, 'own'), []);
  assert.ok(!fs.readFileSync(w.notePath, 'utf8').includes('own'));
  assert.strictEqual(w.undo(), null);
  assert.strictEqual(w.whose(LOCAL), 'own');
});

test('undoCutRestore(): an open browser is left alone; a folder that cannot be moved is said, and stays', function (t) {
  const w = extensionWorld();
  w.put(LOCAL + BAK, 'own');
  w.cut([], [LOCAL]);
  w.running = true;
  assert.strictEqual(w.undo(), null);
  assert.deepStrictEqual([LOCAL, LOCAL + BAK].map(w.whose), [null, 'own']);
  assert.ok(fs.existsSync(w.notePath));

  w.running = false;
  fs.writeFileSync(w.b.cookies, 'sqlite-db-bytes');
  const real = fs.renameSync;
  t.after(function () {
    fs.renameSync = real;
  });
  fs.renameSync = function (a, z) {
    if (String(a).endsWith(BAK)) throw Object.assign(new Error('no'), { code: 'EPERM' });
    return real(a, z);
  };
  const said = w.undo();
  assert.match(said, /could not be put back: Local Extension Settings\/[a-p]{32} \(EPERM\)$/);
  assert.ok(!said.includes(w.profile), 'no path of the machine');
  // Nothing else is done with that profile either.
  const calls = [];
  const run = function (cmd) {
    calls.push(path.basename(cmd));
    return cmd === 'sqlite3' ? { code: 0, stdout: '' } : w.run();
  };
  const r = browser.clearClaudeCookies(w.b, { configDir: w.cfg, run: run });
  assert.deepStrictEqual(r, { ok: false, reason: 'extension-aside', detail: said });
  assert.ok(!calls.includes('sqlite3'));
  assert.strictEqual(w.whose(LOCAL + BAK), 'own');

  fs.renameSync = real;
  assert.strictEqual(browser.clearClaudeCookies(w.b, { configDir: w.cfg, run: run }).ok, true);
  assert.strictEqual(w.whose(LOCAL), 'own');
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
