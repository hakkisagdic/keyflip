// A spent-quota mark against a newer reading (20261205): a mark that no reading backs up rests the account
// only for a short probe window, every mark carries the evidence it was made on, `keyflip pace clear`
// removes marks, and a pick that finds no account says so once through the notify path. Everything runs
// on fakes: no account is switched, no network, no real job.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx, homeEnv } from './helpers.js';
import * as lock from '../src/lock.js';
import * as pace from '../src/pace.js';
import * as pacecli from '../src/pacecli.js';
import * as profiles from '../src/profiles.js';
import * as ledger from '../src/ledger.js';
import * as ls from '../src/limitswitch.js';
import * as notify from '../src/notify.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');

const T0 = Date.parse('2026-12-04T20:44:00Z');
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const UNTIL = T0 + 2 * DAY; // the weekly reset the mark names

function blob(tag) {
  return JSON.stringify({
    claudeAiOauth: { accessToken: 'at-' + tag, refreshToken: 'rt-' + tag, expiresAt: T0 + 7 * DAY },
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

// A reading taken at readAtMs: weekly pct, optional 5 h pct.
function reading(weekly, readAtMs, fiveHour) {
  const u = { sevenDay: { pct: weekly, resetsAt: new Date(UNTIL).toISOString() } };
  if (typeof fiveHour === 'number') u.fiveHour = { pct: fiveHour, resetsAt: new Date(T0 + 3 * HOUR).toISOString() };
  return { status: 'ok', usage: u, readAt: readAtMs };
}

function deps(nowMs, infos, extra) {
  return Object.assign(
    { nowMs: nowMs, infos: infos, resets: {}, history: [], jobs: [], desktopAccount: null },
    extra || {},
  );
}

function rowOf(p, name) {
  return p.accounts.filter(function (r) {
    return r.account === name;
  })[0];
}

function quietIo() {
  const out = [];
  return {
    out: out,
    print: function (s) {
      out.push(String(s));
    },
    fail: function (m) {
      throw new Error(m);
    },
  };
}

test('uncorroborated quota mark: a newer 11 % reading rests the account for the probe window only, then it is picked', async function () {
  const ctx = seed(['alice']);
  await pace.noteLimit(ctx, 'alice', 'quota', { nowMs: T0, untilMs: UNTIL, source: 'limit-watch' });
  const infos = { alice: reading(11, T0 + 5 * MIN) };

  const during = await pace.pace(ctx, deps(T0 + 10 * MIN, infos));
  const r = rowOf(during, 'alice');
  assert.strictEqual(r.recommendation, 'rest');
  assert.strictEqual(r.mark.status, 'probing');
  assert.strictEqual(r.mark.probeUntil, new Date(T0 + 15 * MIN).toISOString());
  assert.match(r.reason, /newer reading/);
  assert.strictEqual(during.next.account, null);

  const after = await pace.pace(ctx, deps(T0 + 16 * MIN, infos));
  assert.strictEqual(after.next.account, 'alice', 'after 15 min the reading wins and the account takes a job');
  assert.strictEqual(rowOf(after, 'alice').mark.status, 'lifted');
});

test('uncorroborated quota mark: a second hit inside 6 h doubles the window; the window never passes untilMs', async function () {
  const ctx = seed(['alice']);
  await pace.noteLimit(ctx, 'alice', 'quota', { nowMs: T0, untilMs: UNTIL });
  const t1 = T0 + 30 * MIN;
  await pace.noteLimit(ctx, 'alice', 'quota', { nowMs: t1, untilMs: UNTIL });
  const infos = { alice: reading(11, t1 + 2 * MIN) };
  const p1 = await pace.pace(ctx, deps(t1 + 20 * MIN, infos));
  assert.strictEqual(rowOf(p1, 'alice').recommendation, 'rest', 'the second window is 30 min, not 15');
  assert.strictEqual(rowOf(p1, 'alice').mark.probeUntil, new Date(t1 + 30 * MIN).toISOString());
  const p2 = await pace.pace(ctx, deps(t1 + 31 * MIN, infos));
  assert.strictEqual(p2.next.account, 'alice');

  // a third hit would rest 60 min, but its mark ends in 40: the window is capped at untilMs
  const t2 = t1 + 40 * MIN;
  await pace.noteLimit(ctx, 'alice', 'quota', { nowMs: t2, untilMs: t2 + 40 * MIN });
  const p3 = await pace.pace(ctx, deps(t2 + 10 * MIN, { alice: reading(11, t2 + MIN) }));
  assert.strictEqual(rowOf(p3, 'alice').mark.probeUntil, new Date(t2 + 40 * MIN).toISOString());
  const p4 = await pace.pace(ctx, deps(t2 + 41 * MIN, { alice: reading(11, t2 + MIN) }));
  assert.strictEqual(p4.next.account, 'alice');

  // more than 6 h after the earlier hits, a new hit starts again at 15 min
  const t3 = t2 + 7 * HOUR;
  await pace.noteLimit(ctx, 'alice', 'quota', { nowMs: t3, untilMs: t3 + DAY });
  const p5 = await pace.pace(ctx, deps(t3 + MIN, { alice: reading(11, t3 + MIN / 2) }));
  assert.strictEqual(rowOf(p5, 'alice').mark.probeUntil, new Date(t3 + 15 * MIN).toISOString());
});

test('corroborated quota mark: a reading after the mark with the 5 h pool at 100 % rests until untilMs, as today', async function () {
  const ctx = seed(['alice']);
  await pace.noteLimit(ctx, 'alice', 'quota', { nowMs: T0, untilMs: UNTIL });
  const infos = { alice: reading(11, T0 + MIN, 100) };
  for (const at of [T0 + 16 * MIN, T0 + 3 * HOUR, UNTIL - MIN]) {
    const p = await pace.pace(ctx, deps(at, infos));
    const r = rowOf(p, 'alice');
    assert.strictEqual(r.recommendation, 'rest');
    assert.strictEqual(r.mark.status, 'corroborated');
    assert.strictEqual(r.mark.probeUntil, null);
    assert.strictEqual(p.next.account, null);
  }
});

test('quota mark on an account whose usage is unreadable, or with only an older reading, behaves as today', async function () {
  const ctx = seed(['alice', 'bob']);
  await pace.noteLimit(ctx, 'alice', 'quota', { nowMs: T0, untilMs: UNTIL });
  await pace.noteLimit(ctx, 'bob', 'quota', { nowMs: T0, untilMs: UNTIL });
  const infos = { alice: { status: 'unsupported', usage: null }, bob: reading(11, T0 - 5 * MIN) };
  for (const at of [T0 + 16 * MIN, T0 + 6 * HOUR]) {
    const p = await pace.pace(ctx, deps(at, infos));
    assert.strictEqual(rowOf(p, 'alice').recommendation, 'rest');
    assert.strictEqual(rowOf(p, 'alice').mark.status, 'unreadable');
    assert.strictEqual(rowOf(p, 'bob').recommendation, 'rest');
    assert.strictEqual(rowOf(p, 'bob').mark.status, 'unverified');
    assert.strictEqual(p.next.account, null);
  }
});

test('the probe settings live beside the other pace settings', function () {
  assert.strictEqual(pace.DEFAULTS.probeMinutes, 15);
  assert.strictEqual(pace.DEFAULTS.probeResetHours, 6);
  const ctx = seed([]);
  const s = pace.settings(ctx, { probeMinutes: 5 });
  assert.strictEqual(s.probeMinutes, 5);
  assert.strictEqual(s.probeResetHours, 6);
});

test('pace clear <account> removes its marks and the next pick takes it; --all clears every account', async function () {
  const ctx = seed(['alice', 'bob']);
  await pace.noteLimit(ctx, 'alice', 'quota', { nowMs: T0, untilMs: UNTIL, source: 'limit-hook' });
  await pace.noteLimit(ctx, 'bob', 'quota', { nowMs: T0, untilMs: UNTIL });
  await pace.noteLimit(ctx, 'bob', 'rate', { nowMs: T0 });
  const infos = { alice: reading(11, T0 - MIN), bob: reading(11, T0 - MIN) };
  assert.strictEqual((await pace.pace(ctx, deps(T0 + MIN, infos))).next.account, null);

  const io = quietIo();
  const at = { clear: { nowMs: T0 + MIN } };
  await pacecli.paceCli(ctx, ['clear', 'alice'], io, at);
  assert.match(io.out.join('\n'), /alice: removed the quota mark/);
  const st = pace.readState(ctx);
  assert.strictEqual(st.spent.alice, undefined);
  assert.ok(st.spent.bob && st.rate.bob, 'bob is untouched');
  const p = await pace.pace(ctx, deps(T0 + MIN, infos));
  assert.strictEqual(p.next.account, 'alice');
  const ev = ledger.query(ctx, { kind: 'pace.clear' });
  assert.strictEqual(ev.length, 1);
  assert.strictEqual(ev[0].account, 'alice');

  const io2 = quietIo();
  await pacecli.paceCli(ctx, ['clear', '--all'], io2, at);
  assert.match(io2.out.join('\n'), /bob: removed the quota mark/);
  assert.match(io2.out.join('\n'), /bob: removed the rate mark/);
  const st2 = pace.readState(ctx);
  assert.deepStrictEqual(st2.spent, {});
  assert.deepStrictEqual(st2.rate, {});
  const io3 = quietIo();
  await pacecli.paceCli(ctx, ['clear', '--all'], io3, at);
  assert.match(io3.out.join('\n'), /no marks to clear/);
  await assert.rejects(pacecli.paceCli(ctx, ['clear'], quietIo(), {}), /usage: keyflip pace clear/);
});

test('pace clear is in the help text of keyflip pace and of the command list', async function () {
  assert.match(pacecli.PACE_USAGE, /pace clear <account>\|--all/);
  const commands = await import('../src/commands.js');
  const src = JSON.stringify(commands);
  assert.match(src, /pace clear <account>\|--all/);
});

test('hook evidence: the matched text is stored redacted and truncated, with the session id and entrypoint', async function () {
  const ctx = seed(['alice']);
  const token = 'sk-ant-oat01-' + 'Ab1Cd2Ef3Gh4'.repeat(6);
  const stdin = JSON.stringify({
    hook_event_name: 'StopFailure',
    session_id: 'sess-0123',
    error: "You've hit your weekly limit " + token + ' ' + 'x'.repeat(500),
  });
  await pacecli.paceCli(ctx, ['hook', 'stop-failure'], quietIo(), {
    env: { KEYFLIP_ACCOUNT: 'alice', CLAUDE_CODE_ENTRYPOINT: 'cli' },
    stdin: stdin,
  });
  const m = pace.readState(ctx).spent.alice;
  assert.ok(m, 'the mark is written');
  assert.strictEqual(m.source, 'hook');
  assert.strictEqual(m.sessionId, 'sess-0123');
  assert.strictEqual(m.entrypoint, 'cli');
  assert.match(m.matched, /hit your weekly limit/);
  assert.ok(m.matched.length <= 200, 'at most 200 characters');
  assert.ok(m.matched.indexOf('sk-ant') === -1 && m.matched.indexOf('Ab1Cd2Ef3Gh4Ab1Cd2') === -1, 'no token');
  const raw = fs.readFileSync(pace.statePath(ctx), 'utf8');
  assert.ok(raw.indexOf('Ab1Cd2Ef3Gh4Ab1Cd2') === -1, 'the token never reaches the state file');
  const ev = ledger.query(ctx, { kind: 'pace.limit' });
  assert.strictEqual(ev.length, 1);
  assert.match(ev[0].reason, /session sess-0123/);
  assert.match(ev[0].reason, /hit your weekly limit/);
  // `keyflip pace --json` shows it on the resting row
  const p = await pace.pace(ctx, deps(Date.now(), { alice: { status: 'unsupported', usage: null } }));
  assert.strictEqual(rowOf(p, 'alice').mark.matched, m.matched);
  assert.strictEqual(rowOf(p, 'alice').mark.sessionId, 'sess-0123');
});

test('hook evidence: in run-to-limit mode the in-place switch stores the same evidence', async function () {
  const ctx = seed(['alice', 'bob']);
  const stdin = JSON.stringify({
    hook_event_name: 'StopFailure',
    session_id: 'sess-9',
    error: "You've hit your weekly limit",
  });
  const calls = [];
  await pacecli.paceCli(ctx, ['hook', 'stop-failure'], quietIo(), {
    env: { KEYFLIP_ACCOUNT: 'alice', KEYFLIP_SWITCH_ON_LIMIT: '1', CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' },
    stdin: stdin,
    limit: deps(
      Date.now(),
      { alice: reading(100, Date.now()), bob: reading(10, Date.now()) },
      {
        activeAccount: 'alice',
        performSwitch: (c, n) => calls.push(n),
      },
    ),
  });
  assert.deepStrictEqual(calls, ['bob']);
  const m = pace.readState(ctx).spent.alice;
  assert.strictEqual(m.source, 'limit-hook');
  assert.strictEqual(m.sessionId, 'sess-9');
  assert.strictEqual(m.entrypoint, 'claude-desktop');
  assert.match(m.matched, /hit your weekly limit/);
  assert.match(ledger.query(ctx, { kind: 'pace.limit' })[0].reason, /source limit-hook/);
});

test('the daemon watcher labels its marks limit-watch and records its proof', async function () {
  const ctx = seed(['alice', 'bob']);
  const now = Date.now();
  await ls.watch(
    ctx,
    { nowMs: now, force: true },
    deps(
      now,
      {},
      {
        activeAccount: 'alice',
        performSwitch: function () {},
        limitSignal: async () => null,
        readings: [{ account: 'alice', used: 100, resetsAt: new Date(now + DAY).toISOString() }],
        infos: { alice: reading(100, now), bob: reading(10, now) },
      },
    ),
  );
  const m = pace.readState(ctx).spent.alice;
  assert.strictEqual(m.source, 'limit-watch');
  assert.match(m.matched, /weekly reading at 100%/);
});

test('detect / classify429: a per-minute rate_limit_error that mentions a quota is not a spent pool', function () {
  const perMinute =
    '{"type":"error","error":{"type":"rate_limit_error","message":"Rate limit exceeded: 60 requests per minute quota for this key"}}';
  assert.strictEqual(pace.classify429(perMinute), 'rate');
  assert.strictEqual(ls.detect(perMinute).limit, false);
  assert.strictEqual(ls.detect(perMinute).kind, 'rate');
  // a real spent pool in the same error shape still counts
  const spent =
    '{"type":"error","error":{"type":"rate_limit_error","message":"You have exhausted your usage limit quota"}}';
  assert.strictEqual(pace.classify429(spent), 'quota');
  assert.strictEqual(ls.detect(spent).limit, true);
});

test('detect: another tool telling when its own usage limit resets is not a Claude limit', function () {
  assert.strictEqual(ls.detect('The free tier usage limit resets on the 1st of every month.').limit, false);
  assert.strictEqual(ls.detect('Gemini: quota exceeded; your usage limit resets in 60s').limit, false);
  // Claude's own wording still does
  assert.strictEqual(ls.detect('Claude usage limit · resets 3pm (Europe/Istanbul)', { nowMs: T0 }).limit, true);
  assert.strictEqual(ls.detect("You've hit your limit · resets 3pm (Europe/Istanbul)", { nowMs: T0 }).limit, true);
  assert.match(ls.detect("x You've hit your limit · resets 3pm", { nowMs: T0 }).matched, /hit your limit/);
});

function notifyCtx(names) {
  const ctx = seed(names);
  notify.setConfig(ctx, { webhook: 'https://hook.example.test/kf', events: ['quota'], desktop: false });
  const calls = [];
  // @ts-ignore
  ctx.fetch = async function (url, o) {
    calls.push(JSON.parse(o.body));
    return { ok: true, status: 200 };
  };
  return { ctx: ctx, calls: calls };
}

test('no silent standstill: a pick with no account sends one notification naming each reason, then is throttled', async function () {
  const n = notifyCtx(['alice', 'bob']);
  const infos = { alice: reading(100, T0), bob: reading(99, T0) };
  const r = await pace.reserve(n.ctx, deps(T0, infos));
  assert.strictEqual(r.account, null);
  assert.strictEqual(n.calls.length, 1);
  assert.strictEqual(n.calls[0].event, 'quota');
  assert.match(n.calls[0].payload.message, /no account can take a job/);
  assert.match(n.calls[0].payload.message, /alice: rest/);
  assert.match(n.calls[0].payload.message, /bob: rest/);
  await pace.reserve(n.ctx, deps(T0 + 10 * MIN, infos));
  await pace.reserve(n.ctx, deps(T0 + 29 * MIN, infos));
  assert.strictEqual(n.calls.length, 1, 'at most once per 30 minutes');
  await pace.reserve(n.ctx, deps(T0 + 31 * MIN, infos));
  assert.strictEqual(n.calls.length, 2);
});

test('no silent standstill: without notify configured the pick still answers and nothing fails', async function () {
  const ctx = seed(['alice']);
  const r = await pace.reserve(ctx, deps(T0, { alice: reading(100, T0) }));
  assert.strictEqual(r.account, null);
  assert.match(r.reason, /no account can take a job/);
  // a notifier that throws never breaks the pick
  const r2 = await pace.reserve(
    ctx,
    deps(
      T0 + HOUR,
      { alice: reading(100, T0) },
      {
        notify: async function () {
          throw new Error('boom');
        },
      },
    ),
  );
  assert.strictEqual(r2.account, null);
});

function seedCliHome(names) {
  const ctx = makeCtx();
  fs.mkdirSync(ctx.claudeDir, { recursive: true });
  fs.writeFileSync(ctx.credsFilePath, blob('live'), { mode: 0o600 });
  fs.mkdirSync(path.join(ctx.configDir, 'creds'), { recursive: true });
  names.forEach(function (n) {
    profiles.write(ctx.configDir, { name: n, oauthAccount: { emailAddress: n + '@example.test' } });
    fs.writeFileSync(path.join(ctx.configDir, 'creds', n + '.cred'), blob(n), { mode: 0o600 });
  });
  return ctx;
}

function runCliSubprocess(home, args, extraEnv, stdinText) {
  return new Promise(function (resolve) {
    const env = Object.assign(homeEnv(home), { KEYFLIP_VCS: 'off', KEYFLIP_TEST_OFFLINE: '1' }, extraEnv || {});
    const child = spawn(process.execPath, [BIN].concat(args), { cwd: home, env: env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('exit', (status) => resolve({ status: status, stdout: stdout, stderr: stderr }));
    if (stdinText !== undefined) child.stdin.end(stdinText);
    else child.stdin.end();
  });
}

test('pace note and pace clear with pace-pick lock held exit 75, print one line, and leave state unchanged', async function () {
  const ctx = seedCliHome(['alice', 'bob']);
  await pace.noteLimit(ctx, 'bob', 'quota', { nowMs: T0, untilMs: UNTIL, source: 'cli' });
  const beforeState = fs.readFileSync(pace.statePath(ctx), 'utf8');
  const beforeLedger = ledger.query(ctx, { since: '24h' }).length;

  const held = await lock.acquire(ctx.configDir, { resource: 'pace-pick' });
  let noteRes;
  let clearRes;
  try {
    const env = { KEYFLIP_PICK_LOCK_WAIT_MS: '1000' };
    noteRes = await runCliSubprocess(ctx.home, ['pace', 'note', 'alice', 'quota'], env);
    clearRes = await runCliSubprocess(ctx.home, ['pace', 'clear', 'bob'], env);
  } finally {
    held.release();
  }

  assert.strictEqual(noteRes.status, 75, 'pace note exit 75, got ' + noteRes.status + ' / ' + noteRes.stderr);
  const noteLines = noteRes.stderr.trim().split('\n');
  assert.strictEqual(noteLines.length, 1);
  assert.match(
    noteLines[0],
    /pace note is busy \(another keyflip held the lock for 1 s\); nothing was changed, try again/,
  );

  assert.strictEqual(clearRes.status, 75, 'pace clear exit 75, got ' + clearRes.status + ' / ' + clearRes.stderr);
  const clearLines = clearRes.stderr.trim().split('\n');
  assert.strictEqual(clearLines.length, 1);
  assert.match(
    clearLines[0],
    /pace clear is busy \(another keyflip held the lock for 1 s\); nothing was changed, try again/,
  );

  assert.strictEqual(fs.readFileSync(pace.statePath(ctx), 'utf8'), beforeState, 'pace-state.json is unchanged');
  assert.strictEqual(ledger.query(ctx, { since: '24h' }).length, beforeLedger, 'no ledger event written');
});

test('hook stop-failure with pace-pick lock held returns within its budget, exits 0, logs deferred, writes nothing', async function () {
  const ctx = seedCliHome(['alice']);
  const payload = JSON.stringify({
    hook_event_name: 'StopFailure',
    session_id: 'sess-busy',
    error: "You've hit your weekly limit",
  });
  const baseStart = Date.now();
  const baseRes = await runCliSubprocess(ctx.home, ['--version']);
  const baseline = Date.now() - baseStart;
  assert.strictEqual(
    baseRes.status,
    0,
    '--version baseline must exit 0, got ' + baseRes.status + ' / ' + baseRes.stderr,
  );

  const budgetMs = 200;
  const held = await lock.acquire(ctx.configDir, { resource: 'pace-pick' });
  const tStart = Date.now();
  let res;
  try {
    res = await runCliSubprocess(
      ctx.home,
      ['pace', 'hook', 'stop-failure'],
      { KEYFLIP_ACCOUNT: 'alice', KEYFLIP_HOOK_LOCK_WAIT_MS: String(budgetMs) },
      payload,
    );
  } finally {
    held.release();
  }
  const elapsed = Date.now() - tStart;
  assert.strictEqual(res.status, 0, 'hook must exit 0, got ' + res.status + ' / ' + res.stderr);
  assert.ok(
    elapsed < baseline * 3 + 3000,
    'returned within relative budget, took ' + elapsed + 'ms (baseline ' + baseline + 'ms)',
  );
  assert.match(res.stderr, /deferred: lock busy/);
  const waitMatch = res.stderr.match(/deferred: lock busy \(waited (\d+) ms\)/);
  assert.ok(waitMatch, 'stderr includes lock wait duration, got: ' + res.stderr);
  const waitedMs = Number(waitMatch[1]);
  assert.ok(
    waitedMs <= budgetMs + 1500,
    'lock wait stayed within hook budget (' + budgetMs + 'ms + 1500ms), waited ' + waitedMs + 'ms',
  );
  assert.strictEqual(pace.readState(ctx).spent.alice, undefined, 'no mark written');
  assert.strictEqual(ledger.query(ctx, { kind: 'pace.limit' }).length, 0, 'no ledger entry written');
});

test('race: two concurrent pace note CLI calls started together both succeed', async function () {
  const ctx = seedCliHome(['alice', 'bob']);
  const [r1, r2] = await Promise.all([
    runCliSubprocess(ctx.home, ['pace', 'note', 'alice', 'quota']),
    runCliSubprocess(ctx.home, ['pace', 'note', 'bob', 'rate']),
  ]);
  assert.strictEqual(r1.status, 0, 'first pace note failed: ' + r1.stderr);
  assert.strictEqual(r2.status, 0, 'second pace note failed: ' + r2.stderr);
  const st = pace.readState(ctx);
  assert.ok(st.spent.alice, 'alice quota mark recorded');
  assert.ok(st.rate.bob, 'bob rate mark recorded');
});
