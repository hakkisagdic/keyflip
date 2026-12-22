// The Claude in Chrome extension's own sign-in (FAB-648): saved, restored and never filed under the wrong
// account. A fake profile tree with fake store files; no real browser, no real profile.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as browser from '../src/browser.js';
import * as bs from '../src/browserswitch.js';
import * as bp from '../src/browserplan.js';
import * as cli from '../src/cli.js';
import { makeCtx } from './helpers.js';

const ID = browser.CLAUDE_EXTENSION_ID;
const LOCAL = 'Local Extension Settings/' + ID;
const SYNC = 'Sync Extension Settings/' + ID;
const IDB = 'IndexedDB/chrome-extension_' + ID + '_0.indexeddb.leveldb';
const BLOB = 'IndexedDB/chrome-extension_' + ID + '_0.indexeddb.blob';
const ORG = { alpha: 'org-alpha', beta: 'org-beta' };
const POSIX = process.platform !== 'win32';

// A profile with the given stores; each store file says whose state it is.
function world(o) {
  const ctx = makeCtx({ platform: o.platform || 'darwin' });
  Object.keys(ORG).forEach(function (n) {
    fs.writeFileSync(
      path.join(ctx.configDir, n + '.json'),
      JSON.stringify({ name: n, email: n + '@example.com', oauthAccount: { organizationUuid: ORG[n] } }),
    );
  });
  const profile = path.join(ctx.home, 'profile', 'Default');
  const b = {
    id: 'chrome',
    name: 'Chrome',
    proc: 'Google Chrome',
    platform: ctx.platform,
    cookies: path.join(profile, 'Cookies'),
    profileDir: profile,
  };
  fs.mkdirSync(profile, { recursive: true });
  const w = { ctx: ctx, b: b, profile: profile, jar: o.jar || null, running: !!o.running, log: [] };
  w.run = function (cmd) {
    return /pgrep/.test(cmd) && w.running ? { code: 0, stdout: '4242\n' } : { code: 1, stdout: '' };
  };
  w.br = Object.assign({}, browser, {
    supported: () => true,
    installed: () => [b],
    readClaudeCookies: () => (w.jar ? { cookie: 'sessionKey=FAKE-cookie', org: ORG[w.jar] } : null),
    loadSession: () => 'SQL',
    saveSession: () => true,
    quit: () => (w.running = false),
    reopen: () => w.log.push('reopen'),
    restoreClaudeCookies: function () {
      w.log.push('cookies');
      w.jar = w.target;
      return { ok: true };
    },
  });
  return w;
}
function put(w, rel, who) {
  const d = path.join(w.profile, rel);
  fs.rmSync(d, { recursive: true, force: true });
  fs.mkdirSync(path.join(d, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(d, '000003.log'), 'FAKE-state-of-' + who, { mode: 0o644 });
  fs.writeFileSync(path.join(d, 'nested', 'CURRENT'), who);
}
function whose(w, rel) {
  try {
    return fs.readFileSync(path.join(w.profile, rel, '000003.log'), 'utf8').replace('FAKE-state-of-', '');
  } catch {
    return null;
  }
}
function leftovers(w) {
  return fs.readdirSync(w.profile, { recursive: true }).filter((f) => /keyflip-/.test(String(f)));
}
function align(w, name, opts) {
  w.target = name;
  return bs.align(
    w.ctx,
    name,
    Object.assign({ browser: w.br, run: w.run, sleep: async () => {}, restoresTabs: () => true, verify: false }, opts),
  );
}

test('extensionStorePaths(): the stores the profile has, relative to it, on macOS and Windows layouts', function () {
  const w = world({});
  assert.deepStrictEqual(browser.extensionStorePaths(w.b), []);
  put(w, LOCAL, 'alpha');
  put(w, IDB, 'alpha');
  put(w, BLOB, 'alpha');
  assert.deepStrictEqual(browser.extensionStorePaths(w.b), [LOCAL, IDB, BLOB]);
  // Windows keeps the Cookies DB one folder deeper; the stores stay in the profile itself.
  const win = { id: 'chrome', platform: 'win32', cookies: path.join(w.profile, 'Network', 'Cookies') };
  assert.deepStrictEqual(browser.extensionStorePaths(win), [LOCAL, IDB, BLOB]);
  assert.deepStrictEqual(browser.extensionStorePaths(w.b, '../../etc'), [], 'only a real extension id names a folder');
});

test('snapshotExtension(): every store is copied, private, and only while the browser is closed', function () {
  const w = world({ running: true });
  assert.strictEqual(
    browser.snapshotExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run }).reason,
    'no-extension-state',
  );
  put(w, LOCAL, 'alpha');
  put(w, SYNC, 'alpha');
  const dir = browser.extensionSnapshotPath(w.ctx.configDir, 'alpha', 'chrome');
  assert.strictEqual(
    browser.snapshotExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run }).reason,
    'browser-running',
  );
  assert.ok(!fs.existsSync(dir));
  w.running = false;
  const r = browser.snapshotExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run });
  assert.deepStrictEqual(r, { ok: true, stores: [LOCAL, SYNC] });
  assert.strictEqual(fs.readFileSync(path.join(dir, SYNC, 'nested', 'CURRENT'), 'utf8'), 'alpha');
  if (POSIX)
    [dir].concat(fs.readdirSync(dir, { recursive: true }).map((f) => path.join(dir, String(f)))).forEach(function (p) {
      const st = fs.statSync(p);
      assert.strictEqual(st.mode & 0o777, st.isDirectory() ? 0o700 : 0o600, p);
    });
  assert.ok(browser.extensionSnapshotInfo(w.ctx.configDir, 'alpha', w.b).at);
  assert.strictEqual(browser.extensionSnapshotInfo(w.ctx.configDir, 'beta', w.b), null);
});

test('restoreExtension(): refuses an open browser, replaces the stores, takes away one the snapshot lacks', function () {
  const w = world({});
  put(w, LOCAL, 'alpha');
  browser.snapshotExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run });
  put(w, LOCAL, 'beta');
  put(w, IDB, 'beta');
  w.running = true;
  assert.strictEqual(browser.restoreExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run }).reason, 'browser-running');
  assert.strictEqual(whose(w, LOCAL), 'beta');
  w.running = false;
  assert.strictEqual(browser.restoreExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run }).ok, true);
  assert.strictEqual(whose(w, LOCAL), 'alpha');
  assert.strictEqual(whose(w, IDB), null, 'no store of the other account is left beside the restored ones');
  assert.deepStrictEqual(leftovers(w), []);
});

test('restoreExtension(): a copy that fails, or a rename that fails half way, puts the profile back', function () {
  const w = world({});
  put(w, LOCAL, 'alpha');
  put(w, IDB, 'alpha');
  browser.snapshotExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run });
  put(w, LOCAL, 'beta');
  put(w, IDB, 'beta');
  let n = 0;
  const half = browser.restoreExtension(w.ctx.configDir, 'alpha', w.b, {
    run: w.run,
    rename: function (a, z) {
      if (++n === 4) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      fs.renameSync(a, z);
    },
  });
  assert.deepStrictEqual(half, { ok: false, reason: 'failed', detail: IDB + ' (EBUSY)' });
  assert.deepStrictEqual([whose(w, LOCAL), whose(w, IDB)], ['beta', 'beta']);
  // A store the snapshot lists and does not have: nothing in the profile is touched.
  const dir = browser.extensionSnapshotPath(w.ctx.configDir, 'alpha', 'chrome');
  fs.rmSync(path.join(dir, IDB), { recursive: true });
  const gone = browser.restoreExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run });
  assert.deepStrictEqual(gone, { ok: false, reason: 'failed', detail: IDB + ' (ENOENT)' });
  assert.deepStrictEqual([whose(w, LOCAL), whose(w, IDB)], ['beta', 'beta']);
  assert.deepStrictEqual(leftovers(w), []);
});

test('restoreExtension(): a run that was cut between two renames is repaired by the next one', function () {
  const w = world({});
  put(w, LOCAL, 'alpha');
  browser.snapshotExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run });
  fs.renameSync(path.join(w.profile, LOCAL), path.join(w.profile, LOCAL) + '.keyflip-bak');
  assert.strictEqual(browser.restoreExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run }).ok, true);
  assert.strictEqual(whose(w, LOCAL), 'alpha');
  assert.deepStrictEqual(leftovers(w), []);
});

test('align(): the outgoing extension state is saved first, then the target one is restored', async function () {
  const w = world({ jar: 'alpha', running: true });
  put(w, LOCAL, 'beta');
  browser.snapshotExtension(w.ctx.configDir, 'beta', w.b, { run: () => ({ code: 1, stdout: '' }) });
  fs.rmSync(path.join(w.ctx.configDir, 'browser-sessions', 'chrome.ext-owner.json'));
  put(w, LOCAL, 'alpha');
  const r = await align(w, 'beta');
  assert.deepStrictEqual(r.extensions, [{ browser: 'Chrome', extension: 'restored' }]);
  assert.strictEqual(whose(w, LOCAL), 'beta');
  assert.deepStrictEqual(leftovers(w), []);
  assert.deepStrictEqual(w.log, ['cookies', 'reopen']);
  const kept = path.join(browser.extensionSnapshotPath(w.ctx.configDir, 'alpha', 'chrome'), LOCAL, '000003.log');
  assert.strictEqual(fs.readFileSync(kept, 'utf8'), 'FAKE-state-of-alpha');
  assert.ok(!JSON.stringify(r).includes('FAKE-state'), 'no byte of the storage in the result');
});

test('align(): no saved extension sign-in: untouched, and later never filed under the wrong account', async function () {
  const w = world({ jar: 'alpha' });
  put(w, LOCAL, 'alpha');
  const r = await align(w, 'beta');
  assert.deepStrictEqual(r.extensions, [{ browser: 'Chrome', extension: 'no-snapshot' }]);
  assert.strictEqual(whose(w, LOCAL), 'alpha');
  // The cookies are beta's now and the extension is still alpha's: neither the refresh nor the way back
  // may save it as beta's.
  await align(w, 'beta');
  put(w, LOCAL, 'unknown');
  const back = await align(w, 'alpha');
  assert.strictEqual(browser.extensionSnapshotInfo(w.ctx.configDir, 'beta', w.b), null);
  assert.deepStrictEqual(back.extensions, [{ browser: 'Chrome', extension: 'restored', unsaved: true }]);
  assert.strictEqual(whose(w, LOCAL), 'alpha');
});

test('align(): a profile without the extension says nothing about it', async function () {
  const w = world({ jar: 'alpha' });
  assert.deepStrictEqual((await align(w, 'beta')).extensions, []);
});

test('browser sync (execute) moves the extension with the cookies', async function () {
  const w = world({ jar: 'beta' });
  put(w, LOCAL, 'beta');
  browser.snapshotExtension(w.ctx.configDir, 'beta', w.b, { run: w.run });
  w.jar = 'alpha';
  fs.rmSync(path.join(w.ctx.configDir, 'browser-sessions', 'chrome.ext-owner.json'));
  put(w, LOCAL, 'alpha');
  w.target = 'beta';
  const p = bp.plan(w.ctx, 'beta', { browser: w.br, run: w.run });
  const r = await bp.execute(w.ctx, 'beta', p, { browser: w.br, run: w.run, sleep: async () => {}, verifyWaitMs: 0 });
  assert.deepStrictEqual(r.extensions, [{ browser: 'Chrome', extension: 'restored' }]);
  assert.strictEqual(whose(w, LOCAL), 'beta');
  assert.ok(browser.extensionSnapshotInfo(w.ctx.configDir, 'alpha', w.b));
});

// ---- the command's own words ----------------------------------------------------------------------

async function runCli(w, argv) {
  const out = [];
  const real = [process.stdout.write, process.stderr.write, process.exitCode];
  const grab = function (c, enc, cb) {
    if (typeof c !== 'string') return real[0].call(process.stdout, c, enc, cb); // the test runner's own frames
    out.push(c);
    if (typeof enc === 'function') enc();
    else if (typeof cb === 'function') cb();
    return true;
  };
  process.stdout.write = grab;
  process.stderr.write = grab;
  const ctx = Object.assign(w.ctx, {
    browser: w.br,
    sleep: async () => {},
    restoresTabs: () => true,
    verifyBrowser: false,
    run: function (cmd, args) {
      if (cmd === 'claude') return { code: 0, stdout: JSON.stringify({ loggedIn: true, orgId: ORG.alpha }) };
      return w.run(cmd, args);
    },
  });
  try {
    await cli.main(argv, ctx);
  } finally {
    process.stdout.write = real[0];
    process.stderr.write = real[1];
    process.exitCode = real[2];
  }
  const text = out.join('');
  assert.ok(!text.includes('FAKE-state'), 'a byte of the storage was printed');
  assert.ok(!text.includes(w.profile), 'an absolute profile path was printed');
  return text;
}

test('CLI capture: saves the extension of a closed browser, says one line about an open one', async function () {
  const w = world({ jar: 'alpha', running: true });
  put(w, LOCAL, 'alpha');
  const open = await runCli(w, ['browser', 'capture', 'alpha']);
  assert.match(open, /claude\.ai session saved/);
  assert.strictEqual(open.match(/extension state not saved: quit Chrome first/g).length, 1);
  assert.strictEqual(browser.extensionSnapshotInfo(w.ctx.configDir, 'alpha', w.b), null);
  w.running = false;
  assert.match(await runCli(w, ['browser', 'capture', 'alpha']), /Claude extension's sign-in saved as 'alpha'/);
  const st = await runCli(w, ['browser', 'status', '--no-check']);
  assert.match(st, /alpha \/ Chrome: yes, \d{4}-\d\d-\d\d/);
  assert.match(st, /beta \/ Chrome: no/);
});

test('CLI switch: the extension line says restored, or what to do when nothing is saved', async function () {
  const w = world({ jar: 'alpha' });
  w.target = 'beta';
  put(w, LOCAL, 'alpha');
  assert.match(
    await runCli(w, ['beta', '--only', 'browser']),
    /no saved extension sign-in — sign in to the extension once as .*then `keyflip browser capture beta`/,
  );
  w.target = 'alpha';
  assert.match(await runCli(w, ['alpha', '--only', 'browser']), /extension's saved sign-in is back too/);
});
