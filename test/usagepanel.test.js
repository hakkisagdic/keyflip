// The provider usage panel (src/usagepanel.js): every reader parses into the same row shape, no secret
// reaches a row, CodexBar's CLI absent or present, keysmith sources, Kiro accounts and keys, the cached
// snapshot, the menu-bar text, the keyflipd API (/v1/usage, /v1/pace) and the MCP tool. Everything runs
// on fakes: no CodexBar, no network, no Keychain, no account switch.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import http from 'http';
import { fileURLToPath } from 'url';
import { makeCtx } from './helpers.js';
import * as panel from '../src/usagepanel.js';
import * as quotatable from '../src/quotatable.js';
import * as secretscan from '../src/secretscan.js';
import * as d from '../src/keyflipd.js';
import * as mcp from '../src/mcp.js';

const NOW = Date.parse('2026-12-02T07:30:00Z');
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'codexbar');
const ROW_KEYS = ['provider', 'account', 'pool', 'used', 'left', 'unit', 'resetsAt', 'source', 'ageSeconds', 'state'];
// Built at run time so no secret-shaped literal sits in the repository.
const FAKE_KEY = 'sk-ant-api03-' + 'Zq7'.repeat(12);
const FAKE_GH = 'gh' + 'p_' + 'a1B2'.repeat(9);

function fixture(name) {
  return JSON.parse(fs.readFileSync(path.join(FIX, name), 'utf8'));
}

function assertShape(r) {
  ROW_KEYS.forEach(function (k) {
    assert.ok(Object.prototype.hasOwnProperty.call(r, k), 'row has ' + k + ': ' + JSON.stringify(r));
  });
  assert.ok(['pct', 'credits', 'usd', 'requests', 'tokens'].indexOf(r.unit) !== -1, r.unit);
  assert.ok(['ok', 'near', 'out', 'unknown'].indexOf(r.state) !== -1, r.state);
  if (r.used === null) {
    assert.ok(typeof r.reason === 'string' && r.reason.length > 5, 'a row without a reading says why');
    assert.strictEqual(r.resetsAt, null);
  } else {
    assert.strictEqual(typeof r.used, 'number');
  }
}

function assertNoSecret(obj) {
  const walk = function (v) {
    if (typeof v === 'string') {
      assert.ok(!secretscan.looksSecret(v), 'secret-shaped value in a row: ' + v.slice(0, 20));
      assert.deepStrictEqual(secretscan.scanText(v), [], 'secret shape in: ' + v.slice(0, 40));
      assert.ok(!/@example\.test/.test(v), 'an e-mail address reached a row');
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.keys(v).forEach((k) => walk(v[k]));
  };
  walk(obj);
}

// A quota table with the providers keyflip reads itself (stands in for quotatable.buildRows).
function quotaRows() {
  return [
    {
      tool: 'claude',
      account: 'acct-one',
      pool: 'weekly',
      used: 40,
      left: 60,
      unit: 'pct',
      resetsAt: '2026-12-04T09:00:00Z',
      source: 'last-known',
      ageSeconds: 60,
    },
    {
      tool: 'claude',
      account: 'acct-two',
      pool: 'weekly',
      used: 100,
      left: 0,
      unit: 'pct',
      resetsAt: '2026-12-06T06:00:00Z',
      source: 'last-known',
      ageSeconds: 60,
    },
    {
      tool: 'claude',
      account: 'acct-three',
      pool: '5h',
      used: null,
      left: null,
      unit: 'pct',
      resetsAt: null,
      source: 'last-known',
      ageSeconds: 60,
      reason: 'the saved CLI login holds no OAuth access token',
    },
    {
      tool: 'codex',
      account: 'default',
      pool: 'weekly',
      used: 85,
      left: 15,
      unit: 'pct',
      resetsAt: '2026-12-05T00:00:00Z',
      source: 'last-known',
      ageSeconds: 3600,
    },
    {
      tool: 'antigravity',
      account: '-',
      pool: '-',
      used: null,
      left: null,
      unit: 'pct',
      resetsAt: null,
      source: 'last-known',
      ageSeconds: null,
      reason: 'no saved Antigravity reading',
    },
    {
      tool: 'kiro',
      account: 'default',
      pool: 'monthly',
      used: 20,
      left: 80,
      unit: 'pct',
      resetsAt: '2027-01-01T00:00:00Z',
      source: 'last-known',
      ageSeconds: 7200,
    },
    {
      tool: 'gemini',
      account: '-',
      pool: '-',
      used: null,
      left: null,
      unit: 'pct',
      resetsAt: null,
      source: 'last-known',
      ageSeconds: null,
      reason: 'the Gemini CLI is not installed',
    },
    {
      tool: 'api',
      account: 'console',
      pool: 'credits',
      used: 1200,
      left: 3800,
      unit: 'credits',
      resetsAt: null,
      source: 'last-known',
      ageSeconds: 600,
    },
    {
      tool: 'evren',
      account: 'default',
      pool: 'requests',
      used: 10,
      left: 90,
      unit: 'pct',
      resetsAt: null,
      source: 'live',
      ageSeconds: 5,
    },
  ];
}

function cbState(entries, installed) {
  const providers = {};
  Object.keys(entries).forEach(function (id) {
    providers[id] = { at: '2026-12-02T07:25:30Z', entry: entries[id] };
  });
  return { installed: installed !== false, at: '2026-12-02T07:25:30Z', providers: providers };
}

const BASE = {
  nowMs: NOW,
  quotaRows: quotaRows(),
  keysmithSources: [
    { id: 'tokenrouter', kind: 'http', disabled: false, hasKey: true },
    { id: 'tokenrouter-2', kind: 'http', disabled: false, hasKey: true },
    { id: 'groq', kind: 'http', disabled: true, hasKey: true },
    { id: 'mistral', kind: 'http', disabled: true, hasKey: false },
    { id: 'cloudflare', kind: 'http', disabled: false, hasKey: true },
    { id: 'kilo-gateway', kind: 'http', disabled: false, hasKey: true },
  ],
  kiro: {
    accounts: ['kiro-one', 'acct-two'],
    keys: [
      { account: 'kiro-one', present: true },
      { account: 'acct-two', present: false },
    ],
  },
  snapshot: false,
};

// ---- each reader parses a fixture into the same row shape ----------------------------------------------

test('codexbar reader: windows, extra windows and cost become rows of the common shape; duplicates drop', function () {
  const ctx = makeCtx();
  const kiro = panel.parseCodexbar(fixture('kiro.json')[0], 'kiro', '2026-12-02T07:25:30Z', NOW, ctx, 'kiro-cli');
  kiro.forEach(assertShape);
  const credits = kiro.find((r) => r.pool === 'Credits');
  assert.strictEqual(credits.used, 2.12);
  assert.strictEqual(credits.left, 97.88);
  assert.strictEqual(credits.source, 'codexbar');
  assert.strictEqual(credits.account, 'kiro-cli');
  assert.strictEqual(credits.resetsAt, '2027-01-01T00:00:00.000Z');
  assert.strictEqual(credits.ageSeconds, 275); // from usage.updatedAt
  const cost = kiro.find((r) => r.unit === 'usd');
  assert.deepStrictEqual([cost.pool, cost.used, cost.left], ['cost (Overage)', 0, 100]);

  const agy = panel.parseCodexbar(fixture('antigravity.json')[0], 'antigravity', null, NOW, ctx);
  agy.forEach(assertShape);
  assert.deepStrictEqual(
    agy.map((r) => r.pool),
    ['Gemini Models', 'Claude and GPT', 'Gemini weekly', 'Claude/GPT weekly'],
    'the "Gemini 5-hour" extra window repeats the primary one and is dropped',
  );
  assert.strictEqual(agy.find((r) => r.pool === 'Claude/GPT weekly').state, 'out');
  assert.strictEqual(agy.find((r) => r.pool === 'Claude and GPT').state, 'ok');
});

test('codexbar reader: an error becomes one row with the reason; a window reset since the reading keeps no number', function () {
  const ctx = makeCtx();
  const err = panel.parseCodexbar(fixture('error-not-logged-in.json')[0], 'gemini', null, NOW, ctx);
  assert.strictEqual(err.length, 1);
  assertShape(err[0]);
  assert.match(err[0].reason, /^codexbar: Not logged in to Gemini/);
  const later = Date.parse('2026-12-02T09:00:00Z');
  const agy = panel.parseCodexbar(fixture('antigravity.json')[0], 'antigravity', null, later, ctx);
  const gem = agy.find((r) => r.pool === 'Gemini Models');
  assert.strictEqual(gem.used, null);
  assert.match(gem.reason, /reset at 2026-12-02T08:32:36.000Z/);
});

test('keyflip and keysmith readers: quota rows and x-ratelimit headers parse into the same shape', async function () {
  const ctx = makeCtx();
  const dir = path.join(ctx.home, '.polyctl', 'keysmith');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'ratelimits.json'),
    JSON.stringify({
      tokenrouter: {
        source: 'tokenrouter',
        captured_at: '2026-12-02T07:20:00Z',
        limit_requests: 200,
        remaining_requests: 50,
        reset_requests: '1h0m0s',
      },
    }),
  );
  const p = await panel.collect(ctx, Object.assign({}, BASE, { codexbar: cbState({}, false) }));
  p.rows.forEach(assertShape);
  const tr = p.rows.filter((r) => r.provider === 'tokenrouter');
  const req = tr.find((r) => r.account === 'tokenrouter');
  assert.deepStrictEqual(
    [req.pool, req.used, req.left, req.source, req.ageSeconds],
    ['requests', 75, 25, 'keysmith', 600],
  );
  assert.strictEqual(req.resetsAt, '2026-12-02T08:20:00.000Z');
  assert.match(tr.find((r) => r.account === 'tokenrouter-2').reason, /keysmith holds the key/);
  const claude = p.rows.filter((r) => r.provider === 'claude');
  assert.deepStrictEqual(
    claude.map((r) => r.account),
    ['acct-one', 'acct-two', 'acct-three'],
  );
  assert.strictEqual(claude[1].state, 'out');
  assert.strictEqual(p.rows.find((r) => r.provider === 'codex').state, 'near');
  const api = p.rows.find((r) => r.provider === 'api');
  assert.deepStrictEqual([api.unit, api.used, api.left, api.state], ['credits', 1200, 3800, 'ok']);
  assert.ok(
    p.rows.find((r) => r.provider === 'keysmith' && r.pool === 'requests'),
    'EVREN keeps its row',
  );
});

// ---- every provider of the item: a reading or the exact reason -----------------------------------------

test('panel: every provider of the item has a row, each with a reading or a reason; never a guess', async function () {
  const ctx = makeCtx();
  const p = await panel.collect(ctx, Object.assign({}, BASE, { codexbar: cbState({}, false) }));
  panel.PROVIDERS.forEach(function (prov) {
    const rows = p.rows.filter((r) => r.provider === prov.id);
    assert.ok(rows.length, prov.id + ' has a row');
    rows.forEach(assertShape);
  });
  // Kiro: the IDE reading, both accounts and both API keys
  const kiro = p.rows.filter((r) => r.provider === 'kiro');
  assert.deepStrictEqual(
    kiro.map((r) => r.account),
    ['kiro-ide', 'kiro-cli', 'kiro-one', 'acct-two', 'api-key:kiro-one', 'api-key:acct-two'],
  );
  assert.match(kiro.find((r) => r.account === 'api-key:acct-two').reason, /^no key/);
  assert.match(p.rows.find((r) => r.provider === 'mistral').reason, /^no key: keysmith source mistral has no key set/);
  assert.match(
    p.rows.find((r) => r.provider === 'groq').reason,
    /^disabled in keysmith; keysmith holds the key, but keyflip does not read keysmith keys/,
  );
  assert.match(p.rows.find((r) => r.provider === 'openrouter').reason, /no key: keysmith holds no OpenRouter source/);
  // one summary line per provider, in panel order
  assert.deepStrictEqual(
    p.providers.map((x) => x.id).slice(0, panel.PROVIDERS.length),
    panel.PROVIDERS.map((x) => x.id),
  );
  assert.strictEqual(p.providers.find((x) => x.id === 'claude').critical.account, 'acct-two');
});

test('panel: with CodexBar absent its providers say "codexbar not installed" and nothing crashes', async function () {
  const ctx = makeCtx();
  const p = await panel.collect(
    ctx,
    Object.assign({}, BASE, { codexbarPath: null, env: { PATH: '' }, live: true, quotaRows: quotaRows() }),
  );
  ['gemini', 'qoder', 'cursor', 'copilot', 'opencode'].forEach(function (id) {
    const r = p.rows.find((x) => x.provider === id);
    assert.strictEqual(r.used, null);
    assert.match(r.reason, /codexbar not installed/, id);
  });
  assert.match(
    p.rows.find((x) => x.provider === 'kiro' && x.account === 'kiro-cli').reason,
    /codexbar reader is off for kiro: CodexBar would run the kiro login keyflip manages/,
  );
  assert.strictEqual(p.codexbar.installed, false);
  assert.ok(!fs.existsSync(path.join(ctx.configDir, panel.CACHE_FILE)), 'nothing is cached without CodexBar');
});

test('panel: with CodexBar present its providers come back with source "codexbar"; the cache serves the next read', async function () {
  const ctx = makeCtx();
  const asked = [];
  const runCodexbar = function (bin, id) {
    asked.push(bin + ' ' + id);
    if (id === 'kiro') return { stdout: JSON.stringify(fixture('kiro.json')) };
    if (id === 'cursor')
      return {
        stdout: JSON.stringify([
          {
            provider: 'cursor',
            usage: { primary: { usedPercent: 81, windowMinutes: 43200, resetsAt: '2026-12-20T00:00:00Z' } },
          },
        ]),
      };
    if (id === 'copilot') return { error: 'timed out' };
    return { stdout: JSON.stringify(fixture('error-not-logged-in.json')).replace(/gemini/g, id) };
  };
  const live = await panel.collect(
    ctx,
    Object.assign({}, BASE, {
      live: true,
      codexbarPath: '/fake/codexbar',
      runCodexbar: runCodexbar,
      quotaRows: quotaRows(),
    }),
  );
  assert.deepStrictEqual(
    asked,
    panel.DEFAULT_CODEXBAR.map((id) => '/fake/codexbar ' + id),
    'one call per enabled provider; never Claude or Codex',
  );
  const cur = live.rows.find((r) => r.provider === 'cursor');
  assert.deepStrictEqual([cur.used, cur.source, cur.state, cur.pool], [81, 'codexbar', 'near', 'monthly']);
  assert.ok(asked.indexOf('/fake/codexbar kiro') === -1, 'Kiro is not handed to CodexBar by default');
  assert.match(live.rows.find((r) => r.provider === 'kiro' && r.account === 'kiro-cli').reason, /reader is off/);
  assert.match(live.rows.find((r) => r.provider === 'copilot').reason, /codexbar: timed out/);
  const cache = path.join(ctx.configDir, panel.CACHE_FILE);
  assert.strictEqual(fs.statSync(cache).mode & 0o777, 0o600);
  assert.ok(!/@example\.test/.test(fs.readFileSync(cache, 'utf8')), 'the cache keeps no identity');

  // A cached read runs nothing and returns the same CodexBar rows.
  const cached = await panel.collect(
    ctx,
    Object.assign({}, BASE, {
      codexbarPath: '/fake/codexbar',
      runCodexbar: () => assert.fail('a cached read must not run CodexBar'),
      quotaRows: quotaRows(),
    }),
  );
  assert.strictEqual(cached.rows.find((r) => r.provider === 'cursor').used, 81);
});

test('panel: Kiro through CodexBar when the owner adds it: the kiro-cli row comes back with source "codexbar"', async function () {
  const ctx = makeCtx();
  const p = await panel.collect(
    ctx,
    Object.assign({}, BASE, {
      live: true,
      codexbarPath: '/fake/codexbar',
      codexbarProviders: ['kiro'],
      runCodexbar: (b, id) => ({ stdout: id === 'kiro' ? JSON.stringify(fixture('kiro.json')) : '[]' }),
      quotaRows: quotaRows(),
    }),
  );
  const r = p.rows.find((x) => x.provider === 'kiro' && x.account === 'kiro-cli' && x.pool === 'Credits');
  assert.deepStrictEqual([r.used, r.source], [2.12, 'codexbar']);
});

test('keysmith reader: a window that reset after the recorded headers keeps no number', async function () {
  const ctx = makeCtx();
  const dir = path.join(ctx.home, '.polyctl', 'keysmith');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'ratelimits.json'),
    JSON.stringify({
      groq: {
        source: 'groq',
        captured_at: '2026-12-02T05:00:00Z',
        limit_requests: 30,
        remaining_requests: 0,
        reset_requests: '1m0s',
      },
    }),
  );
  const p = await panel.collect(ctx, Object.assign({}, BASE, { codexbar: cbState({}, false) }));
  const g = p.rows.find((r) => r.provider === 'groq' && r.pool === 'requests');
  assert.strictEqual(g.used, null, 'not a stale "out"');
  assert.strictEqual(g.state, 'unknown');
  assert.match(g.reason, /reset at 2026-12-02T05:01:00.000Z, after the last recorded x-ratelimit headers/);
});

test('panel: Claude, Codex and Kiro are not handed to CodexBar unless the owner says so', async function () {
  const ctx = makeCtx();
  const asked = [];
  await panel.collect(
    ctx,
    Object.assign({}, BASE, {
      live: true,
      codexbarPath: '/fake/codexbar',
      runCodexbar: (b, id) => (asked.push(id), { stdout: '[]' }),
      quotaRows: quotaRows(),
    }),
  );
  ['claude', 'codex', 'kiro'].forEach((id) => assert.ok(asked.indexOf(id) === -1, asked.join(',')));
});

// ---- no secret-shaped value ever reaches a row -----------------------------------------------------------

test('panel: no secret-shaped value or e-mail address reaches a row, whatever a reader says', async function () {
  const ctx = makeCtx();
  const leaky = {
    provider: 'cursor',
    source: 'auto',
    error: { message: 'request with ' + FAKE_KEY + ' and Bearer ' + FAKE_GH + ' failed for someone@example.test' },
  };
  const kiro = fixture('kiro.json')[0];
  kiro.usage.extraRateWindows.push({
    id: FAKE_GH,
    title: FAKE_KEY,
    window: { usedPercent: 5, resetsAt: '2027-01-01T00:00:00Z' },
  });
  const rows = quotaRows();
  rows.push({
    tool: 'cursor',
    account: 'someone@example.test',
    pool: FAKE_GH,
    used: 3,
    left: 97,
    unit: 'pct',
    resetsAt: null,
    source: 'manual',
    ageSeconds: 1,
  });
  rows.push({
    tool: 'opencode',
    account: '-',
    pool: '-',
    used: null,
    left: null,
    unit: 'pct',
    resetsAt: null,
    source: 'last-known',
    ageSeconds: null,
    reason: 'key ' + FAKE_KEY + ' refused',
  });
  const p = await panel.collect(
    ctx,
    Object.assign({}, BASE, {
      quotaRows: rows,
      codexbar: cbState({ cursor: panel.scrubEntry(leaky, ctx), kiro: panel.scrubEntry(kiro, ctx) }),
    }),
  );
  assertNoSecret(p);
  assert.ok(JSON.stringify(p).indexOf(secretscan.REDACTED) !== -1, 'the secrets were masked, not dropped silently');
  // the guard on its own
  const g = panel.guardRow({ provider: 'x', account: FAKE_GH, pool: 'p', reason: 'Bearer ' + FAKE_GH }, ctx);
  assertNoSecret(g);
  // the cache path: what CodexBar printed is scrubbed before it is written
  const live = await panel.collect(
    ctx,
    Object.assign({}, BASE, {
      live: true,
      codexbarPath: '/fake/codexbar',
      codexbarProviders: ['cursor'],
      runCodexbar: () => ({ stdout: JSON.stringify([leaky]) }),
      quotaRows: quotaRows(),
    }),
  );
  assertNoSecret(live);
  const cached = fs.readFileSync(path.join(ctx.configDir, panel.CACHE_FILE), 'utf8');
  assert.deepStrictEqual(secretscan.scanText(cached), []);
  assert.ok(!/@example\.test/.test(cached));
});

// ---- the snapshot of the last live read ------------------------------------------------------------------

test('panel: a provider without a reading now shows the last live rows, aged; a passed reset keeps no number', function () {
  const ctx = makeCtx();
  const now = [
    panel.panelRow({ provider: 'antigravity', account: 'default', pool: '-', reason: 'no saved reading' }, ctx),
    panel.panelRow(
      { provider: 'claude', account: 'a', pool: 'weekly', used: 10, unit: 'pct', source: 'last-known', ageSeconds: 5 },
      ctx,
    ),
  ];
  const snap = {
    at: new Date(NOW - 600 * 1000).toISOString(),
    rows: [
      panel.panelRow(
        {
          provider: 'antigravity',
          account: 'default',
          pool: 'gemini:5h',
          used: 3,
          unit: 'pct',
          resetsAt: new Date(NOW + 3600e3).toISOString(),
          source: 'live',
          ageSeconds: 0,
        },
        ctx,
      ),
      panel.panelRow(
        {
          provider: 'antigravity',
          account: 'default',
          pool: 'gemini:old',
          used: 50,
          unit: 'pct',
          resetsAt: new Date(NOW - 60e3).toISOString(),
          source: 'live',
          ageSeconds: 0,
        },
        ctx,
      ),
      panel.panelRow(
        { provider: 'claude', account: 'a', pool: 'weekly', used: 99, unit: 'pct', source: 'web', ageSeconds: 0 },
        ctx,
      ),
    ],
  };
  now.push(panel.panelRow({ provider: 'claude', account: 'b', pool: '5h', reason: 'no token' }, ctx));
  now.push(panel.panelRow({ provider: 'antigravity', account: 'other', pool: '-', reason: 'its own reason' }, ctx));
  snap.rows.push(
    panel.panelRow({ provider: 'claude', account: 'b', pool: 'weekly', used: 30, unit: 'pct', source: 'web' }, ctx),
  );
  const out = panel.withSnapshot(now, snap, NOW, ctx);
  assert.strictEqual(out.find((r) => r.provider === 'claude' && r.account === 'b').used, 30, 'per account');
  assert.strictEqual(
    out.find((r) => r.provider === 'antigravity' && r.account === 'other').reason,
    'its own reason',
    'other accounts keep their rows',
  );
  const agy = out.filter((r) => r.provider === 'antigravity');
  assert.deepStrictEqual([agy[0].pool, agy[0].used, agy[0].ageSeconds, agy[0].source], ['gemini:5h', 3, 600, 'live']);
  assert.strictEqual(agy[1].used, null);
  assert.match(agy[1].reason, /reset at/);
  assert.strictEqual(
    out.find((r) => r.provider === 'claude' && r.account === 'a').used,
    10,
    'an account read now keeps its reading',
  );
  const old = { at: new Date(NOW - 8 * 24 * 3600e3).toISOString(), rows: snap.rows };
  assert.strictEqual(panel.withSnapshot(now, old, NOW, ctx), now, 'a snapshot older than a week is ignored');
});

// ---- the menu-bar text -----------------------------------------------------------------------------------

test('menu bar: one line per provider with its critical pool, accounts below, pace and "needs you"; no actions', async function () {
  const ctx = makeCtx();
  const p = await panel.collect(ctx, Object.assign({}, BASE, { codexbar: cbState({ kiro: fixture('kiro.json')[0] }) }));
  const text = panel.renderXbar(p, {
    accounts: [{ account: 'acct-one', recommendation: 'take more', hoursToReset: 50 }],
    next: { account: 'acct-one', reason: 'most headroom' },
    notices: [{ text: 'Claude CLI — acct-three needs you now', fix: 'keyflip add acct-three' }],
  });
  const lines = text.split('\n');
  assert.match(lines[0], /^kf 100% \| color=#c62828$/);
  const top = lines.filter((l) => /^[●◐○◌] /.test(l));
  assert.strictEqual(top.length, p.providers.length);
  assert.ok(
    top.some((l) => /^○ Claude: 100% weekly/.test(l)),
    top.join('\n'),
  );
  assert.ok(top.some((l) => /^◐ Codex \/ ChatGPT: 85% weekly/.test(l)));
  assert.ok(lines.indexOf('--kiro-one') !== -1, 'a submenu per account');
  assert.ok(lines.some((l) => /^--acct-one: take more, reset in 50 h$/.test(l)));
  assert.ok(lines.some((l) => /^--Claude CLI — acct-three needs you now — keyflip add acct-three$/.test(l)));
  assert.ok(!/\b(bash|href|shell|terminal)=/.test(text), 'read-only: no line runs a command or opens a link');
  lines.forEach(function (l) {
    const body = l.replace(/^(--)+/, '');
    assert.ok(l === '---' || !body.startsWith('-'), 'no stray dash level: ' + l);
  });
});

// ---- the API and the MCP tool ----------------------------------------------------------------------------

function get(url) {
  return new Promise(function (resolve, reject) {
    const u = new URL(url);
    http
      .get({ hostname: u.hostname, port: u.port, path: u.pathname + u.search }, function (res) {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode, body: b, type: res.headers['content-type'] }));
      })
      .on('error', reject);
  });
}

test('keyflipd API: GET /v1/usage returns the rows, ?format=xbar the menu, GET /v1/pace the pace and notices', async function () {
  const ctx = makeCtx();
  const deps = {
    panel: (c) => panel.collect(c, Object.assign({}, BASE, { codexbar: cbState({}, false) })),
    pace: async () => ({
      accounts: [
        {
          account: 'acct-one',
          used: 40,
          hoursToReset: 50,
          burnPerHour: 0.5,
          safeRatePerHour: 1.1,
          recommendation: 'take more',
        },
      ],
      next: { account: 'acct-one', reason: 'most headroom' },
      desktop: null,
    }),
    loginNotices: () => [
      {
        key: 'claude-cli/acct-three/cli',
        account: 'acct-three',
        text: 'acct-three needs you',
        fix: 'keyflip add acct-three',
      },
    ],
  };
  const ui = await d.serveUi(ctx, { port: 0, deps: deps });
  try {
    const u = await get(ui.url + '/v1/usage');
    assert.strictEqual(u.status, 200);
    assert.match(u.type, /application\/json/);
    const j = JSON.parse(u.body);
    assert.ok(Array.isArray(j.rows) && j.rows.length > 10);
    j.rows.forEach(assertShape);
    assert.ok(j.rows.find((r) => r.provider === 'claude' && r.account === 'acct-one' && r.used === 40));
    assert.ok(Array.isArray(j.providers));
    const x = await get(ui.url + '/v1/usage?format=xbar');
    assert.strictEqual(x.status, 200);
    assert.match(x.type, /text\/plain/);
    assert.match(x.body, /^kf /);
    assert.match(x.body, /--acct-three needs you — keyflip add acct-three/);
    const pc = await get(ui.url + '/v1/pace');
    const pj = JSON.parse(pc.body);
    assert.strictEqual(pj.accounts[0].recommendation, 'take more');
    assert.strictEqual(pj.accounts[0].safeRatePerHour, 1.1);
    assert.strictEqual(pj.next.account, 'acct-one');
    assert.deepStrictEqual(
      pj.notices.map((n) => n.kind),
      ['login'],
    );
  } finally {
    await new Promise((r) => ui.server.close(r));
  }
});

test('MCP keyflip_usage_panel: read-only, from caches, filters one provider, writes nothing', async function () {
  const ctx = makeCtx();
  const tool = mcp.TOOLS.find((t) => t.name === 'keyflip_usage_panel');
  assert.ok(tool, 'the tool exists');
  assert.strictEqual(tool.annotations.readOnlyHint, true);
  const before = fs.readdirSync(ctx.configDir).sort();
  const all = await tool.run(ctx, {});
  assert.ok(Array.isArray(all.rows) && all.rows.length);
  all.rows.forEach(assertShape);
  panel.PROVIDERS.forEach((p) =>
    assert.ok(
      all.rows.find((r) => r.provider === p.id),
      p.id,
    ),
  );
  const one = await tool.run(ctx, { provider: 'kiro' });
  assert.ok(one.rows.length && one.rows.every((r) => r.provider === 'kiro'));
  assert.deepStrictEqual(fs.readdirSync(ctx.configDir).sort(), before, 'no file written');
});

test('keyflip quota --all --json: the panel, a row or reason for every provider of the item', async function () {
  const ctx = makeCtx();
  let out = null;
  await quotatable.runCli(ctx, ['--all'], { JSON_MODE: true, jsonOut: (o) => (out = o), print: () => {} });
  assert.ok(out && Array.isArray(out.rows));
  panel.PROVIDERS.forEach((p) =>
    assert.ok(
      out.rows.find((r) => r.provider === p.id),
      p.id + ' has a row',
    ),
  );
  out.rows.forEach(assertShape);
  assertNoSecret(out);
  // without --all the table is what it was
  let plain = null;
  await quotatable.runCli(ctx, [], { JSON_MODE: true, jsonOut: (o) => (plain = o), print: () => {} });
  assert.ok(plain.rows.every((r) => Object.prototype.hasOwnProperty.call(r, 'tool')));
});

test('menu-bar plugin: reads keyflipd or `quota --all --xbar`, runs no action, is executable', function () {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'menubar', 'keyflip.2m.sh');
  const src = fs.readFileSync(file, 'utf8');
  assert.ok(fs.statSync(file).mode & 0o100, 'executable');
  assert.match(src, /^#!\/bin\/sh\n/);
  assert.match(src, /http:\/\/127\.0\.0\.1:\$\{PORT\}\/v1\/usage\?format=xbar/);
  assert.match(src, /quota --all --xbar/);
  assert.ok(!/\b(switch|next|daemon stop|kill|rm )\b/.test(src.replace(/^#.*$/gm, '')), 'no account switch or kill');
  assert.ok(!/(bash|shell|href)=/.test(src), 'no clickable action in the menu');
});
