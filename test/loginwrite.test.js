// One rule for every write over a Claude login (src/loginwrite.js): read what is there, copy it when nobody else has it,
// then write; and which saved account a login belongs to.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { fileURLToPath } from 'url';
import * as capturekeep from '../src/capturekeep.js';
import * as core from '../src/core.js';
import * as identity from '../src/identity.js';
import * as lock from '../src/lock.js';
import * as longtoken from '../src/longtoken.js';
import * as loginmod from '../src/login.js';
import * as mcp from '../src/mcp.js';
import * as menu from '../src/menu.js';
import * as oauth from '../src/oauth.js';
import * as policy from '../src/policy.js';
import * as profiles from '../src/profiles.js';
import * as session from '../src/session.js';
import * as transfer from '../src/transfer.js';
import * as tui from '../src/tui.js';
import { FileStore, HybridStore, MemoryStore } from '../src/stores/index.js';
import { main } from '../src/cli.js';
import { makeCtx, tmpdir, writeClaude } from './helpers.js';

process.env.KEYFLIP_TEST_CLAUDE = 'stopped';
const HOUR = 3600000;
const NOW = Date.now();
const blob = (o) => JSON.stringify({ claudeAiOauth: o });
const login = (n, hours) =>
  blob({ accessToken: 'AT-FAKE-' + n, refreshToken: 'RT-FAKE-' + n, expiresAt: NOW + hours * HOUR });
const who = (n, org) =>
  Object.assign({ accountUuid: 'uuid-' + n, emailAddress: n + '@example.com' }, org ? { organizationUuid: org } : {});
const nap = (ms) => new Promise((r) => setTimeout(r, ms));

function save(ctx, name, acct, saved) {
  profiles.write(ctx.configDir, { name: name, email: acct.emailAddress, oauthAccount: acct, userID: name });
  if (saved) ctx.store.setProfile(name, saved);
}
function workIsLive() {
  const ctx = makeCtx();
  for (const n of ['home', 'work']) save(ctx, n, who(n), login(n, 4));
  core.performSwitch(ctx, 'work');
  return ctx;
}
const kept = (ctx, n) =>
  capturekeep.list(ctx, n, 'cli').map((b) => fs.readFileSync(path.join(b.dir, 'cli.json'), 'utf8'));
const noBackups = (ctx) => {
  fs.rmSync(capturekeep.rootDir(ctx), { recursive: true, force: true });
  fs.writeFileSync(capturekeep.rootDir(ctx), 'no folder can be made here');
};
const locked = () => Object.assign(new Error('the Keychain did not answer'), { code: 'EKEYCHAIN' });
// `name` cannot be read until the returned function is called.
function unreadable(ctx, name) {
  const read = ctx.store.getProfile;
  ctx.store.getProfile = function (n) {
    if (n === name) throw locked();
    return read.call(this, n);
  };
  return () => (ctx.store.getProfile = read);
}
// -> { out, err, code } of a command
async function cli(args, ctx) {
  const own = { out: process.stdout.write, err: process.stderr.write, code: process.exitCode };
  const said = { out: '', err: '' };
  for (const k of ['out', 'err'])
    process[k === 'out' ? 'stdout' : 'stderr'].write = function (s) {
      if (typeof s !== 'string') return own[k].apply(this, arguments); // the test runner's own
      said[k] += s;
      return true;
    };
  process.exitCode = 0;
  try {
    await main(args, ctx);
    return Object.assign(said, { code: process.exitCode || 0 });
  } finally {
    process.stdout.write = own.out;
    process.stderr.write = own.err;
    process.exitCode = own.code;
  }
}

// ---- the one place ----

test('a Claude login is written in src/loginwrite.js only', function () {
  const src = fileURLToPath(new URL('../src/', import.meta.url));
  // Not a Claude login (keys), the stores themselves, and the rollback of a switch: file -> how many writes.
  const allowed = {
    'loginwrite.js': 2,
    'core.js': 1, // the rollback in applyProfile
    'cli.js': 1, // the key of `keyflip credits`
    'failover.js': 1,
    'kiroapikey.js': 1,
    'provider.js': 2,
    [path.join('stores', 'index.js')]: 3,
  };
  const found = {};
  for (const f of fs.readdirSync(src, { recursive: true }))
    if (/\.js$/.test(f)) {
      const n = (fs.readFileSync(path.join(src, f), 'utf8').match(/\.(?:setProfile|setLive)\(/g) || []).length;
      if (n) found[f] = n;
    }
  assert.deepStrictEqual(found, allowed);
  assert.match(fs.readFileSync(path.join(src, 'core.js'), 'utf8'), /ctx\.store\.setLive\(prevBlob\)/);
  assert.match(fs.readFileSync(path.join(src, 'cli.js'), 'utf8'), /store\.setProfile\(A\.KEY_PROFILE, key\)/);
});

test('a login that became live after the switch looked is copied before it is replaced', function () {
  const ctx = workIsLive();
  ctx.store.setLive(login('renewed just now', 9));
  core.applyProfile(ctx, 'home');
  assert.strictEqual(ctx.store.getLive(), login('home', 4));
  const all = kept(ctx, 'home').concat(kept(ctx, 'work'));
  assert.deepStrictEqual(all, [login('renewed just now', 9)]);
  // Saved under its account already: no copy.
  core.applyProfile(ctx, 'work');
  assert.strictEqual(kept(ctx, 'home').concat(kept(ctx, 'work')).length, 1);
  noBackups(ctx);
  ctx.store.setLive(login('another', 9));
  assert.throws(() => core.applyProfile(ctx, 'home'), { code: 'EKEEPLOGIN' });
  assert.strictEqual(ctx.store.getLive(), login('another', 9));
});

test('an ordinary switch there and back makes no copy', function () {
  const ctx = workIsLive();
  for (const n of ['home', 'work', 'home']) assert.deepStrictEqual(core.performSwitch(ctx, n), { cli: true });
  assert.strictEqual(fs.existsSync(capturekeep.rootDir(ctx)), false);
});

test('a live login that lacks only the refresh token of the saved one is not copied', function () {
  const ctx = workIsLive();
  ctx.store.setLive(blob({ accessToken: 'AT-FAKE-work', expiresAt: NOW + 4 * HOUR }));
  core.performSwitch(ctx, 'home');
  assert.strictEqual(ctx.store.getProfile('work'), login('work', 4));
  assert.deepStrictEqual(kept(ctx, 'work'), []);
});

// ---- the stores: "missing" and "cannot be read" ----

test('a login file that is there and cannot be read is an error, a missing one is not', function () {
  const home = tmpdir();
  const opts = { credsFilePath: path.join(home, 'live.json'), profileCredDir: path.join(home, 'creds') };
  const file = new FileStore(opts);
  assert.deepStrictEqual([file.getLive(), file.getProfile('a')], [null, null]);
  fs.mkdirSync(path.join(home, 'live.json')); // a folder cannot be read as a file
  fs.mkdirSync(path.join(home, 'creds', 'a.cred'), { recursive: true });
  assert.throws(() => file.getLive(), { code: 'UNREADABLE' });
  assert.throws(() => file.getProfile('a'), { code: 'UNREADABLE' });
  const none = { getProfile: () => null };
  const hybrid = new HybridStore(none, file);
  assert.strictEqual(hybrid.getProfile('b'), null);
  assert.throws(() => hybrid.getProfile('a'), { code: 'UNREADABLE' });
  fs.writeFileSync(path.join(home, 'creds', 'a.newer'), 'x'); // the file copy is the newer one: not the Keychain's
  assert.throws(() => new HybridStore({ getProfile: () => 'old' }, file).getProfile('a'), { code: 'UNREADABLE' });
});

test('a live login that cannot be read at first is read once more', function () {
  const ctx = workIsLive();
  const read = ctx.store.getLive;
  const live = login('renewed by claude', 9);
  ctx.store.setLive(live);
  let failed = 0;
  ctx.store.getLive = function () {
    if (/keepOutgoing/.test(new Error().stack) && !failed++) throw locked();
    return read.call(this);
  };
  const wait = Atomics.wait;
  let waited = 0;
  Atomics.wait = function (a, i, v, ms) {
    waited += ms;
    return 'timed-out';
  };
  try {
    core.performSwitch(ctx, 'home');
  } finally {
    Atomics.wait = wait;
  }
  assert.ok(failed > 1);
  assert.ok(waited > 0 && waited <= 1000, 'one second in all: ' + waited);
  assert.strictEqual(ctx.store.getProfile('work'), live);
});

// ---- the other ways to write ----

test('import --force writes nothing at all when one saved login cannot be read or copied', function () {
  const accounts = ['home', 'work'].map((n) => ({
    name: n,
    email: n + '@example.com',
    oauthAccount: who(n),
    cliCredentials: login(n + ' imported', 9),
  }));
  const envelope = { format: transfer.FORMAT, version: transfer.VERSION, accounts: accounts };
  for (const how of ['unreadable', 'no copy']) {
    const ctx = workIsLive();
    let undo = () => {};
    if (how === 'unreadable') undo = unreadable(ctx, 'work');
    else noBackups(ctx);
    assert.throws(() => transfer.applyImport(ctx, envelope, { force: true }), { code: 'EKEEPLOGIN' });
    undo();
    for (const n of ['home', 'work']) assert.strictEqual(ctx.store.getProfile(n), login(n, 4), how);
  }
});

test('add --token --force keeps the login it replaces, also of another account, or stops', async function () {
  const ctx = workIsLive();
  const raw = path.join(ctx.home, 'raw.json');
  fs.writeFileSync(raw, login('raw', 9));
  const args = ['add', 'home', '--token', raw, '--email', 'other@example.com', '--force'];
  noBackups(ctx);
  const r = await cli(args, ctx);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /could not be copied to the backups/);
  assert.strictEqual(ctx.store.getProfile('home'), login('home', 4));
  assert.strictEqual(profiles.email(ctx.configDir, 'home'), 'home@example.com');
  fs.rmSync(capturekeep.rootDir(ctx));
  assert.strictEqual((await cli(args, ctx)).code, 0);
  assert.strictEqual(ctx.store.getProfile('home'), login('raw', 9));
  assert.deepStrictEqual(kept(ctx, 'home'), [login('home', 4)]);
  assert.strictEqual(capturekeep.pick(ctx, 'home', 'cli'), null, "it is the other account's: only --from offers it");
});

test('restore-capture writes nothing over a login that cannot be read or copied', function () {
  const ctx = workIsLive();
  capturekeep.backupCli(ctx, 'work', login('older', 1));
  const undo = unreadable(ctx, 'work');
  const r = capturekeep.restore(ctx, 'work', 'cli');
  undo();
  assert.deepStrictEqual([r.ok, ctx.store.getProfile('work')], [false, login('work', 4)]);
  const put = (p, s) => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, s));
  const app = path.join(ctx.configDir, 'app', 'work.json');
  const cookies = path.join(ctx.configDir, 'app', 'work.cookies');
  const sql = path.join(ctx.configDir, 'browser-sessions', 'work__chrome.sql');
  for (const p of [app, cookies, sql]) put(p, 'sessionKey older');
  capturekeep.backupApp(ctx, 'work');
  capturekeep.backupBrowser(ctx, 'work', 'chrome');
  for (const p of [app, cookies, sql]) put(p, 'sessionKey now');
  const own = fs.mkdirSync;
  fs.mkdirSync = function (p) {
    if (String(p).startsWith(capturekeep.rootDir(ctx))) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    return own.apply(fs, arguments);
  };
  try {
    for (const surface of ['cli', 'app', 'browser']) {
      const s = capturekeep.restore(ctx, 'work', surface);
      assert.strictEqual(s.ok, false, surface);
      assert.match(s.reason, /could not be copied to the backups \(ENOSPC\)/);
    }
  } finally {
    fs.mkdirSync = own;
  }
  for (const p of [app, cookies, sql]) assert.strictEqual(fs.readFileSync(p, 'utf8'), 'sessionKey now');
  assert.strictEqual(ctx.store.getProfile('work'), login('work', 4));
  // One half that cannot be copied is no copy.
  fs.rmSync(cookies);
  fs.mkdirSync(cookies);
  assert.strictEqual(capturekeep.restore(ctx, 'work', 'app').ok, false);
  assert.strictEqual(fs.readFileSync(app, 'utf8'), 'sessionKey now');
});

test('login --long-lived does not write over a login it cannot read, and says so', async function () {
  const minted = blob({ accessToken: 'AT-FAKE-year', expiresAt: NOW + 8760 * HOUR, scopes: ['user:inference'] });
  const mint = async () => ({ email: 'work@example.com', org: null, expiresAt: '2027-01-01', blob: minted });
  const ctx = workIsLive();
  const undo = unreadable(ctx, 'work');
  const r = await loginmod.performLongLived(ctx, { name: 'work', mint: mint });
  undo();
  assert.strictEqual(ctx.store.getProfile('work'), login('work', 4));
  assert.strictEqual(ctx.store.getProfile('longlived__work'), minted);
  assert.strictEqual(r.replacedProfile, false);
  assert.match(r.problems.join(), /could not be read/);
  // The one-year token of before cannot be read: the new one is not lost.
  const other = workIsLive();
  const back = unreadable(other, 'longlived__work');
  await assert.rejects(loginmod.performLongLived(other, { name: 'work', mint: mint }), /kept in the backups/);
  back();
  assert.strictEqual(other.store.getProfile('longlived__work'), null);
  assert.deepStrictEqual(kept(other, 'work'), [minted]);
});

// ---- a renewal: the new login is the one that must not be lost ----

test('a login that a session renewed and that cannot be saved goes to the backups, and the person is told', function () {
  const ctx = workIsLive();
  const dir = session.prepareSession(ctx, 'work', { share: false });
  fs.writeFileSync(path.join(dir, '.credentials.json'), login('renewed', 9));
  const write = ctx.store.setProfile;
  ctx.store.setProfile = () => {
    throw locked();
  };
  const r = session.endSession(ctx, 'work');
  ctx.store.setProfile = write;
  assert.strictEqual(r.result, 'error');
  assert.match(String(r.note), /could not be saved.*kept in the backups/s);
  assert.deepStrictEqual(kept(ctx, 'work'), [login('renewed', 9)]);
});

test('so does one that keyflip renewed; the spent one gets no copy', async function () {
  for (const works of [true, false]) {
    const ctx = workIsLive();
    ctx.store.setProfile('home', login('home', -1));
    const write = ctx.store.setProfile;
    ctx.store.setProfile = function (n, b) {
      if (!works && /NEW/.test(b)) throw locked();
      return write.call(this, n, b);
    };
    const said = [];
    const r = await oauth.refreshAccount(ctx, 'home', {
      lockHeld: true,
      sleep: async () => {},
      notify: (p) => said.push(p.message),
      run: () => ({ code: 0, stdout: '', stderr: '' }),
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'AT-FAKE-NEW', refresh_token: 'RT-FAKE-NEW', expires_in: 3600 }),
        text: async () => '',
      }),
    });
    assert.strictEqual(r.status, works ? 'refreshed' : 'persist-failed');
    const copies = kept(ctx, 'home');
    if (works) assert.deepStrictEqual(copies, []);
    else {
      assert.strictEqual(copies.length, 1);
      assert.match(copies[0], /RT-FAKE-NEW/);
      assert.match(said.join(), /keyflip restore-capture home --surface cli/);
    }
  }
});

// ---- which saved account it is ----

const active = (ctx) =>
  core
    .listProfiles(ctx)
    .filter((e) => e.active)
    .map((e) => e.name);

test('one account under two names is no doubt: the name that holds the login, else the first one', function () {
  for (const orgs of [
    ['org', 'org'],
    [null, 'org'],
    [null, null],
  ]) {
    const ctx = makeCtx();
    save(ctx, 'a', who('work', orgs[0]), login('a', 4));
    save(ctx, 'b', who('work', orgs[1]), login('b', 4));
    save(ctx, 'c', who('home'), login('c', 4));
    writeClaude(ctx, { oauthAccount: who('work') });
    ctx.store.setLive(login('b', 4));
    assert.deepStrictEqual(active(ctx), ['b']);
    ctx.store.setLive(login('renewed', 9));
    assert.deepStrictEqual(active(ctx), ['a']);
    assert.deepStrictEqual(core.performSwitch(ctx, 'c'), { cli: true });
    assert.strictEqual(ctx.store.getProfile('a'), login('renewed', 9));
    assert.strictEqual(ctx.store.getProfile('b'), login('b', 4));
  }
});

test('the account server names an account that has two names: neither holds a wrong login', async function () {
  const ctx = makeCtx();
  for (const n of ['a', 'b']) save(ctx, n, who('work'), login(n, 4));
  writeClaude(ctx, { oauthAccount: who('work') });
  ctx.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ account: { uuid: 'uuid-work', email: 'work@example.com' } }),
  });
  ctx.store.setLive(login('b', 4));
  assert.strictEqual((await core.prepareSwitch(ctx)).name, 'b');
  assert.strictEqual(identity.wrongOwnerOf(ctx, 'b'), null);
});

test('names that share only the e-mail: one is shown as active, the login is saved under none', function () {
  const ctx = makeCtx();
  for (const n of ['a', 'b']) save(ctx, n, { emailAddress: 'work@example.com' }, login(n, 4));
  save(ctx, 'c', who('home'), login('c', 4));
  writeClaude(ctx, { oauthAccount: { emailAddress: 'work@example.com' } });
  ctx.store.setLive(login('live', 9));
  const id = identity.liveSync(ctx);
  assert.deepStrictEqual([id.name, id.likely, id.among], [null, 'a', ['a', 'b']]);
  assert.deepStrictEqual(active(ctx), ['a']);
  assert.match(core.performSwitch(ctx, 'c').note, /not certain that it belongs to a or b/);
  for (const n of ['a', 'b']) assert.strictEqual(ctx.store.getProfile(n), login(n, 4));
  assert.deepStrictEqual(kept(ctx, 'a'), [login('live', 9)]);
});

test('keyflip add saves a login under its own organization, or asks which account it is', async function () {
  const make = (label) => {
    const ctx = makeCtx();
    for (const n of ['org-a', 'org-b']) save(ctx, n, who('work', n), login(n, 4));
    writeClaude(ctx, { oauthAccount: label });
    ctx.store.setLive(login('live', 9));
    return ctx;
  };
  const saved = (ctx) => profiles.list(ctx.configDir).filter((n) => ctx.store.getProfile(n) === login('live', 9));
  let ctx = make(who('work', 'org-b'));
  assert.strictEqual(core.addCurrent(ctx).name, 'org-b');
  assert.deepStrictEqual(saved(ctx), ['org-b']);
  // No organization: it can be either of them.
  ctx = make(who('work'));
  assert.throws(() => core.addCurrent(ctx), /org-a or org-b/);
  assert.throws(() => core.addCurrent(ctx, 'new'), /org-a or org-b/);
  const r = await cli(['add'], ctx);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /org-a or org-b/);
  assert.deepStrictEqual(saved(ctx), []);
  assert.strictEqual(core.addCurrent(ctx, 'org-b').name, 'org-b');
  assert.deepStrictEqual(saved(ctx), ['org-b']);
  // A third organization is a new account.
  ctx = make(who('work', 'org-c'));
  assert.throws(() => core.addCurrent(ctx, 'org-a'), /already exists/);
  const name = core.addCurrent(ctx).name;
  assert.deepStrictEqual(saved(ctx), [name]);
  assert.strictEqual(profiles.list(ctx.configDir).length, 3);
});

// a was saved by an older keyflip, which did not keep the organization; b has the same account id in org-b.
test('an account saved without its organization never takes the login of another one', async function () {
  const make = () => {
    const ctx = makeCtx();
    save(ctx, 'a', who('work'), login('a', 4));
    save(ctx, 'b', who('work', 'org-b'), login('b', 4));
    save(ctx, 'c', who('home', 'org-c'), login('c', 4));
    return ctx;
  };
  const server = (ctx, org) => {
    const said = { account: { uuid: 'uuid-work', email: 'work@example.com' }, organization: { uuid: org } };
    ctx.fetch = async () => ({ ok: true, status: 200, json: async () => said });
    return core.prepareSwitch(ctx);
  };
  const names = (ctx) => profiles.list(ctx.configDir).join(' ');
  // Claude renewed the login of b. Every way that saves it finds b, and a switch to a puts the login of a in place.
  const renewed = login('b-renewed', 9);
  for (const save of [
    (ctx) => core.performSwitch(ctx, 'a'),
    (ctx) => core.performSwitch(ctx, 'c'),
    (ctx) => core.addCurrent(ctx),
  ]) {
    const ctx = make();
    core.performSwitch(ctx, 'b');
    ctx.store.setLive(renewed);
    assert.strictEqual((await server(ctx, 'org-b')).name, 'b');
    save(ctx);
    assert.deepStrictEqual(both(ctx), [login('a', 4), renewed]);
    assert.strictEqual(profiles.read(ctx.configDir, 'a').oauthAccount.organizationUuid, undefined);
    assert.strictEqual(names(ctx), 'a b c');
  }
  let ctx = make();
  core.performSwitch(ctx, 'b');
  ctx.store.setLive(renewed);
  await server(ctx, 'org-b');
  core.performSwitch(ctx, 'a');
  assert.strictEqual(ctx.store.getLive(), login('a', 4));
  // A sign-in and a one-year token for org-b go there too.
  ctx = make();
  assert.strictEqual(signIn(ctx, 'org-b'), 'b');
  assert.strictEqual(ctx.store.getProfile('a'), login('a', 4));
  const year = blob({ accessToken: 'AT-FAKE-year', expiresAt: NOW + 8000 * HOUR, scopes: ['user:inference'] });
  const mint = async () => ({ email: 'work@example.com', org: 'org-b', expiresAt: '2027-12-01', blob: year });
  assert.strictEqual((await loginmod.performLongLived(make(), { mint: mint })).name, 'b');
  ctx = make();
  const isB = { code: 'name-taken', message: /belongs to the saved account 'b', not to 'a'; nothing was saved/ };
  await assert.rejects(loginmod.performLongLived(ctx, { name: 'a', mint: mint }), isB);
  assert.throws(() => signIn(ctx, 'org-b', { name: 'a' }), isB);
  assert.ok(!ctx.store.getProfile(longtoken.storeName('a')));
  assert.strictEqual((await loginmod.performLongLived(ctx, { name: 'b', mint: mint })).name, 'b');
  // Another organization: it is a, or an account that is not saved. The person says which, and a switch keeps a copy.
  ctx = make();
  assert.throws(() => signIn(ctx, 'org-d'), { code: 'name-needed' });
  assert.strictEqual(signIn(ctx, 'org-d', { name: 'a' }), 'a');
  ctx = make();
  ctx.store.setLive(login('d', 9));
  writeClaude(ctx, { oauthAccount: who('work', 'org-d') });
  await server(ctx, 'org-d');
  assert.throws(() => core.addCurrent(ctx), /name it, for example: keyflip add a$/);
  assert.match(core.performSwitch(ctx, 'c').note, /not certain that it belongs to a;/);
  assert.deepStrictEqual(both(ctx), [login('a', 4), login('b', 4)]);
  assert.deepStrictEqual(kept(ctx, 'a'), [login('d', 9)]);
  // Its own login says that it is a: the organization is kept from then on.
  ctx = make();
  core.performSwitch(ctx, 'a');
  assert.strictEqual((await server(ctx, 'org-a')).name, 'a');
  core.performSwitch(ctx, 'c');
  assert.strictEqual(profiles.read(ctx.configDir, 'a').oauthAccount.organizationUuid, 'org-a');
});

test('two organizations of one person, both saved without it: keyflip knows for which one it wrote the label', async function () {
  // Nobody can be asked: the account server does not answer, and ~/.claude.json reads the same for both.
  const renewed = login('renewed', 9);
  const make = (...steps) => {
    const ctx = makeCtx();
    for (const n of ['a', 'old']) save(ctx, n, who('work'), login(n, 4));
    save(ctx, 'c', who('home', 'org-c'), login('c', 4));
    for (const step of steps) step(ctx);
    return ctx;
  };
  const to = (name) => (ctx) => core.performSwitch(ctx, name);
  const signInTo = (name) => (ctx) => assert.strictEqual(signIn(ctx, 'org-' + name, { name: name }), name);
  const add = (name) => (ctx) => assert.strictEqual(core.addCurrent(ctx, name).name, name || 'old');
  const renew = (ctx) => ctx.store.setLive(renewed);
  const has = (ctx, name) => ctx.store.getProfile(name);
  // The login that Claude renewed goes back to the account it is of, the other one is not touched.
  for (const next of ['old', 'c']) {
    for (const way of [
      [to('a'), renew],
      [to('a'), signInTo('a'), renew],
      [to('a'), signInTo('a'), add('a'), renew],
      [to('c'), signInTo('a'), to('a'), renew],
    ]) {
      const ctx = make(...way);
      const said = core.performSwitch(ctx, next);
      assert.ok(!said.note, said.note);
      assert.deepStrictEqual([has(ctx, 'a'), has(ctx, 'old')], [renewed, login('old', 4)]);
      assert.strictEqual(ctx.store.getLive(), login(next, 4));
    }
  }
  for (const next of ['a', 'c'])
    for (const way of [
      [to('old'), renew],
      [to('c'), signInTo('a'), to('old'), renew],
      [to('old'), signInTo('a'), renew, add()],
    ]) {
      const ctx = make(...way);
      assert.ok(!core.performSwitch(ctx, next).note);
      assert.strictEqual(has(ctx, 'old'), renewed);
      assert.notStrictEqual(has(ctx, 'a'), renewed);
    }
  // The live account was removed: its login is of none of the others. Saving it again brings its name back; a switch copies
  // it to the backups, and the person is told.
  const gone = [to('a'), renew, (ctx) => core.removeProfile(ctx, 'a')];
  for (const last of [(ctx) => core.addCurrent(ctx).name, (ctx) => core.addCurrent(ctx, 'a').name]) {
    const ctx = make(...gone);
    assert.strictEqual(last(ctx), 'a');
    assert.deepStrictEqual([has(ctx, 'a'), has(ctx, 'old')], [renewed, login('old', 4)]);
  }
  const ctx = make(...gone);
  assert.match(core.performSwitch(ctx, 'c').note, /not certain/);
  assert.deepStrictEqual([has(ctx, 'old'), kept(ctx, 'old')], [login('old', 4), [renewed]]);
});

test('the note of the live account belongs to the place of the login, however its folder is reached', async function () {
  // `one` switches to b, then `two` to a, and Claude renews the login of `two`. here: which account `one` has now.
  const check = async (what, one, two, here) => {
    for (const n of ['a', 'b']) save(one, n, who('work'), login(n, 4)); // two organizations, saved without them
    core.performSwitch(one, 'b');
    await nap(2); // the notes are told apart by their time
    core.performSwitch(two, 'a');
    const renewed = login('a-renewed', 9);
    two.store.setLive(renewed);
    assert.strictEqual(core.addCurrent(one).name, here, what);
    assert.strictEqual(core.addCurrent(two).name, 'a', what);
    assert.deepStrictEqual([one.store.getProfile('a'), one.store.getProfile('b')], [renewed, login('b', 4)], what);
  };
  const folder = (base, dir, keychain) => {
    const claudeDir = path.join(base.home, dir);
    fs.mkdirSync(claudeDir, { recursive: true });
    const credsFilePath = path.join(claudeDir, '.credentials.json');
    const files = new FileStore({ credsFilePath, profileCredDir: path.join(base.configDir, 'creds') });
    const store = keychain ? new HybridStore(keychain, files) : files;
    return Object.assign({}, base, { claudeDir, credsFilePath, claudeConfigPath: claudeDir + '/.claude.json', store });
  };
  let base = makeCtx();
  await check('two folders', folder(base, 'one'), folder(base, 'two'), 'b');
  base = makeCtx();
  const keychain = new MemoryStore();
  await check('two folders, one Keychain item', folder(base, 'one', keychain), folder(base, 'two', keychain), 'a');
  base = makeCtx();
  const real = folder(base, 'real');
  fs.symlinkSync(real.claudeDir, path.join(base.home, 'link'), 'junction');
  await check('a link to the folder', folder(base, 'link'), real, 'a');
  base = makeCtx();
  const lower = folder(base, 'real');
  if (fs.existsSync(path.join(base.home, 'REAL'))) await check('another spelling', folder(base, 'REAL'), lower, 'a');
});

test('Claude moves the login between its credentials file and the Keychain: the note goes with the folder', async function () {
  // steps: where the login is, and the account that a switch puts there. The last one is renewed, then moved to `end`.
  const check = async (steps, end) => {
    const base = makeCtx();
    const files = new FileStore({
      credsFilePath: base.credsFilePath,
      profileCredDir: path.join(base.configDir, 'creds'),
    });
    const stores = { file: files, keychain: new HybridStore(new MemoryStore(), files) };
    const at = (place) => Object.assign({}, base, { store: stores[place] });
    for (const n of ['a', 'b']) {
      save(base, n, who('work'));
      for (const place of ['file', 'keychain']) stores[place].setProfile(n, login(n, 4));
    }
    for (const [place, name] of steps) {
      core.performSwitch(at(place), name);
      await nap(2);
    }
    const name = steps[steps.length - 1][1];
    stores[end].setLive(login(name + '-renewed', 9));
    assert.strictEqual(core.addCurrent(at(end)).name, name, JSON.stringify(steps) + ' -> ' + end);
  };
  for (const name of ['a', 'b']) {
    const other = name === 'a' ? 'b' : 'a';
    await check([['file', name]], 'keychain');
    await check([['keychain', name]], 'file');
    await check(
      [
        ['keychain', other],
        ['file', name],
      ],
      'keychain',
    );
    await check(
      [
        ['file', other],
        ['keychain', name],
      ],
      'file',
    );
  }
});

test('a check that waits for the account server does not undo what a switch noted meanwhile', async function () {
  const ctx = makeCtx();
  save(ctx, 'a', who('work'), login('a', 4));
  save(ctx, 'b', who('work', 'org-b'), login('b', 4));
  core.performSwitch(ctx, 'b');
  ctx.store.setLive(login('b-renewed', 9));
  await identity.resolveLive(ctx, {
    fetch: async () => {
      core.performSwitch(ctx, 'a');
      return { ok: false, status: 401 };
    },
  });
  const renewed = login('a-renewed', 9);
  ctx.store.setLive(renewed);
  assert.strictEqual(core.addCurrent(ctx).name, 'a');
  assert.strictEqual(ctx.store.getProfile('a'), renewed);
  assert.notStrictEqual(ctx.store.getProfile('b'), renewed);
});

// The same person in two organizations: a and b, saved under those names.
function twoOrgs() {
  const ctx = makeCtx();
  for (const n of ['a', 'b']) save(ctx, n, who('work', 'org-' + n), login(n, 4));
  return ctx;
}
const both = (ctx) => ['a', 'b'].map((n) => ctx.store.getProfile(n));
// `claude auth login` in a browser ends with `fresh`, in organization `org` (null: it does not say).
function signIn(ctx, org, opts) {
  const iso = tmpdir();
  const fresh = blob({ accessToken: 'AT-FAKE-fresh', refreshToken: 'RT-FAKE-fresh', expiresAt: NOW + 8 * HOUR });
  fs.writeFileSync(path.join(iso, '.credentials.json'), fresh);
  const says = JSON.stringify({ loggedIn: true, email: 'work@example.com', orgId: org });
  const r = loginmod.captureFromIso(ctx, iso, {}, Object.assign({ run: () => ({ code: 0, stdout: says }) }, opts));
  assert.strictEqual(ctx.store.getProfile(r.name), fresh);
  return r.name;
}

test('a sign-in is saved under its own organization, never under the first account with the same e-mail', function () {
  let ctx = twoOrgs();
  assert.strictEqual(signIn(ctx, 'org-b'), 'b');
  assert.strictEqual(ctx.store.getProfile('a'), login('a', 4));
  // A third organization is a new account.
  ctx = twoOrgs();
  const third = signIn(ctx, 'org-c');
  assert.ok(['a', 'b'].indexOf(third) === -1, third);
  assert.deepStrictEqual(both(ctx), [login('a', 4), login('b', 4)]);
  assert.notStrictEqual(signIn(ctx, 'org-d'), third);
  // It does not say which: the person has to; and a name that belongs to the other one is refused.
  ctx = twoOrgs();
  assert.throws(() => signIn(ctx, null), { code: 'name-needed', message: /a, b\. Nothing was saved/ });
  for (const name of ['a', 'b'])
    assert.throws(() => signIn(ctx, name === 'a' ? 'org-b' : 'org-a', { name: name }), { code: 'name-taken' });
  assert.throws(() => signIn(ctx, 'org-c', { name: 'a' }), { message: /is saved for another organization/ });
  assert.deepStrictEqual(both(ctx), [login('a', 4), login('b', 4)]);
  assert.strictEqual(signIn(ctx, null, { name: 'b' }), 'b');
  assert.strictEqual(ctx.store.getProfile('a'), login('a', 4));
});

test('login --long-lived: the one-year token goes to its own organization, and over the live login of that account only', async function () {
  const year = blob({ accessToken: 'AT-FAKE-year', expiresAt: NOW + 8760 * HOUR });
  const mint = (org) => async () => ({ email: 'work@example.com', org: org, expiresAt: '2027-12-01', blob: year });
  const slot = (ctx, n) => ctx.store.getProfile(longtoken.storeName(n));
  const run = (ctx, org, opts) => loginmod.performLongLived(ctx, Object.assign({ mint: mint(org), now: NOW }, opts));
  const make = () => {
    const ctx = twoOrgs();
    writeClaude(ctx, { oauthAccount: who('work', 'org-a'), userID: 'u' });
    ctx.store.setLive(login('a dead', -4)); // the live login is a's, and it is spent
    return ctx;
  };
  let ctx = make();
  assert.strictEqual((await run(ctx, 'org-b')).name, 'b');
  assert.strictEqual(slot(ctx, 'a'), null);
  assert.strictEqual(ctx.store.getLive(), login('a dead', -4));
  ctx = make();
  const r = await run(ctx, 'org-a', { name: 'a' });
  assert.strictEqual(r.name, 'a');
  // Which one is not known: asked before the browser opens, and a token that is there already gets a name of its own.
  await assert.rejects(run(ctx, 'org-a', { email: 'work@example.com', mint: assert.fail }), { code: 'name-needed' });
  ctx = make();
  const own = (await run(ctx, null)).name;
  assert.ok(['a', 'b'].indexOf(own) === -1, own);
  assert.deepStrictEqual(both(ctx).concat(slot(ctx, 'a'), slot(ctx, 'b')), [login('a', 4), login('b', 4), null, null]);
});

test('login --long-lived: a normal login that could not be read for a moment stays when it still works', async function () {
  const ctx = makeCtx();
  save(ctx, 'work', who('work'), login('work', 4));
  const read = ctx.store.getProfile;
  let times = 0;
  ctx.store.getProfile = function (n) {
    if (n === 'work' && times++ === armed) throw locked();
    return read.call(this, n);
  };
  let armed = -1;
  const mint = async () => {
    armed = times; // the first look after the browser fails
    return {
      email: 'work@example.com',
      org: null,
      expiresAt: '2027-12-01',
      blob: blob({ accessToken: 'AT-FAKE-year' }),
    };
  };
  const r = await loginmod.performLongLived(ctx, { name: 'work', mint: mint, now: NOW });
  ctx.store.getProfile = read;
  assert.strictEqual(r.replacedProfile, false);
  assert.strictEqual(ctx.store.getProfile('work'), login('work', 4));
  assert.match(r.problems.join(), /its normal login was not replaced/);
});

test('a one-year token that cannot be saved is not what a plain restore-capture puts back', async function () {
  const ctx = makeCtx();
  save(ctx, 'work', who('work'), login('work', 4));
  const minted = blob({ accessToken: 'AT-FAKE-year', expiresAt: NOW + 8760 * HOUR });
  const write = ctx.store.setProfile;
  ctx.store.setProfile = function (n, b) {
    if (n === longtoken.storeName('work')) throw locked();
    return write.call(this, n, b);
  };
  const mint = async () => ({ email: 'work@example.com', org: null, expiresAt: '2027-12-01', blob: minted });
  await assert.rejects(loginmod.performLongLived(ctx, { name: 'work', mint: mint, now: NOW }), function (e) {
    assert.match(e.message, /keyflip login work --long-lived/);
    assert.doesNotMatch(e.message, /restore-capture|AT-FAKE/);
    return true;
  });
  ctx.store.setProfile = write;
  assert.deepStrictEqual(kept(ctx, 'work'), [minted]);
  assert.notStrictEqual(capturekeep.newestIs(ctx, 'work', minted), kept(ctx, 'work')[0]);
  assert.strictEqual(capturekeep.newestIs(ctx, 'work', minted), null);
});

test('what an older keyflip noted about a login: only the account the profile endpoint named counts', function () {
  const live = login('c', 4);
  const noted = (acct) => {
    const ctx = twoOrgs();
    ctx.store.setLive(live);
    writeClaude(ctx, { oauthAccount: who('work', 'org-a'), userID: 'u' });
    const entry = { name: 'a', email: acct.emailAddress, accountUuid: acct.accountUuid, org: acct.organizationUuid };
    fs.writeFileSync(
      path.join(ctx.configDir, '.identity-cache.json'),
      JSON.stringify({
        [identity.fingerprints(live).access]: Object.assign(entry, { source: 'token-profile', at: NOW }),
      }),
    );
    return ctx;
  };
  assert.strictEqual(identity.liveSync(noted(who('work', 'org-b'))).name, 'b');
  // Another organization, or an account that is not saved (any more): nobody's place is taken.
  for (const acct of [who('work', 'org-c'), who('stranger')]) {
    const ctx = noted(acct);
    assert.strictEqual(identity.liveSync(ctx).name, null);
    core.performSwitch(ctx, 'b');
    assert.deepStrictEqual(both(ctx), [login('a', 4), login('b', 4)]);
    const own = profiles.list(ctx.configDir).filter((n) => ctx.store.getProfile(n) === live);
    assert.ok(own.length === 1 || kept(ctx, 'a').concat(kept(ctx, 'b')).indexOf(live) !== -1, 'the login is kept');
  }
});

test('keyflip add with an old label: a login goes where the profile endpoint says, never to the account of the label', function () {
  const live = login('new', 4);
  // The endpoint named `acct`; ~/.claude.json still says `label`.
  const make = (acct, label) => {
    const ctx = twoOrgs();
    save(ctx, 'home', who('home'), login('home', 4));
    ctx.store.setLive(live);
    writeClaude(ctx, { oauthAccount: label, userID: 'u' });
    const entry = { name: null, email: acct.emailAddress, accountUuid: acct.accountUuid, org: acct.organizationUuid };
    fs.writeFileSync(
      path.join(ctx.configDir, '.identity-cache.json'),
      JSON.stringify({
        [identity.fingerprints(live).access]: Object.assign(entry, { source: 'token-profile', at: NOW }),
      }),
    );
    return ctx;
  };
  const holds = (ctx) => profiles.list(ctx.configDir).filter((n) => ctx.store.getProfile(n) === live);
  const org = (ctx, n) => profiles.read(ctx.configDir, n).oauthAccount.organizationUuid;
  for (const label of [who('home'), who('stranger'), who('work', 'org-a')]) {
    // Another organization of a saved e-mail, or an account nobody saved: a new one, with its own ids.
    for (const acct of [who('work', 'org-c'), who('new', 'org-n')])
      for (const name of [undefined, 'mine']) {
        const ctx = make(acct, label);
        const r = core.addCurrent(ctx, name);
        assert.deepStrictEqual(holds(ctx), [r.name]);
        assert.ok(name ? r.name === name : ['a', 'b', 'home'].indexOf(r.name) === -1, r.name);
        assert.strictEqual(org(ctx, r.name), acct.organizationUuid);
        assert.throws(() => core.addCurrent(make(acct, label), 'home'), /already exists for home@example\.com/);
      }
    // A saved one: its login only, also when the person gives another name.
    for (const name of [undefined, 'mine']) {
      const ctx = make(who('work', 'org-b'), label);
      assert.strictEqual(core.addCurrent(ctx, name).name, 'b');
      assert.deepStrictEqual(holds(ctx), ['b']);
      assert.strictEqual(org(ctx, 'b'), 'org-b');
    }
    // The endpoint gave no organization: it is a or b, and the person says which.
    let ctx = make(who('work'), label);
    assert.throws(() => core.addCurrent(ctx), /a or b/);
    assert.deepStrictEqual(holds(ctx), []);
    ctx = make(who('work'), label);
    assert.strictEqual(core.addCurrent(ctx, 'b').name, 'b');
    assert.deepStrictEqual(holds(ctx), ['b']);
    assert.strictEqual(org(ctx, 'b'), 'org-b');
  }
});

test('the ids of a label for another organization are never saved beside a login', async function () {
  const orgs = (ctx) =>
    profiles.list(ctx.configDir).map((n) => n + ' ' + profiles.read(ctx.configDir, n).oauthAccount.organizationUuid);
  const says = (org) => async () => ({
    status: 200,
    ok: true,
    json: async () => ({ account: { uuid: 'uuid-work', email: 'work@example.com' }, organization: { uuid: org } }),
  });
  // The live login is b's; ~/.claude.json names an organization nobody saved. The server is asked, or it is offline.
  for (const online of [true, false])
    for (const target of ['a', 'b', 'home']) {
      const ctx = twoOrgs();
      save(ctx, 'home', who('home', 'org-h'), login('home', 4));
      ctx.store.setLive(login('b', 4));
      writeClaude(ctx, { oauthAccount: who('work', 'org-d'), userID: 'u' });
      if (online) ctx.fetch = says('org-b');
      if (online) await core.prepareSwitch(ctx);
      core.performSwitch(ctx, target);
      assert.deepStrictEqual(orgs(ctx), ['a org-a', 'b org-b', 'home org-h']);
      assert.deepStrictEqual(both(ctx), [login('a', 4), login('b', 4)]);
    }
  // keyflip add of a new account: with the ids the server named, whatever the label says and however many are saved.
  for (const label of [who('work', 'org-x'), who('work'), { emailAddress: 'work@example.com' }])
    for (const names of [[], ['a'], ['a', 'b']])
      for (const name of [undefined, 'mine']) {
        const ctx = makeCtx();
        for (const n of names) save(ctx, n, who('work', 'org-' + n), login(n, 4));
        ctx.store.setLive(login('c', 4));
        writeClaude(ctx, { oauthAccount: label, userID: 'u' });
        ctx.fetch = says('org-c');
        await core.prepareSwitch(ctx);
        const added = core.addCurrent(ctx, name).name;
        assert.ok(!name || added === name);
        assert.deepStrictEqual(
          orgs(ctx),
          names
            .map((n) => n + ' org-' + n)
            .concat(added + ' org-c')
            .sort(),
        );
        assert.strictEqual(core.addCurrent(ctx).name, added);
      }
  // A label without the organization does not take away the saved one.
  const ctx = makeCtx();
  save(ctx, 'work', who('work', 'org-a'), login('work', 4));
  ctx.store.setLive(login('work', 9));
  writeClaude(ctx, { oauthAccount: { emailAddress: 'WORK@example.com' }, userID: 'u' });
  assert.strictEqual(core.addCurrent(ctx).name, 'work');
  assert.deepStrictEqual(orgs(ctx), ['work org-a']);
});

test('one account saved under two names is no doubt for a sign-in either', async function () {
  const year = blob({ accessToken: 'AT-FAKE-year', expiresAt: NOW + 8760 * HOUR });
  const mint = async () => ({ email: 'work@example.com', org: 'org', expiresAt: '2027-12-01', blob: year });
  // Saved from Claude (with the account id) or by a sign-in (without).
  for (const acct of [who('work', 'org'), { emailAddress: 'work@example.com', organizationUuid: 'org' }]) {
    const make = () => {
      const ctx = makeCtx();
      for (const n of ['a', 'b']) save(ctx, n, acct, login(n, 4));
      return ctx;
    };
    for (const org of ['org', null]) {
      const ctx = make();
      assert.strictEqual(signIn(ctx, org), 'a');
      assert.strictEqual(ctx.store.getProfile('b'), login('b', 4));
      assert.deepStrictEqual(profiles.read(ctx.configDir, 'a').oauthAccount, acct); // the ids stay
      assert.strictEqual(signIn(ctx, org, { email: 'work@example.com' }), 'a');
      assert.strictEqual(signIn(ctx, org, { name: 'b' }), 'b');
    }
    for (const opts of [{}, { email: 'work@example.com' }, { name: 'a' }]) {
      const ctx = make();
      const r = await loginmod.performLongLived(ctx, Object.assign({ mint: mint, now: NOW }, opts));
      assert.strictEqual(r.name, 'a');
      assert.deepStrictEqual(profiles.list(ctx.configDir), ['a', 'b']);
    }
  }
});

test('keyflip add of an account under two names saves it under the name that holds it, or the one the person gives', function () {
  const make = () => {
    const ctx = makeCtx();
    for (const n of ['a', 'b']) save(ctx, n, who('work', 'org'), login(n, 4));
    writeClaude(ctx, { oauthAccount: who('work', 'org'), userID: 'u' });
    ctx.store.setLive(login('b', 4));
    return ctx;
  };
  assert.strictEqual(core.addCurrent(make()).name, 'b');
  let ctx = make();
  assert.strictEqual(core.addCurrent(ctx, 'b').name, 'b');
  assert.strictEqual(ctx.store.getProfile('a'), login('a', 4));
  ctx = make();
  assert.strictEqual(core.addCurrent(ctx, 'a').name, 'a');
});

// ---- the switch to the account that is live already ----

test('keyflip <the live account>: a login that cannot be kept stops the command with exit code 1', async function () {
  const ctx = workIsLive();
  ctx.store.setLive(login('renewed by claude', 9));
  noBackups(ctx);
  for (const args of [['work'], ['work', '--only', 'cli']]) {
    const r = await cli(args, ctx);
    assert.strictEqual(r.code, 1, args.join(' '));
    assert.match(r.err, /could not be copied to the backups/);
    assert.doesNotMatch(r.out, /already/);
  }
});

test('keyflip <the live account> with Claude open and only the CLI login behind is not refused', async function () {
  const ctx = workIsLive();
  ctx.store.setLive(login('renewed by claude', 9));
  process.env.KEYFLIP_TEST_CLAUDE = 'running';
  try {
    const r = await cli(['work'], ctx);
    assert.strictEqual(r.code, 0, r.err);
    assert.match(r.out, /already active/);
  } finally {
    process.env.KEYFLIP_TEST_CLAUDE = 'stopped';
  }
  assert.strictEqual(ctx.store.getProfile('work'), login('renewed by claude', 9));
});

const mcpSwitch = (ctx) =>
  mcp.TOOLS.find((x) => x.name === 'keyflip_switch').run(ctx, { name: 'work', surface: 'cli', confirm: true }, {});

test('MCP: the policy and an error stop the switch to the live account too; a login put back is a switch', async function () {
  let ctx = workIsLive();
  ctx.store.setLive(login('renewed by claude', 9));
  policy.addRule(ctx, { match: { cwdPrefix: process.cwd() }, deny: { accounts: ['work'] } });
  await assert.rejects(mcpSwitch(ctx), { code: 'POLICY_DENIED' });
  assert.strictEqual(ctx.store.getProfile('work'), login('work', 4));

  ctx = workIsLive();
  ctx.store.setLive(login('renewed by claude', 9));
  noBackups(ctx);
  await assert.rejects(mcpSwitch(ctx), { code: 'EKEEPLOGIN' });

  ctx = workIsLive();
  assert.ok((await mcpSwitch(ctx)).alreadyActive);
  ctx.store.setProfile('work', login('renewed', 9));
  const r = await mcpSwitch(ctx);
  assert.deepStrictEqual([r.cliSwitched, r.switched && r.switched.name], [true, 'work']);
  assert.strictEqual(ctx.store.getLive(), login('renewed', 9));
});

test('the menu: the account is not the live one any more when the lock is free, so it is an ordinary switch', async function () {
  const ctx = workIsLive();
  const l = await lock.acquire(ctx.configDir);
  const input = new PassThrough();
  let out = '';
  const done = menu.runMenuLine(ctx, { input: input, out: { write: (s) => ((out += s), true) } });
  input.write('2\n');
  await nap(150);
  core.performSwitch(ctx, 'home');
  l.release();
  for (let i = 0; i < 300 && !/Switched|CLI uses|already active/.test(out); i++) await nap(10);
  input.end('q\n');
  await done;
  assert.match(out, /Switched .*to: work@example.com/);
  assert.strictEqual(ctx.store.getLive(), login('work', 4));
});

test('the panel shows the result of a switch in 80 columns, also with a note', async function () {
  const ctx = workIsLive();
  const input = Object.assign(new EventEmitter(), { isTTY: true, setRawMode() {}, resume() {}, pause() {} });
  let out = '';
  const note = 'the live login was not saved: it is not certain that it belongs to one or another of them; it is kept';
  const done = tui.run(ctx, {
    input: input,
    output: { columns: 80, rows: 24, write: (s) => ((out += s), true) },
    onSwitch: async () => ({ cli: true, note: note }),
  });
  input.emit('keypress', '1', { name: '1' });
  input.emit('keypress', '\r', { name: 'return' });
  for (let i = 0; i < 100 && !/not certain/.test(out); i++) await nap(5);
  input.emit('keypress', 'q', { name: 'q' });
  await done;
  assert.match(out, /Switched to home/);
  assert.match(out, /⚠ the live login was not saved/);
});
