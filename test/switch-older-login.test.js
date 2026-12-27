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
import * as cli from '../src/cli.js';
import * as core from '../src/core.js';
import * as fleet from '../src/fleet.js';
import * as identity from '../src/identity.js';
import * as menu from '../src/menu.js';
import * as profiles from '../src/profiles.js';
import * as session from '../src/session.js';
import { makeCtx, writeClaude } from './helpers.js';

const HOUR = 3600000;
const NOW = Date.now();
const blob = (o) => JSON.stringify({ claudeAiOauth: o });
const login = (n, hours) => blob({ accessToken: 'AT-' + n, refreshToken: 'RT-' + n, expiresAt: NOW + hours * HOUR });
const oneYear = (n) => blob({ accessToken: 'AT-' + n, expiresAt: NOW + 8760 * HOUR, scopes: ['user:inference'] });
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
  ctx.fetch = async () => ({
    status: 200,
    ok: true,
    json: async () => ({ account: { uuid: 'uuid-work', email: 'work@example.com' }, organization: {} }),
  });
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

// The ways to choose an account from a list. Each ends in the same switch, or says that the account is active.
const WAYS = {
  core: async (ctx, name) => core.performSwitch(ctx, name),
  fleet: async function (ctx, name) {
    const r = fleet.applyCommand(ctx, { type: 'switch', payload: { account: name } }, { allowSwitch: true });
    assert.ok(r.ok, r.detail);
  },
  menu: async function (ctx, name) {
    const input = new PassThrough();
    const done = menu.runMenuLine(ctx, { input, out: { write: () => true } });
    input.end(1 + profiles.list(ctx.configDir).indexOf(name) + '\nq\n');
    await done;
  },
  command: (ctx, name) => quiet(() => cli.main([name, '--only', 'cli'], ctx)),
  // `keyflip ui`, with a terminal that a test types in
  panel: async function (ctx, name) {
    const input = new EventEmitter();
    Object.assign(input, { isTTY: true, setRawMode: () => input, resume: () => {}, pause: () => {} });
    const was = Object.getOwnPropertyDescriptor(process, 'stdin');
    Object.defineProperty(process, 'stdin', { value: input, configurable: true });
    try {
      await quiet(async function (out) {
        const until = async function (is) {
          for (let i = 0; i < 400 && !is(); i++) await new Promise((r) => setTimeout(r, 10));
          assert.ok(is(), 'the panel did not answer');
        };
        const done = cli.main(['ui'], ctx);
        await until(() => input.listenerCount('keypress') > 1 || /keyflip ui/.test(out.join('')));
        input.emit('keypress', String(1 + profiles.list(ctx.configDir).indexOf(name)), {});
        input.emit('keypress', '\r', { name: 'return' });
        await until(() => /Switched|already active|❌/.test(out.join('')));
        input.emit('keypress', 'q', { name: 'q' });
        await done;
      });
    } finally {
      Object.defineProperty(process, 'stdin', was);
    }
  },
};
async function quiet(run) {
  const out = [];
  const was = process.stdout.write;
  process.stdout.write = function (c, enc, cb) {
    if (typeof c !== 'string') return was.call(process.stdout, c, enc, cb);
    out.push(c);
    const done = typeof enc === 'function' ? enc : cb;
    if (done) done();
    return true;
  };
  try {
    await run(out);
  } finally {
    process.stdout.write = was;
  }
  return out.join('');
}

for (const way of Object.keys(WAYS)) {
  test(
    'the account that is live is chosen again, ' + way + ': the login that Claude renewed stays live',
    async function () {
      const ctx = workIsLive();
      ctx.store.setLive(login('renewed by claude', 9));
      await WAYS[way](ctx, 'work');
      assert.strictEqual(ctx.store.getLive(), login('renewed by claude', 9));
      core.performSwitch(ctx, 'home');
      core.performSwitch(ctx, 'work');
      assert.strictEqual(ctx.store.getLive(), login('renewed by claude', 9));
    },
  );
  test(
    'the account that is live is chosen again, ' + way + ': a newer saved login is put in its place',
    async function () {
      for (const [saved, live] of [
        [login('renewed by a session', 9), login('work', 4)],
        [login('full', -1), oneYear('work')],
        [login('full', 2), blob({ accessToken: 'AT-cut', expiresAt: NOW + 4 * HOUR })],
      ]) {
        const ctx = workIsLive();
        ctx.store.setProfile('work', saved);
        ctx.store.setLive(live);
        await WAYS[way](ctx, 'work');
        assert.strictEqual(ctx.store.getLive(), saved);
        assert.strictEqual(ctx.store.getProfile('work'), saved);
        assert.deepStrictEqual(kept(ctx, 'work'), [live]);
      }
    },
  );
}

// The next `times` reads of the saved login of `name` fail, as when the Keychain does not answer.
function failsToRead(ctx, name, times) {
  const get = ctx.store.getProfile;
  ctx.store.getProfile = function (n) {
    if (n !== name || times-- <= 0) return get.call(this, n);
    throw Object.assign(new Error('the Keychain did not answer'), { code: 'EKEYCHAIN' });
  };
  return () => {
    ctx.store.getProfile = get;
  };
}

test('a saved login that cannot be read is not written over: the live one is copied, and the person is told', async function () {
  for (const verified of [false, true]) {
    const ctx = workIsLive();
    ctx.store.setProfile('work', login('renewed', 9));
    ctx.store.setLive(login('live', 5));
    if (verified) {
      const account = { uuid: 'uuid-work', email: 'work@example.com' };
      ctx.fetch = async () => ({ status: 200, ok: true, json: async () => ({ account }) });
      assert.ok((await core.prepareSwitch(ctx)).verified);
    }
    const readable = failsToRead(ctx, 'work', 99);
    const did = core.performSwitch(ctx, 'home');
    readable();
    assert.strictEqual(ctx.store.getLive(), login('home', 4));
    assert.strictEqual(ctx.store.getProfile('work'), login('renewed', 9));
    assert.deepStrictEqual(kept(ctx, 'work'), [login('live', 5)]);
    assert.match(did.note, /saved login of 'work' could not be read.*restore-capture work --surface cli --from \S+$/);
    // The command that the note names brings it back.
    const from = did.note.split(' ').pop();
    assert.ok(capturekeep.restore(ctx, 'work', 'cli', { from }).ok);
    assert.strictEqual(ctx.store.getProfile('work'), login('live', 5));
  }
});

test('nothing is switched when the live login can be neither saved nor copied', function () {
  const cases = {
    'the saved one cannot be read': (ctx) => failsToRead(ctx, 'work', 99),
    'the store takes no login': (ctx) => {
      ctx.store.setProfile = () => {
        throw new Error('disk full');
      };
    },
  };
  for (const why of Object.keys(cases)) {
    const ctx = workIsLive();
    ctx.store.setLive(login('live', 9));
    cases[why](ctx);
    fs.rmSync(capturekeep.rootDir(ctx), { recursive: true, force: true });
    fs.writeFileSync(capturekeep.rootDir(ctx), 'no folder can be made here');
    assert.throws(() => core.performSwitch(ctx, 'home'), { code: 'EKEEPLOGIN' }, why);
    assert.strictEqual(ctx.store.getLive(), login('live', 9), why);
  }
});

test('a live login that could not be saved is copied, and the switch goes on', function () {
  const ctx = workIsLive();
  ctx.store.setLive(login('live', 9));
  ctx.store.setProfile = () => {
    throw new Error('disk full');
  };
  assert.match(core.performSwitch(ctx, 'home').note, /could not be saved \(disk full\)/);
  assert.ok(kept(ctx, 'work').includes(login('live', 9)));
});

test('one failed read of the account that is chosen does not put its one-year token in place of its full login', function () {
  const ctx = workIsLive();
  ctx.store.setProfile('longlived__home', oneYear('home'));
  const get = ctx.store.getProfile;
  let reads = 0;
  ctx.store.getProfile = function (n) {
    if (n === 'home' && ++reads > 1) throw new Error('the Keychain did not answer');
    return get.call(this, n);
  };
  assert.throws(() => core.performSwitch(ctx, 'home'), /did not answer/);
  assert.strictEqual(ctx.store.getLive(), login('work', 4));
});

test('a login that a person put back is the one that a switch uses, though the live one lasts longer', function () {
  for (const next of ['work', 'home']) {
    const ctx = workIsLive();
    capturekeep.backupCli(ctx, 'work', login('older', 2));
    ctx.store.setLive(login('live', 9));
    assert.ok(capturekeep.restore(ctx, 'work', 'cli').ok);
    core.performSwitch(ctx, next);
    core.performSwitch(ctx, 'work');
    assert.strictEqual(ctx.store.getLive(), login('older', 2));
    // Once it is in use, what Claude makes of it is newer.
    ctx.store.setLive(login('made of it', 3));
    core.performSwitch(ctx, 'home');
    assert.strictEqual(ctx.store.getProfile('work'), login('made of it', 3));
  }
});

test('one person in two organizations: the label says which of the two accounts is live', function () {
  const ctx = workIsLive();
  const org = (n) => Object.assign(who('work'), { organizationUuid: 'org-' + n });
  for (const n of ['one', 'two']) {
    profiles.write(ctx.configDir, { name: n, email: 'work@example.com', oauthAccount: org(n), userID: n });
    ctx.store.setProfile(n, login(n, 4));
  }
  core.performSwitch(ctx, 'two');
  ctx.store.setLive(login('two, renewed', 9));
  assert.deepStrictEqual(
    core
      .listProfiles(ctx)
      .filter((e) => e.active)
      .map((e) => e.name),
    ['two'],
  );
  core.performSwitch(ctx, 'one');
  assert.strictEqual(ctx.store.getLive(), login('one', 4));
  assert.strictEqual(ctx.store.getProfile('one'), login('one', 4));
  assert.strictEqual(ctx.store.getProfile('two'), login('two, renewed', 9));
  assert.strictEqual(ctx.store.getProfile('work'), login('work', 4));
});

test('nothing is copied when nothing is written over: the account has no saved login', function () {
  const ctx = workIsLive();
  ctx.store.delProfile('work');
  core.performSwitch(ctx, 'work');
  assert.deepStrictEqual(kept(ctx, 'work'), []);
});

test('a one-year token that is live is saved only when the full login that was saved since cannot be renewed', function () {
  const ctx = workIsLive(oneYear('work'));
  ctx.store.setProfile('work', login('full', -1)); // Claude renews it
  core.performSwitch(ctx, 'home');
  assert.strictEqual(ctx.store.getProfile('work'), login('full', -1));
  assert.deepStrictEqual(kept(ctx, 'work'), [oneYear('work')]);
  const spent = workIsLive(oneYear('work'));
  spent.store.setProfile('work', blob({ accessToken: 'AT-full', expiresAt: NOW - HOUR }));
  core.performSwitch(spent, 'home');
  assert.strictEqual(spent.store.getProfile('work'), oneYear('work'));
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
    assert.ok(core.isActive(ctx, 'work'));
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

test('a live login that cannot be read is not written over', function () {
  const ctx = workIsLive();
  const get = ctx.store.getLive;
  ctx.store.getLive = () => {
    throw Object.assign(new Error('locked'), { code: 'EKEYCHAIN' });
  };
  for (const name of ['work', 'home'])
    assert.throws(() => core.performSwitch(ctx, name), { code: 'EKEEPLOGIN', message: /could not be read.*locked/ });
  assert.strictEqual(get.call(ctx.store), login('work', 4));
});
