// The pacing model: spread work over the saved Claude accounts by what each has LEFT and how long
// until it resets, so no account burns out while another's quota expires unused.
//
// Per account (from the usage reading, the reset reader and the usage history):
//   used / left            the all-models weekly pool, in %
//   hoursToReset           until that pool resets
//   burnPerHour            the recent burn rate (weekly % per hour) from usage-history.jsonl; null when
//                          there are not enough samples (never guessed)
//   safeRatePerHour        (left - reserve) / hoursToReset: the rate that spends what is left, minus a
//                          small reserve, exactly by the reset
//   headroom               left - burnPerHour * hoursToReset (what is left at reset at the current rate)
//   urgency                a boost for quota that would otherwise expire unused near its reset
//   recommendation         'take more' | 'normal' | 'slow down' | 'rest' | 'unknown'
//
// The picker (pick) chooses the account for a NEW job. It never starts a job on an account in 'rest',
// and it spreads concurrent starts: an account takes at most as many running jobs as its safe rate
// carries (safeRatePerHour / pace.jobBurnPctPerHour, at least one). An account without a reading is
// used only after every known account is at its rate, one job at a time. Ranking is the safe rate
// with the urgency boost (remaining quota divided by time to reset: the account that resets soonest
// with room comes first).
//
// Two pick strategies (config pace.strategy, or --strategy):
//   pace                the ranking above (the default)
//   use-it-or-lose-it   among accounts with headroom (not resting: weekly, 5 h and the job's model pool
//                       below the stop line, no spent-quota 429, not paced for a per-minute limit, below
//                       its safe-rate job cap), the one whose WEEKLY window resets soonest; ties go to
//                       more left, then fewer running jobs. The desktop app's account is taken only when
//                       no other account fits (the desktop stays for the owner's chat). The owner's case
//                       (2 Dec 2026): an account that resets on Friday is spent before one that resets
//                       on Monday, so quota that would expire unused is used first, in a cycle.
//
// Two kinds of 429 (from a job's log, or the plugin's StopFailure hook):
//   quota  a spent pool: the NEXT job goes to another account (the account rests until its reset)
//   rate   a per-minute rate limit: pace on the same account (no new start on it for a short backoff)
//
// Ideas taken, as ideas only, from TeamClaude and maxpool (both MIT; no code copied) and claude-pool
// (MIT; hook design). keyflip does NOT proxy, inject tokens per request or rewrite request bodies:
// every job is one official `claude` process on one account (accountdir.js).
import fs from 'fs';
import path from 'path';
import * as _config from './config.js';
import * as _profiles from './profiles.js';
import * as _usage from './usage.js';
import * as _resetread from './resetread.js';
import * as _history from './history.js';
import * as _accountdir from './accountdir.js';
import * as _dupcred from './dupcred.js';
import * as _ledger from './ledger.js';
import * as _claudesources from './claudesources.js';
import { atomicWrite } from './fsutil.js';
import { pidAlive } from './pid.js';

const RECS = ['take more', 'normal', 'slow down', 'rest', 'unknown'];
const STRATEGIES = ['pace', 'use-it-or-lose-it'];
const STATE_FILE = 'pace-state.json';
const DESKTOP_ACCOUNT_CACHE_FILE = '.desktop-account-cache.json';
const HOUR_MS = 3600 * 1000;
const DEFAULTS = {
  hardStopPct: 98,
  reservePct: 5,
  jobBurnPctPerHour: 2,
  takeMorePct: 20,
  urgencyHours: 48,
  burnWindowHours: 24,
  startHoldSeconds: 120,
  rateBackoffSeconds: 120,
  // A spent-quota mark that no reading backs up (a reading newer than the mark shows every pool that
  // gates the job below the stop line) rests the account only this long, doubling for each further
  // hit on the same account inside probeResetHours, never past the mark's own untilMs.
  probeMinutes: 15,
  probeResetHours: 6,
};
const STANDSTILL_FILE = 'pace-standstill.json';
const STANDSTILL_EVERY_MS = 30 * 60 * 1000;
const MATCHED_MAX = 200;
const SAFE_SESSION = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const SAFE_ENTRYPOINT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

function cfgNum(ctx, key, def) {
  try {
    const v = _config.get(ctx, key);
    return typeof v === 'number' && isFinite(v) ? v : def;
  } catch {
    return def;
  }
}

// Run-to-limit mode (FAB-2122): no percentage threshold moves work off an account; only a real
// usage-limit answer (or a reading of 100 %) does. KEYFLIP_SWITCH_ON_LIMIT=1|0 wins over config
// pace.switchOnLimit.
function runToLimit(ctx, env) {
  const v = (env || process.env).KEYFLIP_SWITCH_ON_LIMIT;
  if (v !== undefined && v !== '') return /^(1|true|on|yes)$/i.test(String(v));
  try {
    return !!(ctx && ctx.configDir && _config.get(ctx, 'pace.switchOnLimit') === true);
  } catch {
    return false;
  }
}

function settings(ctx, opts) {
  opts = opts || {};
  const s = {};
  const limitMode = runToLimit(ctx, opts.env);
  Object.keys(DEFAULTS).forEach(function (k) {
    s[k] =
      typeof opts[k] === 'number'
        ? opts[k]
        : limitMode && (k === 'hardStopPct' || k === 'reservePct')
          ? k === 'hardStopPct'
            ? 100
            : 0
          : ctx && ctx.configDir
            ? cfgNum(ctx, 'pace.' + k, DEFAULTS[k])
            : DEFAULTS[k];
  });
  s.runToLimit = limitMode;
  return s;
}

// How many jobs one account carries at once. Run-to-limit mode (pace.switchOnLimit, FAB-2122) has no
// safe-rate cap: the account is meant to reach its real limit, so "slow down" must not hold the second
// job back; the caller's own slots bound the concurrency there.
function jobCap(row, s) {
  if (s && s.runToLimit) return Infinity;
  const per = (s && s.jobBurnPctPerHour) || DEFAULTS.jobBurnPctPerHour;
  return row.recommendation === 'slow down' ? 1 : Math.max(1, Math.floor((row.safeRatePerHour || 0) / per));
}

// The pick strategy: an explicit one (flag / deps) when valid, else config pace.strategy, else 'pace'.
function strategyOf(ctx, explicit) {
  if (explicit !== undefined && explicit !== null && explicit !== '') {
    if (STRATEGIES.indexOf(String(explicit)) === -1)
      throw new Error("unknown strategy '" + explicit + "' — use: " + STRATEGIES.join(' | '));
    return String(explicit);
  }
  try {
    const v = ctx && ctx.configDir ? _config.get(ctx, 'pace.strategy') : null;
    return STRATEGIES.indexOf(v) !== -1 ? v : 'pace';
  } catch {
    return 'pace';
  }
}

// Does a model-scoped pool (weekly:opus, weekly:sonnet, weekly:fable, ...) gate this model?
function poolGatesModel(pool, model) {
  if (!model || String(pool).indexOf('weekly:') !== 0) return false;
  const scope = String(pool).slice(7).toLowerCase();
  const m = String(model).toLowerCase();
  return (
    !!scope &&
    (m === scope ||
      m
        .replace(/[^a-z0-9]+/g, '-')
        .split('-')
        .indexOf(scope) !== -1)
  );
}

function round(v, d) {
  if (typeof v !== 'number' || !isFinite(v)) return null;
  const f = Math.pow(10, d === undefined ? 2 : d);
  return Math.round(v * f) / f;
}

function msOf(v) {
  if (typeof v === 'number' && isFinite(v)) return v;
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return isFinite(t) ? t : null;
  }
  return null;
}

// ---- state: start reservations and 429 marks --------------------------------------------------------

function statePath(ctx) {
  return path.join(ctx.configDir, STATE_FILE);
}

function readState(ctx) {
  try {
    const j = JSON.parse(fs.readFileSync(statePath(ctx), 'utf8'));
    return {
      starts: Array.isArray(j.starts) ? j.starts : [],
      spent: j.spent && typeof j.spent === 'object' ? j.spent : {},
      rate: j.rate && typeof j.rate === 'object' ? j.rate : {},
      hits: j.hits && typeof j.hits === 'object' && !Array.isArray(j.hits) ? j.hits : {},
    };
  } catch {
    return { starts: [], spent: {}, rate: {}, hits: {} };
  }
}

function writeState(ctx, st) {
  atomicWrite(statePath(ctx), JSON.stringify(st, null, 2) + '\n', 0o600);
}

// An attached run (`keyflip run --account … --attach`) is not a runner job: its reservation carries the
// process id and counts as a running job for as long as that process lives.

function pruneState(st, nowMs, s, alive) {
  const isAlive = alive || pidAlive;
  st.starts = st.starts.filter(function (x) {
    if (!x || typeof x.atMs !== 'number') return false;
    if (x.attachedPid) return isAlive(x.attachedPid);
    return nowMs - x.atMs < s.startHoldSeconds * 1000;
  });
  Object.keys(st.spent).forEach(function (a) {
    if (!(st.spent[a] && st.spent[a].untilMs > nowMs)) delete st.spent[a];
  });
  Object.keys(st.rate).forEach(function (a) {
    if (!(st.rate[a] && st.rate[a].untilMs > nowMs)) delete st.rate[a];
  });
  // Quota hits per account (ms), kept for probeResetHours: they set the probe window of the next mark.
  if (!st.hits || typeof st.hits !== 'object') st.hits = {};
  const keepMs = (typeof s.probeResetHours === 'number' ? s.probeResetHours : DEFAULTS.probeResetHours) * HOUR_MS;
  Object.keys(st.hits).forEach(function (a) {
    const xs = (Array.isArray(st.hits[a]) ? st.hits[a] : []).filter(function (t) {
      return typeof t === 'number' && t <= nowMs && nowMs - t < keepMs;
    });
    if (xs.length) st.hits[a] = xs;
    else delete st.hits[a];
  });
  return st;
}

// ---- 429 classification -----------------------------------------------------------------------------

// 'quota' (a spent 5 h / weekly / model pool), 'rate' (requests per minute) or null. Only Claude's own
// error lines count, so a job whose output merely mentions "limit reached" or "resets at" is not
// mistaken for a spent account. Quota wins when a line carries both.
const QUOTA_RES_429 = [
  /Claude AI usage limit reached/i,
  /You(?:'ve| have) (?:hit|reached) your (?:weekly |5-hour |session |opus |fable |sonnet )?(?:usage )?limit/i,
  /(?:usage|weekly|5-hour) limit reached/i,
];
// A rate_limit_error body that names a usage limit or quota is a spent pool, unless it is the per-minute
// kind ("60 requests per minute quota"): that one is a rate limit, paced on the same account.
const RLE_QUOTA = /"type"\s*:\s*"rate_limit_error"[^\n]{0,200}?(?:usage limit|quota)/gi;
const PER_MINUTE = /per[ -]?minute|per min\b|\/min\b|requests per|tokens per|\b[RT]PM\b/i;
const RATE_RES_429 = [
  /API Error:?\s*429/i,
  /"type"\s*:\s*"rate_limit_error"/i,
  /"type"\s*:\s*"overloaded_error"/i,
  /429 Too Many Requests/i,
];

// The first spent-pool match in s: { index, text } | null.
function rleQuotaMatch(s) {
  RLE_QUOTA.lastIndex = 0;
  let m;
  while ((m = RLE_QUOTA.exec(s))) {
    // the whole message the match sits in (up to its closing quote or 300 characters)
    const tail = s.slice(m.index, m.index + 300);
    if (!PER_MINUTE.test(tail)) return { index: m.index, text: m[0] };
  }
  return null;
}

function firstMatch(s, res) {
  let best = null;
  res.forEach(function (re) {
    const m = re.exec(s);
    if (m && (best === null || m.index < best.index)) best = { index: m.index, text: m[0] };
  });
  return best;
}

// -> { kind: 'quota'|'rate', index, text } | null
function limitMatch(text) {
  const s = String(text || '');
  if (!s) return null;
  const q = firstMatch(s, QUOTA_RES_429) || rleQuotaMatch(s);
  if (q) return Object.assign({ kind: 'quota' }, q);
  const r = firstMatch(s, RATE_RES_429);
  if (r) return Object.assign({ kind: 'rate' }, r);
  return null;
}

function classify429(text) {
  const m = limitMatch(text);
  return m ? m.kind : null;
}

// The evidence line for a match at `index` in `text`: the line it sits in, through keyflip's secret and
// personal-data redaction (the ledger's scrub: token shapes, opaque credential runs, e-mail addresses),
// then cut to MATCHED_MAX characters around the match. The whole line is redacted BEFORE it is cut, so a
// token cut in half can never slip past the redactor.
function evidenceLine(text, index, needle) {
  const s = String(text || '');
  if (!s) return null;
  const at = typeof index === 'number' && index >= 0 ? Math.min(index, s.length) : 0;
  const start = s.lastIndexOf('\n', at) + 1;
  let end = s.indexOf('\n', at);
  if (end === -1) end = s.length;
  const line = _ledger.scrub(s.slice(start, end), null, end - start + 64) || '';
  let pos = needle ? line.indexOf(needle) : -1;
  if (pos === -1) pos = Math.min(at - start, line.length);
  const from = Math.max(0, Math.min(pos - 60, line.length - MATCHED_MAX));
  return line.slice(from, from + MATCHED_MAX).trim() || null;
}

// A caller-given evidence string (a proof, a matched line) made safe to store: redacted and capped.
function safeMatched(v) {
  if (v === null || v === undefined || v === '') return null;
  // redacted whole (never cut before the redactor runs), then the first MATCHED_MAX characters
  return evidenceLine(String(v).replace(/[\r\n]+/g, ' '), 0, null);
}

function safeSession(v) {
  return typeof v === 'string' && SAFE_SESSION.test(v) ? v : null;
}

function safeEntrypoint(v) {
  return typeof v === 'string' && SAFE_ENTRYPOINT.test(v) ? v : null;
}

// One ledger reason that carries a mark's evidence; the matched text goes last (the reason is capped).
function evidenceReason(prefix, mark) {
  const m = mark || {};
  const parts = [prefix];
  if (m.source) parts.push('source ' + m.source);
  if (m.sessionId) parts.push('session ' + m.sessionId);
  if (m.entrypoint) parts.push('entrypoint ' + m.entrypoint);
  if (m.matched) parts.push('matched: ' + m.matched);
  return parts.join('; ');
}

// How long a writer waits for the pick lock (pace-pick) before it gives up with ELOCKED. Every
// `keyflip run --account auto` takes it up to three times (reserve, attach, release), and N starts in the
// same second on a loaded machine queue behind each other: a fixed 15 s was too short (5 Dec 2026: five
// lanes opened at once at load ~90 and one start failed). KEYFLIP_PICK_LOCK_WAIT_MS sets it in ms; a
// number outside 1000..300000 is clamped to that range, anything that is not a whole number of ms (empty,
// "abc", "-5", "1.5") gives the default. A lock whose holder died is reclaimed at once (lock.js), so a
// longer wait only matters while a live holder is slow.
const PICK_LOCK_WAIT_DEFAULT_MS = 60000;
const PICK_LOCK_WAIT_MIN_MS = 1000;
const PICK_LOCK_WAIT_MAX_MS = 300000;

function pickLockWaitMs(env) {
  const raw = (env || process.env).KEYFLIP_PICK_LOCK_WAIT_MS;
  const v = raw === undefined || raw === null ? '' : String(raw).trim();
  if (!/^[0-9]+$/.test(v)) return PICK_LOCK_WAIT_DEFAULT_MS;
  const n = Number(v);
  if (!isFinite(n)) return PICK_LOCK_WAIT_DEFAULT_MS;
  return Math.min(PICK_LOCK_WAIT_MAX_MS, Math.max(PICK_LOCK_WAIT_MIN_MS, n));
}

// Every writer of pace-state.json takes the same lock as the picker, so a reservation or a 429 mark
// is never lost to a concurrent read-modify-write. A wait that runs out throws the lock's ELOCKED error,
// tagged with the resource and the wait, so `keyflip run --account` can tell "the queue is full now"
// (try again) from a real failure. deps.lock (tests) replaces lock.js; deps.env replaces process.env.
async function withStateLock(ctx, fn, deps) {
  const lock = (deps && deps.lock) || (await import('./lock.js'));
  const waitMs = pickLockWaitMs(deps && deps.env);
  let held;
  try {
    held = await lock.acquire(ctx.configDir, { resource: 'pace-pick', timeoutMs: waitMs });
  } catch (e) {
    if (e && e.code === 'ELOCKED') {
      e.resource = 'pace-pick';
      e.waitedMs = waitMs;
    }
    throw e;
  }
  try {
    return await fn();
  } finally {
    held.release();
  }
}

// Record a 429 against an account. quota -> rests until untilMs (the pool's reset when known, else
// the 5 h window), or only for a probe window when a newer reading contradicts it (paceOne); rate -> no
// new start on it for rateBackoffSeconds. The evidence travels with the mark: opts.source (who saw it),
// opts.matched (the text that matched, redacted and cut to 200 characters), opts.sessionId and
// opts.entrypoint (the Claude Code session and surface it came from).
async function noteLimit(ctx, account, kind, opts) {
  opts = opts || {};
  const s = settings(ctx, opts);
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  if (!_profiles.isValidName(account)) throw new Error("invalid account name: '" + account + "'");
  if (kind !== 'quota' && kind !== 'rate') throw new Error("kind must be 'quota' or 'rate'");
  const evidence = {
    source: opts.source || null,
    matched: safeMatched(opts.matched),
    sessionId: safeSession(opts.sessionId),
    entrypoint: safeEntrypoint(opts.entrypoint),
  };
  return withStateLock(ctx, async function () {
    const st = pruneState(readState(ctx), nowMs, s);
    let mark;
    if (kind === 'quota') {
      const until = msOf(opts.untilMs) || nowMs + 5 * HOUR_MS;
      const earlier = (st.hits[account] || []).slice();
      mark = Object.assign({ untilMs: until, at: new Date(nowMs).toISOString() }, evidence, {
        earlierHits: earlier.length,
      });
      st.spent[account] = mark;
      st.hits[account] = earlier.concat([nowMs]).slice(-32);
    } else {
      mark = Object.assign(
        { untilMs: nowMs + s.rateBackoffSeconds * 1000, at: new Date(nowMs).toISOString() },
        evidence,
      );
      st.rate[account] = mark;
    }
    writeState(ctx, st);
    return Object.assign({ account: account, kind: kind, until: new Date(mark.untilMs).toISOString() }, evidence);
  });
}

// Remove the spent and rate marks (and the quota-hit history) of one account, or of every account
// (account null). Under the same lock as every other writer. -> { removed: [{account, kind, at, until,
// source}] }
async function clearMarks(ctx, account, opts) {
  opts = opts || {};
  if (account !== null && !_profiles.isValidName(account)) throw new Error("invalid account name: '" + account + "'");
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const s = settings(ctx, opts);
  return withStateLock(
    ctx,
    async function () {
      const st = pruneState(readState(ctx), nowMs, s);
      const removed = [];
      const take = function (bag, kind) {
        Object.keys(bag)
          .sort()
          .forEach(function (a) {
            if (account !== null && a !== account) return;
            const m = bag[a] || {};
            removed.push({
              account: a,
              kind: kind,
              at: m.at || null,
              until: typeof m.untilMs === 'number' ? new Date(m.untilMs).toISOString() : null,
              source: m.source || null,
            });
            delete bag[a];
          });
      };
      take(st.spent, 'quota');
      take(st.rate, 'rate');
      Object.keys(st.hits).forEach(function (a) {
        if (account === null || a === account) delete st.hits[a];
      });
      writeState(ctx, st);
      return { removed: removed };
    },
    opts,
  );
}

// ---- burn rate from the usage history ---------------------------------------------------------------

// Weekly % per hour over the last burnWindowHours: the sum of the rises between consecutive samples
// (a drop is a reset, not negative burn) over the span covered. null with fewer than two samples or a
// span under one hour: a burn rate is never guessed.
function burnRates(samples, nowMs, windowHours) {
  const by = {};
  (samples || []).forEach(function (x) {
    if (!x || !x.account || typeof x.sevenDay !== 'number') return;
    const t = msOf(x.at);
    if (t === null || t > nowMs || nowMs - t > windowHours * HOUR_MS) return;
    (by[x.account] = by[x.account] || []).push({ t: t, v: x.sevenDay });
  });
  const out = {};
  Object.keys(by).forEach(function (a) {
    const xs = by[a].sort(function (p, q) {
      return p.t - q.t;
    });
    if (xs.length < 2) return;
    const span = (xs[xs.length - 1].t - xs[0].t) / HOUR_MS;
    if (span < 1) return;
    let rise = 0;
    for (let i = 1; i < xs.length; i++) {
      const d = xs[i].v - xs[i - 1].v;
      if (d > 0) rise += d;
    }
    out[a] = rise / span;
  });
  return out;
}

// ---- readings ---------------------------------------------------------------------------------------

function readUsageCache(ctx) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(ctx.configDir, '.usage-cache.json'), 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch {
    return {};
  }
}

// One reading per saved account: { account, runnable, status, used, fiveHour, resetsAt, resetSource,
// pools, readAt, source }. opts.infos (tests) replaces the usage read; opts.cached reads only the
// shared cache (no network).
async function readAccounts(ctx, opts) {
  opts = opts || {};
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const names = Array.isArray(opts.accounts) ? opts.accounts : _profiles.list(ctx.configDir);
  let infos = opts.infos;
  if (!infos) {
    if (opts.cached) {
      const c = readUsageCache(ctx);
      infos = {};
      names.forEach(function (n) {
        const e = c[n];
        if (!e) return;
        if (_usage.isForeignCacheEntry(ctx, n, e, { nowMs: nowMs, liveIdentity: opts.liveIdentity })) return;
        infos[n] = {
          status: e.status,
          usage: e.usage || null,
          lastGood: e.usage || e.lastGood || null,
          lastGoodAt: e.usage ? e.at : e.lastGoodAt,
          readAt: e.usage ? e.at : null,
          source: e.source || null,
          appLive: e.appLive === true,
          reason: typeof e.reason === 'string' ? e.reason : null,
          cached: true,
        };
      });
    } else {
      infos = await _usage.usageForProfiles(ctx, names, {
        fetch: opts.fetch,
        desktopFetch: opts.desktopFetch,
        probeFetch: opts.probeFetch,
        webFetch: opts.webFetch,
        findSession: opts.findSession,
        safeStoragePassword: opts.safeStoragePassword,
        liveIdentity: opts.liveIdentity,
        liveFor: opts.liveFor,
        nowMs: nowMs,
        recordHistory: opts.recordHistory !== false,
      });
    }
  }
  let resets = {};
  try {
    resets = opts.resets || _resetread.readCache(ctx);
  } catch {
    resets = {};
  }
  let csState = {};
  try {
    csState = opts.sourcesState || _claudesources.readState(ctx);
  } catch {
    csState = {};
  }
  let dups = null; // name -> duplicate-credential refusal (dupcred.refusals), read once
  return names.map(function (name) {
    const info = infos[name] || null;
    let u = info && info.usage ? info.usage : null;
    let source = u ? (info.cached ? 'cached' : 'live') : null;
    let readAt = info && info.readAt ? msOf(info.readAt) : null;
    // A recent last-good reading (throttled endpoint) still counts: use only rises inside a window.
    if (!u && info && info.lastGood && typeof info.lastGoodAt === 'number' && nowMs - info.lastGoodAt < HOUR_MS) {
      u = info.lastGood;
      source = 'last-good';
      readAt = info.lastGoodAt;
    }
    const wins = u ? _usage.windowsOf(u) : [];
    const find = function (n) {
      return wins.filter(function (w) {
        return w.name === n;
      })[0];
    };
    const wk = find('weekly');
    const fh = find('5h');
    let resetsAt = wk && wk.resetsAt ? wk.resetsAt : null;
    let resetSource = resetsAt ? source : null;
    if (!resetsAt && resets[name] && resets[name].resetsAt) {
      const ms = Date.parse(resets[name].resetsAt);
      if (isFinite(ms)) {
        const rolled = _resetread.rollForward(ms, nowMs);
        resetsAt = new Date(rolled).toISOString();
        resetSource = rolled !== ms ? 'estimated' : resets[name].source || 'last-known';
      }
    }
    const ls = opts.login ? { kind: opts.login(name), unreadable: null } : _accountdir.loginState(ctx, name);
    const login = ls.kind;
    let deadReason = null;
    if (opts.deadReason) deadReason = opts.deadReason(name);
    else if (!opts.runnable && login !== null) deadReason = _accountdir.deadLogin(ctx, name, { nowMs: nowMs });
    // A saved login that is a copy of another account's token: a job "on" it spends the other account.
    let duplicate = null;
    if (!opts.runnable && login !== null && !deadReason) {
      if (dups === null) {
        try {
          dups = opts.duplicates ? opts.duplicates() : _dupcred.refusals(ctx, { nowMs: nowMs });
        } catch {
          dups = {};
        }
      }
      duplicate = dups[name] ? name + ': ' + dups[name].reason : null;
    }
    const used = wk ? round(wk.pct) : null;
    const left = used === null ? null : round(Math.max(0, 100 - used));
    let unreadableReason = null;
    if (used === null) {
      const csEntry = csState && csState[name];
      if (ls.unreadable) unreadableReason = ls.unreadable;
      else if (info && info.status === 'label-mismatch') {
        unreadableReason = info.reason || _usage.LABEL_MISMATCH_REASON;
      } else if (info && typeof info.reason === 'string' && info.reason) {
        unreadableReason = info.reason;
      } else if (deadReason) {
        unreadableReason = 'login dead: run `keyflip login ' + name + '`';
      } else if (csEntry && csEntry.dead) {
        unreadableReason = 'login dead: run `keyflip login ' + name + '`';
      } else if (csEntry && csEntry.duplicateOf) {
        unreadableReason =
          'saved CLI login is the same token as ' + csEntry.duplicateOf + ': run `keyflip login ' + name + '`';
      } else if (csEntry && csEntry.lastReason) {
        unreadableReason = csEntry.lastReason;
      } else if (login === 'long-lived') {
        unreadableReason = 'long-lived token, usage unreadable';
      } else if (info && info.reason && typeof info.reason === 'object' && (info.reason.message || info.reason.type)) {
        unreadableReason = info.reason.message || info.reason.type;
      } else {
        const st = info && info.status;
        if (st === 'expired') unreadableReason = 'login dead: run `keyflip login ' + name + '`';
        else if (st === 'no-creds') unreadableReason = 'no saved CLI login';
        else if (st === 'no-token') unreadableReason = 'no OAuth access token';
        else if (st === 'unsupported') unreadableReason = 'unsupported for this sign-in kind';
        else if (st === 'throttled') unreadableReason = 'usage endpoint rate-limited';
        else if (st === 'keychain-unreadable') unreadableReason = (info && info.error) || 'keychain unreadable';
        else unreadableReason = st || 'no usage reading';
      }
    }
    const row = {
      account: name,
      runnable: opts.runnable ? opts.runnable(name) : login !== null && !deadReason && !duplicate,
      deadReason: deadReason || null,
      duplicate: duplicate,
      unreadable: used === null ? unreadableReason : ls.unreadable || null,
      keychainUnreadable: ls.unreadable || null,
      login: login,
      status: (info && info.status) || 'no reading',
      used: used,
      left: left,
      fiveHour: fh ? round(fh.pct) : null,
      fiveHourResetsAt: fh && fh.resetsAt ? fh.resetsAt : null,
      resetsAt: resetsAt,
      resetSource: resetSource,
      pools: wins
        .filter(function (w) {
          return w.name.indexOf('weekly:') === 0;
        })
        .map(function (w) {
          return { pool: w.name, used: round(w.pct), resetsAt: w.resetsAt || null };
        }),
      readAt: readAt ? new Date(readAt).toISOString() : null,
      source: source,
    };
    if (info && info.appLive === true) row.appLive = true;
    return row;
  });
}

// ---- the model --------------------------------------------------------------------------------------

// What a spent-quota mark means against the account's reading. Pure.
//   unreadable    no usage reading at all: the mark rests the account until untilMs (as before)
//   unverified    the reading is older than the mark (or has no time): rests until untilMs
//   corroborated  a reading taken at or after the mark shows a gating pool (weekly, 5 h, or the job's
//                 weekly:<model> pool) at or over the stop line: rests until untilMs
//   probing       a reading newer than the mark shows every gating pool below the stop line: rests only
//                 until probeUntil = at + probeMinutes * 2^earlierHits, never past untilMs
//   lifted        the same, after probeUntil: the reading wins and the mark no longer rests the account
// -> { view (the JSON row's mark), rests: boolean, why: string }
function markView(spent, r, o, s) {
  const atMs = msOf(spent.at);
  const untilMs = typeof spent.untilMs === 'number' ? spent.untilMs : null;
  const view = {
    kind: 'quota',
    at: spent.at || null,
    until: untilMs !== null ? new Date(untilMs).toISOString() : null,
    source: spent.source || null,
    matched: spent.matched || null,
    sessionId: spent.sessionId || null,
    entrypoint: spent.entrypoint || null,
    earlierHits: typeof spent.earlierHits === 'number' ? spent.earlierHits : 0,
    status: 'unverified',
    probeUntil: null,
  };
  const base = 'a job hit a spent-quota 429 at ' + spent.at;
  if (r.used === null || r.used === undefined) {
    view.status = 'unreadable';
    return { view: view, rests: true, why: base };
  }
  const readMs = msOf(r.readAt);
  if (readMs === null || atMs === null || readMs < atMs) return { view: view, rests: true, why: base };
  let over = r.used >= s.hardStopPct || (typeof r.fiveHour === 'number' && r.fiveHour >= s.hardStopPct);
  if (!over && o.model)
    over = (r.pools || []).some(function (p) {
      return poolGatesModel(p.pool, o.model) && typeof p.used === 'number' && p.used >= s.hardStopPct;
    });
  if (over) {
    view.status = 'corroborated';
    return { view: view, rests: true, why: base + ' (a reading since confirms it)' };
  }
  if (readMs === atMs) return { view: view, rests: true, why: base };
  const probeMin = typeof s.probeMinutes === 'number' ? s.probeMinutes : DEFAULTS.probeMinutes;
  const windowMs = probeMin * 60000 * Math.pow(2, Math.min(view.earlierHits, 16));
  const probeUntil = untilMs !== null ? Math.min(atMs + windowMs, untilMs) : atMs + windowMs;
  view.probeUntil = new Date(probeUntil).toISOString();
  if (o.nowMs < probeUntil) {
    view.status = 'probing';
    return {
      view: view,
      rests: true,
      why: base + '; a newer reading (' + r.readAt + ') shows room, so it rests only until ' + view.probeUntil,
    };
  }
  view.status = 'lifted';
  return { view: view, rests: false, why: null };
}

/**
 * Pace one reading. Pure.
 * @param {any} r a reading (readAccounts)
 * @param {{nowMs:number, burnPerHour?:number|null, spent?:any, rate?:any, model?:string}} o
 * @param {any} s settings
 */
function paceOne(r, o, s) {
  const nowMs = o.nowMs;
  const row = {
    account: r.account,
    runnable: !!r.runnable,
    deadReason: r.deadReason || null,
    duplicate: r.duplicate || null,
    unreadable: r.unreadable || null,
    keychainUnreadable: r.keychainUnreadable !== undefined ? r.keychainUnreadable : r.unreadable || null,
    login: r.login || null,
    used: r.used,
    left: r.used === null ? null : round(Math.max(0, 100 - r.used)),
    fiveHour: r.fiveHour === undefined ? null : r.fiveHour,
    resetsAt: r.resetsAt || null,
    resetSource: r.resetSource || null,
    hoursToReset: null,
    burnPerHour: typeof o.burnPerHour === 'number' ? round(o.burnPerHour, 3) : null,
    safeRatePerHour: null,
    headroom: null,
    urgency: 0,
    score: null,
    recommendation: 'unknown',
    reason: null,
    pools: r.pools || [],
    readAt: r.readAt || null,
    source: r.source || null,
  };
  const mark = o.spent ? markView(o.spent, r, o, s) : null;
  if (mark) row.mark = mark.view;
  if (o.rate)
    row.rateMark = {
      kind: 'rate',
      at: o.rate.at || null,
      until: typeof o.rate.untilMs === 'number' ? new Date(o.rate.untilMs).toISOString() : null,
      source: o.rate.source || null,
      matched: o.rate.matched || null,
      sessionId: o.rate.sessionId || null,
      entrypoint: o.rate.entrypoint || null,
    };
  if (r.used === null || r.used === undefined) {
    // A one-year token carries no profile scope, so its usage endpoint cannot be read: say that.
    row.reason =
      r.unreadable ||
      (r.login === 'long-lived'
        ? 'long-lived token, usage unreadable'
        : 'no usage reading (' + (r.status || 'unknown') + ')');
    if (mark && mark.rests) {
      row.recommendation = 'rest';
      row.reason = mark.why;
    }
    return row;
  }
  const resetMs = msOf(r.resetsAt);
  if (resetMs !== null) row.hoursToReset = round(Math.max(resetMs - nowMs, 0) / HOUR_MS, 2);
  const left = row.left;
  const rests = [];
  if (r.used >= s.hardStopPct) rests.push('weekly pool at ' + r.used + '% (stop at ' + s.hardStopPct + '%)');
  else if (left <= s.reservePct) rests.push(left + '% left, inside the ' + s.reservePct + '% reserve');
  if (typeof r.fiveHour === 'number' && r.fiveHour >= s.hardStopPct)
    rests.push('5 h pool at ' + r.fiveHour + '% (stop at ' + s.hardStopPct + '%)');
  if (o.model) {
    (r.pools || []).forEach(function (p) {
      if (poolGatesModel(p.pool, o.model) && typeof p.used === 'number' && p.used >= s.hardStopPct)
        rests.push(p.pool + ' pool at ' + p.used + '%');
    });
  }
  if (mark && mark.rests) rests.push(mark.why);
  if (row.hoursToReset !== null) {
    const hrs = Math.max(row.hoursToReset, 0.25);
    row.safeRatePerHour = round(Math.max(0, left - s.reservePct) / hrs, 3);
    if (row.burnPerHour !== null) row.headroom = round(left - row.burnPerHour * hrs);
    const unused = row.headroom !== null ? row.headroom : left;
    if (hrs < s.urgencyHours && unused - s.reservePct >= s.takeMorePct)
      row.urgency = round((s.urgencyHours - hrs) / s.urgencyHours, 3);
    row.score = round(row.safeRatePerHour * (1 + row.urgency), 4);
  }
  if (rests.length) {
    row.recommendation = 'rest';
    row.reason = rests.join('; ');
    return row;
  }
  if (row.hoursToReset === null) {
    row.recommendation = 'normal';
    row.reason = 'reset time unknown: no rate can be paced';
    row.score = 0;
    return row;
  }
  const unusedAtReset = row.headroom !== null ? row.headroom : left;
  if (row.burnPerHour !== null && row.headroom !== null && row.headroom < s.reservePct) {
    row.recommendation = 'slow down';
    row.reason =
      'at ' + row.burnPerHour + '%/h it runs out before the reset (safe rate ' + row.safeRatePerHour + '%/h)';
  } else if (unusedAtReset - s.reservePct >= s.takeMorePct) {
    row.recommendation = 'take more';
    row.reason =
      round(unusedAtReset) +
      '% would be left unused at the reset in ' +
      row.hoursToReset +
      ' h' +
      (row.burnPerHour === null ? ' (no burn rate yet)' : '');
  } else {
    row.recommendation = 'normal';
    row.reason = 'on pace (safe rate ' + row.safeRatePerHour + '%/h)';
  }
  if (o.rate) row.reason += '; per-minute rate limit until ' + new Date(o.rate.untilMs).toISOString();
  if (mark && !mark.rests)
    row.reason += '; the spent-quota mark of ' + o.spent.at + ' is lifted (a newer reading shows room)';
  return row;
}

const ORDER = { 'take more': 0, normal: 1, 'slow down': 2, unknown: 3, rest: 4 };

function compute(readings, opts) {
  opts = opts || {};
  const s = opts.settings || DEFAULTS;
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const burns = opts.burns || {};
  const st = opts.state || { spent: {}, rate: {}, starts: [] };
  const rows = readings.map(function (r) {
    return paceOne(
      r,
      {
        nowMs: nowMs,
        burnPerHour: typeof burns[r.account] === 'number' ? burns[r.account] : null,
        spent: st.spent[r.account] || null,
        rate: st.rate[r.account] || null,
        model: opts.model,
      },
      s,
    );
  });
  rows.sort(function (a, b) {
    const d = ORDER[a.recommendation] - ORDER[b.recommendation];
    if (d) return d;
    const sa = a.score === null ? -1 : a.score;
    const sb = b.score === null ? -1 : b.score;
    if (sa !== sb) return sb - sa;
    return a.account < b.account ? -1 : a.account > b.account ? 1 : 0;
  });
  return rows;
}

// Why an account without a usage reading is picked anyway.
function noReadingWhy(row) {
  return row.login === 'long-lived' ? row.reason : 'no reading (' + row.reason + ')';
}

// Running (and just-started) jobs per account.
function loadOf(jobs, starts) {
  const n = {};
  (jobs || []).forEach(function (j) {
    if (j && j.account && (j.state === 'running' || j.state === 'queued')) n[j.account] = (n[j.account] || 0) + 1;
  });
  (starts || []).forEach(function (x) {
    if (x && x.account && !x.jobId) n[x.account] = (n[x.account] || 0) + 1;
  });
  return n;
}

// Which account takes the next job. -> { account, reason, row } | { account:null, reason, rows }.
// opts.strategy 'use-it-or-lose-it' picks by the soonest weekly reset (pickUseItOrLoseIt); opts.avoid
// names the desktop app's account (that strategy takes it only when nothing else fits).
function pick(rows, load, opts) {
  opts = opts || {};
  if (opts.strategy === 'use-it-or-lose-it') return pickUseItOrLoseIt(rows, load, opts);
  const s = opts.settings || DEFAULTS;
  const st = opts.state || { rate: {} };
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  load = load || {};
  const skipped = [];
  let best = null;
  let bestScore = -Infinity;
  rows.forEach(function (r) {
    if (!r.runnable)
      return skipped.push(
        _accountdir.notRunnableReason(
          Object.prototype.hasOwnProperty.call(r, 'keychainUnreadable')
            ? Object.assign({}, r, { unreadable: r.keychainUnreadable })
            : r,
        ),
      );
    if (r.recommendation === 'rest') return skipped.push(r.account + ': rest (' + r.reason + ')');
    if (r.recommendation === 'unknown') return;
    const rate = st.rate && st.rate[r.account];
    if (rate && rate.untilMs > nowMs) return skipped.push(r.account + ': per-minute rate limit, pacing');
    const running = load[r.account] || 0;
    const cap = jobCap(r, s);
    if (running >= cap)
      return skipped.push(r.account + ': ' + running + ' job(s) already at its safe rate (cap ' + cap + ')');
    const sc = (r.score || 0) / (running + 1) - ORDER[r.recommendation] * 1e-6;
    if (sc > bestScore) {
      best = r;
      bestScore = sc;
    }
  });
  if (best) return { account: best.account, reason: best.recommendation + ': ' + best.reason, row: best };
  // No known account has room: an account without a reading, one job at a time.
  const unknown = rows.filter(function (r) {
    if (!r.runnable || r.recommendation !== 'unknown') return false;
    const rate = st.rate && st.rate[r.account];
    return !(rate && rate.untilMs > nowMs) && !(load[r.account] || 0);
  });
  if (unknown.length)
    return {
      account: unknown[0].account,
      reason: noReadingWhy(unknown[0]) + '; every known account is resting or at its safe rate',
      row: unknown[0],
    };
  rows.forEach(function (r) {
    if (r.runnable && r.recommendation === 'unknown')
      skipped.push(r.account + ': no reading and already running a job');
  });
  return {
    account: null,
    reason: rows.length ? 'no account can take a job now: ' + skipped.join('; ') : 'no saved Claude account',
  };
}

// The rows that can take one more job now, and why the others cannot.
function eligible(rows, load, opts) {
  const s = opts.settings || DEFAULTS;
  const st = opts.state || { rate: {} };
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const ok = [];
  const skipped = [];
  rows.forEach(function (r) {
    if (!r.runnable)
      return skipped.push(
        _accountdir.notRunnableReason(
          Object.prototype.hasOwnProperty.call(r, 'keychainUnreadable')
            ? Object.assign({}, r, { unreadable: r.keychainUnreadable })
            : r,
        ),
      );
    if (r.recommendation === 'rest') return skipped.push(r.account + ': rest (' + r.reason + ')');
    if (r.recommendation === 'unknown') return;
    const rate = st.rate && st.rate[r.account];
    if (rate && rate.untilMs > nowMs) return skipped.push(r.account + ': per-minute rate limit, pacing');
    const running = load[r.account] || 0;
    const cap = jobCap(r, s);
    if (running >= cap)
      return skipped.push(r.account + ': ' + running + ' job(s) already at its safe rate (cap ' + cap + ')');
    ok.push({ row: r, running: running });
  });
  return { ok: ok, skipped: skipped };
}

// use-it-or-lose-it: the soonest weekly reset among the accounts with headroom; the desktop app's
// account only when no other fits; an account without a reading only after every known one, one job
// at a time (as pace does).
function pickUseItOrLoseIt(rows, load, opts) {
  load = load || {};
  const st = opts.state || { rate: {} };
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const e = eligible(rows, load, opts);
  const avoid = opts.avoid || null;
  const others = e.ok.filter(function (x) {
    return x.row.account !== avoid;
  });
  const pool = others.length ? others : e.ok;
  pool.sort(function (a, b) {
    const ha = a.row.hoursToReset === null || a.row.hoursToReset === undefined ? Infinity : a.row.hoursToReset;
    const hb = b.row.hoursToReset === null || b.row.hoursToReset === undefined ? Infinity : b.row.hoursToReset;
    // the same reset hour is a tie (two readings of one reset differ by seconds)
    if (Math.abs(ha - hb) >= 1 / 60 && ha !== hb) return ha - hb;
    const la = a.row.left === null ? -1 : a.row.left;
    const lb = b.row.left === null ? -1 : b.row.left;
    if (la !== lb) return lb - la;
    if (a.running !== b.running) return a.running - b.running;
    return a.row.account < b.row.account ? -1 : a.row.account > b.row.account ? 1 : 0;
  });
  if (pool.length) {
    const r = pool[0].row;
    const why =
      'use-it-or-lose-it: weekly resets ' +
      (r.hoursToReset === null ? 'at an unknown time' : 'in ' + r.hoursToReset + ' h') +
      ', ' +
      r.left +
      '% left' +
      (r.account === avoid ? ' (the desktop app account: no other account fits)' : '');
    return { account: r.account, reason: why, row: r, strategy: 'use-it-or-lose-it' };
  }
  const unknown = rows.filter(function (r) {
    if (!r.runnable || r.recommendation !== 'unknown') return false;
    const rate = st.rate && st.rate[r.account];
    return !(rate && rate.untilMs > nowMs) && !(load[r.account] || 0);
  });
  unknown.sort(function (a, b) {
    return (a.account === avoid ? 1 : 0) - (b.account === avoid ? 1 : 0);
  });
  if (unknown.length)
    return {
      account: unknown[0].account,
      reason: noReadingWhy(unknown[0]) + '; every known account is resting or at its safe rate',
      row: unknown[0],
      strategy: 'use-it-or-lose-it',
    };
  return {
    account: null,
    reason: rows.length ? 'no account can take a job now: ' + e.skipped.join('; ') : 'no saved Claude account',
    strategy: 'use-it-or-lose-it',
  };
}

// The next n picks, each counted as one more running job before the next (what n jobs started now
// would get). Pure.
function upcoming(rows, load, opts, n) {
  const l = Object.assign({}, load || {});
  const out = [];
  for (let i = 0; i < n; i++) {
    const p = pick(rows, l, opts);
    out.push({ account: p.account, reason: p.reason });
    if (!p.account) break;
    l[p.account] = (l[p.account] || 0) + 1;
  }
  return out;
}

// Where the desktop app should be. It stays on one account; this only recommends.
function desktopAdvice(rows, current) {
  const cur = current
    ? rows.filter(function (r) {
        return r.account === current;
      })[0]
    : null;
  const best = rows.filter(function (r) {
    return r.recommendation === 'take more' || r.recommendation === 'normal';
  })[0];
  if (!current) return { current: null, action: 'unknown', to: null, reason: 'the desktop account is not known' };
  if (!cur) return { current: current, action: 'stay', to: null, reason: 'not a saved account' };
  if ((cur.recommendation === 'rest' || cur.recommendation === 'slow down') && best && best.account !== current)
    return {
      current: current,
      action: 'move',
      to: best.account,
      reason:
        current +
        ' is "' +
        cur.recommendation +
        '" (' +
        cur.reason +
        '); ' +
        best.account +
        ' is "' +
        best.recommendation +
        '"',
    };
  if (cur.recommendation === 'unknown')
    return { current: current, action: 'stay', to: null, reason: 'no reading for ' + current };
  return { current: current, action: 'stay', to: null, reason: current + ' is "' + cur.recommendation + '"' };
}

// ---- the whole answer -------------------------------------------------------------------------------

// The slow part (readings: possibly the network; history; the desktop account), done outside any lock.
async function gather(ctx, deps) {
  deps = deps || {};
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  const s = settings(ctx, deps.settings);
  const readings = await readAccounts(ctx, Object.assign({}, deps, { nowMs: nowMs }));
  let samples = deps.history;
  if (!samples) {
    try {
      samples = _history.readUsage(ctx);
    } catch {
      samples = [];
    }
  }
  let current = deps.desktopAccount;
  if (current === undefined) current = await defaultDesktop(ctx);
  return { nowMs: nowMs, settings: s, readings: readings, samples: samples, desktopAccount: current };
}

// The fast part: the state file, the running jobs, the model and the pick.
async function decide(ctx, g, deps) {
  deps = deps || {};
  const st = pruneState(deps.state || readState(ctx), g.nowMs, g.settings);
  const rows = compute(g.readings, {
    nowMs: g.nowMs,
    settings: g.settings,
    burns: burnRates(g.samples, g.nowMs, g.settings.burnWindowHours),
    state: st,
    model: deps.model,
  });
  const jobs = deps.jobs || (await defaultJobs(ctx));
  const load = loadOf(jobs, st.starts);
  const strategy = strategyOf(ctx, deps.strategy);
  const pickOpts = {
    settings: g.settings,
    state: st,
    nowMs: g.nowMs,
    strategy: strategy,
    avoid: g.desktopAccount || null,
  };
  const out = {
    schemaVersion: 1,
    at: new Date(g.nowMs).toISOString(),
    settings: g.settings,
    strategy: strategy,
    accounts: rows,
    running: load,
    next: pick(rows, load, pickOpts),
    desktop: desktopAdvice(rows, g.desktopAccount),
  };
  if (typeof deps.upcoming === 'number' && deps.upcoming > 0)
    out.upcoming = upcoming(rows, load, pickOpts, deps.upcoming);
  return out;
}

// { at, settings, accounts:[rows], next, desktop, running }. deps: infos, jobs, desktopAccount,
// history, fetch, cached, nowMs, model.
async function pace(ctx, deps) {
  return decide(ctx, await gather(ctx, deps), deps);
}

async function defaultJobs(ctx) {
  try {
    const runner = await import('./runner.js');
    return runner.list(ctx, { running: true }, { onUnreadable: () => {} });
  } catch {
    return [];
  }
}

// The desktop app's account from the cached status/autoswitch read only: never the Keychain (no dialog
// from a background loop or a session-start hook, and no wait on one), and never the stale allowlist key.
async function defaultDesktop(ctx) {
  if (!ctx || !ctx.configDir || !ctx.appDataDir) return null;
  let saved;
  try {
    saved = new Set(_profiles.list(ctx.configDir));
  } catch {
    return null;
  }
  if (!saved.size) return null;
  let c1 = null;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(ctx.configDir, DESKTOP_ACCOUNT_CACHE_FILE), 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const at =
        typeof raw.at === 'number' && Number.isFinite(raw.at) && raw.at >= 0
          ? raw.at
          : typeof raw.since === 'number' && Number.isFinite(raw.since) && raw.since >= 0
            ? raw.since
            : null;
      if (at !== null) {
        if (raw.unknown === true) {
          if (raw.account === null || raw.account === undefined) {
            c1 = { account: null, unknown: true, at: at };
          }
        } else if (
          (raw.unknown === undefined || raw.unknown === false) &&
          typeof raw.account === 'string' &&
          raw.account.trim()
        ) {
          // An account that is no longer saved makes the app's account unknown; an older reading does not replace it.
          const name = raw.account.trim();
          c1 = saved.has(name) ? { account: name, unknown: false, at: at } : { account: null, unknown: true, at: at };
        }
      }
    }
  } catch {
    c1 = null;
  }
  let c2 = null;
  try {
    const usageCache = readUsageCache(ctx);
    Object.keys(usageCache).forEach(function (name) {
      if (!saved.has(name)) return;
      const e = usageCache[name];
      if (!e || typeof e !== 'object' || e.appLive !== true) return;
      const at = typeof e.at === 'number' && Number.isFinite(e.at) ? e.at : 0;
      if (!c2 || at > c2.at) c2 = { account: name, at: at };
    });
  } catch {
    c2 = null;
  }
  if (c1 && c2) return c1.at >= c2.at ? (c1.unknown ? null : c1.account) : c2.account;
  if (c1) return c1.unknown ? null : c1.account;
  if (c2) return c2.account;
  return null;
}

function dirMtimeMs(dir) {
  try {
    return fs.statSync(dir).mtimeMs;
  } catch {
    return null;
  }
}

// The running jobs, read before the pick lock. runner.list reads every job record on disk (finished
// ones too: about 1,800 files, ~40 ms at load 50 on the owner's machine, 5 Dec 2026), which is most of
// what the lock was held for. -> { dir, mtimeMs, takenAtMs, jobs } | null
async function jobsSnapshot(ctx) {
  let runner;
  try {
    runner = await import('./runner.js');
  } catch {
    return null;
  }
  const dir = path.join(runner.runnerDir(ctx), 'jobs');
  const takenAtMs = Date.now();
  const mtimeMs = dirMtimeMs(dir);
  let jobs;
  try {
    jobs = runner.list(ctx, { running: true }, { onUnreadable: () => {} });
  } catch {
    jobs = [];
  }
  return { dir: dir, mtimeMs: mtimeMs, takenAtMs: takenAtMs, jobs: jobs };
}

// Inside the lock: the snapshot is still the truth when no job record was written since it was taken.
// Every record write is a temp file renamed into the jobs directory (fsutil.atomicWrite), so the
// directory's mtime moves with each one. A write in the same timestamp tick as the snapshot could hide on
// a coarse file system, so the snapshot counts only when the last write was at least a second before it.
// An attached run (`--attach`) writes no job record, so a burst of those keeps the snapshot.
function snapshotCurrent(snap) {
  if (!snap) return false;
  const m = dirMtimeMs(snap.dir);
  if (m !== snap.mtimeMs) return false;
  return m === null || m <= snap.takenAtMs - 1000;
}

// Pick and reserve under one lock, so two `keyflip run --account auto` started in the same second do
// not both land on the same account. The readings and the running jobs are taken before the lock; the
// state and the pick inside it (the jobs are read again inside only when a job record was written since
// the snapshot). The reservation counts as a running job until the runner records the job (release with
// its id) or startHoldSeconds pass. A pick that finds no account is never silent: one notification
// (standstill) at most every 30 minutes. deps.jobs (tests) replaces both reads.
async function reserve(ctx, deps) {
  deps = deps || {};
  const g = await gather(ctx, deps);
  const snap = deps.jobs ? null : await jobsSnapshot(ctx);
  const r = await withStateLock(
    ctx,
    async function () {
      const jobs = deps.jobs || (snapshotCurrent(snap) ? snap.jobs : await defaultJobs(ctx));
      // The wait for the pick lock may have been long: take a fresh clock here so decide(), standstill,
      // state pruning and the new start stamp reflect the time we actually hold the lock. An injected
      // deps.nowMs (tests) stays as given.
      const cur = typeof deps.nowMs === 'number' ? g : Object.assign({}, g, { nowMs: Date.now() });
      const p = await decide(ctx, cur, Object.assign({}, deps, { state: undefined, jobs: jobs }));
      if (!p.next.account)
        return { account: null, reason: p.next.reason, pace: p, notify: claimStandstill(ctx, cur.nowMs, deps) };
      const st = pruneState(readState(ctx), cur.nowMs, cur.settings);
      const token = cur.nowMs.toString(36) + '-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
      st.starts.push({ account: p.next.account, atMs: cur.nowMs, token: token, jobId: null });
      writeState(ctx, st);
      return { account: p.next.account, reason: p.next.reason, token: token, pace: p };
    },
    deps,
  );
  if (r.notify) await sendStandstill(ctx, r.reason, deps);
  delete r.notify;
  return r;
}

// ---- no silent standstill ---------------------------------------------------------------------------

function standstillPath(ctx) {
  return path.join(ctx.configDir, STANDSTILL_FILE);
}

// Is a sink there for the notification? A test seam (deps.notify) always is; else notify.json needs a
// webhook or the desktop banner on, and the 'quota' event enabled. Never throws.
function standstillConfigured(ctx, deps) {
  if (deps && typeof deps.notify === 'function') return true;
  try {
    const p = path.join(ctx.configDir, 'notify.json');
    if (!fs.existsSync(p)) return false;
    const j = JSON.parse(fs.readFileSync(p, 'utf8')) || {};
    const events = Array.isArray(j.events) ? j.events : ['quota'];
    return !!(j.webhook || j.desktop === true) && events.indexOf('quota') !== -1;
  } catch {
    return false;
  }
}

// Inside the pick lock: true (and the slot taken) when a standstill notification is due now. Never throws.
function claimStandstill(ctx, nowMs, deps) {
  try {
    if (!standstillConfigured(ctx, deps)) return false;
    let last = null;
    try {
      last = JSON.parse(fs.readFileSync(standstillPath(ctx), 'utf8')).lastAtMs;
    } catch {
      last = null;
    }
    if (typeof last === 'number' && nowMs >= last && nowMs - last < STANDSTILL_EVERY_MS) return false;
    atomicWrite(
      standstillPath(ctx),
      JSON.stringify({ lastAtMs: nowMs, at: new Date(nowMs).toISOString() }) + '\n',
      0o600,
    );
    return true;
  } catch {
    return false;
  }
}

// One notification through keyflip's notify path, naming each account's reason. Never throws.
async function sendStandstill(ctx, reason, deps) {
  const message = 'keyflip: ' + String(reason || 'no account can take a job now');
  const payload = { message: message.length > 900 ? message.slice(0, 899) + '…' : message, kind: 'no-account' };
  try {
    if (deps && typeof deps.notify === 'function') return await deps.notify(ctx, 'quota', payload);
    const notify = await import('./notify.js');
    return await notify.send(ctx, 'quota', payload);
  } catch {
    return null;
  }
}

// An attached run started: its reservation now holds the process id and counts until that process ends
// (pruneState), or until release(token) when it exits.
async function attach(ctx, token, pid) {
  if (!token || !pid) return;
  try {
    await withStateLock(ctx, async function () {
      const st = readState(ctx);
      st.starts.forEach(function (x) {
        if (x.token === token) x.attachedPid = pid;
      });
      writeState(ctx, st);
    });
  } catch {
    /* best effort: the reservation then expires after startHoldSeconds */
  }
}

// The job is on record now (the runner counts it): the reservation stops counting. A failed start
// drops the reservation.
async function release(ctx, token, jobId) {
  if (!token) return;
  try {
    await withStateLock(ctx, async function () {
      const st = readState(ctx);
      st.starts = st.starts.filter(function (x) {
        if (x.token !== token) return true;
        if (jobId) x.jobId = jobId;
        return !!jobId;
      });
      writeState(ctx, st);
    });
  } catch {
    /* best effort: the reservation expires by itself */
  }
}

// ---- text and the watch view ------------------------------------------------------------------------

function bar(pct, width) {
  if (typeof pct !== 'number') return '?'.repeat(width);
  const n = Math.max(0, Math.min(width, Math.round((pct / 100) * width)));
  return '█'.repeat(n) + '░'.repeat(width - n);
}

function countdown(hours) {
  if (typeof hours !== 'number') return '?';
  const d = Math.floor(hours / 24);
  const h = Math.floor(hours - d * 24);
  const m = Math.round((hours - Math.floor(hours)) * 60);
  return (d ? d + 'd ' : '') + h + 'h' + (d ? '' : ' ' + m + 'm');
}

function renderText(p, opts) {
  opts = opts || {};
  const lines = [];
  p.accounts.forEach(function (r) {
    const usedCol =
      r.used === null
        ? 'unreadable: ' + (r.unreadable || r.reason || 'no reading')
        : String(Math.round(r.used)).padStart(3) + '% used';
    lines.push(
      r.account.padEnd(16) +
        ' ' +
        bar(r.used, 20) +
        ' ' +
        usedCol +
        '  reset in ' +
        countdown(r.hoursToReset).padEnd(8) +
        ' burn ' +
        (r.burnPerHour === null ? '?' : r.burnPerHour + '%/h') +
        '  safe ' +
        (r.safeRatePerHour === null ? '?' : r.safeRatePerHour + '%/h') +
        '  → ' +
        r.recommendation.toUpperCase() +
        (r.login === 'long-lived' ? '  [long-lived]' : '') +
        (p.running[r.account] ? '  (' + p.running[r.account] + ' job(s))' : ''),
    );
    if (r.reason) lines.push(' '.repeat(17) + r.reason);
    if (opts.pools)
      r.pools.forEach(function (x) {
        lines.push(' '.repeat(17) + x.pool + ' ' + bar(x.used, 10) + ' ' + x.used + '%');
      });
  });
  lines.push('');
  if (p.upcoming && p.upcoming.length > 1)
    p.upcoming.forEach(function (u, i) {
      lines.push('job ' + (i + 1) + ': ' + (u.account ? u.account + ' — ' + u.reason : 'none — ' + u.reason));
    });
  lines.push(
    'next job' +
      (p.strategy && p.strategy !== 'pace' ? ' (' + p.strategy + ')' : '') +
      ': ' +
      (p.next.account ? p.next.account + ' — ' + p.next.reason : 'none — ' + p.next.reason),
  );
  const d = p.desktop;
  lines.push(
    'desktop app: ' +
      (d.action === 'move' ? 'move ' + d.current + ' → ' + d.to + ' (' + d.reason + ')' : d.action + ' — ' + d.reason),
  );
  return lines.join('\n');
}

export {
  RECS,
  STRATEGIES,
  strategyOf,
  poolGatesModel,
  pickUseItOrLoseIt,
  upcoming,
  DEFAULTS,
  STATE_FILE,
  settings,
  runToLimit,
  statePath,
  readState,
  writeState,
  classify429,
  limitMatch,
  evidenceLine,
  evidenceReason,
  noteLimit,
  clearMarks,
  markView,
  STANDSTILL_FILE,
  burnRates,
  readAccounts,
  gather,
  decide,
  paceOne,
  compute,
  loadOf,
  pick,
  desktopAdvice,
  pace,
  reserve,
  attach,
  release,
  pruneState,
  pickLockWaitMs,
  PICK_LOCK_WAIT_DEFAULT_MS,
  withStateLock,
  jobsSnapshot,
  snapshotCurrent,
  renderText,
  bar,
  countdown,
};
