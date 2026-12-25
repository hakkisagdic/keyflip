// Multi-surface autoswitch steps (Antigravity).
// Dynamically loaded by autoswitch.js (`afterSwitch` and `onTick`).
// Switches Antigravity captures only when `autoswitch.surfaces` lists `antigravity`,
// the configured pool (default `gemini`) crosses `autoswitch.antigravity.threshold`,
// and no `agy` process is running (`pgrep -x agy`, list-only). When Claude/GPT models
// hit the limit, never switches account; returns `{ event: 'lane-move' }` and records
// the exception when `exceptions.js` is present.
import fs from 'fs';
import path from 'path';
import { run as execRun } from './exec.js';
import * as config from './config.js';
import * as antigravity from './antigravity.js';
import * as agyusage from './agyusage.js';
import * as ledger from './ledger.js';
import * as lock from './lock.js';
import { hasKeychainConsent } from './keychainconsent.js';
import { writeJsonStable } from './fsutil.js';

const STALE_MS = 30 * 60 * 1000;
const NOTICE_MS = 6 * 3600 * 1000;
// The longest that a switch with its reading and the way back takes; a command that waits for the lock is told so.
const SWITCH_MS = 3 * 60 * 1000;

function defaultRunner(cmd, args, opts) {
  const timeoutMs = (opts && opts.timeoutMs) || 5000;
  return execRun(cmd, args || [], undefined, { timeoutMs: timeoutMs });
}

function runnerOf(ctx, opts) {
  if (opts && typeof opts.runner === 'function') return opts.runner;
  if (ctx && typeof ctx.runner === 'function') return ctx.runner;
  return defaultRunner;
}

// The runner handed to agyusage.readUsage: only an injected one. With none, agyusage uses its own detached,
// terminal-less runner; the shared defaultRunner above (spawnSync, inherits the controlling terminal) would let
// agy open a browser login on the owner's screen when its silent login fails.
function agyRunnerOf(ctx, opts) {
  if (opts && typeof opts.runner === 'function') return opts.runner;
  if (ctx && typeof ctx.runner === 'function') return ctx.runner;
  return undefined;
}

function nowMsOf(opts) {
  if (opts && typeof opts.now === 'function') return opts.now();
  if (opts && typeof opts.nowMs === 'number') return opts.nowMs;
  return Date.now();
}

function hasSurface(ctx, name) {
  const raw = config.get(ctx, 'autoswitch.surfaces');
  if (typeof raw !== 'string' || !raw.trim()) return false;
  const target = String(name || '').toLowerCase();
  return (
    raw
      .split(',')
      .map(function (s) {
        return s.trim().toLowerCase();
      })
      .filter(Boolean)
      .indexOf(target) !== -1
  );
}

function pendingPath(ctx) {
  return path.join(ctx.configDir, 'surfaces', 'antigravity', 'pending.json');
}

function noticePath(ctx) {
  return path.join(ctx.configDir, 'surfaces', 'antigravity', 'keychain-notice.json');
}

function readPending(ctx) {
  if (!ctx || !ctx.configDir) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(pendingPath(ctx), 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (typeof raw.to !== 'string' || !raw.to.trim()) return null;
    return raw;
  } catch (e) {
    return null;
  }
}

function writePending(ctx, req) {
  if (!ctx || !ctx.configDir) return;
  writeJsonStable(pendingPath(ctx), req, 0o600);
}

function clearPending(ctx) {
  if (!ctx || !ctx.configDir) return;
  try {
    fs.rmSync(pendingPath(ctx), { force: true });
  } catch (e) {
    /* ignore */
  }
}

// List-only check for an active `agy` process (`pgrep -x agy`). Never kills.
// Returns false only on explicit exit code 1 (no matching process); fail-safe true otherwise.
async function isAgyRunning(runner) {
  try {
    const r = await runner('pgrep', ['-x', 'agy'], { timeoutMs: 5000 });
    if (r && r.code === 1) return false;
    return true;
  } catch (e) {
    return true;
  }
}

// Choose the best alternative capture for `poolKey`:
//   Tier 1: fresh reading (<= 30m) with used < threshold (lowest used first)
//   Tier 2: stale reading (> 30m) whose resetsAt is already in the past (earliest reset first)
//   Tier 3: stale reading (> 30m) not past reset with used < threshold (lowest used first)
function pickCandidate(captures, active, poolKey, threshold, nowMs) {
  if (!Array.isArray(captures)) return null;
  const ranked = [];

  for (let i = 0; i < captures.length; i++) {
    const c = captures[i];
    if (!c || c.slug === active || !c.lastUsage) continue;
    const stats = agyusage.poolStats(c.lastUsage, poolKey);
    if (stats.used === null) continue;

    const readAtMs = typeof c.lastUsage.readAt === 'string' ? Date.parse(c.lastUsage.readAt) : NaN;
    const stale = !Number.isFinite(readAtMs) || nowMs - readAtMs > STALE_MS;
    const resetsAtMs = typeof stats.resetsAt === 'string' ? Date.parse(stats.resetsAt) : NaN;
    const resetPast = Number.isFinite(resetsAtMs) && resetsAtMs <= nowMs;

    if (stats.used >= threshold && !(stale && resetPast)) continue;

    const tier = !stale ? 0 : resetPast ? 1 : 2;
    ranked.push({
      capture: c,
      tier: tier,
      used: stats.used,
      resetsAtMs: Number.isFinite(resetsAtMs) ? resetsAtMs : Number.MAX_SAFE_INTEGER,
    });
  }

  if (!ranked.length) return null;
  ranked.sort(function (a, b) {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.tier === 1 && a.resetsAtMs !== b.resetsAtMs) return a.resetsAtMs - b.resetsAtMs;
    if (a.used !== b.used) return a.used - b.used;
    return String(a.capture.slug).localeCompare(String(b.capture.slug));
  });
  return ranked[0].capture;
}

async function recordLaneMove(ctx, ev, opts) {
  let mod = opts && opts.exceptions !== undefined ? opts.exceptions : null;
  if (mod === null) {
    try {
      mod = await import('./exceptions.js');
    } catch (e) {
      return false;
    }
  }
  if (!mod) return false;
  const fn =
    typeof mod.record === 'function'
      ? mod.record
      : typeof mod.append === 'function'
        ? mod.append
        : typeof mod.write === 'function'
          ? mod.write
          : null;
  if (!fn) return false;
  try {
    await fn(ctx, ev);
    return true;
  } catch (e) {
    return false;
  }
}

const PENDING_MAX_MS = 24 * 3600 * 1000;

async function executeSwitch(ctx, fromSlug, toSlug, pool, opts) {
  const later = function (why) {
    writePending(ctx, {
      from: fromSlug || (opts && opts.meantFor) || null,
      to: toSlug,
      pool: pool,
      reason: (opts && opts.reason) || 'threshold',
      requestedAt: (opts && opts.putOffAt) || new Date(nowMsOf(opts)).toISOString(),
    });
    return {
      surface: 'antigravity',
      event: 'agy-switch-pending',
      from: fromSlug,
      to: toSlug,
      pool: pool,
      pending: true,
      reason: why,
    };
  };
  if (await isAgyRunning(runnerOf(ctx, opts))) return later('agy is running');
  // As a switch that a person asks for: under keyflip's lock, or an account removed meanwhile would be written back.
  const held = lock.tryAcquire(ctx.configDir, { what: 'moving agy to another account', forMs: SWITCH_MS });
  if (!held) return later('another keyflip is at work');
  try {
    // What was read before the lock may be old: another keyflip can have moved agy or removed the account.
    const live = await antigravity.liveAccount(ctx, { keychain: opts && opts.keychain });
    if (live.unanswered) return later('the keychain gave no answer');
    const there = antigravity.listCaptures(ctx).some((c) => c.slug === toSlug);
    if (!there || (live.slug && live.slug !== fromSlug)) {
      clearPending(ctx);
      return { surface: 'antigravity', event: 'noop', reason: 'changed-meanwhile', from: fromSlug, to: toSlug };
    }
    return await moveAndCheck(ctx, fromSlug, toSlug, pool, opts);
  } finally {
    held.release();
  }
}

// Where the logins are that a switch put aside: nobody is there to read what it says, the ledger keeps it.
function tellAside(ctx, toSlug, result, kept, nowMs) {
  const dirs = kept.filter(Boolean);
  if (!dirs.length) return {};
  const reason = 'the login in place was in no saved copy, kept in ' + dirs.join(' and ');
  ledger.append(
    ctx,
    { kind: 'limit.switch', tool: 'antigravity', surface: 'service', account: toSlug, result: result, reason: reason },
    { nowMs: nowMs },
  );
  return { kept: dirs };
}

// The switch itself; the caller holds the lock.
async function moveAndCheck(ctx, fromSlug, toSlug, pool, opts) {
  const nowMs = nowMsOf(opts);
  let moved = null;
  try {
    moved = await antigravity.switchTo(ctx, toSlug, {
      keychain: opts && opts.keychain,
      skipLogout: opts && opts.skipLogout,
    });
  } catch (e) {
    clearPending(ctx);
    return Object.assign(
      {
        surface: 'antigravity',
        event: 'agy-switch-failed',
        from: fromSlug,
        to: toSlug,
        pool: pool,
        verified: false,
        rolledBack: false,
      },
      tellAside(ctx, toSlug, 'error', [e && e.kept], nowMs),
    );
  }
  const aside = moved && moved.aside;

  const verify = await agyusage.readUsage(ctx, {
    runner: agyRunnerOf(ctx, opts),
    now: function () {
      return nowMs;
    },
    slug: toSlug,
    timeoutMs: opts && opts.timeoutMs,
    confirmRefusal: true,
  });

  if (verify && verify.status === 'ok') {
    clearPending(ctx);
    return Object.assign(
      { surface: 'antigravity', event: 'agy-switched', from: fromSlug, to: toSlug, pool: pool, verified: true },
      tellAside(ctx, toSlug, 'ok', [aside], nowMs),
    );
  }

  let rolledBack = false;
  let backKept = null;
  if (fromSlug) {
    try {
      await antigravity.switchTo(ctx, fromSlug, {
        keychain: opts && opts.keychain,
        skipLogout: opts && opts.skipLogout,
      });
      rolledBack = true;
    } catch (e) {
      rolledBack = false;
      backKept = e && e.kept;
    }
  }
  // The login was written and agy refused it: hold it back so the next check does not write it again. After the
  // rollback, because the rollback saves the live token back into this capture first. A reading that got no answer
  // (a timeout, agy not started) says nothing about the login and holds nothing.
  let held = false;
  try {
    held = !!verify && verify.refused === true && antigravity.markLoginFailed(ctx, toSlug, nowMs);
  } catch (e) {
    held = false;
  }
  clearPending(ctx);
  return Object.assign(
    {
      surface: 'antigravity',
      event: 'agy-switch-failed',
      from: fromSlug,
      to: toSlug,
      pool: pool,
      verified: false,
      rolledBack: rolledBack,
      held: held,
    },
    tellAside(ctx, toSlug, 'error', [aside, backKept], nowMs),
  );
}

// A background pass switches only with explicit Keychain consent: switchTo reads (`security -w`) and updates
// (`security -i`) the live agy item, and nobody is there to answer a permission window. Naming antigravity in
// `autoswitch.surfaces` is not consent. The pending request stays as it is, for a later consented run. One ledger
// notice per target and NOTICE_MS.
function skippedForConsent(ctx, fromSlug, toSlug, pool, nowMs) {
  const reason =
    'antigravity switch from ' +
    (fromSlug || 'the live login') +
    ' to ' +
    toSlug +
    ' skipped on macOS: Keychain consent required (set KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1 or run `keyflip antigravity switch ' +
    toSlug +
    '`)';
  let last = null;
  try {
    last = JSON.parse(fs.readFileSync(noticePath(ctx), 'utf8'));
  } catch {
    last = null;
  }
  if (!(last && last.to === toSlug && typeof last.at === 'number' && nowMs - last.at < NOTICE_MS)) {
    ledger.append(
      ctx,
      {
        kind: 'limit.switch',
        tool: 'antigravity',
        surface: 'service',
        account: toSlug,
        result: 'keychain-skipped',
        reason: reason,
      },
      { nowMs: nowMs },
    );
    writeJsonStable(noticePath(ctx), { to: toSlug, at: nowMs }, 0o600);
  }
  return {
    surface: 'antigravity',
    event: 'keychain-skipped',
    from: fromSlug,
    to: toSlug,
    pool: pool,
    reason: reason,
  };
}

async function tickSwitch(ctx, fromSlug, toSlug, pool, opts) {
  // an injected keychain adapter is not the macOS Keychain
  if (!opts.keychain && !hasKeychainConsent(ctx, opts))
    return skippedForConsent(ctx, fromSlug, toSlug, pool, nowMsOf(opts));
  return executeSwitch(ctx, fromSlug, toSlug, pool, opts);
}

async function onTick(ctx, opts) {
  opts = opts || {};
  if (!hasSurface(ctx, 'antigravity')) return null;

  const captures = antigravity.listCaptures(ctx);
  if (!captures.length) {
    return { antigravity: { surface: 'antigravity', event: 'noop', reason: 'no-captures' }, event: 'noop' };
  }

  const live = await antigravity.liveAccount(ctx, { keychain: opts.keychain });
  // Who is signed in is not known: a pending switch stays as it is, and no reading is stored for a wrong account.
  if (live.unanswered) {
    return {
      antigravity: { surface: 'antigravity', event: 'unknown', reason: 'keychain-no-answer' },
      event: 'unknown',
    };
  }
  const active = live.slug;
  const pool = agyusage.normalizePoolName(config.get(ctx, 'autoswitch.antigravity.pool'));
  const threshold = config.get(ctx, 'autoswitch.antigravity.threshold');
  const nowMs = nowMsOf(opts);
  const runner = runnerOf(ctx, opts);
  // A capture whose saved login was refused after a switch is not a target (24 h, or until captured again).
  const usableCaptures = captures.filter(function (c) {
    return !antigravity.loginFailed(ctx, c.slug, nowMs);
  });

  let pending = readPending(ctx);
  // It was meant for the account that was spent then: somebody has chosen another one since.
  const chosen = !!(pending && pending.from && active && active !== pending.from);
  // After a day the quota that it was made for says nothing any more: it is read again first.
  // A date that lies ahead (the clock was put back since) or cannot be read says nothing either.
  const age = pending ? nowMs - Date.parse(pending.requestedAt || '') : 0;
  const old = !(age >= 0 && age < PENDING_MAX_MS);
  if (pending && (chosen || old || antigravity.loginFailed(ctx, pending.to, nowMs))) {
    clearPending(ctx);
    pending = null;
  }
  if (pending) {
    const targetExists = captures.some(function (c) {
      return c.slug === pending.to;
    });
    if (targetExists && pending.to !== active) {
      const fromSlug =
        active ||
        (pending.from &&
        captures.some(function (c) {
          return c.slug === pending.from;
        })
          ? pending.from
          : null);
      // Whom it was meant for stays on record when that account's saved copy is gone, and since when it waits.
      const meant = Object.assign({}, opts, { meantFor: pending.from, putOffAt: pending.requestedAt });
      const step = await tickSwitch(ctx, fromSlug, pending.to, pending.pool || pool, meant);
      return { antigravity: step, event: step.event };
    }
    clearPending(ctx);
  }

  if (!active) {
    return { antigravity: { surface: 'antigravity', event: 'noop', reason: 'no-active-capture' }, event: 'noop' };
  }

  const usageRes = await agyusage.readUsage(ctx, {
    runner: agyRunnerOf(ctx, opts),
    now: function () {
      return nowMs;
    },
    slug: active,
    timeoutMs: opts.timeoutMs,
  });
  if (!usageRes || usageRes.status !== 'ok') {
    return { antigravity: { surface: 'antigravity', event: 'unknown', account: active }, event: 'unknown' };
  }
  await antigravity.renewCopy(ctx, active, { keychain: opts.keychain });

  const gem = agyusage.poolStats(usageRes, 'gemini');
  const cg = agyusage.poolStats(usageRes, 'claude_gpt');

  if (pool === 'claude_gpt') {
    if (cg.used !== null && cg.used >= threshold) {
      const ev = {
        event: 'lane-move',
        surface: 'antigravity',
        pool: 'claude_gpt',
        account: active,
        used: cg.used,
        threshold: threshold,
        at: new Date(nowMs).toISOString(),
      };
      await recordLaneMove(ctx, ev, opts);
      return {
        antigravity: {
          surface: 'antigravity',
          event: 'lane-move',
          pool: 'claude_gpt',
          account: active,
          used: cg.used,
          threshold: threshold,
          switched: false,
        },
        event: 'lane-move',
      };
    }
    return {
      antigravity: { surface: 'antigravity', event: 'below', pool: pool, account: active, used: cg.used },
      event: 'below',
    };
  }

  if (gem.used !== null && gem.used >= threshold) {
    const cand = pickCandidate(usableCaptures, active, pool, threshold, nowMs);
    if (!cand) {
      return {
        antigravity: { surface: 'antigravity', event: 'no-candidate', pool: pool, account: active, used: gem.used },
        event: 'no-candidate',
      };
    }
    const step = await tickSwitch(ctx, active, cand.slug, pool, opts);
    return { antigravity: step, event: step.event };
  }

  if (cg.used !== null && cg.used >= threshold) {
    const ev = {
      event: 'lane-move',
      surface: 'antigravity',
      pool: 'claude_gpt',
      account: active,
      used: cg.used,
      threshold: threshold,
      at: new Date(nowMs).toISOString(),
    };
    await recordLaneMove(ctx, ev, opts);
    return {
      antigravity: {
        surface: 'antigravity',
        event: 'lane-move',
        pool: 'claude_gpt',
        account: active,
        used: cg.used,
        threshold: threshold,
        switched: false,
      },
      event: 'lane-move',
    };
  }

  return {
    antigravity: { surface: 'antigravity', event: 'below', pool: pool, account: active, used: gem.used },
    event: 'below',
  };
}

async function afterSwitch(ctx, _ev, opts) {
  if (!hasSurface(ctx, 'antigravity')) return null;
  return onTick(ctx, opts);
}

export { STALE_MS, onTick, afterSwitch, pickCandidate, isAgyRunning, readPending, clearPending };
