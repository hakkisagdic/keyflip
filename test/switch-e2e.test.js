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
import * as agy from '../src/antigravity.js';
import * as codex from '../src/codex.js';
import * as qoder from '../src/qoder.js';
import * as quotatable from '../src/quotatable.js';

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
  ['a', 'b', 'c'].forEach(function (n) {
    fs.writeFileSync(path.join(ctx.configDir, 'app', n + '.json'), '{"oauth:tokenCacheV2":"x"}');
    fs.writeFileSync(path.join(ctx.configDir, 'app', n + '.cookies'), 'sessionKey');
  });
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

test('Codex real adapter: toolswitch awaits async switchTo on refresh success and surfaces refusal with rollback', async (t) => {
  const ctx = makeCtx({ platform: 'darwin' });
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  ctx.codexHome = path.join(ctx.home, '.codex');
  fs.mkdirSync(ctx.codexHome, { recursive: true });
  const b64url = (o) =>
    Buffer.from(JSON.stringify(o)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const makeAuth = (email, refresh) => {
    const exp = Math.floor(Date.now() / 1000) + 5 * 86400;
    const id = ['e30', b64url({ email, exp }), 'sig'].join('.');
    const access = ['e30', b64url({ exp }), 'sig'].join('.');
    return {
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: null,
      tokens: { id_token: id, access_token: access, refresh_token: refresh, account_id: 'acct-' + email.split('@')[0] },
      last_refresh: '2026-01-01T00:00:00.000Z',
    };
  };
  const writeLiveAuth = (a) => fs.writeFileSync(codex.authPath(ctx), JSON.stringify(a, null, 2), { mode: 0o600 });

  writeLiveAuth(makeAuth('c1@example.com', 'FAKE-REFRESH-TS-C1'));
  codex.capture(ctx, { name: 'c1' });
  writeLiveAuth(makeAuth('c2@example.com', 'FAKE-REFRESH-TS-C2'));
  codex.capture(ctx, { name: 'c2' });
  writeLiveAuth(makeAuth('c1@example.com', 'FAKE-REFRESH-TS-C1'));

  // 1. Refused refresh on target c2 -> toolswitch reports error and live file stays c1 byte-for-byte
  const c1Raw = fs.readFileSync(codex.authPath(ctx));
  const failOut = await toolswitch.tick(ctx, {
    tools: ['codex'],
    rows: [row('codex', 100)],
    codex: {
      running: [],
      fetch: async () => ({
        ok: false,
        status: 401,
        json: async () => ({ error: 'invalid_grant', error_description: 'revoked' }),
      }),
    },
  });
  assert.strictEqual(failOut[0].state, 'error');
  assert.match(failOut[0].reason, /new sign-in/i);
  assert.strictEqual(Buffer.compare(fs.readFileSync(codex.authPath(ctx)), c1Raw), 0);

  // the refused login is no target any more: no write and no request on the next ticks, until it is captured again
  let asked = 0;
  const nextOut = await toolswitch.tick(ctx, {
    tools: ['codex'],
    rows: [row('codex', 100)],
    codex: { running: [], fetch: async () => (asked++, { ok: false, status: 401, json: async () => ({}) }) },
  });
  assert.deepStrictEqual([nextOut[0].state, asked], ['no-target', 0]);
  assert.match(nextOut[0].reason, /new sign-in/);
  writeLiveAuth(makeAuth('c2@example.com', 'FAKE-REFRESH-TS-C2-SIGNED-IN'));
  codex.capture(ctx, { name: 'c2' });
  writeLiveAuth(makeAuth('c1@example.com', 'FAKE-REFRESH-TS-C1'));

  // 2. Refresh succeeds -> toolswitch awaits switchTo and writes rotated token to live and capture
  const nextAccess = ['e30', b64url({ exp: Math.floor(Date.now() / 1000) + 10 * 86400 }), 'sig'].join('.');
  const okOut = await toolswitch.tick(ctx, {
    tools: ['codex'],
    rows: [row('codex', 100)],
    codex: {
      running: [],
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ access_token: nextAccess, refresh_token: 'FAKE-REFRESH-TS-C2-NEW' }),
      }),
    },
  });
  assert.deepStrictEqual([okOut[0].state, okOut[0].from, okOut[0].to], ['switched', 'c1', 'c2']);
  assert.strictEqual(
    JSON.parse(fs.readFileSync(codex.authPath(ctx), 'utf8')).tokens.refresh_token,
    'FAKE-REFRESH-TS-C2-NEW',
  );
});

// ---- FAB-2262: Antigravity (agy) and the Qoder slot ----
const agyBlob = (email) =>
  'go-keyring-base64:' +
  Buffer.from(
    JSON.stringify({ token: { access_token: 'AT-' + email, refresh_token: 'RT-' + email }, id_token_email: email }),
  ).toString('base64');
function agyMachine(t, gemUsed) {
  const ctx = makeCtx();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  const st = { cur: agyBlob('a@x.com'), running: false, usageAs: [] };
  const keychain = {
    read: async () => ({ found: true, token: st.cur }),
    write: async (v) => ((st.cur = v), true),
    remove: async () => ((st.cur = null), true),
  };
  // fake agy: answers /usage for whoever the keychain says is signed in; pgrep answers "running" on demand
  const runner = async (cmd, args) => {
    if (cmd === 'pgrep') return { code: st.running ? 0 : 1, stdout: '', stderr: '' };
    const who = agy.decodeBlob(st.cur).email;
    st.usageAs.push(who);
    const used = gemUsed[who];
    const g = (u) => ({ remaining_fraction: 1 - u, reset_time: new Date(Date.now() + 86400e3).toISOString() });
    return {
      code: 0,
      stderr: '',
      stdout: JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  Object.assign({ id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly' }, g(used)),
                ],
              },
              {
                name: 'Claude and GPT models',
                buckets: [Object.assign({ id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly' }, g(1))],
              },
            ],
          },
        },
      }),
    };
  };
  return { ctx, st, keychain, runner };
}

test('agy: every saved Google account is a row; the active Gemini pool at 100% moves agy to the next account, read back; a running agy waits', async (t) => {
  const m = agyMachine(t, { 'a@x.com': 1, 'b@x.com': 0.2 });
  await agy.capture(m.ctx, 'a', { keychain: m.keychain });
  m.st.cur = agyBlob('b@x.com');
  await agy.capture(m.ctx, 'b', { keychain: m.keychain });
  m.st.cur = agyBlob('a@x.com');
  const agyOpts = { keychain: m.keychain, runner: m.runner };
  // a reading for each account (agy reads whoever is signed in, so b is read while it is the live one)
  await agyusageRead(m, 'b@x.com');
  await agyusageRead(m, 'a@x.com');
  const rows = (await quotatable.buildRows(m.ctx, { live: false })).filter(
    (r) => r.tool === 'antigravity' && r.pool === 'gemini',
  );
  assert.deepStrictEqual(rows.map((r) => [r.account, r.used]).sort(), [
    ['a', 100],
    ['b', 20],
  ]);
  // the other account's spent reading alone never moves anything
  const none = await toolswitch.tick(m.ctx, {
    tools: ['agy'],
    rows: rows.map((r) =>
      r.account === 'a' ? Object.assign({}, r, { used: 30 }) : Object.assign({}, r, { used: 100 }),
    ),
    agy: agyOpts,
  });
  assert.strictEqual(none[0].state, 'ok', none[0].reason);
  // agy running: deferred, nothing written
  m.st.running = true;
  const wait = await toolswitch.tick(m.ctx, { tools: ['agy'], rows, agy: agyOpts });
  assert.strictEqual(wait[0].state, 'deferred');
  assert.strictEqual(agy.decodeBlob(m.st.cur).email, 'a@x.com');
  // idle: moves a -> b, the keychain reads back as b, the ledger has the event
  m.st.running = false;
  const out = await toolswitch.tick(m.ctx, { tools: ['agy'], rows, agy: agyOpts });
  assert.deepStrictEqual([out[0].state, out[0].from, out[0].to], ['switched', 'a', 'b']);
  assert.strictEqual(agy.decodeBlob(m.st.cur).email, 'b@x.com');
  assert.strictEqual(await agy.liveSlug(m.ctx, { keychain: m.keychain }), 'b');
  assert.strictEqual(
    ledger.query(m.ctx, { kind: 'limit.switch' }).filter((e) => e.tool === 'antigravity' && e.result === 'ok').length,
    1,
  );
});

async function agyusageRead(m, who) {
  m.st.cur = agyBlob(who);
  const u = await import('../src/agyusage.js');
  await u.readUsage(m.ctx, { runner: m.runner, keychain: m.keychain, includeCredits: false });
}

test('agy: the Claude and GPT pool alone never moves the account; when the other account is spent too nothing moves; an unsaved login moves nothing', async (t) => {
  const m = agyMachine(t, { 'a@x.com': 1, 'b@x.com': 1 });
  await agy.capture(m.ctx, 'a', { keychain: m.keychain });
  m.st.cur = agyBlob('b@x.com');
  await agy.capture(m.ctx, 'b', { keychain: m.keychain });
  await agyusageRead(m, 'b@x.com'); // b is spent and has not reset
  m.st.cur = agyBlob('a@x.com');
  const agyOpts = { keychain: m.keychain, runner: m.runner };
  const base = {
    tool: 'antigravity',
    ageSeconds: 60,
    resetsAt: new Date(Date.now() + 86400e3).toISOString(),
    source: 'live',
  };
  const cg = await toolswitch.tick(m.ctx, {
    tools: ['agy'],
    rows: [
      Object.assign({ account: 'a', pool: 'gemini', used: 40 }, base),
      Object.assign({ account: 'a', pool: 'claude_gpt', used: 100 }, base),
    ],
    agy: agyOpts,
  });
  assert.strictEqual(cg[0].state, 'ok', cg[0].reason);
  const gem = await toolswitch.tick(m.ctx, {
    tools: ['agy'],
    rows: [Object.assign({ account: 'a', pool: 'gemini', used: 100 }, base)],
    agy: agyOpts,
  });
  assert.strictEqual(gem[0].state, 'no-target');
  assert.strictEqual(agy.decodeBlob(m.st.cur).email, 'a@x.com');
  m.st.cur = agyBlob('stranger@x.com');
  const un = await toolswitch.tick(m.ctx, {
    tools: ['agy'],
    rows: [Object.assign({ account: 'a', pool: 'gemini', used: 100 }, base)],
    agy: agyOpts,
  });
  assert.strictEqual(un[0].state, 'no-reading');
});

test('Qoder slot: one capture saves the account; the agent has it as a tool and, with no reading, moves nothing; a future spent reading would move it, read back', async (t) => {
  const ctx = makeCtx();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  const file = path.join(ctx.home, '.qoder-cli', 'auth.dat');
  const run = () => {
    let who = null;
    try {
      who = fs.readFileSync(file, 'utf8').trim();
    } catch {
      /* signed out */
    }
    return who
      ? { code: 0, stdout: 'Email: ' + who + '\nUser Type: pro\n', stderr: '' }
      : { code: 1, stdout: '', stderr: '' };
  };
  const login = (w) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, w));
  const d = { run, authPaths: '.qoder-cli/auth.dat', busy: () => [] };
  login('q1@x.com');
  qoder.capture(ctx, 'one', d);
  login('q2@x.com');
  qoder.capture(ctx, 'two', d);
  const none = await toolswitch.tick(ctx, { tools: ['qoder'], rows: [], qoder: d });
  assert.strictEqual(none[0].state, 'no-reading');
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'q2@x.com');
  const out = await toolswitch.tick(ctx, { tools: ['qoder'], rows: [row('qoder', 100)], qoder: d });
  assert.deepStrictEqual([out[0].state, out[0].from, out[0].to], ['switched', 'two', 'one']);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'q1@x.com');
});
