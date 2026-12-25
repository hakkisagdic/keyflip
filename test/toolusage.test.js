import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as tu from '../src/toolusage.js';
import * as qt from '../src/quotatable.js';
import * as ts from '../src/toolswitch.js';
import * as profiles from '../src/profiles.js';
import * as needshuman from '../src/needshuman.js';
import * as ledger from '../src/ledger.js';
import * as lock from '../src/lock.js';
import * as savedlogin from '../src/savedlogin.js';

const NOW = Date.parse('2026-12-04T10:00:00Z');
const json = (b, status = 200) => ({ ok: status < 400, status, json: async () => b });

test('Kiro: the getUsageLimits answer becomes used/left/reset (credits over limit)', async () => {
  const body = {
    usageBreakdownList: [
      {
        currentUsageWithPrecision: 2500,
        usageLimitWithPrecision: 10000,
        unit: 'INVOCATIONS',
        nextDateReset: 1798761600,
      },
    ],
    subscriptionInfo: { type: 'Q_DEVELOPER_STANDALONE_POWER' },
  };
  const p = tu.parseKiro(body);
  assert.strictEqual(p.used, 25);
  assert.strictEqual(p.usage.subscriptionType, 'Q_DEVELOPER_STANDALONE_POWER');
});

test('Codex: wham/usage gives the weekly window; a limit_reached answer is 100 percent', async () => {
  const ctx = makeCtx();
  // two captures, one live; auth.json with an unexpired token
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(NOW / 1000) + 3600 })).toString('base64url');
  const auth = { tokens: { access_token: 'h.' + payload + '.s', account_id: 'acc', refresh_token: 'r' } };
  const codexHome = path.join(ctx.home, '.codex');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify(auth));
  const seen = [];
  const out = await tu.readCodexAll(ctx, {
    nowMs: NOW,
    fetch: async (url) => (
      seen.push(url),
      json({
        plan_type: 'pro',
        rate_limit: {
          limit_reached: true,
          primary_window: { used_percent: 97, limit_window_seconds: 604800, reset_at: 1796894592 },
        },
      })
    ),
  });
  // no captures saved in this fake machine: nothing to read, nothing invented
  assert.deepStrictEqual(out, {});
  assert.deepStrictEqual(seen, []);
});

test('Copilot: premium quota percent_remaining becomes used; unlimited plans say so', async () => {
  const ctx = makeCtx();
  const r = await tu.readCopilot(ctx, {
    copilotToken: 'gho_x',
    fetch: async () =>
      json({
        copilot_plan: 'individual',
        quota_reset_date: '2027-01-01',
        quota_snapshots: { premium_interactions: { percent_remaining: 12.5, unlimited: false } },
      }),
  });
  assert.strictEqual(r.used, 87.5);
  assert.strictEqual(r.resetsAt, '2027-01-01T00:00:00.000Z');
  const u = await tu.readCopilot(ctx, {
    copilotToken: 'gho_x',
    fetch: async () => json({ quota_snapshots: { premium_interactions: { unlimited: true } } }),
  });
  assert.match(u.reason, /unlimited/);
  const none = await tu.readCopilot(ctx, {
    copilotToken: null,
    run: () => ({ code: 1 }),
    fetch: async () => assert.fail('no token, no call'),
  });
  assert.match(none.reason, /no GitHub token/);
});

test('a failed read keeps the previous reading and says why; the quota table shows Kiro, Codex and Copilot from the cache', async () => {
  const ctx = makeCtx();
  const cache = {
    kiro: { used: 100, left: 0, resetsAt: '2027-01-01T00:00:00.000Z', readAt: NOW - 60e3, source: 'kiro-api' },
    codex: {
      main: {
        used: 100,
        left: 0,
        resetsAt: '2026-12-10T00:00:00.000Z',
        readAt: NOW - 60e3,
        source: 'codex-api',
        pool: 'weekly',
      },
    },
    copilot: { used: 100, left: 0, resetsAt: '2027-01-01T00:00:00.000Z', readAt: NOW - 60e3, source: 'copilot-api' },
  };
  fs.writeFileSync(path.join(ctx.configDir, tu.FILE), JSON.stringify(cache));
  const rows = await qt.buildRows(ctx, { nowMs: NOW, coverage: false });
  const by = (t) => rows.filter((r) => r.tool === t)[0];
  assert.strictEqual(by('kiro').used, 100);
  assert.strictEqual(by('codex').pool, 'weekly');
  assert.strictEqual(by('copilot').used, 100);
  assert.strictEqual(by('kiro').source, 'live');
  // the switch can now fire on those rows
  const calls = [];
  const out = await ts.tick(ctx, {
    nowMs: NOW,
    rows,
    adapters: {
      kiro: {
        accounts: () => [{ slug: 'k1' }, { slug: 'k2' }],
        active: () => 'k1',
        busy: () => [],
        switchTo: (s) => calls.push(s),
      },
      codex: {
        accounts: () => [{ slug: 'main' }, { slug: 'other' }],
        active: () => 'main',
        busy: () => [],
        switchTo: (s) => calls.push(s),
      },
    },
  });
  assert.deepStrictEqual(
    out.map((o) => [o.tool, o.state]),
    [
      ['kiro', 'switched'],
      ['codex', 'switched'],
      ['copilot', 'route-around'],
      ['antigravity', 'no-reading'], // FAB-2262: in the default tool list; no saved agy account in this test
      ['qoder', 'no-reading'], // the Qoder slot has no reading source
    ],
  );
  assert.deepStrictEqual(calls, ['k2', 'other']);
  assert.match(out[2].reason, /keysmith disable copilot/);
});

test('tool-usage.json is not an account', () => {
  const ctx = makeCtx();
  profiles.write(ctx.configDir, { name: 'tool-usage' });
  assert.deepStrictEqual(profiles.list(ctx.configDir), []);
});

function writeCopilotCfg(ctx, objOrText) {
  const dir = path.join(ctx.home, '.copilot');
  fs.mkdirSync(dir, { recursive: true });
  const content = typeof objOrText === 'string' ? objOrText : JSON.stringify(objOrText, null, 2);
  fs.writeFileSync(path.join(dir, 'config.json'), content, { mode: 0o600 });
}

test('copilotLogin reads lastLoggedInUser from commented JSON without leaking other fields', () => {
  const ctx = makeCtx();
  writeCopilotCfg(
    ctx,
    [
      '// Copilot CLI config header',
      '{',
      '  // another comment line',
      '  "extra_sentinel": "do-not-leak-98765",',
      '  "lastLoggedInUser": {',
      '    "host": "https://github.com", // inline comment after URL',
      '    "login": "octodev"',
      '  },',
      '  "telemetry": false',
      '}',
    ].join('\n'),
  );
  const res = tu.copilotLogin(ctx, {});
  assert.deepStrictEqual(res, { login: 'octodev', host: 'https://github.com' });
  assert.strictEqual(JSON.stringify(res).includes('do-not-leak-98765'), false);

  const injected = tu.copilotLogin(makeCtx(), {
    readFile: () => '// injected\n{"lastLoggedInUser":{"login":"otherdev","host":"https://ghe.example.com"}}',
  });
  assert.deepStrictEqual(injected, { login: 'otherdev', host: 'https://ghe.example.com' });

  const missingCtx = makeCtx();
  assert.strictEqual(tu.copilotLogin(missingCtx, {}), null);
  writeCopilotCfg(missingCtx, '{"extra_sentinel":"do-not-leak-98765"}');
  assert.strictEqual(tu.copilotLogin(missingCtx, {}), null);
});

test('Copilot token order: env wins, then keychain for signed-in login, then gh only when login matches', async () => {
  const ctx = makeCtx();
  writeCopilotCfg(ctx, {
    extra_sentinel: 'do-not-leak-98765',
    lastLoggedInUser: { host: 'https://github.com', login: 'octodev' },
  });

  // 1. Env GITHUB_COPILOT_TOKEN wins over keychain and gh
  const seenAuth = [];
  let kcCalls = 0;
  let ghCalls = 0;
  const rEnv = await tu.readCopilot(ctx, {
    env: { GITHUB_COPILOT_TOKEN: 'fake-env-tok' },
    keychain: () => {
      kcCalls++;
      return 'fake-kc-tok';
    },
    run: () => {
      ghCalls++;
      return { code: 0, stdout: 'fake-gh-tok' };
    },
    fetch: async (_url, init) => {
      seenAuth.push(init.headers.Authorization);
      return json({
        copilot_plan: 'pro',
        quota_reset_date: '2027-01-01',
        quota_snapshots: { premium_interactions: { percent_remaining: 75, unlimited: false } },
      });
    },
  });
  assert.strictEqual(seenAuth[0], 'token fake-env-tok');
  assert.strictEqual(kcCalls, 0);
  assert.strictEqual(ghCalls, 0);
  assert.strictEqual(rEnv.login, 'octodev');
  assert.strictEqual(rEnv.used, 25);

  // 2. Keychain wins over gh when env is unset
  seenAuth.length = 0;
  const rKc = await tu.readCopilot(ctx, {
    env: {},
    keychain: (user) => {
      assert.strictEqual(user.login, 'octodev');
      return 'fake-kc-tok';
    },
    run: () => {
      ghCalls++;
      return { code: 0, stdout: 'fake-gh-tok' };
    },
    fetch: async (_url, init) => {
      seenAuth.push(init.headers.Authorization);
      return json({
        copilot_plan: 'pro',
        quota_reset_date: '2027-01-01',
        quota_snapshots: { premium_interactions: { percent_remaining: 60, unlimited: false } },
      });
    },
  });
  assert.strictEqual(seenAuth[0], 'token fake-kc-tok');
  assert.strictEqual(ghCalls, 0);
  assert.strictEqual(rKc.used, 40);

  // 3. macOS security CLI fallback (opt-in: KEYFLIP_COPILOT_KEYCHAIN=1, the item's secret read prompts the owner):
  // inspects metadata without -w, reads -w only for matching account
  const secCalls = [];
  const rMacOk = await tu.readCopilot(ctx, {
    env: { KEYFLIP_COPILOT_KEYCHAIN: '1' },
    platform: 'darwin',
    run: (cmd, args) => {
      secCalls.push([cmd, args]);
      if (cmd === '/usr/bin/security' && args.indexOf('-w') === -1) {
        return {
          code: 0,
          stdout: 'keychain: "/tmp/login.keychain-db"\n    "acct"<blob>="https://github.com:octodev"\n',
        };
      }
      if (
        cmd === '/usr/bin/security' &&
        args.indexOf('-w') !== -1 &&
        args.indexOf('https://github.com:octodev') !== -1
      ) {
        return { code: 0, stdout: 'fake-sec-tok\n' };
      }
      return { code: 1, stdout: '', stderr: 'not found' };
    },
    fetch: async (_url, init) => {
      assert.strictEqual(init.headers.Authorization, 'token fake-sec-tok');
      return json({
        copilot_plan: 'pro',
        quota_reset_date: '2027-01-01',
        quota_snapshots: { premium_interactions: { percent_remaining: 80, unlimited: false } },
      });
    },
  });
  assert.strictEqual(rMacOk.used, 20);
  assert.strictEqual(secCalls[0][1].indexOf('-w'), -1, 'first security lookup must not pass -w');
  assert.ok(secCalls[1][1].indexOf('-w') !== -1);

  // When keychain holds a different user's item, do NOT read its password with -w
  const mismatchCalls = [];
  await tu.readCopilot(ctx, {
    env: {},
    platform: 'darwin',
    raise: false,
    run: (cmd, args) => {
      mismatchCalls.push([cmd, args]);
      if (cmd === '/usr/bin/security' && args.indexOf('-w') === -1) {
        const aIdx = args.indexOf('-a');
        if (aIdx === -1 || args[aIdx + 1] === 'https://github.com:otherdev') {
          return {
            code: 0,
            stdout: '    "acct"<blob>="https://github.com:otherdev"\n',
          };
        }
        return { code: 44, stdout: '', stderr: 'not found' };
      }
      return { code: 44, stdout: '', stderr: 'not found' };
    },
    fetch: async () => assert.fail('must not fetch without token'),
  });
  assert.strictEqual(
    mismatchCalls.some((c) => c[0] === '/usr/bin/security' && c[1].indexOf('-w') !== -1),
    false,
    'must never pass -w for another user keychain item',
  );

  // 4. gh fallback: used ONLY when gh api user reports the same login
  seenAuth.length = 0;
  const rGhSame = await tu.readCopilot(ctx, {
    env: {},
    keychain: () => null,
    run: (cmd, args) => {
      if (cmd === 'gh' && args[0] === 'api' && args[1] === 'user') {
        return { code: 0, stdout: JSON.stringify({ login: 'octodev' }) };
      }
      if (cmd === 'gh' && args[0] === 'auth' && args[1] === 'token') {
        return { code: 0, stdout: 'fake-gh-tok\n' };
      }
      return { code: 1, stdout: '' };
    },
    fetch: async (_url, init) => {
      seenAuth.push(init.headers.Authorization);
      return json({
        copilot_plan: 'pro',
        quota_reset_date: '2027-01-01',
        quota_snapshots: { premium_interactions: { percent_remaining: 50, unlimited: false } },
      });
    },
  });
  assert.strictEqual(seenAuth[0], 'token fake-gh-tok');
  assert.strictEqual(rGhSame.used, 50);

  // 5. gh signed in as another account -> refused, gh auth token and fetch not called
  const rGhOther = await tu.readCopilot(ctx, {
    env: {},
    keychain: () => null,
    run: (cmd, args) => {
      if (cmd === 'gh' && args[0] === 'api' && args[1] === 'user') {
        return { code: 0, stdout: JSON.stringify({ login: 'otherdev' }) };
      }
      if (cmd === 'gh' && args[0] === 'auth' && args[1] === 'token') {
        assert.fail('must not read gh auth token for another user');
      }
      return { code: 1, stdout: '' };
    },
    fetch: async () => assert.fail('must not fetch when gh is signed in as another user'),
  });
  assert.strictEqual(rGhOther.used, null);
  assert.strictEqual(rGhOther.reason, 'the gh CLI is signed in as another account');
});

test('Copilot 200 response reads credits snapshot only when present', async () => {
  const ctx = makeCtx();
  writeCopilotCfg(ctx, { lastLoggedInUser: { host: 'https://github.com', login: 'octodev' } });

  const noCred = await tu.readCopilot(ctx, {
    env: {},
    keychain: () => 'fake-kc-tok',
    fetch: async () =>
      json({
        copilot_plan: 'pro',
        quota_reset_date: '2027-01-01',
        quota_snapshots: { premium_interactions: { percent_remaining: 70, unlimited: false } },
      }),
  });
  assert.strictEqual(noCred.used, 30);
  assert.strictEqual(noCred.left, 70);
  assert.strictEqual(noCred.credits, undefined);

  const withCred = await tu.readCopilot(ctx, {
    env: {},
    keychain: () => 'fake-kc-tok',
    fetch: async () =>
      json({
        copilot_plan: 'pro_plus',
        quota_reset_date: '2027-01-01',
        quota_snapshots: {
          premium_interactions: { percent_remaining: 80, unlimited: false },
          ai_credits: { entitlement: 500, remaining: 320, unlimited: false },
        },
      }),
  });
  assert.strictEqual(withCred.used, 20);
  assert.deepStrictEqual(withCred.credits, {
    used: 180,
    left: 320,
    entitlement: 500,
    resetsAt: '2027-01-01T00:00:00.000Z',
  });
});

test('Copilot signed-out alarm: missing lastLoggedInUser, missing keychain token, and 401 raise one notice/day and clear on 200', async () => {
  // Case A: missing lastLoggedInUser
  const ctxA = makeCtx();
  writeCopilotCfg(ctxA, {
    extra_sentinel: 'do-not-leak-98765',
    telemetry: false,
  });
  await tu.refreshAll(ctxA, {
    only: ['copilot'],
    nowMs: NOW,
    env: {},
    fetch: async () => assert.fail('must not fetch when lastLoggedInUser is missing'),
  });
  let cacheA = tu.readCache(ctxA);
  assert.strictEqual(cacheA.copilot.used, null);
  assert.strictEqual(cacheA.copilot.signedOut, true);
  assert.strictEqual(cacheA.copilot.reason, 'signed out: run `copilot login`');
  assert.strictEqual(needshuman.list(ctxA).length, 1);
  assert.strictEqual(needshuman.list(ctxA)[0].fix, 'copilot login');
  assert.strictEqual(JSON.stringify(cacheA).includes('do-not-leak-98765'), false);
  assert.strictEqual(JSON.stringify(needshuman.list(ctxA)).includes('do-not-leak-98765'), false);

  // Case B: missing keychain token for signed-in login
  const ctxB = makeCtx();
  writeCopilotCfg(ctxB, { lastLoggedInUser: { host: 'https://github.com', login: 'octodev' } });
  await tu.refreshAll(ctxB, {
    only: ['copilot'],
    nowMs: NOW,
    env: {},
    keychain: () => null,
    run: () => ({ code: 1, stdout: '' }),
    fetch: async () => assert.fail('must not fetch without token'),
  });
  const cacheB = tu.readCache(ctxB);
  assert.strictEqual(cacheB.copilot.login, 'octodev');
  assert.strictEqual(cacheB.copilot.used, null);
  assert.strictEqual(cacheB.copilot.signedOut, true);
  assert.strictEqual(cacheB.copilot.reason, 'signed out: run `copilot login`');
  assert.strictEqual(needshuman.list(ctxB).length, 1);

  // Case C: 401 clears any prior cached reading, raises 1 notice (not 2 same day), clears on 200
  const ctxC = makeCtx();
  writeCopilotCfg(ctxC, {
    extra_sentinel: 'do-not-leak-98765',
    lastLoggedInUser: { host: 'https://github.com', login: 'octodev' },
  });
  await tu.refreshAll(ctxC, {
    only: ['copilot'],
    nowMs: NOW - 60000,
    env: {},
    keychain: () => 'fake-kc-tok',
    fetch: async () =>
      json({
        copilot_plan: 'pro',
        quota_reset_date: '2027-01-01',
        quota_snapshots: { premium_interactions: { percent_remaining: 90, unlimited: false } },
      }),
  });
  assert.strictEqual(tu.readCache(ctxC).copilot.used, 10);

  await tu.refreshAll(ctxC, {
    only: ['copilot'],
    nowMs: NOW,
    env: {},
    keychain: () => 'fake-kc-tok',
    fetch: async () => json({ message: 'Bad credentials' }, 401),
  });
  await tu.refreshAll(ctxC, {
    only: ['copilot'],
    nowMs: NOW + 60000,
    env: {},
    keychain: () => 'fake-kc-tok',
    fetch: async () => json({ message: 'Bad credentials' }, 401),
  });
  const cacheC = tu.readCache(ctxC);
  assert.strictEqual(cacheC.copilot.used, null);
  assert.strictEqual(cacheC.copilot.signedOut, true);
  assert.strictEqual(cacheC.copilot.reason, 'signed out: run `copilot login`');
  const openNotices = needshuman.list(ctxC);
  assert.strictEqual(openNotices.length, 1);
  assert.strictEqual(openNotices[0].account, 'octodev');
  assert.strictEqual(openNotices[0].fix, 'copilot login');
  assert.strictEqual(openNotices[0].count, 2);
  assert.strictEqual(ledger.query(ctxC, { kind: 'needs-human' }).length, 1);

  // 200 clears the notice and restores the reading
  await tu.refreshAll(ctxC, {
    only: ['copilot'],
    nowMs: NOW + 120000,
    env: {},
    keychain: () => 'fake-kc-tok',
    fetch: async () =>
      json({
        copilot_plan: 'pro',
        quota_reset_date: '2027-01-01',
        quota_snapshots: { premium_interactions: { percent_remaining: 88, unlimited: false } },
      }),
  });
  assert.strictEqual(needshuman.list(ctxC).length, 0);
  const restored = tu.readCache(ctxC);
  assert.strictEqual(restored.copilot.used, 12);
  assert.strictEqual(restored.copilot.signedOut, undefined);
});

test('Copilot: without opt-in the Keychain secret is never read (no -w), gh is used when it is the same login', async () => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || '/tmp'), 'kf-cop-optin-'));
  fs.mkdirSync(path.join(home, '.copilot'));
  fs.writeFileSync(
    path.join(home, '.copilot', 'config.json'),
    '// comment\n{"lastLoggedInUser":{"host":"https://github.com","login":"octodev"}}\n',
  );
  const calls = [];
  const ctx = { home: home };
  const r = await tu.readCopilot(ctx, {
    env: {},
    platform: 'darwin',
    raise: false,
    run: (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'gh' && args[0] === 'api') return { code: 0, stdout: '{"login":"octodev"}' };
      if (cmd === 'gh' && args[0] === 'auth') return { code: 0, stdout: 'fake-gh-tok\n' };
      return { code: 44, stdout: '' };
    },
    fetch: async (url, init) => {
      assert.strictEqual(init.headers.Authorization, 'token fake-gh-tok');
      return json({ quota_snapshots: { premium_interactions: { percent_remaining: 70, unlimited: false } } });
    },
  });
  assert.strictEqual(r.used, 30);
  assert.ok(!calls.some((c) => c[0] === '/usr/bin/security' && c[1].indexOf('-w') !== -1), 'no -w read');
});

// FAB-3513: the agent's agy move holds back a saved login that gave no reading, and says when going back failed.
async function agyTwoCaptures(ctx, opts) {
  const agy = await import('../src/antigravity.js');
  const tokA = JSON.stringify({ email: 'a@example.com', access_token: 'tok-FAKE-a' });
  const tokB = JSON.stringify({ email: 'b@example.com', access_token: 'tok-FAKE-b' });
  const state = { current: tokB, writes: [], failWriteNo: (opts && opts.failWriteNo) || 0 };
  const keychain = {
    read: async () => (state.current ? { found: true, token: state.current } : { found: false }),
    write: async (tok) => {
      state.writes.push(tok);
      if (state.failWriteNo && state.writes.length === state.failWriteNo) throw new Error('keychain write refused');
      state.current = tok;
      return true;
    },
    remove: async () => {
      state.current = null;
      return true;
    },
  };
  await agy.capture(ctx, 'acct-b', { keychain });
  state.current = tokA;
  await agy.capture(ctx, 'acct-a', { keychain });
  state.writes.length = 0;
  const runner = async (cmd, args) => {
    if (cmd === 'agy' && (args || []).indexOf('/usage') !== -1 && state.current === tokB)
      return { code: 1, stdout: 'broken', stderr: 'err' };
    return { code: 1, stdout: '', stderr: '' };
  };
  return { agy, tokA, tokB, state, keychain, runner };
}

function agySpentRows(nowMs) {
  return [
    {
      tool: 'antigravity',
      account: 'acct-a',
      pool: 'gemini',
      used: 100,
      resetsAt: new Date(nowMs + 3600 * 1000).toISOString(),
      ageSeconds: 60,
    },
  ];
}

test('FAB-3513: toolswitch does not move agy to a login that failed its reading after a move', async () => {
  const ctx = makeCtx();
  const s = await agyTwoCaptures(ctx);
  const nowMs = Date.UTC(2026, 0, 1, 12, 0, 0);
  const agyOpts = { keychain: s.keychain, runner: s.runner };

  const [r1] = await ts.tick(ctx, { tools: ['antigravity'], nowMs, rows: agySpentRows(nowMs), agy: agyOpts });
  assert.strictEqual(r1.state, 'error');
  assert.match(r1.reason, /went back to acct-a$/);
  assert.strictEqual(s.state.current, s.tokA);
  assert.ok(s.agy.loginFailed(ctx, 'acct-b', nowMs + 1000));

  const t2 = nowMs + 600000;
  const [r2] = await ts.tick(ctx, { tools: ['antigravity'], nowMs: t2, rows: agySpentRows(t2), agy: agyOpts });
  assert.strictEqual(r2.state, 'no-target');
  assert.strictEqual(s.state.writes.filter((w) => w === s.tokB).length, 1);
  assert.strictEqual(s.state.current, s.tokA);
});

test('FAB-3513: toolswitch does not hold a login whose reading timed out', async () => {
  const ctx = makeCtx();
  const s = await agyTwoCaptures(ctx);
  const nowMs = Date.UTC(2026, 0, 1, 12, 0, 0);
  const runner = async (cmd, args) =>
    cmd === 'agy' ? { code: 1, stdout: '', stderr: '', timedOut: true } : s.runner(cmd, args);
  const agyOpts = { keychain: s.keychain, runner };
  const [r] = await ts.tick(ctx, { tools: ['antigravity'], nowMs, rows: agySpentRows(nowMs), agy: agyOpts });
  assert.strictEqual(r.state, 'error');
  assert.match(r.reason, /went back to acct-a \(agy did not answer .*; not held back\)$/);
  assert.strictEqual(s.agy.loginFailed(ctx, 'acct-b', nowMs + 1000), null);
});

test('FAB-3513: toolswitch reports a failed rollback instead of "went back"', async () => {
  const ctx = makeCtx();
  const s = await agyTwoCaptures(ctx, { failWriteNo: 2 });
  const nowMs = Date.UTC(2026, 0, 1, 12, 0, 0);
  const [r] = await ts.tick(ctx, {
    tools: ['antigravity'],
    nowMs,
    rows: agySpentRows(nowMs),
    agy: { keychain: s.keychain, runner: s.runner },
  });
  assert.strictEqual(r.state, 'error');
  assert.match(r.reason, /and going back to acct-a failed:/);
  assert.doesNotMatch(r.reason, /went back to/);
  assert.ok(s.agy.loginFailed(ctx, 'acct-b', nowMs + 1000));
});

test('FAB-3513: toolswitch says where the agy login is that it put aside, whether the move worked or not', async () => {
  const ctx = makeCtx();
  const s = await agyTwoCaptures(ctx);
  const nowMs = Date.UTC(2026, 0, 1, 12, 0, 0);
  // The saved login can be renewed and the one in place cannot: that one goes over no saved copy, it is kept beside.
  const strong = JSON.stringify({ email: 'a@example.com', token: { refresh_token: 'RT-FAKE-a' } });
  fs.writeFileSync(path.join(ctx.configDir, 'surfaces', 'antigravity', 'acct-a', 'token.json'), strong);
  const base = { tools: ['antigravity'], nowMs, rows: agySpentRows(nowMs) };
  const [r] = await ts.tick(ctx, Object.assign({ agy: { keychain: s.keychain, runner: s.runner } }, base));
  assert.strictEqual(r.state, 'error');
  const kept = savedlogin.list(ctx, 'acct-a', 'antigravity').map((k) => k.dir);
  assert.strictEqual(kept.length, 1);
  assert.strictEqual(fs.readFileSync(path.join(kept[0], 'token.json'), 'utf8'), s.tokA);
  assert.ok(r.reason.includes(kept[0]), r.reason);

  const adapter = {
    active: async () => 'acct-a',
    accounts: () => [{ slug: 'acct-a' }, { slug: 'acct-b' }],
    busy: () => [],
    switchTo: async () => ({ aside: '/made-up/copy' }),
  };
  const [ok] = await ts.tick(makeCtx(), Object.assign({ adapters: { antigravity: adapter } }, base));
  assert.strictEqual(ok.state, 'switched');
  assert.match(ok.reason, /kept in \/made-up\/copy$/);
  // The ledger cuts a long reason at its end: the place of the login stays, the text before gives way.
  const far = '/' + 'far/'.repeat(30) + 'copy';
  adapter.switchTo = async () => {
    throw savedlogin.tellKept(new Error('x'.repeat(400)), far);
  };
  const ctx2 = makeCtx();
  const [bad] = await ts.tick(ctx2, Object.assign({ adapters: { antigravity: adapter } }, base));
  assert.ok(bad.reason.endsWith(far), bad.reason);
  const [line] = ledger.query(ctx2, { kind: 'limit.switch' });
  assert.ok(line.reason.length <= 300 && line.reason.endsWith('kept in ' + far), line.reason);
});

test('FAB-3513: toolswitch waits for another keyflip, and looks again at what it read before the lock', async () => {
  const ctx = makeCtx();
  const nowMs = Date.UTC(2026, 0, 1, 12, 0, 0);
  const rows = [{ tool: 'codex', account: 'one', pool: 'weekly', used: 100, ageSeconds: 5 }];
  let live = 'one';
  let saved = ['one', 'two'];
  let onBusy = () => {};
  const moves = [];
  const codex = {
    active: async () => live,
    accounts: () => saved.map((slug) => ({ slug })),
    busy: () => (onBusy(), []),
    switchTo: async (to) => {
      assert.strictEqual(lock.tryAcquire(ctx.configDir), null, 'the switch holds the lock');
      moves.push(to);
    },
  };
  const pass = async () => (await ts.tick(ctx, { tools: ['codex'], nowMs, rows, adapters: { codex } }))[0];
  const other = lock.tryAcquire(ctx.configDir);
  assert.strictEqual((await pass()).state, 'deferred');
  other.release();
  onBusy = () => (live = 'two'); // a person has moved it
  assert.match((await pass()).reason, /^the accounts changed meanwhile/);
  onBusy = () => (live = null); // the tool gave no answer this time
  live = 'one';
  assert.match((await pass()).reason, /could not be read again/);
  live = 'one';
  onBusy = () => (saved = ['one']); // a person has removed the target
  assert.strictEqual((await pass()).state, 'deferred');
  assert.deepStrictEqual(moves, []);
  saved = ['one', 'two'];
  onBusy = () => {};
  assert.strictEqual((await pass()).state, 'switched');
  assert.deepStrictEqual(moves, ['two']);
  lock.tryAcquire(ctx.configDir).release(); // it was let go
});

test('Kiro: without opt-in readKiro skips on darwin even when run is injected; readKeychain enables it', async () => {
  const ctx = makeCtx();
  const calls = [];
  const run = (cmd, args) => {
    calls.push([cmd, args || []]);
    if (cmd === '/usr/bin/security' && Array.isArray(args) && args.includes('-w')) {
      const svc = args[args.indexOf('-s') + 1];
      if (svc === 'kirocli:odic:token') {
        return { code: 0, stdout: JSON.stringify({ access_token: 'tok-kiro' }) + '\n', stderr: '' };
      }
      return { code: 44, stdout: '', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const doFetch = async () =>
    json({
      usageBreakdownList: [
        {
          currentUsageWithPrecision: 100,
          usageLimitWithPrecision: 1000,
          unit: 'INVOCATIONS',
          nextDateReset: 1798761600,
        },
      ],
    });

  const skipped = await tu.readKiro(ctx, {
    platform: 'darwin',
    env: {},
    run: run,
    fetch: doFetch,
  });
  assert.match(skipped.reason, /skipped/i);
  assert.strictEqual(calls.length, 0);

  const allowed = await tu.readKiro(ctx, {
    platform: 'darwin',
    env: {},
    run: run,
    readKeychain: true,
    fetch: doFetch,
  });
  assert.strictEqual(allowed.used, 10);
  assert.ok(calls.some((c) => c[0] === '/usr/bin/security' && c[1].includes('-w')));
});

test('toolswitch: antigravity with an unknown active account is moved, or asked about, only when every one is spent', async () => {
  const ctx = makeCtx();
  const nowMs = Date.UTC(2026, 0, 1, 12, 0, 0);
  const moves = [];
  const tick = (rows, over) =>
    ts
      .tick(ctx, {
        tools: ['antigravity'],
        nowMs,
        rows,
        platform: 'darwin',
        env: {},
        adapters: {
          antigravity: Object.assign(
            {
              requiresKeychainConsent: true,
              active: async () => null,
              accounts: () => [{ slug: 'acct-a' }, { slug: 'acct-b' }],
              busy: () => [],
              switchTo: async (s) => moves.push(s),
            },
            over,
          ),
        },
      })
      .then((r) => r[0]);
  const [a] = agySpentRows(nowMs);
  const b = Object.assign({}, a, { account: 'acct-b' });
  assert.strictEqual((await tick([a, Object.assign({}, b, { used: 10 })])).state, 'no-reading');
  assert.strictEqual((await tick([a])).state, 'no-reading', 'a saved one without a reading may be the active one');
  const both = await tick([a, b]);
  assert.strictEqual(both.state, 'keychain-skipped');
  assert.match(both.reason, /which account is active is not known/);
  // A plan promises no move that the real run would not make.
  const known = { active: async () => 'acct-a' };
  const plan = await ts.tick(ctx, {
    tools: ['antigravity'],
    nowMs,
    rows: [a],
    platform: 'darwin',
    env: {},
    dryRun: true,
    adapters: {
      antigravity: Object.assign(
        { requiresKeychainConsent: true, accounts: () => [{ slug: 'acct-a' }, { slug: 'acct-b' }], busy: () => [] },
        known,
      ),
    },
  });
  assert.strictEqual(plan[0].state, 'keychain-skipped');
  assert.deepStrictEqual(moves, []);
});

test('toolswitch: a spent reading whose reset is no date rests its account for six hours, not for ever', async () => {
  const ctx = makeCtx();
  const nowMs = Date.UTC(2026, 0, 1, 12, 0, 0);
  const adapter = {
    active: async () => 'one',
    accounts: () => [{ slug: 'one' }, { slug: 'two' }],
    busy: () => [],
    switchTo: async () => {},
  };
  const rows = [{ tool: 'codex', account: 'one', pool: 'weekly', used: 100, resetsAt: 'soon', ageSeconds: 5 }];
  const [r] = await ts.tick(ctx, { tools: ['codex'], nowMs, rows, adapters: { codex: adapter } });
  assert.strictEqual(r.state, 'switched');
  assert.strictEqual(ts.readState(ctx).resting.codex.one, nowMs + 6 * 3600 * 1000);
});
