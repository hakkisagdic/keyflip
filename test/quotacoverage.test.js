// `keyflip quota` accounts for every provider the item names: a reading with its source and age, or a
// row that says exactly why there is none. Never a guessed number.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { makeCtx } from './helpers.js';
import * as quotatable from '../src/quotatable.js';
import * as provusage from '../src/provusage.js';
import * as profiles from '../src/profiles.js';

const NOW = Date.parse('2026-12-02T00:00:00Z');

test('quota: every covered provider has a row, each with a reading or a reason', async function () {
  const ctx = makeCtx();
  const rows = await quotatable.buildRows(ctx, { nowMs: NOW, which: () => false, env: {} });
  quotatable.COVERED.forEach(function (tool) {
    const r = rows.find((x) => x.tool === tool);
    assert.ok(r, tool + ' has a row');
    assert.ok(
      r.used !== null || (typeof r.reason === 'string' && r.reason.length > 10),
      tool + ' says why: ' + r.reason,
    );
  });
  assert.match(rows.find((x) => x.tool === 'qoder').reason, /not installed/);
  assert.match(rows.find((x) => x.tool === 'api').reason, /Admin key/);
  assert.strictEqual(rows.find((x) => x.tool === 'commandcode').unit, 'usd');
  assert.strictEqual(rows.find((x) => x.tool === 'qoder').unit, 'credits');
  assert.strictEqual(rows.find((x) => x.tool === 'api').unit, 'credits');
  assert.strictEqual(rows.find((x) => x.tool === 'codex').unit, 'pct');
  assert.strictEqual(rows.find((x) => x.tool === 'claude').unit, 'pct');
  // nothing is shown as a reading
  rows.forEach((r) => assert.strictEqual(r.used, null, r.tool));
});

test('quota: an installed provider without a usage source says what is missing', function () {
  const ctx = makeCtx();
  fs.mkdirSync(path.join(ctx.home, '.qoder'), { recursive: true });
  fs.mkdirSync(path.join(ctx.home, '.copilot'), { recursive: true });
  const deps = { which: () => false, env: {} };
  assert.match(quotatable.explainMissing(ctx, 'qoder', deps), /keyflip pools/);
  assert.match(quotatable.explainMissing(ctx, 'copilot', deps), /GITHUB_COPILOT_TOKEN/);
  assert.match(quotatable.explainMissing(ctx, 'kiro', { which: (n) => n === 'kiro-cli' }), /kiro-cli keeps none/);
});

test('quota: a Claude account whose saved login cannot read usage gets the exact reason', async function () {
  const ctx = makeCtx();
  profiles.write(ctx.configDir, { name: 'longlived' });
  fs.writeFileSync(
    path.join(ctx.configDir, '.usage-cache.json'),
    JSON.stringify({ longlived: { at: NOW - 1000, status: 'no-token', usage: null } }),
  );
  const rows = await quotatable.buildRows(ctx, { nowMs: NOW, coverage: false });
  const y = rows.find((r) => r.account === 'longlived');
  assert.strictEqual(y.used, null);
  assert.match(y.reason, /no OAuth access token/);
  // --live: the saved claude.ai browser session gives the reading, marked as a web reading
  const live = await quotatable.buildRows(ctx, {
    nowMs: NOW,
    coverage: false,
    webUsage: async function () {
      return { usage: { sevenDay: { pct: 40, resetsAt: '2026-12-07T00:00:00Z' } } };
    },
  });
  const w = live.find((r) => r.account === 'longlived' && r.pool === 'weekly');
  assert.strictEqual(w.used, 40);
  assert.strictEqual(w.source, 'web');
  // a refused browser session is named in the reason, not hidden
  const refused = await quotatable.buildRows(ctx, {
    nowMs: NOW,
    coverage: false,
    webUsage: async () => ({ usage: null, reason: 'claude.ai answered 403' }),
  });
  assert.match(refused.find((r) => r.account === 'longlived').reason, /browser session: claude.ai answered 403/);
});

test('quota: a provider window that reset after its reading shows no number, with the reason and its age', async function () {
  const ctx = makeCtx();
  const rows = await quotatable.buildRows(ctx, {
    nowMs: NOW,
    coverage: false,
    claudeAccounts: [],
    readApiCredits: async () => [],
    readAgy: async () => [],
    readProviders: async () => [
      {
        id: 'codex',
        present: true,
        status: 'ok',
        readAt: '2026-11-20T07:55:11.941Z',
        windows: [{ name: 'weekly', usedPct: 100, resetsAt: '2026-11-25T07:25:28.000Z' }],
      },
      {
        id: 'evren',
        present: true,
        status: 'ok',
        readAt: new Date(NOW - 30000).toISOString(),
        windows: [{ name: 'requests', usedPct: 12, resetsAt: new Date(NOW + 60000).toISOString() }],
      },
    ],
  });
  const c = rows.find((r) => r.tool === 'codex');
  assert.strictEqual(c.used, null);
  assert.match(c.reason, /reset at 2026-11-25.*after the last reading \(2026-11-20/);
  assert.ok(c.ageSeconds > 10 * 86400);
  const e = rows.find((r) => r.tool === 'evren');
  assert.strictEqual(e.used, 12);
  assert.strictEqual(e.ageSeconds, 30);
  assert.strictEqual(e.source, 'live');
});

test('quota: Kiro shows the usage its IDE logged, with the age of that reading', async function () {
  const ctx = makeCtx();
  const rows = await quotatable.buildRows(ctx, {
    nowMs: NOW,
    which: () => false,
    env: {},
    readKiro: async () => ({
      current: 250,
      limit: 1000,
      resetAt: '2027-01-01T00:00:00Z',
      seenAt: new Date(NOW - 3600 * 1000).toISOString(),
    }),
  });
  const k = rows.find((r) => r.tool === 'kiro');
  assert.strictEqual(k.used, 25);
  assert.strictEqual(k.ageSeconds, 3600);
});

test('codex: a compressed rollout log (.jsonl.zst) is read for the rate-limit snapshot', async function (t) {
  if (typeof zlib.zstdCompressSync !== 'function') return t.skip('this Node has no zstd');
  const ctx = makeCtx();
  const dir = path.join(ctx.home, '.codex', 'sessions', '2026', '12', '01');
  fs.mkdirSync(dir, { recursive: true });
  const line = JSON.stringify({
    timestamp: '2026-12-01T10:00:00.000Z',
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: { primary: { used_percent: 42, window_minutes: 10080, resets_at: 1796000000 }, secondary: null },
    },
  });
  fs.writeFileSync(
    path.join(dir, 'rollout-2026-12-01T09-00-00-abc.jsonl.zst'),
    zlib.zstdCompressSync(Buffer.from('{"type":"session_meta"}\n' + line + '\n')),
  );
  const r = await provusage.readOne(ctx, 'codex', { fetch: null, now: () => NOW });
  assert.strictEqual(r.status, 'ok');
  assert.strictEqual(r.windows[0].usedPct, 42);
  assert.strictEqual(r.readAt, '2026-12-01T10:00:00.000Z');
});
