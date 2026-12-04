// FAB-2224: the keyflip agent at exhaustion, end to end, on fakes. One scenario per surface: an account hits
// its limit (a fake usage source and/or a fake limit message) and the test checks that the agent moves to the
// next account, that running jobs survive, and that the desktop app restarts only when idle. No real account,
// app, network or process of the owner's is touched: stores are in memory, fetches are stubs, the only real
// process is a throwaway `sleep` the test starts and stops by its own PID.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { makeCtx, writeClaude } from './helpers.js';
import * as autosw from '../src/autoswitch.js';
import * as core from '../src/core.js';
import * as dr from '../src/desktoprestart.js';
import * as ls from '../src/limitswitch.js';
import * as ledger from '../src/ledger.js';
import * as toolswitch from '../src/toolswitch.js';

function login(ctx, email, uid, tok, scopes) {
  writeClaude(ctx, { oauthAccount: { emailAddress: email }, userID: uid });
  ctx.store.setLive(
    JSON.stringify({
      claudeAiOauth: {
        accessToken: tok,
        expiresAt: Date.now() + 86400e3,
        scopes: scopes || ['user:inference', 'user:profile'],
      },
    }),
  );
}
// a, b, c saved; the CLI ends on `on`. scopes: 'oauth' (usage endpoint readable) or 'long' (inference-only)
function machine(t, on, kind) {
  const ctx = makeCtx({ appDataDir: true });
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  const scopes = kind === 'long' ? ['user:inference'] : undefined;
  ['a', 'b', 'c'].forEach((n, i) => {
    login(ctx, n + '@x.com', 'u' + (i + 1), 'T' + n.toUpperCase(), scopes);
    core.addCurrent(ctx);
  });
  const i = ['a', 'b', 'c'].indexOf(on);
  login(ctx, on + '@x.com', 'u' + (i + 1), 'T' + on.toUpperCase(), scopes);
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  ['a', 'b', 'c'].forEach((n) => fs.writeFileSync(path.join(ctx.configDir, 'app', n + '.json'), '{}'));
  return ctx;
}
const tokOf = (ctx) => JSON.parse(ctx.store.getLive()).claudeAiOauth.accessToken;
// the OAuth usage endpoint, by token
function oauthFetch(pctByToken) {
  return async (url, o) => {
    const tok = o.headers.Authorization.replace('Bearer ', '');
    const pct = pctByToken[tok];
    if (pct === undefined) return { ok: false, status: 401, headers: { get: () => null }, json: async () => ({}) };
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ five_hour: { utilization: pct } }),
    };
  };
}
// the endpoint that refuses an inference-only login, and the rate-limit headers one tiny call returns
const refuse = async () => ({
  ok: false,
  status: 403,
  headers: { get: () => null },
  json: async () => ({ error: { type: 'permission_error', message: 'scope' } }),
});
function headerProbe(fracByToken) {
  return async (url, o) => {
    const tok = o.headers.Authorization.replace('Bearer ', '');
    const f = fracByToken[tok];
    const h = new Map();
    if (f !== undefined) {
      h.set('anthropic-ratelimit-unified-5h-utilization', String(f));
      h.set('anthropic-ratelimit-unified-5h-reset', String(Math.floor(Date.now() / 1000) + 3600));
      h.set('anthropic-ratelimit-unified-status', f >= 1 ? 'rejected' : 'allowed');
      h.set('anthropic-ratelimit-unified-representative-claim', 'five_hour');
      h.set('anthropic-ratelimit-unified-reset', String(Math.floor(Date.now() / 1000) + 3600));
    }
    return {
      ok: f !== undefined && f < 1,
      status: f >= 1 ? 429 : 200,
      headers: h,
      json: async () => ({}),
      text: async () => '',
    };
  };
}
const baseOpts = (over) =>
  Object.assign(
    {
      threshold: 100,
      strategy: 'next-available',
      nowMs: Date.now(),
      cacheTtlMs: 0,
      resolveIdentity: false,
      limitSignal: false,
      desktop: false,
      findSession: () => null,
    },
    over,
  );
function startJob() {
  const child = spawn('sleep', ['60'], { stdio: 'ignore' });
  return child;
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('CLI (readable login): the active account at 100% -> the CLI login moves to the next account, a running job survives', async (t) => {
  const ctx = machine(t, 'a');
  const job = startJob();
  t.after(() => job.kill());
  const r = await autosw.tick(
    ctx,
    baseOpts({ fetch: oauthFetch({ TA: 100, TB: 10, TC: 30 }), performSwitch: (n) => core.performSwitch(ctx, n) }),
  );
  assert.strictEqual(r.state, 'switched');
  assert.notStrictEqual(tokOf(ctx), 'TA', 'the live CLI login is no longer the spent account');
  assert.ok(alive(job.pid), 'the running job was not touched by the switch');
});

test('CLI (inference-only login, the usage endpoint refuses it): the rate-limit headers show the limit and the agent switches', async (t) => {
  const ctx = machine(t, 'a', 'long');
  const r = await autosw.tick(
    ctx,
    baseOpts({
      fetch: refuse,
      probeFetch: headerProbe({ TA: 1, TB: 0.1, TC: 0.3 }),
      performSwitch: (n) => core.performSwitch(ctx, n),
    }),
  );
  assert.strictEqual(r.state, 'switched', JSON.stringify(r));
  assert.notStrictEqual(tokOf(ctx), 'TA');
});

test('CLI (inference-only login): below the limit nothing moves', async (t) => {
  const ctx = machine(t, 'a', 'long');
  const r = await autosw.tick(
    ctx,
    baseOpts({
      fetch: refuse,
      probeFetch: headerProbe({ TA: 0.4, TB: 0.1, TC: 0.3 }),
      performSwitch: () => assert.fail('must not switch'),
    }),
  );
  assert.notStrictEqual(r.state, 'switched');
  assert.strictEqual(tokOf(ctx), 'TA');
});

test('limit message (the in-app answer): the live login is swapped in place, the job survives, the ledger has the event', async (t) => {
  const ctx = machine(t, 'a');
  const job = startJob();
  t.after(() => job.kill());
  const r = await ls.switchInPlace(
    ctx,
    {
      account: 'a',
      text: 'Claude AI usage limit reached|' + (Math.floor(Date.now() / 1000) + 3600),
      entrypoint: 'cli',
    },
    {
      nowMs: Date.now(),
      infos: {
        a: { status: 'ok', usage: { fiveHour: { pct: 100 } } },
        b: { status: 'ok', usage: { fiveHour: { pct: 5 } } },
        c: { status: 'ok', usage: { fiveHour: { pct: 50 } } },
      },
      resets: {},
      history: [],
      jobs: [],
      desktopAccount: null,
      activeAccount: 'a',
      performSwitch: (c, n) => core.performSwitch(c, n),
    },
  );
  assert.strictEqual(r.switched, true, JSON.stringify(r));
  assert.notStrictEqual(tokOf(ctx), 'TA');
  assert.ok(alive(job.pid));
  assert.strictEqual(
    ledger.query(ctx, { kind: 'limit.switch' }).filter((e) => e.result === 'ok').length,
    1,
    'one switch event in the ledger',
  );
});

test('desktop app: at 100% a switch is requested and the app restarts only when idle', async (t) => {
  const ctx = machine(t, 'a');
  const r = await autosw.tick(
    ctx,
    baseOpts({
      desktop: undefined,
      fetch: oauthFetch({ TA: 5, TB: 100, TC: 20 }),
      desktopAccount: () => 'b',
      performSwitch: () => assert.fail('the CLI must not move'),
    }),
  );
  assert.strictEqual(r.desktop.state, 'requested');
  const log = [];
  let running = true;
  const deps = (busy) => ({
    isRunning: () => running,
    quit: () => (log.push('quit'), (running = false)),
    open: () => (log.push('open'), (running = true)),
    notify: async () => {},
    detector: {
      name: 'fake',
      check: () => (busy ? { busy: true, reason: 'a turn is streaming' } : { busy: false, reason: 'idle' }),
    },
    kinds: { account: (c, target) => (log.push('apply:' + target), { ok: true }) },
    waitMs: 30,
    pollMs: 5,
  });
  const busy = await dr.processPending(ctx, deps(true));
  assert.strictEqual(busy.state, 'deferred');
  assert.deepStrictEqual(log, [], 'busy: the app is neither quit nor switched');
  const idle = await dr.processPending(ctx, deps(false));
  assert.strictEqual(idle.state, 'restarted');
  assert.deepStrictEqual(log, ['quit', 'apply:' + r.desktop.target, 'open']);
});

// ---- the tools with their own switch path (Kiro, Codex) ----
function fakeTool(active, slugs, busy) {
  const calls = [];
  return {
    calls,
    accounts: () => slugs.map((s) => ({ slug: s })),
    active: () => active,
    busy: () => busy || [],
    switchTo: (s) => calls.push(s),
  };
}
const row = (tool, used, extra) =>
  Object.assign(
    {
      tool,
      account: 'default',
      pool: 'monthly',
      used,
      left: 100 - used,
      ageSeconds: 60,
      resetsAt: new Date(Date.now() + 86400e3).toISOString(),
      source: 'live',
    },
    extra,
  );

test('Kiro and Codex: a fresh spent reading moves each to the next saved account and logs a switch event', async (t) => {
  const ctx = makeCtx();
  const kiro = fakeTool('k1', ['k1', 'k2']);
  const codex = fakeTool('c2', ['c1', 'c2']);
  const out = await toolswitch.tick(ctx, {
    tools: ['kiro', 'codex'],
    rows: [row('kiro', 100), row('codex', 100)],
    adapters: { kiro, codex },
  });
  assert.deepStrictEqual(
    out.map((o) => [o.tool, o.state, o.to]),
    [
      ['kiro', 'switched', 'k2'],
      ['codex', 'switched', 'c1'],
    ],
  );
  assert.deepStrictEqual(kiro.calls, ['k2']);
  assert.deepStrictEqual(codex.calls, ['c1']);
});

test('Kiro: a running Kiro is never switched under its feet; no reading, an old reading or a reset window moves nothing', async (t) => {
  const ctx = makeCtx();
  const busy = fakeTool('k1', ['k1', 'k2'], ['Kiro']);
  const a = await toolswitch.tick(ctx, { tools: ['kiro'], rows: [row('kiro', 100)], adapters: { kiro: busy } });
  assert.strictEqual(a[0].state, 'deferred');
  assert.deepStrictEqual(busy.calls, []);
  const idle = fakeTool('k1', ['k1', 'k2']);
  for (const rows of [
    [],
    [row('kiro', 100, { ageSeconds: 3 * 3600 })],
    [row('kiro', 100, { resetsAt: new Date(Date.now() - 1000).toISOString() })],
    [row('kiro', 60)],
  ]) {
    const r = await toolswitch.tick(ctx, { tools: ['kiro'], rows, adapters: { kiro: idle } });
    assert.notStrictEqual(r[0].state, 'switched');
  }
  assert.deepStrictEqual(idle.calls, []);
});

test('Codex: when every other account is resting too, nothing moves; dry-run plans without acting', async (t) => {
  const ctx = makeCtx();
  const codex = fakeTool('c1', ['c1', 'c2']);
  const plan = await toolswitch.tick(ctx, {
    tools: ['codex'],
    dryRun: true,
    rows: [row('codex', 100)],
    adapters: { codex },
  });
  assert.strictEqual(plan[0].state, 'planned');
  assert.deepStrictEqual(codex.calls, []);
  await toolswitch.tick(ctx, { tools: ['codex'], rows: [row('codex', 100)], adapters: { codex } }); // c1 -> c2, c1 rests
  const codex2 = fakeTool('c2', ['c1', 'c2']);
  const again = await toolswitch.tick(ctx, {
    tools: ['codex'],
    rows: [row('codex', 100)],
    adapters: { codex: codex2 },
  });
  assert.strictEqual(again[0].state, 'no-target');
  assert.deepStrictEqual(codex2.calls, []);
});
