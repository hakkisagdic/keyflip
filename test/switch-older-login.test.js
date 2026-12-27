// A switch saves the login that is live before another one takes its place. The saved one can be the newer of the two:
// a session (`keyflip run`) or a job renewed it meanwhile.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import * as accountdir from '../src/accountdir.js';
import * as capturekeep from '../src/capturekeep.js';
import * as core from '../src/core.js';
import * as fleet from '../src/fleet.js';
import * as identity from '../src/identity.js';
import * as mcp from '../src/mcp.js';
import * as menu from '../src/menu.js';
import * as profiles from '../src/profiles.js';
import * as session from '../src/session.js';
import { main } from '../src/cli.js';
import { makeCtx, slow, writeClaude } from './helpers.js';

const HOUR = 3600000;
const NOW = Date.now();
const blob = (o) => JSON.stringify({ claudeAiOauth: o });
const login = (n, hours) =>
  blob({ accessToken: 'AT-FAKE-' + n, refreshToken: 'RT-FAKE-' + n, expiresAt: NOW + hours * HOUR });
const oneYear = (n) => blob({ accessToken: 'AT-FAKE-' + n, expiresAt: NOW + 8760 * HOUR, scopes: ['user:inference'] });
const who = (n) => ({ accountUuid: 'uuid-' + n, emailAddress: n + '@example.com' });

// `work` is live and saved with the same login; `home` is another saved account.
function workIsLive(first) {
  const ctx = makeCtx();
  for (const n of ['work', 'home']) {
    profiles.write(ctx.configDir, { name: n, email: n + '@example.com', oauthAccount: who(n), userID: n });
    ctx.store.setProfile(n, login(n, 4));
  }
  if (first) ctx.store.setProfile('work', first);
  core.performSwitch(ctx, 'work');
  assert.strictEqual(ctx.store.getLive(), ctx.store.getProfile('work'));
  return ctx;
}
const kept = (ctx, n) =>
  capturekeep.list(ctx, n, 'cli').map((b) => fs.readFileSync(path.join(b.dir, 'cli.json'), 'utf8'));

test('a login that a session renewed is still the saved one after a switch to another account and back', function () {
  const ctx = workIsLive();
  const was = ctx.store.getLive();
  const dir = session.prepareSession(ctx, 'work', { share: false });
  fs.writeFileSync(path.join(dir, '.credentials.json'), login('renewed', 9));
  assert.strictEqual(session.endSession(ctx, 'work').result, 'saved');
  core.performSwitch(ctx, 'home');
  assert.strictEqual(ctx.store.getProfile('work'), login('renewed', 9));
  assert.deepStrictEqual(kept(ctx, 'work'), [was], 'the one that was live is kept, once');
  core.performSwitch(ctx, 'work');
  assert.strictEqual(ctx.store.getLive(), login('renewed', 9));
  assert.strictEqual(ctx.store.getProfile('home'), login('home', 4));
});

test('so is one that a job renewed', function () {
  const ctx = workIsLive();
  const dir = accountdir.prepare(ctx, 'work', {}).dir;
  fs.writeFileSync(path.join(dir, '.credentials.json'), login('renewed', 9));
  assert.strictEqual(accountdir.syncBack(ctx, 'work').result, 'saved');
  core.performSwitch(ctx, 'home');
  assert.strictEqual(ctx.store.getProfile('work'), login('renewed', 9));
});

test('and when ~/.claude.json carries the label of another account', async function () {
  const ctx = workIsLive();
  ctx.fetch = says(who('work'), {});
  await core.prepareSwitch(ctx);
  writeClaude(ctx, { oauthAccount: who('home'), userID: 'home' });
  const id = identity.liveSync(ctx);
  assert.deepStrictEqual([id.name, id.mismatch, id.verified], ['work', true, true]);
  ctx.store.setProfile('work', login('renewed', 9));
  core.performSwitch(ctx, 'home');
  assert.strictEqual(ctx.store.getProfile('work'), login('renewed', 9));
});

test('the live login is saved when it is the newer one, or when nothing tells which one is', function () {
  const noEnd = blob({ accessToken: 'AT-x', refreshToken: 'RT-x' });
  for (const [saved, live] of [
    [login('work', 4), login('renewed by claude', 9)],
    [login('work', -5), login('renewed by claude', -1)],
    [login('work', 4), login('the same end', 4)],
    [noEnd, login('live', 4)],
    [login('work', 4), noEnd],
    ['{"claudeAiOauth":{"acc', login('live', 4)],
    [blob({ accessToken: 'AT-no-refresh', expiresAt: NOW + 9 * HOUR }), login('live', 4)],
    [oneYear('work'), login('a full one', 8)],
  ]) {
    const ctx = workIsLive();
    ctx.store.setProfile('work', saved);
    ctx.store.setLive(live);
    core.performSwitch(ctx, 'home');
    assert.strictEqual(ctx.store.getProfile('work'), live, saved);
    assert.deepStrictEqual(kept(ctx, 'work'), [saved]);
  }
});

test('a one-year token that is live does not replace a full login that was saved since', function () {
  const ctx = workIsLive(oneYear('work'));
  ctx.store.setProfile('work', login('full', 8));
  core.performSwitch(ctx, 'home');
  assert.strictEqual(ctx.store.getProfile('work'), login('full', 8));
});

// Every way to pick an account that a person or an agent has. Each picks `work`, the second of the two.
const nap = (ms) => new Promise((r) => setTimeout(r, ms));
function terminal() {
  return Object.assign(new EventEmitter(), { isTTY: true, setRawMode() {}, resume() {}, pause() {} });
}
async function panel(ctx) {
  const input = terminal();
  const own = { stdin: Object.getOwnPropertyDescriptor(process, 'stdin'), write: process.stdout.write, fetch };
  let out = '';
  process.stdout.write = function (s) {
    if (typeof s !== 'string') return own.write.apply(process.stdout, arguments); // the test runner's own
    out += s;
    return true;
  };
  Object.defineProperty(process, 'stdin', { value: input, configurable: true });
  globalThis.fetch = async () => ({ ok: false, status: 503 });
  try {
    const done = main(['ui'], ctx);
    for (let i = 0; i < 500 && !input.listenerCount('keypress'); i++) await nap(10);
    input.emit('keypress', '2', { name: '2' });
    input.emit('keypress', '\r', { name: 'return' });
    for (let i = 0; i < 500 && !/already active|Switched|❌/.test(out); i++) await nap(10);
    input.emit('keypress', 'q', { name: 'q' });
    await done;
  } finally {
    process.stdout.write = own.write;
    Object.defineProperty(process, 'stdin', own.stdin);
    globalThis.fetch = own.fetch;
  }
  return out;
}
async function lineMenu(ctx) {
  const input = new PassThrough();
  let out = '';
  const done = menu.runMenuLine(ctx, { input: input, out: { write: (s) => ((out += s), true) } });
  input.end('2\nq\n');
  await done;
  return out;
}
async function keysMenu(ctx) {
  const input = terminal();
  let out = '';
  const done = menu.runMenuKeys(ctx, { input: input, output: { write: (s) => ((out += s), true) } });
  input.emit('keypress', '2', { name: '2' });
  for (let i = 0; i < 500 && !/already active|CLI uses|Switched|❌/.test(out); i++) await nap(10);
  await nap(20);
  input.emit('keypress', 'q', { name: 'q' });
  await done;
  return out;
}
const command = (ctx) => ({
  id: 'c1',
  type: 'switch',
  to: fleet.identity(ctx).machineId,
  payload: { account: 'work' },
});
const WAYS = {
  'core.performSwitch': async (ctx) => JSON.stringify(core.performSwitch(ctx, 'work')),
  'the panel (keyflip ui)': panel,
  'the menu, line by line': lineMenu,
  'the menu, by keys': keysMenu,
  'a fleet command': async (ctx) => JSON.stringify(fleet.applyCommand(ctx, command(ctx), { allowSwitch: true })),
  'MCP keyflip_switch': async (ctx) =>
    JSON.stringify(
      await mcp.TOOLS.find((x) => x.name === 'keyflip_switch').run(
        ctx,
        { name: 'work', surface: 'cli', confirm: true },
        {},
      ),
    ),
  'keyflip work': async (ctx) => main(['work', '--only', 'cli'], ctx),
};
process.env.KEYFLIP_TEST_CLAUDE = 'stopped';

for (const way of Object.keys(WAYS)) {
  test(way + ' to the account that is live: its renewed login is saved and stays live', async function () {
    const ctx = workIsLive();
    ctx.store.setLive(login('renewed by claude', 9));
    await WAYS[way](ctx);
    assert.strictEqual(ctx.store.getLive(), login('renewed by claude', 9));
    assert.strictEqual(ctx.store.getProfile('work'), login('renewed by claude', 9));
    assert.deepStrictEqual(kept(ctx, 'work'), [login('work', 4)]);
  });

  test(way + ' to the account that is live: the saved login is put back when it is the better one', async function () {
    for (const live of [login('spent', 4), blob({ accessToken: 'AT-FAKE-cannot-renew', expiresAt: NOW + 20 * HOUR })]) {
      const ctx = workIsLive();
      ctx.store.setLive(live);
      ctx.store.setProfile('work', login('renewed', 9));
      await WAYS[way](ctx);
      assert.strictEqual(ctx.store.getLive(), login('renewed', 9));
      assert.strictEqual(ctx.store.getProfile('work'), login('renewed', 9));
      assert.deepStrictEqual(kept(ctx, 'work'), [live]);
    }
  });
}

test('picking the account that is live, with the same login saved, is no switch', async function () {
  const ctx = workIsLive();
  const since = fs.readFileSync(path.join(ctx.configDir, '.live-since.json'), 'utf8');
  await nap(5);
  assert.deepStrictEqual(core.performSwitch(ctx, 'work'), { cli: true, already: true });
  assert.strictEqual(fs.readFileSync(path.join(ctx.configDir, '.live-since.json'), 'utf8'), since);
  for (const way of ['the panel (keyflip ui)', 'the menu, line by line', 'the menu, by keys'])
    assert.match(await WAYS[way](ctx), /is already active/, way);
  assert.deepStrictEqual(kept(ctx, 'work'), []);
});

const says = (account, organization) => async () => ({
  status: 200,
  ok: true,
  json: async () => ({ account: { uuid: account.accountUuid, email: account.emailAddress }, organization }),
});

test('the account server names the account: its login is saved and the wrong label is repaired', async function () {
  const ctx = workIsLive();
  ctx.store.setLive(login('renewed by claude', 9));
  writeClaude(ctx, { oauthAccount: who('home'), userID: 'home' });
  ctx.fetch = says(who('work'), {});
  await core.prepareSwitch(ctx);
  core.performSwitch(ctx, 'work');
  for (const has of [ctx.store.getLive(), ctx.store.getProfile('work')])
    assert.strictEqual(has, login('renewed by claude', 9));
  assert.strictEqual(core.currentEmail(ctx), 'work@example.com');
  assert.strictEqual(ctx.store.getProfile('home'), login('home', 4));
});

test("a copy of another account's login that is saved for the account gives way to its own live one", function () {
  const ctx = workIsLive();
  ctx.store.setProfile('work', login('home', 4));
  core.performSwitch(ctx, 'work');
  for (const has of [ctx.store.getLive(), ctx.store.getProfile('work')]) assert.strictEqual(has, login('work', 4));
});

// ---- a saved login that cannot be read ----

const locked = () => Object.assign(new Error('the Keychain did not answer'), { code: 'EKEYCHAIN' });

test('nothing is written over a saved login that cannot be read, and the person is told', async function () {
  for (const way of ['core.performSwitch', 'the menu, line by line']) {
    const ctx = workIsLive();
    const read = ctx.store.getProfile;
    ctx.store.setProfile('work', login('renewed', 9));
    ctx.store.getProfile = function (n) {
      if (n === 'work') throw locked();
      return read.call(this, n);
    };
    const said = way === 'core.performSwitch' ? core.performSwitch(ctx, 'home').note : await firstOfMenu(ctx);
    assert.match(
      said,
      /'work': its saved login could not be read \(the Keychain did not answer\).*kept in the backups/,
    );
    ctx.store.getProfile = read;
    assert.strictEqual(ctx.store.getProfile('work'), login('renewed', 9));
    assert.strictEqual(ctx.store.getLive(), login('home', 4));
    assert.deepStrictEqual(kept(ctx, 'work'), [login('work', 4)]);
    assert.strictEqual(capturekeep.pick(ctx, 'work', 'cli'), null, 'it is marked: a plain restore does not offer it');
  }
});
async function firstOfMenu(ctx) {
  const input = new PassThrough();
  let out = '';
  const done = menu.runMenuLine(ctx, { input: input, out: { write: (s) => ((out += s), true) } });
  input.end('1\nq\n');
  await done;
  return out;
}

test('no single read of the Keychain that fails loses a login, whichever it is', function () {
  for (const target of ['home', 'work'])
    for (const [saved, live] of [
      [login('renewed', 9), login('old', 4)],
      [login('old', 4), login('renewed', 9)],
    ]) {
      let failed = true;
      for (let nth = 1; failed; nth++) {
        const ctx = workIsLive();
        ctx.store.setProfile('work', saved);
        ctx.store.setLive(live);
        const read = ctx.store.getProfile;
        let n = 0;
        failed = false;
        ctx.store.getProfile = function (name) {
          if (name === 'work' && ++n === nth) {
            failed = true;
            throw locked();
          }
          return read.call(this, name);
        };
        try {
          core.performSwitch(ctx, target);
        } catch (e) {
          assert.match(e.message, /did not answer|no stored credentials/);
        }
        ctx.store.getProfile = read;
        const all = kept(ctx, 'work').concat(ctx.store.getProfile('work'), ctx.store.getLive());
        const at = target + ', read ' + nth;
        for (const one of [saved, live]) assert.ok(all.includes(one), at + ': ' + one);
        if (saved === login('renewed', 9)) assert.strictEqual(ctx.store.getProfile('work'), saved, at);
      }
    }
});

// ---- a copy that cannot be written ----

test('a switch that cannot keep a login first does not happen and says why', async function () {
  const unreadable = 'unreadable';
  for (const [target, saved, live] of [
    ['home', login('old', 4), login('renewed', 9)], // the saved one would be replaced
    ['home', login('renewed', 9), login('old', 4)], // the live one would be
    ['home', unreadable, login('old', 4)],
    ['work', login('old', 4), login('renewed', 9)],
    ['work', login('renewed', 9), login('old', 4)],
  ]) {
    const ctx = workIsLive();
    const read = ctx.store.getProfile;
    if (saved === unreadable)
      ctx.store.getProfile = function (n) {
        if (n === 'work') throw locked();
        return read.call(this, n);
      };
    else ctx.store.setProfile('work', saved);
    ctx.store.setLive(live);
    const label = fs.readFileSync(ctx.claudeConfigPath, 'utf8');
    fs.writeFileSync(capturekeep.rootDir(ctx), 'no folder can be made here');
    assert.throws(() => core.performSwitch(ctx, target), {
      code: 'EKEEPLOGIN',
      message: /the switch was stopped before any login was replaced: .*could not be copied to the backups \(E/,
    });
    if (target === 'home') assert.match(await firstOfMenu(ctx), /❌ the switch was stopped/);
    if (saved === login('old', 4)) assert.throws(() => core.addCurrent(ctx), { code: 'ECAPTUREREFUSED' });
    ctx.store.getProfile = read;
    assert.strictEqual(ctx.store.getLive(), live);
    assert.strictEqual(ctx.store.getProfile('work'), saved === unreadable ? login('work', 4) : saved);
    assert.strictEqual(fs.readFileSync(ctx.claudeConfigPath, 'utf8'), label);
  }
});

// ---- which saved account it is ----

test('an e-mail in other letters with the same account id is the same account', function () {
  const ctx = workIsLive();
  ctx.store.setLive(login('renewed by claude', 9));
  writeClaude(ctx, { oauthAccount: { accountUuid: 'uuid-work', emailAddress: 'WORK@Example.com' } });
  assert.strictEqual(core.isActive(ctx, 'work'), true);
  core.performSwitch(ctx, 'work');
  assert.strictEqual(ctx.store.getProfile('work'), login('renewed by claude', 9));
});

test('a label that says less does not take the ids from the saved account', function () {
  const ctx = workIsLive();
  ctx.store.setLive(login('renewed by claude', 9));
  writeClaude(ctx, { oauthAccount: { emailAddress: 'work@example.com' } });
  core.performSwitch(ctx, 'home');
  assert.strictEqual(ctx.store.getProfile('work'), login('renewed by claude', 9));
  assert.strictEqual(profiles.read(ctx.configDir, 'work').oauthAccount.accountUuid, 'uuid-work');
});

// One person, one e-mail and one account id, signed in for two organizations; `home` is somebody else.
const inOrg = (org) => ({ ...who('work'), organizationUuid: org });
function twoOrgs(label) {
  const ctx = workIsLive();
  for (const n of ['org-a', 'org-b']) {
    profiles.write(ctx.configDir, { name: n, email: 'work@example.com', oauthAccount: inOrg(n), userID: n });
    ctx.store.setProfile(n, login(n, 4));
  }
  profiles.remove(ctx.configDir, 'work');
  // The live login did not come from keyflip, so it noted no account for it.
  for (const f of fs.readdirSync(ctx.configDir))
    if (f.startsWith('.live-account-')) fs.unlinkSync(path.join(ctx.configDir, f));
  ctx.store.setLive(login('live', 9));
  writeClaude(ctx, { oauthAccount: label });
  return ctx;
}
const active = (ctx) =>
  core
    .listProfiles(ctx)
    .filter((e) => e.active)
    .map((e) => e.name);

test('the same e-mail in two organizations: the login goes to the one it belongs to', async function () {
  for (const server of [false, true]) {
    const ctx = twoOrgs(server ? who('work') : inOrg('org-b'));
    ctx.fetch = says(who('work'), { uuid: 'org-b' });
    if (server) await core.prepareSwitch(ctx);
    assert.deepStrictEqual(active(ctx), ['org-b']);
    core.performSwitch(ctx, 'org-a');
    assert.strictEqual(ctx.store.getProfile('org-b'), login('live', 9));
    assert.strictEqual(ctx.store.getProfile('org-a'), login('org-a', 4));
    assert.strictEqual(ctx.store.getLive(), login('org-a', 4));
    assert.deepStrictEqual(active(ctx), ['org-a']);
  }
});

test('when nobody can tell which of the two it is, it is saved under neither name', function () {
  for (const [label, shown] of [
    [who('work'), ['org-a']], // no organization: the likely one is shown as active
    [{ emailAddress: 'work@example.com' }, ['org-a']],
    [inOrg('org-c'), []], // a third one
  ])
    for (const target of ['org-a', 'home']) {
      const ctx = twoOrgs(label);
      assert.deepStrictEqual(active(ctx), shown);
      assert.match(core.performSwitch(ctx, target).note, /not certain that it belongs to org-a or org-b.*kept in the/);
      for (const n of ['org-a', 'org-b', 'home']) assert.strictEqual(ctx.store.getProfile(n), login(n, 4));
      assert.deepStrictEqual(profiles.list(ctx.configDir), ['home', 'org-a', 'org-b']);
      assert.deepStrictEqual(kept(ctx, 'org-a'), [login('live', 9)]);
      assert.strictEqual(capturekeep.pick(ctx, 'org-a', 'cli'), null);
    }
});

test('a third organization that the profile endpoint named is a new account, saved at the switch', async function () {
  for (const target of ['org-a', 'home']) {
    const ctx = twoOrgs(who('work'));
    ctx.fetch = says(who('work'), { uuid: 'org-c' });
    await core.prepareSwitch(ctx);
    assert.deepStrictEqual(active(ctx), []);
    core.performSwitch(ctx, target);
    for (const n of ['org-a', 'org-b', 'home']) assert.strictEqual(ctx.store.getProfile(n), login(n, 4));
    const added = profiles.list(ctx.configDir).filter((n) => ['home', 'org-a', 'org-b'].indexOf(n) === -1);
    assert.deepStrictEqual(
      added.map((n) => [ctx.store.getProfile(n), profiles.read(ctx.configDir, n).oauthAccount.organizationUuid]),
      [[login('live', 9), 'org-c']],
    );
  }
});

test('of two that it can be, the one that holds this very login is meant', async function () {
  const ctx = twoOrgs(who('work'));
  ctx.store.setLive(login('org-b', 4));
  ctx.fetch = says(who('work'));
  await core.prepareSwitch(ctx);
  assert.deepStrictEqual(active(ctx), ['org-b']);
});

test('nothing is copied when nothing is written over: the account has no saved login', function () {
  const ctx = workIsLive();
  ctx.store.delProfile('work');
  core.performSwitch(ctx, 'work');
  assert.deepStrictEqual(kept(ctx, 'work'), []);
});

test('nor one that has run out: it can be renewed', function () {
  const ctx = workIsLive(oneYear('work'));
  ctx.store.setProfile('work', login('full', -1));
  core.performSwitch(ctx, 'home');
  assert.strictEqual(ctx.store.getProfile('work'), login('full', -1));
  assert.deepStrictEqual(kept(ctx, 'work'), [oneYear('work')]);
});

test('the account is known by its id, or by its e-mail in other letters, when the label says no more', function () {
  for (const label of [
    { accountUuid: 'uuid-work', emailAddress: 'new@example.com' },
    { emailAddress: 'Work@Example.com' },
  ]) {
    const ctx = workIsLive();
    ctx.store.setLive(login('live', 5)); // no saved login says whose it is
    writeClaude(ctx, { oauthAccount: label });
    ctx.store.setProfile('work', login('renewed', 9));
    core.performSwitch(ctx, 'home');
    assert.strictEqual(ctx.store.getProfile('work'), login('renewed', 9));
    assert.deepStrictEqual(profiles.list(ctx.configDir).sort(), ['home', 'work']);
  }
});

test("a saved login that is another account's is replaced by the live one, however long it lasts", async function () {
  const ctx = workIsLive();
  const home = login('home', 9);
  for (const n of ['home', 'work']) ctx.store.setProfile(n, home);
  core.performSwitch(ctx, 'home', { allowDuplicate: true });
  assert.strictEqual(ctx.store.getProfile('work'), login('work', 4));
  // `home` has a newer one since, so only the account server's word tells whose this is.
  const other = workIsLive();
  other.store.setProfile('work', home);
  other.store.setProfile('home', login('home, renewed', 9));
  const email = 'home@example.com';
  other.store.setLive(home);
  other.fetch = async () => ({ status: 200, ok: true, json: async () => ({ account: { uuid: 'uuid-home', email } }) });
  await core.prepareSwitch(other);
  other.store.setLive(login('work', 4));
  core.performSwitch(other, 'home');
  assert.strictEqual(other.store.getProfile('work'), login('work', 4));
});

test('the account of the label has a new e-mail: a switch to it saves the live login first', function () {
  const ctx = workIsLive();
  ctx.store.setLive(login('renewed by claude', 9));
  writeClaude(ctx, { oauthAccount: { accountUuid: 'uuid-work', emailAddress: 'new@example.com' } });
  core.performSwitch(ctx, 'work');
  assert.strictEqual(ctx.store.getLive(), login('renewed by claude', 9));
  assert.strictEqual(ctx.store.getProfile('work'), login('renewed by claude', 9));
});

test('a live login that cannot be read stops the switch, and nothing is changed', function () {
  const ctx = workIsLive();
  const label = fs.readFileSync(ctx.claudeConfigPath, 'utf8');
  const read = ctx.store.getLive;
  ctx.store.getLive = () => {
    throw Object.assign(new Error('locked'), { code: 'EKEYCHAIN' });
  };
  for (const name of ['work', 'home']) {
    const t = Date.now();
    assert.throws(() => core.performSwitch(ctx, name), {
      code: 'EKEEPLOGIN',
      message: /stopped before any login was replaced: .*could not be read \(locked\)\. Unlock the login keychain/,
    });
    assert.ok(Date.now() - t < 1000 * slow());
  }
  ctx.store.getLive = read;
  assert.strictEqual(ctx.store.getLive(), login('work', 4));
  assert.strictEqual(fs.readFileSync(ctx.claudeConfigPath, 'utf8'), label);
});
