// Black-box acceptance tests for `keyflip browser sync|status|capture` (work item
// 20261116-tarayici-oturumu). The real CLI runs against a temp HOME with fixture browser dirs, a fake
// `claude` on PATH and fixture cookie values only. A closed browser (Brave) is used wherever the
// command may legitimately touch the browser; Chrome is only used in the no --yes path.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx } from './helpers.js';
import * as browser from '../src/browser.js';
import * as cli from '../src/cli.js';
import { EXTENSION_FOLLOWS } from '../src/switchplan.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
const SECRET = 'FIXTURE-COOKIE-VALUE-9f3a';
const ORG = { alpha: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', beta: 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb' };

const DESK_UUID = 'dddddddd-3333-4333-8333-dddddddddddd'; // the Desktop folder is an account UUID, never a profile name

function sh(cmd, args, input) {
  return spawnSync(cmd, args, { encoding: 'utf8', input: input });
}

function mkHome(o) {
  o = o || {};
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-bsync-'));
  const cfg = path.join(home, '.config', 'keyflip');
  fs.mkdirSync(cfg, { recursive: true });
  ['alpha', 'beta'].forEach(function (n) {
    fs.writeFileSync(
      path.join(cfg, n + '.json'),
      JSON.stringify({
        name: n,
        email: n + '@example.com',
        schemaVersion: 1,
        oauthAccount: { emailAddress: n + '@example.com', organizationUuid: ORG[n] },
      }),
    );
  });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{"live":"x"}');
  fs.writeFileSync(
    path.join(home, '.claude.json'),
    JSON.stringify({ oauthAccount: { emailAddress: o.cli + '@example.com', organizationUuid: ORG[o.cli] } }),
  );
  // fake `claude auth status`
  const bin = path.join(home, 'fakebin');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'claude'),
    '#!/bin/sh\necho \'{"loggedIn":true,"email":"' + o.cli + '@example.com","orgId":"' + ORG[o.cli] + '"}\'\n',
    { mode: 0o755 },
  );
  if (o.desktop) {
    const app = path.join(home, 'Library', 'Application Support', 'Claude');
    fs.mkdirSync(path.join(app, 'claude-code-sessions', DESK_UUID, ORG[o.desktop]), { recursive: true });
    const k = {};
    k['dxt:allowlistLastUpdated:' + ORG[o.desktop]] = '2026-11-16T10:00:00Z';
    fs.writeFileSync(path.join(app, 'config.json'), JSON.stringify(k));
    fs.writeFileSync(path.join(app, 'Cookies'), 'sessionKey');
  }
  return { home: home, cfg: cfg, bin: bin };
}

function addBrowser(h, dir, withCookie) {
  const d = path.join(h.home, 'Library', 'Application Support', dir, 'Default');
  fs.mkdirSync(d, { recursive: true });
  const db = path.join(d, 'Cookies');
  const sql =
    'CREATE TABLE cookies (creation_utc INTEGER, host_key TEXT, top_frame_site_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, last_access_utc INTEGER, has_expires INTEGER, is_persistent INTEGER, priority INTEGER, samesite INTEGER, source_scheme INTEGER, source_port INTEGER, last_update_utc INTEGER, source_type INTEGER, has_cross_site_ancestor INTEGER);' +
    (withCookie
      ? "INSERT INTO cookies (creation_utc,host_key,name,value,encrypted_value,path) VALUES (1,'.claude.ai','stale','old',X'00','/');"
      : '');
  assert.strictEqual(sh('sqlite3', [db, sql]).status, 0);
  return db;
}

function saveSnap(h, name, id) {
  const dir = path.join(h.cfg, 'browser-sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, name + '__' + id + '.sql'),
    "INSERT INTO cookies (creation_utc,host_key,name,value,encrypted_value,path) VALUES (2,'.claude.ai','sessionKey','" +
      SECRET +
      "',X'00','/');\n",
  );
}

function kf(h, args) {
  return spawnSync(process.execPath, [BIN].concat(args), {
    encoding: 'utf8',
    stdin: 'ignore',
    env: Object.assign({}, process.env, {
      HOME: h.home,
      USERPROFILE: h.home,
      PATH: h.bin + ':' + process.env.PATH,
      XDG_CONFIG_HOME: path.join(h.home, '.config'),
      KEYFLIP_CONFIG_DIR: h.cfg,
      KEYFLIP_TEST_CLAUDE: 'stopped',
      KEYFLIP_APP_BUNDLE: path.join(h.home, 'no-such-Claude.app'),
    }),
    input: '',
  });
}

function noSecret(r) {
  if (process.env.KF_DEBUG) console.log('---', r.status, '\n' + r.stdout + r.stderr);
  assert.ok(!(r.stdout + r.stderr).includes(SECRET), 'cookie value leaked');
  assert.ok(!/sessionKey=/.test(r.stdout + r.stderr), 'sessionKey= leaked');
}

const DARWIN_SKIP = process.platform !== 'darwin' && 'macOS-only: cookie DB paths and Keychain';
const chromeUp = process.platform === 'darwin' && sh('/usr/bin/pgrep', ['-x', 'Google Chrome']).status === 0;
const braveUp = process.platform === 'darwin' && sh('/usr/bin/pgrep', ['-x', 'Brave Browser']).status === 0;

test(
  'K1: sync without --yes on a RUNNING Chrome prints the plan, exits != 0, Chrome PID unchanged',
  { skip: DARWIN_SKIP || (!chromeUp && 'Google Chrome is not running') },
  function () {
    const h = mkHome({ cli: 'alpha' });
    addBrowser(h, path.join('Google', 'Chrome'), true);
    saveSnap(h, 'alpha', 'chrome');
    const before = sh('/usr/bin/pgrep', ['-x', 'Google Chrome']).stdout;
    const r = kf(h, ['browser', 'sync', 'alpha']);
    const after = sh('/usr/bin/pgrep', ['-x', 'Google Chrome']).stdout;
    assert.notStrictEqual(r.status, 0, 'must exit non-zero');
    assert.match(r.stdout, /Plan:.*Chrome.*QUIT and reopened/);
    assert.match(r.stdout + r.stderr, /nothing was changed/i);
    assert.strictEqual(before, after, 'Chrome PID changed');
    noSecret(r);
  },
);

test(
  'K2: --yes prints the plan first, restores, then prints a verification line',
  { skip: DARWIN_SKIP || (braveUp && 'Brave Browser is running') },
  function () {
    const h = mkHome({ cli: 'alpha' });
    const db = addBrowser(h, path.join('BraveSoftware', 'Brave-Browser'), true);
    saveSnap(h, 'alpha', 'brave');
    const r = kf(h, ['browser', 'sync', 'alpha', '--yes']);
    const out = r.stdout;
    const iPlan = out.indexOf('Plan:');
    const iDone = out.search(/restored for|NOT synced/);
    const iVer = out.search(/browser session is|could not verify/);
    assert.ok(iPlan !== -1 && iDone > iPlan && iVer > iDone, 'order plan < restore < verify\n' + out);
    const rows = sh('sqlite3', [db, "SELECT name FROM cookies WHERE host_key LIKE '%claude.ai'"]).stdout;
    assert.match(rows, /sessionKey/);
    noSecret(r);
  },
);

test(
  'K7: after a restore the cookie cannot be read back: not reported as success (verified:false)',
  { skip: DARWIN_SKIP || (braveUp && 'Brave Browser is running') },
  function () {
    const h = mkHome({ cli: 'alpha' });
    addBrowser(h, path.join('BraveSoftware', 'Brave-Browser'), true);
    saveSnap(h, 'alpha', 'brave');
    const r = kf(h, ['--json', 'browser', 'sync', 'alpha', '--yes']);
    assert.ok(!/browser session is alpha/.test(r.stdout), 'claimed success');
    let j = null;
    try {
      j = JSON.parse(r.stdout.trim().split('\n').pop());
    } catch {
      /* checked below */
    }
    assert.ok(j, 'json parsed: ' + r.stdout);
    assert.strictEqual(j.verified, false);
    noSecret(r);
  },
);

test(
  'K4: CLI on alpha, desktop on beta: status names both, warns, --for picks the target',
  { skip: DARWIN_SKIP },
  function () {
    const h = mkHome({ cli: 'alpha', desktop: 'beta' });
    addBrowser(h, path.join('BraveSoftware', 'Brave-Browser'), false);
    const r = kf(h, ['browser', 'status']);
    assert.match(r.stdout, /CLI account:.*alpha@example\.com/);
    assert.match(r.stdout, /Desktop account:.*beta@example\.com/);
    assert.match(r.stdout, /DIFFERENT/);
    const t = function (f) {
      const x = kf(h, ['--json', 'browser', 'status', '--for', f]);
      return JSON.parse(x.stdout.trim().split('\n').pop());
    };
    assert.strictEqual(t('desktop').target, 'beta');
    assert.strictEqual(t('cli').target, 'alpha');
    assert.strictEqual(t('beta').target, 'beta');
    noSecret(r);
  },
);

test(
  'K4b: sync with differing surfaces and no --for does not guess and exits != 0',
  { skip: DARWIN_SKIP },
  function () {
    const h = mkHome({ cli: 'alpha', desktop: 'beta' });
    addBrowser(h, path.join('BraveSoftware', 'Brave-Browser'), true);
    saveSnap(h, 'alpha', 'brave');
    saveSnap(h, 'beta', 'brave');
    const r = kf(h, ['browser', 'sync', '--yes']);
    assert.notStrictEqual(r.status, 0);
    assert.match(r.stdout, /--for/);
    assert.ok(!/restored for/.test(r.stdout));
  },
);

test(
  'K5c: sync with an unknown positional account fails and leaves the cookie DB untouched',
  { skip: DARWIN_SKIP },
  function () {
    const h = mkHome({ cli: 'alpha' });
    const db = addBrowser(h, path.join('BraveSoftware', 'Brave-Browser'), true);
    saveSnap(h, 'alpha', 'brave');
    const r = kf(h, ['browser', 'sync', 'betta', '--yes']);
    assert.notStrictEqual(r.status, 0);
    assert.match(r.stdout + r.stderr, /no such saved account/);
    const rows = sh('sqlite3', [db, "SELECT name FROM cookies WHERE host_key LIKE '%claude.ai'"]).stdout.trim();
    assert.strictEqual(rows, 'stale', 'cookie DB must be untouched');
  },
);

test(
  'K5: account with no saved session: nothing restored, two steps printed, exit != 0',
  { skip: DARWIN_SKIP },
  function () {
    const h = mkHome({ cli: 'alpha' });
    const db = addBrowser(h, path.join('BraveSoftware', 'Brave-Browser'), true);
    const r = kf(h, ['browser', 'sync', '--for', 'beta', '--yes']);
    assert.notStrictEqual(r.status, 0);
    assert.match(r.stdout, /no saved browser session for/);
    assert.match(r.stdout, /1\. .*sign into claude\.ai/i);
    assert.match(r.stdout, /2\. .*keyflip browser capture --account/);
    const rows = sh('sqlite3', [db, "SELECT name FROM cookies WHERE host_key LIKE '%claude.ai'"]).stdout.trim();
    assert.strictEqual(rows, 'stale', 'cookie DB must be untouched');
  },
);

test('K5b: another account snapshot is never loaded for the target', { skip: DARWIN_SKIP }, function () {
  const h = mkHome({ cli: 'alpha' });
  const db = addBrowser(h, path.join('BraveSoftware', 'Brave-Browser'), true);
  saveSnap(h, 'alpha', 'brave'); // alpha has one, beta does not
  const r = kf(h, ['browser', 'sync', 'beta', '--yes']);
  assert.notStrictEqual(r.status, 0);
  assert.ok(!/sessionKey/.test(sh('sqlite3', [db, 'SELECT name FROM cookies']).stdout));
});

test(
  'K6: capture --account with an unreadable/other-account browser saves nothing and exits != 0',
  { skip: DARWIN_SKIP },
  function () {
    const h = mkHome({ cli: 'alpha' });
    addBrowser(h, path.join('BraveSoftware', 'Brave-Browser'), true); // no readable claude session
    const r = kf(h, ['browser', 'capture', '--account', 'beta']);
    assert.notStrictEqual(r.status, 0);
    assert.ok(!fs.existsSync(path.join(h.cfg, 'browser-sessions', 'beta__brave.sql')));
    noSecret(r);
  },
);

test(
  'K6b: list shows web check for an account with a saved session, dash for one without',
  { skip: DARWIN_SKIP },
  function () {
    const h = mkHome({ cli: 'alpha' });
    addBrowser(h, path.join('BraveSoftware', 'Brave-Browser'), false);
    saveSnap(h, 'beta', 'brave');
    const r = kf(h, ['list']);
    const line = function (n) {
      return r.stdout.split('\n').filter(function (l) {
        return l.indexOf(n + '@example.com') !== -1 || new RegExp('\\b' + n + '\\b').test(l);
      })[0];
    };
    assert.match(line('beta'), /web ✓/, r.stdout);
    assert.match(line('alpha'), /web —/, r.stdout);
  },
);

test(
  'K3: MCP keyflip_browser_sync without confirm leaves a running Chrome alone, with a plan; description says restart',
  { skip: DARWIN_SKIP || (!chromeUp && 'Google Chrome is not running') },
  async function () {
    const h = mkHome({ cli: 'alpha' });
    addBrowser(h, path.join('Google', 'Chrome'), true);
    saveSnap(h, 'alpha', 'chrome');
    const before = sh('/usr/bin/pgrep', ['-x', 'Google Chrome']).stdout;
    const msgs = [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'keyflip_browser_sync', arguments: { name: 'alpha' } },
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'keyflip_browser_sync', arguments: { name: 'alpha', confirm: false } },
      },
    ];
    const r = spawnSync(process.execPath, [BIN, 'mcp'], {
      encoding: 'utf8',
      input:
        msgs
          .map(function (m) {
            return JSON.stringify(m);
          })
          .join('\n') + '\n',
      timeout: 120000, // a kill cap only: under load the MCP server takes long to answer, and a kill leaves stdout empty
      env: Object.assign({}, process.env, {
        HOME: h.home,
        USERPROFILE: h.home,
        PATH: h.bin + ':' + process.env.PATH,
        XDG_CONFIG_HOME: path.join(h.home, '.config'),
        KEYFLIP_CONFIG_DIR: h.cfg,
        KEYFLIP_TEST_CLAUDE: 'stopped',
      }),
    });
    assert.ok(!r.error, 'the MCP child ran to its end: ' + (r.error && r.error.message));
    const after = sh('/usr/bin/pgrep', ['-x', 'Google Chrome']).stdout;
    const by = {};
    r.stdout
      .split('\n')
      .filter(Boolean)
      .forEach(function (l) {
        const m = JSON.parse(l);
        if (m.id) by[m.id] = m;
      });
    const tool = by[2].result.tools.filter(function (t) {
      return t.name === 'keyflip_browser_sync';
    })[0];
    assert.match(tool.description, /restart/i);
    assert.strictEqual(before, after, 'Chrome PID changed');
    [3, 4].forEach(function (i) {
      const t = JSON.stringify(by[i]);
      assert.ok(!/"synced":\[\\?"/.test(t), 'nothing synced: ' + t);
      assert.ok(!t.includes(SECRET));
    });
    if (process.env.KF_DEBUG) console.log(JSON.stringify(by[3]).slice(0, 600));
  },
);

// ---- FAB-2284: hermetic CLI tests with stubbed browser + verify (no network, no real browser) ----

async function runCliInProcess(argv, ctx) {
  const outChunks = [];
  const errChunks = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  const prevExit = process.exitCode;
  process.stdout.write = function (c, enc, cb) {
    if (typeof c === 'string') {
      outChunks.push(c);
      if (typeof enc === 'function') enc();
      else if (typeof cb === 'function') cb();
      return true;
    }
    return origOut(c, enc, cb);
  };
  process.stderr.write = function (c, enc, cb) {
    if (typeof c === 'string') {
      errChunks.push(c);
      if (typeof enc === 'function') enc();
      else if (typeof cb === 'function') cb();
      return true;
    }
    return origErr(c, enc, cb);
  };
  process.exitCode = 0;
  let exitCode;
  try {
    await cli.main(argv, ctx);
    exitCode = process.exitCode || 0;
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
    process.exitCode = prevExit;
  }
  return {
    stdout: outChunks.join(''),
    stderr: errChunks.join(''),
    exitCode: exitCode,
  };
}

function makeCliBrowserCtx(o) {
  o = o || {};
  const ctx = makeCtx({ platform: 'darwin' });
  fs.mkdirSync(ctx.claudeDir, { recursive: true });
  fs.writeFileSync(path.join(ctx.claudeDir, '.credentials.json'), '{"live":"x"}');
  ['gmail', 'yahoo'].forEach(function (n) {
    const org = n === 'gmail' ? '11111111-1111-4111-8111-111111111111' : '22222222-2222-4222-8222-222222222222';
    fs.writeFileSync(
      path.join(ctx.configDir, n + '.json'),
      JSON.stringify({
        name: n,
        email: n + '@example.com',
        oauthAccount: { emailAddress: n + '@example.com', organizationUuid: org },
      }),
    );
  });
  const orgMap = {
    gmail: '11111111-1111-4111-8111-111111111111',
    yahoo: '22222222-2222-4222-8222-222222222222',
  };
  const snapDir = path.join(ctx.configDir, 'browser-sessions');
  fs.mkdirSync(snapDir, { recursive: true });
  fs.writeFileSync(path.join(snapDir, 'yahoo__chrome.sql'), "INSERT INTO cookies VALUES('yahoo');\n");
  let liveJar =
    o.jar !== undefined
      ? o.jar
      : { cookie: 'sessionKey=' + SECRET + '; lastActiveOrg=' + orgMap.gmail, org: orgMap.gmail };
  const b = { id: 'chrome', name: 'Chrome', proc: 'Google Chrome', cookies: path.join(ctx.home, 'Cookies') };
  ctx.browser = {
    supported: function () {
      return true;
    },
    installed: function () {
      return [b];
    },
    readClaudeCookies: function () {
      return liveJar;
    },
    loadSession: function (dir, name, brEntry) {
      try {
        return fs.readFileSync(browser.sessionStorePath(dir, name, brEntry.id), 'utf8');
      } catch {
        return null;
      }
    },
    readSessionMeta: browser.readSessionMeta,
    markSessionStale: browser.markSessionStale,
    isRunning: function () {
      return false;
    },
    quit: function () {},
    reopen: function () {},
    saveSession: function () {
      return true;
    },
    restoreClaudeCookies: function () {
      liveJar = { cookie: 'sessionKey=' + SECRET + '; lastActiveOrg=' + orgMap.yahoo, org: orgMap.yahoo };
      return { ok: true };
    },
  };
  ctx.run = function (cmd, args) {
    if (cmd === 'claude' && args && args[0] === 'auth') {
      return {
        code: 0,
        stdout: JSON.stringify({ loggedIn: true, email: 'yahoo@example.com', orgId: orgMap.yahoo }),
        stderr: '',
      };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  ctx.sleep = async function () {};
  ctx.verifyBrowser = o.verify;
  return { ctx: ctx, orgMap: orgMap };
}

function assertNoBrowserLeaks(text, orgMap) {
  assert.ok(!text.includes(SECRET), 'cookie value leaked');
  assert.ok(!/sessionKey=/i.test(text), 'sessionKey= leaked');
  assert.ok(!text.includes('yahoo@example.com'), 'full email leaked: ' + text);
  assert.ok(!text.includes('gmail@example.com'), 'full email leaked: ' + text);
  assert.ok(!text.includes(orgMap.yahoo), 'yahoo org uuid leaked');
  assert.ok(!text.includes(orgMap.gmail), 'gmail org uuid leaked');
}

test('CLI --only browser with stale 403 snapshot exits 1, prints FAIL fresh-login line, marks stale, leaks nothing', async function () {
  const { ctx, orgMap } = makeCliBrowserCtx({
    verify: async function () {
      throw Object.assign(new Error('403 Forbidden'), { status: 403 });
    },
  });
  const r = await runCliInProcess(['yahoo', '--only', 'browser'], ctx);
  const out = r.stdout + r.stderr;
  assert.strictEqual(r.exitCode, 1);
  assert.match(out, /FAIL.*Chrome/i);
  assert.match(out, /fresh login needed: open claude\.ai in Chrome and sign in, then `keyflip browser sync`/);
  assert.ok(!/Browser claude\.ai is on:/.test(out), 'must not claim success');
  const meta = browser.readSessionMeta(ctx.configDir, 'yahoo', 'chrome');
  assert.ok(meta && meta.stale === true);
  assertNoBrowserLeaks(out, orgMap);
});

test('CLI --only browser with valid snapshot prints "Browser claude.ai is on:" with domain only and exits 0', async function () {
  const { ctx, orgMap } = makeCliBrowserCtx({
    verify: async function () {
      return [{ uuid: orgMap.yahoo }];
    },
  });
  const r = await runCliInProcess(['yahoo', '--only', 'browser'], ctx);
  const out = r.stdout + r.stderr;
  assert.strictEqual(r.exitCode, 0);
  assert.match(out, /Browser claude\.ai is on:.*@example\.com/);
  assertNoBrowserLeaks(out, orgMap);
});

test('CLI --only browser with wrong org exits 1, prints FAIL fresh-login line, does not print "is on"', async function () {
  const { ctx, orgMap } = makeCliBrowserCtx({
    verify: async function () {
      return [{ uuid: orgMap.gmail }];
    },
  });
  const r = await runCliInProcess(['yahoo', '--only', 'browser'], ctx);
  const out = r.stdout + r.stderr;
  assert.strictEqual(r.exitCode, 1);
  assert.match(out, /FAIL.*Chrome/i);
  assert.match(out, /fresh login needed: open claude\.ai in Chrome and sign in, then `keyflip browser sync`/);
  assert.ok(!/Browser claude\.ai is on:/.test(out));
  assert.strictEqual(browser.readSessionMeta(ctx.configDir, 'yahoo', 'chrome').reason, 'wrong-org');
  assertNoBrowserLeaks(out, orgMap);
});

test('CLI --only browser with network error prints warning, keeps exit code 0, does not print "is on"', async function () {
  const { ctx, orgMap } = makeCliBrowserCtx({
    verify: async function () {
      throw new TypeError('network down');
    },
  });
  const r = await runCliInProcess(['yahoo', '--only', 'browser'], ctx);
  const out = r.stdout + r.stderr;
  assert.strictEqual(r.exitCode, 0);
  assert.match(out, /could not verify/i);
  assert.ok(!/Browser claude\.ai is on:/.test(out));
  assert.strictEqual(browser.readSessionMeta(ctx.configDir, 'yahoo', 'chrome'), null);
  assertNoBrowserLeaks(out, orgMap);
});

test('CLI: a switch, a capture, a sync and the status say one line about the Claude extension, only where it is', async function () {
  const line = 'Chrome: ' + EXTENSION_FOLLOWS + '.';
  const commands = [
    ['yahoo', '--only', 'browser'],
    ['browser', 'capture', 'gmail'],
    ['browser', 'sync', 'yahoo', '--yes'],
    ['browser', 'status', '--no-check'],
  ];
  for (const argv of commands) {
    for (const has of [true, false]) {
      const fresh = function () {
        const { ctx, orgMap } = makeCliBrowserCtx({ verify: async () => [{ uuid: orgMap.yahoo }] });
        // The profile of the fake browser is the temp home.
        const ext = path.join(ctx.home, 'Local Extension Settings', 'fcoeoabgfenejglbffodgkkbkcdhcgfn');
        if (has) fs.mkdirSync(ext, { recursive: true });
        return ctx;
      };
      const what = argv.join(' ') + (has ? ' with' : ' without');
      const r = await runCliInProcess(argv, fresh());
      const out = r.stdout + r.stderr;
      assert.strictEqual(r.exitCode, 0, what + '\n' + out);
      assert.strictEqual(out.split(line).length - 1, has ? 1 : 0, what + '\n' + out);
      assert.doesNotMatch(out, /reconnect|extension's (?:own )?(?:saved )?sign-in|extension sign-in/i, what);
      const json = await runCliInProcess(['--json'].concat(argv), fresh());
      assert.doesNotMatch(json.stdout, /"extension/, what);
    }
  }
});

test('CLI browser status: jar without sessionKey is "not signed in"; --json skips verify unless --check', async function () {
  let verifyCalls = 0;
  const noSession = makeCliBrowserCtx({
    jar: { cookie: 'lastActiveOrg=22222222-2222-4222-8222-222222222222', org: '22222222-2222-4222-8222-222222222222' },
    verify: async function () {
      verifyCalls++;
      return [{ uuid: '22222222-2222-4222-8222-222222222222' }];
    },
  });
  const rNoSess = await runCliInProcess(['--json', 'browser', 'status', '--check'], noSession.ctx);
  assert.strictEqual(rNoSess.exitCode, 0);
  assert.strictEqual(verifyCalls, 0);
  const jNoSess = JSON.parse(rNoSess.stdout.trim().split('\n').pop());
  assert.strictEqual(jNoSess.browsers[0].signedIn, false);
  assert.strictEqual(jNoSess.browsers[0].label, 'not signed in');
  assert.strictEqual(jNoSess.browsers[0].verified, null);

  const rNoSessHuman = await runCliInProcess(['browser', 'status'], noSession.ctx);
  assert.match(rNoSessHuman.stdout, /Chrome:\s*not signed in/);
  assert.ok(!/matches active/.test(rNoSessHuman.stdout));

  // Signed-in jar: --json defaults to verified: null without calling verify; --check enables it.
  let signedVerifyCalls = 0;
  const signed = makeCliBrowserCtx({
    verify: async function () {
      signedVerifyCalls++;
      return [{ uuid: '11111111-1111-4111-8111-111111111111' }];
    },
  });
  const rJsonOff = await runCliInProcess(['--json', 'browser', 'status'], signed.ctx);
  assert.strictEqual(signedVerifyCalls, 0);
  const jOff = JSON.parse(rJsonOff.stdout.trim().split('\n').pop());
  assert.strictEqual(jOff.browsers[0].signedIn, true);
  assert.strictEqual(jOff.browsers[0].verified, null);

  const rJsonOn = await runCliInProcess(['--json', 'browser', 'status', '--check'], signed.ctx);
  assert.strictEqual(signedVerifyCalls, 1);
  const jOn = JSON.parse(rJsonOn.stdout.trim().split('\n').pop());
  assert.strictEqual(jOn.browsers[0].verified, true);
  assert.ok(!JSON.stringify(jOn.browsers).includes(signed.orgMap.gmail), 'no org uuid in browser json');
  assert.ok(!JSON.stringify(jOn.browsers).includes('gmail@example.com'), 'no full email in browser json');

  const rHuman = await runCliInProcess(['browser', 'status'], signed.ctx);
  assert.strictEqual(signedVerifyCalls, 2, 'human output verifies by default');
  assert.match(rHuman.stdout, /verified/);
});
