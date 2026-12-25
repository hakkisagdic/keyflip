// The pacing model, the account picker, `keyflip run --account`, the per-account config directories
// and keyflip's own supervision agent. Everything runs on fakes: no account is switched, no app is
// quit, no real job or model call is made.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as pace from '../src/pace.js';
import * as accountdir from '../src/accountdir.js';
import * as runnercli from '../src/runnercli.js';
import * as sup from '../src/kfsupervisor.js';
import * as pacecli from '../src/pacecli.js';
import * as profiles from '../src/profiles.js';
import * as ledger from '../src/ledger.js';
import * as limitswitch from '../src/limitswitch.js';

const NOW = Date.parse('2026-12-02T00:00:00Z');
const DAY = 24 * 3600 * 1000;

function blob(tag, expiresAt) {
  return JSON.stringify({
    claudeAiOauth: { accessToken: 'at-' + tag, refreshToken: 'rt-' + tag, expiresAt: expiresAt || NOW + DAY },
  });
}

function seed(names) {
  const ctx = makeCtx();
  names.forEach(function (n) {
    profiles.write(ctx.configDir, { name: n, oauthAccount: { emailAddress: n + '@example.test' } });
    ctx.store.setProfile(n, blob(n));
  });
  return ctx;
}

function info(weeklyPct, resetMs, fiveHourPct) {
  if (weeklyPct === null) return { status: 'unsupported', usage: null };
  const u = { sevenDay: { pct: weeklyPct, resetsAt: new Date(resetMs).toISOString() } };
  if (typeof fiveHourPct === 'number')
    u.fiveHour = { pct: fiveHourPct, resetsAt: new Date(NOW + 3 * 3600 * 1000).toISOString() };
  return { status: 'ok', usage: u };
}

// The acceptance fixture: 5 %, 96 % and unknown; resets in 2.5 d, 4.5 d and 6 d.
function acceptanceDeps(extra) {
  return Object.assign(
    {
      nowMs: NOW,
      infos: {
        low: info(5, NOW + 2.5 * DAY),
        high: info(96, NOW + 4.5 * DAY),
        dark: info(null),
      },
      resets: { dark: { resetsAt: new Date(NOW + 6 * DAY).toISOString(), source: 'web' } },
      history: [],
      jobs: [],
      desktopAccount: null,
    },
    extra || {},
  );
}

test('pace: 5 %, 96 % and unknown -> work goes on the 5 % account first and the 96 % one rests', async function () {
  const ctx = seed(['low', 'high', 'dark']);
  const p = await pace.pace(ctx, acceptanceDeps());
  const by = {};
  p.accounts.forEach(function (r) {
    by[r.account] = r;
  });
  assert.strictEqual(p.accounts[0].account, 'low', 'the 5 % account ranks first');
  assert.strictEqual(by.low.recommendation, 'take more');
  assert.strictEqual(by.high.recommendation, 'rest');
  assert.match(by.high.reason, /reserve/);
  assert.strictEqual(by.dark.recommendation, 'unknown');
  assert.strictEqual(by.dark.used, null, 'an unknown account is never shown with a guessed reading');
  assert.strictEqual(p.next.account, 'low');
  assert.strictEqual(by.low.hoursToReset, 60);
  assert.strictEqual(by.low.left, 95);
  assert.strictEqual(by.low.safeRatePerHour, 1.5); // (95 - 5 reserve) / 60 h
  // every field the item names is in the JSON row
  ['used', 'left', 'hoursToReset', 'burnPerHour', 'safeRatePerHour', 'recommendation'].forEach(function (k) {
    assert.ok(k in by.low, k);
  });
});

test('pace: the burn rate comes from the usage history; a short history gives no rate, never a guess', function () {
  const samples = [
    { at: new Date(NOW - 10 * 3600 * 1000).toISOString(), account: 'a', sevenDay: 10 },
    { at: new Date(NOW - 5 * 3600 * 1000).toISOString(), account: 'a', sevenDay: 20 },
    { at: new Date(NOW - 4 * 3600 * 1000).toISOString(), account: 'a', sevenDay: 2 }, // a reset, not negative burn
    { at: new Date(NOW).toISOString(), account: 'a', sevenDay: 12 },
    { at: new Date(NOW - 1000).toISOString(), account: 'b', sevenDay: 50 },
  ];
  const r = pace.burnRates(samples, NOW, 24);
  assert.strictEqual(r.a, 2); // (10 + 10) / 10 h
  assert.ok(!('b' in r));
});

test('pace: a fast burn that runs out before the reset says slow down; the 5 h pool at the stop rests', function () {
  const s = pace.DEFAULTS;
  const slow = pace.paceOne(
    { account: 'a', runnable: true, used: 50, resetsAt: new Date(NOW + 2 * DAY).toISOString() },
    { nowMs: NOW, burnPerHour: 2 },
    s,
  );
  assert.strictEqual(slow.recommendation, 'slow down');
  assert.ok(slow.headroom < 0);
  const fh = pace.paceOne(
    { account: 'b', runnable: true, used: 10, fiveHour: 99, resetsAt: new Date(NOW + 2 * DAY).toISOString() },
    { nowMs: NOW },
    s,
  );
  assert.strictEqual(fh.recommendation, 'rest');
  assert.match(fh.reason, /5 h pool/);
  // a model pool (weekly:fable) is tracked apart from the all-models pool
  const model = pace.paceOne(
    {
      account: 'c',
      runnable: true,
      used: 10,
      resetsAt: new Date(NOW + 2 * DAY).toISOString(),
      pools: [{ pool: 'weekly:fable', used: 99 }],
    },
    { nowMs: NOW, model: 'fable' },
    s,
  );
  assert.strictEqual(model.recommendation, 'rest');
  const other = pace.paceOne(
    {
      account: 'c',
      runnable: true,
      used: 10,
      resetsAt: new Date(NOW + 2 * DAY).toISOString(),
      pools: [{ pool: 'weekly:fable', used: 99 }],
    },
    { nowMs: NOW },
    s,
  );
  assert.notStrictEqual(other.recommendation, 'rest');
});

test('pick: concurrent starts are spread, an account takes no more than its safe rate, rest takes none', async function () {
  const ctx = seed(['a', 'b', 'c']);
  const deps = {
    nowMs: NOW,
    infos: { a: info(10, NOW + 3 * DAY), b: info(20, NOW + 3 * DAY), c: info(99, NOW + 1 * DAY) },
    resets: {},
    history: [],
    jobs: [],
    desktopAccount: null,
  };
  // two starts in the same instant: the pick lock and the reservation keep them apart
  const both = await Promise.all([pace.reserve(ctx, deps), pace.reserve(ctx, deps)]);
  const picked = both.map((r) => r.account).sort();
  assert.deepStrictEqual(picked, ['a', 'b']);
  // a third start: a and b are at their safe rate (one job each), c rests -> nobody
  const third = await pace.reserve(ctx, deps);
  assert.strictEqual(third.account, null);
  assert.match(third.reason, /c: rest/);
  // the runner's own records count too, after the reservation is released to a job id
  await pace.release(ctx, both[0].token, 'j-1');
  const st = pace.readState(ctx);
  assert.strictEqual(st.starts.filter((x) => !x.jobId).length, 1);
});

test('pick: an account with room for several jobs takes them; a rate-limited one is paced; a spent one rests', async function () {
  const s = Object.assign({}, pace.DEFAULTS);
  const rows = pace.compute(
    [
      { account: 'big', runnable: true, used: 0, resetsAt: new Date(NOW + 10 * 3600 * 1000).toISOString() },
      { account: 'r', runnable: true, used: 0, resetsAt: new Date(NOW + 10 * 3600 * 1000).toISOString() },
    ],
    { nowMs: NOW, settings: s, state: { spent: {}, rate: {}, starts: [] } },
  );
  // (100 - 5) / 10 h = 9.5 %/h -> 4 jobs at 2 %/h each; the less loaded one takes the next job
  assert.strictEqual(pace.pick(rows, { big: 3, r: 1 }, { settings: s, nowMs: NOW }).account, 'r');
  assert.strictEqual(pace.pick(rows, { big: 3, r: 4 }, { settings: s, nowMs: NOW }).account, 'big');
  assert.strictEqual(pace.pick(rows, { big: 4, r: 4 }, { settings: s, nowMs: NOW }).account, null);
  assert.strictEqual(
    pace.pick(rows, { r: 0 }, { settings: s, nowMs: NOW, state: { rate: { r: { untilMs: NOW + 60000 } } } }).account,
    'big',
  );
  const ctx = seed(['r']);
  await pace.noteLimit(ctx, 'r', 'quota', { nowMs: NOW, untilMs: NOW + DAY });
  const st = pace.readState(ctx);
  const rows2 = pace.compute(
    [{ account: 'r', runnable: true, used: 10, resetsAt: new Date(NOW + DAY).toISOString() }],
    {
      nowMs: NOW,
      settings: s,
      state: st,
    },
  );
  assert.strictEqual(rows2[0].recommendation, 'rest');
  assert.strictEqual(pace.pick(rows2, {}, { settings: s, nowMs: NOW, state: st }).account, null);
});

test('classify429: a spent pool and a per-minute rate limit are told apart', function () {
  assert.strictEqual(pace.classify429('Claude AI usage limit reached|1764900000'), 'quota');
  assert.strictEqual(pace.classify429('You have hit your weekly limit · resets Dec 6 at 7am'), 'quota');
  assert.strictEqual(
    pace.classify429('API Error: 429 {"type":"rate_limit_error","message":"Too many requests"}'),
    'rate',
  );
  assert.strictEqual(pace.classify429('all good'), null);
});

test('desktop: the app is only recommended to move, off a resting account to the best one', function () {
  const rows = [
    { account: 'a', recommendation: 'take more', reason: 'x' },
    { account: 'b', recommendation: 'rest', reason: 'weekly pool at 100%' },
  ];
  const d = pace.desktopAdvice(rows, 'b');
  assert.strictEqual(d.action, 'move');
  assert.strictEqual(d.to, 'a');
  assert.strictEqual(pace.desktopAdvice(rows, 'a').action, 'stay');
});

test('run --account auto: the job runs in the chosen account own config directory, nothing is switched', async function () {
  const ctx = seed(['low', 'high', 'dark']);
  const live = ctx.store.getLive ? ctx.store.getLive() : null;
  const seen = [];
  const fakeSubmit = async function (c, spec) {
    seen.push(spec);
    return {
      id: 'j-20261202-000000-abcdef',
      state: 'running',
      pid: 1,
      pgid: 1,
      log: '/dev/null',
      account: spec.account,
    };
  };
  // Group B: whole FAKE literal (env var is stripped by name, not secret shape)
  const env = { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-FAKE-0000', CLAUDE_CODE_OAUTH_TOKEN: 'x' };
  const r = await runnercli.startOnAccount(ctx, { account: 'auto' }, ['claude', '-p', 'say ok'], {
    submit: fakeSubmit,
    pace: acceptanceDeps(),
    env: env,
  });
  assert.strictEqual(r.account, 'low');
  const spec = seen[0];
  const dir = accountdir.dirOf(ctx, 'low');
  assert.strictEqual(dir, path.join(ctx.configDir, 'accounts', 'low', 'claude'));
  assert.strictEqual(spec.env.CLAUDE_CONFIG_DIR, dir);
  assert.strictEqual(spec.accountDir, dir);
  assert.strictEqual(spec.account, 'low');
  assert.strictEqual(spec.env.KEYFLIP_ACCOUNT, 'low');
  assert.ok(!('ANTHROPIC_API_KEY' in spec.env), 'an API key in the caller env must not override the account login');
  assert.ok(!('CLAUDE_CODE_OAUTH_TOKEN' in spec.env));
  assert.match(spec.owner, /^claude:/);
  assert.strictEqual(fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8'), blob('low'));
  if (process.platform !== 'win32')
    assert.strictEqual(fs.statSync(path.join(dir, '.credentials.json')).mode & 0o777, 0o600);
  assert.strictEqual(ctx.store.getLive ? ctx.store.getLive() : null, live, 'the live login is untouched');
  // the reservation now points at the job, so it no longer counts on its own
  assert.ok(pace.readState(ctx).starts.every((x) => x.jobId));
  // a named account that rests is refused (unless --force)
  await assert.rejects(
    runnercli.startOnAccount(ctx, { account: 'high' }, ['true'], { submit: fakeSubmit, pace: acceptanceDeps() }),
    /resting/,
  );
  await runnercli.startOnAccount(ctx, { account: 'high', force: true }, ['true'], {
    submit: fakeSubmit,
    pace: acceptanceDeps(),
  });
  assert.strictEqual(seen[1].env.CLAUDE_CONFIG_DIR, accountdir.dirOf(ctx, 'high'));
  // a failed start drops its reservation
  await assert.rejects(
    runnercli.startOnAccount(ctx, { account: 'auto' }, ['true'], {
      submit: async function () {
        throw new Error('runner down');
      },
      pace: acceptanceDeps(),
    }),
    /runner down/,
  );
  assert.ok(pace.readState(ctx).starts.every((x) => x.jobId));
});

test('run --account is a runner call (not the parallel session of an account named like a flag)', function () {
  assert.strictEqual(runnercli.isRunnerInvocation(['--account', 'auto', '--', 'claude', '-p', 'x']), true);
  assert.strictEqual(runnercli.isRunnerInvocation(['--account=auto', '--', 'x']), true);
  assert.strictEqual(runnercli.isRunnerInvocation(['work']), false);
});

test('account directories: the newer login wins, and it is written back only to the same account', function () {
  const ctx = seed(['a', 'b']);
  const dirA = accountdir.prepare(ctx, 'a').dir;
  accountdir.prepare(ctx, 'b');
  // Claude renewed a inside its directory
  const renewed = blob('a2', NOW + 3 * DAY);
  fs.writeFileSync(path.join(dirA, '.credentials.json'), renewed, { mode: 0o600 });
  assert.strictEqual(accountdir.syncBack(ctx, 'a').result, 'saved');
  assert.strictEqual(ctx.store.getProfile('a'), renewed);
  assert.strictEqual(ctx.store.getProfile('b'), blob('b'), 'another account is never written');
  // a directory with an older copy than the saved login gets the saved one, never the reverse
  const newer = blob('a3', NOW + 5 * DAY);
  ctx.store.setProfile('a', newer);
  assert.strictEqual(accountdir.syncBack(ctx, 'a').result, 'saved-is-newer');
  assert.strictEqual(accountdir.prepare(ctx, 'a').wrote, true);
  assert.strictEqual(fs.readFileSync(path.join(dirA, '.credentials.json'), 'utf8'), newer);
  const all = accountdir.syncAll(ctx);
  assert.deepStrictEqual(
    all.map((x) => x.account),
    ['a', 'b'],
  );
});

test('agent: the loop still renews and reads when the model cannot be reached', async function () {
  const ctx = seed(['low', 'high', 'dark']);
  let renewed = 0;
  let synced = 0;
  const deps = {
    nowMs: NOW,
    tools: async () => [], // the real adapters would ask kiro-cli who is signed in
    health: async function () {
      return { rows: [{ status: 'ok' }, { status: 'needs-human' }], notices: [] };
    },
    renew: async function () {
      renewed++;
      return { renewals: [{ kind: 'login-renewal', account: 'low' }] };
    },
    syncBack: function () {
      synced++;
      return [];
    },
    syncForward: function () {
      return [];
    },
    jobs: async function () {
      return [];
    },
    pace: async function (c) {
      return pace.pace(c, acceptanceDeps());
    },
    useModel: true,
    ask: async function () {
      throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8787'), { code: 'ECONNREFUSED' });
    },
  };
  // the model step throws: the tick still finishes every deterministic step
  const wrapped = Object.assign({}, deps, {
    ask: async function (c, t) {
      try {
        return await deps.ask(c, t);
      } catch (e) {
        return { ok: false, reason: e.message };
      }
    },
  });
  const r = await sup.loop(ctx, { once: true, tick: wrapped });
  assert.strictEqual(r.ticks, 1);
  assert.strictEqual(renewed, 1);
  assert.strictEqual(synced, 1);
  const st = sup.readState(ctx);
  assert.strictEqual(st.steps.renew, 'ok');
  assert.strictEqual(st.steps.pace, 'ok');
  assert.match(st.steps.model, /^unreachable: connect ECONNREFUSED/);
  assert.strictEqual(st.renewals, 1);
  assert.strictEqual(st.next.account, 'low');
  assert.deepStrictEqual(st.health, { rows: 2, needsHuman: 1, notices: 0 });
  const ev = ledger.query(ctx, { kind: 'agent.tick' });
  assert.strictEqual(ev.length, 1);
  assert.strictEqual(ev[0].result, 'partial');
  // an answer: the ledger line names the profile whose key paid (FAB-3189)
  const paid = { ok: true, text: 'x', model: 'small', via: 'claude-api', provider: 'second-api' };
  await sup.tick(ctx, Object.assign({}, deps, { ask: async () => paid }));
  assert.match(ledger.query(ctx, { kind: 'agent.tick' }).pop().reason, /; model: second-api small/);
  renewed = 1;
  // the real model path with nothing configured: a reason, and still no throw
  const t2 = await sup.tick(ctx, Object.assign({}, deps, { ask: undefined }));
  assert.strictEqual(renewed, 2);
  assert.match(t2.steps.model, /^unreachable: keysmith: no provider profile 'keysmith-agent'/);
  // a failing renewal does not stop the readings
  const t3 = await sup.tick(
    ctx,
    Object.assign({}, deps, {
      renew: async function () {
        throw new Error('keychain busy');
      },
      useModel: false,
    }),
  );
  assert.match(t3.steps.renew, /^failed: keychain busy/);
  assert.strictEqual(t3.steps.pace, 'ok');
  assert.strictEqual(t3.steps.model, 'off');
});

test('agent: the model never runs on a subscription login', async function () {
  const ctx = seed([]);
  fs.mkdirSync(path.join(ctx.configDir, 'providers'), { recursive: true });
  fs.writeFileSync(
    path.join(ctx.configDir, 'providers', 'keysmith-agent.json'),
    JSON.stringify({ name: 'keysmith-agent', baseUrl: 'http://127.0.0.1:8787' }),
  );
  // Group B: whole FAKE literal (only the sk-ant-oat prefix is checked)
  ctx.store.setProfile('provider__keysmith-agent', 'sk-ant-oat-FAKE');
  const ep = await sup.modelEndpoint(ctx);
  assert.strictEqual(ep.ok, false);
  assert.match(ep.reason, /subscription OAuth token/);
  // a keysmith key is used, through the OpenAI-compatible route, with the configured alias
  ctx.store.setProfile('provider__keysmith-agent', 'ks-test-key');
  let sent = null;
  const a = await sup.askModel(ctx, 'table', {
    post: async function (url, body, headers) {
      sent = { url: url, body: body, headers: headers };
      return { choices: [{ message: { content: 'put new work on low' } }] };
    },
  });
  assert.strictEqual(a.ok, true);
  assert.strictEqual(a.text, 'put new work on low');
  assert.strictEqual(sent.url, 'http://127.0.0.1:8787/v1/chat/completions');
  assert.strictEqual(sent.body.model, 'cheap');
  assert.strictEqual(sent.headers.authorization, 'Bearer ks-test-key');
});

test('agent: a job that ended on a spent-quota 429 rests its account for the next pick', async function () {
  const ctx = seed(['a']);
  const log = path.join(ctx.home, 'job.log');
  fs.writeFileSync(log, 'working...\nClaude AI usage limit reached|1764900000\n');
  const r = await sup.scanEndedJobs(
    ctx,
    {},
    [{ id: 'j-1', account: 'a', state: 'exited', exitCode: 1, log: log }],
    NOW,
  );
  assert.strictEqual(r.notes.length, 1);
  assert.strictEqual(r.notes[0].kind, 'quota');
  assert.ok(pace.readState(ctx).spent.a);
  // seen once: a second scan does not record it again
  const again = await sup.scanEndedJobs(
    ctx,
    r.seen,
    [{ id: 'j-1', account: 'a', state: 'exited', exitCode: 1, log: log }],
    NOW,
  );
  assert.strictEqual(again.notes.length, 0);
  assert.strictEqual(ledger.query(ctx, { kind: 'pace.limit' }).length, 1);
});

test('plugin hook: stop-failure records the 429 against the session account; session-start adds context', async function () {
  const ctx = seed(['low', 'high', 'dark']);
  const dir = accountdir.dirOf(ctx, 'high');
  const io = {
    print: function () {},
    fail: function (m) {
      throw new Error(m);
    },
  };
  await pacecli.paceCli(ctx, ['hook', 'stop-failure'], io, {
    env: { CLAUDE_CONFIG_DIR: dir },
    stdin: JSON.stringify({ hook_event_name: 'StopFailure', error: 'You have hit your weekly limit' }),
  });
  assert.ok(pace.readState(ctx).spent.high);
  assert.strictEqual(await pacecli.sessionAccount(ctx, { CLAUDE_CONFIG_DIR: dir }), 'high');
  const writes = [];
  const orig = process.stdout.write;
  process.stdout.write = function (s) {
    writes.push(String(s));
    return true;
  };
  try {
    await pacecli.paceCli(ctx, ['hook', 'session-start'], io, {
      env: { CLAUDE_CONFIG_DIR: dir },
      stdin: '{}',
      pace: acceptanceDeps(),
    });
  } finally {
    process.stdout.write = orig;
  }
  const out = JSON.parse(writes.join(''));
  assert.strictEqual(out.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(out.hookSpecificOutput.additionalContext, /account high — rest/);
  assert.match(out.hookSpecificOutput.additionalContext, /low/);
});

test('MCP: keyflip_pace is listed and read-only; keyflip_run_start takes an account and still needs confirm', async function () {
  const mcp = await import('../src/mcp.js');
  const ctx = seed([]);
  const list = await mcp.handle(ctx, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tool = list.result.tools.find((t) => t.name === 'keyflip_pace');
  assert.ok(tool, 'keyflip_pace is listed');
  assert.strictEqual(tool.annotations.readOnlyHint, true);
  const start = list.result.tools.find((t) => t.name === 'keyflip_run_start');
  assert.ok(start.inputSchema.properties.account);
  const r = await mcp.handle(ctx, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'keyflip_run_start', arguments: { account: 'auto', command: ['claude', '-p', 'x'] } },
  });
  assert.strictEqual(r.result.isError, true);
  assert.match(r.result.content[0].text, /confirm=true/);
});

test('keyflip state carries the agent last tick', async function () {
  const kfstate = await import('../src/kfstate.js');
  const ctx = seed(['low', 'high', 'dark']);
  await sup.tick(ctx, {
    nowMs: NOW,
    health: async () => ({ rows: [] }),
    renew: async () => ({ renewals: [] }),
    syncBack: () => [],
    syncForward: () => [],
    jobs: async () => [],
    tools: async () => [],
    pace: async (c) => pace.pace(c, acceptanceDeps()),
    useModel: false,
  });
  const st = await kfstate.state(ctx, {
    accounts: () => ({}),
    pendingSwitch: () => null,
    loginHealth: () => null,
    proc: { table: [] },
  });
  assert.ok(st.agent);
  assert.strictEqual(st.agent.next.account, 'low');
  assert.ok(st.agent.pace.some((r) => r.account === 'high' && r.recommendation === 'rest'));
});

test('run --account auto --fallback: when every account rests, the job runs on the provider profile, never a subscription token', async function () {
  const ctx = seed(['high']);
  const provider = await import('../src/provider.js');
  provider.add(ctx, 'keysmith-free', { baseUrl: 'http://127.0.0.1:8787', key: 'ks-free-key' });
  const seen = [];
  const fakeSubmit = async function (c, spec) {
    seen.push(spec);
    return { id: 'j-20261202-000000-abcdef', state: 'running' };
  };
  const deps = { submit: fakeSubmit, pace: acceptanceDeps({ infos: { high: info(99, NOW + DAY) } }), env: {} };
  await assert.rejects(runnercli.startOnAccount(ctx, { account: 'auto' }, ['x'], deps), /no account can take a job/);
  const r = await runnercli.startOnAccount(ctx, { account: 'auto', fallback: 'keysmith-free' }, ['x'], deps);
  assert.strictEqual(r.account, null);
  assert.strictEqual(r.provider, 'keysmith-free');
  assert.strictEqual(seen[0].env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8787');
  assert.strictEqual(seen[0].env.ANTHROPIC_AUTH_TOKEN, 'ks-free-key');
  // an empty config directory of its own: no Claude login where the fallback runs
  assert.strictEqual(seen[0].env.CLAUDE_CONFIG_DIR, path.join(ctx.configDir, 'fallback', 'keysmith-free', 'claude'));
  assert.ok(!fs.existsSync(path.join(seen[0].env.CLAUDE_CONFIG_DIR, '.credentials.json')));
  // Group B: whole FAKE literal (only the sk-ant-oat prefix is checked)
  ctx.store.setProfile('provider__keysmith-free', 'sk-ant-oat-FAKE');
  await assert.rejects(
    runnercli.startOnAccount(ctx, { account: 'auto', fallback: 'keysmith-free' }, ['x'], deps),
    /subscription OAuth token/,
  );
});

test('review: a newer login in the macOS Keychain copy is skipped without consent, and saved with explicit consent', function () {
  const prevPrompt = process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  try {
    const ctx = seed(['a']);
    ctx.platform = 'darwin';
    const calls = [];
    let keychain = null;
    const run = function (bin, args) {
      calls.push([args[0]].concat(args.includes('-w') ? ['-w'] : []).join(' '));
      if (args[0] === 'find-generic-password') return keychain ? { code: 0, stdout: keychain + '\n' } : { code: 44 };
      if (args[0] === 'delete-generic-password') {
        keychain = null;
        return { code: 0 };
      }
      return { code: 1 };
    };
    const dir = accountdir.prepare(ctx, 'a', { run: run }).dir;
    // Claude renewed inside the directory and kept the result in its Keychain item; the file is older
    keychain = blob('a-kc', NOW + 4 * DAY);
    // Default (no consent): no -w read, treats Keychain copy as absent and leaves profile unchanged
    assert.strictEqual(accountdir.syncBack(ctx, 'a', { run: run }).result, 'same');
    assert.strictEqual(ctx.store.getProfile('a'), blob('a'));
    assert.ok(!calls.includes('find-generic-password -w'), 'no -w Keychain read without consent');
    // With explicit consent: reads Keychain copy and saves it back; prepare removes stale Keychain copy
    assert.strictEqual(accountdir.syncBack(ctx, 'a', { run: run, allowKeychainPrompt: true }).result, 'saved');
    assert.strictEqual(ctx.store.getProfile('a'), keychain);
    // keyflip renews the saved login later: the directory gets it and the older Keychain copy goes
    ctx.store.setProfile('a', blob('a-new', NOW + 6 * DAY));
    assert.strictEqual(accountdir.prepare(ctx, 'a', { run: run, allowKeychainPrompt: true }).wrote, true);
    assert.ok(calls.indexOf('delete-generic-password') !== -1);
    assert.strictEqual(keychain, null);
    assert.strictEqual(fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8'), blob('a-new', NOW + 6 * DAY));
  } finally {
    if (prevPrompt === undefined) delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
    else process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT = prevPrompt;
  }
});

test('review: a directory signed in to another identity is never saved, and is reset on the next prepare', function () {
  const ctx = seed(['a']);
  const dir = accountdir.prepare(ctx, 'a').dir;
  fs.writeFileSync(
    path.join(dir, '.claude.json'),
    JSON.stringify({ hasCompletedOnboarding: true, oauthAccount: { emailAddress: 'someone-else@example.test' } }),
  );
  fs.writeFileSync(path.join(dir, '.credentials.json'), blob('other', NOW + 9 * DAY));
  assert.strictEqual(accountdir.syncBack(ctx, 'a').result, 'wrong-account');
  assert.strictEqual(ctx.store.getProfile('a'), blob('a'));
  assert.strictEqual(
    accountdir.prepare(ctx, 'a').wrote,
    true,
    'the foreign login is replaced, though it expires later',
  );
  assert.strictEqual(fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8'), blob('a'));
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, '.claude.json'), 'utf8'));
  assert.strictEqual(cfg.oauthAccount.emailAddress, 'a@example.test');
});

test('review: removing an account leaves no login in its job directory', async function () {
  const core = await import('../src/core.js');
  const ctx = seed(['a']);
  const dir = accountdir.prepare(ctx, 'a').dir;
  core.removeProfile(ctx, 'a');
  assert.ok(!fs.existsSync(path.join(dir, '.credentials.json')));
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, '.claude.json'), 'utf8'));
  assert.ok(!cfg.oauthAccount);
});

test('review: an account with a running job is in use, so keyflip does not renew its saved login under it', async function () {
  const identity = await import('../src/identity.js');
  const ctx = seed(['a', 'b']);
  const jobs = path.join(ctx.configDir, 'runner', 'jobs');
  fs.mkdirSync(jobs, { recursive: true });
  fs.writeFileSync(
    path.join(jobs, 'j-20261202-000000-abcdef.json'),
    JSON.stringify({ id: 'j-20261202-000000-abcdef', account: 'a', state: 'running', pid: process.pid }),
  );
  fs.writeFileSync(
    path.join(jobs, 'j-20261202-000001-abcdef.json'),
    JSON.stringify({
      id: 'j-20261202-000001-abcdef',
      account: 'b',
      state: 'queued',
      pid: null,
      requestedAt: '2026-01-01T00:00:00Z',
    }),
  );
  const iu = identity.inUseAccounts(ctx);
  assert.match(iu.why.a, /keyflip run job/);
  assert.ok(!iu.why.b, 'a stale request that never started holds nothing');
});

test('review: the agent saves job-renewed logins before it renews, and renews before it writes directories', async function () {
  const ctx = seed(['low', 'high', 'dark']);
  const order = [];
  await sup.tick(ctx, {
    nowMs: NOW,
    health: async () => ({ rows: [] }),
    syncBack: () => order.push('back'),
    renew: async (c, o) => (order.push('renew'), assert.strictEqual(o.app, false), { renewals: [] }),
    syncForward: () => order.push('forward'),
    jobs: async () => [],
    tools: async () => [],
    pace: async (c) => pace.pace(c, acceptanceDeps()),
    useModel: false,
  });
  assert.deepStrictEqual(order, ['back', 'renew', 'forward']);
});

test('review: a job on the live login shares ~/.claude; a gateway in the environment or settings never gets the login', async function () {
  const ctx = seed(['low', 'high', 'dark']);
  const seen = [];
  const fakeSubmit = async (c, spec) => (seen.push(spec), { id: 'j-20261202-000000-abcdef', state: 'running' });
  const env = { PATH: '/usr/bin', ANTHROPIC_BASE_URL: 'http://127.0.0.1:8787', CLAUDE_CONFIG_DIR: '/elsewhere' };
  await runnercli.startOnAccount(ctx, { account: 'auto' }, ['true'], {
    submit: fakeSubmit,
    pace: acceptanceDeps(),
    env: env,
    inUseAccounts: () => ({ why: { low: 'the live login' } }),
  });
  assert.ok(!('CLAUDE_CONFIG_DIR' in seen[0].env), 'the live login is shared, not copied');
  assert.ok(!('ANTHROPIC_BASE_URL' in seen[0].env));
  assert.ok(!fs.existsSync(accountdir.dirOf(ctx, 'low')), 'no second copy of the live login');
  await runnercli.startOnAccount(ctx, { account: 'auto' }, ['true'], {
    submit: fakeSubmit,
    pace: acceptanceDeps(),
    env: env,
    inUseAccounts: () => ({ why: {} }),
  });
  assert.strictEqual(seen[1].env.CLAUDE_CONFIG_DIR, accountdir.dirOf(ctx, 'low'));
  assert.ok(!('ANTHROPIC_BASE_URL' in seen[1].env));
  // Claude Code settings that route to a gateway: refused
  fs.mkdirSync(path.dirname(ctx.claudeSettingsPath), { recursive: true });
  fs.writeFileSync(ctx.claudeSettingsPath, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8787' } }));
  await assert.rejects(
    runnercli.startOnAccount(ctx, { account: 'auto' }, ['true'], { submit: fakeSubmit, pace: acceptanceDeps() }),
    /route requests elsewhere/,
  );
});

test('review: concurrent 429 marks and reservations are not lost', async function () {
  const ctx = seed(['a', 'b', 'c']);
  await Promise.all([
    pace.noteLimit(ctx, 'a', 'quota', { nowMs: NOW }),
    pace.noteLimit(ctx, 'b', 'rate', { nowMs: NOW }),
    pace.noteLimit(ctx, 'c', 'quota', { nowMs: NOW }),
  ]);
  const st = pace.readState(ctx);
  assert.ok(st.spent.a && st.rate.b && st.spent.c);
  // a job whose own output only mentions a limit is not a spent account
  assert.strictEqual(pace.classify429('test: expect "limit reached" message; resets at noon'), null);
});

test('review: the hook maps a parallel-session directory to its account and guesses none for an unknown one', async function () {
  const ctx = seed(['a']);
  assert.strictEqual(
    await pacecli.sessionAccount(ctx, { CLAUDE_CONFIG_DIR: path.join(ctx.configDir, 'sessions', 'a') }),
    'a',
  );
  assert.strictEqual(await pacecli.sessionAccount(ctx, { CLAUDE_CONFIG_DIR: path.join(ctx.home, 'other') }), null);
});

test('review: an account without a known identity cannot run headless (its renewed login could not be saved back)', function () {
  const ctx = seed(['a']);
  profiles.write(ctx.configDir, { name: 'anon' });
  ctx.store.setProfile('anon', blob('anon'));
  assert.strictEqual(accountdir.runnable(ctx, 'a'), true);
  assert.strictEqual(accountdir.runnable(ctx, 'anon'), false);
});

// ---- a long-lived (one-year) CLI token as the account's only login ---------------------------------------

// Group B: whole FAKE literal
const LL_TOKEN = 'FAKE-LONG-LIVED-TOKEN-not-a-real-secret';

function llBlob(token, expiresAt) {
  return JSON.stringify({
    claudeAiOauth: {
      accessToken: token || LL_TOKEN,
      expiresAt: expiresAt || NOW + 300 * DAY,
      scopes: ['user:inference'],
    },
  });
}

// Accounts with an identity and the given logins: oauth, long (one-year token only), both.
function seedLogins(kinds) {
  const ctx = makeCtx();
  Object.keys(kinds).forEach(function (n) {
    profiles.write(ctx.configDir, { name: n, oauthAccount: { emailAddress: n + '@example.test' } });
    if (kinds[n].oauth) ctx.store.setProfile(n, blob(n));
    if (kinds[n].long) ctx.store.setProfile('longlived__' + n, llBlob());
  });
  return ctx;
}

test('long-lived: an account with only a one-year token is runnable, and prepare() hands the token over as env only', function () {
  const ctx = seedLogins({ yahoo: { long: true }, none: {} });
  assert.strictEqual(accountdir.runnable(ctx, 'yahoo'), true);
  assert.strictEqual(accountdir.loginKind(ctx, 'yahoo'), 'long-lived');
  assert.strictEqual(accountdir.runnable(ctx, 'none'), false);
  const r = accountdir.prepare(ctx, 'yahoo');
  assert.strictEqual(r.dir, accountdir.dirOf(ctx, 'yahoo'));
  assert.strictEqual(r.wrote, false);
  assert.deepStrictEqual(r.env, { CLAUDE_CODE_OAUTH_TOKEN: LL_TOKEN });
  assert.ok(!fs.existsSync(path.join(r.dir, '.credentials.json')), 'no credentials file is written');
  const cfg = JSON.parse(fs.readFileSync(path.join(r.dir, '.claude.json'), 'utf8'));
  assert.strictEqual(cfg.oauthAccount.emailAddress, 'yahoo@example.test');
  // The directory-to-saved-login passes leave such an account alone and do not throw.
  assert.strictEqual(accountdir.syncBack(ctx, 'yahoo').result, 'long-lived');
  assert.strictEqual(ctx.store.getProfile('yahoo'), null, 'nothing is saved as an OAuth login');
  assert.strictEqual(accountdir.prepare(ctx, 'yahoo').wrote, false);
  // An expired token is no login.
  ctx.store.setProfile('longlived__yahoo', llBlob(LL_TOKEN, 1000));
  assert.strictEqual(accountdir.runnable(ctx, 'yahoo'), false);
  assert.throws(() => accountdir.prepare(ctx, 'yahoo'), /no saved CLI login/);
});

test('long-lived: an account with both kinds of login uses the OAuth profile, as before', function () {
  const ctx = seedLogins({ both: { oauth: true, long: true } });
  assert.strictEqual(accountdir.loginKind(ctx, 'both'), 'oauth');
  const r = accountdir.prepare(ctx, 'both');
  assert.strictEqual(r.wrote, true);
  assert.ok(!('env' in r), 'no token in the environment');
  assert.strictEqual(fs.readFileSync(path.join(r.dir, '.credentials.json'), 'utf8'), blob('both'));
});

test('long-lived: pace picks the one-year-token account when the only OAuth account is full, and says why', async function () {
  const ctx = seedLogins({ full: { oauth: true }, yahoo: { long: true } });
  const deps = {
    nowMs: NOW,
    infos: { full: info(97, NOW + 2 * DAY), yahoo: { status: 'no-creds', usage: null } },
    history: [],
    jobs: [],
    desktopAccount: null,
  };
  const p = await pace.pace(ctx, deps);
  const y = p.accounts.filter((r) => r.account === 'yahoo')[0];
  assert.strictEqual(y.runnable, true);
  assert.strictEqual(y.login, 'long-lived');
  assert.strictEqual(y.recommendation, 'unknown');
  assert.strictEqual(y.reason, 'long-lived token, usage unreadable');
  assert.strictEqual(p.next.account, 'yahoo');
  assert.match(p.next.reason, /long-lived token, usage unreadable/);
  assert.match(pace.renderText(p), /long-lived/);
  // An account with a reading and room still goes first.
  const p2 = await pace.pace(
    ctx,
    Object.assign({}, deps, { infos: { full: info(10, NOW + 2 * DAY), yahoo: deps.infos.yahoo } }),
  );
  assert.strictEqual(p2.next.account, 'full');
  // Same under use-it-or-lose-it.
  const p3 = await pace.pace(ctx, Object.assign({}, deps, { strategy: 'use-it-or-lose-it' }));
  assert.strictEqual(p3.next.account, 'yahoo');
  assert.match(p3.next.reason, /long-lived token, usage unreadable/);
});

test('long-lived: keyflip run --account starts the child with the token in its env only, and no log, ledger or job record holds it', async function () {
  const runner = await import('../src/runner.js');
  const { EventEmitter } = await import('events');
  const ctx = seedLogins({ yahoo: { long: true } });
  const spawned = [];
  const ac = new AbortController();
  const served = runner.serve(ctx, {
    pollMs: 20,
    signal: ac.signal,
    spawn: function (cmd, args, o) {
      const child = new EventEmitter();
      child.pid = 4242424;
      spawned.push({ cmd: cmd, args: args, env: o.env });
      fs.writeSync(o.stdio[1], 'job output\n');
      setTimeout(() => child.emit('exit', 0, null), 30);
      return child;
    },
  });
  try {
    const r = await runnercli.startOnAccount(ctx, { account: 'yahoo', cwd: ctx.home }, ['claude', '-p', 'say ok'], {
      pace: {
        nowMs: NOW,
        infos: { yahoo: { status: 'no-creds', usage: null } },
        history: [],
        jobs: [],
        desktopAccount: null,
      },
      env: { PATH: '/usr/bin', CLAUDE_CODE_OAUTH_TOKEN: 'FAKE-from-the-shell' },
      inUseAccounts: () => ({ why: {} }),
    });
    assert.strictEqual(r.account, 'yahoo');
    assert.match(r.reason, /long-lived/);
    assert.strictEqual(spawned.length, 1);
    assert.strictEqual(
      spawned[0].env.CLAUDE_CODE_OAUTH_TOKEN,
      LL_TOKEN,
      'the saved token replaces whatever the shell had',
    );
    assert.strictEqual(spawned[0].env.CLAUDE_CONFIG_DIR, accountdir.dirOf(ctx, 'yahoo'));
    assert.strictEqual(spawned[0].env.KEYFLIP_ACCOUNT, 'yahoo');
    assert.ok(!spawned[0].args.join(' ').includes(LL_TOKEN), 'never in the arguments');
    await new Promise((res) => setTimeout(res, 150));
  } finally {
    ac.abort();
    await served;
  }
  // Nothing keyflip wrote under its config dir carries the token: job records, logs, queue, ledger, state.
  const leaks = [];
  (function walk(d) {
    fs.readdirSync(d, { withFileTypes: true }).forEach(function (e) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) return walk(p);
      if (/^(creds|keychain)/.test(path.relative(ctx.configDir, p))) return;
      if (fs.readFileSync(p, 'utf8').includes(LL_TOKEN)) leaks.push(path.relative(ctx.configDir, p));
    });
  })(ctx.configDir);
  assert.deepStrictEqual(leaks, []);
  assert.ok(fs.readdirSync(path.join(runner.runnerDir(ctx), 'queue')).length === 0, 'the queued environment is gone');
  assert.ok(ledger.query(ctx, { since: '1h' }).length > 0, 'the ledger was written (and scanned)');
});

test('long-lived: an attached run gets the token in the child env', async function () {
  const { EventEmitter } = await import('events');
  const ctx = seedLogins({ yahoo: { long: true } });
  let seenEnv = null;
  await runnercli.startOnAccount(ctx, { account: 'yahoo', attach: true, cwd: ctx.home }, ['claude', '-p', 'x'], {
    pace: {
      nowMs: NOW,
      infos: { yahoo: { status: 'no-creds', usage: null } },
      history: [],
      jobs: [],
      desktopAccount: null,
    },
    env: { PATH: '/usr/bin' },
    inUseAccounts: () => ({ why: {} }),
    spawn: function (cmd, args, o) {
      seenEnv = o.env;
      const c = new EventEmitter();
      c.pid = 0;
      setTimeout(() => c.emit('exit', 0, null), 5);
      return c;
    },
  });
  assert.strictEqual(seenEnv.CLAUDE_CODE_OAUTH_TOKEN, LL_TOKEN);
});

test('FAB-1904: an attached run with --mcp gets the set in a file that is gone when it ends', async function () {
  const { EventEmitter } = await import('events');
  const mcpreg = await import('../src/mcpreg.js');
  const mcpset = await import('../src/mcpset.js');
  const ctx = seedLogins({ yahoo: { long: true } });
  mcpreg.add(ctx, 'one', { command: 'node', args: ['one.js'] });
  mcpreg.add(ctx, 'two', { command: 'node', args: ['two.js'] });
  mcpset.define(ctx, 'mine', ['one']);
  let file = null;
  let argv = null;
  let servers = null;
  await runnercli.startOnAccount(
    ctx,
    { account: 'yahoo', attach: true, cwd: ctx.home, mcp: 'mine' },
    ['claude', '-p', 'x'],
    {
      pace: {
        nowMs: NOW,
        infos: { yahoo: { status: 'no-creds', usage: null } },
        history: [],
        jobs: [],
        desktopAccount: null,
      },
      env: { PATH: '/usr/bin' },
      inUseAccounts: () => ({ why: {} }),
      spawn: function (cmd, args) {
        argv = args;
        file = args[1];
        servers = Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers);
        const c = new EventEmitter();
        c.pid = 0;
        setTimeout(() => c.emit('exit', 0, null), 5);
        return c;
      },
    },
  );
  assert.deepStrictEqual(argv, ['--mcp-config', file, '--strict-mcp-config', '-p', 'x']);
  assert.deepStrictEqual(servers, ['one']);
  assert.strictEqual(fs.existsSync(file), false);
});

// ---- a saved login that expired and whose refresh was rejected is no login ----

// The refresh state the refresh job keeps: <configDir>/refresh-state.json, one entry per account.
function writeRefreshStateFor(ctx, name, result) {
  fs.writeFileSync(
    path.join(ctx.configDir, 'refresh-state.json'),
    JSON.stringify({
      [name]: {
        lastAttemptAt: new Date(NOW - 3600 * 1000).toISOString(),
        lastResult: result,
        deadForExpiresAt: NOW - 1000,
      },
    }),
  );
}

function seedDead(result) {
  const ctx = makeCtx();
  profiles.write(ctx.configDir, { name: 'dead', oauthAccount: { emailAddress: 'dead@example.test' } });
  ctx.store.setProfile('dead', blob('dead', NOW - 1000));
  profiles.write(ctx.configDir, { name: 'fine', oauthAccount: { emailAddress: 'fine@example.test' } });
  ctx.store.setProfile('fine', blob('fine'));
  if (result) writeRefreshStateFor(ctx, 'dead', result);
  return ctx;
}

function noReadings(accounts) {
  const infos = {};
  accounts.forEach(function (a) {
    infos[a] = { status: 'no-creds', usage: null };
  });
  return { nowMs: NOW, infos: infos, history: [], jobs: [], desktopAccount: null };
}

const DEAD_REASON = 'dead: saved login expired, refresh rejected (run: keyflip login dead)';

test('dead login: deadLogin names an expired OAuth login whose refresh was rejected, and nothing else', function () {
  const ctx = seedDead('dead');
  assert.strictEqual(accountdir.deadLogin(ctx, 'dead', { nowMs: NOW }), DEAD_REASON);
  assert.strictEqual(accountdir.runnable(ctx, 'dead', { nowMs: NOW }), false);
  assert.strictEqual(accountdir.deadLogin(ctx, 'fine', { nowMs: NOW }), null);
  assert.strictEqual(accountdir.runnable(ctx, 'fine', { nowMs: NOW }), true);
  // a rejected refresh on a token that has not expired yet is not dead
  ctx.store.setProfile('dead', blob('dead', NOW + DAY));
  assert.strictEqual(accountdir.deadLogin(ctx, 'dead', { nowMs: NOW }), null);
});

test('dead login: a rejection recorded for an older login does not sink a newer saved login', function () {
  const ctx = seedDead('dead');
  ctx.store.setProfile('dead', blob('dead', NOW - 500)); // re-logged-in; expired again, never tried
  assert.strictEqual(accountdir.deadLogin(ctx, 'dead', { nowMs: NOW }), null);
  assert.strictEqual(accountdir.runnable(ctx, 'dead', { nowMs: NOW }), true);
});

test('dead login: limitswitch rank gives the reason', function () {
  const r = limitswitch.rank([{ account: 'x', runnable: false, deadReason: DEAD_REASON }], 'other');
  assert.ok(JSON.stringify(r).includes(DEAD_REASON));
});

test('dead login: with every reading missing, pace picks the account that can log in', async function () {
  const ctx = seedDead('dead');
  const p = await pace.pace(ctx, noReadings(['dead', 'fine']));
  assert.strictEqual(p.next.account, 'fine');
  const row = p.accounts.filter((r) => r.account === 'dead')[0];
  assert.strictEqual(row.runnable, false);
  assert.strictEqual(row.deadReason, DEAD_REASON);
});

test('dead login: only the dead account -> no account, and the reason says how to fix it', async function () {
  const ctx = seedDead('dead');
  ctx.store.setProfile('fine', null);
  const deps = noReadings(['dead']);
  const p = await pace.pace(ctx, Object.assign({}, deps, { accounts: ['dead'] }));
  assert.strictEqual(p.next.account, null);
  assert.ok(p.next.reason.includes('saved login expired, refresh rejected (run: keyflip login dead)'), p.next.reason);
  assert.ok(!p.next.reason.includes('no saved CLI login'));
});

test('dead login: the same under use-it-or-lose-it', async function () {
  const ctx = seedDead('dead');
  const both = await pace.pace(ctx, Object.assign(noReadings(['dead', 'fine']), { strategy: 'use-it-or-lose-it' }));
  assert.strictEqual(both.next.account, 'fine');
  const only = await pace.pace(
    ctx,
    Object.assign(noReadings(['dead']), { accounts: ['dead'], strategy: 'use-it-or-lose-it' }),
  );
  assert.strictEqual(only.next.account, null);
  assert.ok(only.next.reason.includes('saved login expired, refresh rejected (run: keyflip login'), only.next.reason);
});

test('dead login: expired but never refreshed, refreshed, or failing transiently stays runnable; so does a long-lived one', async function () {
  ['', 'ok', 'transient', 'refreshed'].forEach(function (result) {
    const ctx = seedDead(result || null);
    assert.strictEqual(accountdir.deadLogin(ctx, 'dead', { nowMs: NOW }), null, 'state: ' + (result || 'none'));
    assert.strictEqual(accountdir.runnable(ctx, 'dead', { nowMs: NOW }), true);
  });
  const ctx = seedDead(null);
  const p = await pace.pace(ctx, noReadings(['dead']));
  assert.strictEqual(p.next.account, 'dead', 'expired and never tried still gets the job (the refresh may work)');
  // a one-year token is not an OAuth login: a "dead" refresh entry cannot sink it
  const ll = seedLogins({ yahoo: { long: true } });
  writeRefreshStateFor(ll, 'yahoo', 'dead');
  assert.strictEqual(accountdir.deadLogin(ll, 'yahoo', { nowMs: NOW }), null);
  assert.strictEqual(accountdir.runnable(ll, 'yahoo', { nowMs: NOW }), true);
});

test('dead login: keyflip run --account <dead> fails at once with the reason', async function () {
  const ctx = seedDead('dead');
  let submitted = 0;
  await assert.rejects(
    runnercli.startOnAccount(ctx, { account: 'dead' }, ['true'], {
      submit: async function () {
        submitted++;
        return {};
      },
      pace: noReadings(['dead', 'fine']),
    }),
    (e) => e.message === DEAD_REASON,
  );
  assert.strictEqual(submitted, 0);
});

test('pace: the same picks at 02:30, 13:00 and 23:59 local time (the clock decides nothing but the injected now)', async function () {
  const clocks = ['2026-12-04T02:30:00+03:00', '2026-12-04T13:00:00+03:00', '2026-12-04T23:59:00+03:00'];
  const picks = [];
  for (const iso of clocks) {
    const t = Date.parse(iso);
    const ctx = seed(['low', 'high', 'dark']);
    ['low', 'high', 'dark'].forEach(function (n) {
      ctx.store.setProfile(n, blob(n, t + 30 * DAY));
    });
    const p = await pace.pace(ctx, {
      nowMs: t,
      infos: {
        low: info(5, t + 2.5 * DAY),
        high: info(96, t + 4.5 * DAY),
        dark: info(null),
      },
      resets: { dark: { resetsAt: new Date(t + 6 * DAY).toISOString(), source: 'web' } },
      history: [],
      jobs: [],
      desktopAccount: null,
    });
    const rec = {};
    p.accounts.forEach(function (r) {
      rec[r.account] = r.recommendation;
    });
    picks.push({ next: p.next.account, order: p.accounts.map((r) => r.account), rec: rec });
  }
  assert.strictEqual(picks[0].next, 'low');
  assert.deepStrictEqual(picks[1], picks[0]);
  assert.deepStrictEqual(picks[2], picks[0]);
});

test('pick: in run-to-limit mode the safe rate does not cap the jobs on an account (slow down included)', function () {
  // FAB-2122: with pace.switchOnLimit an account runs to its real limit, so "slow down" must not hold
  // the second job back (5 Dec 2026: every factory Claude step was refused with "cap 1").
  const paced = Object.assign({}, pace.DEFAULTS);
  const row = pace.paceOne(
    { account: 'a', runnable: true, used: 50, resetsAt: new Date(NOW + 2 * DAY).toISOString() },
    { nowMs: NOW, burnPerHour: 5 },
    paced,
  );
  assert.strictEqual(row.recommendation, 'slow down');
  const held = pace.pick([row], { a: 1 }, { settings: paced, nowMs: NOW });
  assert.strictEqual(held.account, null);
  assert.match(held.reason, /already at its safe rate \(cap 1\)/);
  const limit = pace.settings(null, { env: { KEYFLIP_SWITCH_ON_LIMIT: '1' } });
  assert.strictEqual(limit.runToLimit, true);
  assert.strictEqual(pace.pick([row], { a: 7 }, { settings: limit, nowMs: NOW }).account, 'a');
  assert.strictEqual(
    pace.pick([row], { a: 7 }, { settings: limit, nowMs: NOW, strategy: 'use-it-or-lose-it' }).account,
    'a',
  );
  const off = pace.settings(null, { env: { KEYFLIP_SWITCH_ON_LIMIT: '0' } });
  assert.strictEqual(off.runToLimit, false);
  assert.strictEqual(pace.pick([row], { a: 1 }, { settings: off, nowMs: NOW }).account, null);
});

test('pace: unreadable account shows used: null, left: null, and unreadable: <reason> in JSON and text', async function () {
  const ctx = seed(['alpha', 'beta']);
  const betaBlob = JSON.stringify({
    claudeAiOauth: { accessToken: 'tok-beta', refreshToken: 'rt-beta', expiresAt: NOW + DAY },
  });
  ctx.store.setProfile('beta', betaBlob);
  ctx.store.setProfile('alpha', betaBlob);
  ctx.store.setLive(betaBlob);
  const p = await pace.pace(ctx, {
    nowMs: NOW,
    liveFor: 'alpha',
    liveIdentity: { name: 'beta', source: 'token-match', mismatch: true },
    fetch: async function (url, opts) {
      if (opts.headers.Authorization === 'Bearer tok-beta') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ seven_day: { utilization: 5, resets_at: new Date(NOW + 2 * DAY).toISOString() } }),
        };
      }
      throw new Error('unexpected token');
    },
    history: [],
    jobs: [],
    desktopAccount: null,
  });
  const alpha = p.accounts.find((r) => r.account === 'alpha');
  const beta = p.accounts.find((r) => r.account === 'beta');
  assert.strictEqual(alpha.used, null);
  assert.strictEqual(alpha.left, null);
  assert.strictEqual(alpha.unreadable, 'unreadable (label does not match the live login)');
  assert.strictEqual(beta.used, 5);
  assert.strictEqual(beta.left, 95);
  assert.match(pace.renderText(p), /unreadable: unreadable \(label does not match the live login\)/);
});
