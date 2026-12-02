// Regression tests for the 1 Dec 2026 desktop-switch incidents. Fakes only: no app is quit or opened,
// no account is switched, no network.
//   1. an automatic switch saved a cookie-less app capture over a working one, undid a manual switch,
//      and moved the desktop to an account at 96 %;
//   2. session sharing brought an archived, renamed session back unarchived under its old title;
//   3. `add --app` saved one account's app login into another account's slot.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx } from './helpers.js';
import * as appauth from '../src/appauth.js';
import * as dr from '../src/desktoprestart.js';
import * as desktophold from '../src/desktophold.js';
import * as autosw from '../src/autoswitch.js';
import * as core from '../src/core.js';
import * as ledger from '../src/ledger.js';
import * as logmod from '../src/log.js';
import { consolidate } from '../src/appsessions.js';
import * as cli from '../src/cli.js';
import * as profiles from '../src/profiles.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');

// ---- 1a. never save a cookie-less capture --------------------------------------------------------------

function appCtx(t) {
  const ctx = makeCtx({ appDataDir: true, platform: 'darwin' });
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  fs.mkdirSync(ctx.appDataDir, { recursive: true });
  fs.writeFileSync(path.join(ctx.appDataDir, 'config.json'), JSON.stringify({ 'oauth:tokenCacheV2': 'LIVE-TOKEN' }));
  fs.writeFileSync(path.join(ctx.appDataDir, 'Cookies'), 'no session row here'); // signed out / not flushed
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  return ctx;
}
const noSqlite = () => ({ code: 1, stdout: '', stderr: 'no sqlite in this test' });

[
  { name: 'a saved capture WITH its session cookie', saved: 'sessionKey SAVED-COOKIE' },
  { name: 'a saved capture whose cookie is already gone', saved: 'nothing useful' },
].forEach(function (c) {
  test('a cookie-less live login never overwrites ' + c.name + ' (warning logged)', function (t) {
    const ctx = appCtx(t);
    const json = path.join(ctx.configDir, 'app', 'second.json');
    const cookies = path.join(ctx.configDir, 'app', 'second.cookies');
    fs.writeFileSync(json, JSON.stringify({ 'oauth:tokenCacheV2': 'SAVED-TOKEN' }));
    fs.writeFileSync(cookies, c.saved);
    logmod.init(ctx.configDir);
    for (const preserve of [true, false]) {
      const r = appauth.snapshotToProfile(ctx, 'second', { preserve: preserve, run: noSqlite });
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.refused, true);
      assert.strictEqual(fs.readFileSync(json, 'utf8'), JSON.stringify({ 'oauth:tokenCacheV2': 'SAVED-TOKEN' }));
      assert.strictEqual(fs.readFileSync(cookies, 'utf8'), c.saved, 'the previous capture is kept');
    }
    const log = fs.readFileSync(path.join(ctx.configDir, 'logs', 'keyflip.log'), 'utf8');
    assert.match(log, /warning: kept the saved desktop capture of 'second'/);
    assert.ok(!fs.readdirSync(path.join(ctx.configDir, 'app')).some((f) => /\.new-/.test(f)), 'no staged copy left');
  });
});

test('a first capture with no cookie is still saved (marked incomplete), and a good one replaces it', function (t) {
  const ctx = appCtx(t);
  const r = appauth.snapshotToProfile(ctx, 'fresh', { run: noSqlite });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.cookies, 'incomplete');
  fs.writeFileSync(path.join(ctx.appDataDir, 'Cookies'), 'sessionKey NOW-FLUSHED');
  const r2 = appauth.snapshotToProfile(ctx, 'fresh', { run: noSqlite });
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.cookies, 'ok');
});

// ---- 1b. never undo a manual switch; 1c. never pick a fuller account -------------------------------------

function app() {
  const log = [];
  let running = true;
  return {
    log: log,
    deps: {
      isRunning: () => running,
      quit: () => {
        log.push('quit');
        running = false;
      },
      open: () => {
        log.push('open');
        running = true;
      },
      notify: async () => {},
      detector: { name: 'fake', check: () => ({ busy: false, reason: 'idle' }) },
      kinds: {
        account: (c, target) => {
          log.push('apply:' + target);
          return { ok: true };
        },
      },
      gate: false,
      currentCli: () => null,
      desktopAccount: () => 'manual',
      usedPct: (n) => ({ manual: 40, auto: 20, full: 96 })[n],
      waitMs: 30,
      pollMs: 5,
    },
  };
}

test('an automatic desktop request never undoes a manual switch inside desktop.minSwitchIntervalHours', async function () {
  const ctx = makeCtx();
  const t0 = Date.now();
  desktophold.recordManual(ctx, 'manual', { nowMs: t0 - 33 * 60 * 1000 }); // switched by hand 33 min ago
  const a = app();
  dr.request(ctx, { kind: 'account', target: 'auto', reason: 'autoswitch' }); // follows an automatic CLI move
  const r = await dr.processPending(ctx, Object.assign({}, a.deps, { nowMs: t0 }));
  assert.strictEqual(r.state, 'none');
  assert.deepStrictEqual(a.log, [], 'nothing quit, nothing applied');
  assert.strictEqual(dr.readPending(ctx), null, 'the automatic request is dropped');
  const fail = ledger.query(ctx, { kind: 'switch.fail' })[0];
  assert.strictEqual(fail.result, 'refused');
  assert.match(fail.reason, /by hand/);

  // The same through the journaled agent path (an app-quota request) and through autoswitch itself.
  dr.request(ctx, { kind: 'account', target: 'auto', reason: 'app quota', source: 'desktop-quota' });
  const r2 = await dr.processPending(ctx, Object.assign({}, a.deps, { nowMs: t0 }));
  assert.strictEqual(r2.state, 'none');
  assert.deepStrictEqual(a.log, []);

  // A manual request is a person's choice: it is never held back by the hold.
  dr.request(ctx, { kind: 'account', target: 'auto', reason: 'manual' });
  const r3 = await dr.processPending(ctx, Object.assign({}, a.deps, { nowMs: t0 }));
  assert.strictEqual(r3.state, 'restarted');
  assert.deepStrictEqual(a.log, ['quit', 'apply:auto', 'open']);

  // After the window the hold is gone.
  assert.ok(desktophold.activeHold(ctx, { nowMs: t0 }));
  assert.strictEqual(desktophold.activeHold(ctx, { nowMs: t0 + 13 * 3600 * 1000 }), null);
});

test('autoswitch leaves a desktop someone moved by hand where it is, even at 100 %', async function (t) {
  const ctx = makeCtx({ appDataDir: true });
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  const toks = { a: 'TA', b: 'TB' };
  ['a', 'b'].forEach(function (n, i) {
    fs.writeFileSync(
      ctx.claudeConfigPath,
      JSON.stringify({ oauthAccount: { emailAddress: n + '@x.com' }, userID: 'u' + i }),
    );
    ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: toks[n] } }));
    core.addCurrent(ctx);
  });
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  ['a', 'b'].forEach((n) => fs.writeFileSync(path.join(ctx.configDir, 'app', n + '.json'), '{}'));
  const fetch = async function (url, o) {
    const pct = { TA: 5, TB: 100 }[o.headers.Authorization.replace('Bearer ', '')];
    return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: pct } }) };
  };
  desktophold.recordManual(ctx, 'b', { nowMs: Date.now() - 60000 });
  const opts = {
    threshold: 95,
    strategy: 'best',
    cacheTtlMs: 0,
    desktopAccount: () => 'b',
    resolveIdentity: false,
    limitSignal: false,
    fetch: fetch,
    performSwitch: () => {
      throw new Error('the CLI must not be switched');
    },
  };
  const r = await autosw.desktopSurfaceTick(ctx, opts, null);
  assert.strictEqual(r.state, 'manual-hold');
  assert.strictEqual(dr.readPending(ctx), null, 'no desktop request was recorded');
});

test('an automatic desktop request never moves to a fuller account (the 96 % incident)', async function () {
  const ctx = makeCtx();
  const a = app();
  dr.request(ctx, { kind: 'account', target: 'full', reason: 'autoswitch' });
  const r = await dr.processPending(ctx, a.deps);
  assert.strictEqual(r.state, 'none');
  assert.deepStrictEqual(a.log, []);
  assert.match(
    ledger.query(ctx, { kind: 'switch.fail' })[0].reason,
    /full is fuller \(96% used\) than manual \(40% used\)/,
  );

  // An emptier target goes ahead; unknown readings never block.
  dr.request(ctx, { kind: 'account', target: 'auto', reason: 'autoswitch' });
  assert.strictEqual((await dr.processPending(ctx, a.deps)).state, 'restarted');
  assert.strictEqual(desktophold.refuseAuto(ctx, 'x', { current: 'manual', usedPct: () => null }), null);
});

// ---- 2. session sharing: newest wins field by field, archive is sticky, backup, dry run -----------------

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const OA = 'aaaaaaaa-0000-4000-8000-0000000000a1';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const OB = 'bbbbbbbb-0000-4000-8000-0000000000b2';
const SID = 'local_0107bd37-0000-4000-8000-000000000000';

function sessionStore(t) {
  const ctx = makeCtx({ appDataDir: true, platform: 'darwin' });
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  const store = path.join(ctx.appDataDir, 'claude-code-sessions');
  fs.mkdirSync(path.join(store, A, OA), { recursive: true });
  fs.mkdirSync(path.join(store, B, OB), { recursive: true });
  // Account A: the user renamed the session and archived it.
  const recA = {
    sessionId: SID,
    cliSessionId: 'cs-admin',
    title: 'admin-old (worker, closing)',
    titleSource: 'user',
    previousTitles: ['admin'],
    isArchived: true,
    lastActivityAt: 1000,
  };
  // Account B: an older copy, written AFTER A's on disk (and with later activity), still "admin".
  const recB = {
    sessionId: SID,
    cliSessionId: 'cs-admin',
    title: 'admin',
    titleSource: 'auto',
    previousTitles: [],
    isArchived: false,
    lastActivityAt: 5000,
    keepMe: 'b-only field',
  };
  fs.writeFileSync(path.join(store, A, OA, SID + '.json'), JSON.stringify(recA));
  fs.writeFileSync(path.join(store, A, OA, 'archived-sessions.idx'), JSON.stringify({ v: 1, archived: [SID] }));
  fs.writeFileSync(path.join(store, B, OB, SID + '.json'), JSON.stringify(recB));
  // A session only B has, so sharing also copies something.
  fs.writeFileSync(
    path.join(store, B, OB, 'local_2.json'),
    JSON.stringify({ sessionId: 'local_2', cliSessionId: 'cs2', title: 'in-B' }),
  );
  return { ctx: ctx, store: store, recA: recA };
}
function read(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

test('an archived and renamed record in account A is not undone by an older copy in account B', function (t) {
  const s = sessionStore(t);
  const r = consolidate(s.ctx, { includeInstances: false });
  assert.strictEqual(r.ok, true);
  const a = read(path.join(s.store, A, OA, SID + '.json'));
  const b = read(path.join(s.store, B, OB, SID + '.json'));
  assert.deepStrictEqual(a, s.recA, "A's record is exactly as the user left it");
  assert.strictEqual(b.title, 'admin-old (worker, closing)', 'the newest rename wins in B too');
  assert.strictEqual(b.titleSource, 'user');
  assert.deepStrictEqual(b.previousTitles, ['admin']);
  assert.strictEqual(b.isArchived, true, 'archive is sticky');
  assert.strictEqual(b.keepMe, 'b-only field', "B's other fields are kept");
  assert.ok(read(path.join(s.store, B, OB, 'archived-sessions.idx')).archived.indexOf(SID) !== -1);
  assert.strictEqual(r.titlesChanged, 1);
  assert.ok(r.archivedChanged >= 1);
  // A dated backup holds B's record as it was before.
  assert.strictEqual(r.fieldBackups.length, 1);
  const files = [];
  (function walk(d) {
    fs.readdirSync(d, { withFileTypes: true }).forEach((e) =>
      e.isDirectory() ? walk(path.join(d, e.name)) : files.push(path.join(d, e.name)),
    );
  })(r.fieldBackups[0]);
  const old = files.map(read).find((o) => o.title === 'admin');
  assert.ok(old && old.isArchived === false, 'the old copy of B is in the backup');
  // A second run changes nothing.
  const r2 = consolidate(s.ctx, { includeInstances: false });
  assert.strictEqual(r2.titlesChanged, 0);
  assert.strictEqual(r2.archivedChanged, 0);
  assert.strictEqual(r2.merged, 0);
});

test('a session copied into another account keeps the merged title and archive state', function (t) {
  const s = sessionStore(t);
  // A third account has no copy yet: it must receive the newest, archived record, not the old one.
  const C = 'cccccccc-0000-4000-8000-000000000003';
  const OC = 'cccccccc-0000-4000-8000-0000000000c3';
  fs.mkdirSync(path.join(s.store, C, OC), { recursive: true });
  // Make B's old copy the first one the scan meets.
  fs.renameSync(path.join(s.store, A), path.join(s.store, 'dddddddd-0000-4000-8000-000000000004'));
  consolidate(s.ctx, { includeInstances: false });
  const files = fs.readdirSync(path.join(s.store, C, OC)).filter((f) => f.indexOf('local_') === 0);
  const c = files.map((f) => read(path.join(s.store, C, OC, f))).find((o) => o.cliSessionId === 'cs-admin');
  assert.strictEqual(c.title, 'admin-old (worker, closing)');
  assert.strictEqual(c.isArchived, true);
  assert.ok(read(path.join(s.store, C, OC, 'archived-sessions.idx')).archived.indexOf(SID) !== -1);
});

test('an archive entry is matched by transcript, never by a local id two transcripts share', function (t) {
  const s = sessionStore(t);
  // Account A also holds a DIFFERENT transcript under the same local id (the app allows it): A's archive
  // index entry for that id is ambiguous there and must not archive the other transcript anywhere.
  const other = { sessionId: 'local_shared', cliSessionId: 'cs-other', title: 'other', isArchived: false };
  fs.writeFileSync(
    path.join(s.store, A, OA, 'local_shared.json'),
    JSON.stringify({ sessionId: 'local_shared', cliSessionId: 'cs-arch', title: 'arch', isArchived: false }),
  );
  fs.writeFileSync(path.join(s.store, A, OA, 'local_cs-other.json'), JSON.stringify(other));
  fs.writeFileSync(path.join(s.store, B, OB, 'local_shared.json'), JSON.stringify(other));
  fs.writeFileSync(
    path.join(s.store, A, OA, 'archived-sessions.idx'),
    JSON.stringify({ v: 1, archived: [SID, 'local_shared'] }),
  );
  const r = consolidate(s.ctx, { includeInstances: false });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.ambiguousArchive, 1, 'the shared id is reported');
  assert.strictEqual(read(path.join(s.store, B, OB, 'local_shared.json')).isArchived, false, 'cs-other stays open');
  const bIdx = read(path.join(s.store, B, OB, 'archived-sessions.idx')).archived;
  assert.ok(bIdx.indexOf(SID) !== -1, 'the real archive still travels');
  assert.strictEqual(bIdx.indexOf('local_shared'), -1, 'the shared id is not written into B');
});

test('without proof of which rename is newer, no title is changed', function (t) {
  const s = sessionStore(t);
  // B renamed on its own: neither copy names the other's title among its previous titles.
  const b = read(path.join(s.store, B, OB, SID + '.json'));
  b.title = 'admin-b';
  b.previousTitles = ['x', 'y', 'z'];
  fs.writeFileSync(path.join(s.store, B, OB, SID + '.json'), JSON.stringify(b));
  const r = consolidate(s.ctx, { includeInstances: false });
  assert.strictEqual(r.titlesChanged, 0);
  assert.strictEqual(read(path.join(s.store, B, OB, SID + '.json')).title, 'admin-b');
  assert.strictEqual(read(path.join(s.store, A, OA, SID + '.json')).title, 'admin-old (worker, closing)');
  assert.strictEqual(read(path.join(s.store, B, OB, SID + '.json')).isArchived, true, 'archive still sticky');
});

test('with the app open (fieldMerge false) no existing record is rewritten', function (t) {
  const s = sessionStore(t);
  const before = fs.readFileSync(path.join(s.store, B, OB, SID + '.json'), 'utf8');
  const r = consolidate(s.ctx, { includeInstances: false, fieldMerge: false });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(fs.readFileSync(path.join(s.store, B, OB, SID + '.json'), 'utf8'), before);
  assert.strictEqual(r.titlesChanged, 0);
});

function treeSnapshot(dir) {
  const out = {};
  (function walk(d) {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    entries.forEach(function (e) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = fs.statSync(p).mtimeMs + ':' + fs.readFileSync(p, 'utf8');
    });
  })(dir);
  return out;
}

test('the session-share dry run shows the merge and writes nothing', function (t) {
  const s = sessionStore(t);
  const before = treeSnapshot(s.ctx.home);
  const r = consolidate(s.ctx, { includeInstances: false, dryRun: true });
  assert.deepStrictEqual(treeSnapshot(s.ctx.home), before, 'nothing on disk changed');
  assert.strictEqual(r.titlesChanged, 1);
  assert.ok(r.archivedChanged >= 1);
  const f = r.fieldPlan.find((x) => x.from.title === 'admin');
  assert.deepStrictEqual(f.to, { title: 'admin-old (worker, closing)', isArchived: true });
});

test('keyflip sessions share --dry-run prints the merge and writes nothing (macOS store)', function (t) {
  if (process.platform !== 'darwin') return t.skip('the desktop app store is macOS-only');
  const s = sessionStore(t);
  const before = treeSnapshot(s.ctx.home);
  const r = spawnSync(process.execPath, [BIN, 'sessions', 'share', '--dry-run', '--no-instances'], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, {
      HOME: s.ctx.home,
      XDG_CONFIG_HOME: path.join(s.ctx.home, '.config'),
      KEYFLIP_CONFIG_DIR: s.ctx.configDir,
      KEYFLIP_TEST_CLAUDE: 'stopped',
      KEYFLIP_APP_BUNDLE: path.join(s.ctx.home, 'no-such-Claude.app'),
    }),
  });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /would change 1 title\(s\) and \d+ archive state\(s\)/);
  assert.match(r.stdout, /"admin" → "admin-old \(worker, closing\)" \[archived\]/);
  const after = treeSnapshot(s.ctx.home);
  Object.keys(before).forEach((k) => assert.strictEqual(after[k], before[k], k + ' unchanged'));
});

// ---- 3. add --app: two accounts whose slugs collide ------------------------------------------------------

const SAFE_PW = 'unit-test-safe-storage';
function tokenBlob(text) {
  const key = crypto.pbkdf2Sync(SAFE_PW, 'saltysalt', 1003, 16, 'sha1');
  const c = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  return Buffer.concat([Buffer.from('v10'), c.update(text), c.final()]).toString('base64');
}

test('add --app never saves one account into another whose slug collides with it', function (t) {
  if (process.platform !== 'darwin') return t.skip('the desktop app store is macOS-only');
  const ctx = makeCtx();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  const home = ctx.home;
  const env = Object.assign({}, process.env, {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    KEYFLIP_CONFIG_DIR: ctx.configDir,
    KEYFLIP_TEST_CLAUDE: 'stopped',
    KEYFLIP_APP_BUNDLE: path.join(home, 'no-such-Claude.app'),
    KEYFLIP_SAFE_STORAGE_PW: SAFE_PW,
  });
  const run = (args) => spawnSync(process.execPath, [BIN].concat(args), { encoding: 'utf8', env: env });
  // Slot "pat_lee" holds pat_lee@example.com (CLI + app capture).
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{"live":"TOKEN-COM"}');
  fs.writeFileSync(
    path.join(home, '.claude.json'),
    JSON.stringify({ oauthAccount: { emailAddress: 'pat_lee@example.com' }, userID: 'u1' }),
  );
  assert.strictEqual(run(['add', 'pat_lee']).status, 0);
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  const savedJson = path.join(ctx.configDir, 'app', 'pat_lee.json');
  const savedCookies = path.join(ctx.configDir, 'app', 'pat_lee.cookies');
  fs.writeFileSync(savedJson, '{"oauth:tokenCacheV2":"COM-APP"}');
  fs.writeFileSync(savedCookies, 'sessionKey COM-COOKIE');

  // The app is signed in as pat_lee@example.org — same slug "pat_lee". A copied store record under its
  // account even carries the .com address (what keyflip's session sharing does), and must not decide.
  const ACCT = '11111111-0000-4000-8000-0000000000aa';
  const ORG = '22222222-0000-4000-8000-0000000000bb';
  const appDir = path.join(home, 'Library', 'Application Support', 'Claude');
  fs.mkdirSync(path.join(appDir, 'claude-code-sessions', ACCT, ORG), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'local-agent-mode-sessions', ACCT, ORG), { recursive: true });
  fs.writeFileSync(
    path.join(appDir, 'local-agent-mode-sessions', ACCT, ORG, 'copied.json'),
    JSON.stringify({ emailAddress: 'pat_lee@example.com' }),
  );
  const cfg = {
    'oauth:tokenCacheV2': tokenBlob(
      JSON.stringify({ account: { uuid: ACCT, email_address: 'pat_lee@example.org' }, organization: { uuid: ORG } }),
    ),
  };
  cfg['dxt:allowlistLastUpdated:' + ORG] = '2026-12-01T23:20:00.000Z';
  fs.writeFileSync(path.join(appDir, 'config.json'), JSON.stringify(cfg));
  fs.writeFileSync(path.join(appDir, 'Cookies'), 'sessionKey ORG-COOKIE');

  // Named into the colliding slot: refused, the .com capture untouched.
  const named = run(['add', 'pat_lee', '--app']);
  assert.notStrictEqual(named.status, 0);
  assert.match(
    named.stderr + named.stdout,
    /signed in as pat_lee@example\.org, but slot 'pat_lee' belongs to pat_lee@example\.com/,
  );
  assert.match(named.stderr + named.stdout, /--as pat_lee/);
  assert.strictEqual(fs.readFileSync(savedJson, 'utf8'), '{"oauth:tokenCacheV2":"COM-APP"}');
  assert.strictEqual(fs.readFileSync(savedCookies, 'utf8'), 'sessionKey COM-COOKIE');

  // Auto-identified: by the live token's email, into a slot of its own.
  const auto = run(['add', '--app']);
  assert.strictEqual(auto.status, 0, auto.stderr);
  assert.match(auto.stdout, /\(pat_lee@example\.org\)/);
  assert.doesNotMatch(auto.stdout, /captured as 'pat_lee'/);
  assert.strictEqual(fs.readFileSync(savedJson, 'utf8'), '{"oauth:tokenCacheV2":"COM-APP"}', 'still untouched');

  // --as <slot> is the explicit override.
  const forced = run(['add', '--app', '--as', 'pat_lee']);
  assert.strictEqual(forced.status, 0, forced.stderr);
  assert.notStrictEqual(fs.readFileSync(savedJson, 'utf8'), '{"oauth:tokenCacheV2":"COM-APP"}');
});

test('add --app with a token that carries only the org: a copied store email never picks another slot', function (t) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'keyflip-orgonly-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ORG_LIVE = '33333333-0000-4000-8000-0000000000cc';
  const ORG_SAVED = '44444444-0000-4000-8000-0000000000dd';
  const ACCT = '55555555-0000-4000-8000-0000000000ee';
  const appDataDir = path.join(home, 'ClaudeApp');
  const configDir = path.join(home, 'keyflip');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(appDataDir, { recursive: true });
  const cfg = { 'oauth:tokenCacheV2': tokenBlob(JSON.stringify({ org: ORG_LIVE })) };
  cfg['dxt:allowlistLastUpdated:' + ORG_LIVE] = '2026-12-01T23:20:00.000Z';
  fs.writeFileSync(path.join(appDataDir, 'config.json'), JSON.stringify(cfg));
  fs.writeFileSync(path.join(appDataDir, 'Cookies'), 'sessionKey LIVE');
  // A record keyflip's sharing copied into the live account carries the OTHER account's address.
  const lam = path.join(appDataDir, 'local-agent-mode-sessions', ACCT, ORG_LIVE);
  fs.mkdirSync(lam, { recursive: true });
  fs.writeFileSync(path.join(lam, 'x.json'), JSON.stringify({ oauthAccount: { emailAddress: 'pat_lee@example.com' } }));
  fs.mkdirSync(path.join(appDataDir, 'claude-code-sessions', ACCT, ORG_LIVE), { recursive: true });
  profiles.write(configDir, {
    name: 'pat_lee',
    email: 'pat_lee@example.com',
    oauthAccount: { organizationUuid: ORG_SAVED },
    savedAt: '2020-01-01T00:00:00.000Z',
  });
  fs.mkdirSync(path.join(configDir, 'app'), { recursive: true });
  fs.writeFileSync(path.join(configDir, 'app', 'pat_lee.json'), '{"marker":"saved"}');
  const ctx = {
    home: home,
    platform: 'darwin',
    appDataDir: appDataDir,
    configDir: configDir,
    safeStoragePassword: SAFE_PW,
    now: () => '2026-01-01T00:00:00.000Z',
  };
  const auto = cli.captureApp(ctx, null);
  assert.ok(!(auto.ok && auto.name === 'pat_lee'), 'never into the other account');
  const named = cli.captureApp(ctx, 'pat_lee');
  assert.strictEqual(named.ok, false);
  assert.strictEqual(named.slotMismatch, true);
  assert.strictEqual(fs.readFileSync(path.join(configDir, 'app', 'pat_lee.json'), 'utf8'), '{"marker":"saved"}');
});
