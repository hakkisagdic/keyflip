// `keyflip remove <account>`: every login keyflip saved for the account goes, and nothing of another account does.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx } from './helpers.js';
import * as core from '../src/core.js';
import * as profiles from '../src/profiles.js';
import * as browser from '../src/browser.js';
import * as session from '../src/session.js';
import * as accountdir from '../src/accountdir.js';
import * as mcp from '../src/mcp.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
const blob = (n) => JSON.stringify({ claudeAiOauth: { accessToken: 'AT-' + n, refreshToken: 'RT-' + n } });

function save(ctx, name) {
  profiles.write(ctx.configDir, {
    name: name,
    email: name + '@example.com',
    oauthAccount: { accountUuid: 'uuid-' + name, emailAddress: name + '@example.com' },
  });
  ctx.store.setProfile(name, blob(name));
}
function put(ctx, rel, text) {
  const p = path.join(ctx.configDir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text === undefined ? 'secret of ' + rel : text);
}
function files(dir) {
  const out = [];
  const walk = (d, rel) =>
    fs.readdirSync(d, { withFileTypes: true }).forEach(function (e) {
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else out.push(r);
    });
  if (fs.existsSync(dir)) walk(dir, '');
  return out.sort();
}
// All that keyflip can hold of one account's browser and desktop logins. `.ext.old` and `.ext.tmp-<pid>` are what a cut
// save of the extension's state leaves.
const owned = (n) => [
  'browser-sessions/' + n + '__chrome.sql',
  'browser-sessions/' + n + '__chrome.meta.json',
  'browser-sessions/' + n + '__chrome-Profile-2.sql',
  'browser-sessions/' + n + '__chrome.ext/keyflip-ext.json',
  'browser-sessions/' + n + '__chrome.ext/Local Extension Settings/x/000003.log',
  'browser-sessions/' + n + '__chrome-Profile-2.ext.old/keyflip-ext.json',
  'browser-sessions/' + n + '__chrome.ext.tmp-4242/Local Extension Settings/x/000003.log',
  'app/' + n + '.json',
  'app/' + n + '.cookies',
  'app/' + n + '.cookies.new-4242',
  'capture-backups/' + n + '/app/2026-12-01T10-00-00-000Z/cookies',
  'capture-backups/' + n + '/browser/2026-12-01T10-00-00-000Z/chrome.sql',
  'capture-backups/' + n + '/cli/2026-12-01T10-00-00-000Z/cli.json',
];
// Names that begin or end like `work`, hold `__`, or look like one of its files.
const OTHERS = [
  'work2',
  'wor',
  'work_',
  'work__',
  'work__chrome',
  'work__b',
  'my__work',
  'work.cookies',
  'work-chrome',
];

test('removing an account takes its saved browser, desktop and backup logins, and none of another account', function () {
  for (const name of ['work'].concat(OTHERS)) {
    const ctx = makeCtx();
    const all = ['work'].concat(OTHERS);
    all.forEach(function (n) {
      save(ctx, n);
      owned(n).forEach((f) => put(ctx, f));
    });
    // Another tool's account of the same name is not this account; `.replaced` is a login nobody could name.
    const foreign = [
      'surfaces/kiro/' + name + '/auth.json',
      'surfaces/antigravity/' + name + '/token.json',
      'browser-sessions/.replaced__chrome.ext/keyflip-ext.json',
      'capture-backups/.replaced/browser/2026-12-01T10-00-00-000Z/chrome.sql',
    ];
    foreign.forEach((f) => put(ctx, f));
    const r = core.removeProfile(ctx, name);
    assert.deepStrictEqual(r.stays, [], name);
    const want = foreign.concat(
      ...all.filter((n) => n !== name).map((n) => owned(n).concat(n + '.json')),
      '.tombstones.json',
    );
    assert.deepStrictEqual(files(ctx.configDir), want.sort(), name);
    assert.ok(!fs.existsSync(path.join(ctx.configDir, 'capture-backups', name)), 'no empty folder is left');
  }
});

test('the mark of a removed account becomes "not known", so the next save does not file its extension sign-in elsewhere', function () {
  const ctx = makeCtx();
  save(ctx, 'work');
  save(ctx, 'home');
  const cut = { from: { known: true, account: 'work' }, absent: [], stores: ['s'] };
  put(ctx, 'browser-sessions/chrome.ext-owner.json', JSON.stringify({ account: 'work' }));
  put(ctx, 'browser-sessions/brave.ext-owner.json', JSON.stringify({ account: 'home' }));
  put(ctx, 'browser-sessions/edge.ext-owner.json', JSON.stringify({ account: null, restoring: cut }));
  core.removeProfile(ctx, 'work');
  const owner = (id) => browser.extensionOwner(ctx.configDir, { id: id });
  assert.deepStrictEqual(owner('chrome'), { known: true, account: null });
  assert.deepStrictEqual(owner('brave'), { known: true, account: 'home' });
  const edge = JSON.parse(fs.readFileSync(path.join(ctx.configDir, 'browser-sessions/edge.ext-owner.json'), 'utf8'));
  assert.deepStrictEqual(edge, { account: null, restoring: { ...cut, from: { known: true, account: null } } });
});

test("what is not known to be the removed account's stays and is named", function () {
  const ctx = makeCtx();
  save(ctx, 'work');
  const unsure = 'capture-backups/work/cli/2026-12-02T10-00-00-000Z';
  put(ctx, unsure + '/cli.json');
  put(ctx, unsure + '/unconfirmed.txt');
  put(ctx, 'capture-backups/work/cli/2026-12-01T10-00-00-000Z/cli.json');
  put(ctx, 'backups/cookies-2026-12-01T10-00-00-000Z');
  const stays = core.removeProfile(ctx, 'work').stays;
  assert.deepStrictEqual(
    stays.map((s) => path.relative(ctx.configDir, s.path)),
    [unsure, 'backups'],
  );
  assert.match(stays[0].why, /may be another account/);
  assert.deepStrictEqual(files(path.join(ctx.configDir, 'capture-backups')), [
    'work/cli/2026-12-02T10-00-00-000Z/cli.json',
    'work/cli/2026-12-02T10-00-00-000Z/unconfirmed.txt',
  ]);
});

test('the copies `keyflip sync pull` makes lose the removed account and keep the others', function () {
  const ctx = makeCtx();
  save(ctx, 'work');
  const entry = (n, email) => ({ name: n, email: email || n + '@example.com', cliCredentials: blob(n) });
  const copy = (accounts) => JSON.stringify({ format: 'keyflip-export', version: 1, accounts: accounts });
  put(ctx, 'pre-sync-backups/pre-sync-1.json', copy([entry('work'), entry('work2')]));
  put(ctx, 'pre-sync-backups/pre-sync-2.json', copy([entry('work')]));
  put(ctx, 'pre-sync-backups/pre-sync-3.json', copy([entry('work', 'someone@example.org')]));
  put(ctx, 'pre-sync-backups/pre-sync-4.json', '{"accounts":[');
  const stays = core.removeProfile(ctx, 'work').stays;
  const dir = path.join(ctx.configDir, 'pre-sync-backups');
  assert.deepStrictEqual(files(dir), ['pre-sync-1.json', 'pre-sync-3.json', 'pre-sync-4.json']);
  const left = JSON.parse(fs.readFileSync(path.join(dir, 'pre-sync-1.json'), 'utf8'));
  assert.deepStrictEqual(left, JSON.parse(copy([entry('work2')])));
  assert.deepStrictEqual(
    stays.map((s) => path.basename(s.path)),
    ['pre-sync-4.json'],
  );
});

test('a parallel session keeps no login of a removed account, and its end does not bring one back', function () {
  const ctx = makeCtx();
  save(ctx, 'work');
  const dir = session.prepareSession(ctx, 'work', { share: false });
  fs.mkdirSync(path.join(dir, 'projects'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'projects', 'chat.jsonl'), '{}');
  core.removeProfile(ctx, 'work');
  assert.ok(!fs.existsSync(path.join(dir, '.credentials.json')));
  assert.ok(!fs.readFileSync(path.join(dir, '.claude.json'), 'utf8').includes('work@example.com'));
  assert.ok(fs.existsSync(path.join(dir, 'projects', 'chat.jsonl')), 'its conversations stay');
  fs.writeFileSync(path.join(dir, '.credentials.json'), blob('renewed'));
  assert.strictEqual(session.syncBack(ctx, 'work'), false);
  assert.strictEqual(ctx.store.getProfile('work'), null);
});

test('on macOS a Keychain copy that stays without consent is named; the look never asks for the value', function () {
  const ctx = makeCtx({ platform: 'darwin' });
  save(ctx, 'work');
  const dir = session.prepareSession(ctx, 'work', { share: false });
  const calls = [];
  const run = (cmd, args) => {
    calls.push(args);
    return { code: 0, stdout: '', stderr: '' };
  };
  const stays = accountdir.forget(ctx, 'work', { run: run, platform: 'darwin', env: {} });
  assert.deepStrictEqual(
    stays.map((s) => s.path),
    [dir],
  );
  assert.match(stays[0].why, /Keychain, as 'Claude Code-credentials-[0-9a-f]{8}'/);
  assert.ok(calls.length && calls.every((a) => a[0] === 'find-generic-password' && a.indexOf('-w') === -1));
});

function cli(ctx, args) {
  const env = Object.assign({}, process.env, {
    HOME: ctx.home,
    USERPROFILE: ctx.home,
    KEYFLIP_CONFIG_DIR: ctx.configDir,
    XDG_CONFIG_HOME: path.join(ctx.home, '.config'),
  });
  return spawnSync(process.execPath, [BIN].concat(args), { env: env, encoding: 'utf8' });
}

test('the command says what stays, and does not take the login from under a parallel session', async function () {
  const ctx = makeCtx();
  save(ctx, 'work');
  put(ctx, 'browser-sessions/work__chrome.sql');
  put(ctx, 'backups/config-2026-12-01T10-00-00-000Z.json');
  put(ctx, 'sessions/work/sessions/' + process.pid + '.json', JSON.stringify({ pid: process.pid }));
  const no = cli(ctx, ['remove', 'work', '--yes']);
  assert.strictEqual(no.status, 1, no.stdout + no.stderr);
  assert.match(no.stdout + no.stderr, /parallel session of 'work' is running/);
  const tool = mcp.TOOLS.find((t) => t.name === 'keyflip_account_remove');
  await assert.rejects(tool.run(ctx, { name: 'work', confirm: true }), /parallel session/);
  assert.ok(profiles.exists(ctx.configDir, 'work'));
  const yes = cli(ctx, ['remove', 'work', '--force']);
  assert.strictEqual(yes.status, 0, yes.stdout + yes.stderr);
  assert.match(yes.stdout, /removed: work[\s\S]*still on this machine:[\s\S]*1 desktop app backup/);
  assert.deepStrictEqual(files(path.join(ctx.configDir, 'browser-sessions')), []);
});
