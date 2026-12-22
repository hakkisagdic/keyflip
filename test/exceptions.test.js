// Tests for src/exceptions.js and autoswitch exception producer wiring.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as exceptions from '../src/exceptions.js';
import * as journal from '../src/kfagent/journal.js';
import * as core from '../src/core.js';
import * as autosw from '../src/autoswitch.js';
import { makeCtx, writeClaude, assertPrivateMode } from './helpers.js';

function cleanupAfter(t, ctx) {
  t.after(function () {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });
}

function fakeFetch(byToken) {
  return async function (_url, init) {
    const auth = (init && init.headers && init.headers.Authorization) || '';
    const tok = auth.replace(/^Bearer\s+/, '');
    const spec = byToken[tok];
    if (!spec) return { ok: false, status: 500, json: async () => ({}) };
    if (spec.status && spec.status !== 200) {
      return {
        ok: false,
        status: spec.status,
        headers: { get: () => null },
        json: async () => spec.body || {},
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => spec.body,
    };
  };
}

function usageBody(fivePct, sevenPct, resetsAt) {
  return {
    five_hour: { utilization: fivePct, resets_at: resetsAt || '2026-12-05T13:00:00.000Z' },
    seven_day: { utilization: sevenPct, resets_at: resetsAt || '2026-12-10T00:00:00.000Z' },
  };
}

test('K4: recording same exception twice keeps one open row (lastSeen updated) and fires one notification; close sets closed:true', async function (t) {
  const ctx = makeCtx();
  cleanupAfter(t, ctx);

  const notifications = [];
  const notifier = async function (_ctx, event, payload) {
    notifications.push({ event: event, payload: payload });
    return { sent: true, event: event, channels: [{ channel: 'webhook', ok: true }] };
  };

  const t1 = Date.parse('2026-12-01T10:00:00.000Z');
  const t2 = Date.parse('2026-12-01T10:05:00.000Z');
  const t3 = Date.parse('2026-12-01T10:10:00.000Z');

  const r1 = await exceptions.record(
    ctx,
    { type: 'needs-relogin', target: 'acct-a', detail: 'token expired' },
    { nowMs: t1, notify: notifier },
  );
  assert.strictEqual(r1.type, 'needs-relogin');
  assert.strictEqual(r1.target, 'acct-a');
  assert.strictEqual(r1.firstSeen, '2026-12-01T10:00:00.000Z');
  assert.strictEqual(r1.lastSeen, '2026-12-01T10:00:00.000Z');
  assert.strictEqual(r1.closed, false);
  assert.strictEqual(r1.closedAt, null);
  assert.strictEqual(r1.notified, true);
  assert.strictEqual(notifications.length, 1);
  assert.strictEqual(notifications[0].event, 'exception');

  const r2 = await exceptions.record(
    ctx,
    { type: 'needs-relogin', target: 'acct-a', detail: 'still expired' },
    { nowMs: t2, notify: notifier },
  );
  assert.strictEqual(r2.firstSeen, '2026-12-01T10:00:00.000Z');
  assert.strictEqual(r2.lastSeen, '2026-12-01T10:05:00.000Z');
  assert.strictEqual(r2.closed, false);
  assert.strictEqual(notifications.length, 1, 'no second notification while open');

  const openList = exceptions.list(ctx, { open: true });
  assert.strictEqual(openList.length, 1);
  assert.strictEqual(openList[0].lastSeen, '2026-12-01T10:05:00.000Z');
  assert.strictEqual(openList[0].detail, 'still expired');
  assertPrivateMode(exceptions.exceptionsPath(ctx));

  const closedRow = exceptions.close(ctx, 'needs-relogin', 'acct-a', { nowMs: t3 });
  assert.ok(closedRow);
  assert.strictEqual(closedRow.closed, true);
  assert.strictEqual(closedRow.closedAt, '2026-12-01T10:10:00.000Z');
  assert.strictEqual(exceptions.list(ctx, { open: true }).length, 0);

  const all = exceptions.list(ctx);
  assert.strictEqual(all.length, 1);
  assert.strictEqual(all[0].closed, true);
  assert.strictEqual(all[0].closedAt, '2026-12-01T10:10:00.000Z');

  // Closing an already closed / non-existent exception returns null.
  assert.strictEqual(exceptions.close(ctx, 'needs-relogin', 'acct-a', { nowMs: t3 }), null);
});

test('type validation accepts all 6 types and rejects unknown types without writing', async function (t) {
  const ctx = makeCtx();
  cleanupAfter(t, ctx);

  const types = [
    'needs-relogin',
    'desktop-pending-long',
    'ui-only-quota',
    'all-exhausted',
    'lane-move',
    'cli-writeback',
    'reader-auth-error',
    'pool-expiring-unused',
    'pool-burning-fast',
    'api-promo-expiring',
    'api-purchased-dropped',
  ];
  assert.deepStrictEqual(exceptions.EXCEPTION_TYPES, types);

  await assert.rejects(function () {
    return exceptions.record(ctx, { type: 'unknown-type', target: 'acct-a', detail: 'bad' }, { notify: false });
  }, /invalid exception type/i);
  assert.throws(function () {
    exceptions.close(ctx, 'unknown-type', 'acct-a');
  }, /invalid exception type/i);
  assert.strictEqual(fs.existsSync(exceptions.exceptionsPath(ctx)), false);

  for (let i = 0; i < types.length; i++) {
    const row = await exceptions.record(
      ctx,
      { type: types[i], target: 'acct-a', detail: 'check-' + i },
      { nowMs: 1700000000000 + i * 1000, notify: false },
    );
    assert.strictEqual(row.type, types[i]);
  }
  assert.strictEqual(exceptions.list(ctx, { open: true }).length, types.length);
});

test('detail and target are sanitized (no email, no home path, no token)', async function (t) {
  const ctx = makeCtx();
  cleanupAfter(t, ctx);

  const fakeTok = 'ghp_' + '1234567890abcdef1234';
  const row = await exceptions.record(
    ctx,
    {
      type: 'cli-writeback',
      target: 'acct-a',
      detail: 'failed for alice@example.com in ' + ctx.home + '/proj and /Users/other/dir token=' + fakeTok,
    },
    { nowMs: 1700000000000, notify: false },
  );

  const serialized =
    JSON.stringify(exceptions.list(ctx)) + '\n' + fs.readFileSync(exceptions.exceptionsPath(ctx), 'utf8');
  assert.strictEqual(serialized.indexOf('alice@example.com'), -1, 'email stripped');
  assert.strictEqual(serialized.indexOf(ctx.home), -1, 'ctx.home stripped');
  assert.strictEqual(serialized.indexOf('/Users/other'), -1, 'foreign home path stripped');
  assert.strictEqual(serialized.indexOf(fakeTok), -1, 'token stripped');
  assert.match(row.detail, /\[EMAIL\]/);
  assert.match(row.detail, /\[REDACTED\]/);
});

test('list() and close() on empty state are read-only and create no files', function (t) {
  const ctx = makeCtx();
  cleanupAfter(t, ctx);

  assert.deepStrictEqual(exceptions.list(ctx), []);
  assert.deepStrictEqual(exceptions.list(ctx, { open: true }), []);
  assert.strictEqual(exceptions.close(ctx, 'all-exhausted', 'claude'), null);
  assert.strictEqual(fs.existsSync(path.join(ctx.configDir, 'agent')), false);
});

test('desktop-pending-long: respects 2h threshold with fake clock and closes when journal flow closes', async function (t) {
  const ctx = makeCtx();
  cleanupAfter(t, ctx);

  const t0 = Date.parse('2026-12-01T08:00:00.000Z');
  const flow = journal.open(ctx, { id: 'flow-1', target: 'acct-b', step: 'turn-wait', nowMs: t0 });

  // 1h 59m later: not stale yet, writes nothing.
  await exceptions.sweepDesktopPending(ctx, { nowMs: t0 + 119 * 60 * 1000, notify: false });
  assert.strictEqual(exceptions.list(ctx, { open: true }).length, 0);
  assert.strictEqual(fs.existsSync(exceptions.exceptionsPath(ctx)), false);

  // 2h 01m later: stale -> recorded once.
  const notifications = [];
  const notifier = async function (_c, ev, p) {
    notifications.push({ ev: ev, p: p });
    return { sent: true };
  };
  await exceptions.sweepDesktopPending(ctx, { nowMs: t0 + 121 * 60 * 1000, notify: notifier });
  let openRows = exceptions.list(ctx, { open: true });
  assert.strictEqual(openRows.length, 1);
  assert.strictEqual(openRows[0].type, 'desktop-pending-long');
  assert.strictEqual(openRows[0].target, 'acct-b');
  assert.strictEqual(notifications.length, 1);

  // Another sweep updates lastSeen, no duplicate notification.
  await exceptions.sweepDesktopPending(ctx, { nowMs: t0 + 130 * 60 * 1000, notify: notifier });
  openRows = exceptions.list(ctx, { open: true });
  assert.strictEqual(openRows.length, 1);
  assert.strictEqual(openRows[0].lastSeen, new Date(t0 + 130 * 60 * 1000).toISOString());
  assert.strictEqual(notifications.length, 1);

  // Close the journal flow -> next sweep closes the exception.
  journal.close(ctx, flow.id, 'completed', { nowMs: t0 + 135 * 60 * 1000 });
  await exceptions.sweepDesktopPending(ctx, { nowMs: t0 + 136 * 60 * 1000, notify: notifier });
  assert.strictEqual(exceptions.list(ctx, { open: true }).length, 0);
  const allRows = exceptions.list(ctx);
  assert.strictEqual(allRows.length, 1);
  assert.strictEqual(allRows[0].closed, true);
});

test('autoswitch producer: records all-exhausted and needs-relogin, closes when cleared, and swallows writer errors', async function (t) {
  const ctx = makeCtx();
  cleanupAfter(t, ctx);

  writeClaude(ctx, { oauthAccount: { emailAddress: 'acct-a@example.com' }, userID: 'u1' });
  ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: 'TA' } }));
  core.addCurrent(ctx, 'acct-a');

  writeClaude(ctx, { oauthAccount: { emailAddress: 'acct-b@example.com' }, userID: 'u2' });
  ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: 'TB' } }));
  core.addCurrent(ctx, 'acct-b'); // active

  const t0 = Date.parse('2026-12-01T12:00:00.000Z');

  // 1. Both accounts exhausted -> no-candidate -> records all-exhausted.
  const rExhausted = await autosw.tick(ctx, {
    threshold: 95,
    nowMs: t0,
    cacheTtlMs: 0,
    fetch: fakeFetch({
      TB: { status: 200, body: usageBody(99, 99) },
      TA: { status: 200, body: usageBody(98, 98) },
    }),
  });
  assert.strictEqual(rExhausted.state, 'no-candidate');
  assert.strictEqual(
    exceptions.list(ctx, { open: true }).some((e) => e.type === 'all-exhausted' && e.target === 'claude'),
    true,
  );

  // 2. Active account recovers below threshold -> all-exhausted closes.
  const rBelow = await autosw.tick(ctx, {
    threshold: 95,
    nowMs: t0 + 10000,
    cacheTtlMs: 0,
    fetch: fakeFetch({
      TB: { status: 200, body: usageBody(10, 20) },
      TA: { status: 200, body: usageBody(10, 20) },
    }),
  });
  assert.strictEqual(rBelow.state, 'below');
  assert.strictEqual(
    exceptions.list(ctx, { open: true }).some((e) => e.type === 'all-exhausted'),
    false,
  );

  // 3. Active login rejected (401, non-aged) -> needs-relogin recorded for active account.
  ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: 'TB', expiresAt: t0 + 3600000 } }));
  const rRejected = await autosw.tick(ctx, {
    threshold: 95,
    nowMs: t0 + 20000,
    cacheTtlMs: 0,
    fetch: fakeFetch({
      TB: { status: 401, body: {} },
      TA: { status: 200, body: usageBody(99, 99) },
    }),
  });
  assert.strictEqual(rRejected.state, 'no-candidate');
  assert.strictEqual(rRejected.basis, 'rejected');
  assert.strictEqual(
    exceptions.list(ctx, { open: true }).some((e) => e.type === 'needs-relogin' && e.target === 'acct-b'),
    true,
  );

  // 4. A throwing exceptions writer never breaks autoswitch.tick.
  const rSwallow = await autosw.tick(ctx, {
    threshold: 95,
    nowMs: t0 + 30000,
    cacheTtlMs: 0,
    fetch: fakeFetch({
      TB: { status: 200, body: usageBody(15, 25) },
    }),
    exceptions: {
      record: async function () {
        throw new Error('disk full');
      },
      close: function () {
        throw new Error('disk full');
      },
      sweepDesktopPending: async function () {
        throw new Error('disk full');
      },
    },
  });
  assert.strictEqual(rSwallow.state, 'below');
});
