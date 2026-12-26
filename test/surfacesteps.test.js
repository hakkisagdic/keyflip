import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as surfacesteps from '../src/surfacesteps.js';
import * as antigravity from '../src/antigravity.js';
import * as config from '../src/config.js';
import * as ledger from '../src/ledger.js';
import * as lock from '../src/lock.js';
import { makeCtx } from './helpers.js';

const NOW_MS = Date.UTC(2026, 0, 1, 12, 0, 0);

function fakeKeychain(initialToken) {
  const state = { current: initialToken || null, writes: [] };
  return {
    state: state,
    adapter: {
      read: async function () {
        if (!state.current) return { found: false };
        return { found: true, token: state.current };
      },
      write: async function (tok) {
        state.writes.push(tok);
        state.current = tok;
        return true;
      },
      remove: async function () {
        state.current = null;
        return true;
      },
    },
  };
}

function usagePayload(geminiLeftFrac, cgLeftFrac, resetIso) {
  return JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-weekly',
                window: 'weekly',
                remaining_fraction: geminiLeftFrac,
                reset_time: resetIso || '2026-01-03T00:00:00Z',
              },
              {
                id: 'gemini-5h',
                window: '5h',
                remaining_fraction: geminiLeftFrac,
                reset_time: '2026-01-01T16:00:00Z',
              },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              {
                id: '3p-weekly',
                window: 'weekly',
                remaining_fraction: cgLeftFrac,
                reset_time: '2026-01-02T12:00:00Z',
              },
            ],
          },
        ],
      },
    },
  });
}

async function setupTwoAccounts(ctx, kc) {
  const tokA = JSON.stringify({ email: 'a@example.com', access_token: 'tok-' + 'a' });
  const tokB = JSON.stringify({ email: 'b@example.com', access_token: 'tok-' + 'b' });
  kc.state.current = tokB;
  await antigravity.capture(ctx, 'acct-b', { keychain: kc.adapter });
  kc.state.current = tokA;
  await antigravity.capture(ctx, 'acct-a', { keychain: kc.adapter }); // active = acct-a
  return { tokA: tokA, tokB: tokB };
}

test('K8: onTick and afterSwitch are no-ops when autoswitch.surfaces lacks antigravity', async function () {
  const ctx = makeCtx();
  const kc = fakeKeychain();
  await setupTwoAccounts(ctx, kc);
  let calls = 0;
  const runner = async function () {
    calls += 1;
    return { code: 1, stdout: '' };
  };

  assert.strictEqual(await surfacesteps.onTick(ctx, { runner: runner, keychain: kc.adapter }), null);
  assert.strictEqual(
    await surfacesteps.afterSwitch(ctx, { from: 'c1', to: 'c2' }, { runner: runner, keychain: kc.adapter }),
    null,
  );
  assert.strictEqual(calls, 0);
  assert.strictEqual(kc.state.writes.length, 0);
});

test('K2: Gemini pool >= threshold, no agy process, candidate available -> switches and verifies /usage', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'autoswitch.surfaces', 'claude,antigravity');
  const kc = fakeKeychain();
  const toks = await setupTwoAccounts(ctx, kc);

  // acct-b has fresh headroom (20% used)
  antigravity.writeLastUsage(ctx, 'acct-b', {
    readAt: new Date(NOW_MS - 5 * 60 * 1000).toISOString(),
    credits: 10,
    groups: {
      gemini: { windows: { weekly: { used: 20, left: 80, resetsAt: '2026-01-03T00:00:00Z', disabled: false } } },
    },
  });

  const pgrepArgs = [];
  const runner = async function (cmd, args) {
    if (cmd === 'pgrep') {
      pgrepArgs.push(args);
      return { code: 1, stdout: '', stderr: '' };
    }
    if (cmd === 'agy' && args.indexOf('/usage') !== -1) {
      // acct-a is at 96% used; after switch acct-b is at 20% used
      const isB = kc.state.current === toks.tokB;
      return { code: 0, stdout: usagePayload(isB ? 0.8 : 0.04, 0.9), stderr: '' };
    }
    if (cmd === 'agy' && args.indexOf('/credits') !== -1) {
      return { code: 0, stdout: JSON.stringify({ status: 'SUCCESS', command: { data: { remaining_credits: 10 } } }) };
    }
    return { code: 1, stdout: '', stderr: '' };
  };

  const res = await surfacesteps.onTick(ctx, { runner: runner, keychain: kc.adapter, nowMs: NOW_MS });
  assert.strictEqual(res.event, 'agy-switched');
  assert.strictEqual(res.antigravity.from, 'acct-a');
  assert.strictEqual(res.antigravity.to, 'acct-b');
  assert.strictEqual(res.antigravity.verified, true);
  assert.deepStrictEqual(pgrepArgs, [['-x', 'agy']]);
  assert.strictEqual(antigravity.activeSlug(ctx), 'acct-b');
  assert.strictEqual(kc.state.current, toks.tokB);
});

test('K2: running agy process defers switch to pending.json and retries on next tick', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'autoswitch.surfaces', 'antigravity');
  const kc = fakeKeychain();
  const toks = await setupTwoAccounts(ctx, kc);

  antigravity.writeLastUsage(ctx, 'acct-b', {
    readAt: new Date(NOW_MS - 2 * 60 * 1000).toISOString(),
    credits: 5,
    groups: {
      gemini: { windows: { weekly: { used: 10, left: 90, resetsAt: '2026-01-03T00:00:00Z', disabled: false } } },
    },
  });

  let agyRunning = true;
  const runner = async function (cmd, args) {
    if (cmd === 'pgrep') {
      return agyRunning ? { code: 0, stdout: '12345\n', stderr: '' } : { code: 1, stdout: '', stderr: '' };
    }
    if (cmd === 'agy' && args.indexOf('/usage') !== -1) {
      const isB = kc.state.current === toks.tokB;
      return { code: 0, stdout: usagePayload(isB ? 0.9 : 0.02, 0.9), stderr: '' };
    }
    if (cmd === 'agy' && args.indexOf('/credits') !== -1) {
      return { code: 0, stdout: '5' };
    }
    return { code: 1, stdout: '', stderr: '' };
  };

  const first = await surfacesteps.onTick(ctx, { runner: runner, keychain: kc.adapter, nowMs: NOW_MS });
  assert.strictEqual(first.event, 'agy-switch-pending');
  assert.strictEqual(antigravity.activeSlug(ctx), 'acct-a');
  assert.strictEqual(kc.state.current, toks.tokA);
  const pending = surfacesteps.readPending(ctx);
  assert.ok(pending);
  assert.strictEqual(pending.to, 'acct-b');

  // Next tick: agy has exited -> pending switch executes
  agyRunning = false;
  const second = await surfacesteps.onTick(ctx, { runner: runner, keychain: kc.adapter, nowMs: NOW_MS + 60000 });
  assert.strictEqual(second.event, 'agy-switched');
  assert.strictEqual(antigravity.activeSlug(ctx), 'acct-b');
  assert.strictEqual(kc.state.current, toks.tokB);
  assert.strictEqual(surfacesteps.readPending(ctx), null);
});

test('pickCandidate ranks stale candidates with past resetsAt ahead of future resetsAt', function () {
  const captures = [
    {
      slug: 'active-a',
      lastUsage: { readAt: new Date(NOW_MS).toISOString(), groups: { gemini: { windows: { weekly: { used: 99 } } } } },
    },
    {
      slug: 'stale-future',
      lastUsage: {
        readAt: new Date(NOW_MS - 60 * 60 * 1000).toISOString(),
        groups: {
          gemini: {
            windows: {
              weekly: { used: 80, left: 20, resetsAt: new Date(NOW_MS + 3600 * 1000).toISOString(), disabled: false },
            },
          },
        },
      },
    },
    {
      slug: 'stale-past',
      lastUsage: {
        readAt: new Date(NOW_MS - 60 * 60 * 1000).toISOString(),
        groups: {
          gemini: {
            windows: {
              weekly: { used: 98, left: 2, resetsAt: new Date(NOW_MS - 60 * 1000).toISOString(), disabled: false },
            },
          },
        },
      },
    },
  ];
  const picked = surfacesteps.pickCandidate(captures, 'active-a', 'gemini', 95, NOW_MS);
  assert.ok(picked);
  assert.strictEqual(picked.slug, 'stale-past');
});

test('K3: Claude and GPT pool exhaustion does not switch accounts and returns lane-move', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'autoswitch.surfaces', 'claude,antigravity');
  const kc = fakeKeychain();
  const toks = await setupTwoAccounts(ctx, kc);

  const recorded = [];
  const runner = async function (cmd, args) {
    if (cmd === 'agy' && args.indexOf('/usage') !== -1) {
      // Gemini has plenty of headroom (40% used), Claude+GPT is at 100% used
      return { code: 0, stdout: usagePayload(0.6, 0), stderr: '' };
    }
    if (cmd === 'agy' && args.indexOf('/credits') !== -1) return { code: 0, stdout: '0' };
    return { code: 1, stdout: '', stderr: '' };
  };

  const res = await surfacesteps.onTick(ctx, {
    runner: runner,
    keychain: kc.adapter,
    nowMs: NOW_MS,
    exceptions: {
      record: async function (_c, ev) {
        recorded.push(ev);
      },
    },
  });
  assert.strictEqual(res.event, 'lane-move');
  assert.strictEqual(res.antigravity.switched, false);
  assert.strictEqual(antigravity.activeSlug(ctx), 'acct-a');
  assert.strictEqual(kc.state.current, toks.tokA);
  assert.strictEqual(kc.state.writes.length, 0);
  assert.strictEqual(recorded.length, 1);
  assert.strictEqual(recorded[0].event, 'lane-move');
});

test('K7: failed /usage re-read after switch rolls back to previous capture', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'autoswitch.surfaces', 'antigravity');
  const kc = fakeKeychain();
  const toks = await setupTwoAccounts(ctx, kc);

  antigravity.writeLastUsage(ctx, 'acct-b', {
    readAt: new Date(NOW_MS - 5 * 60 * 1000).toISOString(),
    credits: 0,
    groups: {
      gemini: { windows: { weekly: { used: 10, left: 90, resetsAt: '2026-01-03T00:00:00Z', disabled: false } } },
    },
  });

  const runner = async function (cmd, args) {
    if (cmd === 'pgrep') return { code: 1, stdout: '', stderr: '' };
    if (cmd === 'agy' && args.indexOf('/usage') !== -1) {
      if (kc.state.current === toks.tokB) {
        return { code: 1, stdout: 'broken', stderr: 'err' };
      }
      return { code: 0, stdout: usagePayload(0.01, 0.8), stderr: '' };
    }
    if (cmd === 'agy' && args.indexOf('/credits') !== -1) return { code: 0, stdout: '0' };
    return { code: 1, stdout: '', stderr: '' };
  };

  const res = await surfacesteps.onTick(ctx, { runner: runner, keychain: kc.adapter, nowMs: NOW_MS });
  assert.strictEqual(res.event, 'agy-switch-failed');
  assert.strictEqual(res.antigravity.rolledBack, true);
  assert.strictEqual(antigravity.activeSlug(ctx), 'acct-a');
  assert.strictEqual(kc.state.current, toks.tokA);
  assert.strictEqual(fs.existsSync(path.join(ctx.configDir, 'surfaces', 'antigravity', 'pending.json')), false);
});

// FAB-3513: a saved login that failed its post-switch reading is held back.
async function setupDeadB(ctx, kc) {
  const tokA = JSON.stringify({ email: 'a@example.com', access_token: 'tok-FAKE-a' });
  const tokB = JSON.stringify({ email: 'b@example.com', access_token: 'tok-FAKE-b' });
  kc.state.current = tokB;
  await antigravity.capture(ctx, 'acct-b', { keychain: kc.adapter });
  kc.state.current = tokA;
  await antigravity.capture(ctx, 'acct-a', { keychain: kc.adapter });
  antigravity.writeLastUsage(ctx, 'acct-b', {
    readAt: new Date(NOW_MS - 5 * 60 * 1000).toISOString(),
    credits: 0,
    groups: {
      gemini: { windows: { weekly: { used: 10, left: 90, resetsAt: '2026-01-03T00:00:00Z', disabled: false } } },
    },
  });
  const runner = async function (cmd, args) {
    if (cmd === 'pgrep') return { code: 1, stdout: '', stderr: '' };
    if (cmd === 'agy' && args.indexOf('/usage') !== -1) {
      if (kc.state.current === tokB) return { code: 1, stdout: 'broken', stderr: 'err' };
      return { code: 0, stdout: usagePayload(0.01, 0.8), stderr: '' };
    }
    if (cmd === 'agy' && args.indexOf('/credits') !== -1) return { code: 0, stdout: '0' };
    return { code: 1, stdout: '', stderr: '' };
  };
  return { tokA: tokA, tokB: tokB, runner: runner };
}

function countWrites(kc, tok) {
  return kc.state.writes.filter(function (w) {
    return w === tok;
  }).length;
}

test('FAB-3513: a login that failed its reading after a switch is not written again on the next tick', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'autoswitch.surfaces', 'antigravity');
  const kc = fakeKeychain();
  const s = await setupDeadB(ctx, kc);
  kc.state.writes.length = 0;

  const r1 = await surfacesteps.onTick(ctx, { runner: s.runner, keychain: kc.adapter, nowMs: NOW_MS });
  assert.strictEqual(r1.event, 'agy-switch-failed');
  assert.strictEqual(r1.antigravity.held, true);
  assert.ok(antigravity.loginFailed(ctx, 'acct-b', NOW_MS + 1000));

  const r2 = await surfacesteps.onTick(ctx, { runner: s.runner, keychain: kc.adapter, nowMs: NOW_MS + 600000 });
  assert.strictEqual(r2.event, 'no-candidate');
  assert.strictEqual(countWrites(kc, s.tokB), 1);
  assert.strictEqual(kc.state.current, s.tokA);

  // the hold ends after 24 hours: one more try
  const later = NOW_MS + antigravity.LOGIN_FAILED_HOLD_MS + 1;
  const r3 = await surfacesteps.onTick(ctx, { runner: s.runner, keychain: kc.adapter, nowMs: later });
  assert.strictEqual(r3.event, 'agy-switch-failed');
  assert.strictEqual(countWrites(kc, s.tokB), 2);
  assert.strictEqual(kc.state.current, s.tokA);
});

test('FAB-3513: a write that throws is not a dead login and leaves no hold', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'autoswitch.surfaces', 'antigravity');
  const kc = fakeKeychain();
  const s = await setupDeadB(ctx, kc);
  kc.adapter.write = async function () {
    throw new Error('keychain write refused');
  };
  const r = await surfacesteps.onTick(ctx, { runner: s.runner, keychain: kc.adapter, nowMs: NOW_MS });
  assert.strictEqual(r.event, 'agy-switch-failed');
  assert.strictEqual(r.antigravity.rolledBack, false);
  assert.strictEqual(
    fs.existsSync(path.join(ctx.configDir, 'surfaces', 'antigravity', 'acct-b', 'login-failed.json')),
    false,
  );
});

test('FAB-3513: a pending switch to a held login is dropped and nothing is written', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'autoswitch.surfaces', 'antigravity');
  const kc = fakeKeychain();
  const s = await setupDeadB(ctx, kc);
  assert.strictEqual(antigravity.markLoginFailed(ctx, 'acct-b', NOW_MS), true);
  const pendingPath = path.join(ctx.configDir, 'surfaces', 'antigravity', 'pending.json');
  fs.writeFileSync(
    pendingPath,
    JSON.stringify({ from: 'acct-a', to: 'acct-b', pool: 'gemini', reason: 'threshold', requestedAt: 'x' }),
  );
  kc.state.writes.length = 0;
  const r = await surfacesteps.onTick(ctx, { runner: s.runner, keychain: kc.adapter, nowMs: NOW_MS + 60000 });
  assert.strictEqual(r.event, 'no-candidate');
  assert.strictEqual(kc.state.writes.length, 0);
  assert.strictEqual(fs.existsSync(pendingPath), false);
});

test('FAB-3513: a reading without an answer goes back but does not hold the login', async function () {
  const misses = [
    { code: 1, stdout: '', stderr: '', timedOut: true },
    { code: 1, stdout: '', stderr: '', error: new Error('spawn agy ENOENT') },
    { code: 1, stdout: '', stderr: 'dial tcp: lookup example.invalid: no such host' },
  ];
  for (const miss of misses) {
    const ctx = makeCtx();
    config.set(ctx, 'autoswitch.surfaces', 'antigravity');
    const kc = fakeKeychain();
    const s = await setupDeadB(ctx, kc);
    const runner = async (cmd, args) =>
      cmd === 'agy' && args.indexOf('/usage') !== -1 && kc.state.current === s.tokB ? miss : s.runner(cmd, args);
    const r = await surfacesteps.onTick(ctx, { runner: runner, keychain: kc.adapter, nowMs: NOW_MS });
    assert.strictEqual(r.event, 'agy-switch-failed');
    assert.deepStrictEqual([r.antigravity.rolledBack, r.antigravity.held], [true, false]);
    assert.strictEqual(antigravity.loginFailed(ctx, 'acct-b', NOW_MS + 1000), null);
  }
});

test('FAB-3513: the agy step switches only under the lock, and what it read before the lock is looked at again', async function () {
  const start = async function (atPgrep) {
    const ctx = makeCtx();
    config.set(ctx, 'autoswitch.surfaces', 'antigravity');
    const kc = fakeKeychain();
    const toks = await setupTwoAccounts(ctx, kc);
    antigravity.writeLastUsage(ctx, 'acct-b', {
      readAt: new Date(NOW_MS - 2 * 60 * 1000).toISOString(),
      groups: { gemini: { windows: { weekly: { used: 10, left: 90, resetsAt: '2026-01-03T00:00:00Z' } } } },
    });
    const fresh = [];
    const runner = async function (cmd, args) {
      if (cmd === 'pgrep') {
        if (atPgrep) await atPgrep(ctx, kc, toks);
        return { code: 1, stdout: '', stderr: '' };
      }
      if (cmd === 'agy' && args.indexOf('/usage') !== -1) {
        const isB = kc.state.current === toks.tokB;
        if (isB) assert.strictEqual(lock.tryAcquire(ctx.configDir), null, 'the way back is under the same lock');
        const left = isB || fresh.includes(kc.state.current) ? 0.9 : 0.02;
        return { code: 0, stdout: usagePayload(left, 0.9), stderr: '' };
      }
      return { code: 1, stdout: '', stderr: '' };
    };
    const tick = (laterMs = 0) =>
      surfacesteps.onTick(ctx, { runner: runner, keychain: kc.adapter, nowMs: NOW_MS + laterMs });
    return { ctx, kc, toks, tick, fresh };
  };

  let s = await start(null);
  const other = lock.tryAcquire(s.ctx.configDir);
  const wait = await s.tick();
  assert.deepStrictEqual([wait.event, wait.antigravity.reason], ['agy-switch-pending', 'another keyflip is at work']);
  assert.strictEqual(s.kc.state.current, s.toks.tokA);
  other.release();
  assert.strictEqual((await s.tick()).event, 'agy-switched');
  lock.tryAcquire(s.ctx.configDir).release(); // it was let go

  s = await start((ctx) => antigravity.removeCapture(ctx, 'acct-b'));
  assert.strictEqual((await s.tick()).antigravity.reason, 'changed-meanwhile');
  s = await start((ctx, kc, toks) => antigravity.switchTo(ctx, 'acct-b', { keychain: kc.adapter }));
  assert.strictEqual((await s.tick()).antigravity.reason, 'changed-meanwhile');

  // Put off, and then a person moved agy to a third account: the switch that was put off is of no use any more.
  s = await start(null);
  const third = JSON.stringify({ email: 'c@example.com', access_token: 'tok-c' });
  s.kc.state.current = third;
  await antigravity.capture(s.ctx, 'acct-c', { keychain: s.kc.adapter });
  s.kc.state.current = s.toks.tokA;
  const busy = lock.tryAcquire(s.ctx.configDir);
  assert.strictEqual((await s.tick()).event, 'agy-switch-pending');
  busy.release();
  await antigravity.switchTo(s.ctx, 'acct-c', { keychain: s.kc.adapter });
  s.fresh.push(third);
  assert.strictEqual((await s.tick()).event, 'below');
  assert.strictEqual(s.kc.state.current, third);
  assert.strictEqual(surfacesteps.readPending(s.ctx), null);

  // The same when the spent account's saved copy was removed meanwhile: whom the switch was meant for stays on record.
  s = await start(null);
  s.kc.state.current = third;
  await antigravity.capture(s.ctx, 'acct-c', { keychain: s.kc.adapter });
  s.kc.state.current = s.toks.tokA;
  const held = lock.tryAcquire(s.ctx.configDir);
  assert.strictEqual((await s.tick()).event, 'agy-switch-pending');
  antigravity.removeCapture(s.ctx, 'acct-a');
  assert.strictEqual((await s.tick()).event, 'agy-switch-pending');
  assert.strictEqual(surfacesteps.readPending(s.ctx).from, 'acct-a');
  held.release();
  s.kc.state.current = third;
  s.fresh.push(third);
  assert.strictEqual((await s.tick()).event, 'below');
  assert.strictEqual(s.kc.state.current, third);

  // The keychain gives no answer: who is signed in is not known, so the switch that was put off stays, and nothing moves.
  s = await start(null);
  s.kc.state.current = third;
  await antigravity.capture(s.ctx, 'acct-c', { keychain: s.kc.adapter });
  s.kc.state.current = s.toks.tokA;
  const lockedOut = lock.tryAcquire(s.ctx.configDir);
  assert.strictEqual((await s.tick()).event, 'agy-switch-pending');
  lockedOut.release();
  await antigravity.switchTo(s.ctx, 'acct-c', { keychain: s.kc.adapter }); // active.json names c now
  s.kc.state.current = s.toks.tokA; // and the person signed in to a in agy itself
  const kept = surfacesteps.readPending(s.ctx);
  const answer = s.kc.adapter.read;
  s.kc.adapter.read = async () => ({ found: false, error: 'no answer' });
  const mute = await s.tick();
  assert.deepStrictEqual([mute.event, mute.antigravity.reason], ['unknown', 'keychain-no-answer']);
  assert.deepStrictEqual(surfacesteps.readPending(s.ctx), kept);
  s.kc.adapter.read = answer;
  assert.strictEqual((await s.tick()).event, 'agy-switched');

  // The keychain falls silent only at the second look, under the lock: put off as well, and since when stays on record.
  let silent = null;
  s = await start(() => silent && silent());
  const shut = lock.tryAcquire(s.ctx.configDir);
  assert.strictEqual((await s.tick()).event, 'agy-switch-pending');
  shut.release();
  const since = surfacesteps.readPending(s.ctx);
  const speak = s.kc.adapter.read;
  silent = () => (s.kc.adapter.read = async () => ({ found: false, error: 'no answer' }));
  const HOUR = 3600 * 1000;
  const second = await s.tick(23 * HOUR);
  assert.deepStrictEqual(
    [second.event, second.antigravity.reason],
    ['agy-switch-pending', 'the keychain gave no answer'],
  );
  assert.deepStrictEqual(surfacesteps.readPending(s.ctx), since);
  // The clock was put back since: a date that lies ahead says nothing, so the quota is read again here too.
  const pendingFile = path.join(s.ctx.configDir, 'surfaces', 'antigravity', 'pending.json');
  const waiting = fs.readFileSync(pendingFile, 'utf8');
  silent = null;
  s.kc.adapter.read = speak;
  s.fresh.push(s.toks.tokA);
  assert.strictEqual((await s.tick(-HOUR)).event, 'below');
  assert.strictEqual(surfacesteps.readPending(s.ctx), null);
  fs.writeFileSync(pendingFile, waiting);
  // After a day the quota is read again first: the account that was spent has some, so nothing moves.
  assert.strictEqual((await s.tick(24 * HOUR)).event, 'below');
  assert.strictEqual(s.kc.state.current, s.toks.tokA);
  assert.strictEqual(surfacesteps.readPending(s.ctx), null);

  // The login in place is in no saved copy: where it is kept is in the answer and in the ledger.
  s = await start(null);
  const strong = JSON.stringify({ email: 'a@example.com', token: { refresh_token: 'RT-FAKE-a' } });
  fs.writeFileSync(path.join(s.ctx.configDir, 'surfaces', 'antigravity', 'acct-a', 'token.json'), strong);
  const moved = await s.tick();
  assert.strictEqual(moved.event, 'agy-switched');
  assert.strictEqual(moved.antigravity.kept.length, 1);
  const lines = ledger.query(s.ctx, { kind: 'limit.switch' });
  assert.ok(lines[0].reason.endsWith(moved.antigravity.kept[0]), lines[0].reason);
});
