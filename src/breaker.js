// Per-account circuit breaker (#7): an account that repeatedly fails (expired
// token, hard errors) trips OPEN and is skipped by autoswitch until a recovery
// window passes (HALF-OPEN trial); a success CLOSES it again. State persists in
// <configDir>/breakers.json so it survives across invocations. Passive usage
// polls must NOT reset breaker state — only real success/failure signals do.
import fs from 'fs';
import path from 'path';
import { writeJsonStable } from './fsutil.js';

const DEFAULTS = { failureThreshold: 4, recoveryMs: 60 * 1000, successesToClose: 2 };

function file(ctx) {
  return path.join(ctx.configDir, 'breakers.json');
}
function readAll(ctx) {
  try {
    const o = JSON.parse(fs.readFileSync(file(ctx), 'utf8'));
    return o && typeof o === 'object' ? o : {};
  } catch (e) {
    return {};
  }
}
function writeAll(ctx, all) {
  try {
    writeJsonStable(file(ctx), all, 0o600);
  } catch (e) {
    /* best effort */
  }
}

function entry(all, name) {
  if (!all[name]) all[name] = { state: 'closed', failures: 0, successes: 0, openedAt: 0 };
  return all[name];
}

// --- per-account cooldown (#11) -------------------------------------------------
// The breaker is a LONG-horizon signal (4 failures open it for a full minute). A
// single authoritative "come back at T" from upstream (429 + Retry-After, a
// billing block, an expired token) should take an account out of rotation at
// once without waiting to trip that breaker. Cooldown lives in the SAME
// breakers.json entry (cooldownUntil/cooldownKind) so no new state file — and no
// new RESERVED_FILES entry — is introduced. lastUsedAt is the LRU key (#9).

function markCooldown(ctx, name, ms, kind, opts) {
  opts = opts || {};
  const now = opts.nowMs !== undefined ? opts.nowMs : Date.now();
  const until = now + Math.max(0, Number(ms) || 0);
  const all = readAll(ctx);
  const e = entry(all, name);
  if (!ms) {
    delete e.cooldownUntil;
    delete e.cooldownKind;
    delete e.cooldownAt;
    delete e.retryAfterMs;
  } else if (!e.cooldownUntil || until > e.cooldownUntil) {
    // never SHORTEN an existing cooldown (a later short Retry-After must not
    // release an account another response has already parked for longer)
    e.cooldownUntil = until;
    e.cooldownKind = String(kind || 'throttled');
    e.cooldownAt = now;
    if (typeof opts.retryAfterMs === 'number' && isFinite(opts.retryAfterMs) && opts.retryAfterMs > 0) {
      e.retryAfterMs = opts.retryAfterMs;
    } else {
      delete e.retryAfterMs;
    }
  }
  writeAll(ctx, all);
  return e.cooldownUntil || 0;
}

// Per-model-family cooldown (Traycer model-scoped rate-limit semantics):
// parks only a specific model family ('opus', 'sonnet', 'haiku') on an account
// so an account whose Opus quota is exhausted remains eligible for Sonnet.
function markModelCooldown(ctx, name, family, ms, kind, opts) {
  if (!family) return 0;
  opts = opts || {};
  const fam = String(family).toLowerCase();
  const now = opts.nowMs !== undefined ? opts.nowMs : Date.now();
  const until = now + Math.max(0, Number(ms) || 0);
  const all = readAll(ctx);
  const e = entry(all, name);
  if (!e.modelCooldowns || typeof e.modelCooldowns !== 'object') e.modelCooldowns = {};
  if (!ms) {
    delete e.modelCooldowns[fam];
    if (!Object.keys(e.modelCooldowns).length) delete e.modelCooldowns;
  } else {
    const prev = e.modelCooldowns[fam];
    if (!prev || !prev.until || until > prev.until) {
      e.modelCooldowns[fam] = { until: until, kind: String(kind || 'throttled') };
    }
  }
  writeAll(ctx, all);
  return (e.modelCooldowns && e.modelCooldowns[fam] && e.modelCooldowns[fam].until) || 0;
}

function modelCooldownOf(ctx, name, family, opts) {
  if (!family) return { active: false, remainingMs: 0, until: 0, kind: null, family: null };
  opts = opts || {};
  const fam = String(family).toLowerCase();
  const now = opts.nowMs !== undefined ? opts.nowMs : Date.now();
  const e = readAll(ctx)[name];
  const mc = e && e.modelCooldowns && e.modelCooldowns[fam];
  if (!mc || !mc.until) return { active: false, remainingMs: 0, until: 0, kind: null, family: fam };
  const remainingMs = Math.max(0, mc.until - now);
  return {
    active: remainingMs > 0,
    remainingMs: remainingMs,
    until: mc.until,
    kind: remainingMs > 0 ? mc.kind || 'throttled' : null,
    family: fam,
  };
}

// Effective cooldown: {active, remainingMs, until, kind}. Expired entries read as
// inactive without writing (a read must never mutate on a status check).
function cooldownOf(ctx, name, opts) {
  opts = opts || {};
  const now = opts.nowMs !== undefined ? opts.nowMs : Date.now();
  const e = readAll(ctx)[name];
  if (!e || !e.cooldownUntil) {
    return { active: false, remainingMs: 0, until: 0, kind: null, at: null, retryAfterMs: null };
  }
  const remainingMs = Math.max(0, e.cooldownUntil - now);
  return {
    active: remainingMs > 0,
    remainingMs: remainingMs,
    until: e.cooldownUntil,
    kind: remainingMs > 0 ? e.cooldownKind || 'throttled' : null,
    at: typeof e.cooldownAt === 'number' && isFinite(e.cooldownAt) ? e.cooldownAt : null,
    retryAfterMs:
      remainingMs > 0 && typeof e.retryAfterMs === 'number' && isFinite(e.retryAfterMs) ? e.retryAfterMs : null,
  };
}

function clearCooldown(ctx, name) {
  const all = readAll(ctx);
  if (!all[name]) return false;
  const had = !!(all[name].cooldownUntil || (all[name].modelCooldowns && Object.keys(all[name].modelCooldowns).length));
  delete all[name].cooldownUntil;
  delete all[name].cooldownKind;
  delete all[name].cooldownAt;
  delete all[name].retryAfterMs;
  delete all[name].modelCooldowns;
  if (!all[name].state || all[name].state === 'closed') {
    // a closed entry with nothing else recorded is noise — drop it entirely
    if (!all[name].failures && !all[name].successes && !all[name].lastUsedAt) delete all[name];
  }
  writeAll(ctx, all);
  return had;
}

// Effective state, accounting for the recovery window (Open -> Half-open once
// recoveryMs has elapsed). Does not mutate.
function state(ctx, name, opts) {
  opts = Object.assign({}, DEFAULTS, opts);
  const now = opts && opts.nowMs !== undefined ? opts.nowMs : Date.now();
  const e = readAll(ctx)[name];
  if (!e || e.state === 'closed') return 'closed';
  if (e.state === 'open') return now - (e.openedAt || 0) >= opts.recoveryMs ? 'half-open' : 'open';
  return e.state; // half-open
}

// Is this account eligible to be switched to right now?
function isAvailable(ctx, name, opts) {
  return state(ctx, name, opts) !== 'open';
}

function recordFailure(ctx, name, opts) {
  opts = Object.assign({}, DEFAULTS, opts);
  const now = opts.nowMs !== undefined ? opts.nowMs : Date.now();
  const all = readAll(ctx);
  const e = entry(all, name);
  e.lastUsedAt = now; // LRU key for the router (#9): every real attempt counts
  e.failures = (e.failures || 0) + 1;
  e.successes = 0;
  // Trip open (or RE-ARM the recovery window) on any failure at/over threshold —
  // a failed half-open trial restarts the cooldown instead of staying eligible.
  if (e.failures >= opts.failureThreshold) {
    e.state = 'open';
    e.openedAt = now;
  }
  writeAll(ctx, all);
  return e.state;
}

function recordSuccess(ctx, name, opts) {
  opts = Object.assign({}, DEFAULTS, opts);
  const now = opts.nowMs !== undefined ? opts.nowMs : Date.now();
  const all = readAll(ctx);
  const e = entry(all, name);
  e.lastUsedAt = now;
  if (!e || e.state === 'closed') {
    e.failures = 0;
    writeAll(ctx, all);
    return 'closed';
  }
  // A success only counts toward closing once the recovery window has elapsed
  // (effective half-open). While still cooling (open), a success is IGNORED —
  // a passive usage poll must never force-close a breaker inside its cooldown.
  const cooling = e.state === 'open' && now - (e.openedAt || 0) < opts.recoveryMs;
  if (cooling) {
    writeAll(ctx, all);
    return 'open';
  }
  e.successes = (e.successes || 0) + 1;
  if (e.successes >= opts.successesToClose) {
    e.state = 'closed';
    e.failures = 0;
    e.successes = 0;
    e.openedAt = 0;
  }
  writeAll(ctx, all);
  return e.state;
}

function reset(ctx, name) {
  const all = readAll(ctx);
  delete all[name];
  writeAll(ctx, all);
}

export {
  state,
  isAvailable,
  recordFailure,
  recordSuccess,
  reset,
  readAll,
  markCooldown,
  markModelCooldown,
  cooldownOf,
  modelCooldownOf,
  clearCooldown,
  DEFAULTS,
};
