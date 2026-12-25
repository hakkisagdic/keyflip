// Tests for the browser leg of a switch (src/browserswitch.js): the policy (decide) and its
// execution (align/preview) with a fake browser — no real Chromium, Keychain or Cookies DB.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as bs from '../src/browserswitch.js';
import * as bp from '../src/browserplan.js';
import * as browser from '../src/browser.js';

const ORG = { gmail: 'org-gmail', yahoo: 'org-yahoo' };

function configDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-bs-'));
  Object.keys(ORG).forEach(function (n) {
    fs.writeFileSync(
      path.join(dir, n + '.json'),
      JSON.stringify({ email: n + '@example.com', oauthAccount: { organizationUuid: ORG[n] } }),
    );
  });
  return dir;
}

// A fake browser module. `jar` is what the live Cookies DB says now; `snapshots` the saved sessions.
function fakeBrowser(o) {
  const calls = { quit: 0, saved: [], restored: [], opened: 0 };
  let running = !!o.running;
  const b = { id: 'chrome', name: 'Chrome', proc: 'Google Chrome', cookies: '/nonexistent/Default/Cookies' };
  const br = {
    installed: function () {
      return [b];
    },
    readClaudeCookies: function () {
      return o.jar || null;
    },
    snapshotClaudeCookies: function () {
      if (o.copyFails) return null;
      const ck = o.jar;
      return ck && /sessionKey/.test(ck.cookie) ? "INSERT INTO cookies VALUES('sessionKey','FAKE-row');" : null;
    },
    loadSession: function (dir, name) {
      return (o.snapshots || {})[name] || null;
    },
    isRunning: function () {
      return running;
    },
    quit: function () {
      calls.quit++;
      if (!o.refusesToQuit) running = false;
    },
    saveSession: function (dir, name) {
      calls.saved.push(name);
      return !o.saveFails;
    },
    restoreClaudeCookies: function (bb, sql) {
      calls.restored.push(sql);
      return { ok: !o.restoreFails };
    },
  };
  const run = function (cmd) {
    if (cmd === 'open') calls.opened++;
    return { code: 0, stdout: '' };
  };
  return { br: br, run: run, calls: calls };
}

const signedInAs = function (who) {
  return { cookie: 'sessionKey=sk-redacted; lastActiveOrg=' + ORG[who], org: ORG[who] };
};
const noSleep = function () {
  return Promise.resolve();
};

test('decide(): the whole policy, one browser at a time', function () {
  assert.deepStrictEqual(bs.decide({ onTarget: true, hasSnapshot: false }), { action: 'already' });
  assert.deepStrictEqual(bs.decide({ hasSnapshot: false }), { action: 'skip', reason: 'no-snapshot' });
  assert.deepStrictEqual(bs.decide({ hasSnapshot: true, running: false }), { action: 'sync', quit: false });
  // An open browser that would NOT bring its tabs back is left alone unless the user asked for it.
  assert.deepStrictEqual(bs.decide({ hasSnapshot: true, running: true }), {
    action: 'skip',
    reason: 'would-lose-tabs',
  });
  assert.deepStrictEqual(bs.decide({ hasSnapshot: true, running: true, restoresTabs: true }), {
    action: 'sync',
    quit: true,
  });
  assert.deepStrictEqual(bs.decide({ hasSnapshot: true, running: true, explicit: true }), {
    action: 'sync',
    quit: true,
  });
});

test('restoresTabs() only trusts "Continue where you left off" (restore_on_startup === 1)', function () {
  const b = { cookies: '/x/Default/Cookies' };
  const pref = function (v) {
    return {
      readFile: function () {
        return JSON.stringify({ session: v === undefined ? {} : { restore_on_startup: v } });
      },
    };
  };
  assert.strictEqual(bs.restoresTabs(b, pref(1)), true);
  assert.strictEqual(bs.restoresTabs(b, pref(5)), false);
  assert.strictEqual(bs.restoresTabs(b, pref(undefined)), false);
  assert.strictEqual(
    bs.restoresTabs(b, {
      readFile: function () {
        throw new Error('ENOENT');
      },
    }),
    false,
    'unknown means "tabs would be lost" — the safe answer',
  );
});

test('align(): a closed browser on the other account is restored, and the outgoing session is kept', async function () {
  const dir = configDir();
  const f = fakeBrowser({ running: false, jar: signedInAs('yahoo'), snapshots: { gmail: 'SQL-GMAIL' } });
  const res = await bs.align({ platform: 'darwin', configDir: dir, home: dir }, 'gmail', {
    browser: f.br,
    run: f.run,
    sleep: noSleep,
    restoresTabs: function () {
      return false;
    },
  });
  assert.deepStrictEqual(res.synced, ['Chrome']);
  assert.deepStrictEqual(res.preserved, [{ browser: 'Chrome', account: 'yahoo' }]);
  assert.deepStrictEqual(f.calls.saved, ['yahoo'], "yahoo's live session is re-snapshotted before it is replaced");
  assert.deepStrictEqual(f.calls.restored, ['SQL-GMAIL']);
  assert.strictEqual(f.calls.quit, 0);
  assert.strictEqual(f.calls.opened, 0, 'a browser keyflip did not close is not opened either');
});

// ---- the Claude extension (FAB-648): it follows the cookies by itself, keyflip leaves its folders alone ----

const LOCAL = 'Local Extension Settings/fcoeoabgfenejglbffodgkkbkcdhcgfn';
// fakeBrowser() with a real, made-up profile folder. `folders`: { name: whose }.
function withProfile(o, folders) {
  const dir = configDir();
  const f = fakeBrowser(Object.assign({ snapshots: { gmail: 'SQL-GMAIL' } }, o));
  const profile = path.join(dir, 'profile', 'Default');
  fs.mkdirSync(profile, { recursive: true });
  f.br.installed()[0].cookies = path.join(profile, 'Cookies');
  Object.keys(folders).forEach(function (rel) {
    fs.mkdirSync(path.join(profile, rel), { recursive: true });
    fs.writeFileSync(path.join(profile, rel, '000003.log'), folders[rel]);
  });
  const ctx = { platform: 'darwin', configDir: dir, home: dir };
  const opts = { browser: f.br, run: f.run, sleep: noSleep, restoresTabs: () => true };
  return {
    f: f,
    dir: dir,
    align: () => bs.align(ctx, 'gmail', opts),
    preview: () => bs.preview(ctx, 'gmail', opts)[0],
    tree: () =>
      fs
        .readdirSync(profile, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => fs.readFileSync(path.join(e.parentPath || e.path, e.name), 'utf8')),
    has: (rel) => fs.existsSync(path.join(profile, rel)),
  };
}

test('align(): the extension is named where its profile was written, and its folder is not touched', async function () {
  const w = withProfile({ jar: signedInAs('yahoo') }, { [LOCAL]: 'own' });
  assert.strictEqual(w.preview().extension, true);
  const r = await w.align();
  assert.deepStrictEqual([r.synced, r.withExtension], [['Chrome'], ['Chrome']]);
  assert.deepStrictEqual(w.tree(), ['own']);
  const saved = path.join(w.dir, 'browser-sessions');
  assert.deepStrictEqual(fs.existsSync(saved) ? fs.readdirSync(saved) : [], [], 'no copy of it is saved');

  // Nothing is written, or there is no extension: nothing to say.
  const there = withProfile({ jar: signedInAs('gmail') }, { [LOCAL]: 'own' });
  assert.deepStrictEqual(there.preview(), { browser: 'Chrome', action: 'already' });
  assert.deepStrictEqual((await there.align()).withExtension, []);
  const without = withProfile({ jar: signedInAs('yahoo') }, {});
  assert.strictEqual('extension' in without.preview(), false);
  assert.deepStrictEqual((await without.align()).withExtension, []);
  const failed = withProfile({ jar: signedInAs('yahoo'), restoreFails: true }, { [LOCAL]: 'own' });
  assert.deepStrictEqual((await failed.align()).withExtension, []);
});

test('align(): what a cut switch of an older keyflip put aside goes back first, or the profile is left alone', async function (t) {
  for (const jar of ['yahoo', 'gmail']) {
    const w = withProfile({ jar: signedInAs(jar) }, { [LOCAL + '.keyflip-bak']: 'own' });
    const r = await w.align();
    assert.deepStrictEqual(r.skipped, [], jar);
    assert.deepStrictEqual([w.tree(), w.has(LOCAL)], [['own'], true], jar);
  }
  const real = fs.renameSync;
  t.after(function () {
    fs.renameSync = real;
  });
  fs.renameSync = function (a, z) {
    if (String(a).endsWith('.keyflip-bak')) throw Object.assign(new Error('no'), { code: 'EPERM' });
    return real(a, z);
  };
  for (const jar of ['yahoo', 'gmail']) {
    const w = withProfile({ jar: signedInAs(jar) }, { [LOCAL + '.keyflip-bak']: 'own' });
    const r = await w.align();
    assert.deepStrictEqual([r.synced, r.already, r.skipped.length], [[], [], 1], jar);
    assert.strictEqual(r.skipped[0].reason, 'extension-aside', jar);
    assert.match(r.skipped[0].detail, /could not be put back: .*\(EPERM\)$/, jar);
    assert.deepStrictEqual([w.f.calls.restored, w.f.calls.saved], [[], []], jar);
    assert.deepStrictEqual([w.tree(), w.has(LOCAL + '.keyflip-bak')], [['own'], true], jar);
  }
});

test('align(): an open browser that would lose its tabs is skipped, untouched', async function () {
  const dir = configDir();
  const f = fakeBrowser({ running: true, jar: signedInAs('yahoo'), snapshots: { gmail: 'SQL-GMAIL' } });
  const res = await bs.align({ platform: 'darwin', configDir: dir, home: dir }, 'gmail', {
    browser: f.br,
    run: f.run,
    sleep: noSleep,
    restoresTabs: function () {
      return false;
    },
  });
  assert.deepStrictEqual(res.skipped, [{ browser: 'Chrome', reason: 'would-lose-tabs' }]);
  assert.strictEqual(f.calls.quit, 0);
  assert.deepStrictEqual(f.calls.restored, []);
  assert.deepStrictEqual(f.calls.saved, []);
});

test('align(): explicit consent closes, restores and reopens; a browser that will not close is never written', async function () {
  const dir = configDir();
  const f = fakeBrowser({ running: true, jar: signedInAs('yahoo'), snapshots: { gmail: 'SQL-GMAIL' } });
  const res = await bs.align({ platform: 'darwin', configDir: dir, home: dir }, 'gmail', {
    browser: f.br,
    run: f.run,
    sleep: noSleep,
    explicit: true,
    restoresTabs: function () {
      return false;
    },
  });
  assert.deepStrictEqual(res.synced, ['Chrome']);
  assert.strictEqual(f.calls.quit, 1);
  assert.strictEqual(f.calls.opened, 1);

  const stuck = fakeBrowser({
    running: true,
    refusesToQuit: true,
    jar: signedInAs('yahoo'),
    snapshots: { gmail: 'SQL-GMAIL' },
  });
  const r2 = await bs.align({ platform: 'darwin', configDir: dir, home: dir }, 'gmail', {
    browser: stuck.br,
    run: stuck.run,
    sleep: noSleep,
    explicit: true,
  });
  assert.deepStrictEqual(r2.skipped, [{ browser: 'Chrome', reason: 'did-not-quit' }]);
  assert.deepStrictEqual(stuck.calls.restored, [], 'never write the Cookies DB of a running browser');
});

test('align(): already on the target refreshes its snapshot; a signed-out jar never overwrites a capture', async function () {
  const dir = configDir();
  const on = fakeBrowser({ running: true, jar: signedInAs('gmail'), snapshots: {} });
  const r1 = await bs.align({ platform: 'darwin', configDir: dir, home: dir }, 'gmail', {
    browser: on.br,
    run: on.run,
    sleep: noSleep,
  });
  assert.deepStrictEqual(r1.already, ['Chrome']);
  assert.deepStrictEqual(on.calls.saved, ['gmail']);

  // Signed out (lastActiveOrg survives a logout, sessionKey does not): restore, but preserve nobody.
  const out = fakeBrowser({
    running: false,
    jar: { cookie: 'lastActiveOrg=' + ORG.yahoo, org: ORG.yahoo },
    snapshots: { gmail: 'SQL-GMAIL' },
  });
  const r2 = await bs.align({ platform: 'darwin', configDir: dir, home: dir }, 'gmail', {
    browser: out.br,
    run: out.run,
    sleep: noSleep,
  });
  assert.deepStrictEqual(r2.synced, ['Chrome']);
  assert.deepStrictEqual(out.calls.saved, [], "a signed-out jar must not replace yahoo's good capture");
});

test('align(): no snapshot → named skip; restore failure → named skip; non-macOS → no-op', async function () {
  const dir = configDir();
  const none = fakeBrowser({ running: false, jar: signedInAs('yahoo'), snapshots: {} });
  const r1 = await bs.align({ platform: 'darwin', configDir: dir, home: dir }, 'gmail', {
    browser: none.br,
    run: none.run,
  });
  assert.deepStrictEqual(r1.skipped, [{ browser: 'Chrome', reason: 'no-snapshot' }]);

  const bad = fakeBrowser({ running: false, restoreFails: true, jar: null, snapshots: { gmail: 'SQL' } });
  const r2 = await bs.align({ platform: 'darwin', configDir: dir, home: dir }, 'gmail', {
    browser: bad.br,
    run: bad.run,
  });
  assert.deepStrictEqual(r2.skipped, [{ browser: 'Chrome', reason: 'restore-failed' }]);

  const lin = fakeBrowser({ running: false, snapshots: { gmail: 'SQL' } });
  const r3 = await bs.align({ platform: 'linux', configDir: dir, home: dir }, 'gmail', {
    browser: lin.br,
    run: lin.run,
  });
  assert.deepStrictEqual(r3, { synced: [], already: [], skipped: [], preserved: [] });
});

test('preview() reports what align() would do and touches nothing', function () {
  const dir = configDir();
  const f = fakeBrowser({ running: true, jar: signedInAs('yahoo'), snapshots: { gmail: 'SQL-GMAIL' } });
  const p = bs.preview({ platform: 'darwin', configDir: dir, home: dir }, 'gmail', {
    browser: f.br,
    restoresTabs: function () {
      return true;
    },
  });
  assert.deepStrictEqual(p, [{ browser: 'Chrome', action: 'sync', quit: true }]);
  assert.strictEqual(f.calls.quit, 0);
  assert.deepStrictEqual(f.calls.saved, []);
  assert.deepStrictEqual(f.calls.restored, []);
});

test('orgOwner() maps a claude.ai org back to the saved profile, or to nobody', function () {
  const dir = configDir();
  assert.strictEqual(bs.orgOwner(dir, ORG.yahoo), 'yahoo');
  assert.strictEqual(bs.orgOwner(dir, 'org-unknown'), '');
  assert.strictEqual(bs.orgOwner(dir, null), '');
});

// #37: several profiles of ONE browser share a single process. Quitting it per profile would
// kill the browser the previous profile just reopened, so the leg quits once and reopens once.
test('two profiles of one browser: quit once, restore both, reopen once', async function () {
  const dir = configDir();
  const calls = { quit: 0, opened: 0, restored: [] };
  let running = true;
  const profiles = [
    { id: 'chrome', name: 'Chrome', proc: 'Google Chrome', cookies: '/x/Default/Cookies' },
    { id: 'chrome-Profile-2', name: 'Chrome (Work)', proc: 'Google Chrome', cookies: '/x/Profile 2/Cookies' },
  ];
  const br = {
    installed: function () {
      return profiles;
    },
    readClaudeCookies: function () {
      return signedInAs('yahoo');
    },
    loadSession: function () {
      return 'SQL-GMAIL';
    },
    isRunning: function () {
      return running;
    },
    quit: function () {
      calls.quit++;
      running = false;
    },
    saveSession: function () {
      return true;
    },
    restoreClaudeCookies: function (b) {
      calls.restored.push(b.id);
      return { ok: true };
    },
  };
  const run = function (cmd) {
    if (cmd === 'open') calls.opened++;
    return { code: 0, stdout: '' };
  };
  const out = await bs.align({ platform: 'darwin', configDir: dir, home: dir }, 'gmail', {
    browser: br,
    run: run,
    sleep: noSleep,
    restoresTabs: function () {
      return true;
    },
  });
  assert.strictEqual(calls.restored.length, 2, 'both profiles get their snapshot');
  assert.deepStrictEqual(calls.restored, ['chrome', 'chrome-Profile-2']);
  assert.strictEqual(calls.quit, 1, 'one process, one quit');
  assert.strictEqual(calls.opened, 1, 'and one reopen after BOTH restores');
  assert.deepStrictEqual(out.synced, ['Chrome', 'Chrome (Work)']);
});

test('status() shows Chrome account and "not rotated" (never on the gateway)', function () {
  const dir = configDir();
  const f = fakeBrowser({ running: true, jar: signedInAs('yahoo'), snapshots: {} });
  const st = bs.status({ platform: 'darwin', configDir: dir, home: dir }, { browser: f.br });
  assert.strictEqual(st.rotated, false);
  assert.strictEqual(st.note, 'not rotated');
  assert.match(st.gateway, /not on the gateway/i);
  assert.ok(st.chrome);
  assert.strictEqual(st.chrome.account, 'yahoo');
  assert.strictEqual(st.chrome.email, 'yahoo@example.com');
  assert.strictEqual(st.chrome.rotated, false);
  assert.strictEqual(st.chrome.note, 'not rotated');
  assert.strictEqual(st.summary, 'Chrome: yahoo@example.com (not rotated)');

  const out = fakeBrowser({ running: false, jar: null, snapshots: {} });
  const stOut = bs.status({ platform: 'darwin', configDir: dir, home: dir }, { browser: out.br });
  assert.strictEqual(stOut.chrome.signedIn, false);
  assert.strictEqual(stOut.summary, 'Chrome: not signed in (not rotated)');
});

test('align() with verify returning 403 skips browser as stale-session and marks snapshot stale without deleting it', async function () {
  const dir = configDir();
  const snapDir = path.join(dir, 'browser-sessions');
  fs.mkdirSync(snapDir, { recursive: true });
  fs.writeFileSync(path.join(snapDir, 'gmail__chrome.sql'), 'SQL-GMAIL');
  let restored = false;
  const f = fakeBrowser({
    running: false,
    jar: signedInAs('yahoo'),
    snapshots: { gmail: 'SQL-GMAIL' },
  });
  const origRead = f.br.readClaudeCookies;
  f.br.readClaudeCookies = function () {
    return restored ? signedInAs('gmail') : origRead();
  };
  const origRestore = f.br.restoreClaudeCookies;
  f.br.restoreClaudeCookies = function (bb, sql) {
    restored = true;
    return origRestore(bb, sql);
  };

  let verifyCalls = 0;
  const res = await bs.align({ platform: 'darwin', configDir: dir, home: dir }, 'gmail', {
    browser: f.br,
    run: f.run,
    sleep: noSleep,
    verify: async function () {
      verifyCalls++;
      throw Object.assign(new Error('403 Forbidden'), { status: 403 });
    },
  });
  assert.strictEqual(verifyCalls, 1);
  assert.deepStrictEqual(res.synced, []);
  assert.deepStrictEqual(res.skipped, [{ browser: 'Chrome', reason: 'stale-session' }]);
  assert.deepStrictEqual(res.unverified, []);

  assert.ok(fs.existsSync(path.join(snapDir, 'gmail__chrome.sql')), 'snapshot SQL is preserved');
  const meta = browser.readSessionMeta(dir, 'gmail', 'chrome');
  assert.ok(meta && meta.stale === true, 'snapshot marked stale in sidecar');
  assert.strictEqual(meta.reason, 'stale-session');
  const rawMeta = fs.readFileSync(browser.sessionMetaPath(dir, 'gmail', 'chrome'), 'utf8');
  assert.ok(!rawMeta.includes('sk-redacted') && !rawMeta.includes('gmail@example.com') && !rawMeta.includes(ORG.gmail));

  // Next switch from yahoo sees stale sidecar and skips immediately without restoring again.
  restored = false;
  f.calls.restored.length = 0;
  const r2 = await bs.align({ platform: 'darwin', configDir: dir, home: dir }, 'gmail', {
    browser: f.br,
    run: f.run,
    sleep: noSleep,
    verify: async function () {
      throw new Error('should not be called for already-stale snapshot');
    },
  });
  assert.deepStrictEqual(r2.skipped, [{ browser: 'Chrome', reason: 'stale-session' }]);
  assert.deepStrictEqual(f.calls.restored, []);

  // Re-capturing the session clears the stale sidecar.
  const tmpCookieDb = path.join(dir, 'Cookies');
  fs.writeFileSync(tmpCookieDb, 'sqlite');
  const saved = browser.saveSession(
    dir,
    'gmail',
    { id: 'chrome', name: 'Chrome', cookies: tmpCookieDb },
    {
      run: function () {
        return { code: 0, stdout: "INSERT INTO cookies VALUES('claude.ai','sessionKey',X'aa');" };
      },
    },
  );
  assert.strictEqual(saved, true);
  assert.strictEqual(browser.readSessionMeta(dir, 'gmail', 'chrome'), null);
});

test('align() with verify returning /login redirect marks snapshot stale-session', async function () {
  const dir = configDir();
  const f = fakeBrowser({
    running: false,
    jar: signedInAs('yahoo'),
    snapshots: { gmail: 'SQL-GMAIL' },
  });
  let restored = false;
  f.br.readClaudeCookies = function () {
    return restored ? signedInAs('gmail') : signedInAs('yahoo');
  };
  const origRestore = f.br.restoreClaudeCookies;
  f.br.restoreClaudeCookies = function (bb, sql) {
    restored = true;
    return origRestore(bb, sql);
  };
  const res = await bs.align({ platform: 'darwin', configDir: dir, home: dir }, 'gmail', {
    browser: f.br,
    run: f.run,
    sleep: noSleep,
    fetch: async function () {
      return {
        status: 302,
        ok: false,
        headers: {
          get: function (h) {
            return h.toLowerCase() === 'location' ? 'https://claude.ai/login' : null;
          },
        },
      };
    },
  });
  assert.deepStrictEqual(res.synced, []);
  assert.deepStrictEqual(res.skipped, [{ browser: 'Chrome', reason: 'stale-session' }]);
  assert.strictEqual(browser.readSessionMeta(dir, 'gmail', 'chrome').stale, true);
});

test('align() with good snapshot verifies via default chat.api path and stays in synced', async function () {
  const dir = configDir();
  const f = fakeBrowser({
    running: true,
    jar: signedInAs('yahoo'),
    snapshots: { gmail: 'SQL-GMAIL' },
  });
  let restored = false;
  f.br.readClaudeCookies = function () {
    return restored ? signedInAs('gmail') : signedInAs('yahoo');
  };
  const origRestore = f.br.restoreClaudeCookies;
  f.br.restoreClaudeCookies = function (bb, sql) {
    restored = true;
    return origRestore(bb, sql);
  };
  const seen = [];
  const res = await bs.align({ platform: 'darwin', configDir: dir, home: dir }, 'gmail', {
    browser: f.br,
    run: f.run,
    sleep: noSleep,
    explicit: true,
    fetch: async function (url, init) {
      seen.push({ url: url, cookie: init && init.headers && init.headers.cookie, redirect: init && init.redirect });
      return {
        status: 200,
        ok: true,
        json: async function () {
          return [{ uuid: ORG.gmail, name: 'Gmail Org' }];
        },
      };
    },
  });
  assert.deepStrictEqual(res.synced, ['Chrome']);
  assert.deepStrictEqual(res.skipped, []);
  assert.deepStrictEqual(res.unverified, []);
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].url, 'https://claude.ai/api/organizations');
  assert.strictEqual(seen[0].redirect, 'manual');
  assert.strictEqual(browser.readSessionMeta(dir, 'gmail', 'chrome'), null);
});

test('align() with wrong org puts browser in skipped with wrong-org and marks snapshot stale', async function () {
  const dir = configDir();
  const f = fakeBrowser({
    running: false,
    jar: signedInAs('yahoo'),
    snapshots: { gmail: 'SQL-GMAIL' },
  });
  let restored = false;
  f.br.readClaudeCookies = function () {
    return restored ? signedInAs('gmail') : signedInAs('yahoo');
  };
  const origRestore = f.br.restoreClaudeCookies;
  f.br.restoreClaudeCookies = function (bb, sql) {
    restored = true;
    return origRestore(bb, sql);
  };
  const res = await bs.align({ platform: 'darwin', configDir: dir, home: dir }, 'gmail', {
    browser: f.br,
    run: f.run,
    sleep: noSleep,
    verify: async function () {
      return [{ uuid: ORG.yahoo, name: 'Wrong Org' }];
    },
  });
  assert.deepStrictEqual(res.synced, []);
  assert.deepStrictEqual(res.skipped, [{ browser: 'Chrome', reason: 'wrong-org' }]);
  assert.deepStrictEqual(res.unverified, []);
  const meta = browser.readSessionMeta(dir, 'gmail', 'chrome');
  assert.strictEqual(meta.stale, true);
  assert.strictEqual(meta.reason, 'wrong-org');
});

test('align() on network error or timeout records unverified without marking snapshot stale', async function () {
  const dir = configDir();
  const f = fakeBrowser({
    running: false,
    jar: signedInAs('yahoo'),
    snapshots: { gmail: 'SQL-GMAIL' },
  });
  let restored = false;
  f.br.readClaudeCookies = function () {
    return restored ? signedInAs('gmail') : signedInAs('yahoo');
  };
  const origRestore = f.br.restoreClaudeCookies;
  f.br.restoreClaudeCookies = function (bb, sql) {
    restored = true;
    return origRestore(bb, sql);
  };
  const res = await bs.align({ platform: 'darwin', configDir: dir, home: dir }, 'gmail', {
    browser: f.br,
    run: f.run,
    sleep: noSleep,
    verify: async function () {
      throw new TypeError('fetch failed');
    },
  });
  assert.deepStrictEqual(res.synced, []);
  assert.deepStrictEqual(res.skipped, []);
  assert.deepStrictEqual(res.unverified, [{ browser: 'Chrome', reason: 'network-error' }]);
  assert.strictEqual(browser.readSessionMeta(dir, 'gmail', 'chrome'), null);
});

test('status() with a jar that has no sessionKey reports signedIn:false and "not signed in"', async function () {
  const dir = configDir();
  const jarNoSession = { cookie: 'lastActiveOrg=' + ORG.yahoo + '; __cf_bm=noise', org: ORG.yahoo };
  const f = fakeBrowser({ running: false, jar: jarNoSession, snapshots: {} });
  let verifyCalled = false;
  const st = await bs.status(
    { platform: 'darwin', configDir: dir, home: dir },
    {
      browser: f.br,
      verify: async function () {
        verifyCalled = true;
        return [{ uuid: ORG.yahoo }];
      },
    },
  );
  assert.strictEqual(verifyCalled, false);
  assert.strictEqual(st.chrome.signedIn, false);
  assert.strictEqual(st.chrome.org, null);
  assert.strictEqual(st.chrome.label, 'not signed in');
  assert.strictEqual(st.chrome.verified, null);
  assert.strictEqual(st.summary, 'Chrome: not signed in (not rotated)');
});

test('status() with verify sets verified true, false, or null per browser', async function () {
  const dir = configDir();
  const f = fakeBrowser({ running: false, jar: signedInAs('yahoo'), snapshots: {} });
  const okSt = await bs.status(
    { platform: 'darwin', configDir: dir, home: dir },
    {
      browser: f.br,
      verify: async function () {
        return [{ uuid: ORG.yahoo }];
      },
    },
  );
  assert.strictEqual(okSt.chrome.verified, true);

  const staleSt = await bs.status(
    { platform: 'darwin', configDir: dir, home: dir },
    {
      browser: f.br,
      verify: async function () {
        throw Object.assign(new Error('403'), { status: 403 });
      },
    },
  );
  assert.strictEqual(staleSt.chrome.verified, false);

  const errSt = await bs.status(
    { platform: 'darwin', configDir: dir, home: dir },
    {
      browser: f.br,
      verify: async function () {
        throw new Error('ECONNRESET');
      },
    },
  );
  assert.strictEqual(errSt.chrome.verified, null);
});

test('status() and preview() on darwin skip readClaudeCookies without explicit opt-in even when run is injected', function () {
  const prevPrompt = process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  try {
    const dir = configDir();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-bs-darwin-'));
    const cookiesDir = path.join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'Default');
    fs.mkdirSync(cookiesDir, { recursive: true });
    fs.writeFileSync(path.join(cookiesDir, 'Cookies'), '');

    const calls = [];
    const recordingRun = function (cmd, args) {
      calls.push([cmd, args || []]);
      if (path.basename(String(cmd)) === 'security' && Array.isArray(args) && args.includes('-w')) {
        throw new Error('security -w must not run without explicit opt-in');
      }
      return { code: 0, stdout: '', stderr: '' };
    };

    const st = bs.status({ platform: 'darwin', configDir: dir, home: home }, { run: recordingRun });
    assert.strictEqual(st.chrome.signedIn, null);
    assert.strictEqual(st.chrome.keychainSkipped, true);
    assert.strictEqual(st.chrome.label, 'unknown (keychain skipped)');

    const pv = bs.preview({ platform: 'darwin', configDir: dir, home: home }, 'gmail', { run: recordingRun });
    assert.strictEqual(pv.length, 1);
    assert.ok(
      !calls.some((c) => path.basename(String(c[0])) === 'security' && c[1].includes('-w')),
      'no security -w call on status/preview without opt-in',
    );

    const optInCalls = [];
    bs.status(
      { platform: 'darwin', configDir: dir, home: home },
      {
        run: function (cmd, args) {
          optInCalls.push([cmd, args || []]);
          return { code: 44, stdout: '', stderr: '' };
        },
        readKeychain: true,
      },
    );
    assert.ok(
      optInCalls.some((c) => path.basename(String(c[0])) === 'security' && c[1].includes('-w')),
      'readKeychain: true reads via injected runner',
    );
  } finally {
    if (prevPrompt === undefined) delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
    else process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT = prevPrompt;
  }
});

test('a login a switch or a sync replaces in a browser is kept first, or it is not replaced', async function () {
  const BACKUPS = path.join('capture-backups', '.replaced', 'browser');
  const stranger = { cookie: 'sessionKey=FAKE-cookie', org: 'org-of-nobody' };
  const ways = {
    switch: (ctx, f) =>
      bs.align(ctx, 'gmail', { browser: f.br, run: f.run, sleep: noSleep, restoresTabs: () => true, verify: false }),
    sync: (ctx, f) =>
      bp.execute(ctx, 'gmail', bp.plan(ctx, 'gmail', { browser: f.br }), { browser: f.br, sleep: noSleep }),
  };
  for (const [way, go] of Object.entries(ways)) {
    const at = (o) => {
      const dir = configDir();
      const f = fakeBrowser(Object.assign({ snapshots: { gmail: 'SQL-GMAIL' } }, o));
      f.br.reopen = () => f.calls.opened++;
      return { dir: dir, ctx: { platform: 'darwin', configDir: dir, home: dir }, f: f };
    };
    // Of an account that is not saved: a copy is kept, and the result says where.
    let w = at({ jar: stranger });
    let r = await go(w.ctx, w.f);
    assert.deepStrictEqual(w.f.calls.restored, ['SQL-GMAIL'], way);
    assert.strictEqual(r.asides.length, 1, way);
    const copy = fs.readdirSync(r.asides[0].path).sort();
    assert.deepStrictEqual(copy, ['chrome.sql', 'unconfirmed.txt'], way);
    assert.ok(r.asides[0].path.includes(BACKUPS), way);
    if (process.platform !== 'win32')
      assert.strictEqual(fs.statSync(path.join(r.asides[0].path, 'chrome.sql')).mode & 0o777, 0o600);
    // The same when the account is known and saving under it fails.
    w = at({ jar: signedInAs('yahoo'), saveFails: true });
    r = await go(w.ctx, w.f);
    assert.deepStrictEqual([w.f.calls.saved, r.asides.length], [['yahoo'], 1], way);
    // No copy, no switch; the browser comes back as it was.
    for (const lose of ['copyFails', 'backupFails']) {
      w = at({ jar: stranger, running: true, copyFails: lose === 'copyFails' });
      if (lose === 'backupFails') fs.writeFileSync(path.join(w.dir, 'capture-backups'), 'a file');
      r = await go(w.ctx, w.f);
      assert.deepStrictEqual(w.f.calls.restored, [], way + ' ' + lose);
      assert.strictEqual(r.skipped[0].reason, 'outgoing-unsaved', way + ' ' + lose);
      assert.strictEqual(w.f.calls.opened, 1, way + ' ' + lose);
    }
    // Signed out: nothing to keep.
    w = at({ jar: { cookie: 'x=1', org: null } });
    r = await go(w.ctx, w.f);
    assert.deepStrictEqual([w.f.calls.restored, r.asides], [['SQL-GMAIL'], []], way);
    assert.ok(!fs.existsSync(path.join(w.dir, 'capture-backups')), way);
  }
});
