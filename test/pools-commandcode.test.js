// Tests for Command Code pool reader (src/pools.js) and Command Code / Qoder rows in src/quotatable.js (FAB-4850).
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as pools from '../src/pools.js';
import * as quotatable from '../src/quotatable.js';
import { makeCtx, assertPrivateMode } from './helpers.js';

const NOW = Date.parse('2026-12-20T10:00:00.000Z');
const H = 3600 * 1000;
const MIN = 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();

const FAKE_KEY = 'FAKE-commandcode-secret-key-000000001'; // length 37
const FAKE_EMAIL = 'user@example.invalid';

function ctxFor(t) {
  const ctx = makeCtx();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  return ctx;
}

function writeCommandCodeAuth(ctx, obj) {
  const dir = path.join(ctx.home, '.commandcode');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'auth.json');
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  return file;
}

function jsonResp(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status: status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function makeGoodFetch(opts) {
  opts = opts || {};
  const calls = [];
  const limited = opts.limited !== undefined ? opts.limited : true;
  const fiveHourExceeded = opts.fiveHourExceeded !== undefined ? opts.fiveHourExceeded : true;
  const fiveHourResetAt = opts.fiveHourResetAt !== undefined ? opts.fiveHourResetAt : NOW + 2 * H;
  const weeklyResetAt = opts.weeklyResetAt !== undefined ? opts.weeklyResetAt : 0;
  const fn = async function (url, init) {
    calls.push({ url: String(url), init: init || {} });
    const u = new URL(String(url));
    if (u.pathname === '/v1/billing/credits') {
      return jsonResp(200, {
        credits: { monthlyCredits: 12.5, purchasedCredits: 5.0, freeCredits: 2.5 },
        windowLimits: {
          limited: limited,
          fiveHour: { used: 5.0, cap: 5.0, exceeded: fiveHourExceeded, resetAt: fiveHourResetAt },
          weekly: { used: 4.5, cap: 20.0, exceeded: false, resetAt: weeklyResetAt },
        },
        email: opts.extraEmail || undefined,
      });
    }
    if (u.pathname === '/v1/billing/subscriptions') {
      return jsonResp(200, {
        data: {
          planId: 'pro',
          status: 'active',
          currentPeriodStart: '2026-12-01T00:00:00.000Z',
          currentPeriodEnd: '2027-01-01T00:00:00.000Z',
          cancelAtPeriodEnd: false,
        },
      });
    }
    if (u.pathname === '/v1/usage/summary') {
      return jsonResp(200, { totalCost: 8.75 });
    }
    return jsonResp(404, { error: 'not found' });
  };
  return { fn, calls };
}

test('commandcode: reads credits, subscription and usage summary into monthly, weekly and five-hour rows', async (t) => {
  const ctx = ctxFor(t);
  writeCommandCodeAuth(ctx, { apiKey: FAKE_KEY, userName: 'alice', userId: 'usr_1' });

  // Host must be fixed to https://api.commandcode.ai regardless of env variables.
  const prevUrl = process.env.COMMAND_CODE_API_URL;
  const prevBase = process.env.COMMAND_CODE_BASE_URL;
  process.env.COMMAND_CODE_API_URL = 'https://evil.example.invalid';
  process.env.COMMAND_CODE_BASE_URL = 'https://evil.example.invalid';
  t.after(() => {
    if (prevUrl === undefined) delete process.env.COMMAND_CODE_API_URL;
    else process.env.COMMAND_CODE_API_URL = prevUrl;
    if (prevBase === undefined) delete process.env.COMMAND_CODE_BASE_URL;
    else process.env.COMMAND_CODE_BASE_URL = prevBase;
  });

  const { fn, calls } = makeGoodFetch();
  const snap = await pools.readPools(ctx, {
    nowMs: NOW,
    fetch: fn,
    skip: ['claude', 'agy', 'kiro', 'codex', 'keysmith', 'qoder', 'copilot', 'kaggle', 'recorded'],
  });

  assert.strictEqual(calls.length, 3, 'calls credits, subscriptions, usage summary');
  calls.forEach((c) => {
    assert.ok(c.url.startsWith('https://api.commandcode.ai/'), 'fixed host: ' + c.url);
    assert.strictEqual(c.init.headers.Authorization, 'Bearer ' + FAKE_KEY);
    assert.ok(c.init.signal instanceof AbortSignal, 'per-request AbortSignal attached');
  });
  const summaryUrl = new URL(calls[2].url);
  assert.strictEqual(summaryUrl.pathname, '/v1/usage/summary');
  assert.strictEqual(summaryUrl.searchParams.get('since'), '2026-12-01T00:00:00.000Z');
  assert.strictEqual(pools.COMMANDCODE_TIMEOUT_MS, 10000);

  const monthly = snap.pools.find((p) => p.source === 'commandcode' && p.pool === 'monthly');
  const weekly = snap.pools.find((p) => p.source === 'commandcode' && p.pool === 'weekly');
  const fiveHour = snap.pools.find((p) => p.source === 'commandcode' && p.pool === 'five-hour');
  assert.ok(monthly, 'monthly row present');
  assert.ok(weekly, 'weekly row present');
  assert.ok(fiveHour, 'five-hour row present');

  assert.strictEqual(monthly.account, 'alice');
  assert.strictEqual(monthly.kind, 'balance');
  assert.strictEqual(monthly.unit, 'usd');
  assert.strictEqual(monthly.left, 20);
  assert.strictEqual(monthly.used, 8.75);
  assert.strictEqual(monthly.total, 28.75);
  assert.strictEqual(monthly.expiresAt, '2027-01-01T00:00:00.000Z');
  assert.strictEqual(monthly.state, 'live');

  assert.strictEqual(weekly.kind, 'window');
  assert.strictEqual(weekly.unit, 'usd');
  assert.strictEqual(weekly.used, 4.5);
  assert.strictEqual(weekly.left, 15.5);
  assert.strictEqual(weekly.total, 20);
  assert.strictEqual(weekly.resetsAt, null, 'resetAt 0 produces no reset time');
  assert.strictEqual(weekly.state, 'live');

  assert.strictEqual(fiveHour.kind, 'window');
  assert.strictEqual(fiveHour.unit, 'usd');
  assert.strictEqual(fiveHour.used, 5);
  assert.strictEqual(fiveHour.left, 0);
  assert.strictEqual(fiveHour.total, 5);
  assert.strictEqual(fiveHour.resetsAt, iso(NOW + 2 * H));
  assert.strictEqual(fiveHour.state, 'out', 'exceeded window is out even with monthly credits left');
  assert.strictEqual(fiveHour.willExpireUnused, false);

  // windowLimits.limited === false emits monthly only (no weekly / five-hour rows).
  const unlimited = makeGoodFetch({ limited: false });
  const rowsUnlimited = await pools.readCommandCode(ctx, NOW, { fetch: unlimited.fn, fresh: true });
  assert.deepStrictEqual(
    rowsUnlimited.map((r) => r.pool),
    ['monthly'],
  );
});

test('commandcode: not installed, 401/403 (no retry), network error/timeout stale fallback, and 10-min 0600 cache', async (t) => {
  const ctx = ctxFor(t);
  let called = 0;
  const countingFetch = async () => {
    called += 1;
    return jsonResp(200, {});
  };

  // Not installed -> no row, no network call.
  assert.deepStrictEqual(await pools.readCommandCode(ctx, NOW, { fetch: countingFetch }), []);
  assert.strictEqual(called, 0);

  // auth.json without apiKey -> no row, no network call.
  writeCommandCodeAuth(ctx, { userName: 'alice' });
  assert.deepStrictEqual(await pools.readCommandCode(ctx, NOW, { fetch: countingFetch }), []);
  assert.strictEqual(called, 0);

  // 401 and 403 -> exactly 1 request (no retry), one unknown row hinting `cmd login`.
  writeCommandCodeAuth(ctx, { apiKey: FAKE_KEY, userName: 'alice', userId: 'usr_1' });
  for (const status of [401, 403]) {
    let attempts = 0;
    const rows = await pools.readCommandCode(ctx, NOW, {
      fetch: async () => {
        attempts += 1;
        return jsonResp(status, { error: 'unauthorized' });
      },
    });
    assert.strictEqual(attempts, 1, 'no retry on HTTP ' + status);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].source, 'commandcode');
    assert.strictEqual(rows[0].state, 'unknown');
    assert.match(rows[0].reason, /cmd login/);
  }

  // Network error without cache -> unknown row with short reason.
  const netErrRows = await pools.readCommandCode(ctx, NOW, {
    fetch: async () => {
      throw new Error('connect ECONNREFUSED');
    },
  });
  assert.strictEqual(netErrRows.length, 1);
  assert.strictEqual(netErrRows[0].state, 'unknown');
  assert.match(netErrRows[0].reason, /ECONNREFUSED|unreachable/i);

  // Timeout without cache -> aborted via signal, unknown row with short reason.
  const timeoutRows = await pools.readCommandCode(ctx, NOW, {
    timeoutMs: 25,
    fetch: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }),
  });
  assert.strictEqual(timeoutRows.length, 1);
  assert.strictEqual(timeoutRows[0].state, 'unknown');
  assert.match(timeoutRows[0].reason, /timed out/i);

  // Good reading caches in <configDir>/pools/commandcode-usage.json with mode 0600.
  const good = makeGoodFetch();
  const liveRows = await pools.readCommandCode(ctx, NOW, { fetch: good.fn });
  assert.strictEqual(liveRows.length, 3);
  const cacheFile = path.join(ctx.configDir, 'pools', 'commandcode-usage.json');
  assert.ok(fs.existsSync(cacheFile), 'cache file written');
  assertPrivateMode(cacheFile, 'commandcode cache file');

  // Reused when younger than 10 minutes (0 fetch calls).
  let reuseCalls = 0;
  const cachedRows = await pools.readCommandCode(ctx, NOW + 9 * MIN, {
    fetch: async () => {
      reuseCalls += 1;
      throw new Error('should not fetch while cache is fresh');
    },
  });
  assert.strictEqual(reuseCalls, 0);
  assert.strictEqual(cachedRows.length, 3);
  assert.strictEqual(cachedRows.find((r) => r.pool === 'monthly').ageSeconds, 9 * 60);
  assert.strictEqual(cachedRows.find((r) => r.pool === 'five-hour').state, 'out');

  // Past 10 minutes: network error falls back to last good reading marked stale.
  const staleNet = await pools.readCommandCode(ctx, NOW + 11 * MIN, {
    fetch: async () => {
      throw new Error('EHOSTUNREACH');
    },
  });
  assert.strictEqual(staleNet.length, 3);
  staleNet.forEach((r) => {
    assert.strictEqual(r.state, 'stale');
    assert.strictEqual(r.stale, true);
    assert.strictEqual(r.ageSeconds, 11 * 60);
  });

  // Past 10 minutes: timeout falls back to last good reading marked stale.
  const staleTimeout = await pools.readCommandCode(ctx, NOW + 12 * MIN, {
    timeoutMs: 25,
    fetch: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }),
  });
  assert.strictEqual(staleTimeout.length, 3);
  staleTimeout.forEach((r) => {
    assert.strictEqual(r.state, 'stale');
    assert.strictEqual(r.stale, true);
  });

  // Past 10 minutes: 401 is NOT hidden by stale cache (returns single unknown row with cmd login hint).
  let authAttempts = 0;
  const authExpired = await pools.readCommandCode(ctx, NOW + 13 * MIN, {
    fetch: async () => {
      authAttempts += 1;
      return jsonResp(401, { error: 'revoked' });
    },
  });
  assert.strictEqual(authAttempts, 1);
  assert.strictEqual(authExpired.length, 1);
  assert.strictEqual(authExpired[0].state, 'unknown');
  assert.match(authExpired[0].reason, /cmd login/);
});

test('commandcode: redacts apiKey, its length, and user e-mail from rows, cache, logs and errors', async (t) => {
  const ctx = ctxFor(t);
  writeCommandCodeAuth(ctx, {
    apiKey: FAKE_KEY,
    userName: FAKE_EMAIL,
    email: FAKE_EMAIL,
    userId: 'usr_redacted',
  });

  const logs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a) => logs.push(a.join(' '));
  console.error = (...a) => logs.push(a.join(' '));
  t.after(() => {
    console.log = origLog;
    console.error = origErr;
  });

  const checkClean = (label, text) => {
    assert.strictEqual(text.includes(FAKE_KEY), false, label + ' must not contain apiKey');
    assert.strictEqual(text.includes(String(FAKE_KEY.length)), false, label + ' must not contain key length');
    assert.strictEqual(text.includes(FAKE_EMAIL), false, label + ' must not contain user e-mail');
  };

  // 1. Successful read with email in auth.json and API payload
  const good = makeGoodFetch({ extraEmail: FAKE_EMAIL });
  const rows = await pools.readCommandCode(ctx, NOW, { fetch: good.fn });
  const cacheFile = path.join(ctx.configDir, 'pools', 'commandcode-usage.json');
  const cacheText = fs.readFileSync(cacheFile, 'utf8');
  checkClean('success rows', JSON.stringify(rows));
  checkClean('cache file', cacheText);
  checkClean('rendered text', pools.renderText({ pools: rows, willExpireUnused: [] }));

  // 2. Network error echoing key, key length, and e-mail
  const ctx2 = ctxFor(t);
  writeCommandCodeAuth(ctx2, { apiKey: FAKE_KEY, userName: FAKE_EMAIL, email: FAKE_EMAIL });
  const errRows = await pools.readCommandCode(ctx2, NOW, {
    fetch: async () => {
      throw new Error('rejected ' + FAKE_KEY + ' len=' + FAKE_KEY.length + ' user ' + FAKE_EMAIL);
    },
  });
  checkClean('network error rows', JSON.stringify(errRows));
  checkClean('network error text', errRows[0].reason || '');

  // 3. 401 response whose body contains key, key length, and e-mail
  const authRows = await pools.readCommandCode(ctx2, NOW, {
    fetch: async () => ({
      ok: false,
      status: 401,
      text: async () => 'bad ' + FAKE_KEY + ' len ' + FAKE_KEY.length + ' ' + FAKE_EMAIL,
      json: async () => ({ error: FAKE_KEY, length: FAKE_KEY.length, email: FAKE_EMAIL }),
    }),
  });
  checkClean('401 rows', JSON.stringify(authRows));
  checkClean('console logs', logs.join('\n'));
});

test('quotatable: Command Code and Qoder rows read from pools cache; wrong Qoder reason is gone', async (t) => {
  const ctx = ctxFor(t);
  writeCommandCodeAuth(ctx, { apiKey: FAKE_KEY, userName: 'alice', userId: 'usr_1' });
  const good = makeGoodFetch();
  await pools.readCommandCode(ctx, NOW - 2 * MIN, { fetch: good.fn });

  const qoderCacheFile = path.join(ctx.configDir, 'pools', 'qoder-usage.json');
  fs.mkdirSync(path.dirname(qoderCacheFile), { recursive: true, mode: 0o700 });
  const qoderReading = {
    plan: 'Free',
    credits_used: 1700,
    credits_total: 2000,
    credits_left: 300,
    expires_at: null,
    read_at: iso(NOW - 5 * MIN),
    raw_ok: true,
  };
  fs.writeFileSync(
    qoderCacheFile,
    JSON.stringify({ cached_at: (NOW - 5 * MIN) / 1000, result: qoderReading, last_good: qoderReading }),
    { mode: 0o600 },
  );

  const rows = await quotatable.buildRows(ctx, { nowMs: NOW, which: () => false, env: {} });
  const ccMonthly = rows.find((r) => r.tool === 'commandcode' && r.pool === 'monthly');
  const ccWeekly = rows.find((r) => r.tool === 'commandcode' && r.pool === 'weekly');
  const ccFiveHour = rows.find((r) => r.tool === 'commandcode' && r.pool === 'five-hour');
  assert.ok(ccMonthly, 'commandcode monthly row in quotatable');
  assert.strictEqual(ccMonthly.unit, 'usd');
  assert.strictEqual(ccMonthly.used, 8.75);
  assert.strictEqual(ccMonthly.left, 20);
  assert.strictEqual(ccMonthly.resetsAt, '2027-01-01T00:00:00.000Z');
  assert.strictEqual(ccMonthly.ageSeconds, 120);
  assert.ok(ccWeekly, 'commandcode weekly row in quotatable');
  assert.strictEqual(ccWeekly.used, 4.5);
  assert.strictEqual(ccWeekly.left, 15.5);
  assert.ok(ccFiveHour, 'commandcode five-hour row in quotatable');
  assert.strictEqual(ccFiveHour.used, 5);
  assert.strictEqual(ccFiveHour.left, 0);

  const qRow = rows.find((r) => r.tool === 'qoder' && r.pool === 'credits');
  assert.ok(qRow, 'qoder credits row in quotatable');
  assert.strictEqual(qRow.account, 'Free');
  assert.strictEqual(qRow.unit, 'credits');
  assert.strictEqual(qRow.used, 1700);
  assert.strictEqual(qRow.left, 300);
  assert.strictEqual(qRow.ageSeconds, 300);

  const rendered = quotatable.renderText(rows);
  assert.match(rendered, /commandcode\s+alice\s+monthly\s+\$8\.75 used, \$20\.00 left/);
  assert.match(rendered, /qoder\s+Free\s+credits\s+1700 credits used, 300 credits left/);

  // Fresh home with Qoder and Command Code installed but no pools reading yet: wrong Qoder reason is gone.
  const ctx2 = ctxFor(t);
  fs.mkdirSync(path.join(ctx2.home, '.qoder'), { recursive: true });
  writeCommandCodeAuth(ctx2, { apiKey: FAKE_KEY, userName: 'alice' });
  const deps = { which: () => false, env: {} };
  const qReason = quotatable.explainMissing(ctx2, 'qoder', deps);
  assert.doesNotMatch(qReason, /no usage command|keeps no usage reading/i);
  assert.match(qReason, /keyflip pools/);
  const ccReason = quotatable.explainMissing(ctx2, 'commandcode', deps);
  assert.match(ccReason, /keyflip pools/);
});

test(
  'commandcode: body read shares the request timeout, even when json() ignores the abort signal, while bad JSON stays parse',
  { timeout: 2500 },
  async (t) => {
    const unhandled = [];
    const onUnhandled = (err) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    t.after(() => process.off('unhandledRejection', onUnhandled));

    // 1a. json() hangs forever and ignores the abort signal.
    const ctx1 = ctxFor(t);
    writeCommandCodeAuth(ctx1, { apiKey: FAKE_KEY, userName: 'alice', userId: 'usr_1' });
    const start1 = Date.now();
    const hungRows = await pools.readCommandCode(ctx1, NOW, {
      timeoutMs: 30,
      fetch: async () => ({
        ok: true,
        status: 200,
        json: () => new Promise(() => {}),
      }),
    });
    const elapsed1 = Date.now() - start1;
    assert.ok(elapsed1 < 1000, 'stalled body read must return near timeout, took ' + elapsed1 + 'ms');
    assert.strictEqual(hungRows.length, 1);
    assert.strictEqual(hungRows[0].state, 'unknown');
    assert.strictEqual(hungRows[0].reason, 'Command Code API timed out');

    // 1b. json() aborts when signal fires.
    const abortRows = await pools.readCommandCode(ctx1, NOW, {
      timeoutMs: 30,
      fetch: async (_url, init) => ({
        ok: true,
        status: 200,
        json: () =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              const e = new Error('aborted');
              e.name = 'AbortError';
              reject(e);
            });
          }),
      }),
    });
    assert.strictEqual(abortRows.length, 1);
    assert.strictEqual(abortRows[0].state, 'unknown');
    assert.strictEqual(abortRows[0].reason, 'Command Code API timed out');

    // 1c. Late rejections from json() and fetch() after timeout produce no unhandledRejection.
    const lateJsonRows = await pools.readCommandCode(ctx1, NOW, {
      timeoutMs: 25,
      fetch: async () => ({
        ok: true,
        status: 200,
        json: () =>
          new Promise((_resolve, reject) => {
            setTimeout(() => reject(new Error('late json failure')), 45);
          }),
      }),
    });
    assert.strictEqual(lateJsonRows.length, 1);
    assert.strictEqual(lateJsonRows[0].state, 'unknown');
    assert.strictEqual(lateJsonRows[0].reason, 'Command Code API timed out');

    const lateFetchRows = await pools.readCommandCode(ctx1, NOW, {
      timeoutMs: 25,
      fetch: () =>
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error('late fetch failure')), 45);
        }),
    });
    assert.strictEqual(lateFetchRows.length, 1);
    assert.strictEqual(lateFetchRows[0].state, 'unknown');
    assert.strictEqual(lateFetchRows[0].reason, 'Command Code API timed out');
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.strictEqual(unhandled.length, 0, 'no unhandledRejection from late failures');

    // 1d. Invalid JSON stays parse error.
    const parseRows = await pools.readCommandCode(ctx1, NOW, {
      timeoutMs: 500,
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('Unexpected token');
        },
      }),
    });
    assert.strictEqual(parseRows.length, 1);
    assert.strictEqual(parseRows[0].state, 'unknown');
    assert.strictEqual(parseRows[0].reason, 'Command Code API returned invalid JSON');

    // 1e. Existing cache older than 10 min falls back to stale with timeout reason on stalled body.
    const ctx2 = ctxFor(t);
    writeCommandCodeAuth(ctx2, { apiKey: FAKE_KEY, userName: 'alice', userId: 'usr_1' });
    await pools.readCommandCode(ctx2, NOW - 12 * MIN, { fetch: makeGoodFetch().fn });
    const staleRows = await pools.readCommandCode(ctx2, NOW, {
      timeoutMs: 30,
      fetch: async () => ({
        ok: true,
        status: 200,
        json: () => new Promise(() => {}),
      }),
    });
    assert.strictEqual(staleRows.length, 3);
    staleRows.forEach((r) => {
      assert.strictEqual(r.state, 'stale');
      assert.strictEqual(r.stale, true);
      assert.strictEqual(r.reason, 'Command Code API timed out');
    });
  },
);

test('quotatable: Command Code cache is hidden after logout, login change, or missing authSig', async (t) => {
  const ctx = ctxFor(t);
  const authFile = writeCommandCodeAuth(ctx, { apiKey: FAKE_KEY, userName: 'alice', userId: 'usr_1' });
  await pools.readCommandCode(ctx, NOW - 2 * MIN, { fetch: makeGoodFetch().fn });

  // Initially returns the 3 live alice rows.
  const initialRows = await quotatable.buildRows(ctx, { nowMs: NOW, which: () => false, env: {}, coverage: false });
  const initialCc = initialRows.filter((r) => r.tool === 'commandcode');
  assert.strictEqual(initialCc.length, 3);
  initialCc.forEach((r) => {
    assert.strictEqual(r.account, 'alice');
    assert.strictEqual(r.source, 'live');
  });

  // After logout (auth.json removed): no cached rows shown.
  fs.unlinkSync(authFile);
  const loggedOutNoCov = await quotatable.buildRows(ctx, { nowMs: NOW, which: () => false, env: {}, coverage: false });
  assert.strictEqual(loggedOutNoCov.filter((r) => r.tool === 'commandcode').length, 0);
  const loggedOutCov = await quotatable.buildRows(ctx, { nowMs: NOW, which: () => false, env: {} });
  const loggedOutCc = loggedOutCov.filter((r) => r.tool === 'commandcode');
  assert.strictEqual(loggedOutCc.length, 1);
  assert.strictEqual(loggedOutCc[0].account, '-');
  assert.strictEqual(loggedOutCc[0].pool, '-');
  assert.strictEqual(loggedOutCc[0].used, null);
  assert.strictEqual(loggedOutCc[0].left, null);

  // After login change (different apiKey): no old alice row shown.
  writeCommandCodeAuth(ctx, {
    apiKey: crypto.randomUUID(),
    userName: 'bob',
    userId: 'usr_2',
  });
  const switchedNoCov = await quotatable.buildRows(ctx, { nowMs: NOW, which: () => false, env: {}, coverage: false });
  assert.strictEqual(switchedNoCov.filter((r) => r.tool === 'commandcode').length, 0);
  const switchedCov = await quotatable.buildRows(ctx, { nowMs: NOW, which: () => false, env: {} });
  assert.strictEqual(
    switchedCov.some((r) => r.tool === 'commandcode' && r.account === 'alice'),
    false,
  );

  // After login change (same apiKey, different userName): no old alice row shown.
  writeCommandCodeAuth(ctx, { apiKey: FAKE_KEY, userName: 'charlie', userId: 'usr_1' });
  const renamedNoCov = await quotatable.buildRows(ctx, { nowMs: NOW, which: () => false, env: {}, coverage: false });
  assert.strictEqual(renamedNoCov.filter((r) => r.tool === 'commandcode').length, 0);

  // Missing or empty authSig in cache: hidden in quotatable AND not reused by pools.readCommandCode.
  writeCommandCodeAuth(ctx, { apiKey: FAKE_KEY, userName: 'alice', userId: 'usr_1' });
  const cacheFile = path.join(ctx.configDir, 'pools', 'commandcode-usage.json');
  const origDoc = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  for (const variant of ['missing', 'empty']) {
    const doc = Object.assign({}, origDoc);
    if (variant === 'missing') delete doc.authSig;
    else doc.authSig = '';
    fs.writeFileSync(cacheFile, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });

    const rows = await quotatable.buildRows(ctx, { nowMs: NOW, which: () => false, env: {}, coverage: false });
    assert.strictEqual(
      rows.filter((r) => r.tool === 'commandcode').length,
      0,
      'quotatable must hide cache with ' + variant + ' authSig',
    );

    let fetchCalls = 0;
    const good = makeGoodFetch();
    await pools.readCommandCode(ctx, NOW, {
      fetch: async (url, init) => {
        fetchCalls += 1;
        return good.fn(url, init);
      },
    });
    assert.ok(fetchCalls >= 1, 'pools.readCommandCode must not reuse cache with ' + variant + ' authSig');
  }
});

test('quotatable: reset window, expired balance, unknown state, or numberless Command Code rows are last-known even under 10 min old', async (t) => {
  // Window ended after the reading (age 5 min < 10 min).
  const ctx = ctxFor(t);
  writeCommandCodeAuth(ctx, { apiKey: FAKE_KEY, userName: 'alice', userId: 'usr_1' });
  const readAtMs = NOW - 5 * MIN;
  await pools.readCommandCode(ctx, readAtMs, {
    fetch: makeGoodFetch({ fiveHourResetAt: NOW - 1 * MIN, fiveHourExceeded: true }).fn,
  });

  const replayed = await pools.readCommandCode(ctx, NOW, {
    fetch: async () => {
      throw new Error('should replay cache');
    },
  });
  const replayedFiveHour = replayed.find((r) => r.pool === 'five-hour');
  const replayedMonthly = replayed.find((r) => r.pool === 'monthly');
  assert.notStrictEqual(replayedFiveHour.state, 'out');
  assert.strictEqual(replayedFiveHour.state, 'stale');
  assert.strictEqual(replayedMonthly.state, 'live');

  const qRows = await quotatable.buildRows(ctx, { nowMs: NOW, which: () => false, env: {}, coverage: false });
  const qFiveHour = qRows.find((r) => r.tool === 'commandcode' && r.pool === 'five-hour');
  const qMonthly = qRows.find((r) => r.tool === 'commandcode' && r.pool === 'monthly');
  assert.strictEqual(qFiveHour.used, null);
  assert.strictEqual(qFiveHour.left, null);
  assert.strictEqual(qFiveHour.resetsAt, null);
  assert.strictEqual(qFiveHour.source, 'last-known');
  assert.strictEqual(qFiveHour.reason, 'the window reset after this reading');
  assert.strictEqual(qMonthly.source, 'live');
  assert.strictEqual(qMonthly.used, 8.75);
  assert.strictEqual(qMonthly.left, 20);

  // Expired balance, unknown state, unrecognized state, numberless live row, and left-only live row under 10 min old.
  const injected = [
    {
      source: 'commandcode',
      account: 'alice',
      pool: 'monthly',
      kind: 'balance',
      unit: 'usd',
      state: 'live',
      asOf: iso(NOW - 2 * MIN),
      expiresAt: iso(NOW - 1 * MIN),
      used: 8.75,
      left: 20,
    },
    {
      source: 'commandcode',
      account: 'alice',
      pool: 'unknown-pool',
      kind: 'balance',
      unit: 'usd',
      state: 'unknown',
      asOf: iso(NOW - 2 * MIN),
      reason: 'Command Code API timed out',
      used: 1,
      left: 2,
    },
    {
      source: 'commandcode',
      account: 'alice',
      pool: 'mystery-pool',
      kind: 'balance',
      unit: 'usd',
      state: 'mystery',
      asOf: iso(NOW - 2 * MIN),
      used: 1,
      left: 2,
    },
    {
      source: 'commandcode',
      account: 'alice',
      pool: 'empty-pool',
      kind: 'balance',
      unit: 'usd',
      state: 'live',
      asOf: iso(NOW - 2 * MIN),
      used: null,
      left: null,
    },
    {
      source: 'commandcode',
      account: 'alice',
      pool: 'left-only-pool',
      kind: 'balance',
      unit: 'usd',
      state: 'live',
      asOf: iso(NOW - 2 * MIN),
      used: null,
      left: 15,
    },
  ];
  const injRows = await quotatable.buildRows(ctx, {
    nowMs: NOW,
    which: () => false,
    env: {},
    coverage: false,
    readCommandCodePool: async () => injected,
  });
  const byPool = (name) => injRows.find((r) => r.tool === 'commandcode' && r.pool === name);

  const expired = byPool('monthly');
  assert.strictEqual(expired.used, null);
  assert.strictEqual(expired.left, null);
  assert.strictEqual(expired.source, 'last-known');
  assert.strictEqual(expired.reason, 'expired since this reading');

  const unk = byPool('unknown-pool');
  assert.strictEqual(unk.used, null);
  assert.strictEqual(unk.left, null);
  assert.strictEqual(unk.source, 'last-known');

  const mystery = byPool('mystery-pool');
  assert.strictEqual(mystery.used, null);
  assert.strictEqual(mystery.left, null);
  assert.strictEqual(mystery.source, 'last-known');

  const empty = byPool('empty-pool');
  assert.strictEqual(empty.used, null);
  assert.strictEqual(empty.left, null);
  assert.strictEqual(empty.source, 'last-known');

  const leftOnly = byPool('left-only-pool');
  assert.strictEqual(leftOnly.used, null);
  assert.strictEqual(leftOnly.left, 15);
  assert.strictEqual(leftOnly.source, 'live');
});
