// Tests for src/quotatable.js (K1-K3, K6, K7).
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as quotatable from '../src/quotatable.js';
import * as exceptions from '../src/exceptions.js';
import * as profiles from '../src/profiles.js';
import * as apicredits from '../src/apicredits.js';
import KeychainStore from '../src/stores/keychain.js';
import { makeCtx, assertPrivateMode } from './helpers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');

function cleanupAfter(t, ctx) {
  t.after(function () {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });
}

function runCli(ctx, args) {
  return spawnSync(process.execPath, [BIN].concat(args), {
    encoding: 'utf8',
    env: Object.assign({}, process.env, {
      HOME: ctx.home,
      USERPROFILE: ctx.home,
      XDG_CONFIG_HOME: path.join(ctx.home, '.config'),
      KEYFLIP_CONFIG_DIR: ctx.configDir,
      APPDATA: path.join(ctx.home, 'AppData', 'Roaming'),
      KEYFLIP_VCS: 'off',
      KEYFLIP_TEST_CLAUDE: 'stopped',
    }),
  });
}

function seedClaudeAccounts(ctx, names) {
  names.forEach(function (name, i) {
    profiles.write(ctx.configDir, {
      name: name,
      email: 'user-' + i + '@example.com',
      userID: 'u-' + i,
      oauthAccount: { emailAddress: 'user-' + i + '@example.com', accountUuid: 'uuid-' + i },
      savedAt: '2026-12-01T00:00:00.000Z',
    });
  });
}

function seedAgyAccount(ctx, slug, groups, credits, readAt) {
  const dir = path.join(ctx.configDir, 'surfaces', 'antigravity', slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'meta.json'),
    JSON.stringify({
      tool: 'antigravity',
      slug: slug,
      email: slug + '@example.com',
      lastUsage: {
        readAt: readAt,
        credits: credits,
        groups: groups,
      },
    }),
    { mode: 0o600 },
  );
}

test('K1: 3 Claude accounts + 2 agy pools print used before left on every row and forbid empty/full/boş/dolu', async function (t) {
  const ctx = makeCtx();
  cleanupAfter(t, ctx);

  const nowMs = Date.parse('2026-12-04T12:00:00.000Z');
  seedClaudeAccounts(ctx, ['acct-a', 'acct-b', 'acct-c']);
  fs.writeFileSync(
    path.join(ctx.configDir, '.usage-cache.json'),
    JSON.stringify({
      'acct-a': {
        at: nowMs - 120000,
        status: 'ok',
        usage: {
          windows: [
            { name: '5h', pct: 3, resetsAt: '2026-12-04T13:00:00.000Z', limiting: true },
            { name: 'weekly', pct: 25, resetsAt: '2026-12-09T10:00:00.000Z', limiting: true },
          ],
        },
      },
      'acct-b': {
        at: nowMs - 300000,
        status: 'ok',
        usage: {
          windows: [
            { name: '5h', pct: 0, resetsAt: '2026-12-04T17:00:00.000Z', limiting: true },
            { name: 'weekly', pct: 100, resetsAt: '2026-12-10T00:00:00.000Z', limiting: true },
          ],
        },
      },
      'acct-c': {
        at: nowMs - 60000,
        status: 'ok',
        usage: {
          windows: [{ name: 'weekly', pct: 50, resetsAt: '2026-12-11T16:00:00.000Z', limiting: true }],
        },
      },
    }),
    { mode: 0o600 },
  );

  seedAgyAccount(
    ctx,
    'agy-main',
    {
      gemini: {
        name: 'Gemini Models',
        windows: {
          '5h': { used: 12, left: 88, resetsAt: '2026-12-04T15:00:00.000Z', disabled: false },
        },
      },
      claude_gpt: {
        name: 'Claude and GPT models',
        windows: {
          weekly: { used: 60, left: 40, resetsAt: '2026-12-08T09:00:00.000Z', disabled: false },
        },
      },
    },
    null,
    '2026-12-04T11:55:00.000Z',
  );

  const rows = await quotatable.buildRows(ctx, { nowMs: nowMs });
  assert.strictEqual(
    rows.some((r) => r.tool === 'claude' && r.pool === '5h'),
    false,
  );
  assert.ok(rows.some((r) => r.tool === 'claude' && r.account === 'acct-a' && r.pool === 'weekly' && r.used === 25));
  assert.ok(rows.some((r) => r.tool === 'claude' && r.account === 'acct-b' && r.pool === 'weekly' && r.used === 100));
  assert.ok(rows.some((r) => r.tool === 'claude' && r.account === 'acct-c' && r.pool === 'weekly' && r.used === 50));
  assert.ok(rows.some((r) => r.tool === 'antigravity' && r.pool === 'gemini' && r.used === 12 && r.left === 88));
  assert.ok(rows.some((r) => r.tool === 'antigravity' && r.pool === 'claude_gpt' && r.used === 60 && r.left === 40));

  const text = quotatable.renderText(rows);
  const lines = text.split('\n').filter(Boolean);
  assert.ok(lines.length >= 7);
  lines.forEach(function (line) {
    const usedIdx = line.indexOf('used');
    const leftIdx = line.indexOf('left');
    assert.ok(usedIdx !== -1 && leftIdx !== -1 && usedIdx < leftIdx, 'used must precede left: ' + line);
  });
  assert.strictEqual(/(empty|full|boş|dolu)/i.test(text), false, 'forbidden words must not appear: ' + text);

  // Also check CLI execution on the same fixture
  const cliRes = runCli(ctx, ['quota']);
  assert.strictEqual(cliRes.status, 0, cliRes.stderr);
  assert.strictEqual(/(empty|full|boş|dolu)/i.test(cliRes.stdout), false);
  const cliLines = cliRes.stdout.trim().split('\n').filter(Boolean);
  cliLines.forEach(function (line) {
    const u = line.indexOf('used');
    const l = line.indexOf('left');
    assert.ok(u !== -1 && l !== -1 && u < l, 'CLI line used before left: ' + line);
  });
});

test('K2: API credit rows print integers with no decimal point and label estimated vs manual', async function (t) {
  const ctx = makeCtx();
  cleanupAfter(t, ctx);

  const nowMs = Date.parse('2026-12-04T12:00:00.000Z');
  const rows = await quotatable.buildRows(ctx, {
    nowMs: nowMs,
    claudeAccounts: [],
    readApiCredits: async function () {
      return [
        {
          id: 'acct-est',
          status: 'ok',
          used: 37.6,
          remaining: 62.4,
          resetsISO: '2027-01-01T00:00:00.000Z',
          readAt: nowMs - 300000,
        },
        {
          id: 'acct-man',
          status: 'manual',
          used: 19.2,
          remaining: 80.8,
          resetsISO: '2027-01-01T00:00:00.000Z',
          lastEntryISO: '2026-12-04T11:50:00.000Z',
        },
      ];
    },
  });

  const est = rows.find((r) => r.tool === 'api' && r.account === 'acct-est');
  const man = rows.find((r) => r.tool === 'api' && r.account === 'acct-man');
  assert.ok(est && man);
  assert.strictEqual(est.unit, 'credits');
  assert.strictEqual(est.source, 'estimated');
  assert.strictEqual(Number.isInteger(est.used), true);
  assert.strictEqual(Number.isInteger(est.left), true);
  assert.strictEqual(est.used, 38);
  assert.strictEqual(est.left, 62);

  assert.strictEqual(man.unit, 'credits');
  assert.strictEqual(man.source, 'manual');
  assert.strictEqual(Number.isInteger(man.used), true);
  assert.strictEqual(Number.isInteger(man.left), true);
  assert.strictEqual(man.used, 19);
  assert.strictEqual(man.left, 81);

  const text = quotatable.renderText(rows);
  assert.match(text, /\b38 credits used, 62 credits left\b/);
  assert.match(text, /\b19 credits used, 81 credits left\b/);
  assert.strictEqual(/\d+\.\d+ credits/.test(text), false, 'credits must have no decimal point');
});

test('K3: keyflip quota --json returns valid JSON with full schema and zero emails even when accounts carry emails', async function (t) {
  const ctx = makeCtx();
  cleanupAfter(t, ctx);

  // Fixture accounts carry email-like identities in metadata and even an email-shaped profile name.
  profiles.write(ctx.configDir, {
    name: 'acct-a',
    email: 'alice@example.com',
    userID: 'u1',
    oauthAccount: { emailAddress: 'alice@example.com' },
  });
  apicredits.writeConfig(ctx, {
    schemaVersion: 1,
    accounts: [
      {
        id: 'acct-api',
        email: 'billing@example.com',
        plan: 'max5x',
        grant: 100,
        cycleDay: 1,
        entries: [{ at: '2026-12-04T10:00:00.000Z', usd: 42.75 }],
      },
    ],
  });
  fs.writeFileSync(
    path.join(ctx.configDir, '.usage-cache.json'),
    JSON.stringify({
      'acct-a': {
        at: Date.now() - 60000,
        status: 'ok',
        usage: { windows: [{ name: 'weekly', pct: 15, resetsAt: '2026-12-11T15:00:00.000Z', limiting: true }] },
      },
    }),
    { mode: 0o600 },
  );

  const res = runCli(ctx, ['quota', '--json']);
  assert.strictEqual(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.ok(Array.isArray(parsed.rows));
  assert.ok(parsed.rows.length >= 2);

  const requiredFields = ['tool', 'account', 'pool', 'used', 'left', 'unit', 'resetsAt', 'source', 'ageSeconds'];
  const validSources = ['live', 'last-known', 'estimated', 'web', 'ui', 'manual', 'seed'];
  parsed.rows.forEach(function (row) {
    requiredFields.forEach(function (k) {
      assert.ok(Object.prototype.hasOwnProperty.call(row, k), 'missing field ' + k);
    });
    assert.ok(['pct', 'credits', 'usd'].indexOf(row.unit) !== -1, 'invalid unit ' + row.unit);
    assert.ok(row.unit !== 'usd' || row.tool === 'commandcode', 'usd only for commandcode: ' + row.tool);
    assert.ok(validSources.indexOf(row.source) !== -1, 'invalid source ' + row.source);
  });

  const emailRe = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
  assert.strictEqual(emailRe.test(res.stdout), false, 'no email may appear in quota JSON: ' + res.stdout);
});

test('K6: quota record writes 0600, updates quota --json, records ui-only-quota on --source ui, ignores expired records, rejects invalid input', async function (t) {
  const ctx = makeCtx();
  cleanupAfter(t, ctx);

  seedClaudeAccounts(ctx, ['acct-a']);

  // Valid manual record via CLI
  const rec = runCli(ctx, ['quota', 'record', 'claude', 'acct-a', 'weekly', '--used', '40', '--source', 'manual']);
  assert.strictEqual(rec.status, 0, rec.stderr);
  assertPrivateMode(quotatable.recordsPath(ctx));
  // Ensure quota-records.json is never mistaken for a profile
  assert.deepStrictEqual(profiles.list(ctx.configDir), ['acct-a']);

  const qRes = runCli(ctx, ['quota', '--json']);
  assert.strictEqual(qRes.status, 0, qRes.stderr);
  const qJson = JSON.parse(qRes.stdout);
  const weeklyRow = qJson.rows.find((r) => r.tool === 'claude' && r.account === 'acct-a' && r.pool === 'weekly');
  assert.ok(weeklyRow);
  assert.strictEqual(weeklyRow.used, 40);
  assert.strictEqual(weeklyRow.left, 60);
  assert.strictEqual(weeklyRow.source, 'manual');

  // --source ui also records ui-only-quota exception
  const nowMs = Date.parse('2026-12-04T12:00:00.000Z');
  await quotatable.recordQuota(
    ctx,
    {
      tool: 'claude',
      account: 'acct-a',
      pool: 'weekly:sonnet',
      used: 55,
      resetsAt: '2026-12-04T15:00:00.000Z',
      source: 'ui',
    },
    { nowMs: nowMs, notify: false },
  );
  const openEx = exceptions.list(ctx, { open: true });
  assert.strictEqual(
    openEx.some((e) => e.type === 'ui-only-quota' && e.target === 'acct-a'),
    true,
  );

  // Recorded value older than its reset time is ignored
  const afterReset = await quotatable.buildRows(ctx, { nowMs: Date.parse('2026-12-04T16:00:00.000Z') });
  const staleRow = afterReset.find((r) => r.tool === 'claude' && r.account === 'acct-a' && r.pool === 'weekly:sonnet');
  assert.ok(!staleRow || staleRow.source !== 'ui', 'expired ui record must be ignored');

  // Invalid inputs exit non-zero and write nothing new
  const beforeFile = fs.readFileSync(quotatable.recordsPath(ctx), 'utf8');
  const badCases = [
    ['quota', 'record', 'claude', 'acct-a', '5h', '--used', '10', '--source', 'manual'],
    ['quota', 'record', 'claude', 'acct-a', 'bad-pool', '--used', '10', '--source', 'manual'],
    ['quota', 'record', 'claude', 'acct-a', 'weekly', '--used', 'abc', '--source', 'manual'],
    ['quota', 'record', 'claude', 'unknown-acct', 'weekly', '--used', '10', '--source', 'manual'],
    ['quota', 'record', 'claude', 'acct-a', 'weekly', '--used', '150', '--source', 'manual'],
    ['quota', 'record', 'claude', 'acct-a', 'weekly', '--used', '10', '--source', 'bogus'],
    ['quota', 'record', 'claude', 'acct-a', 'weekly', '--used', '10', '--resets', 'not-a-date', '--source', 'manual'],
  ];
  badCases.forEach(function (args) {
    const r = runCli(ctx, args);
    assert.notStrictEqual(r.status, 0, 'expected non-zero for: ' + args.join(' '));
  });
  assert.strictEqual(fs.readFileSync(quotatable.recordsPath(ctx), 'utf8'), beforeFile);
});

test('K7: failed/throwing readers yield rows with used:null and a sanitized reason; buildRows never throws', async function (t) {
  const ctx = makeCtx();
  cleanupAfter(t, ctx);

  const nowMs = Date.parse('2026-12-04T12:00:00.000Z');
  seedClaudeAccounts(ctx, ['acct-a']);

  const rows = await quotatable.buildRows(ctx, {
    nowMs: nowMs,
    readClaudeUsage: async function () {
      throw new Error('timeout for alice@example.com in ' + ctx.home + '/cache');
    },
    readAgy: async function () {
      throw new Error('agy timed out');
    },
    readApiCredits: async function () {
      throw new Error('api reader failed');
    },
    readProviders: async function () {
      throw new Error('prov reader failed');
    },
  });

  const claudeFail = rows.find((r) => r.tool === 'claude');
  const agyFail = rows.find((r) => r.tool === 'antigravity');
  const apiFail = rows.find((r) => r.tool === 'api');
  assert.ok(claudeFail && agyFail && apiFail);
  assert.strictEqual(claudeFail.used, null);
  assert.strictEqual(claudeFail.left, null);
  assert.ok(typeof claudeFail.reason === 'string' && claudeFail.reason.length > 0);
  assert.strictEqual(claudeFail.reason.indexOf('alice@example.com'), -1, 'email stripped from reason');
  assert.strictEqual(claudeFail.reason.indexOf(ctx.home), -1, 'home path stripped from reason');
  assert.strictEqual(agyFail.used, null);
  assert.match(agyFail.reason, /agy timed out/);
  assert.strictEqual(apiFail.used, null);
  assert.strictEqual(apiFail.unit, 'credits');
  assert.match(apiFail.reason, /api reader failed/);

  const text = quotatable.renderText(rows);
  assert.match(text, /\? used, \? left/);
  assert.strictEqual(/(empty|full|boş|dolu)/i.test(text), false);

  // Corrupt cache files on disk still exit 0 via CLI
  fs.writeFileSync(path.join(ctx.configDir, '.usage-cache.json'), '{broken');
  const res = runCli(ctx, ['quota', '--json']);
  assert.strictEqual(res.status, 0, res.stderr);
  assert.ok(Array.isArray(JSON.parse(res.stdout).rows));
});

// ---- the Claude desktop app as its own surface ----------------------------------------------

function writeUsageCache(ctx, pct) {
  fs.writeFileSync(
    path.join(ctx.configDir, '.usage-cache.json'),
    JSON.stringify({
      'acct-a': {
        at: Date.now() - 60000,
        status: 'ok',
        usage: { windows: [{ name: '5h', pct: pct, resetsAt: '2026-12-04T15:00:00.000Z', limiting: true }] },
      },
    }),
    { mode: 0o600 },
  );
}

test('quota: the desktop app surface shows account label, headroom and threshold (and no e-mail)', async function (t) {
  const ctx = makeCtx();
  cleanupAfter(t, ctx);
  profiles.write(ctx.configDir, {
    name: 'acct-a',
    email: 'alice@example.com',
    userID: 'u1',
    oauthAccount: { emailAddress: 'alice@example.com' },
  });
  writeUsageCache(ctx, 87);
  const out = [];
  const io = {
    JSON_MODE: true,
    jsonOut: (o) => out.push(o),
    print: () => {},
    fail: (m) => {
      throw new Error(m);
    },
    desktopSurface: { desktopAccount: () => 'acct-a' },
  };
  await quotatable.runCli(ctx, [], io);
  const d = out[0].desktopApp;
  assert.strictEqual(d.surface, 'claude-desktop-app');
  assert.strictEqual(d.account, 'acct-a');
  assert.strictEqual(d.headroom, 13);
  assert.strictEqual(d.used, 87);
  assert.strictEqual(d.threshold, 95);
  assert.strictEqual(d.state, 'ok');
  assert.ok(!/@/.test(JSON.stringify(d)), 'no e-mail in the desktop block');

  // its own threshold, and the plain-text line
  const cfg = await import('../src/config.js');
  cfg.set(ctx, 'autoswitch.appThreshold', '80');
  const text = [];
  await quotatable.runCli(ctx, [], {
    JSON_MODE: false,
    print: (s) => text.push(s),
    fail: () => {},
    desktopSurface: { desktopAccount: () => 'acct-a' },
  });
  assert.match(text.join('\n'), /claude desktop app {2}acct-a {2}87% used, 13% left {2}\(threshold 80%, over\)/);
});

test('quota: an unrecognised desktop account is reported as unknown, never guessed', async function (t) {
  const ctx = makeCtx();
  cleanupAfter(t, ctx);
  const out = [];
  await quotatable.runCli(ctx, [], {
    JSON_MODE: true,
    jsonOut: (o) => out.push(o),
    desktopSurface: { desktopAccount: () => null },
  });
  assert.deepStrictEqual(
    { account: out[0].desktopApp.account, headroom: out[0].desktopApp.headroom, state: out[0].desktopApp.state },
    { account: null, headroom: null, state: 'unknown' },
  );
});

test('quota --json without a desktop app has no desktopApp key (existing shape unchanged)', async function (t) {
  const ctx = makeCtx();
  cleanupAfter(t, ctx);
  const out = [];
  await quotatable.runCli(ctx, [], { JSON_MODE: true, jsonOut: (o) => out.push(o) });
  assert.deepStrictEqual(Object.keys(out[0]), ['rows']);
});

// ---- FAB-653: no 5-hour Claude rows in the quota table ----------------------------------------

test('quota: a Claude reading with 5h, weekly, and weekly:<model> emits weekly and weekly:<model> only', async function (t) {
  const ctx = makeCtx();
  cleanupAfter(t, ctx);
  const nowMs = Date.parse('2026-12-04T12:00:00.000Z');
  seedClaudeAccounts(ctx, ['acct-a', 'acct-web']);

  const rows = await quotatable.buildRows(ctx, {
    nowMs: nowMs,
    coverage: false,
    limitHit: false,
    readApiCredits: async () => [],
    readAgy: async () => [],
    readProviders: async () => [],
    readClaudeUsage: async () => ({
      'acct-a': {
        at: nowMs - 30000,
        status: 'ok',
        usage: {
          windows: [
            { name: '5h', pct: 45, resetsAt: '2026-12-04T16:00:00.000Z', limiting: true },
            { name: 'weekly', pct: 20, resetsAt: '2026-12-10T00:00:00.000Z', limiting: true },
            { name: 'weekly:opus', pct: 12, resetsAt: '2026-12-10T00:00:00.000Z', limiting: false },
          ],
        },
      },
      'acct-web': { at: nowMs - 30000, status: 'no-token', usage: null },
    }),
    webUsage: async (_c, name) => {
      if (name !== 'acct-web') return { usage: null };
      return {
        usage: {
          windows: [
            { name: '5h', pct: 80, resetsAt: '2026-12-04T15:00:00.000Z' },
            { name: 'weekly', pct: 33, resetsAt: '2026-12-09T00:00:00.000Z' },
          ],
        },
      };
    },
    records: {
      'claude\x00acct-a\x005h': {
        tool: 'claude',
        account: 'acct-a',
        pool: '5h',
        used: 99,
        left: 1,
        unit: 'pct',
        resetsAt: '2026-12-04T17:00:00.000Z',
        source: 'manual',
        recordedAt: new Date(nowMs).toISOString(),
      },
    },
  });

  const claudeRows = rows.filter((r) => r.tool === 'claude');
  assert.strictEqual(
    claudeRows.some((r) => r.pool === '5h'),
    false,
  );
  assert.deepStrictEqual(
    claudeRows.map((r) => [r.account, r.pool, r.used]),
    [
      ['acct-a', 'weekly', 20],
      ['acct-a', 'weekly:opus', 12],
      ['acct-web', 'weekly', 33],
    ],
  );
});

test('quota: failed or missing Claude readings emit placeholder rows with pool weekly', async function (t) {
  const ctx = makeCtx();
  cleanupAfter(t, ctx);
  const nowMs = Date.parse('2026-12-04T12:00:00.000Z');
  seedClaudeAccounts(ctx, ['acct-a', 'acct-5h-only']);

  const failedRows = await quotatable.buildRows(ctx, {
    nowMs: nowMs,
    coverage: false,
    readApiCredits: async () => [],
    readAgy: async () => [],
    readProviders: async () => [],
    readClaudeUsage: async () => {
      throw new Error('endpoint down');
    },
  });
  assert.strictEqual(failedRows.length, 1);
  assert.strictEqual(failedRows[0].tool, 'claude');
  assert.strictEqual(failedRows[0].pool, 'weekly');
  assert.strictEqual(failedRows[0].used, null);
  assert.strictEqual(failedRows[0].left, null);
  assert.match(failedRows[0].reason, /endpoint down/);

  const missingRows = await quotatable.buildRows(ctx, {
    nowMs: nowMs,
    coverage: false,
    limitHit: false,
    readApiCredits: async () => [],
    readAgy: async () => [],
    readProviders: async () => [],
    readClaudeUsage: async () => ({
      'acct-a': { at: nowMs - 1000, status: 'no-creds', usage: null },
      'acct-5h-only': {
        at: nowMs - 1000,
        status: 'ok',
        usage: { windows: [{ name: '5h', pct: 60, resetsAt: '2026-12-04T16:00:00.000Z' }] },
      },
    }),
  });
  assert.strictEqual(
    missingRows.some((r) => r.tool === 'claude' && r.pool === '5h'),
    false,
  );
  const aRow = missingRows.find((r) => r.account === 'acct-a');
  const only5hRow = missingRows.find((r) => r.account === 'acct-5h-only');
  assert.strictEqual(aRow.pool, 'weekly');
  assert.strictEqual(aRow.used, null);
  assert.match(aRow.reason, /no saved CLI login/);
  assert.strictEqual(only5hRow.pool, 'weekly');
  assert.strictEqual(only5hRow.used, null);
  assert.strictEqual(only5hRow.reason, 'no cached reading');
});

test('quota: a 5-hour limit message with no weekly record emits one weekly row with used null and reason', async function (t) {
  const ctx = makeCtx();
  cleanupAfter(t, ctx);
  const nowMs = Date.parse('2026-12-04T12:00:00.000Z');
  seedClaudeAccounts(ctx, ['acct-a', 'acct-b']);

  const rows = await quotatable.buildRows(ctx, {
    nowMs: nowMs,
    coverage: false,
    readApiCredits: async () => [],
    readAgy: async () => [],
    readProviders: async () => [],
    readClaudeUsage: async () => ({}),
    limitHit: (_c, name) => {
      if (name === 'acct-a') {
        return {
          kind: 'five_hour',
          at: '2026-12-04T11:55:00.000Z',
          resetsAt: '2026-12-04T17:00:00.000Z',
        };
      }
      return {
        kind: 'five_hour',
        at: '2026-12-04T11:55:00.000Z',
        resetsAt: null,
      };
    },
  });

  assert.strictEqual(
    rows.some((r) => r.tool === 'claude' && r.pool === '5h'),
    false,
  );
  const a = rows.find((r) => r.account === 'acct-a');
  const b = rows.find((r) => r.account === 'acct-b');
  assert.strictEqual(a.pool, 'weekly');
  assert.strictEqual(a.used, null);
  assert.strictEqual(a.left, null);
  assert.strictEqual(a.source, 'limit-message');
  assert.strictEqual(a.resetsAt, '2026-12-04T17:00:00.000Z');
  assert.strictEqual(a.reason, '5-hour limit reached until 2026-12-04T17:00:00.000Z');

  assert.strictEqual(b.pool, 'weekly');
  assert.strictEqual(b.used, null);
  assert.strictEqual(b.left, null);
  assert.strictEqual(b.source, 'limit-message');
  assert.strictEqual(b.resetsAt, null);
  assert.strictEqual(b.reason, '5-hour limit reached');
});

test('quota: a 5-hour limit message is dropped when a weekly record or reading already exists', async function (t) {
  const ctx = makeCtx();
  cleanupAfter(t, ctx);
  const nowMs = Date.parse('2026-12-04T12:00:00.000Z');
  seedClaudeAccounts(ctx, ['acct-rec', 'acct-read']);

  await quotatable.recordQuota(
    ctx,
    {
      tool: 'claude',
      account: 'acct-rec',
      pool: 'weekly',
      used: 42,
      resetsAt: '2026-12-10T00:00:00.000Z',
      source: 'manual',
    },
    { nowMs: nowMs, notify: false },
  );

  const rows = await quotatable.buildRows(ctx, {
    nowMs: nowMs,
    coverage: false,
    readApiCredits: async () => [],
    readAgy: async () => [],
    readProviders: async () => [],
    readClaudeUsage: async () => ({
      'acct-read': {
        at: nowMs - 10000,
        status: 'ok',
        usage: { windows: [{ name: 'weekly', pct: 18, resetsAt: '2026-12-10T00:00:00.000Z' }] },
      },
    }),
    limitHit: () => ({
      kind: 'five_hour',
      at: '2026-12-04T11:55:00.000Z',
      resetsAt: '2026-12-04T17:00:00.000Z',
    }),
  });

  const recRows = rows.filter((r) => r.tool === 'claude' && r.account === 'acct-rec');
  const readRows = rows.filter((r) => r.tool === 'claude' && r.account === 'acct-read');
  assert.strictEqual(recRows.length, 1);
  assert.strictEqual(recRows[0].pool, 'weekly');
  assert.strictEqual(recRows[0].used, 42);
  assert.strictEqual(recRows[0].source, 'manual');

  assert.strictEqual(readRows.length, 1);
  assert.strictEqual(readRows[0].pool, 'weekly');
  assert.strictEqual(readRows[0].used, 18);
  assert.strictEqual(readRows[0].source, 'live');
});

test('quota: non-Claude tools keep their 5h pool in buildRows and recordQuota', async function (t) {
  const ctx = makeCtx();
  cleanupAfter(t, ctx);
  const nowMs = Date.parse('2026-12-04T12:00:00.000Z');

  await quotatable.recordQuota(
    ctx,
    {
      tool: 'codex',
      account: 'acct-1',
      pool: '5h',
      used: 30,
      resetsAt: '2026-12-04T17:00:00.000Z',
      source: 'manual',
    },
    { nowMs: nowMs, notify: false },
  );

  const rows = await quotatable.buildRows(ctx, {
    nowMs: nowMs,
    coverage: false,
    claudeAccounts: [],
    readApiCredits: async () => [],
    readAgy: async () => [],
    readProviders: async () => [
      {
        id: 'codex',
        account: 'default',
        present: true,
        status: 'ok',
        readAt: new Date(nowMs - 5000).toISOString(),
        windows: [{ name: '5h', usedPct: 14, resetsAt: '2026-12-04T16:00:00.000Z' }],
      },
    ],
  });

  const recRow = rows.find((r) => r.tool === 'codex' && r.account === 'acct-1' && r.pool === '5h');
  const provRow = rows.find((r) => r.tool === 'codex' && r.account === 'default' && r.pool === '5h');
  assert.ok(recRow && recRow.used === 30 && recRow.source === 'manual');
  assert.ok(provRow && provRow.used === 14 && provRow.source === 'live');
});

test('quota: desktop app (live) renders source label and poisoned/label-mismatch rows show used: null with reason', async function (t) {
  const ctx = makeCtx();
  cleanupAfter(t, ctx);
  const nowMs = Date.parse('2026-12-10T12:00:00.000Z');
  const usageMod = await import('../src/usage.js');
  seedClaudeAccounts(ctx, ['alpha', 'beta']);
  ctx.store.setProfile('beta', JSON.stringify({ claudeAiOauth: { accessToken: 'tok-beta' } }));

  fs.writeFileSync(
    path.join(ctx.configDir, '.usage-cache.json'),
    JSON.stringify({
      alpha: {
        at: nowMs - 30000,
        status: 'ok',
        source: 'app-oauth',
        appLive: true,
        usage: {
          windows: [{ name: 'weekly', pct: 42, resetsAt: '2026-12-15T00:00:00.000Z', limiting: true }],
        },
      },
      beta: {
        at: nowMs - 30000,
        status: 'ok',
        source: 'headers',
        fp: usageMod.tokenFp('tok-beta'),
        usage: {
          windows: [{ name: 'weekly', pct: 5, resetsAt: '2026-12-14T00:59:59.000Z', limiting: true }],
        },
      },
    }),
    { mode: 0o600 },
  );

  const rowsLive = await quotatable.buildRows(ctx, { nowMs: nowMs, coverage: false });
  const alphaRow = rowsLive.find((r) => r.tool === 'claude' && r.account === 'alpha' && r.pool === 'weekly');
  assert.strictEqual(alphaRow.source, 'app-oauth');
  assert.strictEqual(alphaRow.appLive, true);
  assert.strictEqual(alphaRow.used, 42);
  assert.match(quotatable.renderText(rowsLive), /desktop app \(live\)/);

  // Now simulate alpha holding a poisoned cache entry written with beta's token fingerprint.
  fs.writeFileSync(
    path.join(ctx.configDir, '.usage-cache.json'),
    JSON.stringify({
      alpha: {
        at: nowMs - 30000,
        status: 'ok',
        source: 'headers',
        fp: usageMod.tokenFp('tok-beta'),
        usage: {
          windows: [{ name: 'weekly', pct: 4, resetsAt: '2026-12-14T01:00:00.000Z', limiting: true }],
        },
      },
    }),
    { mode: 0o600 },
  );
  const rowsPoison = await quotatable.buildRows(ctx, { nowMs: nowMs, coverage: false });
  const poisonAlpha = rowsPoison.find((r) => r.tool === 'claude' && r.account === 'alpha');
  assert.strictEqual(poisonAlpha.used, null);
  assert.strictEqual(poisonAlpha.left, null);
  assert.strictEqual(poisonAlpha.reason, 'unreadable (label does not match the live login)');
});

// ---- Copilot CLI account, credits pool, and signed-out rows (FAB-3529) -----------------------

test('quota: Copilot row names the account from tool-usage cache / config and adds credits only when present', async function (t) {
  const ctx = makeCtx();
  cleanupAfter(t, ctx);
  const nowMs = Date.parse('2026-12-10T12:00:00.000Z');
  const copDir = path.join(ctx.home, '.copilot');
  fs.mkdirSync(copDir, { recursive: true });
  fs.writeFileSync(
    path.join(copDir, 'config.json'),
    '// comment\n{"extra_sentinel":"do-not-leak-98765","lastLoggedInUser":{"host":"https://github.com","login":"octodev"}}\n',
  );

  // Without credits snapshot: only premium row, no credits row
  fs.writeFileSync(
    path.join(ctx.configDir, 'tool-usage.json'),
    JSON.stringify({
      copilot: {
        login: 'octodev',
        used: 25,
        left: 75,
        resetsAt: '2027-01-01T00:00:00.000Z',
        plan: 'pro',
        readAt: nowMs - 60000,
        source: 'copilot-api',
      },
    }),
    { mode: 0o600 },
  );
  const rowsNoCred = await quotatable.buildRows(ctx, { nowMs: nowMs, coverage: false });
  const copRowsNoCred = rowsNoCred.filter((r) => r.tool === 'copilot');
  assert.strictEqual(copRowsNoCred.length, 1);
  assert.strictEqual(copRowsNoCred[0].account, 'octodev');
  assert.strictEqual(copRowsNoCred[0].pool, 'premium');
  assert.strictEqual(copRowsNoCred[0].used, 25);
  assert.strictEqual(copRowsNoCred[0].left, 75);
  assert.strictEqual(copRowsNoCred[0].resetsAt, '2027-01-01T00:00:00.000Z');
  assert.strictEqual(JSON.stringify(rowsNoCred).includes('do-not-leak-98765'), false);

  // With credits snapshot: both premium and credits rows
  fs.writeFileSync(
    path.join(ctx.configDir, 'tool-usage.json'),
    JSON.stringify({
      copilot: {
        login: 'octodev',
        used: 25,
        left: 75,
        resetsAt: '2027-01-01T00:00:00.000Z',
        plan: 'pro_plus',
        credits: {
          used: 180,
          left: 320,
          entitlement: 500,
          resetsAt: '2027-01-01T00:00:00.000Z',
        },
        readAt: nowMs - 60000,
        source: 'copilot-api',
      },
    }),
    { mode: 0o600 },
  );
  const rowsWithCred = await quotatable.buildRows(ctx, { nowMs: nowMs, coverage: false });
  const prem = rowsWithCred.find((r) => r.tool === 'copilot' && r.pool === 'premium');
  const cred = rowsWithCred.find((r) => r.tool === 'copilot' && r.pool === 'credits');
  assert.ok(prem && cred);
  assert.strictEqual(prem.account, 'octodev');
  assert.strictEqual(cred.account, 'octodev');
  assert.strictEqual(cred.unit, 'credits');
  assert.strictEqual(cred.used, 180);
  assert.strictEqual(cred.left, 320);
  assert.strictEqual(cred.resetsAt, '2027-01-01T00:00:00.000Z');
});

test('quota: Copilot signed-out state emits used:null with signed out reason', async function (t) {
  const ctx = makeCtx();
  cleanupAfter(t, ctx);
  const nowMs = Date.parse('2026-12-10T12:00:00.000Z');
  const copDir = path.join(ctx.home, '.copilot');
  fs.mkdirSync(copDir, { recursive: true });
  fs.writeFileSync(path.join(copDir, 'config.json'), '// signed out config\n{"extra_sentinel":"do-not-leak-98765"}\n');
  const rowsMissingUser = await quotatable.buildRows(ctx, { nowMs: nowMs, env: {} });
  const copA = rowsMissingUser.find((r) => r.tool === 'copilot');
  assert.ok(copA);
  assert.strictEqual(copA.pool, 'premium');
  assert.strictEqual(copA.used, null);
  assert.strictEqual(copA.left, null);
  assert.strictEqual(copA.reason, 'signed out: run `copilot login`');

  fs.writeFileSync(
    path.join(ctx.configDir, 'tool-usage.json'),
    JSON.stringify({
      copilot: {
        login: 'octodev',
        used: null,
        left: null,
        signedOut: true,
        readAt: nowMs - 30000,
        source: 'copilot-api',
        reason: 'signed out: run `copilot login`',
      },
    }),
    { mode: 0o600 },
  );
  const rowsCachedOut = await quotatable.buildRows(ctx, { nowMs: nowMs, env: {} });
  const copB = rowsCachedOut.find((r) => r.tool === 'copilot');
  assert.ok(copB);
  assert.strictEqual(copB.account, 'octodev');
  assert.strictEqual(copB.pool, 'premium');
  assert.strictEqual(copB.used, null);
  assert.strictEqual(copB.reason, 'signed out: run `copilot login`');
});

// ---- FAB-4915 slice 2: each credential item is read once per buildRows pass --------------------------

test('quota: buildRows reads each Keychain item once across accounts', async function (t) {
  const ctx = makeCtx();
  cleanupAfter(t, ctx);
  const nowMs = Date.parse('2026-12-10T12:00:00.000Z');
  const usageMod = await import('../src/usage.js');
  seedClaudeAccounts(ctx, ['alpha', 'beta', 'gamma']);
  const cached = {};
  for (const name of ['alpha', 'beta', 'gamma']) {
    ctx.store.setProfile(name, JSON.stringify({ claudeAiOauth: { accessToken: 'tok-' + name } }));
    cached[name] = {
      at: nowMs - 30000,
      status: 'ok',
      source: 'headers',
      fp: usageMod.tokenFp('tok-other'),
      usage: { windows: [{ name: 'weekly', pct: 5, resetsAt: '2026-12-14T00:59:59.000Z', limiting: true }] },
    };
  }
  fs.writeFileSync(path.join(ctx.configDir, '.usage-cache.json'), JSON.stringify(cached), { mode: 0o600 });

  const counts = new Map();
  const base = ctx.store;
  const counting = Object.create(base);
  counting.getProfile = function (name) {
    counts.set('p:' + name, (counts.get('p:' + name) || 0) + 1);
    return base.getProfile(name);
  };
  counting.getLive = function () {
    counts.set('live', (counts.get('live') || 0) + 1);
    return base.getLive();
  };

  await quotatable.buildRows(Object.assign({}, ctx, { store: counting }), { nowMs: nowMs, coverage: false });
  for (const item of ['live', 'p:alpha', 'p:beta', 'p:gamma']) assert.ok(counts.has(item), item + ' was not read');
  for (const [item, n] of counts) assert.ok(n <= 1, item + ' was read ' + n + ' times');
});

test('quota: a Keychain read gets no more time than the budget has left', async function () {
  const usageMod = await import('../src/usage.js');
  let left = 10000;
  let marked = false;
  const budget = {
    remaining: () => Math.max(0, left),
    timedOut: () => marked || left <= 0,
    markTimedOut: () => (marked = true),
  };
  const limits = [];
  const run = (cmd, args, input, opts) => {
    limits.push(opts.timeoutMs);
    const slowRead = limits.length === 1;
    left -= slowRead ? 4600 : opts.timeoutMs;
    return slowRead ? { code: 44, stdout: '', stderr: '' } : { code: 1, stdout: '', stderr: '', timedOut: true };
  };
  const memo = usageMod.memoKeychainStore(new KeychainStore({ account: 'me', runner: run }), budget);
  assert.strictEqual(memo.getLive(), null);
  left = 1000;
  assert.throws(() => memo.getProfile('a'), /timed out/);
  assert.strictEqual(memo.getProfile('b'), undefined, 'no read after the one that ran out of time');
  assert.deepStrictEqual(limits, [5000, 1000]);
  assert.strictEqual(marked, true);
});

test('renderText says in which time zone a reset stands, as `keyflip pools` does', function () {
  const row = {
    tool: 'claude',
    account: 'a',
    pool: 'weekly',
    used: 34,
    left: 66,
    resetsAt: '2027-01-01T09:08:00.000Z',
  };
  assert.match(quotatable.renderText([row]), /resets 1 Jan 09:08 UTC/);
});
