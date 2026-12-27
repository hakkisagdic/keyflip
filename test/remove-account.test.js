// `keyflip remove <account>`: every login keyflip saved for the account goes, and nothing of another account does.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { PassThrough } from 'stream';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx, tmpdir } from './helpers.js';
import * as appauth from '../src/appauth.js';
import * as core from '../src/core.js';
import * as profiles from '../src/profiles.js';
import * as savedlogin from '../src/savedlogin.js';
import * as secretpaths from '../src/secretpaths.js';
import * as session from '../src/session.js';
import * as accountdir from '../src/accountdir.js';
import * as mcp from '../src/mcp.js';
import * as menu from '../src/menu.js';
import * as migrate from '../src/migrate.js';
import * as identity from '../src/identity.js';
import { HybridStore, KeychainStore, FileStore } from '../src/stores/index.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
const blob = (n) => JSON.stringify({ claudeAiOauth: { accessToken: 'FAKE-AT-' + n, refreshToken: 'FAKE-RT-' + n } });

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
// All that keyflip can hold of one account's browser and desktop logins. `.ext` is a copy of the Claude extension's data
// by an older keyflip, `.ext.old` and `.ext.tmp-<pid>` what a cut save of it left; `.tmp-<pid>-<n>`, `.old` and
// `.unfinished-<pid>-<x>` what a cut save of the desktop login does.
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
  'app/' + n + '.json.tmp-4242-1',
  'app/' + n + '.cookies.tmp-4242-2',
  'app/' + n + '.json.old',
  'kept-logins/' + n + '/app/.unfinished-999999999-ab/app.json', // no process has this number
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
    // Another tool's account of the same name is not this account; `.replaced` and `.unknown` are logins nobody could name.
    const foreign = [
      'surfaces/kiro/' + name + '/auth.json',
      'surfaces/antigravity/' + name + '/token.json',
      'browser-sessions/.replaced__chrome.ext/keyflip-ext.json',
      'kept-logins/.unknown/app/2026-12-01T10-00-00-000Z/cookies',
      'capture-backups/.replaced/browser/2026-12-01T10-00-00-000Z/chrome.sql',
    ];
    foreign.forEach((f) => put(ctx, f));
    const r = core.removeProfile(ctx, name);
    // It may be this account's login, so it is named.
    assert.deepStrictEqual(
      r.stays.map((s) => path.relative(ctx.configDir, s.path).split(path.sep).join('/')),
      ['kept-logins/.unknown/app', 'capture-backups/.replaced/browser', 'browser-sessions/.replaced__chrome.ext'],
      name,
    );
    assert.match(r.stays[0].why, /^1 desktop login\(s\).*do not say whose/);
    assert.match(r.stays[1].why, /^1 browser login\(s\).*do not say whose/);
    const want = foreign.concat(
      ...all.filter((n) => n !== name).map((n) => owned(n).concat(n + '.json')),
      '.tombstones.json',
    );
    assert.deepStrictEqual(files(ctx.configDir), want.sort(), name);
    ['capture-backups', 'kept-logins'].forEach((d) =>
      assert.ok(!fs.existsSync(path.join(ctx.configDir, d, name)), 'no empty folder is left'),
    );
  }
});

test('a kept login is never versioned or backed up', function () {
  assert.ok(secretpaths.SECRET_DIRS.includes(savedlogin.ROOT));
});

test('of the kept copies of its desktop login, a removed account loses the renewed ones, and the others are named', function () {
  const ctx = makeCtx();
  save(ctx, 'work');
  const login = { account: 'work', kind: 'app', parts: { 'app.json': appauth.profilePath(ctx, 'work') } };
  const write = (text, same) =>
    savedlogin.save(ctx, login, { 'app.json': text }, { owner: 'account', holds: true, same: same });
  write('first', false);
  const renewed = write('second', true).kept;
  const replaced = write('third', false).kept;
  assert.deepStrictEqual(
    core.removeProfile(ctx, 'work').stays.map((s) => s.path),
    [replaced],
  );
  assert.deepStrictEqual([renewed, replaced].map(fs.existsSync), [false, true]);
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
  assert.ok(!fs.existsSync(path.join(dir, '.credentials.json')), 'the login it renewed since then goes too');
  assert.ok(fs.existsSync(path.join(dir, 'projects', 'chat.jsonl')));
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

test('a folder that was signed in to another account keeps that login and is named', function () {
  const ctx = makeCtx();
  save(ctx, 'work');
  const own = accountdir.prepare(ctx, 'work', {}).dir;
  const ses = session.prepareSession(ctx, 'work', { share: false });
  const other = { accountUuid: 'uuid-other', emailAddress: 'other@example.com' };
  [own, ses].forEach(function (dir) {
    fs.writeFileSync(path.join(dir, '.credentials.json'), blob('other'));
    fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: other }));
  });
  const stays = core.removeProfile(ctx, 'work').stays;
  assert.deepStrictEqual(
    stays.map((s) => s.path),
    [own, ses],
  );
  assert.match(stays[1].why, /signed in to another account/);
  [own, ses].forEach((dir) => {
    assert.strictEqual(fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8'), blob('other'));
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, '.claude.json'), 'utf8')).oauthAccount, other);
  });
  // Nor does it go afterwards, when the session ends or the background service passes.
  assert.strictEqual(session.endSession(ctx, 'work').result, 'removed');
  assert.deepStrictEqual(accountdir.syncBackAll(ctx), [{ account: 'work', result: 'wrong-account' }]);
  [own, ses].forEach(function (dir) {
    assert.strictEqual(fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8'), blob('other'));
  });
});

test("the removed account's own login goes also from a folder that names another account", function () {
  const ctx = makeCtx();
  save(ctx, 'work');
  const ses = session.prepareSession(ctx, 'work', { share: false });
  const other = { accountUuid: 'uuid-other', emailAddress: 'other@example.com' };
  fs.writeFileSync(path.join(ses, '.claude.json'), JSON.stringify({ oauthAccount: other }));
  assert.deepStrictEqual(core.removeProfile(ctx, 'work').stays, []);
  assert.ok(!fs.existsSync(path.join(ses, '.credentials.json')));
});

test('a login file that cannot be deleted is named, and the removal goes on to its end', function (t) {
  for (const other of [false, true]) {
    const ctx = makeCtx();
    save(ctx, 'work');
    const own = accountdir.prepare(ctx, 'work', {}).dir;
    const ses = session.prepareSession(ctx, 'work', { share: false });
    const id = { accountUuid: 'uuid-other', emailAddress: 'other@example.com' };
    if (other) fs.writeFileSync(path.join(ses, '.claude.json'), JSON.stringify({ oauthAccount: id }));
    const rmSync = fs.rmSync;
    const mock = t.mock.method(fs, 'rmSync', function (p, o) {
      if (String(p).endsWith('.credentials.json')) throw Object.assign(new Error('no'), { code: 'EACCES' });
      return rmSync(p, o);
    });
    const stays = core.removeProfile(ctx, 'work').stays;
    assert.deepStrictEqual(
      stays.map((s) => s.path),
      [own, ses].map((d) => path.join(d, '.credentials.json')),
    );
    assert.match(stays[1].why, /EACCES/);
    assert.strictEqual(ctx.store.getProfile('work'), null);
    assert.ok(!profiles.exists(ctx.configDir, 'work'));
    if (!other) assert.match(session.endSession(ctx, 'work').note, /could not be deleted \(EACCES\)/);
    mock.mock.restore();
  }
});

test('a login file that could not be deleted is not saved as the next account of that name', function (t) {
  const ctx = makeCtx();
  save(ctx, 'work');
  const ses = session.prepareSession(ctx, 'work', { share: false });
  fs.writeFileSync(path.join(ses, '.credentials.json'), blob('renewed')); // by a session that was killed
  const mock = t.mock.method(fs, 'rmSync', function () {
    throw Object.assign(new Error('no'), { code: 'EPERM' });
  });
  core.removeProfile(ctx, 'work');
  mock.mock.restore();
  assert.ok(fs.existsSync(path.join(ses, '.credentials.json')));
  profiles.write(ctx.configDir, { name: 'work', email: '' });
  ctx.store.setProfile('work', blob('second'));
  session.prepareSession(ctx, 'work', { share: false });
  assert.strictEqual(ctx.store.getProfile('work'), blob('second'));
});

test('an account known by its e-mail only: a folder of another account keeps its login', function () {
  const ctx = makeCtx();
  save(ctx, 'work');
  profiles.write(ctx.configDir, { name: 'work', email: 'work@example.com', oauthAccount: {} });
  const ses = session.prepareSession(ctx, 'work', { share: false });
  fs.writeFileSync(path.join(ses, '.credentials.json'), blob('other'));
  fs.writeFileSync(path.join(ses, '.claude.json'), '{"oauthAccount":{"emailAddress":"other@example.com"}}');
  assert.deepStrictEqual(
    core.removeProfile(ctx, 'work').stays.map((s) => s.path),
    [ses],
  );
  assert.strictEqual(fs.readFileSync(path.join(ses, '.credentials.json'), 'utf8'), blob('other'));
});

test('an account of the same name removed earlier does not speak for this one', function () {
  const ctx = makeCtx();
  save(ctx, 'work');
  core.removeProfile(ctx, 'work');
  profiles.write(ctx.configDir, { name: 'work', email: '' });
  ctx.store.setProfile('work', blob('second'));
  const dir = session.prepareSession(ctx, 'work', { share: false });
  core.removeProfile(ctx, 'work');
  fs.writeFileSync(path.join(dir, '.credentials.json'), blob('second renewed'));
  const second = { accountUuid: 'uuid-second', emailAddress: 'second@example.com' };
  fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: second }));
  session.endSession(ctx, 'work');
  assert.ok(!fs.existsSync(path.join(dir, '.credentials.json')));
});

test('a copied metadata file does not cost the backups of the account its name maps to', function () {
  const ctx = makeCtx();
  save(ctx, 'work_2');
  save(ctx, 'work 2');
  const kept = 'capture-backups/work_2/cli/2026-12-01T10-00-00-000Z/cli.json';
  put(ctx, kept);
  core.removeProfile(ctx, 'work 2');
  assert.ok(fs.existsSync(path.join(ctx.configDir, kept)));
});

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

test('a keyflip job that runs on the account stops the removal, a finished one does not', async function () {
  const ctx = makeCtx();
  save(ctx, 'work');
  save(ctx, 'home');
  const job = (state) => JSON.stringify({ account: 'work', state: state, pid: process.pid });
  put(ctx, 'runner/jobs/j-20261201-000000-abcdef.json', job('running'));
  assert.match(core.removalBlocker(ctx, 'work'), /a keyflip job is running on 'work'/);
  assert.strictEqual(core.removalBlocker(ctx, 'home'), null);
  const no = cli(ctx, ['remove', 'work', '--yes']);
  assert.strictEqual(no.status, 1, no.stdout + no.stderr);
  const tool = mcp.TOOLS.find((t) => t.name === 'keyflip_account_remove');
  await assert.rejects(tool.run(ctx, { name: 'work', confirm: true }), /a keyflip job is running/);
  assert.ok(profiles.exists(ctx.configDir, 'work'));
  put(ctx, 'runner/jobs/j-20261201-000000-abcdef.json', job('done'));
  assert.strictEqual(core.removalBlocker(ctx, 'work'), null);
  put(ctx, 'pace-state.json', JSON.stringify({ starts: [{ account: 'work', attachedPid: process.pid }] }));
  assert.match(core.removalBlocker(ctx, 'work'), /a keyflip job is running on 'work'/);
});

// The menu with piped answers: [d], then the lines.
async function menuLine(ctx, answers) {
  const input = new PassThrough();
  let out = '';
  const done = menu.runMenuLine(ctx, { input: input, out: { write: (s) => (out += s) } });
  input.end(answers.join('\n') + '\n');
  await done;
  return out;
}

test('the menu asks before it deletes an account, and says what stays', async function () {
  const ctx = makeCtx();
  save(ctx, 'work');
  put(ctx, 'browser-sessions/work__chrome.sql');
  put(ctx, 'backups/config-2026-12-01T10-00-00-000Z.json');
  const no = await menuLine(ctx, ['d', '1', '', 'q']);
  assert.match(no, /Delete account work \(work@example\.com\)\? Its saved logins .* removed for good\. \[y\/N\]/);
  assert.match(no, /Cancelled\./);
  assert.ok(profiles.exists(ctx.configDir, 'work'));
  assert.deepStrictEqual(files(path.join(ctx.configDir, 'browser-sessions')), ['work__chrome.sql']);
  const yes = await menuLine(ctx, ['d', '1', 'y', 'q']);
  assert.match(yes, /removed: work\n.*still on this machine:\n.*1 desktop app backup/);
  assert.ok(!profiles.exists(ctx.configDir, 'work'));
  assert.deepStrictEqual(files(path.join(ctx.configDir, 'browser-sessions')), []);
});

test('the menu does not take the login from under a parallel session, also one that starts at the question', async function () {
  const ctx = makeCtx();
  save(ctx, 'work');
  const dir = session.prepareSession(ctx, 'work', { share: false });
  const running = 'sessions/work/sessions/' + process.pid + '.json';
  put(ctx, running, JSON.stringify({ pid: process.pid }));
  const out = await menuLine(ctx, ['d', '1', 'y', 'q']);
  assert.match(out, /Nothing was removed: a parallel session of 'work' is running/);
  assert.doesNotMatch(out, /Delete account/);
  fs.rmSync(path.join(ctx.configDir, running));

  const input = new PassThrough();
  let later = '';
  const write = function (s) {
    later += s;
    if (/Delete account/.test(s)) {
      put(ctx, running, JSON.stringify({ pid: process.pid }));
      input.end('y\nq\n');
    }
  };
  const done = menu.runMenuLine(ctx, { input: input, out: { write: write } });
  input.write('d\n1\n');
  await done;
  assert.match(later, /Nothing was removed: a parallel session of 'work' is running/);
  assert.ok(profiles.exists(ctx.configDir, 'work'));
  assert.strictEqual(fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8'), blob('work'));
});

test('the arrow-key menu shows what stays after it has cleared the screen', async function () {
  const ctx = makeCtx();
  save(ctx, 'work');
  put(ctx, 'backups/config-2026-12-01T10-00-00-000Z.json');
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => input;
  let out = '';
  const frame = () => out.slice(out.lastIndexOf('\x1b[2J'));
  const until = async function (re) {
    for (let i = 0; i < 1000 && !re.test(frame()); i++) await new Promise((r) => setTimeout(r, 10));
    assert.match(frame(), re);
  };
  const done = menu.runMenuKeys(ctx, { input: input, output: { write: (s) => (out += s) } });
  input.emit('keypress', 'd', { name: 'd' });
  await until(/Remove which/);
  input.write('1\n');
  await until(/\[y\/N\]/);
  input.write('y\n');
  await until(/No saved accounts[\s\S]*removed: work\n.*still on this machine:\n.*1 desktop app backup/);
  input.emit('keypress', 'q', { name: 'q' });
  await done;
});

test('the copies `keyflip migrate import` makes lose the login of the removed account and keep all others', function () {
  // The config folder under the home folder, and outside it.
  for (const configDir of [undefined, path.join(tmpdir(), 'kf')]) {
    const ctx = makeCtx({ configDir: configDir });
    const accounts = ['work', 'work2', 'my__work'];
    accounts.forEach(function (n) {
      save(ctx, n);
      put(ctx, 'creds/' + n + '.cred', blob(n)); // as the file store keeps it
    });
    ctx.store.setProfile('provider__work', 'FAKE-KEY');
    const bundle = { accounts: accounts.map((n) => ({ name: n })), providers: [{ name: 'work' }] };
    const copies = [1, 2].map(function () {
      const b = migrate.createImportBackup(ctx, {});
      b.start(bundle);
      return b.dir;
    });
    const holds = (dir, n) => files(dir).filter((f) => fs.readFileSync(path.join(dir, f), 'utf8') === blob(n)).length;
    copies.forEach((dir) => accounts.forEach((n) => assert.strictEqual(holds(dir, n), 2, n)));
    assert.deepStrictEqual(core.removeProfile(ctx, 'work').stays, []);
    copies.forEach(function (dir) {
      assert.strictEqual(holds(dir, 'work'), 0);
      assert.strictEqual(holds(dir, 'work2'), 2);
      assert.strictEqual(holds(dir, 'my__work'), 2);
      assert.strictEqual(fs.readFileSync(path.join(dir, 'store', 'provider__work.cred'), 'utf8'), 'FAKE-KEY');
    });
  }
});

test('a login in a `keyflip migrate import` copy that may be of another account stays and is named', function () {
  const ctx = makeCtx();
  save(ctx, 'work');
  const start = function () {
    const b = migrate.createImportBackup(ctx, {});
    b.start({ accounts: [{ name: 'work' }] });
    return b.dir;
  };
  const meta = (dir) => path.join(dir, path.relative(ctx.home, ctx.configDir), 'work.json');
  const other = start();
  fs.writeFileSync(meta(other), JSON.stringify({ name: 'work', email: 'someone@example.org' }));
  const damaged = start();
  fs.writeFileSync(meta(damaged), '{"name":');
  const stays = core.removeProfile(ctx, 'work').stays;
  assert.deepStrictEqual(
    stays.map((s) => s.path),
    [path.join(other, 'store', 'work.cred'), path.join(damaged, 'store', 'work.cred')],
  );
  assert.match(stays[0].why, /for another address/);
  assert.match(stays[1].why, /does not say whose/);
  stays.forEach((s) => assert.strictEqual(fs.readFileSync(s.path, 'utf8'), blob('work')));
});

// The addresses of the login in a copy and of the account that is removed: one is empty, or both are.
const UNSURE = [
  ['work@example.com', ''],
  ['', 'work@example.com'],
  ['', ''],
];
const record = (ctx, email) => profiles.write(ctx.configDir, { name: 'work', email: email, oauthAccount: {} });
const under = (dir, stays) => stays.map((s) => path.relative(dir, s.path).split(path.sep).join('/')).sort();

test('a login in a `keyflip migrate import` copy stays and is named when one of the two addresses is empty', function () {
  for (const [then, now] of UNSURE) {
    const ctx = makeCtx();
    ctx.store.setProfile('work', blob('work'));
    put(ctx, 'creds/work.cred', blob('work'));
    record(ctx, then);
    const b = migrate.createImportBackup(ctx, {});
    b.start({ accounts: [{ name: 'work' }] });
    ctx.store.setProfile('work', blob('imported'));
    record(ctx, now);
    const stays = core.removeProfile(ctx, 'work').stays;
    const both = ['.config/keyflip/creds/work.cred', 'store/work.cred'];
    assert.deepStrictEqual(under(b.dir, stays), both, then + '|' + now);
    stays.forEach(function (s) {
      assert.match(s.why, now ? /does not say whose login/ : /has no saved address/);
      assert.strictEqual(fs.readFileSync(s.path, 'utf8'), blob('work'));
    });
  }
});

test('an entry in a `keyflip sync pull` copy stays and is named when one of the two addresses is empty', function () {
  for (const [then, now] of UNSURE) {
    const ctx = makeCtx();
    ctx.store.setProfile('work', blob('imported'));
    record(ctx, now);
    const copy = JSON.stringify({ accounts: [{ name: 'work', email: then, cliCredentials: blob('work') }] });
    put(ctx, 'pre-sync-backups/pre-sync-1.json', copy);
    const stays = core.removeProfile(ctx, 'work').stays;
    assert.deepStrictEqual(under(ctx.configDir, stays), ['pre-sync-backups/pre-sync-1.json'], then + '|' + now);
    assert.match(stays[0].why, /no address says whose it is/);
    assert.strictEqual(fs.readFileSync(stays[0].path, 'utf8'), copy);
  }
});

test('the login is found in a `keyflip migrate import` copy made before the config folder was moved', function () {
  // The old config folder under the home folder, and outside it.
  for (const outside of [false, true]) {
    const home = tmpdir();
    const old = path.join(outside ? tmpdir() : home, 'old-kf');
    const ctx = makeCtx({ home: home, configDir: old });
    const accounts = ['work', 'my__work'];
    accounts.forEach(function (n) {
      save(ctx, n);
      put(ctx, 'creds/' + n + '.cred', blob(n));
    });
    const stamps = [1, 2].map(function () {
      const b = migrate.createImportBackup(ctx, {});
      b.start({ accounts: accounts.map((n) => ({ name: n })) });
      return path.basename(b.dir);
    });
    ctx.configDir = path.join(home, 'new-kf');
    fs.renameSync(old, ctx.configDir);
    const [known, lost] = stamps.map((s) => path.join(ctx.configDir, 'migrate-backups', s));
    const holds = (dir, n) => files(dir).filter((f) => fs.readFileSync(path.join(dir, f), 'utf8') === blob(n));
    // The second copy lost the record that says whose the login is.
    const rec = files(lost).filter((f) => /[/_]work\.json$/.test(f) && !f.endsWith('my__work.json'));
    assert.strictEqual(rec.length, 1);
    fs.rmSync(path.join(lost, rec[0]));
    const kept = holds(lost, 'work');
    assert.strictEqual(kept.length, 2);

    const stays = core.removeProfile(ctx, 'work').stays;
    assert.deepStrictEqual(holds(known, 'work'), []);
    assert.deepStrictEqual(under(lost, stays), kept);
    assert.deepStrictEqual(holds(lost, 'work'), kept);
    [known, lost].forEach((dir) => assert.strictEqual(holds(dir, 'my__work').length, 2));
  }
});

// A Mac whose logins are in files now, with what the Keychain holds from before. `answer`: what it says to every call.
function macWithFiles(items, answer) {
  const ctx = makeCtx({ platform: 'darwin' });
  ctx.store = new FileStore({ credsFilePath: ctx.credsFilePath, profileCredDir: path.join(ctx.configDir, 'creds') });
  ctx.keychainRunner = function (_cmd, args) {
    const item = args[args.indexOf('-s') + 1];
    const said = { code: 0, stdout: '', stderr: '', timedOut: false };
    if (answer) return Object.assign(said, answer);
    if (!(item in items)) return Object.assign(said, { code: 44 });
    if (args[0] === 'delete-generic-password') delete items[item];
    else said.stdout = items[item] + '\n';
    return said;
  };
  save(ctx, 'work');
  return ctx;
}
const ITEMS = ['keyflip:work', 'keyflip:longlived__work'];

test('on macOS with the file store a login that is only in the Keychain goes when it is proven, else it is named', function () {
  const removed = function (items, answer, prepare) {
    const ctx = macWithFiles(items, answer);
    ctx.store.delProfile('work'); // saved before Claude had a credentials file, or never with a login of its own
    if (prepare) prepare(ctx);
    return core.removeProfile(ctx, 'work').stays.map((s) => s.path);
  };
  const items = { 'keyflip:work': blob('work'), 'keyflip:longlived__work': blob('year'), 'keyflip:home': blob('home') };
  // No file of the account is no proof: the name may have been another account's when the item was saved.
  assert.deepStrictEqual(removed(items), ITEMS);
  assert.deepStrictEqual(removed(items), ITEMS, 'nor on a second removal');
  assert.strictEqual(Object.keys(items).length, 3);
  const proven = (ctx) =>
    put(
      ctx,
      identity.CACHE_FILE,
      JSON.stringify({
        [identity.fingerprints(blob('work')).access]: { source: 'token-profile', email: 'work@example.com', at: 1 },
      }),
    );
  assert.deepStrictEqual(removed(items, null, proven), ['keyflip:longlived__work']);
  assert.deepStrictEqual(Object.keys(items), ['keyflip:longlived__work', 'keyflip:home']);
  assert.deepStrictEqual(removed({}), [], 'no such item');
  assert.deepStrictEqual(removed({}, { code: 36, stderr: 'refused' }), ITEMS);
  assert.deepStrictEqual(removed({}, { code: 1, timedOut: true }), ITEMS);
});

test('on macOS an older Keychain login beside the one in the file goes only when it is certainly the same account', function () {
  const removed = function (held, answer, prepare) {
    const items = { 'keyflip:work': held };
    const ctx = macWithFiles(items, answer);
    if (prepare) prepare(ctx);
    const stays = core.removeProfile(ctx, 'work').stays;
    assert.ok(!fs.existsSync(path.join(ctx.configDir, 'creds', 'work.cred')));
    return { left: Object.values(items), stays: stays };
  };
  const older = blob('older');
  const endpointSaid = (email) => (ctx) =>
    put(
      ctx,
      identity.CACHE_FILE,
      JSON.stringify({ [identity.fingerprints(older).access]: { source: 'token-profile', email: email, at: 1 } }),
    );
  const unsure = removed(older);
  assert.deepStrictEqual(unsure.left, [older], 'nobody can tell whose it is');
  assert.deepStrictEqual(
    unsure.stays.map((s) => s.path),
    ['keyflip:work'],
  );
  assert.match(unsure.stays[0].why, /may be another account's/);
  assert.deepStrictEqual(removed(older, null, endpointSaid('someone@example.org')).left, [older]);
  assert.deepStrictEqual(removed(older, null, endpointSaid('Work@example.com')), { left: [], stays: [] });
  const renewed = JSON.stringify({ claudeAiOauth: { accessToken: 'FAKE-AT-before', refreshToken: 'FAKE-RT-work' } });
  assert.deepStrictEqual(removed(renewed), { left: [], stays: [] }, 'the same refresh token');
  assert.deepStrictEqual(
    removed(older, { code: 36, stderr: 'refused' }).stays.map((s) => s.path),
    ITEMS,
  );
});

test('the profile record goes last, and a second removal finishes one that was cut', function () {
  const ctx = makeCtx();
  save(ctx, 'work');
  owned('work').forEach((f) => put(ctx, f));
  const dirs = [accountdir.prepare(ctx, 'work').dir, session.prepareSession(ctx, 'work', { share: false })];
  put(
    ctx,
    'pre-sync-backups/pre-sync-1.json',
    JSON.stringify({ accounts: [{ name: 'work', email: 'work@example.com', cliCredentials: blob('work') }] }),
  );
  migrate.createImportBackup(ctx, {}).start({ accounts: [{ name: 'work' }] });
  const delProfile = ctx.store.delProfile;
  ctx.store.delProfile = function () {
    throw new Error('cut here');
  };
  assert.throws(() => core.removeProfile(ctx, 'work'), /cut here/);
  assert.strictEqual(core.resolveProfile(ctx, 'work'), 'work', 'the account can still be named');
  ctx.store.delProfile = delProfile;

  // The second one, with some logins there again: whatever is deleted, the record is still there.
  owned('work').forEach((f) => put(ctx, f));
  dirs.forEach((d) => fs.writeFileSync(path.join(d, '.credentials.json'), blob('work')));
  const real = { rmSync: fs.rmSync, unlinkSync: fs.unlinkSync };
  const deleted = [];
  const late = [];
  Object.keys(real).forEach(function (fn) {
    fs[fn] = function (p, ...rest) {
      deleted.push(String(p));
      if (!profiles.exists(ctx.configDir, 'work')) late.push(String(p));
      return real[fn].call(fs, p, ...rest);
    };
  });
  try {
    assert.deepStrictEqual(core.removeProfile(ctx, 'work').stays, []);
  } finally {
    Object.assign(fs, real);
  }
  assert.ok(deleted.length > owned('work').length / 2, 'the deletions were seen');
  assert.deepStrictEqual(late, []);
  assert.ok(!profiles.exists(ctx.configDir, 'work'));
  assert.strictEqual(ctx.store.getProfile('work'), null);
  const left = files(ctx.configDir).filter((f) => /FAKE-|secret of/.test(fs.readFileSync(path.join(ctx.configDir, f))));
  assert.deepStrictEqual(left, []);
});

test('a login that a running job writes after a forced removal goes on the next pass', function () {
  const ctx = makeCtx();
  save(ctx, 'work');
  save(ctx, 'home');
  const dir = accountdir.prepare(ctx, 'work').dir;
  const home = accountdir.prepare(ctx, 'home').dir;
  const who = fs.readFileSync(path.join(dir, '.claude.json'), 'utf8');
  core.removeProfile(ctx, 'work');
  assert.deepStrictEqual(
    accountdir.syncBackAll(ctx).map((r) => r.account),
    ['home'],
    'nothing to do for a directory without a login',
  );
  // The job goes on: it renews its login and writes its identity again.
  fs.writeFileSync(path.join(dir, '.credentials.json'), blob('renewed'));
  fs.writeFileSync(path.join(dir, '.claude.json'), who);
  const byName = (a, b) => (a.account < b.account ? -1 : 1);
  assert.deepStrictEqual(accountdir.syncAll(ctx).sort(byName), [
    { account: 'home', back: 'same', forward: 'current' },
    { account: 'work', back: 'removed', forward: null },
  ]);
  assert.ok(!fs.existsSync(path.join(dir, '.credentials.json')));
  assert.ok(!fs.readFileSync(path.join(dir, '.claude.json'), 'utf8').includes('work@example.com'));
  assert.strictEqual(ctx.store.getProfile('work'), null);
  assert.strictEqual(fs.readFileSync(path.join(home, '.credentials.json'), 'utf8'), blob('home'));
});

test('a saved login that the credential store could not remove is named', function () {
  const hybrid = function (ctx, answer) {
    const runner = () => Object.assign({ code: 0, stdout: '', stderr: '', timedOut: false }, answer);
    return new HybridStore(
      new KeychainStore({ account: 'tester', runner: runner }),
      new FileStore({ credsFilePath: ctx.credsFilePath, profileCredDir: path.join(ctx.configDir, 'creds') }),
    );
  };
  const removed = function (answer) {
    const ctx = makeCtx();
    save(ctx, 'work');
    ctx.store = hybrid(ctx, answer);
    return core.removeProfile(ctx, 'work').stays.map((s) => s.path);
  };
  const both = ['keyflip:work', 'keyflip:longlived__work'];
  assert.deepStrictEqual(removed({ code: 0 }), []);
  assert.deepStrictEqual(removed({ code: 44 }), [], 'no such item');
  assert.deepStrictEqual(removed({ code: 36, stderr: 'refused' }), both);
  assert.deepStrictEqual(removed({ code: 1, timedOut: true }), both);
  // The file store: a folder in the place of the file cannot be unlinked.
  const ctx = makeCtx();
  save(ctx, 'work');
  ctx.store = new FileStore({ credsFilePath: ctx.credsFilePath, profileCredDir: path.join(ctx.configDir, 'creds') });
  const file = path.join(ctx.configDir, 'creds', 'work.cred');
  fs.mkdirSync(file, { recursive: true });
  assert.deepStrictEqual(core.removeProfile(ctx, 'work').stays, [{ path: file, why: 'could not be removed' }]);
});
