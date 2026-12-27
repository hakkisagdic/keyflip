// A switch saves the login that is live before another one takes its place. The saved one can be the newer of the two:
// a session (`keyflip run`) or a job renewed it meanwhile.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as accountdir from '../src/accountdir.js';
import * as capturekeep from '../src/capturekeep.js';
import * as core from '../src/core.js';
import * as identity from '../src/identity.js';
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

test('a switch to the account that is live already keeps the live login that the saved one takes the place of', function () {
  const ctx = workIsLive();
  ctx.store.setLive(login('renewed by claude', 9));
  core.performSwitch(ctx, 'work');
  assert.strictEqual(ctx.store.getLive(), login('work', 4));
  assert.deepStrictEqual(kept(ctx, 'work'), [login('renewed by claude', 9)]);
});

test('nothing is copied when nothing is written over: the account has no saved login', function () {
  const ctx = workIsLive();
  ctx.store.delProfile('work');
  core.performSwitch(ctx, 'work');
  assert.deepStrictEqual(kept(ctx, 'work'), []);
});

test('a one-year token that is live is saved when the full login that was saved since has run out', function () {
  const ctx = workIsLive(oneYear('work'));
  ctx.store.setProfile('work', login('full', -1));
  core.performSwitch(ctx, 'home');
  assert.strictEqual(ctx.store.getProfile('work'), oneYear('work'));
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

test('a live login that cannot be read does not stop the switch', function () {
  const ctx = workIsLive();
  ctx.store.getLive = () => {
    throw Object.assign(new Error('locked'), { code: 'EKEYCHAIN' });
  };
  for (const name of ['work', 'home']) assert.deepStrictEqual(core.performSwitch(ctx, name), { cli: true });
});
