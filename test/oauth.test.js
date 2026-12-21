import test from 'node:test';
import assert from 'node:assert';
import * as oauth from '../src/oauth.js';
import { makeCtx } from './helpers.js';

const NOW = 1800000000000;
function blobExpiring() {
  return JSON.stringify({
    claudeAiOauth: { accessToken: 'OLD', refreshToken: 'RT-1', expiresAt: NOW + 60000, scopes: ['a'] },
  });
}
function blobFresh() {
  return JSON.stringify({
    claudeAiOauth: { accessToken: 'OK', refreshToken: 'RT-1', expiresAt: NOW + 3 * 3600000 },
  });
}
function okFetch(calls) {
  return async function (url, opts) {
    calls.push({ url: url, body: JSON.parse(opts.body) });
    return {
      ok: true,
      json: async function () {
        return { access_token: 'NEW', refresh_token: 'RT-2', expires_in: 3600, scope: 'x y' };
      },
    };
  };
}

test('isExpiring respects the 5-minute buffer and unknown expiry', function () {
  assert.strictEqual(oauth.isExpiring(blobExpiring(), NOW), true); // 1min left < 5min buffer
  assert.strictEqual(oauth.isExpiring(blobFresh(), NOW), false); // 1h left
  assert.strictEqual(oauth.isExpiring('{"claudeAiOauth":{}}', NOW), false);
  assert.strictEqual(oauth.isExpiring('not json', NOW), false);
});

test('refreshBlob posts the refresh grant and rewrites token fields', async function () {
  const calls = [];
  const out = await oauth.refreshBlob(blobExpiring(), { fetch: okFetch(calls), nowMs: NOW });
  const d = JSON.parse(out);
  assert.strictEqual(calls[0].url, oauth.OAUTH_TOKEN_URL);
  assert.strictEqual(calls[0].body.grant_type, 'refresh_token');
  assert.strictEqual(calls[0].body.client_id, oauth.OAUTH_CLIENT_ID);
  assert.strictEqual(d.claudeAiOauth.accessToken, 'NEW');
  assert.strictEqual(d.claudeAiOauth.refreshToken, 'RT-2'); // rotated
  assert.strictEqual(d.claudeAiOauth.expiresAt, NOW + 3600000);
  assert.deepStrictEqual(d.claudeAiOauth.scopes, ['x', 'y']);
});

test('refreshBlob returns null on HTTP failure or missing refresh token', async function () {
  const bad = await oauth.refreshBlob(blobExpiring(), {
    fetch: async function () {
      return { ok: false };
    },
  });
  assert.strictEqual(bad, null);
  const noRt = JSON.stringify({ claudeAiOauth: { accessToken: 'A' } });
  assert.strictEqual(await oauth.refreshBlob(noRt, { fetch: okFetch([]) }), null);
});

test('maybeRefreshProfile refreshes an expiring profile and persists it', async function () {
  const ctx = makeCtx();
  ctx.store.setProfile('alice', blobExpiring());
  const r = await oauth.maybeRefreshProfile(ctx, 'alice', { fetch: okFetch([]), nowMs: NOW });
  assert.strictEqual(r.status, 'refreshed');
  assert.strictEqual(JSON.parse(ctx.store.getProfile('alice')).claudeAiOauth.accessToken, 'NEW');
});

test('maybeRefreshProfile skips the held live credential while refreshing an unheld account', async function () {
  const ctx = makeCtx();
  ctx.store.setProfile('alice', blobExpiring());
  ctx.store.setLive(blobExpiring());
  ctx.store.setProfile(
    'bob',
    JSON.stringify({
      claudeAiOauth: { accessToken: 'BOB-OLD', refreshToken: 'RT-BOB', expiresAt: NOW + 60000, scopes: ['a'] },
    }),
  );
  const r = await oauth.maybeRefreshProfile(ctx, 'alice', {
    fetch: okFetch([]),
    nowMs: NOW,
  });
  assert.strictEqual(r.status, 'skipped');
  assert.strictEqual(JSON.parse(ctx.store.getProfile('alice')).claudeAiOauth.accessToken, 'OLD');

  const rBob = await oauth.maybeRefreshProfile(ctx, 'bob', {
    fetch: okFetch([]),
    nowMs: NOW,
  });
  assert.strictEqual(rBob.status, 'refreshed');
  assert.strictEqual(JSON.parse(ctx.store.getProfile('bob')).claudeAiOauth.accessToken, 'NEW');
});

test('maybeRefreshProfile reports persist-failed when the rotated blob cannot be saved', async function () {
  const ctx = makeCtx();
  ctx.store.setProfile('alice', blobExpiring());
  const realSet = ctx.store.setProfile.bind(ctx.store);
  // the trial write of the old login works, the write of the new one does not
  const old = ctx.store.getProfile('alice');
  ctx.store.setProfile = function (name, val) {
    if (val !== old) throw new Error('keychain locked');
    return realSet(name, val);
  };
  const r = await oauth.maybeRefreshProfile(ctx, 'alice', { fetch: okFetch([]), nowMs: NOW });
  assert.strictEqual(r.status, 'persist-failed');
  ctx.store.setProfile = realSet;
});

test('a store that cannot be written: the provider is never asked, the old login stays (FAB-3890)', async function () {
  for (const broken of ['throws', 'keeps something else']) {
    const ctx = makeCtx();
    ctx.store.setProfile('alice', blobExpiring());
    const old = ctx.store.getProfile('alice');
    const realGet = ctx.store.getProfile.bind(ctx.store);
    let writes = 0;
    ctx.store.setProfile = function () {
      writes += 1;
      if (broken === 'throws') throw new Error('keychain locked');
    };
    if (broken !== 'throws') ctx.store.getProfile = (n) => (writes ? 'other' : realGet(n));
    let asked = 0;
    const r = await oauth.maybeRefreshProfile(ctx, 'alice', {
      fetch: async function () {
        asked += 1;
        throw new Error('must not be called');
      },
      nowMs: NOW,
    });
    assert.strictEqual(asked, 0);
    assert.ok(writes > 0);
    assert.notStrictEqual(r.status, 'refreshed');
    assert.notStrictEqual(r.status, 'dead', 'a store fault is not a dead login');
    assert.strictEqual(realGet('alice'), old);
  }
});

test('before a renewal the store is tried with the login it holds now, and only then is the provider asked (FAB-3890)', async function () {
  const ctx = makeCtx();
  ctx.store.setProfile('alice', blobExpiring());
  const old = ctx.store.getProfile('alice');
  const realSet = ctx.store.setProfile.bind(ctx.store);
  const steps = [];
  ctx.store.setProfile = function (name, val) {
    steps.push(val === old ? 'write old' : 'write new');
    return realSet(name, val);
  };
  const answer = okFetch([]);
  const r = await oauth.maybeRefreshProfile(ctx, 'alice', {
    fetch: function () {
      steps.push('ask');
      return answer.apply(null, arguments);
    },
    nowMs: NOW,
  });
  assert.strictEqual(r.status, 'refreshed');
  assert.deepStrictEqual(steps, ['write old', 'ask', 'write new']);
});

test('maybeRefreshProfile leaves fresh tokens alone', async function () {
  const ctx = makeCtx();
  ctx.store.setProfile('alice', blobFresh());
  const r = await oauth.maybeRefreshProfile(ctx, 'alice', { fetch: okFetch([]), nowMs: NOW });
  assert.strictEqual(r.status, 'fresh');
});
