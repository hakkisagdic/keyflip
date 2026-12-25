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
import * as mcp from '../src/mcp.js';
import * as switchplan from '../src/switchplan.js';
import { makeCtx } from './helpers.js';
import { writeDb } from './leveldbfile.js';
import * as savedlogin from '../src/savedlogin.js';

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
    snapshotClaudeCookies: () => (w.jar ? "INSERT INTO cookies VALUES('sessionKey','FAKE-row');" : null),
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
// What the extension wrote, one after the other: `accountUuid&"<id>" more` is a value under that key, the rest one under
// `state`. A name of an account alone stands for its organization too.
const opsOf = (text) =>
  text
    .split(/(?=(?:account|member)Uuid\x26|\borg-\w+[: ])/)
    .filter(Boolean)
    .map((x) => /^(\w+Uuid)\x26(.*)$/s.exec(x) || ['', 'state', x])
    .map((m) => [m[1], m[2]])
    .flatMap(([k, v]) =>
      k === 'accountUuid' && v.slice(39).trim()
        ? [
            [k, v],
            ['refreshToken', JSON.stringify(v.slice(39).trim())],
          ]
        : [[k, v]],
    )
    .concat(/^(?:alpha|beta)\b/.test(text) ? [['org', ORG[/^\w+/.exec(text)[0]]]] : [])
    .concat(!text || /^(?:nobody|settings)|Uuid\x26/.test(text) ? [] : [['refreshToken', '"FAKE-RT"']]);
// So a sign-in always has a login key. `nobody`, and row() without a token, have none.
const texts = new Map(); // log file -> the text that it was made of
const tables = new Map();
function put(w, rel, who, older) {
  const d = path.join(w.profile, rel);
  fs.rmSync(d, { recursive: true, force: true });
  fs.mkdirSync(path.join(d, 'nested'), { recursive: true });
  writeDb(d, opsOf(who), older);
  texts.set(fs.readFileSync(path.join(d, '000003.log'), 'latin1'), who);
  (older || []).forEach((t) => tables.set(fs.readFileSync(path.join(d, t.name), 'latin1'), t.text));
  fs.writeFileSync(path.join(d, 'nested', 'CURRENT'), who);
}
function textOf(dir) {
  try {
    const raw = fs.readFileSync(path.join(dir, '000003.log'), 'latin1');
    return texts.has(raw) ? texts.get(raw) : raw;
  } catch {
    return null;
  }
}
const whose = (w, rel) => textOf(path.join(w.profile, rel));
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
  assert.strictEqual(textOf(path.dirname(kept)), 'alpha');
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
  assert.deepStrictEqual(back.extensions, [
    { browser: 'Chrome', extension: 'restored', unsaved: true, aside: asideDir(w) },
  ]);
  assert.strictEqual(whose(w, LOCAL), 'alpha');
  assert.strictEqual(inSnapshot(asideDir(w), LOCAL), 'unknown', 'the replaced sign-in is not lost');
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
  put(w, LOCAL, 'someone');
  w.target = 'alpha';
  assert.match(await runCli(w, ['alpha', '--only', 'browser']), /extension's saved sign-in is back too/);
});

// ---- a sign-in is never lost on the way -------------------------------------------------------------

const ownerFile = (w) => path.join(w.ctx.configDir, 'browser-sessions', 'chrome.ext-owner.json');
// What savedlogin.js keeps of a sign-in: of an account, or of nobody known (null). The newest one last.
const keptDirs = (w, name) => savedlogin.list(w.ctx, name, 'extension-chrome').map((k) => k.dir);
const asideDir = (w) => keptDirs(w, null).pop() || null;
const inSnapshot = (dir, rel) => {
  const own = fs.existsSync(path.join(dir, 'ext')) ? path.join(dir, 'ext') : dir;
  const flat = path.join(own, rel.replace(/[^A-Za-z0-9._-]/g, '_'));
  return textOf(fs.existsSync(flat) ? flat : path.join(own, rel));
};

test('extensionOwner(): only a missing mark is a first use, a damaged one is uncertain', function () {
  const w = world({ jar: 'alpha' });
  put(w, LOCAL, 'someone');
  assert.deepStrictEqual(browser.extensionOwner(w.ctx.configDir, w.b), { known: false, account: null });
  fs.mkdirSync(path.dirname(ownerFile(w)), { recursive: true });
  for (const text of ['', '{"account":"al', 'null', '[]', '7', '{"account":7}']) {
    fs.writeFileSync(ownerFile(w), text);
    assert.deepStrictEqual(browser.extensionOwner(w.ctx.configDir, w.b), { known: true, account: null }, text);
    const r = browser.snapshotExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run, auto: 'jar' });
    assert.strictEqual(r.reason, 'other-account', text);
  }
});

// Saves alpha and beta, leaves the extension on alpha.
function twoSaved(o) {
  const w = world(Object.assign({ jar: 'alpha' }, o));
  put(w, LOCAL, 'beta');
  put(w, SYNC, 'beta');
  assert.ok(browser.snapshotExtension(w.ctx.configDir, 'beta', w.b, { run: w.run }).ok);
  put(w, LOCAL, 'alpha');
  put(w, IDB, 'alpha');
  fs.rmSync(path.join(w.profile, SYNC), { recursive: true });
  assert.ok(browser.snapshotExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run }).ok);
  return w;
}

test('restoreExtension(): cut at any rename, the next run gives the profile its own state back first', function () {
  for (let cutAt = 1; cutAt <= 6; cutAt++) {
    const w = twoSaved();
    put(w, LOCAL, 'alpha-newest'); // not saved yet: the profile holds the only copy
    put(w, IDB, 'alpha-newest');
    let n = 0;
    const real = fs.renameSync;
    // As a crash would: nothing after the cut happens, the clean-up neither.
    const cut = function (a, z) {
      if (++n >= cutAt) throw Object.assign(new Error('cut'), { code: 'ECUT' });
      return real(a, z);
    };
    const rm = fs.rmSync;
    let r;
    try {
      r = browser.restoreExtension(w.ctx.configDir, 'beta', w.b, {
        run: w.run,
        rename: function (a, z) {
          try {
            return cut(a, z);
          } catch (e) {
            fs.renameSync = () => {
              throw e;
            };
            fs.rmSync = () => {};
            throw e;
          }
        },
      });
    } finally {
      fs.renameSync = real;
      fs.rmSync = rm;
    }
    if (r.ok) continue; // fewer renames than that
    // What an automatic save finds afterwards is alpha's own newest state, whole and under alpha's name.
    const s = browser.saveLeavingExtension(w.ctx.configDir, 'alpha', 'beta', w.b, { run: w.run });
    assert.deepStrictEqual(s, { saved: 'alpha', aside: null }, 'cut at ' + cutAt);
    assert.strictEqual(whose(w, LOCAL), 'alpha-newest', 'cut at ' + cutAt);
    assert.strictEqual(whose(w, IDB), 'alpha-newest', 'cut at ' + cutAt);
    assert.strictEqual(whose(w, SYNC), null, 'beta left nothing behind, cut at ' + cutAt);
    const dir = browser.extensionSnapshotPath(w.ctx.configDir, 'alpha', 'chrome');
    assert.strictEqual(inSnapshot(dir, LOCAL), 'alpha-newest');
    assert.deepStrictEqual(leftovers(w), []);
  }
});

test('restoreExtension(): leftovers of a finished restore are cleared, the state stays', function () {
  const w = twoSaved();
  put(w, LOCAL + '.keyflip-bak', 'older');
  assert.ok(browser.restoreExtension(w.ctx.configDir, 'beta', w.b, { run: w.run }).ok);
  assert.strictEqual(whose(w, LOCAL), 'beta');
  assert.deepStrictEqual(leftovers(w), []);
});

test('restoreExtension(): a leftover store the new account does not have never comes back into its profile', function () {
  const w = twoSaved();
  // The restore of beta finished (its mark is written); clearing alpha's own IndexedDB was cut.
  assert.ok(browser.restoreExtension(w.ctx.configDir, 'beta', w.b, { run: w.run }).ok);
  assert.strictEqual(whose(w, IDB), null, 'beta has no such store');
  put(w, IDB + '.keyflip-bak', 'alpha');
  const s = browser.saveLeavingExtension(w.ctx.configDir, 'beta', 'alpha', w.b, { run: w.run });
  assert.deepStrictEqual(s, { saved: 'beta', aside: null });
  assert.strictEqual(whose(w, IDB), null);
  assert.deepStrictEqual(browser.extensionSnapshotInfo(w.ctx.configDir, 'beta', w.b).stores, [LOCAL, SYNC]);
  assert.deepStrictEqual(leftovers(w), []);
});

test('align(): a cut restore is undone also when nobody is signed in and the target has nothing saved', async function () {
  for (const placed of [true, false]) {
    const w = twoSaved({ jar: null });
    fs.rmSync(browser.extensionSnapshotPath(w.ctx.configDir, 'beta', 'chrome'), { recursive: true });
    fs.writeFileSync(
      ownerFile(w),
      JSON.stringify({ account: null, restoring: { from: { known: true, account: 'alpha' }, absent: [SYNC] } }),
    );
    browser.extensionStorePaths(w.b).forEach(function (rel) {
      fs.renameSync(path.join(w.profile, rel), path.join(w.profile, rel + '.keyflip-bak'));
    });
    if (placed) put(w, SYNC, 'gamma');
    const r = await align(w, 'beta');
    assert.deepStrictEqual(r.extensions, [{ browser: 'Chrome', extension: 'no-snapshot' }]);
    assert.strictEqual(whose(w, LOCAL), 'alpha');
    assert.strictEqual(whose(w, SYNC), null);
    assert.deepStrictEqual(leftovers(w), []);
  }
});

test('restoreExtension(): a cut state that cannot be moved back is an answer, not an exception', function (t) {
  const w = twoSaved();
  fs.writeFileSync(
    ownerFile(w),
    JSON.stringify({ account: null, restoring: { from: { known: true, account: 'alpha' } } }),
  );
  fs.renameSync(path.join(w.profile, LOCAL), path.join(w.profile, LOCAL + '.keyflip-bak'));
  const real = fs.renameSync;
  fs.renameSync = function (a, z) {
    if (String(a).endsWith('.keyflip-bak')) throw Object.assign(new Error('no'), { code: 'EPERM' });
    return real(a, z);
  };
  t.after(() => {
    fs.renameSync = real;
  });
  const r = browser.restoreExtension(w.ctx.configDir, 'beta', w.b, { run: w.run });
  fs.renameSync = real;
  assert.strictEqual(r.ok, false);
  assert.match(r.detail, /EPERM/);
  assert.strictEqual(whose(w, LOCAL + '.keyflip-bak'), 'alpha', 'still there for the next run');
});

test('align(): an extension on another account than the cookies is kept aside, no saved copy is written over', async function () {
  const w = twoSaved({ jar: 'beta' }); // cookies on beta, extension on alpha
  put(w, LOCAL, 'newest');
  put(w, IDB, 'newest');
  const gamma = path.join(w.ctx.configDir, 'gamma.json');
  fs.writeFileSync(gamma, JSON.stringify({ name: 'gamma', oauthAccount: { organizationUuid: 'org-gamma' } }));
  fs.cpSync(
    browser.extensionSnapshotPath(w.ctx.configDir, 'beta', 'chrome'),
    browser.extensionSnapshotPath(w.ctx.configDir, 'gamma', 'chrome'),
    { recursive: true },
  );
  const r = await align(w, 'gamma');
  assert.deepStrictEqual(r.extensions, [
    { browser: 'Chrome', extension: 'restored', unsaved: true, aside: asideDir(w) },
  ]);
  assert.strictEqual(inSnapshot(asideDir(w), LOCAL), 'newest');
  for (const n of ['alpha', 'beta'])
    assert.strictEqual(inSnapshot(browser.extensionSnapshotPath(w.ctx.configDir, n, 'chrome'), LOCAL), n);
});

test('align(): a sign-in of nobody known is kept aside and reported, whatever the cookies say', async function () {
  for (const jar of [null, 'stranger']) {
    const w = twoSaved({ jar: jar });
    fs.rmSync(ownerFile(w));
    put(w, LOCAL, 'stranger');
    const r = await align(w, 'beta');
    assert.deepStrictEqual(r.extensions, [
      { browser: 'Chrome', extension: 'restored', unsaved: true, aside: asideDir(w) },
    ]);
    assert.strictEqual(whose(w, LOCAL), 'beta');
    assert.strictEqual(inSnapshot(asideDir(w), LOCAL), 'stranger');
    if (POSIX) assert.strictEqual(fs.statSync(asideDir(w)).mode & 0o077, 0);
    assert.strictEqual(
      inSnapshot(browser.extensionSnapshotPath(w.ctx.configDir, 'alpha', 'chrome'), LOCAL),
      'alpha',
      'no account got it',
    );
  }
});

test('align(): a sign-in that cannot be kept anywhere is not replaced', async function () {
  const w = twoSaved({ jar: null });
  fs.rmSync(ownerFile(w));
  put(w, LOCAL, 'stranger');
  w.br.saveLeavingExtension = () => ({ saved: null, aside: null, reason: 'copy-failed' });
  const r = await align(w, 'beta');
  assert.strictEqual(r.extensions[0].extension, 'failed');
  assert.strictEqual(whose(w, LOCAL), 'stranger');
});

test('align(): cookies on the account already, the extension on another one: it moves too, or that is said', async function () {
  const w = world({ jar: 'alpha' });
  put(w, LOCAL, 'alpha');
  assert.ok(browser.snapshotExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run }).ok);
  put(w, LOCAL, 'beta');
  assert.ok(browser.snapshotExtension(w.ctx.configDir, 'beta', w.b, { run: w.run }).ok);
  w.running = true;
  const open = await align(w, 'alpha');
  assert.deepStrictEqual(open.already, ['Chrome']);
  assert.deepStrictEqual(open.extensions, [
    { browser: 'Chrome', extension: 'other-account', detail: 'browser-running' },
  ]);
  assert.strictEqual(whose(w, LOCAL), 'beta', 'nothing is written under an open browser');
  w.running = false;
  const closed = await align(w, 'alpha');
  assert.strictEqual(closed.extensions[0].extension, 'restored');
  assert.strictEqual(whose(w, LOCAL), 'alpha');
  assert.deepStrictEqual((await align(w, 'alpha')).extensions, [], 'and then there is nothing to say');
});

test('a restore cut before its first rename takes nothing from the profile, also not a sign-in made since', async function () {
  for (const since of [true, false]) {
    const w = twoSaved({ jar: null });
    for (const rel of [LOCAL, IDB]) fs.rmSync(path.join(w.profile, rel), { recursive: true });
    fs.writeFileSync(
      ownerFile(w),
      JSON.stringify({
        account: null,
        restoring: { from: { known: true, account: 'alpha' }, absent: [LOCAL, SYNC, IDB, BLOB], stores: [LOCAL, SYNC] },
      }),
    );
    put(w, LOCAL + '.keyflip-new', 'beta');
    put(w, SYNC + '.keyflip-new', 'beta');
    if (since) put(w, LOCAL, 'new-sign-in'); // the browser was opened in between
    fs.rmSync(browser.extensionSnapshotPath(w.ctx.configDir, 'beta', 'chrome'), { recursive: true });
    const r = await align(w, 'beta');
    assert.deepStrictEqual(r.extensions, since ? [{ browser: 'Chrome', extension: 'no-snapshot' }] : []);
    assert.strictEqual(whose(w, LOCAL), since ? 'new-sign-in' : null);
    assert.deepStrictEqual(leftovers(w), []);
    assert.deepStrictEqual(browser.extensionOwner(w.ctx.configDir, w.b), {
      known: true,
      account: since ? null : 'alpha',
    });
  }
});

test('switchExtension(): a cut restore is undone also when the account has nothing saved', function () {
  const w = twoSaved();
  fs.rmSync(browser.extensionSnapshotPath(w.ctx.configDir, 'beta', 'chrome'), { recursive: true });
  fs.writeFileSync(
    ownerFile(w),
    JSON.stringify({
      account: null,
      restoring: { from: { known: true, account: 'alpha' }, absent: [], stores: [LOCAL] },
    }),
  );
  fs.renameSync(path.join(w.profile, LOCAL), path.join(w.profile, LOCAL + '.keyflip-bak'));
  const r = browser.switchExtension(w.ctx.configDir, 'beta', w.b, { run: w.run });
  assert.deepStrictEqual(r, { extension: 'no-snapshot' });
  assert.strictEqual(whose(w, LOCAL), 'alpha');
});

test('browser sync (execute) moves the extension also when only the cookies are on the account already', async function () {
  const w = twoSaved({ jar: 'beta' });
  w.target = 'beta';
  const p = bp.plan(w.ctx, 'beta', { browser: w.br, run: w.run });
  const r = await bp.execute(w.ctx, 'beta', p, { browser: w.br, run: w.run, sleep: async () => {}, verifyWaitMs: 0 });
  assert.strictEqual(r.extensions[0].extension, 'restored');
  assert.strictEqual(whose(w, LOCAL), 'beta');
});

test('the dry run says what happens to the extension, as the switch then does it', async function () {
  const opts = (w) => ({ browser: w.br, run: w.run, restoresTabs: () => true });
  const dry = (w, name) => bs.preview(w.ctx, name, opts(w))[0];
  const lines = function (w, name) {
    const plan = switchplan.build(
      { target: name, surfaces: { cli: false, app: false, browser: true, only: true }, browsers: [dry(w, name)] },
      {},
    );
    return plan.writes.concat(plan.skips).filter((l) => /extension/.test(l));
  };

  const w = twoSaved();
  assert.deepStrictEqual(dry(w, 'beta'), { browser: 'Chrome', action: 'sync', quit: false, extension: 'moves' });
  assert.deepStrictEqual(lines(w, 'beta'), ['the Claude extension in Chrome → its saved sign-in for beta']);
  assert.strictEqual(whose(w, LOCAL), 'alpha', 'nothing is written');
  assert.strictEqual(dry(w, 'alpha').extension, undefined, 'it is on this account already');
  assert.strictEqual((await align(w, 'beta')).extensions[0].extension, 'restored');

  // The cookies are on alpha again, the extension is still on beta.
  w.jar = 'alpha';
  assert.strictEqual(dry(w, 'alpha').extension, 'moves');
  w.running = true;
  assert.strictEqual(dry(w, 'alpha').extension, 'other-account');
  assert.match(lines(w, 'alpha')[0], /on another account and stays there while the browser is open/);
  assert.strictEqual((await align(w, 'alpha')).extensions[0].extension, 'other-account');

  const none = world({ jar: 'alpha' });
  put(none, LOCAL, 'alpha');
  assert.strictEqual(dry(none, 'beta').extension, 'no-snapshot');
  assert.match(lines(none, 'beta')[0], /no saved sign-in .* stays as it is; .*keyflip browser capture beta/);
  assert.strictEqual((await align(none, 'beta')).extensions[0].extension, 'no-snapshot');
  assert.strictEqual(dry(world({ jar: 'alpha' }), 'beta').extension, undefined, 'no extension, no line');
});

// ---- the newest sign-in wins, and a cut save is not a missing one -----------------------------------

const org = (n) => ORG[n] || 'org-' + n;
// The extension's local store as the extension writes it: the account's id beside the sign-in.
function signIn(w, who, token, older) {
  put(w, LOCAL, (older || '') + org(who) + ':' + token);
}
function saved(w, name) {
  return inSnapshot(browser.extensionSnapshotPath(w.ctx.configDir, name, 'chrome'), LOCAL);
}

test('align(): back on the account the extension never left, its newer sign-in is not replaced by the saved one', async function () {
  const w = world({ jar: 'alpha' });
  signIn(w, 'alpha', 'first');
  assert.deepStrictEqual((await align(w, 'beta')).extensions, [{ browser: 'Chrome', extension: 'no-snapshot' }]);
  assert.strictEqual(saved(w, 'alpha'), 'org-alpha:first');
  signIn(w, 'alpha', 'renewed'); // used meanwhile: claude.ai has renewed it and refuses the first one
  const dry = bs.preview(w.ctx, 'alpha', { browser: w.br, run: w.run, restoresTabs: () => true })[0];
  assert.strictEqual(dry.extension, undefined, 'the dry run promises no saved sign-in');
  assert.deepStrictEqual((await align(w, 'alpha')).extensions, [{ browser: 'Chrome', extension: 'current' }]);
  assert.strictEqual(whose(w, LOCAL), 'org-alpha:renewed');
  assert.ok(!fs.existsSync(asideDir(w)));
  // Signed in as another account meanwhile: the saved one comes back, the other is kept aside.
  await align(w, 'beta');
  signIn(w, 'beta', 'by-hand', 'org-alpha:first '); // LevelDB keeps the older value for a while
  assert.deepStrictEqual((await align(w, 'alpha')).extensions, [
    { browser: 'Chrome', extension: 'restored', unsaved: true, aside: asideDir(w) },
  ]);
  assert.strictEqual(whose(w, LOCAL), 'org-alpha:renewed');
  assert.match(inSnapshot(asideDir(w), LOCAL), /org-beta:by-hand/);
});

test('align(): on to a third account, the newest sign-in is saved under the account the extension stayed on', async function () {
  const w = world({ jar: 'gamma' });
  const meta = { name: 'gamma', oauthAccount: { organizationUuid: 'org-gamma' } };
  fs.writeFileSync(path.join(w.ctx.configDir, 'gamma.json'), JSON.stringify(meta));
  signIn(w, 'gamma', 'g');
  assert.ok(browser.snapshotExtension(w.ctx.configDir, 'gamma', w.b, { run: w.run }).ok);
  w.jar = 'alpha';
  signIn(w, 'alpha', 'first');
  assert.ok(browser.snapshotExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run }).ok);
  await align(w, 'beta'); // nothing saved for beta
  signIn(w, 'alpha', 'renewed');
  assert.deepStrictEqual((await align(w, 'gamma')).extensions, [{ browser: 'Chrome', extension: 'restored' }]);
  assert.strictEqual(saved(w, 'alpha'), 'org-alpha:renewed');
  assert.strictEqual(whose(w, LOCAL), 'org-gamma:g');
});

test('align(): an extension that was signed out does not replace the saved sign-in', async function () {
  const w = world({ jar: 'alpha' });
  signIn(w, 'alpha', 'good');
  assert.ok(browser.snapshotExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run }).ok);
  put(w, LOCAL, 'nobody'); // removed and installed again
  await align(w, 'beta');
  assert.strictEqual(saved(w, 'alpha'), 'org-alpha:good');
  const back = await align(w, 'alpha');
  assert.strictEqual(back.extensions[0].extension, 'restored');
  assert.strictEqual(whose(w, LOCAL), 'org-alpha:good');
  // A person's capture says whose it is. That nobody is signed in is no sign-in, whoever says it.
  put(w, LOCAL, 'nobody');
  assert.deepStrictEqual(browser.snapshotExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run }), {
    ok: false,
    reason: 'signed-out',
    detail: 'it keeps no sign-in on the disk (nobody is signed in, or only the running browser knows it)',
  });
  assert.strictEqual(saved(w, 'alpha'), 'org-alpha:good');
});

test("align(): a sign-in that may be another person's is never saved over the copy of the account it stayed on", async function () {
  const uuid = (n) => [8, 4, 4, 4, 12].map((len) => n.repeat(len)).join('-');
  const row = (n, token) => 'accountUuid\x26"' + uuid(n) + '" ' + token + ' ';
  const account = (w, n, id, o) =>
    fs.writeFileSync(
      path.join(w.ctx.configDir, n + '.json'),
      JSON.stringify({ name: n, oauthAccount: { accountUuid: uuid(id), organizationUuid: o } }),
    );
  // What the extension held when alpha's copy was made, and after a sign-in by hand while the cookies were on beta.
  const cases = {
    'an account keyflip has not saved': [row('1', 'good'), row('1', 'good') + row('9', 'other')],
    'only the organization, which mate shares': ['org-alpha good', 'org-alpha other'],
    "an account whose old id is in alpha's copy too": [
      row('5', 'old') + row('1', 'good'),
      row('5', 'old') + row('1', 'good') + row('5', 'other'),
    ],
  };
  for (const why of Object.keys(cases)) {
    const w = world({ jar: 'alpha' });
    account(w, 'alpha', '1', 'org-alpha');
    account(w, 'mate', '5', 'org-alpha');
    account(w, 'gamma', '3', 'org-gamma');
    put(w, LOCAL, row('3', 'g'));
    assert.ok(browser.snapshotExtension(w.ctx.configDir, 'gamma', w.b, { run: w.run }).ok);
    put(w, LOCAL, cases[why][0]);
    assert.ok(browser.snapshotExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run }).ok);
    await align(w, 'beta'); // nothing saved for beta
    put(w, LOCAL, cases[why][1]);
    assert.strictEqual(browser.extensionStays(w.ctx.configDir, 'alpha', w.b, 'beta'), false, why);
    const r = (await align(w, 'gamma')).extensions[0];
    assert.strictEqual(saved(w, 'alpha'), cases[why][0], why);
    assert.deepStrictEqual([r.extension, r.unsaved, r.aside], ['restored', true, asideDir(w)], why);
    assert.strictEqual(inSnapshot(asideDir(w), LOCAL), cases[why][1], why);
  }
});

const uuid = (n) => [8, 4, 4, 4, 12].map((len) => n.repeat(len)).join('-');
const row = (n, token) => 'accountUuid\x26"' + uuid(n) + '" ' + token + ' ';
// alpha, mate and gamma with an account id each; gamma and alpha saved, the extension and its mark on alpha.
function known(o) {
  const w = world({ jar: 'alpha' });
  Object.entries({ alpha: '1', mate: '5', gamma: '3' }).forEach(([n, id]) =>
    fs.writeFileSync(
      path.join(w.ctx.configDir, n + '.json'),
      JSON.stringify({ name: n, oauthAccount: { accountUuid: uuid(id), organizationUuid: 'org-' + n } }),
    ),
  );
  put(w, LOCAL, row('3', 'g'));
  assert.ok(browser.snapshotExtension(w.ctx.configDir, 'gamma', w.b, { run: w.run }).ok);
  put(w, LOCAL, o.copy);
  assert.ok(browser.snapshotExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run }).ok);
  return w;
}
// A sorted table, older than the log. One that is `packed` cannot be understood.
const table = (w, name, text) =>
  put(w, LOCAL, whose(w, LOCAL) || '', [
    Object.assign({ name: name, text: text }, /packed/.test(text) ? { raw: text } : { ops: opsOf(text) }),
  ]);

test('align(): what the extension got since the last save decides, not how often an id is in it', async function () {
  const old = row('5', 'old') + row('1', 'good');
  const cases = {
    'the old id was cleared away and came back': (w) => put(w, LOCAL, row('1', 'good') + row('5', 'other')),
    'the same, in a sorted table': function (w) {
      put(w, LOCAL, '');
      table(w, '000005.ldb', old + row('9', 'other'));
    },
    'a sorted table that is packed': function (w) {
      put(w, LOCAL, old);
      table(w, '000005.ldb', 'packed: no text to be found');
    },
    'an id under another name of the key': (w) =>
      put(w, LOCAL, old + row('1', 'x').replace('accountUuid', 'memberUuid') + 'memberUuid\x26"' + uuid('9') + '" t'),
    'an id over the edge of two blocks of the log': function (w) {
      const text = old + 'x'.repeat(32768 - 'FAKE-state-of-'.length - old.length - 30) + 'accountUuid\x26"';
      const cut = 32768 - 'FAKE-state-of-'.length - text.length;
      put(w, LOCAL, text + uuid('9').slice(0, cut) + '\x00\x01\x02\x03\x04\x05\x06' + uuid('9').slice(cut) + '" t');
    },
  };
  for (const why of Object.keys(cases)) {
    for (const jar of ['beta', null]) {
      const w = known({ copy: old });
      await align(w, 'beta'); // nothing saved for beta: the extension stays on alpha
      w.jar = jar;
      cases[why](w);
      assert.strictEqual(browser.extensionStays(w.ctx.configDir, 'alpha', w.b, jar || ''), false, why);
      const r = (await align(w, 'gamma')).extensions[0];
      assert.strictEqual(saved(w, 'alpha'), old, why);
      assert.deepStrictEqual([r.extension, r.unsaved, r.aside], ['restored', true, asideDir(w)], why);
    }
  }
  // Nothing but alpha's own since: it stays, also with a table that was there when the copy was made.
  const w = known({ copy: old });
  table(w, '000005.ldb', row('5', 'old'));
  assert.ok(browser.snapshotExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run }).ok);
  await align(w, 'beta');
  put(w, LOCAL, old + row('1', 'renewed'));
  table(w, '000005.ldb', row('5', 'old'));
  assert.deepStrictEqual((await align(w, 'alpha')).extensions, [{ browser: 'Chrome', extension: 'current' }]);
  assert.match(whose(w, LOCAL), /renewed/);
});

test('extensionStays(): a saved copy that cannot be read proves nothing', function () {
  const w = known({ copy: row('1', 'good') });
  put(w, LOCAL, row('1', 'good') + row('1', 'renewed'));
  assert.strictEqual(browser.extensionStays(w.ctx.configDir, 'alpha', w.b, ''), true);
  const real = fs.readFileSync;
  fs.readFileSync = function (p, ...rest) {
    if (/\.ext.*000003\.log$/.test(String(p))) throw Object.assign(new Error('refused'), { code: 'EACCES' });
    return real(p, ...rest);
  };
  try {
    assert.strictEqual(browser.extensionStays(w.ctx.configDir, 'alpha', w.b, ''), false);
  } finally {
    fs.readFileSync = real;
  }
});

test('align(): an extension signed in by hand as somebody else is not saved under the account of the cookies', async function () {
  const good = row('1', 'good');
  for (const target of ['gamma', 'alpha']) {
    for (const who of ['5', '9']) {
      const w = known({ copy: good }); // cookies and mark on alpha
      put(w, LOCAL, good + row(who, 'by-hand'));
      const dry = bs.preview(w.ctx, target, { browser: w.br, run: w.run, restoresTabs: () => true })[0];
      assert.strictEqual(dry.extension, 'moves', 'the dry run says so');
      const r = (await align(w, target)).extensions[0];
      assert.strictEqual(saved(w, 'alpha'), good, target + who);
      assert.deepStrictEqual([r.extension, r.unsaved, r.aside], ['restored', true, asideDir(w)], target + who);
      assert.match(inSnapshot(asideDir(w), LOCAL), /by-hand/);
      assert.strictEqual(whose(w, LOCAL), target === 'alpha' ? good : row('3', 'g'));
    }
  }
  const open = known({ copy: good });
  put(open, LOCAL, good + row('5', 'by-hand'));
  open.running = true;
  assert.deepStrictEqual((await align(open, 'alpha')).extensions, [
    { browser: 'Chrome', extension: 'other-account', detail: 'browser-running' },
  ]);
  assert.match(whose(open, LOCAL), /by-hand/, 'nothing is written under an open browser');
  // Signed in as alpha again after that: alpha's.
  const w = known({ copy: good });
  put(w, LOCAL, good + row('5', 'by-hand') + row('1', 'again'));
  assert.deepStrictEqual((await align(w, 'gamma')).extensions, [{ browser: 'Chrome', extension: 'restored' }]);
  assert.match(saved(w, 'alpha'), /again/);
});

// A browser that was closed and opened again: LevelDB has sorted its log into a table and begun a new log.
function sorted(w, name, text, log) {
  put(w, LOCAL, log || '');
  table(w, name, text);
}
const beside = (w, name, slot) => browser.extensionSnapshotPath(w.ctx.configDir, name, 'chrome') + slot;
const inTable = function (dir, name) {
  const at = [LOCAL, LOCAL.replace(/[^A-Za-z0-9._-]/g, '_')].map((rel) => path.join(dir, rel, name));
  return tables.get(
    fs.readFileSync(
      at.find((f) => fs.existsSync(f)),
      'latin1',
    ),
  );
};
const autoSave = (w, name) => browser.snapshotExtension(w.ctx.configDir, name, w.b, { run: w.run, auto: 'jar' });

test('align(): a sign-in by hand that was sorted into a table takes the place of no good copy', async function () {
  const good = row('1', 'good');
  for (const target of ['gamma', 'beta', 'alpha']) {
    // The table names the other account, one that keyflip has saved or not: it is not alpha's.
    for (const who of ['5', '9']) {
      const w = known({ copy: good });
      sorted(w, '000005.ldb', good + row(who, 'by-hand'));
      const r = (await align(w, target)).extensions[0];
      assert.strictEqual(saved(w, 'alpha'), good, target + who);
      assert.match(inTable(target === 'beta' ? w.profile : asideDir(w), '000005.ldb'), /by-hand/);
      assert.strictEqual(r.extension, target === 'beta' ? 'no-snapshot' : 'restored', target + who);
    }
  }
  // A table that cannot be understood names nobody, so nothing is written, however often it is tried.
  const w = known({ copy: good });
  for (const name of ['000005.ldb', '000007.ldb']) {
    sorted(w, name, 'org-alpha packed');
    const r = autoSave(w, 'alpha');
    assert.deepStrictEqual([r.ok, r.reason], [false, 'unclear']);
    assert.match(r.detail, new RegExp('this cannot be read: .*' + name));
  }
  assert.strictEqual(saved(w, 'alpha'), good);
  // One that can be read and names alpha is alpha's own sign-in: it goes on, and nothing is left beside it to look at.
  sorted(w, '000009.ldb', good + row('1', 'renewed'));
  assert.deepStrictEqual(autoSave(w, 'alpha'), { ok: true, stores: [LOCAL] });
  assert.match(inTable(beside(w, 'alpha', ''), '000009.ldb'), /renewed/);
});

test('align(): alpha signed in again after the table was sorted is alpha', async function () {
  const w = known({ copy: row('1', 'good') });
  sorted(w, '000005.ldb', row('1', 'good') + row('5', 'by-hand'), row('1', 'again'));
  assert.strictEqual(autoSave(w, 'alpha').ok, true);
  assert.match(saved(w, 'alpha'), /again/);
});

test("align(): another account's id that the good copy has too says nothing when it turns up in a table", async function () {
  const good = row('5', 'old') + row('1', 'good');
  const w = known({ copy: good });
  sorted(w, '000005.ldb', good);
  assert.deepStrictEqual(autoSave(w, 'alpha'), { ok: true, stores: [LOCAL] });
});

test('snapshotExtension(): without an id of its own nothing says that it is the same sign-in, unless nothing changed', function () {
  // The organization that mate shares, or no id at all.
  for (const [first, next] of [
    ['org-alpha good', 'org-alpha other'],
    ['no id', 'nor here'],
  ]) {
    const w = known({ copy: first });
    const file = path.join(w.ctx.configDir, 'mate.json');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('org-mate', 'org-alpha'));
    assert.deepStrictEqual(autoSave(w, 'alpha'), { ok: true, stores: [LOCAL] });
    put(w, LOCAL, next);
    const r = autoSave(w, 'alpha');
    assert.deepStrictEqual([r.reason, r.detail], ['unclear', 'nothing in it says that it is that of alpha'], next);
    assert.strictEqual(saved(w, 'alpha'), first);
    // The person says so: it is saved, and what was there is kept.
    const mine = browser.snapshotExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run });
    assert.strictEqual(mine.kept, keptDirs(w, 'alpha').pop());
    assert.strictEqual(inSnapshot(mine.kept, LOCAL), first);
    assert.strictEqual(saved(w, 'alpha'), next);
  }
});

test('snapshotExtension(): the first automatic save files nobody else under the account of the cookies', function () {
  const first = function (fill) {
    const w = known({ copy: row('1', 'x') });
    fs.rmSync(beside(w, 'alpha', ''), { recursive: true });
    fs.rmSync(ownerFile(w));
    fill(w);
    const r = autoSave(w, 'alpha');
    return r.ok || r.reason;
  };
  assert.strictEqual(
    first((w) => put(w, LOCAL, row('5', 'mate'))),
    'other-account',
  );
  assert.strictEqual(
    first((w) => put(w, LOCAL, row('1', 'old') + row('5', 'mate'))),
    'other-account',
  );
  assert.strictEqual(
    first((w) => sorted(w, '000005.ldb', row('5', 'mate'))),
    'other-account',
  );
  assert.strictEqual(
    first((w) => put(w, LOCAL, row('5', 'old') + row('1', 'good'))),
    true,
  );
  assert.strictEqual(
    first((w) => sorted(w, '000005.ldb', row('5', 'old') + row('1', 'good'))),
    true,
  );
  assert.strictEqual(
    first((w) => put(w, LOCAL, 'no id')),
    'unclear',
  );
});

test('snapshotExtension(): a copy that cannot be read is not deleted by the save that takes its place', function () {
  const w = known({ copy: row('1', 'good') });
  const real = fs.readFileSync;
  const unread = function (fn) {
    fs.readFileSync = function (p, ...rest) {
      if (/alpha__chrome\.ext[/\\].*000003\.log$/.test(String(p)))
        throw Object.assign(new Error('no'), { code: 'EACCES' });
      return real(p, ...rest);
    };
    try {
      return fn();
    } finally {
      fs.readFileSync = real;
    }
  };
  put(w, LOCAL, row('1', 'good') + row('5', 'by-hand'));
  assert.strictEqual(unread(() => autoSave(w, 'alpha')).reason, 'other-account');
  put(w, LOCAL, row('1', 'good') + row('1', 'renewed'));
  const r = unread(() => autoSave(w, 'alpha'));
  assert.strictEqual(r.reason, 'unclear');
  assert.match(r.detail, /this cannot be read: .*alpha__chrome\.ext.*000003\.log \(EACCES\)/);
  const mine = unread(() => browser.snapshotExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run }));
  assert.strictEqual(mine.reason, 'copy-failed');
  assert.match(mine.detail, /alpha__chrome\.ext is there and cannot be read \(EACCES\)/);
  assert.strictEqual(saved(w, 'alpha'), row('1', 'good'));
});

test('snapshotExtension(): a save that fails, or is cut, at the last step leaves the copy that was there', function () {
  const good = row('1', 'good');
  const w = known({ copy: good });
  put(w, LOCAL, good + row('1', 'renewed'));
  const real = fs.renameSync;
  fs.renameSync = function (from, to) {
    if (/\.ext\.tmp-/.test(String(from))) throw Object.assign(new Error('no'), { code: 'EIO' });
    return real(from, to);
  };
  try {
    assert.strictEqual(autoSave(w, 'alpha').reason, 'copy-failed');
  } finally {
    fs.renameSync = real;
  }
  assert.strictEqual(saved(w, 'alpha'), good);
  // Cut between the two renames, and a newer one put there by hand: both are somebody's.
  fs.cpSync(beside(w, 'alpha', ''), beside(w, 'alpha', '.old'), { recursive: true });
  assert.strictEqual(autoSave(w, 'alpha').ok, true);
  assert.match(saved(w, 'alpha'), /renewed/);
  assert.ok(!fs.existsSync(beside(w, 'alpha', '.old')));
  assert.ok(keptDirs(w, 'alpha').some((d) => inSnapshot(d, LOCAL) === good));
});

// Every file that a save goes by, in each state in which it says nothing: it is gone, it is damaged, nobody may read it.
// `denied` is a file, or a folder with all that is in it; listOnly: a folder that cannot be listed.
function denying(denied, fn, listOnly) {
  const names = listOnly ? ['readdirSync'] : ['readFileSync', 'lstatSync', 'readdirSync', 'copyFileSync'];
  const real = names.map((n) => fs[n]);
  names.forEach(function (n, i) {
    fs[n] = function (p, ...rest) {
      if (denied && (listOnly ? p === denied : (String(p) + path.sep).startsWith(denied + path.sep)))
        throw Object.assign(new Error('no'), { code: 'EACCES' });
      return real[i](p, ...rest);
    };
  });
  const back = () => names.forEach((n, i) => (fs[n] = real[i]));
  let r;
  try {
    r = fn();
  } catch (e) {
    back();
    throw e;
  }
  return Promise.resolve(r).finally(back);
}
const STATES = {
  gone: (f) => fs.rmSync(f, { recursive: true }),
  empty: (f) => fs.writeFileSync(f, ''),
  half: (f) => fs.writeFileSync(f, fs.readFileSync(f, 'utf8').slice(0, 9)),
  denied: (f) => f,
};
const FILES = {
  "the account's record": (w) => path.join(w.ctx.configDir, 'alpha.json'),
  "another account's record": (w) => path.join(w.ctx.configDir, 'mate.json'),
  'the mark': (w) => ownerFile(w),
  "the copy's note": (w) => path.join(beside(w, 'alpha', ''), 'keyflip-ext.json'),
  "the copy's log": (w) => path.join(beside(w, 'alpha', ''), LOCAL, '000003.log'),
  "the copy's store": (w) => path.join(beside(w, 'alpha', ''), LOCAL),
  "the profile's table": (w) => path.join(w.profile, LOCAL, '000005.ldb'),
  "the profile's log": (w) => path.join(w.profile, LOCAL, '000003.log'),
  "the profile's store": (w) => path.join(w.profile, LOCAL),
  'the list of accounts': (w) => w.ctx.configDir,
};
// Where the good sign-in of alpha still is, by a name that says it is alpha's.
function goodCopies(w) {
  const found = (dir, mine) =>
    !fs.existsSync(dir)
      ? []
      : fs
          .readdirSync(dir, { recursive: true })
          .map(String)
          .filter((f) => mine.test(f) && fs.statSync(path.join(dir, f)).isFile())
          .filter((f) => fs.readFileSync(path.join(dir, f), 'latin1').includes('the-good-one'));
  return found(path.join(w.ctx.configDir, 'browser-sessions'), /^alpha__/).concat(
    found(path.join(w.ctx.configDir, savedlogin.ROOT), /^alpha\b/),
  );
}

test('no file that is gone, damaged or not to be read costs alpha its good copy', async function () {
  const good = row('1', 'the-good-one');
  const live = {
    unclear: (w) => sorted(w, '000005.ldb', 'org-alpha packed'),
    "another's": (w) => sorted(w, '000005.ldb', good + row('5', 'by-hand')),
    renewed: (w) => sorted(w, '000005.ldb', 'packed', good + row('1', 'renewed')),
    // named only by an organization that it shares with another account
    shared: function (w) {
      const mate = path.join(w.ctx.configDir, 'mate.json');
      fs.writeFileSync(mate, fs.readFileSync(mate, 'utf8').replace('org-mate', 'org-alpha'));
      put(w, LOCAL, 'org-alpha somebody');
    },
    // the ids are in a store that can be read, the sign-in is in one that cannot
    'two stores': function (w) {
      sorted(w, '000005.ldb', 'packed', good);
      put(w, IDB, row('1', 'id'));
    },
  };
  const doing = {
    save: (w) => autoSave(w, 'alpha'),
    leave: (w) => align(w, 'gamma'),
    stay: (w) => align(w, 'alpha'),
  };
  let tried = 0;
  for (const cut of [false, true])
    for (const [l, fill] of Object.entries(live))
      for (const [d, act] of Object.entries(doing))
        for (const [f, at] of Object.entries(FILES))
          for (const [s, make] of Object.entries(STATES)) {
            const w = known({ copy: good });
            const what = [f, s, l, d, cut ? 'after a cut save' : ''].join(', ');
            fill(w);
            const copy = beside(w, 'alpha', '');
            if (cut) {
              // A later save had its name already and the good copy had not found its place yet.
              fs.cpSync(copy, copy + '.old', { recursive: true });
              fs.rmSync(path.join(copy, LOCAL, '000003.log'));
              writeDb(path.join(copy, LOCAL), opsOf('org-alpha later'));
            }
            const file = at(w);
            if (!fs.existsSync(file)) continue;
            const folder = fs.statSync(file).isDirectory();
            if (folder && s !== 'denied' && (s !== 'gone' || file === w.ctx.configDir)) continue;
            const denied = s === 'denied' ? file : null;
            if (!denied) make(file);
            if (!goodCopies(w).length) continue; // the state itself took the good one away
            await denying(denied, () => act(w), file === w.ctx.configDir);
            tried++;
            assert.ok(goodCopies(w).length, what);
          }
  assert.ok(tried > 500, String(tried));
});

test('what cannot be read in the copy names nobody, and a table in a store without ids hides nobody', async function () {
  const both = row('5', 'old') + row('1', 'good');
  const w = known({ copy: both });
  sorted(w, '000005.ldb', both);
  const r = await denying(FILES["the copy's store"](w), () => autoSave(w, 'alpha'));
  assert.strictEqual(r.reason, 'unclear', "mate's id may be as old as the copy");
  // Only the organization is named: that is enough to leave the extension where it is, while every record can be read.
  const o = known({ copy: 'org-alpha first' });
  put(o, LOCAL, 'org-alpha first, then more');
  const stays = () => browser.extensionStays(o.ctx.configDir, 'alpha', o.b);
  assert.strictEqual(stays(), true);
  STATES.half(FILES["another account's record"](o));
  assert.strictEqual(stays(), false);
  // A store of the profile that may not be looked at is not one that the extension does not have.
  const u = known({ copy: row('1', 'good') });
  put(u, IDB, row('1', 'id'));
  const shut = await denying(FILES["the profile's store"](u), () => autoSave(u, 'alpha'));
  assert.strictEqual(shut.reason, 'unclear');
  assert.match(shut.detail, /this cannot be read: .* \(EACCES\)/);
  // The same for a store without ids: nobody can say what is in it.
  const v = known({ copy: row('1', 'good') });
  put(v, SYNC, 'settings');
  assert.ok(browser.snapshotExtension(v.ctx.configDir, 'alpha', v.b, { run: v.run }).ok);
  put(v, SYNC, 'settings', [{ name: '000007.ldb', raw: 'packed settings' }]);
  assert.strictEqual(autoSave(v, 'alpha').reason, 'unclear');
});

test('a copy whose note says nothing is kept by the save that takes its place, one that cannot be read stops it', async function () {
  const good = row('1', 'the-good-one');
  for (const [s, make] of Object.entries(STATES)) {
    const w = known({ copy: good });
    const note = FILES["the copy's note"](w);
    const denied = s === 'denied' ? note : null;
    if (!denied) make(note);
    const said = (text) => assert.ok(String(text).includes(denied ? path.dirname(note) : note), s + ': ' + text);
    const preview = () =>
      bs.preview(w.ctx, 'alpha', { browser: w.br, run: w.run, restoresTabs: () => true })[0].extension;
    await denying(denied, async function () {
      // On to gamma with a sign-in that nobody can name, and back: there is a copy of alpha, but nobody can say what is
      // in it. The extension stays, and is not alpha's now.
      put(w, LOCAL, '');
      table(w, '000005.ldb', 'org-alpha packed');
      const leave = (await align(w, 'gamma')).extensions[0];
      assert.deepStrictEqual([leave.extension, leave.unsaved, leave.aside], ['restored', true, asideDir(w)]);
      assert.strictEqual(preview(), 'unreadable');
      const back = (await align(w, 'alpha')).extensions[0];
      assert.strictEqual(back.extension, 'failed');
      said(back.detail);
      fs.rmSync(ownerFile(w));
      await align(w, 'alpha');
      assert.deepStrictEqual(browser.extensionOwner(w.ctx.configDir, w.b), { known: true, account: null });
      assert.strictEqual(whose(w, LOCAL), row('3', 'g'));
      assert.strictEqual(inSnapshotRaw(beside(w, 'alpha', '')), good);
    });
    // The person says whose sign-in it is.
    put(w, LOCAL, row('1', 'new'));
    const mine = await denying(denied, () => browser.snapshotExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run }));
    if (denied) {
      assert.strictEqual(mine.reason, 'copy-failed');
      said(mine.detail);
      assert.strictEqual(saved(w, 'alpha'), good);
    } else {
      assert.strictEqual(mine.ok, true, s);
      assert.strictEqual(saved(w, 'alpha'), row('1', 'new'));
      assert.strictEqual(inSnapshot(keptDirs(w, 'alpha').pop(), LOCAL), good);
    }
  }
});
const inSnapshotRaw = (dir) => textOf(path.join(dir, LOCAL));

test('CLI: a saved copy that cannot be read is named where it matters, with the way out', async function () {
  const w = known({ copy: row('1', 'good') });
  const note = FILES["the copy's note"](w);
  STATES.half(note);
  put(w, LOCAL, row('1', 'new'));
  const names = (text) => assert.ok(text.includes(note), text);
  const st = await runCli(w, ['browser', 'status', '--no-check']);
  assert.match(st, /alpha \/ Chrome: cannot be read: /);
  names(st);
  put(w, LOCAL, '');
  table(w, '000005.ldb', 'org-alpha packed');
  w.target = 'alpha';
  const stay = await runCli(w, ['alpha', '--only', 'browser']);
  assert.match(stay, /newest state could not be saved: this cannot be read: .*`keyflip browser capture alpha`/);
  w.target = 'gamma';
  const leave = await runCli(w, ['gamma', '--only', 'browser']);
  assert.match(leave, /could not be saved under its account: this cannot be read: /);
  w.target = 'alpha';
  const back = await runCli(w, ['alpha', '--only', 'browser']);
  assert.match(back, /could not be restored: its saved copy cannot be read/);
  names(back);
  const mine = await runCli(w, ['browser', 'capture', 'alpha']);
  assert.match(
    mine,
    /sign-in saved as 'alpha'.*\n.*that was saved before is kept in .*kept-logins.alpha.extension-chrome/,
  );
});

test('forgetAccount(): the copies beside a saved one go with it, those of nobody known stay', function () {
  const w = known({ copy: row('1', 'good') });
  const dir = path.join(w.ctx.configDir, 'browser-sessions');
  const all = ['', '.old', '.tmp-77'].map((x) => 'chrome.ext' + x);
  all.forEach((n) =>
    ['alpha__', '.replaced__'].forEach((who) => fs.mkdirSync(path.join(dir, who + n), { recursive: true })),
  );
  const stays = browser.forgetAccount(w.ctx.configDir, 'alpha');
  assert.deepStrictEqual(
    fs.readdirSync(dir).filter((n) => /^alpha__/.test(n)),
    [],
  );
  assert.strictEqual(stays.length, all.length);
});

test('a restore that was cut, and its mark is gone or damaged: both states stay until the person says', async function () {
  for (const [s, make] of Object.entries(STATES)) {
    const w = known({ copy: row('1', 'good') });
    fs.renameSync(path.join(w.profile, LOCAL), path.join(w.profile, LOCAL + '.keyflip-bak'));
    put(w, LOCAL, row('3', 'g'));
    const restoring = { from: { known: true, account: 'alpha' }, absent: [], stores: [LOCAL] };
    fs.writeFileSync(ownerFile(w), JSON.stringify({ account: null, restoring: restoring }));
    if (s !== 'denied') make(ownerFile(w));
    await denying(s === 'denied' ? ownerFile(w) : null, async function () {
      assert.strictEqual(autoSave(w, 'alpha').reason, 'copy-failed', s);
      const r = (await align(w, 'gamma')).extensions[0];
      assert.strictEqual(r.extension, 'failed', s);
    });
    assert.strictEqual(whose(w, LOCAL), row('3', 'g'), s);
    assert.strictEqual(whose(w, LOCAL + '.keyflip-bak'), row('1', 'good'), s);
  }
});

test('align(): the only copy of an unknown sign-in is not lost to the next one, nor to an empty extension', async function () {
  const good = row('1', 'good');
  const w = known({ copy: good });
  put(w, LOCAL, good + row('9', 'stranger'));
  await align(w, 'gamma');
  // Installed again, nobody signed in, and then another stranger: none takes the place of the one before.
  await align(w, 'alpha');
  put(w, LOCAL, 'nobody');
  const r = (await align(w, 'gamma')).extensions[0];
  assert.deepStrictEqual([r.extension, r.signedOut, r.aside], ['restored', true, asideDir(w)]);
  await align(w, 'alpha');
  put(w, LOCAL, good + row('8', 'second'));
  await align(w, 'gamma');
  const all = keptDirs(w, null).map((d) => inSnapshot(d, LOCAL));
  assert.deepStrictEqual(all, [good + row('9', 'stranger'), 'nobody', good + row('8', 'second')]);
  // The same one again is kept once.
  await align(w, 'alpha');
  put(w, LOCAL, good + row('8', 'second'));
  await align(w, 'gamma');
  assert.strictEqual(keptDirs(w, null).length, 3);
});

test('align(): a sign-out that only deletes, and an id under another key, are read from the store as they are', async function () {
  const good = row('1', 'good') + 'memberUuid\x26"' + uuid('1') + '" ';
  const live = {
    'the ids are not there (yet), the tokens are': [
      'unclear',
      [
        ['accountUuid', null],
        ['memberUuid', null],
      ],
    ],
    'a sign-out deletes the tokens and leaves the ids': ['signed-out', [['refreshToken', null]]],
    'somebody else under a key where alpha stood': ['other-account', [['memberUuid', '"' + uuid('9') + '"']]],
  };
  for (const [why, [reason, more]] of Object.entries(live)) {
    const w = known({ copy: good });
    const dir = path.join(w.profile, LOCAL);
    const first = opsOf(good).concat([['refreshToken', '"FAKE-RT"']]);
    writeDb(dir, first);
    assert.ok(browser.snapshotExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run }).ok);
    const copy = path.join(beside(w, 'alpha', ''), LOCAL, '000003.log');
    const was = fs.readFileSync(copy);
    // The old values are still in the file: the log only grows.
    writeDb(dir, first.concat(more));
    assert.ok(fs.readFileSync(path.join(dir, '000003.log')).subarray(0, was.length).equals(was));
    assert.strictEqual(autoSave(w, 'alpha').reason, reason, why);
    const r = (await align(w, 'gamma')).extensions[0];
    assert.deepStrictEqual([r.extension, r.unsaved, !!r.aside], ['restored', true, true], why);
    assert.ok(fs.readFileSync(copy).equals(was), why);
  }
});

test('align(): what a sign-out leaves behind is not the sign-in, however often it is saved', async function () {
  const good = [
    ['accountUuid', JSON.stringify(uuid('1'))],
    ['accessToken', '"FAKE-AT"'],
    ['refreshToken', '"FAKE-RT"'],
    ['sessionTabs', '{"tabs":[1,2]}'],
    ['oauthState', '"FAKE-state"'],
  ];
  const nested = (o) => [['auth', JSON.stringify({ account: uuid('1'), tokens: o })]];
  const gone = [
    ['accessToken', null],
    ['refreshToken', null],
  ];
  const left = {
    'the tokens are deleted, the id and a session stay': [good, gone, 'signed-out'],
    'the tokens are empty': [good, gone.map(([k]) => [k, '""']), 'signed-out'],
    'the tokens are null': [good, gone.map(([k]) => [k, 'null']), 'signed-out'],
    'the refresh token alone is deleted': [good, gone.slice(1), 'unclear'],
    'the tokens in a record are empty': [nested({ access: 'FAKE-AT' }), nested({ access: '' }), 'signed-out'],
    'the record has no tokens': [nested({ access: 'FAKE-AT' }), nested({}), 'signed-out'],
  };
  for (const [why, [first, then, reason]] of Object.entries(left)) {
    const w = known({ copy: row('1', 'before') });
    const dir = path.join(w.profile, LOCAL);
    const copy = path.join(beside(w, 'alpha', ''), LOCAL, '000003.log');
    fs.rmSync(dir, { recursive: true });
    writeDb(dir, first);
    assert.ok(browser.snapshotExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run }).ok, why);
    const was = fs.readFileSync(copy);
    // `keyflip alpha`, four times: more often than copies of one sign-in are kept.
    for (let i = 0; i < 4; i++) {
      writeDb(dir, first.concat(then, [['lastSeen', String(i)]]));
      assert.strictEqual(autoSave(w, 'alpha').reason, reason, why);
      assert.ok(fs.readFileSync(copy).equals(was), why);
    }
    assert.strictEqual(browser.extensionStays(w.ctx.configDir, 'alpha', w.b), false, why);
    // What only passes by when somebody signs in is no part of it.
    writeDb(
      dir,
      first.concat([
        ['oauthState', null],
        ['lastSeen', '9'],
      ]),
    );
    if (first === good) assert.strictEqual(autoSave(w, 'alpha').ok, true, why);
  }
});

test('align(): saved again and again with nothing new, no older copy is pushed out', async function () {
  const w = known({ copy: row('1', 'first') });
  put(w, LOCAL, row('1', 'second'));
  assert.ok(autoSave(w, 'alpha').ok);
  const before = keptDirs(w, 'alpha');
  assert.strictEqual(before.length, 1);
  for (let i = 0; i < 6; i++) {
    await align(w, i % 2 ? 'alpha' : 'gamma');
    assert.strictEqual(autoSave(w, i % 2 ? 'alpha' : 'gamma').ok, true);
  }
  assert.deepStrictEqual(keptDirs(w, 'alpha'), before);
  assert.deepStrictEqual(keptDirs(w, 'gamma'), []);
});

test('snapshotExtension(): an id that others can share does not make a copy one that may be cleared away', function () {
  const w = known({ copy: 'org-alpha first' });
  // The record of alpha says no more than that.
  const record = { name: 'alpha', oauthAccount: { organizationUuid: 'org-alpha' } };
  fs.writeFileSync(path.join(w.ctx.configDir, 'alpha.json'), JSON.stringify(record));
  for (let i = 0; i < 6; i++) {
    put(w, LOCAL, 'org-alpha renewed ' + i);
    assert.strictEqual(autoSave(w, 'alpha').ok, true);
  }
  assert.strictEqual(keptDirs(w, 'alpha').length, 6);
});

// One read that fails once, at any place of the switch: the next one answers. Nothing is replaced that is nowhere else.
test('align(): a single failed read never costs a sign-in its only copy', async function () {
  const good = row('1', 'good');
  const live = {
    'somebody keyflip does not know': row('9', 'stranger'),
    'alpha, renewed': good + row('1', 'renewed'),
    'nobody can say who': 'no id',
    'alpha, signed out, its id stayed behind': row('1', ''),
  };
  const reads = ['readFileSync', 'readdirSync', 'lstatSync', 'statSync', 'existsSync'];
  const real = {};
  reads.forEach((m) => (real[m] = fs[m]));
  let tried = 0;
  for (const target of ['gamma', 'alpha', 'beta'])
    for (const [who, text] of Object.entries(live))
      for (const jar of ['alpha', null])
        for (let at = 1, hit = true; hit; at++) {
          const w = known({ copy: good });
          put(w, LOCAL, text);
          w.jar = jar;
          let n = 0;
          let what = '';
          hit = false;
          reads.forEach(function (m) {
            fs[m] = function (p, ...rest) {
              const mine = [w.profile, path.join(w.ctx.configDir, 'browser-sessions'), w.ctx.configDir + path.sep];
              if (mine.some((d) => String(p).startsWith(d)) && ++n === at) {
                hit = true;
                what = [target, who, jar, at, m, String(p).replace(w.ctx.home, '')].join(', ');
                if (m === 'existsSync') return false;
                throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
              }
              return real[m].call(fs, p, ...rest);
            };
          });
          let r;
          try {
            r = await align(w, target);
          } finally {
            reads.forEach((m) => (fs[m] = real[m]));
          }
          tried++;
          const places = [w.profile, w.ctx.configDir].flatMap((d) =>
            fs
              .readdirSync(d, { recursive: true })
              .filter((f) => path.basename(String(f)) === '000003.log')
              .map((f) => texts.get(fs.readFileSync(path.join(d, String(f)), 'latin1'))),
          );
          for (const t of [text, good, row('3', 'g')]) {
            if (t === good && text.startsWith(good)) continue; // renewed: only the newest counts
            assert.ok(places.includes(t), 'lost: ' + t + ' - ' + what + ' ' + JSON.stringify(r.extensions));
          }
          assert.ok([good, live['alpha, renewed']].includes(saved(w, 'alpha')), what);
          assert.strictEqual(saved(w, 'gamma'), row('3', 'g'), what);
          fs.rmSync(w.ctx.home, { recursive: true, force: true });
        }
  assert.ok(tried > 300, String(tried));
});

// ---- signed in is only what has login keys ---------------------------------------------------------

const ID_ONLY = ['accountUuid', JSON.stringify(uuid('1'))];
const wide = (s) => Buffer.from(s, 'utf16le');
// A name as IndexedDB writes it: four numbers that say where it belongs, the kind, the length, two bytes a character.
const idbKey = (place, kind, s) => Buffer.concat([Buffer.from([...place, kind, s.length]), wide(s).swap16()]);
const idbText = (s) => Buffer.concat([Buffer.from([1, 0xff, 0x0f, 0x22, s.length]), Buffer.from(s)]);
const idbRecord = Buffer.from('\x01\xff\x0fo"\x0crefreshToken"\x07FAKE-RT{\x01', 'latin1');
// The extension with these stores ({ rel: ops }) and nothing else, and no saved copy or mark of alpha.
function firstUse(stores) {
  const w = known({ copy: row('1', 'x') });
  fs.rmSync(beside(w, 'alpha', ''), { recursive: true });
  fs.rmSync(ownerFile(w));
  fs.rmSync(path.join(w.profile, LOCAL), { recursive: true });
  Object.entries(stores).forEach(([rel, ops]) => writeDb(path.join(w.profile, rel), ops));
  return w;
}
const MEMORY_ONLY = [
  ID_ONLY,
  ['tokenOrg', JSON.stringify({ hybrid: false, uuid: 'org-alpha' })],
  ['tokenOrgUuid', '"org-alpha"'],
  ['tokenScope', '"user:profile user:inference"'],
  ['oauthOrgSwitch', 'true'],
  ['tokenHandOffAt', '1790000000000'],
];
const byPerson = (w) => browser.snapshotExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run });

test('snapshotExtension(): an extension without login keys is not saved, also not the first time or by the person', function () {
  const whose1 = JSON.stringify({ accountUuid: uuid('1'), emailAddress: 'a@example.com' });
  const words = {
    unclear: /^nobody can say whether .* is understood$/,
    'signed-out': /^it keeps no sign-in on the disk \(/,
  };
  const cases = {
    'the id alone': ['signed-out', { [LOCAL]: [ID_ONLY] }],
    // The names that extension 1.0.124 has on the disk while the tokens are in the browser's memory.
    'what is known about the tokens, without them': ['signed-out', { [LOCAL]: MEMORY_ONLY }],
    'the token for the disk, given back': [
      'signed-out',
      { [LOCAL]: MEMORY_ONLY.concat([['diskRefreshToken', JSON.stringify({ accountUuid: uuid('1') })]]) },
    ],
    'an empty token': ['signed-out', { [LOCAL]: [ID_ONLY, ['refreshToken', '""']] }],
    'whose it was, under a name with oauth in it': ['signed-out', { [LOCAL]: [ID_ONLY, ['oauthAccount', whose1]] }],
    'what comes and goes': [
      'signed-out',
      { [LOCAL]: [ID_ONLY, ['tokenExpiry', '"soon"'], ['oauthState', '"FAKE"'], ['sessionTabs', '{"tabs":["1"]}']] },
    ],
    'an empty text in IndexedDB': [
      'signed-out',
      { [IDB]: [ID_ONLY, [idbKey([0, 1, 1, 1], 1, 'refreshToken'), idbText('')]] },
    ],
    'a table of IndexedDB that is called tokens': [
      'signed-out',
      { [LOCAL]: [ID_ONLY], [IDB]: [[idbKey([0, 1, 0, 0], 200, 'tokens'), '!']] },
    ],
    'a value that is not understood': ['unclear', { [LOCAL]: [ID_ONLY], [IDB]: [[wide('auth'), idbRecord]] }],
    'bytes that are no text': ['unclear', { [LOCAL]: [ID_ONLY, ['auth', Buffer.from([0xff, 0xfe, 0xfd])]] }],
    'the same under the name of a login key': ['unclear', { [IDB]: [ID_ONLY, [wide('refreshToken'), idbRecord]] }],
    'text that speaks of a login key': ['unclear', { [LOCAL]: [ID_ONLY, ['saved', 'refreshToken=FAKE-RT']] }],
  };
  for (const [why, [reason, stores]] of Object.entries(cases))
    for (const save of [(w) => autoSave(w, 'alpha'), byPerson]) {
      const w = firstUse(stores);
      const r = save(w);
      assert.deepStrictEqual([r.ok, r.reason], [false, reason], why);
      assert.match(r.detail, words[reason], why);
      assert.ok(!fs.existsSync(beside(w, 'alpha', '')), why);
    }
});

test('snapshotExtension(): login keys are seen as IndexedDB writes them, and inside lists and texts', function () {
  const wideId = (n) => [wide('accountUuid'), wide(JSON.stringify(uuid(n)))];
  const again = JSON.stringify(JSON.stringify({ accessToken: 'FAKE-AT' }));
  const cases = {
    'names and values with two bytes': [wideId('1'), [wide('refreshToken'), wide('"FAKE-RT"')]],
    'a value that is no JSON': [wideId('1'), [wide('accessToken'), 'FAKE-AT']],
    'as IndexedDB stores a text': [ID_ONLY, [idbKey([0, 1, 1, 1], 1, 'refreshToken'), idbText('FAKE-RT')]],
    'the token for the disk': MEMORY_ONLY.concat([
      ['diskRefreshToken', JSON.stringify({ refreshToken: 'FAKE-RT', accountUuid: uuid('1') })],
    ]),
    'in a list': [ID_ONLY, ['logins', JSON.stringify([{ refreshToken: 'FAKE-RT' }])]],
    'in a text that is JSON again': [ID_ONLY, ['persisted', again]],
  };
  for (const [why, ops] of Object.entries(cases))
    assert.deepStrictEqual(autoSave(firstUse({ [IDB]: ops }), 'alpha'), { ok: true, stores: [IDB] }, why);
  // Whose it is counts there too.
  const other = firstUse({ [IDB]: [wideId('9'), [wide('refreshToken'), 'FAKE']] });
  assert.strictEqual(autoSave(other, 'alpha').reason, 'other-account');
});

// The read number `at` under the home folder fails, that one only. -> { r, hit }
function oneUnread(w, at, fn) {
  const names = ['readFileSync', 'readdirSync', 'lstatSync', 'statSync'];
  const real = names.map((n) => fs[n]);
  const out = { r: null, hit: '' };
  let n = 0;
  names.forEach(function (m, i) {
    fs[m] = function (p, ...rest) {
      if ([w.ctx.home, w.ctx.configDir].some((d) => String(p).startsWith(d)) && ++n === at) {
        out.hit = m + ' ' + p;
        throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
      }
      return real[i].call(fs, p, ...rest);
    };
  });
  try {
    out.r = fn();
  } finally {
    names.forEach((m, i) => (fs[m] = real[i]));
  }
  return out;
}

test('snapshotExtension(): no single failed read lets a store without a login take the place of the good copy', function () {
  const good = row('1', 'good');
  const live = {
    'signed out': (w) => put(w, LOCAL, row('1', '')),
    'not understood': (w) => writeDb(path.join(w.profile, LOCAL), [ID_ONLY, ['auth', idbRecord]]),
    renewed: (w) => put(w, LOCAL, row('1', 'renewed')),
  };
  for (const [who, fill] of Object.entries(live))
    for (const save of [(w) => autoSave(w, 'alpha'), byPerson])
      for (let at = 1, hit = 'first'; hit; at++) {
        const w = known({ copy: good });
        fill(w);
        const one = oneUnread(w, at, () => save(w));
        hit = one.hit;
        const what = [who, at, hit, JSON.stringify(one.r)].join(', ');
        if (!one.r.ok) assert.ok(one.r.detail, 'said why: ' + what);
        if (who === 'renewed') {
          const all = keptDirs(w, 'alpha').map((d) => inSnapshot(d, LOCAL));
          assert.ok(all.concat(saved(w, 'alpha')).includes(good), what);
        } else {
          assert.strictEqual(one.r.ok, false, what);
          assert.strictEqual(saved(w, 'alpha'), good, what);
          assert.deepStrictEqual(keptDirs(w, 'alpha'), [], what);
        }
        fs.rmSync(w.ctx.home, { recursive: true, force: true });
      }
});

test('align(): login keys without an id yet are no sign-out: nothing is saved and nothing takes their place', async function () {
  const good = row('1', 'good');
  const w = known({ copy: good });
  const dir = path.join(w.profile, LOCAL);
  writeDb(dir, [['refreshToken', '"FAKE-new"']]);
  const was = fs.readFileSync(path.join(dir, '000003.log'));
  const detail = 'nothing in it says that it is that of alpha';
  assert.deepStrictEqual(autoSave(w, 'alpha'), { ok: false, reason: 'unclear', detail: detail });
  assert.deepStrictEqual((await align(w, 'alpha')).extensions, [
    { browser: 'Chrome', extension: 'not-saved', detail: detail },
  ]);
  assert.ok(fs.readFileSync(path.join(dir, '000003.log')).equals(was));
  assert.strictEqual(saved(w, 'alpha'), good);
});

test("snapshotExtension(): another account's record that cannot be read once does not make a shared id alpha's own", function () {
  for (let at = 1; at <= 2; at++) {
    const w = known({ copy: 'org-alpha first' });
    const mate = path.join(w.ctx.configDir, 'mate.json');
    fs.writeFileSync(mate, fs.readFileSync(mate, 'utf8').replace('org-mate', 'org-alpha'));
    put(w, LOCAL, 'org-alpha other');
    const real = fs.readFileSync;
    let n = 0;
    fs.readFileSync = function (p, ...rest) {
      if (p === mate && ++n === at) throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' });
      return real.call(fs, p, ...rest);
    };
    try {
      assert.strictEqual(autoSave(w, 'alpha').reason, 'unclear', String(at));
    } finally {
      fs.readFileSync = real;
    }
    assert.strictEqual(saved(w, 'alpha'), 'org-alpha first');
  }
});

test('align(): signed in by hand as alpha while the mark says somebody else: alpha gets the new sign-in', async function () {
  const text = row('3', 'g') + row('1', 'by-hand');
  const make = function (jar, mark) {
    const w = known({ copy: row('1', 'good') });
    fs.writeFileSync(ownerFile(w), JSON.stringify({ account: mark }));
    w.jar = jar;
    put(w, LOCAL, text);
    return w;
  };
  const alphas = function (w) {
    assert.strictEqual(saved(w, 'alpha'), text);
    assert.deepStrictEqual(keptDirs(w, null), [], 'nobody unknown');
  };
  for (const mark of ['gamma', 'beta', null]) {
    const w = make('beta', mark);
    assert.deepStrictEqual((await align(w, 'alpha')).extensions, [{ browser: 'Chrome', extension: 'current' }]);
    assert.strictEqual(whose(w, LOCAL), text, 'the older copy does not take its place');
    assert.deepStrictEqual(browser.extensionOwner(w.ctx.configDir, w.b), { known: true, account: 'alpha' });
    alphas(w);
  }
  const on = make('beta', 'beta');
  assert.deepStrictEqual((await align(on, 'gamma')).extensions, [{ browser: 'Chrome', extension: 'restored' }]);
  assert.strictEqual(whose(on, LOCAL), row('3', 'g'));
  alphas(on);
  // The cookies are on alpha too: there is nothing to move, with the browser open or closed.
  const w = make('alpha', 'gamma');
  const dry = () => bs.preview(w.ctx, 'alpha', { browser: w.br, run: w.run, restoresTabs: () => true })[0].extension;
  w.running = true;
  assert.strictEqual(dry(), undefined);
  assert.deepStrictEqual((await align(w, 'alpha')).extensions, []);
  w.running = false;
  assert.deepStrictEqual((await align(w, 'alpha')).extensions, []);
  alphas(w);
});

test('a login made after a cut restore is kept aside before the older state gets its place back', function () {
  const good = row('1', 'good');
  const cut = function () {
    const w = known({ copy: good });
    const restoring = { from: { known: true, account: 'alpha' }, absent: [SYNC, IDB, BLOB], stores: [LOCAL] };
    fs.writeFileSync(ownerFile(w), JSON.stringify({ account: null, restoring: restoring }));
    fs.renameSync(path.join(w.profile, LOCAL), path.join(w.profile, LOCAL + '.keyflip-bak'));
    put(w, LOCAL, row('9', 'since'));
    put(w, SYNC, row('8', 'since')); // there was no such store when the restore began
    return w;
  };
  const w = cut();
  assert.strictEqual(autoSave(w, 'alpha').ok, true);
  assert.deepStrictEqual([whose(w, LOCAL), whose(w, SYNC)], [good, null]);
  assert.strictEqual(inSnapshot(asideDir(w), LOCAL), row('9', 'since'));
  assert.strictEqual(inSnapshot(asideDir(w), SYNC), row('8', 'since'));
  // No room for that copy, or a mark that cannot be read just now: everything stays as it is.
  const stays = function (x, r, said) {
    assert.strictEqual(r.reason, 'copy-failed');
    assert.match(r.detail, said);
    assert.deepStrictEqual([whose(x, LOCAL), whose(x, SYNC)], [row('9', 'since'), row('8', 'since')]);
    assert.strictEqual(whose(x, LOCAL + '.keyflip-bak'), good);
  };
  const full = cut();
  const real = fs.writeFileSync;
  fs.writeFileSync = function (p, ...rest) {
    if (String(p).includes(savedlogin.ROOT)) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    return real.call(fs, p, ...rest);
  };
  let r;
  try {
    r = autoSave(full, 'alpha');
  } finally {
    fs.writeFileSync = real;
  }
  stays(full, r, /could not be copied to .*ENOSPC/);
  const shut = cut();
  const read = fs.readFileSync;
  // The first look at the mark is the one that decides here.
  fs.readFileSync = function (p, ...rest) {
    if (p !== ownerFile(shut)) return read.call(fs, p, ...rest);
    fs.readFileSync = read;
    throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' });
  };
  try {
    r = autoSave(shut, 'alpha');
  } finally {
    fs.readFileSync = read;
  }
  stays(shut, r, /its mark cannot be read: EMFILE/);
});

test('align(): an extension folder with nothing in it is no sign-in that could not be kept', async function () {
  for (const jar of ['alpha', null])
    for (const files of [[], ['LOCK', 'LOG']]) {
      const w = known({ copy: row('1', 'good') });
      w.jar = jar;
      const dir = path.join(w.profile, LOCAL);
      fs.rmSync(dir, { recursive: true });
      fs.mkdirSync(dir);
      files.forEach((n) => fs.writeFileSync(path.join(dir, n), ''));
      assert.deepStrictEqual((await align(w, 'gamma')).extensions, [{ browser: 'Chrome', extension: 'restored' }]);
      assert.strictEqual(whose(w, LOCAL), row('3', 'g'));
      assert.strictEqual(saved(w, 'alpha'), row('1', 'good'));
    }
});

test('snapshotExtension(): a store that is too large, or holds only unknown files, is not known', function () {
  const w = known({ copy: row('1', 'good') });
  const blob = path.join(w.profile, BLOB, '1');
  fs.mkdirSync(path.dirname(blob), { recursive: true });
  fs.writeFileSync(blob, '');
  fs.truncateSync(blob, (64 << 20) + 1); // takes no room on the disk
  put(w, LOCAL, row('1', 'renewed'));
  const large = autoSave(w, 'alpha');
  assert.strictEqual(large.reason, 'unclear');
  assert.match(large.detail, /^this cannot be read: .*\.blob.* \(too large\)$/);
  assert.strictEqual(saved(w, 'alpha'), row('1', 'good'));
  const v = known({ copy: row('1', 'good') });
  const dir = path.join(v.profile, LOCAL);
  fs.rmSync(dir, { recursive: true });
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'data.bin'), 'FAKE');
  for (const r of [autoSave(v, 'alpha'), byPerson(v)]) {
    assert.strictEqual(r.reason, 'unclear');
    assert.match(r.detail, /data\.bin \(not known\)$/);
  }
  assert.strictEqual(saved(v, 'alpha'), row('1', 'good'));
});

test('CLI: a signed-out extension is not reported as saved, and no saved sign-in is promised where there is none', async function () {
  const w = known({ copy: row('1', 'good') });
  fs.rmSync(beside(w, 'alpha', ''), { recursive: true });
  put(w, LOCAL, row('1', ''));
  const text = await runCli(w, ['browser', 'capture', 'alpha']);
  assert.match(text, /extension state not saved: it keeps no sign-in on the disk/);
  assert.doesNotMatch(text, /sign-in saved as/);
  assert.strictEqual(browser.extensionSnapshotInfo(w.ctx.configDir, 'alpha', w.b), null);
  w.running = true;
  w.target = 'alpha';
  const dry = bs.preview(w.ctx, 'alpha', { browser: w.br, run: w.run, restoresTabs: () => true })[0];
  assert.strictEqual(dry.extension, 'no-snapshot');
  assert.deepStrictEqual((await align(w, 'alpha')).extensions, [{ browser: 'Chrome', extension: 'no-snapshot' }]);
});

test('snapshotExtension(): a copy that a person made and that does not name alpha is never cleared away', function () {
  const w = known({ copy: 'a sign-in without an id' });
  for (let i = 0; i < 6; i++) {
    put(w, LOCAL, row('1', 'renewed ' + i));
    const r = autoSave(w, 'alpha');
    assert.deepStrictEqual([r.ok, !!r.kept], [true, i === 0]);
  }
  const all = keptDirs(w, 'alpha').map((d) => inSnapshot(d, LOCAL));
  assert.strictEqual(all[0], 'a sign-in without an id');
  assert.strictEqual(all.length, 1 + savedlogin.KEEP_RENEWED);
});

test('forgetAccount(): what a finished restore left does not stop every later switch', async function () {
  const w = known({ copy: row('1', 'good') });
  await align(w, 'gamma');
  put(w, LOCAL + '.keyflip-bak', row('1', 'left over')); // the browser held a file open when it was to be cleared
  browser.forgetAccount(w.ctx.configDir, 'gamma');
  assert.strictEqual((await align(w, 'alpha')).extensions[0].extension, 'restored');
  assert.deepStrictEqual(leftovers(w), []);
});

test('align(): cookies on the account already, its extension signed out: the saved sign-in comes back, or that is said', async function () {
  const w = known({ copy: row('1', 'good') });
  put(w, LOCAL, 'nobody');
  const dry = () => bs.preview(w.ctx, 'alpha', { browser: w.br, run: w.run, restoresTabs: () => true })[0].extension;
  w.running = true;
  assert.strictEqual(dry(), 'signed-out');
  assert.deepStrictEqual((await align(w, 'alpha')).extensions, [
    { browser: 'Chrome', extension: 'signed-out', detail: 'browser-running' },
  ]);
  assert.strictEqual(whose(w, LOCAL), 'nobody');
  w.running = false;
  assert.strictEqual(dry(), 'moves');
  const r = (await align(w, 'alpha')).extensions[0];
  assert.deepStrictEqual([r.extension, r.signedOut, r.aside], ['restored', true, asideDir(w)]);
  assert.strictEqual(whose(w, LOCAL), row('1', 'good'));
  assert.strictEqual(dry(), undefined);
});

test('align(): a sign-in that could not be saved under the account it stayed on is said', async function () {
  const w = known({ copy: row('1', 'good') });
  await align(w, 'beta'); // nothing saved for beta: the extension stays on alpha
  put(w, LOCAL, row('1', 'good') + row('1', 'renewed'));
  fs.rmSync(beside(w, 'gamma', ''), { recursive: true });
  const real = fs.copyFileSync;
  fs.copyFileSync = () => {
    throw Object.assign(new Error('full'), { code: 'ENOSPC' });
  };
  try {
    assert.deepStrictEqual((await align(w, 'gamma')).extensions, [
      { browser: 'Chrome', extension: 'no-snapshot', detail: LOCAL + ' (ENOSPC)' },
    ]);
  } finally {
    fs.copyFileSync = real;
  }
});

test('align(): stores that cannot be read are not taken for a signed-out extension', async function () {
  const w = world({ jar: 'alpha' });
  signIn(w, 'alpha', 'good');
  assert.ok(browser.snapshotExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run }).ok);
  signIn(w, 'alpha', 'renewed');
  const real = { readFileSync: fs.readFileSync, copyFileSync: fs.copyFileSync };
  Object.keys(real).forEach(function (fn) {
    fs[fn] = function (p, ...rest) {
      if (String(p).startsWith(w.profile)) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
      return real[fn](p, ...rest);
    };
  });
  let ext;
  try {
    ext = (await align(w, 'beta')).extensions;
  } finally {
    Object.assign(fs, real);
  }
  assert.strictEqual(ext[0].extension, 'no-snapshot');
  assert.match(ext[0].detail, /^this cannot be read: .* \(EBUSY\)$/);
});

test('a save cut between its two renames: the copy is still found, and the unfinished one is cleared', function () {
  const w = world({});
  put(w, LOCAL, 'alpha');
  assert.ok(browser.snapshotExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run }).ok);
  const dir = browser.extensionSnapshotPath(w.ctx.configDir, 'alpha', 'chrome');
  fs.renameSync(dir, dir + '.old');
  fs.cpSync(dir + '.old', dir + '.tmp-99999999', { recursive: true }); // no process has this id
  put(w, LOCAL, 'beta');
  assert.ok(browser.extensionSnapshotInfo(w.ctx.configDir, 'alpha', w.b), 'not "no saved sign-in"');
  assert.strictEqual(browser.restoreExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run }).ok, true);
  assert.strictEqual(whose(w, LOCAL), 'alpha');
  // The next save fails (a full disk): the only copy is still there.
  const real = fs.copyFileSync;
  fs.copyFileSync = () => {
    throw Object.assign(new Error('full'), { code: 'ENOSPC' });
  };
  try {
    const r = browser.snapshotExtension(w.ctx.configDir, 'alpha', w.b, { run: w.run });
    assert.strictEqual(r.reason, 'copy-failed');
  } finally {
    fs.copyFileSync = real;
  }
  assert.strictEqual(
    textOf(
      path.join(
        [dir, dir + '.old'].find((d) => fs.existsSync(d)),
        LOCAL,
      ),
    ),
    'alpha',
  );
  assert.ok(!fs.readdirSync(path.dirname(dir)).some((f) => /\.tmp-/.test(f)), 'no copy of a sign-in is left over');
});

test('CLI switch: a sign-in that could not be saved is named before the person signs in over it', async function () {
  const w = world({ jar: 'alpha' });
  put(w, LOCAL, 'alpha');
  w.target = 'beta';
  const real = fs.copyFileSync;
  fs.copyFileSync = function (a, z) {
    if (String(a).includes('Extension Settings')) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    return real(a, z);
  };
  let text;
  try {
    text = await runCli(w, ['beta', '--only', 'browser']);
  } finally {
    fs.copyFileSync = real;
  }
  assert.match(text, /the sign-in it holds now could not be saved: Local Extension Settings\/\w+ \(ENOSPC\)/);
  assert.match(text, /no saved extension sign-in/);
});

test('CLI switch: says what to do when claude.ai has ended the sign-in that came back', async function () {
  const w = twoSaved();
  w.target = 'beta';
  assert.match(
    await runCli(w, ['beta', '--only', 'browser']),
    /if its panel asks for a sign-in, claude\.ai has ended this one: sign in .*`keyflip browser capture beta`/,
  );
  const v = world({ jar: 'alpha' });
  signIn(v, 'alpha', 'first');
  await align(v, 'beta');
  signIn(v, 'alpha', 'renewed');
  v.target = 'alpha';
  assert.match(await runCli(v, ['alpha', '--only', 'browser']), /still on this account and stays as it is/);
});

test('CLI switch: names the copies that a sign-in of nobody known took the place of, and a signed-out extension', async function () {
  const w = known({ copy: row('1', 'good') });
  sorted(w, '000005.ldb', 'org-alpha packed');
  w.target = 'gamma';
  assert.match(await runCli(w, ['gamma', '--only', 'browser']), /saved under no account.* A copy is in .*\.unknown/s);
  await align(w, 'alpha');
  put(w, LOCAL, 'nobody');
  w.running = true;
  assert.match(
    await runCli(w, ['alpha', '--only', 'browser']),
    /the Claude extension has no sign-in on the disk\. If it asks for one, quit the browser/,
  );
  w.running = false;
  assert.match(
    await runCli(w, ['alpha', '--only', 'browser']),
    /A copy of what it had is in .*\.unknown.extension-chrome/,
  );
});

test('browser sync (execute): several profiles of one browser are written in one restart', async function () {
  const w = world({ jar: 'alpha', running: true });
  const second = path.join(w.ctx.home, 'profile', 'Profile 1');
  const b2 = Object.assign({}, w.b, { id: 'chrome-Profile-1', name: 'Chrome (2)', profileDir: second });
  const log = [];
  w.br.quit = function () {
    log.push('quit');
    w.running = false;
  };
  w.br.reopen = function () {
    log.push('reopen');
    w.running = true;
  };
  w.br.restoreClaudeCookies = function (b) {
    assert.ok(!w.running);
    log.push(b.id);
    return { ok: b.id === 'chrome' }; // one that fails does not keep the browser closed
  };
  const p = bp.plan(w.ctx, 'beta', { browser: w.br, run: w.run, installed: [w.b, b2] });
  await bp.execute(w.ctx, 'beta', p, { browser: w.br, run: w.run, sleep: async () => {}, verifyWaitMs: 0 });
  assert.deepStrictEqual(log, ['quit', 'chrome', 'chrome-Profile-1', 'reopen']);
});

test('MCP keyflip_browser_sync reports the extension and a login kept aside, as the command does', async function () {
  const w = world({});
  w.ctx.browser = Object.assign({}, w.br, { isRunning: () => false, restoreClaudeCookies: () => ({ ok: false }) });
  const tool = mcp.TOOLS.find((t) => t.name === 'keyflip_browser_sync');
  const r = await tool.run(w.ctx, { name: 'beta', confirm: true });
  assert.deepStrictEqual([r.confirmed, r.extensions, r.asides], [true, [], []]);
});
