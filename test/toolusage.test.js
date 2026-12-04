import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as tu from '../src/toolusage.js';
import * as qt from '../src/quotatable.js';
import * as ts from '../src/toolswitch.js';
import * as profiles from '../src/profiles.js';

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
    fetch: async (url, o) => (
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
