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
import { atomicWrite } from './fsutil.js';

const RECS = ['take more', 'normal', 'slow down', 'rest', 'unknown'];
const STRATEGIES = ['pace', 'use-it-or-lose-it'];
const STATE_FILE = 'pace-state.json';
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
};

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
  return s;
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
    };
  } catch {
    return { starts: [], spent: {}, rate: {} };
  }
}

function writeState(ctx, st) {
  atomicWrite(statePath(ctx), JSON.stringify(st, null, 2) + '\n', 0o600);
}

// An attached run (`keyflip run --account … --attach`) is not a runner job: its reservation carries the
// process id and counts as a running job for as long as that process lives.
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM');
  }
}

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
  return st;
}

// ---- 429 classification -----------------------------------------------------------------------------

// 'quota' (a spent 5 h / weekly / model pool), 'rate' (requests per minute) or null. Only Claude's own
// error lines count, so a job whose output merely mentions "limit reached" or "resets at" is not
// mistaken for a spent account. Quota wins when a line carries both.
function classify429(text) {
  const s = String(text || '');
  if (!s) return null;
  if (
    /Claude AI usage limit reached|You(?:'ve| have) (?:hit|reached) your (?:weekly |5-hour |session |opus |fable |sonnet )?(?:usage )?limit|(?:usage|weekly|5-hour) limit reached|"type"\s*:\s*"rate_limit_error"[^\n]{0,200}(?:usage limit|quota)/i.test(
      s,
    )
  )
    return 'quota';
  if (
    /API Error:?\s*429|"type"\s*:\s*"rate_limit_error"|"type"\s*:\s*"overloaded_error"|429 Too Many Requests/i.test(s)
  )
    return 'rate';
  return null;
}

// Every writer of pace-state.json takes the same lock as the picker, so a reservation or a 429 mark
// is never lost to a concurrent read-modify-write.
async function withStateLock(ctx, fn, deps) {
  const lock = (deps && deps.lock) || (await import('./lock.js'));
  const held = await lock.acquire(ctx.configDir, { resource: 'pace-pick', timeoutMs: 15000 });
  try {
    return await fn();
  } finally {
    held.release();
  }
}

// Record a 429 against an account. quota -> rests until untilMs (the pool's reset when known, else
// the 5 h window); rate -> no new start on it for rateBackoffSeconds.
async function noteLimit(ctx, account, kind, opts) {
  opts = opts || {};
  const s = settings(ctx, opts);
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  if (!_profiles.isValidName(account)) throw new Error("invalid account name: '" + account + "'");
  if (kind !== 'quota' && kind !== 'rate') throw new Error("kind must be 'quota' or 'rate'");
  return withStateLock(ctx, async function () {
    const st = pruneState(readState(ctx), nowMs, s);
    if (kind === 'quota') {
      const until = msOf(opts.untilMs) || nowMs + 5 * HOUR_MS;
      st.spent[account] = { untilMs: until, at: new Date(nowMs).toISOString(), source: opts.source || null };
    } else {
      st.rate[account] = {
        untilMs: nowMs + s.rateBackoffSeconds * 1000,
        at: new Date(nowMs).toISOString(),
        source: opts.source || null,
      };
    }
    writeState(ctx, st);
    return {
      account: account,
      kind: kind,
      until: new Date(kind === 'quota' ? st.spent[account].untilMs : st.rate[account].untilMs).toISOString(),
    };
  });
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
        infos[n] = {
          status: e.status,
          usage: e.usage || null,
          lastGood: e.usage || e.lastGood || null,
          lastGoodAt: e.usage ? e.at : e.lastGoodAt,
          readAt: e.usage ? e.at : null,
          cached: true,
        };
      });
    } else {
      infos = await _usage.usageForProfiles(ctx, names, {
        fetch: opts.fetch,
        probeFetch: opts.probeFetch,
        webFetch: opts.webFetch,
        findSession: opts.findSession,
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
    return {
      account: name,
      runnable: opts.runnable ? opts.runnable(name) : login !== null && !deadReason && !duplicate,
      deadReason: deadReason || null,
      duplicate: duplicate,
      unreadable: ls.unreadable || null,
      login: login,
      status: (info && info.status) || 'no reading',
      used: wk ? round(wk.pct) : null,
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
  });
}

// ---- the model --------------------------------------------------------------------------------------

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
  if (r.used === null || r.used === undefined) {
    // A one-year token carries no profile scope, so its usage endpoint cannot be read: say that.
    row.reason =
      r.login === 'long-lived'
        ? 'long-lived token, usage unreadable'
        : 'no usage reading (' + (r.status || 'unknown') + ')';
    if (o.spent) {
      row.recommendation = 'rest';
      row.reason = 'a job hit a spent-quota 429 at ' + o.spent.at;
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
  if (o.spent) rests.push('a job hit a spent-quota 429 at ' + o.spent.at);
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
    if (!r.runnable) return skipped.push(_accountdir.notRunnableReason(r));
    if (r.recommendation === 'rest') return skipped.push(r.account + ': rest (' + r.reason + ')');
    if (r.recommendation === 'unknown') return;
    const rate = st.rate && st.rate[r.account];
    if (rate && rate.untilMs > nowMs) return skipped.push(r.account + ': per-minute rate limit, pacing');
    const running = load[r.account] || 0;
    const cap =
      r.recommendation === 'slow down' ? 1 : Math.max(1, Math.floor((r.safeRatePerHour || 0) / s.jobBurnPctPerHour));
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
    if (!r.runnable) return skipped.push(_accountdir.notRunnableReason(r));
    if (r.recommendation === 'rest') return skipped.push(r.account + ': rest (' + r.reason + ')');
    if (r.recommendation === 'unknown') return;
    const rate = st.rate && st.rate[r.account];
    if (rate && rate.untilMs > nowMs) return skipped.push(r.account + ': per-minute rate limit, pacing');
    const running = load[r.account] || 0;
    const cap =
      r.recommendation === 'slow down' ? 1 : Math.max(1, Math.floor((r.safeRatePerHour || 0) / s.jobBurnPctPerHour));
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
    return runner.list(ctx, { running: true });
  } catch {
    return [];
  }
}

// The desktop app's account from its config only: never the Keychain (no dialog from a background loop
// or a session-start hook, and no wait on one).
async function defaultDesktop(ctx) {
  if (!ctx.appDataDir) return null;
  try {
    const appauth = await import('./appauth.js');
    return appauth.activeProfileName(Object.assign({}, ctx, { safeStoragePassword: null })) || null;
  } catch {
    return null;
  }
}

// Pick and reserve under one lock, so two `keyflip run --account auto` started in the same second do
// not both land on the same account. The readings are taken before the lock; the state, the jobs and
// the pick inside it. The reservation counts as a running job until the runner records the job
// (release with its id) or startHoldSeconds pass.
async function reserve(ctx, deps) {
  deps = deps || {};
  const g = await gather(ctx, deps);
  return withStateLock(
    ctx,
    async function () {
      const p = await decide(ctx, g, Object.assign({}, deps, { state: undefined }));
      if (!p.next.account) return { account: null, reason: p.next.reason, pace: p };
      const st = pruneState(readState(ctx), g.nowMs, g.settings);
      const token = g.nowMs.toString(36) + '-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
      st.starts.push({ account: p.next.account, atMs: g.nowMs, token: token, jobId: null });
      writeState(ctx, st);
      return { account: p.next.account, reason: p.next.reason, token: token, pace: p };
    },
    deps,
  );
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
    const used = r.used === null ? '  ?' : String(Math.round(r.used)).padStart(3);
    lines.push(
      r.account.padEnd(16) +
        ' ' +
        bar(r.used, 20) +
        ' ' +
        used +
        '% used  reset in ' +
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
  noteLimit,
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
  renderText,
  bar,
  countdown,
};
