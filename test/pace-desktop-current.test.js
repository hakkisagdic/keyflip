// Regression tests for FAB-5204: pace.js and kfsupervisor.js report desktop.current from the
// cached status/autoswitch read (never Keychain, never the stale dxt:allowlistLastUpdated key).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { makeCtx, assertPrivateMode } from './helpers.js';
import * as profiles from '../src/profiles.js';
import * as appauth from '../src/appauth.js';
import * as dr from '../src/desktoprestart.js';
import * as pace from '../src/pace.js';
import * as sup from '../src/kfsupervisor.js';
import * as spawnguard from '../src/spawnguard.js';

const NOW = Date.parse('2026-12-21T08:00:00Z');
const DAY = 24 * 3600 * 1000;
const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const ACC_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACC_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function randVal() {
  return crypto.randomBytes(12).toString('hex');
}

function encryptV10(plaintext, pw) {
  const keyBuf = crypto.pbkdf2Sync(pw, 'saltysalt', 1003, 16, 'sha1');
  const cipher = crypto.createCipheriv('aes-128-cbc', keyBuf, Buffer.alloc(16, 0x20));
  return Buffer.concat([Buffer.from('v10'), cipher.update(plaintext, 'utf8'), cipher.final()]).toString('base64');
}

function seedFixture() {
  const pw = randVal();
  const ctx = makeCtx({ platform: 'darwin', appDataDir: true, nowMs: NOW });

  profiles.write(ctx.configDir, {
    name: 'acct-a',
    oauthAccount: { emailAddress: 'acct-a@example.test', organizationUuid: ORG_A, accountUuid: ACC_A },
  });
  profiles.write(ctx.configDir, {
    name: 'acct-b',
    oauthAccount: { emailAddress: 'acct-b@example.test', organizationUuid: ORG_B, accountUuid: ACC_B },
  });
  ctx.store.setProfile('acct-a', JSON.stringify({ claudeAiOauth: { accessToken: randVal(), expiresAt: NOW + DAY } }));
  ctx.store.setProfile('acct-b', JSON.stringify({ claudeAiOauth: { accessToken: randVal(), expiresAt: NOW + DAY } }));

  fs.mkdirSync(ctx.appDataDir, { recursive: true });
  fs.mkdirSync(path.join(ctx.appDataDir, 'claude-code-sessions', ACC_A, ORG_A), { recursive: true });
  fs.mkdirSync(path.join(ctx.appDataDir, 'claude-code-sessions', ACC_B, ORG_B), { recursive: true });
  fs.writeFileSync(path.join(ctx.appDataDir, 'Cookies'), 'sessionKey=FAKE-SESSION');

  // Stale allowlist says acct-a; live encrypted token cache says acct-b.
  const payload = {};
  payload[ACC_B + ':' + ORG_B + ':user:profile'] = { token: randVal(), expiresAt: NOW + DAY };
  const liveCfg = {
    ['dxt:allowlistLastUpdated:' + ORG_A]: '2026-11-19T00:00:00.000Z',
    ['dxt:allowlistLastUpdated:' + ORG_B]: '2026-11-01T00:00:00.000Z',
    'oauth:tokenCacheV2': encryptV10(JSON.stringify(payload), pw),
  };
  fs.writeFileSync(appauth.configPath(ctx), JSON.stringify(liveCfg, null, 2));

  return { ctx: ctx, pw: pw };
}

function sampleInfos() {
  return {
    'acct-a': {
      status: 'ok',
      usage: { sevenDay: { pct: 20, resetsAt: new Date(NOW + 2 * DAY).toISOString() } },
    },
    'acct-b': {
      status: 'ok',
      usage: { sevenDay: { pct: 80, resetsAt: new Date(NOW + 2 * DAY).toISOString() } },
    },
  };
}

function writeUsageCache(ctx, entries) {
  fs.writeFileSync(path.join(ctx.configDir, '.usage-cache.json'), JSON.stringify(entries, null, 2));
}

function withNoEnvPw(fn) {
  const prev = process.env.KEYFLIP_SAFE_STORAGE_PW;
  delete process.env.KEYFLIP_SAFE_STORAGE_PW;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prev !== undefined) process.env.KEYFLIP_SAFE_STORAGE_PW = prev;
    });
}

function cleanup(ctx) {
  fs.rmSync(ctx.home, { recursive: true, force: true });
}

test('pace and supervisor desktop.current match status desktop from cached read with zero Keychain calls', async function () {
  const { ctx, pw } = seedFixture();
  try {
    // 1. Status/autoswitch read resolves live token path (acct-b) and caches { account, at }.
    const statusCtx = Object.assign({}, ctx, { safeStoragePassword: pw });
    const statusDesktop = dr.desktopAccountNow(statusCtx);
    assert.strictEqual(statusDesktop, 'acct-b');
    const cacheFile = path.join(ctx.configDir, dr.DESKTOP_ACCOUNT_CACHE_FILE);
    assert.ok(fs.existsSync(cacheFile), 'desktop account cache file must exist');
    assertPrivateMode(cacheFile);

    // 2. Cached usage so supervisor tick also runs without network.
    writeUsageCache(ctx, {
      'acct-a': { at: NOW, status: 'ok', usage: sampleInfos()['acct-a'].usage },
      'acct-b': { at: NOW, status: 'ok', usage: sampleInfos()['acct-b'].usage },
    });

    // 3. No safeStoragePassword property and no env override -> any Keychain call would hit spawnguard.
    const ctxNoPw = Object.assign({}, ctx);
    delete ctxNoPw.safeStoragePassword;

    await withNoEnvPw(async function () {
      const before = spawnguard.refusedCount ? spawnguard.refusedCount() : 0;

      const p = await pace.pace(ctxNoPw, {
        cached: true,
        nowMs: NOW,
        infos: sampleInfos(),
        history: [],
        jobs: [],
      });
      assert.strictEqual(p.desktop.current, 'acct-b');
      assert.notStrictEqual(p.desktop.current, 'acct-a', 'must not use stale allowlist key');

      const out = await sup.tick(ctxNoPw, {
        nowMs: NOW,
        useModel: false,
        health: () => ({ rows: [], notices: [] }),
        syncBack: () => [],
        renew: () => ({ renewals: [] }),
        syncForward: () => [],
        jobs: () => [],
        tools: () => [],
        pace: (c) => pace.pace(c, { cached: true, nowMs: NOW, infos: sampleInfos(), history: [], jobs: [] }),
      });
      assert.strictEqual(out.desktop.current, 'acct-b');

      if (spawnguard.refusedCount) {
        assert.strictEqual(spawnguard.refusedCount() - before, 0, 'no Keychain call may be started');
      }
    });
  } finally {
    cleanup(ctx);
  }
});

test('pace falls back to .usage-cache.json appLive: true entry when desktop cache file is absent', async function () {
  const { ctx } = seedFixture();
  try {
    writeUsageCache(ctx, {
      'acct-a': { at: NOW, status: 'ok', usage: sampleInfos()['acct-a'].usage, appLive: false },
      'acct-b': { at: NOW - 1000, status: 'ok', usage: sampleInfos()['acct-b'].usage, appLive: true },
    });

    await withNoEnvPw(async function () {
      const before = spawnguard.refusedCount ? spawnguard.refusedCount() : 0;
      const p = await pace.pace(ctx, {
        cached: true,
        nowMs: NOW,
        infos: sampleInfos(),
        history: [],
        jobs: [],
      });
      assert.strictEqual(p.desktop.current, 'acct-b');
      if (spawnguard.refusedCount) {
        assert.strictEqual(spawnguard.refusedCount() - before, 0);
      }
    });
  } finally {
    cleanup(ctx);
  }
});

test('pace picks the newer timestamp between .desktop-account-cache.json and .usage-cache.json appLive', async function () {
  const { ctx } = seedFixture();
  try {
    dr.writeDesktopAccountCache(ctx, 'acct-a', { nowMs: NOW - 5000 });
    writeUsageCache(ctx, {
      'acct-b': { at: NOW - 1000, status: 'ok', usage: sampleInfos()['acct-b'].usage, appLive: true },
    });
    const p1 = await pace.pace(ctx, { cached: true, nowMs: NOW, infos: sampleInfos(), history: [], jobs: [] });
    assert.strictEqual(p1.desktop.current, 'acct-b');

    dr.writeDesktopAccountCache(ctx, 'acct-a', { nowMs: NOW });
    const p2 = await pace.pace(ctx, { cached: true, nowMs: NOW, infos: sampleInfos(), history: [], jobs: [] });
    assert.strictEqual(p2.desktop.current, 'acct-a');
  } finally {
    cleanup(ctx);
  }
});

test('a cached account that is no longer saved makes the desktop unknown over an older appLive entry', async function () {
  const { ctx } = seedFixture();
  try {
    const usage = sampleInfos()['acct-b'].usage;
    const read = () => pace.pace(ctx, { cached: true, nowMs: NOW, infos: sampleInfos(), history: [], jobs: [] });
    dr.writeDesktopAccountCache(ctx, 'acct-removed', { nowMs: NOW - 1000 });
    writeUsageCache(ctx, { 'acct-b': { at: NOW - 5000, status: 'ok', usage: usage, appLive: true } });
    assert.strictEqual((await read()).desktop.current, null);

    writeUsageCache(ctx, { 'acct-b': { at: NOW, status: 'ok', usage: usage, appLive: true } });
    assert.strictEqual((await read()).desktop.current, 'acct-b', 'a newer live reading names the account again');
  } finally {
    cleanup(ctx);
  }
});

test('with both caches absent and stale allowlist present, pace returns null (unknown) and never touches Keychain', async function () {
  const { ctx } = seedFixture();
  try {
    await withNoEnvPw(async function () {
      const before = spawnguard.refusedCount ? spawnguard.refusedCount() : 0;
      const p = await pace.pace(ctx, {
        cached: true,
        nowMs: NOW,
        infos: sampleInfos(),
        history: [],
        jobs: [],
      });
      assert.strictEqual(p.desktop.current, null);
      assert.strictEqual(p.desktop.action, 'unknown');
      if (spawnguard.refusedCount) {
        assert.strictEqual(spawnguard.refusedCount() - before, 0);
      }
    });
  } finally {
    cleanup(ctx);
  }
});

test('corrupt or unknown desktop cache entries are rejected safely', async function () {
  const { ctx } = seedFixture();
  const cacheFile = path.join(ctx.configDir, dr.DESKTOP_ACCOUNT_CACHE_FILE);
  const badContents = [
    '{not json',
    '[]',
    JSON.stringify({ account: '', at: NOW }),
    JSON.stringify({ account: 'ghost', at: NOW }),
    JSON.stringify({ account: '../etc', at: NOW }),
    JSON.stringify({ account: 'a'.repeat(30000), at: NOW }),
    JSON.stringify({ account: 'acct-b', at: 'NaN' }),
    JSON.stringify({ account: 'acct-b' }),
  ];
  try {
    for (const content of badContents) {
      fs.writeFileSync(cacheFile, content);
      const p = await pace.pace(ctx, { cached: true, nowMs: NOW, infos: sampleInfos(), history: [], jobs: [] });
      assert.strictEqual(p.desktop.current, null, 'must ignore invalid cache: ' + content.slice(0, 60));
    }
  } finally {
    cleanup(ctx);
  }
});

test('direct path writes unknown desktop cache so older appLive entry does not win until next live read', async function () {
  const { ctx, pw } = seedFixture();
  try {
    dr.writeDesktopAccountCache(ctx, 'acct-b', { nowMs: NOW - 2000 });
    writeUsageCache(ctx, {
      'acct-b': { at: NOW - 1000, status: 'ok', usage: sampleInfos()['acct-b'].usage, appLive: true },
    });
    let running = true;
    dr.request(ctx, { kind: 'account', target: 'acct-a' }, { nowMs: NOW });
    const res = await dr.processPending(ctx, {
      nowMs: NOW,
      isRunning: () => running,
      quit: async () => {
        running = false;
        return { result: 'closed' };
      },
      open: () => {
        running = true;
      },
      notify: async () => {},
      desktopAccount: () => 'acct-b',
      detector: { check: () => ({ busy: false, reason: 'idle' }) },
      gate: false,
      kinds: { account: () => ({ ok: true }) },
      waitMs: 20,
      pollMs: 2,
    });
    assert.strictEqual(res.state, 'restarted');
    assert.deepStrictEqual(dr.readDesktopAccountCache(ctx), {
      account: null,
      unknown: true,
      since: NOW,
      at: NOW,
    });
    const p1 = await pace.pace(ctx, { cached: true, nowMs: NOW, infos: sampleInfos(), history: [], jobs: [] });
    assert.strictEqual(p1.desktop.current, null, 'older appLive entry must not win over unknown cache');

    // Update live token cache to acct-a and perform next live read.
    const nextPayload = {};
    nextPayload[ACC_A + ':' + ORG_A + ':user:profile'] = { token: randVal(), expiresAt: NOW + DAY };
    const nextCfg = JSON.parse(fs.readFileSync(appauth.configPath(ctx), 'utf8'));
    nextCfg['oauth:tokenCacheV2'] = encryptV10(JSON.stringify(nextPayload), pw);
    fs.writeFileSync(appauth.configPath(ctx), JSON.stringify(nextCfg, null, 2));

    const live = dr.desktopAccountNow(Object.assign({}, ctx, { safeStoragePassword: pw, nowMs: NOW + 1000 }));
    assert.strictEqual(live, 'acct-a');
    const p2 = await pace.pace(ctx, { cached: true, nowMs: NOW + 1000, infos: sampleInfos(), history: [], jobs: [] });
    assert.strictEqual(p2.desktop.current, 'acct-a');
  } finally {
    cleanup(ctx);
  }
});

test('direct path with closed app writes unknown desktop cache over older appLive entry', async function () {
  const { ctx } = seedFixture();
  try {
    dr.writeDesktopAccountCache(ctx, 'acct-b', { nowMs: NOW - 2000 });
    writeUsageCache(ctx, {
      'acct-b': { at: NOW - 1000, status: 'ok', usage: sampleInfos()['acct-b'].usage, appLive: true },
    });
    dr.request(ctx, { kind: 'account', target: 'acct-a' }, { nowMs: NOW });
    const res = await dr.processPending(ctx, {
      nowMs: NOW,
      isRunning: () => false,
      notify: async () => {},
      kinds: { account: () => ({ ok: true }) },
    });
    assert.strictEqual(res.state, 'applied');
    assert.deepStrictEqual(dr.readDesktopAccountCache(ctx), {
      account: null,
      unknown: true,
      since: NOW,
      at: NOW,
    });
    const p = await pace.pace(ctx, { cached: true, nowMs: NOW, infos: sampleInfos(), history: [], jobs: [] });
    assert.strictEqual(p.desktop.current, null);
  } finally {
    cleanup(ctx);
  }
});

test('unverified agent flow writes unknown desktop cache over older appLive entry until next live read', async function () {
  const { ctx, pw } = seedFixture();
  try {
    fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
    // Signed out: an unreadable login that is still signed in would not be replaced at all.
    fs.writeFileSync(path.join(ctx.appDataDir, 'Cookies'), 'FAKE signed-out jar');
    fs.writeFileSync(appauth.profilePath(ctx, 'acct-a'), JSON.stringify({ 'oauth:tokenCacheV2': '' }));
    fs.writeFileSync(appauth.profileCookiesPath(ctx, 'acct-a'), 'sessionKey=FAKE-COOKIE-A');
    dr.writeDesktopAccountCache(ctx, 'acct-b', { nowMs: NOW - 2000 });
    writeUsageCache(ctx, {
      'acct-b': { at: NOW - 1000, status: 'ok', usage: sampleInfos()['acct-b'].usage, appLive: true },
    });
    const ctxNoPw = Object.assign({}, ctx);
    delete ctxNoPw.safeStoragePassword;
    // null = the password was looked up and is not there; without the field the flow asks the real Keychain.
    const ctxNullPw = Object.assign({}, ctx, { safeStoragePassword: null });
    let running = true;
    const out = await dr.switchViaAgent(ctxNullPw, 'acct-a', {
      nowMs: NOW,
      isRunning: () => running,
      quit: async () => {
        running = false;
        return { result: 'closed', message: 'Claude closed.' };
      },
      open: () => {
        running = true;
      },
      notify: async () => {},
      sessions: async () => [],
      gate: false,
      ui: null,
      turnWaitSeconds: 0,
      slackSeconds: 0,
      waitMs: 20,
      openWaitMs: 20,
      pollMs: 2,
      tickMs: 1,
      sleep: async () => {},
    });
    assert.strictEqual(out.state, 'unverified');
    assert.deepStrictEqual(dr.readDesktopAccountCache(ctx), {
      account: null,
      unknown: true,
      since: NOW,
      at: NOW,
    });
    const p1 = await pace.pace(ctxNoPw, { cached: true, nowMs: NOW, infos: sampleInfos(), history: [], jobs: [] });
    assert.strictEqual(p1.desktop.current, null);

    const nextPayload = {};
    nextPayload[ACC_A + ':' + ORG_A + ':user:profile'] = { token: randVal(), expiresAt: NOW + DAY };
    const nextCfg = JSON.parse(fs.readFileSync(appauth.configPath(ctx), 'utf8'));
    nextCfg['oauth:tokenCacheV2'] = encryptV10(JSON.stringify(nextPayload), pw);
    fs.writeFileSync(appauth.configPath(ctx), JSON.stringify(nextCfg, null, 2));

    const live = dr.desktopAccountNow(Object.assign({}, ctx, { safeStoragePassword: pw, nowMs: NOW + 1000 }));
    assert.strictEqual(live, 'acct-a');
    const p2 = await pace.pace(ctxNoPw, { cached: true, nowMs: NOW + 1000, infos: sampleInfos(), history: [], jobs: [] });
    assert.strictEqual(p2.desktop.current, 'acct-a');
  } finally {
    cleanup(ctx);
  }
});

test('open-failed agent flow overwrites cached account with unknown over older appLive entry', async function () {
  const { ctx, pw } = seedFixture();
  try {
    fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
    const payloadA = {};
    payloadA[ACC_A + ':' + ORG_A + ':user:profile'] = { token: randVal(), expiresAt: NOW + DAY };
    fs.writeFileSync(
      appauth.profilePath(ctx, 'acct-a'),
      JSON.stringify({ 'oauth:tokenCacheV2': encryptV10(JSON.stringify(payloadA), pw) }),
    );
    fs.writeFileSync(appauth.profileCookiesPath(ctx, 'acct-a'), 'sessionKey=FAKE-COOKIE-A');
    writeUsageCache(ctx, {
      'acct-b': { at: NOW - 1000, status: 'ok', usage: sampleInfos()['acct-b'].usage, appLive: true },
    });
    const ctxWithPw = Object.assign({}, ctx, { safeStoragePassword: pw });
    let running = true;
    const out = await dr.switchViaAgent(ctxWithPw, 'acct-a', {
      nowMs: NOW,
      isRunning: () => running,
      quit: async () => {
        running = false;
        return { result: 'closed', message: 'Claude closed.' };
      },
      open: () => {},
      notify: async () => {},
      sessions: async () => [],
      gate: false,
      ui: null,
      turnWaitSeconds: 0,
      slackSeconds: 0,
      waitMs: 20,
      openWaitMs: 20,
      pollMs: 2,
      tickMs: 1,
      sleep: async () => {},
    });
    assert.strictEqual(out.state, 'open-failed');
    assert.deepStrictEqual(dr.readDesktopAccountCache(ctx), {
      account: null,
      unknown: true,
      since: NOW,
      at: NOW,
    });
    const p = await pace.pace(ctx, { cached: true, nowMs: NOW, infos: sampleInfos(), history: [], jobs: [] });
    assert.strictEqual(p.desktop.current, null);
  } finally {
    cleanup(ctx);
  }
});

test('contradictory or malformed unknown cache entries are rejected and newer appLive wins over unknown', async function () {
  const { ctx } = seedFixture();
  const cacheFile = path.join(ctx.configDir, dr.DESKTOP_ACCOUNT_CACHE_FILE);
  const badUnknowns = [
    JSON.stringify({ unknown: true, account: 'acct-a', at: NOW }),
    JSON.stringify({ unknown: 'true', account: 'acct-a', at: NOW }),
    JSON.stringify({ unknown: true, at: 'bad' }),
    JSON.stringify({ unknown: true, at: -1 }),
  ];
  try {
    for (const content of badUnknowns) {
      fs.writeFileSync(cacheFile, content);
      assert.strictEqual(dr.readDesktopAccountCache(ctx), null, 'readDesktopAccountCache must reject: ' + content);
      const p = await pace.pace(ctx, { cached: true, nowMs: NOW, infos: sampleInfos(), history: [], jobs: [] });
      assert.strictEqual(p.desktop.current, null, 'pace must reject invalid unknown cache: ' + content);
    }
    dr.writeDesktopAccountUnknown(ctx, { nowMs: NOW });
    writeUsageCache(ctx, {
      'acct-a': { at: NOW + 500, status: 'ok', usage: sampleInfos()['acct-a'].usage, appLive: true },
    });
    const pNewer = await pace.pace(ctx, { cached: true, nowMs: NOW + 500, infos: sampleInfos(), history: [], jobs: [] });
    assert.strictEqual(pNewer.desktop.current, 'acct-a', 'newer appLive reading must replace older unknown marker');
  } finally {
    cleanup(ctx);
  }
});
