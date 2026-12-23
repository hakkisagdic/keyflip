// Tests for G7: Alfred launcher support (src/launcher.js + `keyflip launcher alfred`).
// Pure render tests inject state directly; CLI subprocess tests use temp HOME fixtures
// with KEYFLIP_TEST_OFFLINE=1 and KEYFLIP_VCS=off so no real credentials or apps are touched.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as launcher from '../src/launcher.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');

const STATE = {
  activeEmail: 'alice@example.com',
  activeProvider: null,
  accounts: [
    { name: 'alice', email: 'alice@example.com', active: true, enabled: true, fiveHourPct: 62, sevenDayPct: 28 },
    { name: 'bob', email: 'bob@example.com', active: false, enabled: true, fiveHourPct: 91, sevenDayPct: 44 },
  ],
};

function assertSafeArgs(items) {
  for (const item of items) {
    assert.strictEqual(String(item.title || '').indexOf('\n'), -1, 'title has no newline');
    assert.strictEqual(String(item.title || '').indexOf('\r'), -1, 'title has no CR');
    assert.strictEqual(String(item.subtitle || '').indexOf('\n'), -1, 'subtitle has no newline');
    if ('arg' in item) {
      assert.strictEqual(typeof item.arg, 'string', 'arg must be a string');
      assert.match(item.arg, /^[A-Za-z0-9._-]+$/, 'arg must be safe (no spaces/newlines/metachars): ' + item.arg);
    }
  }
}

test('renderAlfred default output has Active header, account items, and Rotate to next (accounts + 2)', function () {
  const res = launcher.renderAlfred(STATE, {});
  assert.ok(res && Array.isArray(res.items), 'returns { items: [...] }');
  assert.strictEqual(res.items.length, STATE.accounts.length + 2);
  assertSafeArgs(res.items);

  const first = res.items[0];
  assert.strictEqual(first.uid, 'keyflip-active');
  assert.match(first.title, /^Active: alice · 5h 62%$/);
  assert.strictEqual(first.valid, false);
  assert.ok(!('arg' in first), 'active header must not carry an arg');

  const aliceItem = res.items[1];
  assert.strictEqual(aliceItem.uid, 'keyflip-account-alice');
  assert.strictEqual(aliceItem.arg, 'alice');
  assert.strictEqual(aliceItem.valid, true);
  assert.match(aliceItem.subtitle, /5h 62%/);
  assert.match(aliceItem.subtitle, /7d 28%/);

  const bobItem = res.items[2];
  assert.strictEqual(bobItem.uid, 'keyflip-account-bob');
  assert.strictEqual(bobItem.arg, 'bob');
  assert.strictEqual(bobItem.valid, true);
  assert.match(bobItem.subtitle, /5h 91%/);
  assert.match(bobItem.subtitle, /7d 44%/);

  const rotateItem = res.items[3];
  assert.strictEqual(rotateItem.uid, 'keyflip-rotate-next');
  assert.strictEqual(rotateItem.title, 'Rotate to next');
  assert.strictEqual(rotateItem.arg, '__next__');
  assert.strictEqual(rotateItem.valid, true);
});

test('renderAlfred handles single account and empty accounts safely', function () {
  const one = launcher.renderAlfred(
    {
      activeEmail: 'alice@example.com',
      accounts: [{ name: 'alice', email: 'alice@example.com', active: true, fiveHourPct: 10, sevenDayPct: 5 }],
    },
    {},
  );
  assert.strictEqual(one.items.length, 3);
  assertSafeArgs(one.items);
  assert.strictEqual(one.items[2].uid, 'keyflip-rotate-next');
  assert.strictEqual(one.items[2].valid, false);
  assert.ok(!('arg' in one.items[2]), 'rotate item is not actionable with <2 accounts');

  const empty = launcher.renderAlfred({ accounts: [] }, {});
  assert.strictEqual(empty.items.length, 2);
  assertSafeArgs(empty.items);
  assert.strictEqual(empty.items[0].title, 'Active: none · 5h —');
  assert.strictEqual(empty.items[0].valid, false);
  assert.strictEqual(empty.items[1].valid, false);
  assert.ok(!('arg' in empty.items[1]));
});

test('renderAlfred --query filters accounts case-insensitively and handles rotate/empty match', function () {
  const byName = launcher.renderAlfred(STATE, { query: 'BOB' });
  assert.strictEqual(byName.items.length, 1);
  assert.strictEqual(byName.items[0].arg, 'bob');
  assertSafeArgs(byName.items);

  const withDomain = launcher.renderAlfred(
    {
      accounts: [
        { name: 'alice', email: 'alice@studio.dev', active: true, fiveHourPct: 20, sevenDayPct: 10 },
        { name: 'work', email: 'alice@bigcorp.com', active: false, fiveHourPct: 50, sevenDayPct: 30 },
      ],
    },
    { query: 'bigcorp' },
  );
  assert.strictEqual(withDomain.items.length, 1);
  assert.strictEqual(withDomain.items[0].arg, 'work');

  const byNext = launcher.renderAlfred(STATE, { query: 'next' });
  assert.strictEqual(byNext.items.length, 1);
  assert.strictEqual(byNext.items[0].uid, 'keyflip-rotate-next');
  assert.strictEqual(byNext.items[0].arg, '__next__');

  const byRotate = launcher.renderAlfred(STATE, { query: 'rotate' });
  assert.strictEqual(byRotate.items.length, 1);
  assert.strictEqual(byRotate.items[0].uid, 'keyflip-rotate-next');

  const none = launcher.renderAlfred(STATE, { query: 'zzz-no-match' });
  assert.deepStrictEqual(none, { items: [] });
});

test('renderAlfred sanitizes hostile display emails and disables invalid account names', function () {
  const hostileState = {
    activeEmail: 'work@example.com',
    accounts: [
      {
        name: 'work',
        email: 'a@x.com; rm -rf /\n$(whoami)\x1b[31m',
        active: true,
        fiveHourPct: 12,
        sevenDayPct: 4,
      },
      { name: 'evil; rm -rf /\n', email: 'evil@example.com', active: false, fiveHourPct: 5, sevenDayPct: 1 },
      { name: '$(id)', email: 'id@example.com', active: false, fiveHourPct: 5, sevenDayPct: 1 },
      { name: '__proto__', email: 'proto@example.com', active: false, fiveHourPct: 5, sevenDayPct: 1 },
    ],
  };
  const res = launcher.renderAlfred(hostileState, {});
  assert.strictEqual(res.items.length, 6);
  assertSafeArgs(res.items);

  const work = res.items[1];
  assert.strictEqual(work.uid, 'keyflip-account-work');
  assert.strictEqual(work.arg, 'work');
  assert.strictEqual(work.valid, true);
  assert.ok(work.subtitle.indexOf('\x1b') === -1, 'control chars stripped');

  for (const idx of [2, 3, 4]) {
    const bad = res.items[idx];
    assert.strictEqual(bad.valid, false);
    assert.ok(!('arg' in bad), 'invalid account name must never emit an arg');
  }
});

function setupFixtureHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-launcher-'));
  t.after(function () {
    fs.rmSync(home, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.config', 'keyflip'), { recursive: true });
  return home;
}

function loginAs(home, email, userID, token) {
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), JSON.stringify({ live: token }));
  fs.writeFileSync(
    path.join(home, '.claude.json'),
    JSON.stringify({ oauthAccount: { emailAddress: email }, userID: userID }),
  );
}

function runCli(home, args, extraEnv, opts) {
  opts = opts || {};
  return spawnSync(process.execPath, [BIN].concat(args), {
    encoding: 'utf8',
    cwd: opts.cwd || home,
    env: Object.assign(
      {},
      process.env,
      {
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: path.join(home, '.config'),
        KEYFLIP_CONFIG_DIR: path.join(home, '.config', 'keyflip'),
        APPDATA: path.join(home, 'AppData', 'Roaming'),
        KEYFLIP_TEST_CLAUDE: 'stopped',
        KEYFLIP_TEST_OFFLINE: '1',
        KEYFLIP_APP_BUNDLE: path.join(home, 'no-such-Claude.app'),
        KEYFLIP_VCS: 'off',
      },
      extraEnv || {},
    ),
  });
}

function seedTwoAccounts(home) {
  loginAs(home, 'alice@example.com', 'u1', 'TOKEN-ALICE');
  const a1 = runCli(home, ['add']);
  assert.strictEqual(a1.status, 0, a1.stderr);
  loginAs(home, 'bob@example.com', 'u2', 'TOKEN-BOB');
  const a2 = runCli(home, ['add']);
  assert.strictEqual(a2.status, 0, a2.stderr);
}

function currentCliEmail(home) {
  const r = runCli(home, ['status', '--json']);
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout).cli.email;
}

test('CLI: launcher alfred listing, query, run, policy deny, next, and menubar parity', function (t) {
  const home = setupFixtureHome(t);
  seedTwoAccounts(home);
  assert.strictEqual(currentCliEmail(home), 'bob@example.com');

  const menubarBefore = runCli(home, ['menubar']);
  assert.strictEqual(menubarBefore.status, 0, menubarBefore.stderr);

  // 1. Valid JSON, items.length === accounts + 2
  const listRes = runCli(home, ['launcher', 'alfred']);
  assert.strictEqual(listRes.status, 0, listRes.stderr);
  const parsed = JSON.parse(listRes.stdout);
  assert.strictEqual(parsed.items.length, 4);
  assertSafeArgs(parsed.items);

  // keyflip menubar output remains byte-identical after launcher alfred
  const menubarMid = runCli(home, ['menubar']);
  assert.strictEqual(menubarMid.status, 0, menubarMid.stderr);
  assert.strictEqual(menubarMid.stdout, menubarBefore.stdout);

  // 2. --query filtering
  const qAli = runCli(home, ['launcher', 'alfred', '--query', 'ali']);
  assert.strictEqual(qAli.status, 0, qAli.stderr);
  const parsedAli = JSON.parse(qAli.stdout);
  assert.strictEqual(parsedAli.items.length, 1);
  assert.strictEqual(parsedAli.items[0].arg, 'alice');

  const qNone = runCli(home, ['launcher', 'alfred', '--query', 'nope']);
  assert.strictEqual(qNone.status, 0, qNone.stderr);
  assert.deepStrictEqual(JSON.parse(qNone.stdout), { items: [] });

  // 3. --run <unknown> and invalid name exit non-zero and change nothing
  const unknownRes = runCli(home, ['launcher', 'alfred', '--run', 'unknown-acct']);
  assert.notStrictEqual(unknownRes.status, 0);
  assert.strictEqual(currentCliEmail(home), 'bob@example.com');

  const badNameRes = runCli(home, ['launcher', 'alfred', '--run', 'bad;name']);
  assert.notStrictEqual(badNameRes.status, 0);
  assert.strictEqual(currentCliEmail(home), 'bob@example.com');

  // 4. --run <name> switches active account
  const runAlice = runCli(home, ['launcher', 'alfred', '--run', 'alice']);
  assert.strictEqual(runAlice.status, 0, runAlice.stderr);
  assert.strictEqual(currentCliEmail(home), 'alice@example.com');

  // 5. Policy deny is respected unless --force is passed
  const workDir = path.join(home, 'restricted-work');
  fs.mkdirSync(workDir, { recursive: true });
  const addPolicy = runCli(home, ['policy', 'deny', '--cwd', workDir, '--account', 'bob']);
  assert.strictEqual(addPolicy.status, 0, addPolicy.stderr);

  const denied = runCli(home, ['launcher', 'alfred', '--run', 'bob'], {}, { cwd: workDir });
  assert.notStrictEqual(denied.status, 0);
  assert.strictEqual(currentCliEmail(home), 'alice@example.com');

  const forced = runCli(home, ['launcher', 'alfred', '--run', 'bob', '--force'], {}, { cwd: workDir });
  assert.strictEqual(forced.status, 0, forced.stderr);
  assert.strictEqual(currentCliEmail(home), 'bob@example.com');

  // 6. --next rotates like keyflip next, and --run __next__ rotates too
  const nextRes = runCli(home, ['launcher', 'alfred', '--next']);
  assert.strictEqual(nextRes.status, 0, nextRes.stderr);
  assert.strictEqual(currentCliEmail(home), 'alice@example.com');

  const nextSentinelRes = runCli(home, ['launcher', 'alfred', '--run', '__next__']);
  assert.strictEqual(nextSentinelRes.status, 0, nextSentinelRes.stderr);
  assert.strictEqual(currentCliEmail(home), 'bob@example.com');

  // 7. Never closes apps: running Claude still switches in place; --restart is refused
  const whileRunning = runCli(home, ['launcher', 'alfred', '--run', 'alice'], { KEYFLIP_TEST_CLAUDE: 'running' });
  assert.strictEqual(whileRunning.status, 0, whileRunning.stderr);
  assert.strictEqual(currentCliEmail(home), 'alice@example.com');

  const refuseRestart = runCli(home, ['launcher', 'alfred', '--run', 'bob', '--restart']);
  assert.notStrictEqual(refuseRestart.status, 0);
  assert.strictEqual(currentCliEmail(home), 'alice@example.com');

  // 8. Switch back to bob and verify keyflip menubar output is still byte-identical
  const backToBob = runCli(home, ['launcher', 'alfred', '--run', 'bob']);
  assert.strictEqual(backToBob.status, 0, backToBob.stderr);
  const menubarAfter = runCli(home, ['menubar']);
  assert.strictEqual(menubarAfter.status, 0, menubarAfter.stderr);
  assert.strictEqual(menubarAfter.stdout, menubarBefore.stdout);
});
