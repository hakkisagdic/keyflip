// The automatic CLI switch and a turn on a warm prompt cache (FAB-3373): what is read from the transcripts
// (src/warmcache.js) and what the autoswitch tick does with it.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as autosw from '../src/autoswitch.js';
import * as asplan from '../src/autoswitchplan.js';
import * as config from '../src/config.js';
import * as core from '../src/core.js';
import * as warm from '../src/warmcache.js';
import { makeCtx, writeClaude } from './helpers.js';

const NOW = Date.parse('2026-01-01T12:00:00.000Z');

function login(ctx, email, uid, tok) {
  writeClaude(ctx, { oauthAccount: { emailAddress: email }, userID: uid });
  ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: tok } }));
  core.addCurrent(ctx);
}
function twoAccounts(waitSeconds) {
  const ctx = makeCtx();
  login(ctx, 'a@x.com', 'u1', 'TA');
  login(ctx, 'b@x.com', 'u2', 'TB'); // b is live
  if (waitSeconds) config.set(ctx, 'autoswitch.warmCacheWaitSeconds', String(waitSeconds));
  return ctx;
}
function usageFetch(used) {
  return async function (url, opts) {
    const pct = used[opts.headers.Authorization.replace('Bearer ', '')];
    return {
      ok: true,
      status: 200,
      json: async function () {
        return { five_hour: { utilization: pct } };
      },
    };
  };
}
function tick(ctx, used, nowMs) {
  return autosw.tick(ctx, { threshold: 90, fetch: usageFetch(used), nowMs: nowMs, cacheTtlMs: 0 });
}

function user(at, content, extra) {
  return Object.assign(
    { type: 'user', timestamp: new Date(at).toISOString(), message: { role: 'user', content: content } },
    extra || {},
  );
}
function answer(at, block, usage, extra) {
  return Object.assign(
    {
      type: 'assistant',
      timestamp: new Date(at).toISOString(),
      message: { role: 'assistant', content: [block], usage: usage || { cache_read_input_tokens: 40000 } },
    },
    extra || {},
  );
}
const CALL = { type: 'tool_use', id: 't1', name: 'Bash', input: {} };
const TEXT = { type: 'text', text: 'done' };
function transcript(ctx, name, records, mtimeMs) {
  const dir = path.join(ctx.claudeDir, 'projects', '-work');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, name + '.jsonl');
  fs.writeFileSync(f, records.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n');
  const s = (mtimeMs === undefined ? NOW : mtimeMs) / 1000;
  fs.utimesSync(f, s, s);
  return f;
}
const runningTurn = (at) => [user(at - 2000, 'go'), answer(at - 1000, CALL), user(at, [{ type: 'tool_result' }])];

test('readTail tells a running turn from a finished one', function () {
  const read = (records) => warm.readTail(records.map((r) => JSON.stringify(r)).join('\n'));
  assert.deepStrictEqual(read(runningTurn(NOW)), {
    inTurn: true,
    cacheTokens: 40000,
    ttlMs: 5 * 60 * 1000,
    lastRequestAt: NOW,
    desktop: false,
  });
  assert.strictEqual(read([answer(NOW, CALL)]).inTurn, true, 'the called tool is still running');
  assert.strictEqual(read([user(NOW - 1, 'go'), answer(NOW, TEXT)]).inTurn, false);
  assert.strictEqual(read([answer(NOW - 1, CALL), user(NOW, '[Request interrupted by user]')]).inTurn, false);
  assert.strictEqual(read([user(NOW - 1, 'go'), answer(NOW, TEXT, null, { isApiErrorMessage: true })]).inTurn, false);
  assert.strictEqual(
    read([user(NOW - 2, 'go'), answer(NOW - 1, TEXT), user(NOW, 'x', { isSidechain: true })]).inTurn,
    false,
    'a subagent line does not reopen the turn',
  );
  const hour = { cache_creation_input_tokens: 10, cache_creation: { ephemeral_1h_input_tokens: 10 } };
  assert.strictEqual(read([answer(NOW, CALL, hour)]).ttlMs, 60 * 60 * 1000);
  assert.strictEqual(warm.readTail('not json\n{"type":"summary"}'), null);
});

test('sessions reads only recent transcripts and returns numbers, never text or paths', function () {
  const ctx = makeCtx();
  transcript(ctx, 'live', runningTurn(NOW).concat('{"type":"assist'));
  transcript(ctx, 'old', runningTurn(NOW - 3 * 3600000), NOW - 3 * 3600000);
  const s = warm.sessions(ctx, { nowMs: NOW });
  assert.strictEqual(s.length, 1);
  assert.deepStrictEqual(Object.keys(s[0]).sort(), ['cacheTokens', 'desktop', 'inTurn', 'lastRequestAt', 'ttlMs']);
});

test('a Desktop session counts only while Desktop is on the CLI account', function () {
  const ctx = makeCtx();
  transcript(ctx, 'd', [user(NOW, 'go', { entrypoint: 'claude-desktop' })]);
  const read = (app) => warm.sessions(ctx, { nowMs: NOW, activeAccount: 'b', appAccount: () => app }).length;
  assert.strictEqual(read('b'), 1);
  assert.strictEqual(read('a'), 0);
});

test('off by default: the tick switches in the middle of a warm turn, as before', async function () {
  const ctx = twoAccounts();
  transcript(ctx, 's', runningTurn(NOW));
  assert.strictEqual((await tick(ctx, { TB: 95, TA: 10 }, NOW)).state, 'switched');
});

test('the threshold move waits for the turn and goes when it ends', async function () {
  const ctx = twoAccounts(600);
  transcript(ctx, 's', runningTurn(NOW));
  const r = await tick(ctx, { TB: 95, TA: 10 }, NOW);
  assert.strictEqual(r.state, 'deferred');
  assert.strictEqual(r.target, 'a');
  assert.strictEqual(r.waitUntil, new Date(NOW + 600000).toISOString());
  assert.strictEqual(core.currentEmail(ctx), 'b@x.com');
  transcript(ctx, 's', runningTurn(NOW).concat(answer(NOW + 5000, TEXT)));
  const r2 = await tick(ctx, { TB: 95, TA: 10 }, NOW + 60000);
  assert.strictEqual(r2.state, 'switched');
  assert.strictEqual(core.currentEmail(ctx), 'a@x.com');
  assert.strictEqual(fs.existsSync(path.join(ctx.configDir, warm.WAIT_FILE)), false);
});

test('at 100% used, and after a rate-limit hit, nothing waits', async function () {
  const ctx = twoAccounts(1800);
  transcript(ctx, 's', runningTurn(NOW));
  assert.strictEqual((await tick(ctx, { TB: 100, TA: 10 }, NOW)).state, 'switched');

  const hit = twoAccounts(1800);
  transcript(hit, 's', runningTurn(NOW));
  const r = await autosw.tick(hit, {
    threshold: 90,
    fetch: usageFetch({ TB: 95, TA: 10 }),
    nowMs: NOW,
    cacheTtlMs: 0,
    limitSignal: () => ({ at: new Date(NOW).toISOString(), resetsAt: null, kind: 'five_hour' }),
  });
  assert.strictEqual(r.state, 'switched');
});

test('the wait is bounded while turns keep running, and an unread tick does not restart it', async function () {
  const ctx = twoAccounts(600);
  transcript(ctx, 's', runningTurn(NOW));
  assert.strictEqual((await tick(ctx, { TB: 95, TA: 10 }, NOW)).state, 'deferred');
  const offline = async function () {
    return { ok: false, status: 500 };
  };
  const u = await autosw.tick(ctx, { threshold: 90, fetch: offline, nowMs: NOW + 1000, cacheTtlMs: 0, maxStaleMs: 0 });
  assert.strictEqual(u.state, 'unknown');
  transcript(ctx, 's', runningTurn(NOW + 599000), NOW + 599000);
  assert.strictEqual((await tick(ctx, { TB: 95, TA: 10 }, NOW + 599000)).state, 'deferred');
  transcript(ctx, 's', runningTurn(NOW + 600000), NOW + 600000);
  assert.strictEqual((await tick(ctx, { TB: 95, TA: 10 }, NOW + 600000)).state, 'switched');
});

test('the move back waits too, and the plan says so without recording a wait', async function () {
  const ctx = twoAccounts(600);
  assert.strictEqual((await tick(ctx, { TB: 95, TA: 10 }, NOW)).state, 'switched'); // b -> a, b is the primary
  transcript(ctx, 's', runningTurn(NOW + 1000), NOW + 1000);
  const p = await asplan.plan(ctx, {
    threshold: 90,
    fetch: usageFetch({ TB: 5, TA: 20 }),
    nowMs: NOW + 1000,
    cacheTtlMs: 0,
    service: false,
  });
  assert.strictEqual(p.decision.action, 'return');
  assert.match(p.decision.waitsForTurn.reason, /a turn is running/);
  assert.strictEqual(fs.existsSync(path.join(ctx.configDir, warm.WAIT_FILE)), false);
  assert.strictEqual((await tick(ctx, { TB: 5, TA: 20 }, NOW + 1000)).state, 'deferred');
  assert.strictEqual((await tick(ctx, { TB: 5, TA: 20 }, NOW + 601001)).state, 'switched-back');
});
