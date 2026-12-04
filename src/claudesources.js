// Claude usage for an account the OAuth usage endpoint will not read (FAB-2224, owner 4 Dec 2026:
// "Claude kotası okunamıyor ... hesap geçişi kör").
//
// A long-lived (inference-only) login has no `user:profile` scope, so GET /api/oauth/usage refuses it. Two
// other sources read it without the owner, tried in this order, each with its own rate-limit backoff:
//
//   web      the account's SAVED claude.ai browser session (resetread.webUsage): every window, Fable too.
//   headers  the `anthropic-ratelimit-unified-*` response headers of ONE one-token Messages call made with
//            the account's own login. Inference works with that token, and the answer (even a 429) carries
//            the 5h and 7d utilisation and reset. Costs a few tokens of the account's own plan, never the
//            paid API (no API key is ever used here).
//
// The third source, the in-app limit message, is limitsignal.js (read by quotatable.js).
//
// Every reading keeps its source and when it was read. Two saved logins that hold the SAME token are one
// account: the reading belongs to only one of them, and the other is reported as an owner step instead of
// showing the first one's numbers as its own. A login that is dead (refresh rejected) is an owner step
// with the exact action, raised once per day (needshuman.js).
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { atomicWrite } from './fsutil.js';
import * as _usage from './usage.js';
import * as _resetread from './resetread.js';
import * as _needshuman from './needshuman.js';
import * as _profiles from './profiles.js';
import * as _config from './config.js';
import * as _identity from './identity.js';

const FILE = 'usage-sources.json';
const MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
const PROBE_MODEL = 'claude-haiku-4-5';
const MIN = 60 * 1000;
const INTERVAL_MS = { web: 10 * MIN, headers: 5 * MIN };
const BACKOFF_BASE_MS = { web: 10 * MIN, headers: 5 * MIN };
const BACKOFF_MAX_MS = { web: 6 * 60 * MIN, headers: 2 * 60 * MIN };
const SOURCES = ['web', 'headers'];

function fp(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 16);
}
function tokenOfBlob(blob) {
  try {
    return JSON.parse(blob).claudeAiOauth.accessToken || null;
  } catch {
    return null;
  }
}
function filePath(ctx) {
  return path.join(ctx.configDir, FILE);
}
function readState(ctx) {
  const st = Object.create(null);
  try {
    const j = JSON.parse(fs.readFileSync(filePath(ctx), 'utf8'));
    if (j && typeof j === 'object' && !Array.isArray(j))
      Object.keys(j).forEach(function (k) {
        if (k !== '__proto__' && j[k] && typeof j[k] === 'object') st[k] = j[k];
      });
  } catch {
    /* none */
  }
  return st;
}
function writeState(ctx, st) {
  try {
    atomicWrite(filePath(ctx), JSON.stringify(st) + '\n', 0o600);
  } catch {
    /* best effort */
  }
}

// ---- the headers source ----------------------------------------------------------------------------

function hdr(res, name) {
  const h = res && res.headers;
  if (!h) return null;
  if (typeof h.get === 'function') return h.get(name);
  return h[name] !== undefined ? h[name] : null;
}
function iso(epochSec) {
  const n = Number(epochSec);
  if (!isFinite(n) || n <= 0) return null;
  return new Date(n < 1e11 ? n * 1000 : n).toISOString();
}
const HEADER_WINDOWS = { '5h': 'five_hour', '7d': 'seven_day' };

// The unified rate-limit headers -> the usage endpoint's own JSON shape (so parseUsage names the windows).
// utilization is a fraction (0.17); a rejected answer with no utilisation puts the binding window at 100 %.
// -> usage object | null
function usageFromHeaders(res) {
  const data = {};
  const names = [];
  const h = res && res.headers;
  if (h && typeof h.forEach === 'function')
    h.forEach(function (_v, k) {
      names.push(String(k).toLowerCase());
    });
  else if (h && typeof h === 'object') Object.keys(h).forEach((k) => names.push(k.toLowerCase()));
  names.forEach(function (n) {
    const m = /^anthropic-ratelimit-unified-([a-z0-9_]+)-utilization$/.exec(n);
    if (!m) return;
    const frac = parseFloat(hdr(res, n));
    if (!isFinite(frac)) return;
    const key = HEADER_WINDOWS[m[1]] || (/^7d_(.+)$/.test(m[1]) ? 'seven_day_' + m[1].slice(3) : null);
    if (!key) return;
    data[key] = {
      utilization: Number((frac * 100).toFixed(2)),
      resets_at: iso(hdr(res, 'anthropic-ratelimit-unified-' + m[1] + '-reset')),
    };
  });
  const status = String(hdr(res, 'anthropic-ratelimit-unified-status') || '').toLowerCase();
  if (status && status !== 'allowed' && status !== 'allowed_warning') {
    const claim = String(hdr(res, 'anthropic-ratelimit-unified-representative-claim') || '').toLowerCase();
    const key = claim === 'five_hour' ? 'five_hour' : claim === 'seven_day' ? 'seven_day' : null;
    if (key)
      data[key] = {
        utilization: 100,
        resets_at: iso(hdr(res, 'anthropic-ratelimit-unified-reset')) || (data[key] && data[key].resets_at) || null,
      };
  }
  return Object.keys(data).length ? _usage.parseUsage(data) : null;
}

// One tiny Messages call. -> { usage } | { usage: null, reason, httpStatus, retryAfterMs, dead? }
async function probeHeaders(token, opts) {
  opts = opts || {};
  const doFetch = opts.probeFetch || (!process.env.KEYFLIP_TEST_OFFLINE && typeof fetch !== 'undefined' ? fetch : null);
  if (!doFetch || !token) return { usage: null, reason: 'offline', httpStatus: null };
  let res;
  try {
    res = await doFetch(MESSAGES_URL, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'anthropic-beta': 'oauth-2025-04-20',
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
        'user-agent': 'keyflip-usage-probe',
      },
      body: JSON.stringify({
        model: opts.model || PROBE_MODEL,
        max_tokens: 1,
        messages: [{ role: 'user', content: '.' }],
      }),
      signal:
        typeof AbortSignal !== 'undefined' && AbortSignal.timeout
          ? AbortSignal.timeout(opts.timeoutMs || 15000)
          : undefined,
    });
  } catch (e) {
    return { usage: null, reason: 'the probe could not reach the service', httpStatus: null };
  }
  const usage = usageFromHeaders(res);
  if (usage) return { usage, httpStatus: res.status };
  const status = res && res.status;
  return {
    usage: null,
    httpStatus: status || null,
    retryAfterMs: parseRetryAfterMs(hdr(res, 'retry-after'), opts.nowMs),
    dead: status === 401,
    reason:
      status === 401
        ? 'the saved login was refused (401): it is dead'
        : 'the answer carried no rate-limit headers (HTTP ' + (status || '?') + ')',
  };
}
function parseRetryAfterMs(v, nowMs) {
  if (v === null || v === undefined) return null;
  const t = String(v).trim();
  if (/^[0-9]+(\.[0-9]+)?$/.test(t)) return Math.min(Math.round(parseFloat(t) * 1000), 6 * 3600 * 1000);
  const d = Date.parse(t);
  return isFinite(d) ? Math.min(Math.max(0, d - (nowMs !== undefined ? nowMs : Date.now())), 6 * 3600 * 1000) : null;
}

// ---- shared tokens -----------------------------------------------------------------------------------

// Which saved accounts hold the SAME access token as `name`? -> { names: [...], owner } where owner is the
// one the reading is attributed to: the account the CLI is on now, else the first by name.
function sharedToken(ctx, name, token, opts) {
  opts = opts || {};
  const names = [];
  let all = [];
  try {
    all = Array.isArray(opts.accounts) ? opts.accounts : _profiles.list(ctx.configDir);
  } catch {
    all = [];
  }
  const mine = fp(token);
  all.forEach(function (n) {
    let blob = null;
    try {
      blob = ctx.store.getProfile(n);
    } catch {
      blob = null;
    }
    const t = blob ? tokenOfBlob(blob) : null;
    if (t && fp(t) === mine) names.push(n);
  });
  if (names.length < 2) return { names: names, owner: name };
  let active = null;
  try {
    active = typeof opts.activeCli === 'string' ? opts.activeCli : activeCliName(ctx);
  } catch {
    active = null;
  }
  // an account the saved browser session already reads for itself does not need the shared token's headers
  const state = readState(ctx);
  const own = function (n) {
    return !(state[n] && state[n].source === 'web' && state[n].usage);
  };
  const cands = names.filter(own);
  const pool = cands.length ? cands : names;
  const owner = active && pool.indexOf(active) !== -1 ? active : pool.slice().sort()[0];
  return { names: names, owner: owner };
}
function activeCliName(ctx) {
  try {
    const id = _identity.liveSync(ctx);
    return id && id.source && id.source !== 'label' && id.name ? id.name : null;
  } catch {
    return null;
  }
}

// ---- the ladder --------------------------------------------------------------------------------------

function backoffUntil(entry, source, nowMs, retryAfterMs) {
  const strikes = ((entry.tries && entry.tries[source] && entry.tries[source].strikes) || 0) + 1;
  const wait = Math.min(BACKOFF_BASE_MS[source] * Math.pow(2, strikes - 1), BACKOFF_MAX_MS[source]);
  return { strikes: strikes, until: nowMs + Math.max(wait, retryAfterMs || 0) };
}

/**
 * Read one account's usage from the fallback sources.
 * opts: { nowMs, webFetch, probeFetch, findSession, web:false, headers:false, force, accounts, activeCli }
 * -> { usage, source: 'web'|'headers', readAt (ms), cached: bool }
 *  | { usage: null, reason, dead?: true, duplicateOf?: name }
 */
async function readFallback(ctx, name, blob, opts) {
  opts = opts || {};
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const token = tokenOfBlob(blob);
  const st = readState(ctx);
  const entry = st[name] && typeof st[name] === 'object' ? st[name] : {};
  entry.tries = entry.tries && typeof entry.tries === 'object' ? entry.tries : {};
  const tfp = token ? fp(token) : null;
  if (entry.fp && tfp && entry.fp !== tfp) {
    // a renewed sign-in: nothing learned about the old one counts
    delete entry.usage;
    entry.tries = {};
  }
  entry.fp = tfp;
  const reasons = [];
  const keep = function (res) {
    st[name] = entry;
    writeState(ctx, st);
    return res;
  };

  if (entry.usage && !opts.force && entry.source && nowMs >= entry.at && nowMs - entry.at < INTERVAL_MS[entry.source]) {
    return { usage: entry.usage, source: entry.source, readAt: entry.at, cached: true };
  }

  // 1. the saved browser session
  if (opts.web !== false) {
    const t = entry.tries.web;
    if (t && t.until > nowMs && !opts.force)
      reasons.push('browser session: retried after ' + new Date(t.until).toISOString());
    else {
      let r;
      try {
        r = await _resetread.webUsage(ctx, name, {
          webFetch: opts.webFetch,
          findSession: opts.findSession,
          nowMs: nowMs,
        });
      } catch (e) {
        r = { usage: null, reason: (e && e.message) || 'failed' };
      }
      if (r && r.usage) {
        entry.usage = r.usage;
        entry.source = 'web';
        entry.at = nowMs;
        delete entry.tries.web;
        return keep({ usage: r.usage, source: 'web', readAt: nowMs, cached: false });
      }
      entry.tries.web = backoffUntil(entry, 'web', nowMs, null);
      reasons.push('browser session: ' + ((r && r.reason) || 'no reading'));
    }
  }

  // 2. the rate-limit headers, only for the account the token really belongs to
  if (opts.headers !== false && token) {
    const sh = sharedToken(ctx, name, token, opts);
    if (sh.owner !== name) {
      entry.duplicateOf = sh.owner;
      reasons.push(
        'its saved CLI login is the same token as ' +
          sh.owner +
          ', so the headers belong to that account (sign in as this one: keyflip login ' +
          name +
          ')',
      );
    } else {
      delete entry.duplicateOf;
      const t = entry.tries.headers;
      if (t && t.until > nowMs && !opts.force)
        reasons.push('headers: retried after ' + new Date(t.until).toISOString());
      else {
        const r = await probeHeaders(token, Object.assign({}, opts, { nowMs: nowMs }));
        if (r.usage) {
          entry.usage = r.usage;
          entry.source = 'headers';
          entry.at = nowMs;
          delete entry.tries.headers;
          delete entry.dead;
          return keep({ usage: r.usage, source: 'headers', readAt: nowMs, cached: false });
        }
        entry.tries.headers = backoffUntil(entry, 'headers', nowMs, r.retryAfterMs);
        if (r.dead) entry.dead = true;
        reasons.push('headers: ' + r.reason);
      }
    }
  }
  const out = { usage: null, reason: reasons.join('; ') || 'no fallback source available' };
  entry.lastReason = out.reason;
  if (entry.dead) out.dead = true;
  if (entry.duplicateOf) out.duplicateOf = entry.duplicateOf;
  // an older reading of the same login is still better than none, marked with its age
  if (entry.usage && entry.source) {
    out.lastGood = entry.usage;
    out.lastGoodAt = entry.at;
    out.lastGoodSource = entry.source;
  }
  return keep(out);
}

// ---- owner steps -------------------------------------------------------------------------------------

/**
 * The accounts that need the owner: a login that is dead, and a saved login that is another account's token.
 * Raises each once a day as a "needs human" notice with the exact action, and closes the notice when the
 * problem is gone. -> [{ name, kind: 'login-dead'|'login-duplicate', fix, text }]
 */
async function ownerSteps(ctx, opts) {
  opts = opts || {};
  const steps = [];
  let names = [];
  try {
    names = Array.isArray(opts.accounts) ? opts.accounts : _profiles.list(ctx.configDir);
  } catch {
    names = [];
  }
  let accountdir = null;
  try {
    accountdir = await import('./accountdir.js');
  } catch {
    accountdir = null;
  }
  const seen = new Map();
  names.forEach(function (n) {
    let blob = null;
    try {
      blob = ctx.store.getProfile(n);
    } catch {
      blob = null;
    }
    const tok = blob ? tokenOfBlob(blob) : null;
    if (!tok) return;
    const f = fp(tok);
    if (!seen.has(f)) seen.set(f, []);
    seen.get(f).push(n);
    const dead = accountdir && typeof accountdir.deadLogin === 'function' ? accountdir.deadLogin(ctx, n, opts) : null;
    if (dead)
      steps.push({
        name: n,
        kind: 'login-dead',
        fix: 'keyflip login ' + n,
        text: dead,
      });
  });
  seen.forEach(function (group) {
    if (group.length < 2) return;
    const owner = sharedToken(ctx, group[0], tokenOfBlob(ctx.store.getProfile(group[0])), opts).owner;
    group.forEach(function (n) {
      if (n === owner) return;
      steps.push({
        name: n,
        kind: 'login-duplicate',
        fix: 'keyflip login ' + n,
        text:
          n +
          ': its saved CLI login is the same token as ' +
          owner +
          ' (a switch between them changes nothing for the CLI)',
      });
    });
  });
  if (opts.raise !== false) {
    const open = new Set();
    steps.forEach(function (s) {
      const key = 'claude-login/' + s.name + '/' + s.kind;
      open.add(key);
      try {
        _needshuman.raise(
          ctx,
          { key: key, source: 'claude-login', kind: s.kind, account: s.name, text: s.text, fix: s.fix },
          { nowMs: opts.nowMs },
        );
      } catch {
        /* best effort */
      }
    });
    try {
      _needshuman.list(ctx).forEach(function (n) {
        if (/^claude-login\//.test(n.key) && !open.has(n.key)) _needshuman.clear(ctx, n.key);
      });
    } catch {
      /* best effort */
    }
  }
  return steps;
}

// The saved accounts that are not real Claude accounts (no credential of any kind): helper entries.
function intervalMs(source) {
  return INTERVAL_MS[source] || 0;
}

export {
  FILE,
  SOURCES,
  PROBE_MODEL,
  readFallback,
  probeHeaders,
  usageFromHeaders,
  sharedToken,
  ownerSteps,
  intervalMs,
  readState,
};
// `usage.sources` switches the whole ladder off
function enabled(ctx) {
  try {
    return _config.get(ctx, 'usage.sources') !== false;
  } catch {
    return true;
  }
}
export { enabled };
