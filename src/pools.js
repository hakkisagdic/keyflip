// Every quota pool on the machine in one reading: Claude accounts (5h / weekly / Fable), Antigravity (agy) groups,
// Kiro credits, Codex, keysmith gateway spend caps (Console API, failover, TokenRouter, DeepSeek, ...), Qoder credits
// and hand-recorded API credits with their expiry dates.
//
// Display rules (owner, Nov-Dec 2026): USED first, then what is left; API credits as exact numbers with their expiry;
// Qoder has no expiry; pools that would expire unused are flagged, soonest first. keyflip only MEASURES here: nothing in
// this file stops, throttles or switches anything.
//
// Every reader is injectable (deps.readers[name]) and failure-isolated: one broken reader yields one row with a reason,
// never an exception. Secrets are never read into a row (credential files are not opened; only counters are).
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import * as _quotatable from './quotatable.js';
import * as _agyusage from './agyusage.js';
import * as _antigravity from './antigravity.js';
import * as _qoder from './qoder.js';
import * as _commandcode from './commandcode.js';
import * as _profiles from './profiles.js';
import * as _identity from './identity.js';
import * as _odometer from './odometer.js';
import * as _provusage from './provusage.js';
import * as _toolusage from './toolusage.js';
import * as _exceptions from './exceptions.js';
import * as _history from './history.js';
import * as _journal from './kfagent/journal.js';
import * as _failover from './failover.js';
import * as _exec from './exec.js';
import * as _config from './config.js';
import * as _lock from './lock.js';
import * as _notify from './notify.js';
import * as _ledger from './ledger.js';
import * as _poolspick from './poolspick.js';
import * as _poolnotes from './poolnotes.js';
import * as _compute from './compute.js';
import * as _kirokeys from './kirokeys.js';
import { atomicWrite, sortKeys } from './fsutil.js';
import { causeOf, isMissing } from './readfault.js';

// under its own folder: a *.json file next to the account files would be read as a saved account
const RECORDS_FILE = path.join('pools', 'records.json');
const PARKED_FILE = path.join('pools', 'parked.json');
const GH_TIMEOUT_MS = 15 * 1000;
const DETECT_MAX_BYTES = 1024 * 1024;
const COPILOT_PARK_PATTERNS = [
  /exceeded your monthly quota/i,
  /monthly premium request/i,
  /premium requests? (?:limit|allowance|quota)/i,
];
const BUILTIN_PARK_PATTERNS = { copilot: COPILOT_PARK_PATTERNS };
const POOL_SOURCE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const PROTO_KEYS = ['__proto__', 'constructor', 'prototype'];
// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\u0000-\u001f\u007f]/;
const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const GATEWAY_USE = 'gateway use, 7 days';
const NO_LOG = 'no keysmith usage log on this machine';
const STALE_LIVE_S = 30 * 60; // a live reader older than this is shown as stale
const EXPIRY_HORIZON_MS = 7 * DAY_MS; // "will expire unused" looks this far ahead
const EXPIRY_ALERT_MS = 48 * HOUR_MS; // exception: expiring within 48 h ...
const EXPIRY_ALERT_UNUSED_PCT = 30; // ... with more than 30 % unused
const CONSOLE_PROMO_ALERT_MS = 72 * HOUR_MS; // a Console promo within 72 h is always flagged (any amount left)
const BURN_ALERT_USED_PCT = 80; // exception: weekly pool above 80 % used ...
const BURN_ALERT_WEEK_FRACTION = 0.6; // ... before 60 % of its week has passed
const PY_TIMEOUT_MS = 70 * 1000;
const KAGGLE_TIMEOUT_MS = 30 * 1000;
const KAGGLE_MAX_OUT = 64 * 1024;
const PACE_FRESH_MS = 12 * HOUR_MS; // a reading older than this is not judged for pace
const COMMANDCODE_API_HOST = 'https://api.commandcode.ai';
const COMMANDCODE_TIMEOUT_MS = 10 * 1000;
const COMMANDCODE_CACHE_TTL_MS = 10 * 60 * 1000;
const COMMANDCODE_CACHE_FILE = path.join('pools', 'commandcode-usage.json');
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const NIBBLE_ALPHA = 'abcdefghijklmnop';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function isObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
function numOr(v, d) {
  return typeof v === 'number' && Number.isFinite(v) ? v : d;
}
function isoOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const ms = typeof v === 'number' ? v : Date.parse(String(v));
  if (!Number.isFinite(ms) || ms < Date.UTC(2000, 0, 1)) return null; // 1970 epoch placeholders are no date
  return new Date(ms).toISOString();
}
function nowOf(ctx, deps) {
  if (deps && typeof deps.now === 'function') return deps.now();
  if (deps && typeof deps.nowMs === 'number') return deps.nowMs;
  if (ctx && typeof ctx.now === 'function') {
    const v = ctx.now();
    const ms = typeof v === 'number' ? v : Date.parse(v);
    if (Number.isFinite(ms)) return ms;
  }
  return Date.now();
}
function round2(n) {
  return Math.round(n * 100) / 100;
}
function pctOf(used, total) {
  return total > 0 ? Math.min(100, Math.max(0, (used / total) * 100)) : null;
}

// One normalised pool. unit: pct | usd | credits | req | hours. kind: window (renews), balance (expires), spend (a cap over a period),
// load (how busy a part of this machine is).
function makePool(f, nowMs) {
  const unit = ['pct', 'usd', 'credits', 'req', 'hours'].indexOf(f.unit) !== -1 ? f.unit : 'pct';
  let used = numOr(f.used, null);
  let left = numOr(f.left, null);
  let total = numOr(f.total, null);
  if (unit === 'pct') {
    if (used === null && left !== null) used = round2(100 - left);
    if (left === null && used !== null) left = round2(100 - used);
    if (total === null && used !== null) total = 100;
  } else {
    if (total !== null && used !== null && left === null) left = round2(Math.max(0, total - used));
    if (total !== null && left !== null && used === null) used = round2(Math.max(0, total - left));
    if (total === null && used !== null && left !== null) total = round2(used + left);
  }
  const usedPct = unit === 'pct' ? used : used !== null && total ? pctOf(used, total) : null;
  if (f.state === 'ended') left = null; // a cap that ended has nothing left to spend, whatever was unused
  const resetsAt = isoOrNull(f.resetsAt);
  const expiresAt = isoOrNull(f.expiresAt);
  const asOf = isoOrNull(f.asOf);
  const ageSeconds = asOf ? Math.max(0, Math.round((nowMs - Date.parse(asOf)) / 1000)) : null;
  let state = f.state || (used === null && left === null && !f.spendOnly ? 'unknown' : 'live');
  const resetMs = Date.parse(isoOrNull(f.resetsAt) || '');
  if (state === 'live' && f.kind !== 'spend' && Number.isFinite(resetMs) && resetMs < nowMs) {
    state = 'stale'; // the reading predates its own reset: the figure no longer holds
    f = Object.assign({}, f, { reason: f.reason || 'reading is from before its reset' });
  }
  if (state === 'out' && Number.isFinite(resetMs) && resetMs <= nowMs) {
    state = 'stale';
    f = Object.assign({}, f, { reason: f.reason || 'reading is from before its reset' });
  }
  if ((state === 'live' || state === 'out') && ageSeconds !== null && ageSeconds > (f.staleAfterS || STALE_LIVE_S))
    state = 'stale';
  // 'ended': the pool is over or its source is switched off. What it still held cannot be spent, so nothing is "left".
  if (state === 'ended') left = null;
  const p = {
    source: String(f.source),
    account: String(f.account || 'default'),
    pool: String(f.pool),
    label: f.label || String(f.source) + ' ' + String(f.account || 'default') + ' ' + String(f.pool),
    kind: f.kind || 'window',
    unit: unit,
    used: used,
    left: left,
    total: total,
    usedPct: usedPct === null ? null : round2(usedPct),
    resetsAt: resetsAt,
    expiresAt: expiresAt,
    noExpiry: !!f.noExpiry,
    asOf: asOf,
    ageSeconds: ageSeconds,
    state: state,
  };
  if (_compute.isCompute(p)) p.group = 'compute';
  if (f.reason) p.reason = String(f.reason);
  if (f.note) p.note = String(f.note);
  if (f.overage) p.overage = round2(f.overage);
  if (f.scope) p.scope = String(f.scope);
  const grantedAt = isoOrNull(f.grantedAt);
  if (grantedAt) p.grantedAt = grantedAt;
  const previousLeft = numOr(f.previousLeft, null);
  if (previousLeft !== null) p.previousLeft = previousLeft;
  // "Will expire unused": something is lost at the reset or expiry, it is near, and a real share is still unused.
  // A 5-hour window renews all the time and is never flagged.
  const endMs = Date.parse(expiresAt || resetsAt || '');
  p.endsAt = Number.isFinite(endMs) ? new Date(endMs).toISOString() : null;
  p.unusedPct = usedPct === null || state === 'ended' ? null : round2(100 - usedPct);
  p.willExpireUnused =
    !p.noExpiry &&
    state !== 'unknown' &&
    p.pool !== '5h' &&
    p.pool !== 'five-hour' &&
    Number.isFinite(endMs) &&
    endMs > nowMs &&
    endMs - nowMs <= EXPIRY_HORIZON_MS &&
    p.unusedPct !== null &&
    p.unusedPct > EXPIRY_ALERT_UNUSED_PCT &&
    (f.kind !== 'spend' || !!expiresAt);
  return p;
}

// ---------------------------------------------------------------------------------------------------- readers
function authish(reason) {
  return /no-token|no OAuth access token|unauth|expired|401|403|re-?login|sign(ed)?[- ]?out|login required|not logged/i.test(
    String(reason || ''),
  );
}

async function readClaude(ctx, nowMs, deps) {
  const quotaDeps = Object.assign({}, (deps && deps.quotaDeps) || {});
  if (deps && deps.budget) quotaDeps.keychainBudget = deps.budget;
  const rows = await _quotatable.buildRows(ctx, quotaDeps);
  if (quotaDeps.keychainBudget && quotaDeps.keychainBudget.timedOut()) {
    // A skipped credential read leaves the foreign-account check unresolved: answer from the record instead.
    throw new Error('claude reading did not answer in time');
  }
  const out = [];
  rows
    .filter(function (r) {
      return r.tool === 'claude';
    })
    .forEach(function (r) {
      const asOf =
        r.ageSeconds !== null && r.ageSeconds !== undefined
          ? new Date(nowMs - r.ageSeconds * 1000).toISOString()
          : null;
      const bad = r.used === null;
      out.push(
        makePool(
          {
            source: 'claude',
            account: r.account,
            pool: r.pool,
            used: r.used,
            left: r.left,
            unit: 'pct',
            resetsAt: r.resetsAt,
            asOf: asOf,
            staleAfterS: 2 * 3600,
            state: bad ? (authish(r.reason) ? 'auth-error' : 'unknown') : 'live', // the refresh daemon keeps the cache fresh; makePool marks it stale by age
            reason: r.reason,
          },
          nowMs,
        ),
      );
    });
  return out;
}

const AGY_GROUP_LABEL = { gemini: 'Gemini models', claude_gpt: 'Claude and GPT models' };

async function readAgy(ctx, nowMs, deps) {
  const budget = deps && deps.budget;
  if (budget) {
    const ms = clampMs(budget, _agyusage.AGY_TIMEOUT_MS);
    if (ms <= 0) {
      return [
        makePool(
          { source: 'agy', account: 'default', pool: 'usage', state: 'unknown', reason: 'agy /usage not readable' },
          nowMs,
        ),
      ];
    }
  }
  const agyOpts = Object.assign({ writeMeta: false, now: () => nowMs }, (deps && deps.agy) || {});
  if (budget) {
    agyOpts.timeoutMs = clampMs(budget, _agyusage.AGY_TIMEOUT_MS);
    agyOpts.remaining = function () {
      return budget.remaining();
    };
  }
  const res = await _agyusage.readUsage(ctx, agyOpts);
  if (budget && !res) budget.markTimedOut();
  if (!res || res.status !== 'ok') {
    if (budget && res && /did not answer/.test(String(res.reason || ''))) {
      budget.markTimedOut();
      throw new Error('agy reading did not answer in time');
    }
    const why = sanitizeShortText(res && res.reason, 160, ctx && ctx.home);
    return [
      makePool(
        {
          source: 'agy',
          account: 'default',
          pool: 'usage',
          state: authish(why) ? 'auth-error' : 'unknown',
          reason: 'agy /usage not readable' + (why ? ': ' + why : ''),
        },
        nowMs,
      ),
    ];
  }
  const out = [];
  Object.keys(res.groups).forEach(function (gk) {
    const g = res.groups[gk];
    Object.keys(g.windows).forEach(function (wk) {
      const w = g.windows[wk];
      if (w.disabled) return;
      out.push(
        makePool(
          {
            source: 'agy',
            account: AGY_GROUP_LABEL[gk] || g.name || gk,
            pool: wk,
            used: w.used,
            left: w.left,
            unit: 'pct',
            resetsAt: w.resetsAt,
            asOf: res.readAt,
          },
          nowMs,
        ),
      );
    });
  });
  if (res.credits !== null && res.credits !== undefined) {
    const c = typeof res.credits === 'number' ? res.credits : numOr(res.credits && res.credits.remaining, null);
    if (c !== null) {
      out.push(
        makePool(
          {
            source: 'agy',
            account: 'default',
            pool: 'credits',
            kind: 'balance',
            unit: 'credits',
            left: c,
            asOf: res.readAt,
            noExpiry: true,
            note: 'agy shows the balance only, no total',
          },
          nowMs,
        ),
      );
    }
  }
  return out;
}

function keysmithDir(ctx, deps) {
  return (deps && deps.keysmithDir) || path.join((ctx && ctx.home) || os.homedir(), '.local', 'share', 'keysmith');
}
function keysmithConfig(ctx, deps) {
  const p =
    (deps && deps.keysmithConfig) || path.join((ctx && ctx.home) || os.homedir(), '.config', 'keysmith', 'config.json');
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return {};
  }
}

// What keysmith closed apart from its config (`keysmith close <source>`): closed-sources.json beside the config, or null
// when the file is there and cannot be used. keysmith then refuses every source that can spend money.
function keysmithClosed(ctx, deps) {
  const cfg =
    (deps && deps.keysmithConfig) || path.join((ctx && ctx.home) || os.homedir(), '.config', 'keysmith', 'config.json');
  try {
    const d = JSON.parse(fs.readFileSync(path.join(path.dirname(cfg), 'closed-sources.json'), 'utf8'));
    return isObj(d) && isObj(d.closed) ? d.closed : null;
  } catch (e) {
    return e && e.code === 'ENOENT' ? {} : null;
  }
}

// Why a cap no longer stands for money that can be spent, or null while it does.
function capEnded(c, cfg, closed, nowMs) {
  const own = (o) => (isObj(o) && Object.prototype.hasOwnProperty.call(o, c.adapter) ? o[c.adapter] : null);
  if (Number.isFinite(c.untilMs) && c.untilMs <= nowMs)
    return 'its window ended ' + new Date(c.untilMs).toISOString().slice(0, 10);
  if (keysmithDisabled(cfg)[c.adapter]) return 'its source is disabled in keysmith';
  if (closed === null) return "keysmith's closed-sources.json cannot be read, so it refuses paid sources";
  if (own(closed)) return 'its source is closed in keysmith';
  return null;
}

// Kiro: keysmith's credit guard keeps the figure kiro-cli's /usage reported for every login. Only counters are read.
// The Kiro usage endpoint's answer for the kiro-cli login, as `keyflip quota sources` (keyflipd, every few minutes) keeps
// it in tool-usage.json. The credit guard only learns a figure when a job runs, so its own can be a day old.
function kiroApiRow(ctx, nowMs) {
  const e = _toolusage.readCache(ctx).kiro;
  if (!isObj(e) || typeof e.used !== 'number') return null;
  const credits = /^([\d.]+) \/ ([\d.]+)/.exec(String(e.detail || ''));
  const f = { source: 'kiro', account: 'kiro-cli', pool: 'monthly', kind: 'balance', unit: 'pct', used: e.used };
  if (credits) {
    const used = round2(Number(credits[1]));
    const total = round2(Number(credits[2]));
    Object.assign(f, { unit: 'credits', used: used, total: total, overage: used > total ? used - total : 0 });
  }
  return makePool(
    Object.assign(f, { resetsAt: e.resetsAt, asOf: e.readAt, staleAfterS: 2 * 3600, note: 'kiro usage endpoint' }),
    nowMs,
  );
}

// One row per Kiro account: the kiro-cli login (the newer of its two readings) and every `keyflip kiro apikey` entry.
async function readKiro(ctx, nowMs, deps) {
  let rows = readKiroGuard(ctx, nowMs, deps);
  const api = kiroApiRow(ctx, nowMs);
  // several logins in the guard: which of them the endpoint answered for is not known, so nothing is replaced
  if (api && rows.length === 1 && !(Date.parse(rows[0].asOf || '') >= Date.parse(api.asOf || ''))) rows = [api];
  return rows.concat(_kirokeys.rows(ctx, readRecords(ctx)).map((f) => makePool(f, nowMs)));
}

function readKiroGuard(ctx, nowMs, deps) {
  let d;
  try {
    d = JSON.parse(fs.readFileSync(path.join(keysmithDir(ctx, deps), 'credit-guard.json'), 'utf8'));
  } catch {
    return [
      makePool(
        {
          source: 'kiro',
          account: 'kiro-cli',
          pool: 'credits',
          kind: 'balance',
          unit: 'credits',
          state: 'unknown',
          reason: 'credit-guard.json unreadable',
        },
        nowMs,
      ),
    ];
  }
  const best = {};
  Object.keys(d.logins || {}).forEach(function (k) {
    const v = d.logins[k] || {};
    const rd = v.reading || {};
    if (typeof rd.used !== 'number' || typeof rd.limit !== 'number') return;
    const key = k.split('#').pop();
    if (!best[key] || (v.at || 0) > (best[key].at || 0)) best[key] = { at: v.at || 0, rd: rd };
  });
  const seen = {};
  const list = Object.keys(best)
    .map((k) => best[k])
    .filter(function (b) {
      // a reading whose reset day has passed belongs to an earlier month: a newer one replaces it
      const r = Date.parse(b.rd.resetsOn || '');
      return !(Number.isFinite(r) && r < nowMs);
    })
    .sort((a, b) => b.at - a.at);
  const out = [];
  list.forEach(function (b, i) {
    const sig = b.rd.used + '|' + b.rd.limit + '|' + b.rd.resetsOn;
    if (seen[sig]) return;
    seen[sig] = true;
    out.push(
      makePool(
        {
          source: 'kiro',
          // the newest reading is the login in place: its park key `kiro:kiro-cli` stays the same
          account: 'kiro-cli' + (i > 0 ? '-' + (i + 1) : ''),
          pool: 'monthly',
          kind: 'balance',
          unit: 'credits',
          used: b.rd.used,
          total: b.rd.limit,
          left: Math.max(0, round2(b.rd.limit - b.rd.used)),
          overage: b.rd.used > b.rd.limit ? b.rd.used - b.rd.limit : 0,
          resetsAt: b.rd.resetsOn,
          asOf: new Date(b.at).toISOString(),
          staleAfterS: 2 * 3600,
        },
        nowMs,
      ),
    );
  });
  if (!out.length) {
    out.push(
      makePool(
        {
          source: 'kiro',
          account: 'kiro-cli',
          pool: 'monthly',
          kind: 'balance',
          unit: 'credits',
          state: 'unknown',
          reason: 'no current reading in the credit guard',
        },
        nowMs,
      ),
    );
  }
  return out;
}

// Codex rows come from two places. The API reading keyflip keeps in <configDir>/tool-usage.json (written by
// `keyflip quota` and the daemon; the account's own usage endpoint, no model call) measures the whole account,
// other users' spend included. The local session record (`$CODEX_HOME/sessions`) is only the last rate-limit
// snapshot Codex itself wrote on this machine, so it is the fallback: it is used for a pool the cache has no
// row for, and a snapshot whose window already reset is never shown as a figure (its percentage is for a
// window that no longer exists). This function reads the cache; it makes no network call.
function codexApiRows(ctx, nowMs) {
  let cache = {};
  try {
    cache = _toolusage.readCache(ctx) || {};
  } catch {
    cache = {};
  }
  const entries = cache.codex && typeof cache.codex === 'object' ? cache.codex : {};
  const rows = [];
  Object.keys(entries)
    .sort()
    .forEach(function (slug) {
      const e = entries[slug];
      if (!e || typeof e !== 'object' || typeof e.used !== 'number' || !Number.isFinite(e.used)) return;
      const readAt = isoOrNull(e.readAt);
      const resetMs = Date.parse(isoOrNull(e.resetsAt) || '');
      const base = {
        source: 'codex',
        account: slug,
        pool: e.pool === '5h' ? '5h' : 'weekly',
        unit: 'pct',
        resetsAt: e.resetsAt,
        asOf: readAt,
        staleAfterS: 2 * 3600,
        note: String(e.source || 'codex-api'),
      };
      if (Number.isFinite(resetMs) && resetMs < nowMs) {
        // the window reset after this reading: the old figure no longer holds, so no number is shown
        rows.push(
          makePool(Object.assign(base, { state: 'stale', reason: 'the window reset after this reading' }), nowMs),
        );
        return;
      }
      rows.push(makePool(Object.assign(base, { used: e.used }), nowMs));
    });
  return rows;
}

async function readCodex(ctx, nowMs, deps) {
  const apiRows = codexApiRows(ctx, nowMs);
  const apiPools = {};
  apiRows.forEach(function (r) {
    apiPools[r.pool] = true;
  });
  const res = await _provusage.readOne(
    ctx,
    'codex',
    Object.assign({ fetch: null, now: () => nowMs }, (deps && deps.prov) || {}),
  );
  if (!res || !res.present) return apiRows;
  if (!res.windows.length) {
    if (apiRows.length) return apiRows;
    return [
      makePool(
        {
          source: 'codex',
          account: 'default',
          pool: 'weekly',
          state: res.status === 'unauthenticated' ? 'auth-error' : 'unknown',
          reason: 'no rate-limit snapshot in the local Codex sessions',
        },
        nowMs,
      ),
    ];
  }
  const local = [];
  res.windows.forEach(function (w) {
    const pool = /5|hour/i.test(w.name) ? '5h' : 'weekly';
    if (apiPools[pool]) return; // the API reading of the same pool wins
    const resetMs = Date.parse(isoOrNull(w.resetsAt) || '');
    const fields = {
      source: 'codex',
      account: 'default',
      pool: pool,
      unit: 'pct',
      resetsAt: w.resetsAt,
      asOf: (res.raw && res.raw.capturedAt) || null,
      staleAfterS: 6 * 3600,
      note: w.name,
    };
    if (Number.isFinite(resetMs) && resetMs < nowMs) {
      local.push(
        makePool(
          Object.assign(fields, {
            state: 'unknown',
            reason: 'no Codex reading since its reset (the local session record is older than the reset)',
          }),
          nowMs,
        ),
      );
      return;
    }
    local.push(makePool(Object.assign(fields, { used: w.usedPct }), nowMs));
  });
  return apiRows.concat(local);
}

// The running keysmith gateway keeps its own cap meter for the failover key; when it answers, that figure wins.
async function gatewayCap(ctx, deps) {
  if (deps && deps.gatewayCap) return deps.gatewayCap();
  if (deps && (deps.keysmithDir || deps.noGateway)) return null;
  try {
    const p = _failover.resolvePlan(ctx, { keysmithConfig: ctx.keysmithConfig });
    const r = await _failover.gatewayReady(ctx, { plan: p, fetch: ctx.fetch });
    if (r && r.ok && r.cap && typeof r.cap.spent === 'number') return { adapter: r.cap.target, spent: r.cap.spent };
  } catch {
    /* gateway down or keychain locked: the log figure stands */
  }
  return null;
}

function readJsonlSpend(dir, sinceMinMs) {
  // Every usage.jsonl* file (the current one and the monthly rotations) -> { rows: [{ts(ms), adapter, usd}] }, or
  // { rows: null, reason } without a log, and when one that counts cannot be read: a part of the spend is no total.
  const out = [];
  const no = (reason) => ({ rows: null, reason: reason });
  const refused = (e) => no('the keysmith usage log could not be read (' + causeOf(e) + ')');
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => /^usage\.jsonl(\.\d{4}-\d{2})?$/.test(f));
  } catch (e) {
    return isMissing(e) ? no(NO_LOG) : refused(e);
  }
  if (!files.length) return no(NO_LOG); // no log at all is not a log without requests
  let fault = null;
  files.forEach(function (f) {
    let text = '';
    try {
      const full = path.join(dir, f);
      if (fs.statSync(full).mtimeMs < sinceMinMs) return;
      text = fs.readFileSync(full, 'utf8');
    } catch (e) {
      if (!isMissing(e)) fault = fault || e;
      return;
    }
    text.split('\n').forEach(function (line) {
      if (!line || line[0] !== '{') return;
      try {
        const r = JSON.parse(line);
        const ts = Date.parse(r.ts);
        if (!Number.isFinite(ts) || ts < sinceMinMs) return;
        out.push({ ts: ts, adapter: String(r.adapter || ''), usd: numOr(r.cost && r.cost.usd, 0) });
      } catch {
        /* skip a bad line */
      }
    });
  });
  return fault ? refused(fault) : { rows: out, reason: null };
}

// Sources switched off in keysmith's own config (adapters is a map by id, or a list with ids).
function keysmithDisabled(cfg) {
  const a = cfg.adapters;
  const off = Object.create(null);
  if (!a || typeof a !== 'object') return off;
  Object.keys(a).forEach(function (k) {
    const src = a[k];
    if (isObj(src) && src.disabled === true) off[Array.isArray(a) ? String(src.id) : k] = true;
  });
  return off;
}

// keysmith: the spend caps the owner set (Console API key, failover, TokenRouter, DeepSeek, ...) measured against the
// gateway's own usage log, plus request/cost counters for the adapters that have no cap.
async function readKeysmith(ctx, nowMs, deps) {
  const cfg = keysmithConfig(ctx, deps);
  const spend = (cfg.limits && cfg.limits.spend) || {};
  const monthStart = new Date(new Date(nowMs).getFullYear(), new Date(nowMs).getMonth(), 1).getTime();
  const caps = [];
  // A cap is a number (monthly) or { usd, since, until }: one total over the window, `until` being the first day after it.
  const addCap = function (adapter, v) {
    const o = isObj(v) ? v : { usd: v };
    const until = o.until ? o.until + (String(o.until).length <= 10 ? 'T00:00:00Z' : '') : null;
    caps.push({
      adapter: adapter,
      usd: o.usd,
      since: Date.parse(o.since || '') || monthStart,
      until: until,
      untilMs: Date.parse(until || ''),
    });
  };
  Object.keys(spend).forEach(function (k) {
    if (k === 'adapters') Object.keys(spend.adapters || {}).forEach((a) => addCap(a, spend.adapters[a]));
    else if (isObj(spend[k])) addCap(k, spend[k]);
  });
  const closed = keysmithClosed(ctx, deps);
  const earliest = Math.min.apply(null, caps.map((c) => c.since).concat([monthStart, nowMs - WEEK_MS]));
  const { rows: log, reason: noLog } = readJsonlSpend(keysmithDir(ctx, deps), earliest);
  const rows = log || [];
  const out = [];
  const gw = await gatewayCap(ctx, deps);
  caps.forEach(function (c) {
    let used = rows
      .filter((r) => r.adapter === c.adapter && r.ts >= c.since && !(r.ts >= c.untilMs))
      .reduce((s, r) => s + r.usd, 0);
    const fromGateway = !!(gw && gw.adapter === c.adapter);
    if (fromGateway) used = gw.spent;
    const lastTs = rows.filter((r) => r.adapter === c.adapter).reduce((m, r) => Math.max(m, r.ts), 0);
    const ended = capEnded(c, cfg, closed, nowMs);
    out.push(
      makePool(
        {
          source: 'keysmith',
          account: c.adapter,
          pool: 'spend cap',
          kind: 'spend',
          unit: 'usd',
          used: log || fromGateway ? round2(used) : null,
          total: numOr(c.usd, null),
          expiresAt: c.until,
          state: ended ? 'ended' : undefined,
          reason: [ended, log || fromGateway ? '' : noLog].filter(Boolean).join('; '),
          asOf: lastTs ? new Date(lastTs).toISOString() : new Date(nowMs).toISOString(),
          staleAfterS: 365 * 86400,
          note:
            (fromGateway ? 'reported by the running gateway' : 'summed from the gateway usage log') +
            ' since ' +
            new Date(c.since).toISOString().slice(0, 10),
        },
        nowMs,
      ),
    );
  });
  if (!log) {
    const row = {
      source: 'keysmith',
      account: 'default',
      pool: GATEWAY_USE,
      kind: 'spend',
      unit: 'req',
      state: 'unknown',
    };
    return out.concat([makePool(Object.assign(row, { reason: noLog }), nowMs)]);
  }
  const covered = caps.map((c) => c.adapter);
  [
    ['tokenrouter', /^tokenrouter/],
    ['deepseek', /^deepseek/],
    ['evren', /^evren/],
    ['kiro', /^kiro/],
    ['agy', /^agy/],
  ].forEach(function (g) {
    // DeepSeek reports no remaining quota, so its request count is shown for a capped source too
    const all = g[0] === 'deepseek';
    const mine = rows.filter((r) => g[1].test(r.adapter) && (all || covered.indexOf(r.adapter) === -1));
    const wk = mine.filter((r) => r.ts >= nowMs - WEEK_MS);
    const today = (list) => list.filter((r) => r.ts >= nowMs - DAY_MS).length;
    const row = makePool(
      {
        source: 'keysmith',
        account: g[0] + '*',
        pool: GATEWAY_USE,
        kind: 'spend',
        unit: 'req',
        used: wk.length,
        asOf: new Date(nowMs).toISOString(),
        spendOnly: true,
        note:
          'list value $' +
          round2(wk.reduce((s, r) => s + r.usd, 0)).toFixed(2) +
          '; requests through the gateway only, ' +
          today(wk) +
          ' in the last 24 h' +
          (all ? '; DeepSeek reports no remaining quota' : ''),
      },
      nowMs,
    );
    if (all) {
      row.requests = Array.from(new Set(wk.map((r) => r.adapter)))
        .sort()
        .map(function (a) {
          const own = wk.filter((r) => r.adapter === a);
          return { adapter: a, day: today(own), week: own.length };
        });
    }
    out.push(row);
  });
  return out;
}

// Kaggle weekly GPU/TPU hours. keyflip never opens Kaggle's credential files: it runs the argv in pools.kaggleCommand
// (scripts/kaggle-quota.py) and parses ONE JSON line of counters. Empty command = no Kaggle rows.
//
// A command of ours that runs out of time is asked to end, and forced when it does not: left alone, a child that ignores
// the request keeps this process up long after the table is printed. Both steps fit into the source's budget.
const CHILD_GRACE_MS = 500;
function childTime(budget, limit) {
  const graceMs = budget ? Math.min(CHILD_GRACE_MS, Math.ceil(budget.remaining() / 10)) : CHILD_GRACE_MS;
  const ms = budget ? clampMs(budget, limit + graceMs) - graceMs : limit;
  return { ms: Math.max(0, ms), graceMs: graceMs };
}
function endChild(child, graceMs) {
  const signal = function (sig) {
    try {
      child.kill(sig); // only the child this process started
    } catch {
      /* gone */
    }
  };
  const letGo = function () {
    clearTimeout(force);
    if (child.stdout) child.stdout.destroy(); // a grandchild may still hold the other end
  };
  const force = setTimeout(function () {
    signal('SIGKILL');
    letGo();
  }, graceMs);
  child.once('exit', letGo);
  signal('SIGTERM');
}

// A command of the owner's that prints counters (pools.kaggleCommand, pools.colabCommand). injected: a test's stand-in.
function runCounterCommand(argv, deps, injected) {
  if (typeof injected === 'function') return injected(argv);
  if (process.env.KEYFLIP_TEST_OFFLINE === '1') return Promise.resolve({ code: null, out: '', offline: true });
  const budget = deps && deps.budget;
  const time = childTime(budget, KAGGLE_TIMEOUT_MS);
  if (time.ms <= 0) return Promise.resolve({ code: null, out: '', timedOut: true });
  return new Promise(function (resolve) {
    let out = '';
    let done = false;
    const finish = (v) => {
      if (!done) {
        done = true;
        resolve(v);
      }
    };
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'ignore'], env: process.env });
    } catch {
      return finish({ code: null, out: '' });
    }
    const timer = setTimeout(function () {
      endChild(child, time.graceMs);
      if (budget) budget.markTimedOut();
      finish({ code: null, out: '', timedOut: true });
    }, time.ms);
    child.stdout.on('data', function (d) {
      if (out.length < KAGGLE_MAX_OUT) out += d;
    });
    child.on('error', () => {
      clearTimeout(timer);
      finish({ code: null, out: '' });
    });
    child.on('close', function (code) {
      clearTimeout(timer);
      finish({ code: code, out: out });
    });
  });
}

async function readKaggle(ctx, nowMs, deps) {
  let argv = [];
  try {
    argv = _config.get(ctx, 'pools.kaggleCommand');
  } catch {
    argv = [];
  }
  if (!Array.isArray(argv) || !argv.length) return [];
  const asOf = new Date(nowMs).toISOString();
  const unknownRows = (reason) =>
    ['gpu', 'tpu'].map((k) =>
      makePool(
        {
          source: 'kaggle',
          account: 'default',
          pool: k + ' weekly',
          label: 'kaggle ' + k + ' weekly',
          unit: 'hours',
          state: 'unknown',
          reason: reason,
        },
        nowMs,
      ),
    );
  const res = await runCounterCommand(argv, deps, deps && deps.kaggleRun);
  if (!res || res.code !== 0)
    return unknownRows(
      res && res.timedOut ? 'kaggle command timed out' : 'kaggle command failed (exit ' + (res ? res.code : '?') + ')',
    );
  let doc = null;
  try {
    const line = String(res.out || '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .pop();
    doc = JSON.parse(line);
  } catch {
    doc = null;
  }
  if (!isObj(doc)) return unknownRows('kaggle command output is not one JSON line');
  const resetsAt = isoOrNull(doc.quotaRefreshTime);
  return ['gpu', 'tpu'].map(function (k) {
    const q = doc[k];
    const used = isObj(q) ? numOr(q.usedHours, null) : null;
    const total = isObj(q) ? numOr(q.totalHours, null) : null;
    const base = {
      source: 'kaggle',
      account: 'default',
      pool: k + ' weekly',
      label: 'kaggle ' + k + ' weekly',
      unit: 'hours',
    };
    if (used === null || total === null || total <= 0)
      return makePool(Object.assign(base, { state: 'unknown', reason: 'no ' + k + ' quota in the reading' }), nowMs);
    return makePool(
      Object.assign(base, { kind: 'window', used: used, total: total, resetsAt: resetsAt, asOf: asOf }),
      nowMs,
    );
  });
}

// Colab units per Google account. keyflip reads no browser: it runs the argv in pools.colabCommand (empty = no rows).
async function readColab(ctx, nowMs, deps) {
  let argv = [];
  try {
    argv = _config.get(ctx, 'pools.colabCommand');
  } catch {
    argv = [];
  }
  if (!Array.isArray(argv) || !argv.length) return [];
  const res = await runCounterCommand(argv, deps, deps && deps.colabRun);
  let reason = null;
  if (!res || res.code !== 0)
    reason =
      res && res.timedOut ? 'colab command timed out' : 'colab command failed (exit ' + (res ? res.code : '?') + ')';
  const got = reason ? { reason: reason } : _compute.parseColab(res.out, nowMs, (s) => scrubUsableText(s, ctx, 160));
  if (got.rows) return got.rows.map((f) => makePool(f, nowMs));
  const row = {
    source: 'colab',
    account: 'default',
    pool: 'units',
    unit: 'credits',
    state: 'unknown',
    reason: got.reason,
  };
  return [makePool(row, nowMs)];
}

function pyReader(deps) {
  const cands = [path.join(HERE, '..', 'scripts', 'readers', 'qoder_usage.py')];
  if (deps && deps.qoderScript) cands.unshift(deps.qoderScript);
  return cands.find((p) => fs.existsSync(p)) || null;
}

function runPy(script, args, extraEnv, time, budget) {
  return new Promise(function (resolve) {
    let out = '';
    let done = false;
    const finish = (v) => {
      if (!done) {
        done = true;
        resolve(v);
      }
    };
    let child;
    try {
      child = spawn('python3', ['-I', script].concat(args), {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: Object.assign({}, process.env, Object.assign({ PYTHONDONTWRITEBYTECODE: '1' }, extraEnv || {})),
      });
    } catch {
      return finish(null);
    }
    const timer = setTimeout(function () {
      endChild(child, time.graceMs);
      if (budget) budget.markTimedOut();
      finish(null);
    }, time.ms);
    child.stdout.on('data', (d) => (out += d));
    child.on('error', () => {
      clearTimeout(timer);
      finish(null);
    });
    child.on('close', function () {
      clearTimeout(timer);
      try {
        finish(JSON.parse(out.slice(out.indexOf('{'))));
      } catch {
        finish(null);
      }
    });
  });
}

// Qoder: the credit panel only exists inside the interactive program; scripts/readers/qoder_usage.py drives it in a
// pseudo-terminal without sending a prompt. Qoder credits carry no expiry (owner, 19 Nov 2026).
async function readQoder(ctx, nowMs, deps) {
  if (process.env.KEYFLIP_TEST_OFFLINE === '1') {
    return [
      makePool(
        {
          source: 'qoder',
          account: 'default',
          pool: 'credits',
          kind: 'balance',
          unit: 'credits',
          state: 'unknown',
          reason: 'qoder is offline (test)',
        },
        nowMs,
      ),
    ];
  }
  const budget = deps && deps.budget;
  const time = childTime(budget, PY_TIMEOUT_MS);
  if (time.ms <= 0) {
    return [
      makePool(
        {
          source: 'qoder',
          account: 'default',
          pool: 'credits',
          kind: 'balance',
          unit: 'credits',
          state: 'unknown',
          reason: 'qoder /usage not readable',
        },
        nowMs,
      ),
    ];
  }
  const script = pyReader(deps);
  if (!script)
    return [
      makePool(
        {
          source: 'qoder',
          account: 'default',
          pool: 'credits',
          kind: 'balance',
          unit: 'credits',
          state: 'unknown',
          reason: 'qoder reader script missing',
        },
        nowMs,
      ),
    ];
  const dir = path.join(ctx.configDir, 'pools');
  fs.mkdirSync(path.join(dir, 'qoder-cwd'), { recursive: true, mode: 0o700 });
  // the reader keeps its cache and its throwaway working folder inside keyflip's own config, not in another tool's
  const r = await runPy(
    script,
    ['--cached', '--max-age', '30', '--json'],
    {
      QODER_USAGE_CACHE: path.join(dir, 'qoder-usage.json'),
      QODER_USAGE_CWD: path.join(dir, 'qoder-cwd'),
    },
    time,
    budget,
  );
  const g = r && (r.raw_ok ? r : r.last_good);
  if (!g || typeof g.credits_total !== 'number') {
    return [
      makePool(
        {
          source: 'qoder',
          account: 'default',
          pool: 'credits',
          kind: 'balance',
          unit: 'credits',
          state: 'unknown',
          reason: (r && r.reason) || 'qoder /usage not readable',
        },
        nowMs,
      ),
    ];
  }
  return [
    makePool(
      {
        source: 'qoder',
        account: g.plan || 'default',
        pool: 'credits',
        kind: 'balance',
        unit: 'credits',
        used: g.credits_used,
        total: g.credits_total,
        left: g.credits_left,
        expiresAt: g.expires_at || null,
        noExpiry: !g.expires_at,
        asOf: g.read_at,
        state: r.raw_ok ? 'live' : 'stale',
        staleAfterS: 2 * 3600,
      },
      nowMs,
    ),
  ];
}

// ---------------------------------------------------------------------------------------------------- records
function recordsPath(ctx) {
  return path.join(ctx.configDir, RECORDS_FILE);
}
function readRecords(ctx) {
  try {
    const d = JSON.parse(fs.readFileSync(recordsPath(ctx), 'utf8'));
    return isObj(d) && Array.isArray(d.records) ? d.records : [];
  } catch {
    return [];
  }
}

// A hand-read figure (an API credit read off a Console page, a TokenRouter balance): exact numbers, an expiry (or
// --no-expiry), and the time it was read. Same source+account+pool replaces the earlier record.
function recordPool(ctx, input, deps) {
  const nowMs = nowOf(ctx, deps);
  if (input && input.source === 'console') {
    throw new Error('source console is written only by pools record --console');
  }
  const need = (k) => {
    if (!input[k]) throw new Error('missing --' + k);
    return String(input[k]);
  };
  const unit = input.unit || 'usd';
  if (['usd', 'credits', 'pct', 'req', 'hours'].indexOf(unit) === -1)
    throw new Error('--unit must be usd, credits, pct, req or hours');
  const num = (k) => {
    if (input[k] === undefined || input[k] === null || input[k] === '') return null;
    const n = Number(input[k]);
    if (!Number.isFinite(n) || n < 0) throw new Error('--' + k + ' must be a number >= 0');
    return n;
  };
  const rec = {
    source: need('source'),
    account: need('account'),
    pool: need('pool'),
    unit: unit,
    used: num('used'),
    left: num('left'),
    total: num('total'),
    expiresAt: input.expires ? isoOrNull(input.expires) : null,
    noExpiry: !!input.noExpiry,
    asOf: isoOrNull(input.asOf) || new Date(nowMs).toISOString(),
    note: input.note ? _journal.sanitizeText(String(input.note), ctx.home) : '',
  };
  if (input.expires && !rec.expiresAt) throw new Error('invalid --expires date');
  if (rec.used === null && rec.left === null) throw new Error('give --used or --left');
  const recs = readRecords(ctx).filter(
    (r) => !(r.source === rec.source && r.account === rec.account && r.pool === rec.pool),
  );
  recs.push(rec);
  fs.mkdirSync(path.dirname(recordsPath(ctx)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(recordsPath(ctx), JSON.stringify({ records: recs }, null, 2) + '\n', { mode: 0o600 });
  return rec;
}

// One JSON object per line, written by the Console reader: the purchased balance and every promo of an account, or the
// failure of that reading. Only the newest valid line per account applies; other accounts keep their rows. Every field
// outside the documented shape is dropped, never stored.
function parseConsoleLine(ctx, raw, nowMs) {
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch {
    return { reason: 'not a JSON object' };
  }
  if (!isObj(obj)) return { reason: 'not a JSON object' };
  if (typeof obj.account !== 'string' || !POOL_SOURCE_RE.test(obj.account)) {
    return { reason: 'account must be a short label (a-z, 0-9, _ -), not an e-mail address' };
  }
  const account = obj.account;
  const readAt = isoOrNull(obj.readAt);
  if (!readAt) return { reason: 'readAt is not a valid date' };
  const readAtMs = Date.parse(readAt);
  if (readAtMs > nowMs + 5 * 60 * 1000) return { reason: 'readAt is in the future' };
  if (obj.error !== undefined) {
    if (typeof obj.error !== 'string') return { reason: 'error must be a string' };
    return {
      account: account,
      readAt: readAt,
      readAtMs: readAtMs,
      readError: _journal.sanitizeText(obj.error, ctx.home).slice(0, 200),
      needsSignIn: obj.needsSignIn === true,
    };
  }
  const hasPurchased = Object.prototype.hasOwnProperty.call(obj, 'purchased');
  let purchasedLeft = null;
  if (hasPurchased && obj.purchased !== null) {
    if (!isObj(obj.purchased) || !Number.isFinite(obj.purchased.left) || obj.purchased.left < 0) {
      return { reason: 'a reading needs purchased (null when there is none) and promos' };
    }
    purchasedLeft = obj.purchased.left;
  }
  if (!hasPurchased || !Array.isArray(obj.promos)) {
    return { reason: 'a reading needs purchased (null when there is none) and promos' };
  }
  const promos = [];
  for (let i = 0; i < obj.promos.length; i++) {
    const p = obj.promos[i];
    if (!isObj(p) || !Number.isFinite(p.left) || p.left < 0 || !Number.isFinite(p.total) || p.total < 0) {
      return { reason: 'promo left and total must be numbers >= 0' };
    }
    if (p.left > p.total + 0.005) return { reason: 'promo left is more than its total' };
    const expiresAt = isoOrNull(p.expiresAt);
    if (!expiresAt) return { reason: 'promo has no valid expiresAt' };
    let grantedAt = null;
    if (p.grantedAt !== undefined && p.grantedAt !== null && p.grantedAt !== '') {
      grantedAt = isoOrNull(p.grantedAt);
      if (!grantedAt) return { reason: 'promo has an invalid grantedAt' };
    }
    const scope =
      p.scope === undefined || p.scope === null ? null : _journal.sanitizeText(String(p.scope), ctx.home).slice(0, 80);
    promos.push({ left: p.left, total: p.total, expiresAt: expiresAt, grantedAt: grantedAt, scope: scope });
  }
  return {
    account: account,
    readAt: readAt,
    readAtMs: readAtMs,
    purchasedLeft: purchasedLeft,
    promos: promos,
  };
}

function recordConsole(ctx, text, deps) {
  const nowMs = nowOf(ctx, deps);
  const body = text === null || text === undefined ? '' : String(text);
  if (Buffer.byteLength(body) > DETECT_MAX_BYTES) {
    throw new Error('console reading is larger than 1 MiB; pass only the newest lines');
  }
  const lines = body.split('\n');
  const invalid = [];
  const newest = {};
  const order = [];
  let sawLine = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw) continue;
    sawLine = true;
    const parsed = parseConsoleLine(ctx, raw, nowMs);
    if (parsed.reason) {
      invalid.push({ line: i + 1, reason: parsed.reason });
      continue;
    }
    const cur = newest[parsed.account];
    if (!cur) order.push(parsed.account);
    if (!cur || parsed.readAtMs >= cur.readAtMs) newest[parsed.account] = parsed;
  }
  if (!sawLine) throw new Error('no console reading in the input');
  const records = readRecords(ctx);
  const storedNewest = {};
  records.forEach(function (r) {
    if (r.source !== 'console') return;
    const ms = Math.max(
      Date.parse(isoOrNull(r.asOf) || '') || -Infinity,
      Date.parse(isoOrNull(r.readErrorAt) || '') || -Infinity,
    );
    if (!Object.prototype.hasOwnProperty.call(storedNewest, r.account) || ms > storedNewest[r.account]) {
      storedNewest[r.account] = ms;
    }
  });
  const applied = [];
  const skipped = [];
  let next = records;
  order.forEach(function (account) {
    const c = newest[account];
    const prev = Object.prototype.hasOwnProperty.call(storedNewest, account) ? storedNewest[account] : -Infinity;
    if (!(c.readAtMs > prev)) {
      skipped.push(account);
      return;
    }
    applied.push(account);
    if (c.readError !== undefined) {
      // An error line keeps the account's promo and purchased figures untouched and replaces only its reader row.
      const kept = next.filter((r) => !(r.source === 'console' && r.account === account && r.pool === 'reader'));
      let goodAsOf = null;
      kept.forEach(function (r) {
        if (r.source !== 'console' || r.account !== account) return;
        const ms = Date.parse(isoOrNull(r.asOf) || '');
        if (!Number.isFinite(ms)) return;
        if (goodAsOf === null || ms > Date.parse(goodAsOf)) goodAsOf = r.asOf;
      });
      next = kept.concat([
        {
          source: 'console',
          account: account,
          pool: 'reader',
          unit: 'usd',
          used: null,
          left: null,
          total: null,
          readError: c.readError,
          needsSignIn: c.needsSignIn,
          readErrorAt: c.readAt,
          asOf: goodAsOf,
        },
      ]);
      return;
    }
    const previous = records.find((r) => r.source === 'console' && r.account === account && r.pool === 'purchased');
    const previousLeft = previous && typeof previous.left === 'number' ? previous.left : null;
    // A purchased balance that is no longer on the page: its row stays, with the last figure, until one is back.
    const gone =
      c.purchasedLeft !== null || !previous
        ? null
        : typeof previous.left !== 'number' && previous.goneSince
          ? { previousLeft: previous.previousLeft, goneSince: previous.goneSince }
          : previousLeft > 0.005
            ? { previousLeft: previousLeft, goneSince: c.readAt }
            : null;
    const kept = next.filter((r) => !(r.source === 'console' && r.account === account));
    const promos = c.promos.slice().sort(function (a, b) {
      return Date.parse(a.expiresAt) - Date.parse(b.expiresAt);
    });
    const dateCount = {};
    const made = [];
    promos.forEach(function (p) {
      const day = p.expiresAt.slice(0, 10).replace(/-/g, '');
      dateCount[day] = (dateCount[day] || 0) + 1;
      const pool = 'promo-' + day + (dateCount[day] > 1 ? '-' + dateCount[day] : '');
      const rec = {
        source: 'console',
        account: account,
        pool: pool,
        unit: 'usd',
        used: round2(p.total - p.left),
        left: p.left,
        total: p.total,
        expiresAt: p.expiresAt,
        noExpiry: false,
        asOf: c.readAt,
        note: '',
      };
      if (p.scope) rec.scope = p.scope;
      if (p.grantedAt) rec.grantedAt = p.grantedAt;
      made.push(rec);
    });
    if (c.purchasedLeft !== null) {
      made.push({
        source: 'console',
        account: account,
        pool: 'purchased',
        unit: 'usd',
        used: null,
        left: c.purchasedLeft,
        total: null,
        noExpiry: true,
        asOf: c.readAt,
        previousLeft: previousLeft,
      });
    } else if (gone) {
      const row = { source: 'console', account: account, pool: 'purchased', unit: 'usd', used: null, left: null };
      made.push(Object.assign(row, { total: null, noExpiry: true, asOf: c.readAt }, gone));
    }
    next = kept.concat(made);
  });
  if (applied.length) {
    atomicWrite(recordsPath(ctx), JSON.stringify({ records: next }, null, 2) + '\n', 0o600);
  }
  return { applied: applied, skipped: skipped, invalid: invalid };
}

// Console API accounts keyflip knows of (`keyflip api`) that no recorded reading covers: named, never silently absent.
async function readApiAccounts(ctx, nowMs) {
  return _poolnotes.apiAccountRows(ctx, readRecords(ctx)).map((f) => makePool(f, nowMs));
}

async function readRecorded(ctx, nowMs) {
  const records = readRecords(ctx);
  const failed = Object.create(null); // Console accounts whose newest reading failed: their older figures say so
  records.forEach(function (r) {
    if (r.source === 'console' && r.pool === 'reader' && r.readError !== undefined) failed[r.account] = r;
  });
  return records.map(function (r) {
    if (r.source === 'console' && r.readError !== undefined && r.pool === 'reader') {
      const state = r.needsSignIn || authish(r.readError) ? 'auth-error' : 'unknown';
      return makePool(
        {
          source: r.source,
          account: r.account,
          pool: r.pool,
          kind: 'balance',
          unit: r.unit,
          used: null,
          left: null,
          total: null,
          state: state,
          reason: 'unread since ' + r.readErrorAt + ': ' + r.readError + '; last good reading ' + (r.asOf || 'never'),
          asOf: r.asOf,
          label: 'console ' + r.account + ' reader',
          staleAfterS: DAY_MS / 1000,
        },
        nowMs,
      );
    }
    let label;
    if (r.source === 'console') {
      if (r.pool === 'purchased') label = 'console ' + r.account + ' purchased';
      else if (String(r.pool).indexOf('promo-') === 0) {
        const dt = isoOrNull(r.expiresAt);
        label = 'console ' + r.account + ' promo (ends ' + (dt ? dt.slice(0, 10) : '?') + ')';
      }
    }
    return makePool(
      {
        source: r.source,
        account: r.account,
        pool: r.pool,
        kind: 'balance',
        unit: r.unit,
        // a hand reading that gives only what was left: nothing was spent as of that reading
        used: r.used === null && r.left !== null && r.total === null ? 0 : r.used,
        left: r.left,
        total: r.total === null && r.used === null ? r.left : r.total,
        expiresAt: r.expiresAt,
        noExpiry: r.noExpiry,
        asOf: r.asOf,
        scope: r.scope,
        grantedAt: r.grantedAt,
        previousLeft: r.previousLeft,
        label: label,
        reason:
          r.source === 'console' && failed[r.account]
            ? 'unread since ' + failed[r.account].readErrorAt + ': ' + failed[r.account].readError
            : r.goneSince
              ? 'no purchased balance on the page since ' + r.goneSince + '; it was ' + num(r.previousLeft, 'usd')
              : undefined,
        staleAfterS: DAY_MS / 1000, // a hand reading older than a day is shown as stale, with its age
        note: r.note,
      },
      nowMs,
    );
  });
}

// ---------------------------------------------------------------------------------------------------- copilot
function nextMonthlyResetIso(nowMs) {
  const d = new Date(nowMs);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0, 0)).toISOString();
}

function sanitizeShortText(s, maxLen, home) {
  if (s === null || s === undefined) return '';
  const collapsed = String(s)
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  if (!collapsed) return '';
  const homeClean = _journal.sanitizeText(collapsed, home);
  const scrubbed = _ledger.scrub(homeClean, null, maxLen || 200);
  return scrubbed || '';
}

async function runGh(args, deps) {
  const injected = deps && (typeof deps.gh === 'function' || typeof deps.runAsync === 'function');
  if (!injected && process.env.KEYFLIP_TEST_OFFLINE === '1') return null;
  const budget = deps && deps.budget;
  const timeoutMs = budget ? clampMs(budget, GH_TIMEOUT_MS) : GH_TIMEOUT_MS;
  if (timeoutMs <= 0) return null;
  let res;
  if (deps && typeof deps.gh === 'function') res = await deps.gh(args, { timeoutMs: timeoutMs });
  else if (deps && typeof deps.runAsync === 'function') {
    res = await deps.runAsync('gh', args, null, { timeoutMs: timeoutMs });
  } else {
    res = await _exec.runAsync('gh', args, null, { timeoutMs: timeoutMs });
  }
  if (budget && res && res.timedOut) budget.markTimedOut();
  return res;
}

function ghFailureReason(res, callName, home) {
  if (!res) return 'gh CLI returned no result';
  if (res.error && res.error.code === 'ENOENT') return 'gh CLI is not installed';
  if (res.timedOut) return 'gh ' + callName + ' timed out';
  if (res.error) return 'gh failed: ' + sanitizeShortText(res.error.message || res.error, 120, home);
  const msg = String((res.stderr || '') + '\n' + (res.stdout || ''));
  if (/not logged|auth login|authentication|401|403/i.test(msg)) return 'gh is not logged in';
  return 'gh ' + callName + ' failed (exit ' + res.code + ')';
}

function itemMatchesMonth(item, curYear, curMonth, curYm) {
  if (!item || typeof item !== 'object') return false;
  const dt = item.date || item.usageDate;
  if (typeof dt === 'string' && dt) {
    if (/^\d{4}-\d{2}/.test(dt)) return dt.slice(0, 7) === curYm;
    const ms = Date.parse(dt);
    if (!Number.isFinite(ms)) return false;
    const d = new Date(ms);
    return d.getUTCFullYear() === curYear && d.getUTCMonth() + 1 === curMonth;
  }
  if (typeof item.year === 'number' && typeof item.month === 'number') {
    return item.year === curYear && item.month === curMonth;
  }
  return true;
}

function isCopilotUsageItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.product === undefined && item.sku === undefined) return true;
  return /copilot/i.test(String(item.product || '')) || /copilot/i.test(String(item.sku || ''));
}

async function readCopilot(ctx, nowMs, deps) {
  const resetsAt = nextMonthlyResetIso(nowMs);
  let limit = 0;
  try {
    limit = _config.get(ctx, 'pools.copilotMonthlyLimit');
  } catch {
    limit = 0;
  }
  const total = typeof limit === 'number' && limit > 0 ? limit : null;
  const unknownRow = function (account, reason) {
    return [
      makePool(
        {
          source: 'copilot',
          account: account || 'default',
          pool: 'monthly premium requests',
          kind: 'window',
          unit: 'req',
          total: total,
          resetsAt: resetsAt,
          state: 'unknown',
          reason: reason,
        },
        nowMs,
      ),
    ];
  };

  const userRes = await runGh(['api', '/user'], deps);
  if (!userRes || userRes.error || userRes.timedOut || userRes.code !== 0) {
    return unknownRow('default', ghFailureReason(userRes, 'api /user', ctx && ctx.home));
  }
  let userDoc;
  try {
    userDoc = JSON.parse(userRes.stdout);
  } catch {
    return unknownRow('default', 'gh api /user returned invalid JSON');
  }
  const login = userDoc && typeof userDoc.login === 'string' ? userDoc.login.trim() : '';
  if (!login || login === '.' || login === '..' || !/^[A-Za-z0-9._-]+$/.test(login)) {
    return unknownRow('default', 'gh api /user returned no login');
  }

  const usageRes = await runGh(['api', '/users/' + login + '/settings/billing/premium_request/usage'], deps);
  if (!usageRes || usageRes.error || usageRes.timedOut || usageRes.code !== 0) {
    return unknownRow(login, ghFailureReason(usageRes, 'api premium_request/usage', ctx && ctx.home));
  }
  let usageDoc;
  try {
    usageDoc = JSON.parse(usageRes.stdout);
  } catch {
    return unknownRow(login, 'gh premium_request/usage returned invalid JSON');
  }
  if (!usageDoc || !Array.isArray(usageDoc.usageItems) || usageDoc.usageItems.length === 0) {
    return unknownRow(login, 'no Copilot usage items returned');
  }

  const d = new Date(nowMs);
  const curYear = d.getUTCFullYear();
  const curMonth = d.getUTCMonth() + 1;
  const curYm = curYear + '-' + String(curMonth).padStart(2, '0');
  if (
    usageDoc.timePeriod &&
    typeof usageDoc.timePeriod.year === 'number' &&
    typeof usageDoc.timePeriod.month === 'number' &&
    (usageDoc.timePeriod.year !== curYear || usageDoc.timePeriod.month !== curMonth)
  ) {
    return unknownRow(login, 'no Copilot usage items for current month');
  }

  let sum = 0;
  let matched = 0;
  usageDoc.usageItems.forEach(function (item) {
    if (!isCopilotUsageItem(item)) return;
    if (!itemMatchesMonth(item, curYear, curMonth, curYm)) return;
    if (typeof item.grossQuantity !== 'number' || !Number.isFinite(item.grossQuantity) || item.grossQuantity < 0)
      return;
    sum += item.grossQuantity;
    matched += 1;
  });
  if (matched === 0) {
    return unknownRow(login, 'no Copilot usage items for current month');
  }

  const used = round2(sum);
  const left = total !== null ? round2(Math.max(0, total - used)) : null;
  const overage = total !== null && used > total ? round2(used - total) : 0;
  return [
    makePool(
      {
        source: 'copilot',
        account: login,
        pool: 'monthly premium requests',
        kind: 'window',
        unit: 'req',
        used: used,
        left: left,
        total: total,
        overage: overage,
        resetsAt: resetsAt,
        asOf: new Date(nowMs).toISOString(),
        state: 'live',
      },
      nowMs,
    ),
  ];
}

// ---------------------------------------------------------------------------------------------------- commandcode
function commandCodeCachePath(ctx) {
  return path.join(ctx.configDir, COMMANDCODE_CACHE_FILE);
}

// Letters-only fingerprint of the active login: changes when the key or account changes, holds no secret or digit.
function commandCodeAuthSig(apiKey, identity) {
  const material =
    'cc-auth:' + apiKey + '\0' + ((identity && identity.userId) || '') + '\0' + ((identity && identity.userName) || '');
  const bytes = crypto.createHash('sha256').update(material).digest();
  let out = '';
  for (let i = 0; i < 8; i++) {
    out += NIBBLE_ALPHA[bytes[i] >> 4] + NIBBLE_ALPHA[bytes[i] & 0xf];
  }
  return out;
}

function collectAuthEmails(auth) {
  const out = [];
  if (!isObj(auth)) return out;
  Object.keys(auth).forEach(function (k) {
    const v = auth[k];
    if (typeof v !== 'string') return;
    EMAIL_RE.lastIndex = 0;
    const matches = v.match(EMAIL_RE);
    if (matches) {
      matches.forEach(function (m) {
        if (out.indexOf(m) === -1) out.push(m);
      });
    }
  });
  return out;
}

function commandCodeAccount(identity, apiKey, ctx) {
  const cands = [identity && identity.userName, identity && identity.userId];
  for (let i = 0; i < cands.length; i++) {
    const raw = typeof cands[i] === 'string' ? cands[i].trim() : '';
    if (!raw) continue;
    if (apiKey && (raw === apiKey || raw.indexOf(apiKey) !== -1)) continue;
    EMAIL_RE.lastIndex = 0;
    if (EMAIL_RE.test(raw)) continue;
    const clean = sanitizeShortText(raw, 80, ctx && ctx.home);
    if (clean && !/\[EMAIL\]|\[REDACTED\]/.test(clean)) return clean;
  }
  return 'default';
}

function scrubCommandCodeText(text, ctx, apiKey, emails) {
  if (text === null || text === undefined) return '';
  let s = String(text);
  if (apiKey) {
    if (s.indexOf(apiKey) !== -1) s = s.split(apiKey).join('[REDACTED]');
    const enc = encodeURIComponent(apiKey);
    if (enc !== apiKey && s.indexOf(enc) !== -1) s = s.split(enc).join('[REDACTED]');
    s = s.replace(new RegExp('\\b' + apiKey.length + '\\b', 'g'), '[N]');
  }
  s = s.replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]');
  if (Array.isArray(emails)) {
    emails.forEach(function (em) {
      if (em) s = s.replace(new RegExp(escapeRe(em), 'gi'), '[EMAIL]');
    });
  }
  s = s.replace(EMAIL_RE, '[EMAIL]');
  return sanitizeShortText(s, 160, ctx && ctx.home);
}

function readCommandCodeCache(ctx, authSig) {
  let d;
  try {
    d = JSON.parse(fs.readFileSync(commandCodeCachePath(ctx), 'utf8'));
  } catch {
    return null;
  }
  if (!isObj(d)) return null;
  const readAtMs = Date.parse(d.readAt || '');
  if (!Number.isFinite(readAtMs) || !Array.isArray(d.rows) || !d.rows.length || !d.rows.every(isRecordedRow)) {
    return null;
  }
  if (typeof authSig !== 'string' || !authSig || typeof d.authSig !== 'string' || !d.authSig || d.authSig !== authSig) {
    return null;
  }
  return { readAtMs: readAtMs, rows: d.rows };
}

function writeCommandCodeCache(ctx, nowMs, authSig, account, rows) {
  try {
    const file = commandCodeCachePath(ctx);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const doc = {
      version: 1,
      readAt: new Date(nowMs).toISOString(),
      authSig: authSig,
      account: account,
      rows: rows,
    };
    atomicWrite(file, JSON.stringify(doc, null, 2) + '\n', 0o600);
  } catch {
    /* cache write is best-effort */
  }
}

function replayCommandCodeRows(rows, readAtMs, nowMs, staleReason) {
  return rows.map(function (r) {
    const ageSeconds = Math.max(0, Math.round((nowMs - readAtMs) / 1000));
    const o = Object.assign({}, r, {
      asOf: new Date(readAtMs).toISOString(),
      ageSeconds: ageSeconds,
    });
    if (Date.parse(o.endsAt || '') <= nowMs) o.willExpireUnused = false;
    if (staleReason) {
      o.state = 'stale';
      o.stale = true;
      o.reason = staleReason;
    } else if (
      (o.state === 'live' || o.state === 'out') &&
      o.kind !== 'spend' &&
      Date.parse(o.resetsAt || '') <= nowMs
    ) {
      o.state = 'stale';
      if (!o.reason) o.reason = 'reading is from before its reset';
    } else if (o.state === 'live' && Date.parse(o.expiresAt || '') <= nowMs) {
      o.state = 'stale';
      if (!o.reason) o.reason = 'expired since this reading';
    } else if ((o.state === 'live' || o.state === 'out') && ageSeconds > STALE_LIVE_S) {
      o.state = 'stale';
    }
    return o;
  });
}

function unknownCommandCodeRow(account, nowMs, reason) {
  return makePool(
    {
      source: 'commandcode',
      account: account || 'default',
      pool: 'monthly',
      kind: 'balance',
      unit: 'usd',
      state: 'unknown',
      reason: reason,
    },
    nowMs,
  );
}

async function fetchCommandCodeJson(fetchFn, apiKey, routePath, timeoutMs, ctx, emails) {
  const url = COMMANDCODE_API_HOST + routePath;
  const controller = new AbortController();
  const TIMEOUT_SENTINEL = Symbol('timeout');
  let timedOut = false;
  let onTimeout;
  const timeoutPromise = new Promise(function (resolve) {
    onTimeout = resolve;
  });
  const timer = setTimeout(function () {
    timedOut = true;
    controller.abort();
    onTimeout(TIMEOUT_SENTINEL);
  }, timeoutMs);
  try {
    let res;
    try {
      res = await Promise.race([
        Promise.resolve().then(function () {
          return fetchFn(url, {
            method: 'GET',
            headers: {
              Authorization: 'Bearer ' + apiKey,
              Accept: 'application/json',
            },
            signal: controller.signal,
          });
        }),
        timeoutPromise,
      ]);
    } catch (e) {
      if (timedOut || (e && (e.name === 'AbortError' || e.code === 'ABORT_ERR'))) {
        return { ok: false, kind: 'timeout', reason: 'Command Code API timed out' };
      }
      const detail = scrubCommandCodeText(e && e.message ? e.message : e, ctx, apiKey, emails);
      return {
        ok: false,
        kind: 'network',
        reason: detail ? 'Command Code API unreachable: ' + detail : 'Command Code API unreachable',
      };
    }
    if (res === TIMEOUT_SENTINEL || timedOut) {
      return { ok: false, kind: 'timeout', reason: 'Command Code API timed out' };
    }
    if (!res || typeof res.status !== 'number') {
      return { ok: false, kind: 'network', reason: 'Command Code API returned no response' };
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, kind: 'auth', status: res.status };
    }
    if (!res.ok) {
      return { ok: false, kind: 'http', status: res.status, reason: 'Command Code API HTTP ' + res.status };
    }
    let data;
    try {
      data = await Promise.race([
        Promise.resolve().then(function () {
          return res.json();
        }),
        timeoutPromise,
      ]);
    } catch (e) {
      if (timedOut || (e && (e.name === 'AbortError' || e.code === 'ABORT_ERR'))) {
        return { ok: false, kind: 'timeout', reason: 'Command Code API timed out' };
      }
      return { ok: false, kind: 'parse', reason: 'Command Code API returned invalid JSON' };
    }
    if (data === TIMEOUT_SENTINEL || timedOut) {
      return { ok: false, kind: 'timeout', reason: 'Command Code API timed out' };
    }
    if (!isObj(data)) {
      return { ok: false, kind: 'parse', reason: 'Command Code API returned invalid JSON' };
    }
    return { ok: true, status: res.status, data: data };
  } finally {
    clearTimeout(timer);
  }
}

// Command Code credits and rate-limit windows (https://api.commandcode.ai, fixed host, 10 s per-request timeout,
// no retry on 401/403, 10-minute 0600 cache under <configDir>/pools/commandcode-usage.json).
async function readCommandCode(ctx, nowMs, deps) {
  const live = _commandcode.readAuth(_commandcode.authPath(ctx));
  if (!live.present || !live.auth || typeof live.auth.apiKey !== 'string' || !live.auth.apiKey.trim()) {
    return [];
  }
  const apiKey = live.auth.apiKey.trim();
  const emails = collectAuthEmails(live.auth);
  const account = commandCodeAccount(live.identity, apiKey, ctx);
  const authSig = commandCodeAuthSig(apiKey, live.identity);
  const cached = readCommandCodeCache(ctx, authSig);

  if (!(deps && deps.fresh) && cached) {
    const ageMs = nowMs - cached.readAtMs;
    if (ageMs >= -CLOCK_SLACK_MS && ageMs < COMMANDCODE_CACHE_TTL_MS) {
      return replayCommandCodeRows(cached.rows, cached.readAtMs, nowMs, null);
    }
  }

  const injectedFetch =
    (deps && typeof deps.fetch === 'function' && deps.fetch) ||
    (ctx && typeof ctx.fetch === 'function' && ctx.fetch) ||
    null;
  const fallback = function (reason) {
    return cached
      ? replayCommandCodeRows(cached.rows, cached.readAtMs, nowMs, reason)
      : [unknownCommandCodeRow(account, nowMs, reason)];
  };
  if (!injectedFetch && process.env.KEYFLIP_TEST_OFFLINE === '1') {
    return fallback('commandcode is offline (test)');
  }
  const fetchFn = injectedFetch || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return fallback('fetch is unavailable');
  }

  const reqTimeoutMs = function () {
    let ms = COMMANDCODE_TIMEOUT_MS;
    if (deps && typeof deps.timeoutMs === 'number' && deps.timeoutMs > 0) {
      ms = Math.min(ms, deps.timeoutMs);
    }
    if (deps && deps.budget) {
      ms = Math.min(ms, Math.max(1, deps.budget.remaining()));
    }
    return ms;
  };

  const onFailure = function (res) {
    if (res.kind === 'auth') {
      return [
        unknownCommandCodeRow(account, nowMs, 'Command Code auth rejected (HTTP ' + res.status + '); run `cmd login`'),
      ];
    }
    return fallback(res.reason || 'Command Code API request failed');
  };

  const creditsRes = await fetchCommandCodeJson(fetchFn, apiKey, '/v1/billing/credits', reqTimeoutMs(), ctx, emails);
  if (!creditsRes.ok) return onFailure(creditsRes);

  const creditsPayload = isObj(creditsRes.data.credits)
    ? creditsRes.data.credits
    : isObj(creditsRes.data.data) && isObj(creditsRes.data.data.credits)
      ? creditsRes.data.data.credits
      : null;
  const hasCreditNum =
    creditsPayload &&
    (numOr(creditsPayload.monthlyCredits, null) !== null ||
      numOr(creditsPayload.purchasedCredits, null) !== null ||
      numOr(creditsPayload.freeCredits, null) !== null);
  if (!hasCreditNum) {
    return fallback('Command Code credits response missing credit amounts');
  }
  const windowLimits = isObj(creditsRes.data.windowLimits)
    ? creditsRes.data.windowLimits
    : isObj(creditsRes.data.data) && isObj(creditsRes.data.data.windowLimits)
      ? creditsRes.data.data.windowLimits
      : null;

  const subRes = await fetchCommandCodeJson(fetchFn, apiKey, '/v1/billing/subscriptions', reqTimeoutMs(), ctx, emails);
  let sub = null;
  if (!subRes.ok) {
    if (subRes.kind === 'auth' || subRes.status !== 404) return onFailure(subRes);
  } else {
    sub = isObj(subRes.data.data) ? subRes.data.data : subRes.data;
  }

  let totalCost = null;
  const periodStart = sub && sub.currentPeriodStart;
  if (periodStart !== undefined && periodStart !== null && periodStart !== '') {
    const sinceParam = encodeURIComponent(String(periodStart));
    const summaryRes = await fetchCommandCodeJson(
      fetchFn,
      apiKey,
      '/v1/usage/summary?since=' + sinceParam,
      reqTimeoutMs(),
      ctx,
      emails,
    );
    if (!summaryRes.ok) return onFailure(summaryRes);
    totalCost = numOr(
      summaryRes.data.totalCost,
      isObj(summaryRes.data.data) ? numOr(summaryRes.data.data.totalCost, null) : null,
    );
  }

  const asOf = new Date(nowMs).toISOString();
  const left = round2(
    numOr(creditsPayload.monthlyCredits, 0) +
      numOr(creditsPayload.purchasedCredits, 0) +
      numOr(creditsPayload.freeCredits, 0),
  );
  const rows = [
    makePool(
      {
        source: 'commandcode',
        account: account,
        pool: 'monthly',
        kind: 'balance',
        unit: 'usd',
        used: totalCost !== null ? round2(totalCost) : null,
        left: left,
        expiresAt: isoOrNull(sub && sub.currentPeriodEnd),
        asOf: asOf,
        state: 'live',
      },
      nowMs,
    ),
  ];

  if (windowLimits && windowLimits.limited === true) {
    [
      ['weekly', windowLimits.weekly],
      ['five-hour', windowLimits.fiveHour],
    ].forEach(function (pair) {
      const poolName = pair[0];
      const w = pair[1];
      if (!isObj(w)) return;
      const wUsed = numOr(w.used, null);
      const wCap = numOr(w.cap, null);
      const wLeft = wUsed !== null && wCap !== null ? round2(Math.max(0, wCap - wUsed)) : null;
      const wOverage = wUsed !== null && wCap !== null && wUsed > wCap ? round2(wUsed - wCap) : 0;
      const wResetAt = w.resetAt === 0 ? null : isoOrNull(w.resetAt);
      const resetMs = wResetAt ? Date.parse(wResetAt) : NaN;
      const isOut = w.exceeded === true && (!Number.isFinite(resetMs) || resetMs > nowMs);
      rows.push(
        makePool(
          {
            source: 'commandcode',
            account: account,
            pool: poolName,
            kind: 'window',
            unit: 'usd',
            used: wUsed !== null ? round2(wUsed) : null,
            left: wLeft,
            total: wCap !== null ? round2(wCap) : null,
            overage: wOverage,
            resetsAt: wResetAt,
            asOf: asOf,
            state: isOut ? 'out' : 'live',
          },
          nowMs,
        ),
      );
    });
  }

  writeCommandCodeCache(ctx, nowMs, authSig, account, rows);
  return rows;
}

// ---------------------------------------------------------------------------------------------------- parked
function parkedPath(ctx) {
  return path.join(ctx.configDir, PARKED_FILE);
}

// A pool key is <source>, <source>:<account> or <source>:<account>:<model>. The source and the account end at
// the first and the second ":"; the model is everything after the second ":", so a model id may hold "/", "."
// and ":" itself (for example "deepseek:tokenrouter-2:deepseek/deepseek-chat:free"). A key without a model
// stands for every model of that account (or of the whole source); a key with a model parks that model only.
const POOL_KEY_HELP = '<source>, <source>:<account> or <source>:<account>:<model>';

function badPart(v, max) {
  return !v || v.length > max || PROTO_KEYS.indexOf(v) !== -1 || /\s/.test(v) || CTRL_RE.test(v);
}

function splitPoolKey(rawKey) {
  if (typeof rawKey !== 'string') return null;
  const s = rawKey.trim();
  if (!s || s.length > 240 || /\s/.test(s) || CTRL_RE.test(s)) return null;
  const idx = s.indexOf(':');
  if (idx === -1) {
    if (!POOL_SOURCE_RE.test(s) || PROTO_KEYS.indexOf(s) !== -1) return null;
    return { key: s, source: s, account: null, model: null };
  }
  const source = s.slice(0, idx);
  if (!POOL_SOURCE_RE.test(source) || PROTO_KEYS.indexOf(source) !== -1) return null;
  const rest = s.slice(idx + 1);
  const idx2 = rest.indexOf(':');
  const account = idx2 === -1 ? rest : rest.slice(0, idx2);
  if (badPart(account, 80)) return null;
  if (idx2 === -1) return { key: source + ':' + account, source: source, account: account, model: null };
  const model = rest.slice(idx2 + 1);
  if (badPart(model, 120)) return null;
  return { key: source + ':' + account + ':' + model, source: source, account: account, model: model };
}

function validatePoolKey(rawKey) {
  const parsed = splitPoolKey(rawKey);
  if (!parsed) throw new Error('invalid pool key: expected ' + POOL_KEY_HELP);
  return parsed;
}

// The park that stops <source>[:<account>[:<model>]]: the model's own key, then its account's, then the whole
// source's. A model key never stops another model or the account as a whole. null when nothing parks it.
function parkedHit(parkedMap, source, account, model) {
  if (!isObj(parkedMap) || typeof source !== 'string') return null;
  const keys = [];
  if (account && model) keys.push(source + ':' + account + ':' + model);
  if (account) keys.push(source + ':' + account);
  keys.push(source);
  for (let i = 0; i < keys.length; i++) {
    if (Object.prototype.hasOwnProperty.call(parkedMap, keys[i])) return { key: keys[i], entry: parkedMap[keys[i]] };
  }
  return null;
}

// The ledger has no model field: a model park carries its model at the front of the reason.
function ledgerReason(parsed, until, cause) {
  return (parsed.model ? 'model=' + parsed.model + ' ' : '') + 'until=' + until + ' cause=' + cause;
}

function validateBy(rawBy) {
  if (typeof rawBy !== 'string') throw new Error('--by <who> is required');
  const s = rawBy.trim();
  if (!s || s.length > 120 || CTRL_RE.test(s)) throw new Error('--by <who> is required');
  return s;
}

function isExpiredEntry(entry, nowMs) {
  if (!entry || typeof entry !== 'object' || typeof entry.until !== 'string') return false;
  const ms = Date.parse(entry.until);
  return Number.isFinite(ms) && ms <= nowMs;
}

function readParkedRaw(ctx, f, strictFs) {
  let text;
  try {
    text = f.readFileSync(parkedPath(ctx), 'utf8');
  } catch (e) {
    if (strictFs && (!e || e.code !== 'ENOENT')) throw e;
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  if (!isObj(parsed)) return {};
  const out = {};
  Object.keys(parsed)
    .sort()
    .forEach(function (k) {
      if (PROTO_KEYS.indexOf(k) !== -1 || !splitPoolKey(k)) return;
      const e = parsed[k];
      if (!isObj(e) || typeof e.since !== 'string' || typeof e.until !== 'string') return;
      out[k] = {
        since: e.since,
        until: e.until,
        reason: typeof e.reason === 'string' ? e.reason : '',
        by: typeof e.by === 'string' ? e.by : '',
      };
    });
  return out;
}

function writeParkedAtomic(ctx, doc, deps) {
  const p = parkedPath(ctx);
  const f = (deps && deps.fs) || fs;
  const payload = JSON.stringify(sortKeys(doc), null, 2) + '\n';
  if (deps && deps.fs) {
    f.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    const tmp = p + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
    f.writeFileSync(tmp, payload, { mode: 0o600 });
    f.renameSync(tmp, p);
    try {
      f.chmodSync(p, 0o600);
    } catch {
      /* best effort */
    }
    return;
  }
  f.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  atomicWrite(p, payload, 0o600);
}

function pruneExpiredUnderLock(ctx, current, nowMs, deps) {
  const expired = [];
  Object.keys(current)
    .sort()
    .forEach(function (k) {
      if (isExpiredEntry(current[k], nowMs)) {
        expired.push({ key: k, entry: current[k] });
        delete current[k];
      }
    });
  if (!expired.length) return [];
  writeParkedAtomic(ctx, current, deps);
  expired.forEach(function (item) {
    const parsed = splitPoolKey(item.key);
    _ledger.append(
      ctx,
      {
        kind: 'pool.reset',
        tool: parsed ? parsed.source : item.key,
        account: parsed ? parsed.account : null,
        owner: (item.entry && item.entry.by) || null,
        result: 'expired',
        reason: parsed
          ? ledgerReason(parsed, item.entry.until, 'expired')
          : 'until=' + item.entry.until + ' cause=expired',
      },
      { nowMs: nowMs },
    );
  });
  return expired.map(function (item) {
    return item.key;
  });
}

async function acquireParkedLock(ctx, deps) {
  const lockFn = (deps && deps.acquireLock) || _lock.acquire;
  return await lockFn(ctx.configDir, { resource: 'pools-parked', timeoutMs: 5000 });
}

async function readParked(ctx, deps) {
  const nowMs = nowOf(ctx, deps);
  const nowIso = new Date(nowMs).toISOString();
  const f = (deps && deps.fs) || fs;
  const raw = readParkedRaw(ctx, f);
  const hasExpired = Object.keys(raw).some(function (k) {
    return isExpiredEntry(raw[k], nowMs);
  });
  if (!hasExpired) {
    return { parked: raw, now: nowIso };
  }
  const l = await acquireParkedLock(ctx, deps);
  try {
    const current = readParkedRaw(ctx, f);
    pruneExpiredUnderLock(ctx, current, nowMs, deps);
    return { parked: current, now: nowIso };
  } finally {
    l.release();
  }
}

function resolveUntil(parsed, rawUntil, nowMs) {
  if (rawUntil === undefined || rawUntil === null || rawUntil === '') {
    if (parsed.source === 'copilot') return nextMonthlyResetIso(nowMs);
    throw new Error('--until <iso> is required for pool ' + parsed.key);
  }
  const ms = Date.parse(String(rawUntil));
  if (!Number.isFinite(ms) || ms < Date.UTC(2000, 0, 1)) {
    throw new Error('invalid --until timestamp: ' + rawUntil);
  }
  if (ms <= nowMs) {
    throw new Error('--until must be in the future');
  }
  return new Date(ms).toISOString();
}

async function parkPool(ctx, opts, deps) {
  opts = opts || {};
  const nowMs = nowOf(ctx, deps);
  const parsed = validatePoolKey(opts.key);
  const by = validateBy(opts.by);
  const until = resolveUntil(parsed, opts.until, nowMs);
  const reason = opts.reason ? sanitizeShortText(opts.reason, 200, ctx && ctx.home) : 'manual';
  const cause = opts._cause || 'manual';
  const f = (deps && deps.fs) || fs;

  const l = await acquireParkedLock(ctx, deps);
  try {
    const current = readParkedRaw(ctx, f);
    pruneExpiredUnderLock(ctx, current, nowMs, deps);
    const entry = {
      since: new Date(nowMs).toISOString(),
      until: until,
      reason: reason || 'manual',
      by: by,
    };
    current[parsed.key] = entry;
    writeParkedAtomic(ctx, current, deps);
    _ledger.append(
      ctx,
      {
        kind: 'pool.parked',
        tool: parsed.source,
        account: parsed.account,
        owner: by,
        result: 'parked',
        reason: ledgerReason(parsed, until, cause),
      },
      { nowMs: nowMs },
    );
    return { key: parsed.key, entry: entry };
  } finally {
    l.release();
  }
}

// Limit evidence (--detect). A pattern that is a bare number ("429") is an HTTP status: it counts only as a token
// of its own ("429", "HTTP 429", "status 429", "429: too many requests"), never inside a longer number, an id,
// a path or a timestamp ("14290", "req-429", "/v1/429", "18:14:29.429Z"). Textual patterns are case-insensitive
// literal substrings. Before any pattern is tried, every NOT-A-LIMIT phrase below is blanked out of the text:
// a timeout, a dropped connection or a 502/503/504 is a transport or server failure, and it never parks a pool,
// even when somebody configured a pattern that would match it. A real limit elsewhere in the same log still parks.
const STATUS_TOKEN_PRE = '(?<![A-Za-z0-9_.,/\\-])';
const STATUS_TOKEN_POST = '(?![A-Za-z0-9_/\\-]|[.,]\\d)';
function statusTokenRe(digits, flags) {
  return new RegExp(STATUS_TOKEN_PRE + digits + STATUS_TOKEN_POST, flags || '');
}
const NOT_A_LIMIT_PATTERNS = [
  /\btime[ds]?[ -]?outs?\b/gi, // timeout, timed out, time-out, stream timeout, operation timed out
  /\bE(?:TIMEDOUT|SOCKETTIMEDOUT|CONNRESET|CONNREFUSED|CONNABORTED|PIPE|AI_AGAIN|NOTFOUND|HOSTUNREACH|NETUNREACH)\b/g,
  /\bconnection (?:reset|refused|closed|aborted|error|lost|dropped)(?: by peer)?\b/gi,
  /\bsocket hang up\b/gi,
  /\bnetwork (?:error|failure)\b/gi,
  /\bfetch failed\b/gi,
  /\bpremature close\b/gi,
  /\b(?:the )?operation was aborted\b/gi,
  /\bAbortError\b/g,
  /\bbad gateway\b/gi,
  /\bgateway time-?out\b/gi,
  /\bservice (?:is )?(?:temporarily )?unavailable\b/gi,
  statusTokenRe('50[234]', 'g'),
];
const PARK_REASON_MAX = 60;

function blankNonLimits(text) {
  let out = text;
  NOT_A_LIMIT_PATTERNS.forEach(function (re) {
    re.lastIndex = 0;
    out = out.replace(re, function (m) {
      return ' '.repeat(m.length);
    });
  });
  return out;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The regex a configured pattern stands for: a bare number is a status token, anything else a literal substring.
function extraPatternRe(raw) {
  const p = String(raw).trim();
  if (/^\d{1,6}$/.test(p)) return statusTokenRe(p, '');
  return new RegExp(escapeRe(p), 'i');
}

// Returns { matched, patternIndex, index, length }: index/length locate the evidence in the text that was given.
function matchParkPattern(ctx, source, text) {
  const s = blankNonLimits(String(text || ''));
  const res = function (i, m) {
    return { matched: true, patternIndex: i, index: m.index, length: m[0].length };
  };
  const builtin = BUILTIN_PARK_PATTERNS[source] || [];
  for (let i = 0; i < builtin.length; i++) {
    const m = new RegExp(builtin[i].source, builtin[i].flags.replace('g', '')).exec(s);
    if (m) return res(i, m);
  }
  let extra = [];
  try {
    extra = _config.get(ctx, 'pools.parkPatterns.' + source);
  } catch {
    extra = [];
  }
  if (!Array.isArray(extra)) extra = [];
  for (let j = 0; j < extra.length; j++) {
    if (typeof extra[j] !== 'string' || !extra[j].trim()) continue;
    const m = extraPatternRe(extra[j]).exec(s);
    if (m) return res(builtin.length + j, m);
  }
  return { matched: false, patternIndex: -1, index: -1, length: 0 };
}

// "limit: <the line from a little before the evidence>", scrubbed of secrets, e-mail addresses and the home
// path BEFORE it is cut to PARK_REASON_MAX characters, so a cut never leaves half a key behind.
function limitReason(text, m, home) {
  const s = String(text || '');
  let lineStart = s.lastIndexOf('\n', m.index) + 1;
  const nl = s.indexOf('\n', m.index + m.length);
  const lineEnd = nl === -1 ? s.length : nl;
  // Keep a short label in front of the evidence ("tokenrouter-2 429: ..."), starting on a word.
  if (m.index - lineStart > 24) {
    const from = m.index - 24;
    const sp = s.indexOf(' ', from);
    lineStart = sp !== -1 && sp < m.index ? sp + 1 : m.index;
  }
  const line = s.slice(lineStart, Math.min(lineEnd, lineStart + 400));
  const clean = sanitizeShortText(line, 400, home);
  let cut = clean.length > PARK_REASON_MAX ? clean.slice(0, PARK_REASON_MAX - 1).trimEnd() + '…' : clean;
  if (!cut) cut = 'matched pattern ' + m.patternIndex;
  return 'limit: ' + cut;
}

async function detectAndPark(ctx, opts, deps) {
  opts = opts || {};
  const nowMs = nowOf(ctx, deps);
  const parsed = validatePoolKey(opts.key);
  const by = validateBy(opts.by);
  const until = resolveUntil(parsed, opts.until, nowMs);
  const buf = Buffer.isBuffer(opts.input) ? opts.input : Buffer.from(String(opts.input || ''), 'utf8');
  // A quota refusal is printed at the end of a coder's output: keep the last DETECT_MAX_BYTES, not the first.
  const capped = (buf.length > DETECT_MAX_BYTES ? buf.subarray(buf.length - DETECT_MAX_BYTES) : buf).toString('utf8');
  const m = matchParkPattern(ctx, parsed.source, capped);
  if (!m.matched) {
    return { matched: false, parked: false, alreadyParked: false, key: parsed.key };
  }
  const reason = limitReason(capped, m, ctx && ctx.home);
  const f = (deps && deps.fs) || fs;
  const l = await acquireParkedLock(ctx, deps);
  try {
    const current = readParkedRaw(ctx, f);
    pruneExpiredUnderLock(ctx, current, nowMs, deps);
    if (Object.prototype.hasOwnProperty.call(current, parsed.key)) {
      return {
        matched: true,
        parked: true,
        alreadyParked: true,
        key: parsed.key,
        entry: current[parsed.key],
        patternIndex: m.patternIndex,
      };
    }
    const entry = {
      since: new Date(nowMs).toISOString(),
      until: until,
      reason: reason,
      by: by,
    };
    current[parsed.key] = entry;
    writeParkedAtomic(ctx, current, deps);
    _ledger.append(
      ctx,
      {
        kind: 'pool.parked',
        tool: parsed.source,
        account: parsed.account,
        owner: by,
        result: 'parked',
        reason: ledgerReason(parsed, until, reason),
      },
      { nowMs: nowMs },
    );
    return {
      matched: true,
      parked: true,
      alreadyParked: false,
      key: parsed.key,
      entry: entry,
      patternIndex: m.patternIndex,
    };
  } finally {
    l.release();
  }
}

async function unparkPool(ctx, opts, deps) {
  opts = opts || {};
  const nowMs = nowOf(ctx, deps);
  const parsed = validatePoolKey(opts.key);
  const by = validateBy(opts.by);
  const f = (deps && deps.fs) || fs;

  const l = await acquireParkedLock(ctx, deps);
  try {
    const current = readParkedRaw(ctx, f);
    pruneExpiredUnderLock(ctx, current, nowMs, deps);
    if (!Object.prototype.hasOwnProperty.call(current, parsed.key)) {
      return { removed: false, key: parsed.key };
    }
    const prev = current[parsed.key];
    delete current[parsed.key];
    writeParkedAtomic(ctx, current, deps);
    _ledger.append(
      ctx,
      {
        kind: 'pool.reset',
        tool: parsed.source,
        account: parsed.account,
        owner: by,
        result: 'manual',
        reason: ledgerReason(parsed, prev.until, 'manual'),
      },
      { nowMs: nowMs },
    );
    return { removed: true, key: parsed.key, previous: prev };
  } finally {
    l.release();
  }
}

// ---------------------------------------------------------------------------------------------------- last reading
// One snapshot per source, so a slow command never holds the whole table hostage: a reading newer than
// pools.reuseSeconds answers without starting the command, and a command that misses pools.budgetSeconds is
// answered from the last reading (marked stale) instead. Answers are always explicit about their age.
//
// Every source has a file of its own: two keyflip processes that read at the same time never undo each other's record.
const LAST_DIR = path.join('pools', 'last');
const DEFAULT_REUSE_S = 300;
const DEFAULT_BUDGET_S = 10;
const BUDGET_REAP_MARGIN_MS = 250;
const CLOCK_SLACK_MS = 60 * 1000;
const OVERLAP_MS = 10 * 60 * 1000; // no two readings that overlap start further apart than this
// Local readers are cheap and reflect a hand-recorded figure immediately; they are never replayed stale.
// commandcode manages its own 10-minute cache in pools/commandcode-usage.json.
const ALWAYS_READ = {
  'mac-gpu': true,
  'mac-ane': true,
  recorded: true,
  api: true,
  codex: true,
  kiro: true,
  keysmith: true,
  commandcode: true,
};

function lastPath(ctx, source) {
  return POOL_SOURCE_RE.test(source) ? path.join(ctx.configDir, LAST_DIR, source + '.json') : null;
}
function isRecordedRow(r) {
  const num = (v) => v === null || v === undefined || (typeof v === 'number' && Number.isFinite(v));
  return (
    isObj(r) &&
    [r.source, r.account, r.pool, r.label, r.state, r.unit].every((v) => typeof v === 'string') &&
    [r.used, r.left, r.total, r.usedPct, r.unusedPct, r.overage].every(num)
  );
}
// -> { atMs, who, stamp, rows } or null: a record that is not whole is no record.
function readLast(ctx, source, f, strictFs) {
  const d = readSavedJson(lastPath(ctx, source), f || fs, !!strictFs);
  const atMs = isObj(d) ? Date.parse(d.at) : NaN;
  if (!Number.isFinite(atMs) || !Array.isArray(d.rows) || !d.rows.length || !d.rows.every(isRecordedRow)) return null;
  return { atMs: atMs, who: d.who, stamp: d.stamp, rows: d.rows };
}
function writeLast(ctx, source, atMs, mark, rows) {
  try {
    const file = lastPath(ctx, source);
    if (!file) return;
    // another process that started later may have finished first; one far ahead of us had another clock
    const cur = readLast(ctx, source);
    if (cur && cur.atMs > atMs && cur.atMs - atMs < OVERLAP_MS) return;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const doc = { at: new Date(atMs).toISOString(), who: mark.who, stamp: mark.stamp, rows: rows };
    atomicWrite(file, JSON.stringify(doc, null, 2) + '\n', 0o600);
  } catch {
    /* the record is best-effort */
  }
}

// What a source's figures belong to. `who` changes when another account is signed in: a record of somebody else is of no
// use at all. `stamp` changes when keyflip has newer data of its own or prints the row differently: the record may then
// still stand in for a source that gives no answer, but it no longer answers alone. A null `who` means keyflip
// cannot tell whose figures they are (a token in the environment, no active login, a failed mark): no record is
// used or written. A null stamp means keyflip cannot tell who is signed in, so the source is always asked. Only
// names, sizes and times of files are used here: a sign-in file is never opened. A login that lives in the Keychain
// only (agy) is known by the account keyflip switched to.
function fileMark(file) {
  try {
    const st = fs.statSync(file);
    return st.mtimeMs + ':' + st.size;
  } catch {
    return '-';
  }
}
function recordMark(ctx, source) {
  const home = (ctx && ctx.home) || os.homedir();
  const env = process.env;
  const marks = (dir, names) => names.map((f) => fileMark(path.join(dir, f))).join(' ');
  try {
    if (source === 'claude') {
      const own = ['.usage-cache.json', _identity.CACHE_FILE, 'reset-cache.json', 'quota-records.json'];
      return { who: JSON.stringify(_profiles.list(ctx.configDir)), stamp: marks(ctx.configDir, own) };
    }
    if (source === 'agy') {
      const slug = _antigravity.activeSlug(ctx);
      return { who: slug ? String(slug) : null, stamp: '' };
    }
    if (source === 'copilot') {
      if (env.GH_TOKEN || env.GITHUB_TOKEN) return { who: null, stamp: null };
      const base = env.XDG_CONFIG_HOME || path.join(home, '.config');
      const win = env.APPDATA && process.platform === 'win32' ? path.join(env.APPDATA, 'GitHub CLI') : null;
      const dir = env.GH_CONFIG_DIR || win || path.join(base, 'gh');
      return { who: marks(dir, ['hosts.yml']), stamp: 'limit ' + _config.get(ctx, 'pools.copilotMonthlyLimit') };
    }
    if (source === 'qoder') {
      const named = _qoder.authFiles(ctx).map((f) => fileMark(f.abs));
      return { who: [marks(path.join(home, '.qoder', '.auth'), ['.', 'user'])].concat(named).join(' '), stamp: '' };
    }
    if (source === 'kaggle') {
      const argv = JSON.stringify(_config.get(ctx, 'pools.kaggleCommand'));
      const cmd = crypto.createHash('sha256').update(argv).digest('hex').slice(0, 16);
      const dir = env.KAGGLE_CONFIG_DIR || path.join(home, '.kaggle');
      const own = !!(env.KAGGLE_KEY || env.KAGGLE_API_TOKEN);
      return {
        who: own ? null : cmd + ' ' + marks(dir, ['kaggle.json', 'credentials.json', 'access_token']),
        stamp: own ? null : '',
      };
    }
    if (source === 'colab') return { who: JSON.stringify(_config.get(ctx, 'pools.colabCommand')), stamp: '' };
  } catch {
    return { who: null, stamp: null };
  }
  return { who: null, stamp: '' };
}
/** The last reading of a source that is read by a command, without starting it: [] when no command is set. */
function lastRows(ctx, source, nowMs) {
  const argv = _config.get(ctx, 'pools.' + source + 'Command');
  if (!Array.isArray(argv) || !argv.length) return [];
  const rec = readLast(ctx, source);
  const mark = recordMark(ctx, source);
  if (rec && mark.who !== null && rec.who === mark.who) return recordedRows(rec.rows, rec.atMs, nowMs);
  return [unknownReaderRow(source, nowMs, 'no reading yet; `keyflip pools --compute` takes one')];
}
function reuseSeconds(ctx, deps) {
  if (deps && typeof deps.maxAgeS === 'number' && deps.maxAgeS >= 0) return deps.maxAgeS;
  try {
    const v = _config.get(ctx, 'pools.reuseSeconds');
    if (typeof v === 'number' && v >= 0) return v;
  } catch {
    /* default */
  }
  return DEFAULT_REUSE_S;
}
function budgetMs(ctx, deps) {
  if (deps && typeof deps.budgetMs === 'number' && deps.budgetMs > 0) return deps.budgetMs;
  if (deps && typeof deps.budgetSeconds === 'number' && deps.budgetSeconds > 0) return deps.budgetSeconds * 1000;
  try {
    const v = _config.get(ctx, 'pools.budgetSeconds');
    if (typeof v === 'number' && v > 0) return v * 1000;
  } catch {
    /* default */
  }
  return DEFAULT_BUDGET_S * 1000;
}
function makeBudget(ms) {
  const deadline = Date.now() + ms;
  let timedOut = false;
  return {
    ms: ms,
    remaining() {
      return Math.max(0, deadline - Date.now());
    },
    timedOut() {
      return timedOut || Date.now() >= deadline;
    },
    // Did a reader or the race say that time ran out? An answer that arrived at the last moment is still an answer.
    marked() {
      return timedOut;
    },
    markTimedOut() {
      timedOut = true;
    },
  };
}
// Never let a reader that ignores its own timeout hold the table past the source's budget.
const BUDGET_SENTINEL = { budgetTimeout: true };
function raceBudget(promise, budget) {
  let timer = null;
  const guard = new Promise(function (resolve) {
    const ms = budget.remaining() + BUDGET_REAP_MARGIN_MS;
    timer = setTimeout(function () {
      budget.markTimedOut();
      resolve(BUDGET_SENTINEL);
    }, ms); // never unref: with a stuck reader this timer can be all that keeps the process up until it answers
  });
  promise.catch(function () {});
  return Promise.race([promise, guard]).finally(function () {
    if (timer) clearTimeout(timer);
  });
}
function clampMs(budget, limit) {
  if (!budget) return limit;
  const rem = budget.remaining();
  if (!(rem > 0)) {
    budget.markTimedOut();
    return 0;
  }
  return Math.max(1, Math.min(limit, rem));
}
function hasReading(rows) {
  return rows.some(function (r) {
    return r && ((r.used !== null && r.used !== undefined) || (r.left !== null && r.left !== undefined));
  });
}
// The rows of an earlier reading, with their real age. `missed` says why the source could not be read now: the rows are
// then marked stale. Without it the reading is simply recent enough, and a row keeps the state it was read with until
// its own window resets or it is older than a live reading may be.
function recordedRows(rows, atMs, nowMs, missed) {
  return rows.map(function (r) {
    const own = Date.parse(r.asOf || ''); // some sources answer from a cache of their own, older than our record
    const readMs = Number.isFinite(own) ? Math.min(own, atMs) : atMs;
    const ageSeconds = Math.max(0, Math.round((nowMs - readMs) / 1000));
    const o = Object.assign({}, r, { asOf: new Date(readMs).toISOString(), ageSeconds: ageSeconds });
    if (Date.parse(o.endsAt || '') <= nowMs) o.willExpireUnused = false;
    if (missed) {
      o.stale = true;
      if (o.state === 'live') o.state = 'stale';
      if (!o.reason) o.reason = missed;
    } else if (o.state === 'live' && o.kind !== 'spend' && Date.parse(o.resetsAt || '') <= nowMs) {
      o.state = 'stale';
      if (!o.reason) o.reason = 'reading is from before its reset';
    } else if (o.state === 'live' && Date.parse(o.expiresAt || '') <= nowMs) {
      o.state = 'stale';
      if (!o.reason) o.reason = 'expired since this reading';
    } else if (o.state === 'live' && ageSeconds > STALE_LIVE_S) {
      o.state = 'stale';
    }
    return o;
  });
}
// Most readers report a failed command as `unknown` rows instead of throwing. Claude's reader starts no command: what it
// says about an account (no reading yet, a reading of somebody else) is the answer. A needed sign-in is an answer too.
function onlyFailures(source, rows) {
  return source !== 'claude' && rows.length > 0 && rows.every((r) => r && r.state === 'unknown' && !authish(r.reason));
}
function unknownReaderRow(source, nowMs, reason) {
  return makePool({ source: source, account: 'default', pool: 'reader', state: 'unknown', reason: reason }, nowMs);
}

// ---------------------------------------------------------------------------------------------------- the reading
const READERS = {
  claude: readClaude,
  agy: readAgy,
  kiro: readKiro,
  codex: readCodex,
  keysmith: readKeysmith,
  qoder: readQoder,
  copilot: readCopilot,
  kaggle: readKaggle,
  colab: readColab,
  'mac-gpu': async (ctx, nowMs, deps) => _compute.gpuRows(ctx, deps).map((f) => makePool(f, nowMs)),
  'mac-ane': async (ctx, nowMs, deps) => _compute.aneRows(ctx, nowMs, deps).map((f) => makePool(f, nowMs)),
  commandcode: readCommandCode,
  recorded: (ctx, nowMs) => readRecorded(ctx, nowMs),
  api: (ctx, nowMs) => readApiAccounts(ctx, nowMs),
};

const READER_NAMES = Object.keys(READERS);
const rowKey = (p) => p.source + '\0' + p.account + '\0' + p.pool;
const recordedKeys = (ctx) => readRecords(ctx).map(rowKey);

async function readPools(ctx, deps) {
  deps = deps || {};
  const nowMs = nowOf(ctx, deps);
  const clock = () => nowOf(ctx, deps);
  const readers = Object.assign({}, READERS, deps.readers || {});
  const skip = deps.skip || [];
  const names = Object.keys(readers).filter((n) => skip.indexOf(n) === -1);
  const fresh = !!deps.fresh;
  const maxAgeS = reuseSeconds(ctx, deps);
  const perSourceMs = budgetMs(ctx, deps);
  const lists = await Promise.all(
    names.map(async function (n) {
      // `--fresh` and `watch` know no record and no budget: every reader keeps its own limits.
      const mark = ALWAYS_READ[n] ? null : recordMark(ctx, n);
      const rec = fresh || !mark || mark.who === null ? null : readLast(ctx, n);
      const recAgeMs = rec ? clock() - rec.atMs : NaN;
      // a record from the future (the clock was set back) is no record, nor is one of another account
      const haveRecord = !!rec && mark.who !== null && recAgeMs > -CLOCK_SLACK_MS && rec.who === mark.who;
      const answersAlone = haveRecord && mark.stamp !== null && rec.stamp === mark.stamp;
      if (answersAlone && maxAgeS > 0 && recAgeMs < maxAgeS * 1000) return recordedRows(rec.rows, rec.atMs, clock());

      const budget = fresh ? null : makeBudget(perSourceMs);
      const late = 'no answer within ' + Math.round(perSourceMs / 1000) + 's';
      const missed = function (why) {
        return haveRecord ? recordedRows(rec.rows, rec.atMs, clock(), why) : [unknownReaderRow(n, nowMs, why)];
      };
      let out;
      try {
        const reading = Promise.resolve().then(function () {
          return readers[n](ctx, nowMs, budget ? Object.assign({}, deps, { budget: budget }) : deps);
        });
        out = budget ? await raceBudget(reading, budget) : await reading;
      } catch (e) {
        const msg = _journal.sanitizeText(String((e && e.message) || e), ctx && ctx.home);
        // an old figure must not hide that the owner has to sign in again, however late the answer came
        if (!authish(msg)) {
          if (budget && budget.timedOut()) return missed(late);
          if (haveRecord) return missed('reader failed: ' + msg);
        }
        return [
          makePool(
            {
              source: n,
              account: 'default',
              pool: 'reader',
              state: authish(msg) ? 'auth-error' : 'unknown',
              reason: 'reader failed: ' + msg,
            },
            nowMs,
          ),
        ];
      }
      if (budget && budget.marked()) return missed(late);
      if (!Array.isArray(out)) return [];
      if (haveRecord && onlyFailures(n, out)) return missed(out[0].reason || 'no reading');
      // Only a good reading replaces the last one; an empty answer is an answer (the source is gone or switched off).
      // Somebody who signed in while the command ran leaves open whose figure it is: shown, but not kept.
      if (mark && mark.who !== null && hasReading(out) && recordMark(ctx, n).who === mark.who)
        writeLast(ctx, n, nowMs, mark, out);
      return out;
    }),
  );
  const pools = _compute.mergeColab([].concat.apply([], lists));
  annotateAllocations(ctx, pools, nowMs, names);
  let parkedMap = {};
  try {
    const parkedRes = await readParked(ctx, {
      nowMs: nowMs,
      fs: deps.fs,
      acquireLock: deps.acquireLock,
    });
    parkedMap = parkedRes.parked || {};
  } catch {
    parkedMap = {};
  }
  const matchedKeys = Object.create(null);
  pools.forEach(function (p) {
    // A reader row is a whole account: only an account or a source park stops it. A model park is its own row.
    const found = parkedHit(parkedMap, p.source, p.account, null);
    if (!found) return;
    const hit = found.entry;
    matchedKeys[found.key] = true;
    p.state = 'parked';
    p.parked = { since: hit.since, until: hit.until, reason: hit.reason };
    p.willExpireUnused = false;
  });
  Object.keys(parkedMap)
    .sort()
    .forEach(function (k) {
      if (matchedKeys[k]) return;
      const parsed = splitPoolKey(k);
      if (!parsed) return;
      const entry = parkedMap[k];
      const row = makePool(
        {
          source: parsed.source,
          account: parsed.account || 'default',
          pool: parsed.model
            ? 'model ' + parsed.model
            : parsed.source === 'copilot'
              ? 'monthly premium requests'
              : 'parked',
          unit: parsed.source === 'copilot' ? 'req' : 'pct',
          resetsAt: entry.until,
          asOf: entry.since,
          state: 'parked',
          reason: entry.reason,
        },
        nowMs,
      );
      row.state = 'parked';
      row.parked = { since: entry.since, until: entry.until, reason: entry.reason };
      row.willExpireUnused = false;
      pools.push(row);
    });
  _odometer.annotate(ctx, pools);
  annotatePace(ctx, pools, nowMs);
  _poolnotes.explainUnread(pools);
  const expiring = pools
    .filter((p) => p.willExpireUnused)
    .sort((a, b) => Date.parse(a.endsAt) - Date.parse(b.endsAt))
    .map((p) => ({ label: p.label, endsAt: p.endsAt, unusedPct: p.unusedPct, left: p.left, unit: p.unit }));
  return {
    schemaVersion: 1,
    readAt: new Date(nowMs).toISOString(),
    pools: pools,
    willExpireUnused: expiring,
    burnRisk: burnRiskRows(pools),
    computeIdle: _compute.idleNow(ctx, nowMs, deps),
  };
}

// ---------------------------------------------------------------------------------------------------- allocation
// What each account is for, from the config key pools.allocations ({"<source>[:<account>]": text}): every row of the
// account carries it. An account named there that no reader knows gets a row that says so; without it an account
// missing from a reader's own list looks like an account that does not exist.
function annotateAllocations(ctx, pools, nowMs, names) {
  let map = {};
  try {
    map = _config.get(ctx, 'pools.allocations') || {};
  } catch {
    return;
  }
  Object.keys(map).forEach(function (key) {
    const parsed = splitPoolKey(key);
    if (!parsed || !parsed.account) return;
    const mine = pools.filter((p) => p.source === parsed.source);
    if (mine.some((p) => p.account === parsed.account)) return;
    // 'api', and a source without a reader of its own ('console'), has its rows from the recorded ones
    const own = READERS[parsed.source] && parsed.source !== 'api';
    if (names.indexOf(own ? parsed.source : 'recorded') === -1) return;
    const failed = mine.find((p) => p.pool === 'reader' && p.account === 'default' && p.reason);
    pools.push(
      makePool(
        {
          source: parsed.source,
          account: parsed.account,
          pool: 'reader',
          state: 'unknown', // a needed sign-in is already an exception of the reader's own row
          reason: failed ? failed.reason : "this account is not in the reader's account list",
        },
        nowMs,
      ),
    );
  });
  pools.forEach(function (p) {
    const text = [p.source + ':' + p.account, p.source]
      .filter((k) => Object.prototype.hasOwnProperty.call(map, k))
      .map((k) => map[k])[0];
    if (text) p.allocation = scrubUsableText(text, ctx, Infinity);
  });
}

// The compute group alone (`keyflip pools --compute`): no account is read and no other tool is started. A streak of idle
// minutes is noted here too, for a Mac whose sampler could not write it.
async function readCompute(ctx, deps) {
  const other = Object.keys(Object.assign({}, READERS, (deps && deps.readers) || {})).filter(
    (n) => n !== 'recorded' && _compute.SOURCES.indexOf(n) === -1,
  );
  const snap = await readPools(ctx, Object.assign({}, deps, { skip: other }));
  try {
    await _compute.noteIdle(ctx, Object.assign({}, deps, { nowMs: Date.parse(snap.readAt) }));
  } catch {
    /* the report stands without the ledger line */
  }
  const rows = _compute.inOrder(snap.pools);
  const rep = {
    schemaVersion: 1,
    readAt: snap.readAt,
    group: 'compute',
    pools: rows,
    idle: snap.computeIdle,
    notSetUp: _compute.notSetUp(ctx, rows, deps),
  };
  return Object.assign(rep, { line: _compute.reportLine(rep, { describe: describe, time: fmtReset }) });
}

// ---------------------------------------------------------------------------------------------------- pace
// Burn risk: a pool that resets (weekly or monthly) and is being used too slowly for its cycle. Judged as soon as a
// quarter of the cycle has passed, not in the last 48 hours like "will expire unused". Measures only (FAB-4808).
function paceCfg(ctx) {
  const out = { minElapsed: 0.25, alarmUnusedPct: 20 };
  try {
    const a = _config.get(ctx, 'pools.paceMinElapsed');
    const b = _config.get(ctx, 'pools.paceAlarmUnusedPct');
    if (typeof a === 'number' && a >= 0 && a <= 1) out.minElapsed = a;
    if (typeof b === 'number' && b >= 0 && b <= 100) out.alarmUnusedPct = b;
  } catch {
    /* defaults */
  }
  return out;
}

// Cycle length in ms for a pool that resets at endMs, or null when the pool has no weekly or monthly cycle.
function cycleMs(p, endMs) {
  if (p.pool === '5h' || p.pool === 'five-hour') return null;
  if (/weekly/i.test(p.pool)) return WEEK_MS;
  if (/monthly/i.test(p.pool)) {
    const e = new Date(endMs);
    const prevDays = new Date(Date.UTC(e.getUTCFullYear(), e.getUTCMonth(), 0)).getUTCDate();
    const start = Date.UTC(
      e.getUTCFullYear(),
      e.getUTCMonth() - 1,
      Math.min(e.getUTCDate(), prevDays),
      e.getUTCHours(),
      e.getUTCMinutes(),
      e.getUTCSeconds(),
    );
    return endMs - start;
  }
  return null;
}

// -> { pace, reason }: pace is null for rows that cannot be judged (reason says why; no reason when the pool never resets).
function paceOf(p, nowMs, cfg) {
  const endMs = Date.parse(p.resetsAt || p.expiresAt || '');
  if (p.noExpiry || !Number.isFinite(endMs)) return { pace: null, reason: null };
  const cycle = cycleMs(p, endMs);
  if (!cycle) return { pace: null, reason: null };
  if (p.state === 'parked') return { pace: null, reason: 'pool is parked' };
  if (p.state === 'ended') return { pace: null, reason: 'pool has ended' };
  if (p.state === 'unknown' || p.state === 'auth-error' || p.usedPct === null)
    return { pace: null, reason: 'no reading' + (p.reason ? ': ' + p.reason : '') };
  const asOfMs = Date.parse(p.asOf || '');
  if (!Number.isFinite(asOfMs) || nowMs - asOfMs > PACE_FRESH_MS)
    return { pace: null, reason: 'reading is older than 12 h' };
  if (endMs <= nowMs) return { pace: null, reason: 'reading is from before its reset' };
  const elapsedFrac = Math.min(1, Math.max(0, 1 - (endMs - nowMs) / cycle));
  if (elapsedFrac <= 0) return { pace: null, reason: 'cycle has not started' };
  const projectedUse = Math.min(100, p.usedPct / elapsedFrac);
  const projectedUnused = 100 - projectedUse;
  return {
    pace: {
      elapsedPct: round2(elapsedFrac * 100),
      projectedUsePct: round2(projectedUse),
      projectedUnusedPct: round2(projectedUnused),
      burnRisk: elapsedFrac >= cfg.minElapsed && projectedUnused >= cfg.alarmUnusedPct,
    },
    reason: null,
  };
}

function annotatePace(ctx, pools, nowMs) {
  const cfg = paceCfg(ctx);
  pools.forEach(function (p) {
    const r = paceOf(p, nowMs, cfg);
    p.pace = r.pace;
    if (r.reason) p.paceReason = r.reason;
  });
}

function burnRiskRows(pools) {
  return pools
    .filter((p) => p.pace && p.pace.burnRisk)
    .sort((a, b) => Date.parse(a.endsAt) - Date.parse(b.endsAt))
    .map((p) => ({
      label: p.label,
      source: p.source,
      account: p.account,
      pool: p.pool,
      unit: p.unit,
      used: p.used,
      left: p.left,
      total: p.total,
      usedPct: p.usedPct,
      resetsAt: p.endsAt,
      projectedUnusedPct: p.pace.projectedUnusedPct,
    }));
}

function fmtReset(iso) {
  const d = new Date(iso);
  const t = String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0');
  return d.getUTCDate() + ' ' + MON[d.getUTCMonth()] + ' ' + t + ' UTC';
}

function burnRiskLine(r) {
  const n1 = (v) => String(Math.round(v * 10) / 10);
  const amount =
    r.unit === 'hours' && r.total !== null
      ? n1(r.used) + '/' + n1(r.total) + ' h used, ' + n1(r.left) + ' left'
      : describe(r);
  return (
    r.label +
    ': ' +
    amount +
    ', resets ' +
    fmtReset(r.resetsAt) +
    ' \u2014 at this pace ' +
    Math.round(r.projectedUnusedPct) +
    ' % would reset unused'
  );
}

// One ledger event and one notify line per pool per UTC day while the row stays at risk. Never throws.
async function alarmBurnRisk(ctx, snap, deps) {
  const sent = [];
  const rows = (snap && snap.burnRisk) || [];
  if (!rows.length) return sent;
  const nowMs = nowOf(ctx, deps);
  const dayStart = Date.UTC(
    new Date(nowMs).getUTCFullYear(),
    new Date(nowMs).getUTCMonth(),
    new Date(nowMs).getUTCDate(),
  );
  for (const r of rows) {
    try {
      const prefix = 'pool=' + r.pool + ' ';
      const seen = _ledger
        .query(ctx, { kind: 'pool.burn-risk', tool: r.source, account: r.account, since: dayStart, nowMs: nowMs })
        .some((e) => String(e.reason || '').startsWith(prefix));
      if (seen) continue;
      const ev = _ledger.append(
        ctx,
        {
          kind: 'pool.burn-risk',
          tool: r.source,
          account: r.account,
          result: 'burn-risk',
          reason:
            prefix + 'usedPct=' + r.usedPct + ' projectedUnusedPct=' + r.projectedUnusedPct + ' resetsAt=' + r.resetsAt,
        },
        { nowMs: nowMs },
      );
      if (!ev) continue;
      sent.push(r.label);
      if (deps && deps.notify === false) continue;
      const notifier = deps && typeof deps.notify === 'function' ? deps.notify : _notify.send;
      const message = 'keyflip burn risk: ' + burnRiskLine(r);
      try {
        await notifier(ctx, 'quota', { message: message, label: r.label });
      } catch {
        /* a failed notification never blocks the reading */
      }
    } catch {
      /* the alarm is best effort */
    }
  }
  return sent;
}

// ---------------------------------------------------------------------------------------------------- usable
const SAVED_BALANCE_MS = 2 * HOUR_MS; // the pool watch reads once an hour: a saved balance stands until the one after
const KNOWN_POOL_SOURCES = Object.keys(READERS).filter((k) => k !== 'recorded');

function usageError(msg) {
  const err = new Error(msg);
  err.code = 'USAGE';
  return err;
}

function fmtIsoShort(iso) {
  const norm = isoOrNull(iso);
  if (!norm) return '';
  return norm.replace(/:00\.000Z$/, 'Z').replace(/\.000Z$/, 'Z');
}

function fmtCapNum(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '?';
  const r = round2(n);
  return Number.isInteger(r) ? String(r) : r.toFixed(2);
}

function scrubUsableText(text, ctx, maxLen) {
  if (text === null || text === undefined) return '';
  let s = String(text);
  s = s.replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]');
  s = s.replace(EMAIL_RE, '[EMAIL]');
  const limit = maxLen === undefined ? 160 : maxLen;
  return sanitizeShortText(s, limit, ctx && ctx.home);
}

function isBlockingWindowPool(pool) {
  const p = String(pool || '').toLowerCase();
  return p === 'weekly' || p === '5h' || p === 'five-hour';
}

function isWindowExceeded(r) {
  if (!isObj(r)) return false;
  if (r.state === 'unknown' || r.state === 'auth-error') return false;
  if (r.state === 'out') return true;
  if (typeof r.overage === 'number' && r.overage > 0) return true;
  if (typeof r.used === 'number' && typeof r.total === 'number' && r.total > 0 && r.used >= r.total) return true;
  if (r.unit === 'pct' && typeof r.used === 'number' && r.used >= 100) return true;
  if (typeof r.usedPct === 'number' && r.usedPct >= 100) return true;
  if (
    typeof r.left === 'number' &&
    r.left <= 0 &&
    ((typeof r.used === 'number' && r.used > 0) || (typeof r.total === 'number' && r.total > 0))
  ) {
    return true;
  }
  return false;
}

function windowBlock(r, nowMs) {
  if (!isBlockingWindowPool(r && r.pool)) return null;
  if (!isWindowExceeded(r)) return null;
  const opensAt = isoOrNull(r.resetsAt);
  if (!opensAt) return null;
  const opensAtMs = Date.parse(opensAt);
  if (!Number.isFinite(opensAtMs) || opensAtMs <= nowMs) return null;
  let detail = '';
  if (r.unit === 'pct' && typeof r.used === 'number') {
    detail = ' (' + fmtCapNum(r.used) + '%)';
  } else if (typeof r.used === 'number' && typeof r.total === 'number') {
    detail = ' (' + fmtCapNum(r.used) + '/' + fmtCapNum(r.total) + ')';
  }
  return {
    opensAt: opensAt,
    opensAtMs: opensAtMs,
    reason: String(r.pool) + ' cap full' + detail + ', opens ' + fmtIsoShort(opensAt),
  };
}

// An account whose live balances are all used up cannot take a job, whatever its usage windows still allow. Only a fresh
// reading says so: money may have been added since an old one, and a balance past its own end is no reading at all.
// Kiro is left out: a Kiro login may run past its limit, and `pools pick` parks a spent one until its reset.
// -> one blocker or null; opensAtMs is Infinity when only new credit opens the account.
function emptyBalanceBlock(rows, nowMs) {
  const live = rows.filter(function (r) {
    if (r.kind !== 'balance' || r.source === 'kiro' || r.state !== 'live') return false;
    if (typeof r.left !== 'number' || !isoOrNull(r.asOf)) return false;
    const endMs = Date.parse(r.resetsAt || r.expiresAt || '');
    return !(Number.isFinite(endMs) && endMs <= nowMs);
  });
  if (!live.length || live.some((r) => r.left > 0 || r.overage > 0)) return null;
  // Command Code grants its monthly credit again when the paid period ends; any other expiry only takes money away.
  const opens = live
    .map((r) => isoOrNull(r.resetsAt || (r.source === 'commandcode' ? r.expiresAt : null)))
    .filter(Boolean)
    .sort()[0];
  return {
    opensAt: opens || null,
    opensAtMs: opens ? Date.parse(opens) : Infinity,
    reason:
      live.map((r) => r.pool).join(', ') +
      ' balance used up, ' +
      (opens ? 'opens ' + fmtIsoShort(opens) : 'opens when credit is added'),
  };
}

function parkBlock(entry, nowMs, ctx) {
  if (!isObj(entry)) return null;
  const opensAt = isoOrNull(entry.until);
  if (!opensAt) return null;
  const opensAtMs = Date.parse(opensAt);
  if (!Number.isFinite(opensAtMs) || opensAtMs <= nowMs) return null;
  const clean = scrubUsableText(entry.reason, ctx);
  return {
    opensAt: opensAt,
    opensAtMs: opensAtMs,
    reason: 'parked' + (clean ? ' (' + clean + ')' : '') + ', opens ' + fmtIsoShort(opensAt),
  };
}

function readSavedJson(filePath, f, strictFs) {
  if (!filePath) return null;
  let text;
  try {
    text = f.readFileSync(filePath, 'utf8');
  } catch (e) {
    if (strictFs && (!e || e.code !== 'ENOENT')) throw e;
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function hasRowReading(r) {
  if (!isObj(r)) return false;
  if (r.state === 'unknown' || r.state === 'auth-error') return false;
  if (r.used !== null && r.used !== undefined) return true;
  if (r.left !== null && r.left !== undefined) return true;
  if (r.state === 'stale' && isoOrNull(r.resetsAt)) return true;
  return false;
}

function readSavedRows(ctx, source, nowMs, f, strictFs, meta) {
  const raw = [];
  const pushValid = function (rows, fallbackAsOf) {
    if (!Array.isArray(rows)) return;
    rows.forEach(function (r) {
      if (!isRecordedRow(r) || r.source !== source) return;
      const asOf = isoOrNull(r.asOf) || fallbackAsOf || null;
      const row = asOf && r.asOf !== asOf ? Object.assign({}, r, { asOf: asOf }) : r;
      // the state was written with the row: a balance read too long ago is not live any more
      const old = row.kind === 'balance' && row.state === 'live' && nowMs - Date.parse(asOf || '') > SAVED_BALANCE_MS;
      raw.push(old ? Object.assign({}, row, { state: 'stale' }) : row);
    });
  };

  if (source === 'commandcode') {
    const cc = readSavedJson(commandCodeCachePath(ctx), f, strictFs);
    if (isObj(cc) && Array.isArray(cc.rows)) {
      pushValid(cc.rows, isoOrNull(cc.readAt));
    }
  }

  const last = readLast(ctx, source, f, strictFs);
  if (last) {
    const mark = recordMark(ctx, source);
    if (mark && mark.who !== null && typeof mark.who === 'string' && last.who === mark.who) {
      pushValid(last.rows, new Date(last.atMs).toISOString());
    } else if (meta && last.rows.some((r) => r.source === source)) {
      meta.droppedLastReason = 'unknown: saved reading belongs to another login';
    }
  }

  const recDoc = readSavedJson(recordsPath(ctx), f, strictFs);
  if (isObj(recDoc) && Array.isArray(recDoc.records)) {
    recDoc.records.forEach(function (r) {
      if (!isObj(r) || r.source !== source) return;
      raw.push(
        makePool(
          {
            source: r.source,
            account: r.account,
            pool: r.pool,
            kind: 'balance',
            unit: r.unit,
            used: r.used === null && r.left !== null && r.total === null ? 0 : r.used,
            left: r.left,
            total: r.total === null && r.used === null ? r.left : r.total,
            expiresAt: r.expiresAt,
            noExpiry: r.noExpiry,
            asOf: r.asOf,
            staleAfterS: DAY_MS / 1000,
            note: r.note,
          },
          nowMs,
        ),
      );
    });
  }

  if (source === 'codex' || source === 'kiro' || source === 'copilot') {
    const tu = readSavedJson(path.join(ctx.configDir, _toolusage.FILE), f, strictFs);
    if (isObj(tu)) {
      if (source === 'codex' && isObj(tu.codex)) {
        Object.keys(tu.codex)
          .sort()
          .forEach(function (slug) {
            if (PROTO_KEYS.indexOf(slug) !== -1) return;
            const e = tu.codex[slug];
            if (!isObj(e) || typeof e.used !== 'number' || !Number.isFinite(e.used)) return;
            raw.push(
              makePool(
                {
                  source: 'codex',
                  account: slug,
                  pool: e.pool === '5h' || e.pool === 'five-hour' ? e.pool : 'weekly',
                  unit: 'pct',
                  used: e.used,
                  resetsAt: e.resetsAt,
                  asOf: isoOrNull(e.readAt),
                },
                nowMs,
              ),
            );
          });
      } else if (
        source === 'kiro' &&
        isObj(tu.kiro) &&
        (typeof tu.kiro.used === 'number' || typeof tu.kiro.left === 'number')
      ) {
        raw.push(
          makePool(
            {
              source: 'kiro',
              account: 'kiro-cli',
              pool: tu.kiro.pool || 'monthly',
              unit: 'pct',
              used: tu.kiro.used,
              left: tu.kiro.left,
              resetsAt: tu.kiro.resetsAt,
              asOf: isoOrNull(tu.kiro.readAt),
            },
            nowMs,
          ),
        );
      } else if (
        source === 'copilot' &&
        isObj(tu.copilot) &&
        (typeof tu.copilot.used === 'number' || typeof tu.copilot.left === 'number')
      ) {
        raw.push(
          makePool(
            {
              source: 'copilot',
              account: tu.copilot.login || 'default',
              pool: tu.copilot.pool || 'monthly',
              unit: 'pct',
              used: tu.copilot.used,
              left: tu.copilot.left,
              resetsAt: tu.copilot.resetsAt,
              asOf: isoOrNull(tu.copilot.readAt),
            },
            nowMs,
          ),
        );
      }
    }
  }

  if (source === 'qoder') {
    const q = readSavedJson(path.join(ctx.configDir, 'pools', 'qoder-usage.json'), f, strictFs);
    const g = isObj(q)
      ? isObj(q.result) && typeof q.result.credits_total === 'number'
        ? q.result
        : isObj(q.last_good) && typeof q.last_good.credits_total === 'number'
          ? q.last_good
          : typeof q.credits_total === 'number'
            ? q
            : null
      : null;
    if (g) {
      raw.push(
        makePool(
          {
            source: 'qoder',
            account: g.plan || 'default',
            pool: 'credits',
            kind: 'balance',
            unit: 'credits',
            used: g.credits_used,
            total: g.credits_total,
            left: g.credits_left,
            expiresAt: g.expires_at || null,
            noExpiry: !g.expires_at,
            asOf: g.read_at,
            staleAfterS: SAVED_BALANCE_MS / 1000,
          },
          nowMs,
        ),
      );
    }
  }

  if (source === 'claude') {
    const uc = readSavedJson(path.join(ctx.configDir, '.usage-cache.json'), f, strictFs);
    if (isObj(uc)) {
      Object.keys(uc)
        .sort()
        .forEach(function (acct) {
          if (PROTO_KEYS.indexOf(acct) !== -1) return;
          const entry = uc[acct];
          if (!isObj(entry)) return;
          const u = isObj(entry.usage) ? entry.usage : isObj(entry.lastGood) ? entry.lastGood : null;
          if (!u) return;
          const asOf = isoOrNull(entry.usage ? entry.at : entry.lastGoodAt || entry.at);
          if (Array.isArray(u.windows)) {
            u.windows.forEach(function (w) {
              if (!isObj(w) || typeof w.pct !== 'number' || !Number.isFinite(w.pct)) return;
              raw.push(
                makePool(
                  {
                    source: 'claude',
                    account: acct,
                    pool: String(w.name || 'weekly'),
                    unit: 'pct',
                    used: w.pct,
                    resetsAt: w.resetsAt,
                    asOf: asOf,
                  },
                  nowMs,
                ),
              );
            });
          } else {
            [
              ['5h', u.fiveHour],
              ['weekly', u.sevenDay],
            ].forEach(function (pair) {
              if (!isObj(pair[1]) || typeof pair[1].pct !== 'number' || !Number.isFinite(pair[1].pct)) return;
              raw.push(
                makePool(
                  {
                    source: 'claude',
                    account: acct,
                    pool: pair[0],
                    unit: 'pct',
                    used: pair[1].pct,
                    resetsAt: pair[1].resetsAt,
                    asOf: asOf,
                  },
                  nowMs,
                ),
              );
            });
          }
        });
    }
  }

  const byKey = Object.create(null);
  const order = [];
  raw.forEach(function (r) {
    const k = r.account + '\0' + r.pool;
    const prev = byKey[k];
    if (!prev) {
      byKey[k] = r;
      order.push(k);
      return;
    }
    const prevHas = hasRowReading(prev);
    const curHas = hasRowReading(r);
    if (!prevHas && curHas) {
      byKey[k] = r;
      return;
    }
    if (prevHas && !curHas) return;
    const prevTs = Date.parse(prev.asOf || '');
    const curTs = Date.parse(r.asOf || '');
    if (Number.isFinite(curTs) && (!Number.isFinite(prevTs) || curTs > prevTs)) {
      byKey[k] = r;
    }
  });
  return order.map((k) => byKey[k]);
}

// Pure saved-file check: answers whether <source>[:<account>] can take a job right now without calling
// any reader, Keychain or network. Missing readings never block work (usable: true, reason: "unknown").
function checkUsable(ctx, rawTarget, deps) {
  if (typeof rawTarget !== 'string' || !rawTarget.trim()) {
    throw usageError('usage: keyflip pools usable <source>[:<account>] [--json]');
  }
  const parsed = splitPoolKey(rawTarget);
  if (!parsed || parsed.model !== null) {
    throw usageError('invalid pool target: expected <source>[:<account>]');
  }

  const nowMs = nowOf(ctx, deps);
  const f = (deps && deps.fs) || fs;
  const parkedRaw = readParkedRaw(ctx, f, true);
  const activeSourcePark = parkBlock(parkedRaw[parsed.source], nowMs, ctx);
  const activeAccountParks = Object.create(null);
  let hasParkedKey = false;
  Object.keys(parkedRaw)
    .sort()
    .forEach(function (k) {
      const kp = splitPoolKey(k);
      if (!kp || kp.source !== parsed.source) return;
      hasParkedKey = true;
      if (!kp.account || kp.model !== null) return;
      const b = parkBlock(parkedRaw[k], nowMs, ctx);
      if (b) activeAccountParks[kp.account] = b;
    });

  const savedMeta = { droppedLastReason: null };
  const savedRows = readSavedRows(ctx, parsed.source, nowMs, f, true, savedMeta);
  const unknownReason = savedMeta.droppedLastReason || 'unknown';
  const isKnownSource = KNOWN_POOL_SOURCES.indexOf(parsed.source) !== -1 || hasParkedKey || savedRows.length > 0;
  if (!isKnownSource) {
    throw usageError(
      'unknown pool source: ' +
        parsed.source +
        ' (expected one of: ' +
        KNOWN_POOL_SOURCES.join(', ') +
        ', or a parked/saved source)',
    );
  }

  const evaluateAccount = function (acct) {
    const acctRows = savedRows.filter((r) => r.account === acct);
    const hasReading = acctRows.some(hasRowReading);
    const blockers = [];
    if (activeSourcePark) blockers.push(activeSourcePark);
    if (activeAccountParks[acct]) blockers.push(activeAccountParks[acct]);
    acctRows.forEach(function (r) {
      const wb = windowBlock(r, nowMs);
      if (wb) blockers.push(wb);
    });
    const empty = emptyBalanceBlock(acctRows, nowMs);
    if (empty) blockers.push(empty);
    if (!blockers.length) {
      return { usable: true, hasReading: hasReading, blocker: null };
    }
    let latest = blockers[0];
    for (let i = 1; i < blockers.length; i++) {
      if (blockers[i].opensAtMs > latest.opensAtMs) latest = blockers[i];
    }
    return { usable: false, hasReading: true, blocker: latest };
  };

  if (parsed.account !== null) {
    const res = evaluateAccount(parsed.account);
    if (!res.usable) {
      return {
        target: parsed.key,
        source: parsed.source,
        account: parsed.account,
        usable: false,
        reason: res.blocker.reason,
        opensAt: res.blocker.opensAt,
      };
    }
    return {
      target: parsed.key,
      source: parsed.source,
      account: parsed.account,
      usable: true,
      reason: res.hasReading ? null : unknownReason,
      opensAt: null,
    };
  }

  const accountsSet = Object.create(null);
  savedRows.forEach(function (r) {
    if (hasRowReading(r)) accountsSet[r.account] = true;
  });
  Object.keys(activeAccountParks).forEach(function (acct) {
    accountsSet[acct] = true;
  });
  // a park of one Kiro account does not stop the others, also those without a reading
  if (parsed.source === 'kiro' && Object.keys(accountsSet).length)
    _poolspick.kiroAccounts(ctx).forEach((a) => (accountsSet[a.account] = !a.unusable || !!accountsSet[a.account]));
  const accounts = Object.keys(accountsSet)
    .filter((a) => accountsSet[a])
    .sort();

  if (!accounts.length) {
    if (activeSourcePark) {
      return {
        target: parsed.key,
        source: parsed.source,
        account: null,
        usable: false,
        reason: activeSourcePark.reason,
        opensAt: activeSourcePark.opensAt,
      };
    }
    return {
      target: parsed.key,
      source: parsed.source,
      account: null,
      usable: true,
      reason: unknownReason,
      opensAt: null,
    };
  }

  let earliest = null;
  for (let i = 0; i < accounts.length; i++) {
    const res = evaluateAccount(accounts[i]);
    if (res.usable) {
      return {
        target: parsed.key,
        source: parsed.source,
        account: null,
        usable: true,
        reason: null,
        opensAt: null,
      };
    }
    if (!earliest || res.blocker.opensAtMs < earliest.opensAtMs) {
      earliest = res.blocker;
    }
  }
  return {
    target: parsed.key,
    source: parsed.source,
    account: null,
    usable: false,
    reason: earliest.reason,
    opensAt: earliest.opensAt,
  };
}

// ---------------------------------------------------------------------------------------------------- rendering
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const hh = String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0');
  return d.getUTCDate() + ' ' + MON[d.getUTCMonth()] + (hh === '00:00' ? ' ' + d.getUTCFullYear() : ' ' + hh + ' UTC');
}
function fmtLocalDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  return d.getDate() + ' ' + MON[d.getMonth()] + ' ' + hh;
}
function num(n, unit) {
  if (n === null || n === undefined) return '?';
  if (unit === 'usd') return '$' + Number(n).toFixed(2);
  if (unit === 'pct') return String(round2(n)).replace(/\.0+$/, '') + '%';
  return String(round2(n));
}
function fmtAge(s) {
  if (s === null || s === undefined) return 'age unknown';
  if (s < 90) return s + 's';
  if (s < 5400) return Math.round(s / 60) + 'm';
  if (s < 2 * 86400) return Math.round(s / 3600) + 'h';
  return Math.round(s / 86400) + 'd';
}

function describe(p) {
  if (p.used === null && p.left === null) return 'not read' + (p.reason ? ': ' + p.reason : '');
  if (p.used === null) return num(p.left, p.unit) + ' left';
  let s = num(p.used, p.unit) + ' used';
  if (p.unit === 'req' && p.left === null && p.total === null) return s;
  if (p.left !== null) s += ', ' + num(p.left, p.unit) + ' left';
  if (p.unit !== 'pct' && p.total !== null) s += ' of ' + num(p.total, p.unit);
  if (p.usedPct !== null && p.unit !== 'pct') s += ' (' + String(round2(p.usedPct)).replace(/\.0+$/, '') + '% used)';
  if (p.overage) s += ', over the cap by ' + num(p.overage, p.unit);
  return s;
}

function renderText(snap, ctx) {
  const lines = [];
  const snapNowMs = snap && snap.readAt ? Date.parse(snap.readAt) : NaN;
  const compute = _compute.inOrder(snap.pools);
  const others = snap.pools.filter((p) => !_compute.isCompute(p));
  others.concat(compute).forEach(function (p) {
    if (p === compute[0] && others.length) lines.push('', 'Compute:');
    let when = '';
    if (p.state === 'ended') when = ', ended' + (p.reason ? ': ' + p.reason : '');
    else if (p.noExpiry) when = ', no expiry';
    else if (p.expiresAt) when = ', expires ' + fmtDate(p.expiresAt);
    else if (p.resetsAt) when = ', resets ' + fmtDate(p.resetsAt);
    const flag =
      (p.willExpireUnused ? '  [will expire unused]' : '') + (p.pace && p.pace.burnRisk ? '  [burn risk]' : '');
    const refNowMs = Number.isFinite(snapNowMs) ? snapNowMs : Date.parse(p.asOf || '');
    const blockedTag =
      !p.parked &&
      isBlockingWindowPool(p.pool) &&
      isWindowExceeded(p) &&
      isoOrNull(p.resetsAt) &&
      (!Number.isFinite(refNowMs) || Date.parse(p.resetsAt) > refNowMs)
        ? '  [' + p.pool + ' cap full, opens ' + fmtLocalDate(p.resetsAt) + ']'
        : '';
    const cleanParkReason = p.parked && p.parked.reason ? scrubUsableText(p.parked.reason, ctx, Infinity) : '';
    const parkedTag =
      p.parked && p.parked.until
        ? '  [parked until ' +
          fmtDate(p.parked.until) +
          (cleanParkReason ? ': ' + cleanParkReason : '') +
          ']  [opens ' +
          fmtLocalDate(p.parked.until) +
          ']'
        : '';
    lines.push(
      p.source.padEnd(9) +
        ' ' +
        p.account.padEnd(22) +
        ' ' +
        p.pool.padEnd(18) +
        ' ' +
        describe(p) +
        when +
        '  (' +
        p.state +
        ', ' +
        fmtAge(p.ageSeconds) +
        ')' +
        flag +
        blockedTag +
        parkedTag +
        // describe() already gives the reason of a row without figures
        (p.reason && !p.parked && p.state !== 'live' && p.state !== 'ended' && (p.used !== null || p.left !== null)
          ? '  - ' + p.reason
          : '') +
        (p.note && p.kind !== 'window' ? '  - ' + p.note : '') +
        (p.allocation ? '  - for: ' + p.allocation : ''),
    );
  });
  (snap.computeIdle || []).forEach((v) => lines.push(_compute.idleLine(v, fmtReset)));
  if (snap.willExpireUnused.length) {
    lines.push('');
    lines.push('Will expire unused (soonest first):');
    snap.willExpireUnused.forEach((e) =>
      lines.push('  ' + fmtDate(e.endsAt) + '  ' + e.label + '  ' + num(e.unusedPct, 'pct') + ' unused'),
    );
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------------- exceptions
// Three signals, each a recorded exception (and a notification through keyflip's notify settings) while it holds,
// closed again when it stops holding. Measuring only: nothing here changes a pool, an account or a running job.
function evaluate(snap, nowMs) {
  const out = [];
  snap.pools.forEach(function (p) {
    const target = p.source + ':' + p.account + ':' + p.pool;
    const endMs = Date.parse(p.endsAt || '');
    if (p.state === 'auth-error') {
      out.push({
        type: 'reader-auth-error',
        target: target,
        detail: 'reader of ' + p.label + ' cannot sign in: ' + (p.reason || 'auth error'),
      });
    }
    if (
      !p.noExpiry &&
      p.pool !== '5h' &&
      p.pool !== 'five-hour' &&
      !(p.source === 'console' && String(p.pool).indexOf('promo-') === 0) &&
      p.state !== 'unknown' &&
      p.state !== 'parked' &&
      p.state !== 'ended' &&
      p.state !== 'out' &&
      Number.isFinite(endMs) &&
      endMs > nowMs &&
      endMs - nowMs <= EXPIRY_ALERT_MS &&
      p.unusedPct !== null &&
      p.unusedPct > EXPIRY_ALERT_UNUSED_PCT
    ) {
      out.push({
        type: 'pool-expiring-unused',
        target: target,
        detail:
          p.label +
          ': ' +
          num(p.unusedPct, 'pct') +
          ' unused (' +
          num(p.left, p.unit) +
          ' left) and it ends ' +
          fmtDate(p.endsAt),
      });
    }
    if (
      p.source === 'console' &&
      String(p.pool).indexOf('promo-') === 0 &&
      p.state !== 'unknown' &&
      typeof p.left === 'number' &&
      p.left > 0 &&
      Number.isFinite(endMs) &&
      endMs > nowMs &&
      endMs - nowMs <= CONSOLE_PROMO_ALERT_MS
    ) {
      out.push({
        type: 'api-promo-expiring',
        target: target,
        detail: p.label + ': ' + num(p.left, 'usd') + ' left of ' + num(p.total, 'usd') + ', ends ' + fmtDate(p.endsAt),
      });
    }
    if (
      p.source === 'console' &&
      p.pool === 'purchased' &&
      typeof p.previousLeft === 'number' &&
      (p.left === null || p.left < p.previousLeft - 0.005)
    ) {
      out.push({
        type: 'api-purchased-dropped',
        target: target,
        detail:
          p.label +
          (p.left === null
            ? ': spent or gone, the page shows no purchased balance any more; it was ' + num(p.previousLeft, 'usd')
            : ': fell from ' + num(p.previousLeft, 'usd') + ' to ' + num(p.left, 'usd')) +
          ' (read ' +
          fmtDate(p.asOf) +
          ')',
      });
    }
    if (p.pool === 'weekly' && p.usedPct !== null && Number.isFinite(Date.parse(p.resetsAt || ''))) {
      const resetMs = Date.parse(p.resetsAt);
      const frac = 1 - (resetMs - nowMs) / WEEK_MS;
      if (frac >= 0 && frac < BURN_ALERT_WEEK_FRACTION && p.usedPct > BURN_ALERT_USED_PCT) {
        out.push({
          type: 'pool-burning-fast',
          target: target,
          detail:
            p.label + ': ' + num(p.usedPct, 'pct') + ' used with ' + Math.round(frac * 100) + '% of its week gone',
        });
      }
    }
  });
  return out;
}

const WATCH_TYPES = [
  'reader-auth-error',
  'pool-expiring-unused',
  'pool-burning-fast',
  'api-promo-expiring',
  'api-purchased-dropped',
];

async function applyExceptions(ctx, snap, nowMs, deps) {
  const want = evaluate(snap, nowMs);
  const key = (e) => e.type + '\0' + e.target;
  const wantKeys = {};
  want.forEach((e) => (wantKeys[key(e)] = true));
  const opts = { nowMs: nowMs };
  if (deps && deps.notify !== undefined) opts.notify = deps.notify;
  const raised = [];
  for (const e of want) raised.push(await _exceptions.record(ctx, e, opts));
  const closed = [];
  _exceptions.list(ctx, { open: true }).forEach(function (o) {
    if (WATCH_TYPES.indexOf(o.type) !== -1 && !wantKeys[key(o)]) {
      const c = _exceptions.close(ctx, o.type, o.target, { nowMs: nowMs, detail: 'condition no longer holds' });
      if (c) closed.push(c);
    }
  });
  return { raised: raised, closed: closed };
}

// One scheduled pass: read everything, keep the history line, raise or close the exceptions. Never stops anything.
async function watch(ctx, deps) {
  const nowMs = nowOf(ctx, deps);
  const snap = await readPools(ctx, Object.assign({}, deps, { fresh: true }));
  await alarmBurnRisk(ctx, snap, deps);
  _odometer.update(ctx, snap.pools, nowMs);
  _odometer.annotate(ctx, snap.pools);
  _history.recordPools(ctx, snap);
  const ex = await applyExceptions(ctx, snap, nowMs, deps);
  try {
    fs.mkdirSync(path.join(ctx.configDir, 'agent'), { recursive: true });
    fs.writeFileSync(path.join(ctx.configDir, 'agent', 'pools-last.json'), JSON.stringify({ at: snap.readAt }) + '\n', {
      mode: 0o600,
    });
  } catch {
    /* the stamp is only a throttle */
  }
  return { snapshot: snap, raised: ex.raised, closed: ex.closed };
}

// The refresh daemon calls this every pass; it does the real work at most once per interval (default one hour).
async function watchIfDue(ctx, deps) {
  const every = (deps && deps.everyMs) || HOUR_MS;
  const nowMs = nowOf(ctx, deps);
  try {
    const last = Date.parse(
      JSON.parse(fs.readFileSync(path.join(ctx.configDir, 'agent', 'pools-last.json'), 'utf8')).at,
    );
    if (Number.isFinite(last) && nowMs - last < every - 60000) return null;
  } catch {
    /* never run: due */
  }
  return watch(ctx, deps);
}

// ---------------------------------------------------------------------------------------------------- burned unused
// What each Claude account's WEEKLY window left on the table when it reset: the share still unused at the last reading
// before the reset (owner, 2 Dec 2026: "otherwise every account burns its last ~10 %"). Measured only.
//
// samples: [{ at, account, used }] (usage-history.jsonl and the claude weekly rows of pools-history.jsonl).
// resets: { account: ISO of any known weekly reset } (the reset reader's cache, a reading's resetsAt). With a known
// reset the week boundaries are that time plus or minus whole weeks; without one a reset is seen as a fall of the used
// share by at least DROP_PCT points between two readings. A week with no reading in its last 7 days is not reported.
const DROP_PCT = 15;
function burnedUnused(samples, resets, opts) {
  opts = opts || {};
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  resets = resets || {};
  const by = {};
  (samples || []).forEach(function (x) {
    const ms = Date.parse(x && x.at);
    if (!x || !x.account || typeof x.used !== 'number' || !Number.isFinite(ms) || ms > nowMs) return;
    (by[x.account] = by[x.account] || []).push({ ms: ms, used: x.used });
  });
  const out = [];
  Object.keys(by)
    .sort()
    .forEach(function (account) {
      const xs = by[account].sort((a, b) => a.ms - b.ms);
      const known = Date.parse(resets[account] || '');
      const ends = [];
      if (Number.isFinite(known)) {
        // every boundary between the first reading and now
        let b = known - Math.ceil((known - xs[0].ms) / WEEK_MS) * WEEK_MS;
        if (b <= xs[0].ms) b += WEEK_MS;
        for (; b <= nowMs; b += WEEK_MS) ends.push({ ms: b, how: 'reset time' });
      } else {
        for (let i = 1; i < xs.length; i++)
          if (xs[i].used + DROP_PCT <= xs[i - 1].used) ends.push({ ms: xs[i].ms, how: 'fall in use', prev: i - 1 });
      }
      ends.forEach(function (e) {
        let last = null;
        if (e.prev !== undefined) last = xs[e.prev];
        else
          for (let i = xs.length - 1; i >= 0; i--)
            if (xs[i].ms < e.ms) {
              last = xs[i];
              break;
            }
        if (!last || e.ms - last.ms > WEEK_MS) return;
        out.push({
          account: account,
          resetAt: new Date(e.ms).toISOString(),
          resetFrom: e.how,
          used: round2(last.used),
          unused: round2(Math.max(0, 100 - last.used)),
          lastReadAt: new Date(last.ms).toISOString(),
          lastReadHoursBefore: round2((e.ms - last.ms) / HOUR_MS),
        });
      });
    });
  out.sort((a, b) => Date.parse(a.resetAt) - Date.parse(b.resetAt) || (a.account < b.account ? -1 : 1));
  if (typeof opts.weeks === 'number' && opts.weeks > 0) {
    const since = nowMs - opts.weeks * WEEK_MS;
    return out.filter((r) => Date.parse(r.resetAt) >= since);
  }
  return out;
}

// The samples and known resets on this machine: usage-history.jsonl, the claude weekly rows of pools-history.jsonl,
// the reset reader's cache and the resets seen in pools-history. Only saved accounts (deps.accounts) are kept.
async function burnedInputs(ctx, deps) {
  deps = deps || {};
  let accounts = deps.accounts;
  if (!accounts) {
    try {
      accounts = (await import('./profiles.js')).list(ctx.configDir);
    } catch {
      accounts = null;
    }
  }
  const keep = (a) => !accounts || accounts.indexOf(a) !== -1;
  const samples = [];
  const resets = {};
  (deps.usage || _history.readUsage(ctx)).forEach(function (u) {
    if (u && keep(u.account) && typeof u.sevenDay === 'number')
      samples.push({ at: u.at, account: u.account, used: u.sevenDay });
  });
  (deps.poolsHistory || _history.readPoolsHistory(ctx)).forEach(function (line) {
    ((line && line.pools) || []).forEach(function (p) {
      if (!p || p.s !== 'claude' || p.p !== 'weekly' || !keep(p.a)) return;
      if (typeof p.u === 'number') samples.push({ at: line.at, account: p.a, used: p.u });
      if (p.end && !resets[p.a]) resets[p.a] = p.end;
    });
  });
  let cache = deps.resets;
  if (!cache) {
    try {
      cache = (await import('./resetread.js')).readCache(ctx);
    } catch {
      cache = {};
    }
  }
  Object.keys(cache || {}).forEach(function (a) {
    const e = cache[a];
    const iso = e && typeof e === 'object' ? e.resetsAt : e;
    if (iso && keep(a)) resets[a] = iso;
  });
  return { samples: samples, resets: resets };
}

function renderBurned(rows) {
  if (!rows.length) return 'No weekly reset seen in the history yet.';
  const lines = ['Weekly windows that reset, with what was left unused (burned unused):'];
  rows.forEach(function (r) {
    lines.push(
      '  ' +
        r.resetAt.slice(0, 16).replace('T', ' ') +
        ' UTC  ' +
        r.account.padEnd(16) +
        ' ' +
        (num(r.unused, 'pct') + ' burned unused').padEnd(20) +
        ' (' +
        num(r.used, 'pct') +
        ' used at the last reading, ' +
        r.lastReadHoursBefore +
        ' h before the reset; by ' +
        r.resetFrom +
        ')',
    );
  });
  const per = {};
  rows.forEach(function (r) {
    (per[r.account] = per[r.account] || []).push(r.unused);
  });
  lines.push('');
  Object.keys(per)
    .sort()
    .forEach(function (a) {
      const v = per[a];
      const avg = v.reduce((x, y) => x + y, 0) / v.length;
      lines.push('  ' + a.padEnd(16) + ' ' + v.length + ' week(s), on average ' + num(avg, 'pct') + ' burned unused');
    });
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------------- cli
function parseCliArgs(args) {
  const o = { _: [] };
  const boolFlags = ['--no-expiry', '--detect', '--json', '--burn-risk'];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (boolFlags.indexOf(a) !== -1) {
      o[a.slice(2).replace(/-([a-z])/g, (m, c) => c.toUpperCase())] = true;
    } else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        const k = a.slice(2, eq).replace(/-([a-z])/g, (m, c) => c.toUpperCase());
        o[k] = a.slice(eq + 1);
      } else {
        if (i + 1 >= args.length) throw new Error('missing value for ' + a);
        o[a.slice(2).replace(/-([a-z])/g, (m, c) => c.toUpperCase())] = args[++i];
      }
    } else {
      o._.push(a);
    }
  }
  return o;
}

function readStdinCapped(stream, maxBytes) {
  // Drains the whole stream (the writer never sees a broken pipe) and keeps only its last maxBytes, where a coder's
  // quota refusal is printed.
  return new Promise(function (resolve, reject) {
    let chunks = [];
    let total = 0;
    stream.on('data', function (chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(buf);
      total += buf.length;
      if (total > 2 * maxBytes) {
        const all = Buffer.concat(chunks);
        chunks = [all.subarray(all.length - maxBytes)];
        total = maxBytes;
      }
    });
    stream.on('end', function () {
      const all = Buffer.concat(chunks);
      resolve((all.length > maxBytes ? all.subarray(all.length - maxBytes) : all).toString('utf8'));
    });
    stream.on('error', reject);
  });
}

function renderParkedText(res) {
  const keys = Object.keys(res.parked || {}).sort();
  if (!keys.length) return 'No parked pools.';
  return keys
    .map(function (k) {
      const e = res.parked[k];
      return k.padEnd(24) + ' until ' + e.until + '  (' + (e.reason || 'manual') + ', by ' + (e.by || '?') + ')';
    })
    .join('\n');
}

function usageFail(io, msg) {
  if (io && typeof io.failUsage === 'function') return io.failUsage(msg);
  if (io && typeof io.fail === 'function') io.fail(msg);
  if (io && typeof io.setExitCode === 'function') io.setExitCode(2);
  else process.exitCode = 2;
}

function warnUsable(io, msg) {
  const line = 'warning: pools usable: ' + msg;
  if (io && typeof io.warn === 'function') return io.warn(line);
  if (io && typeof io.err === 'function') return io.err(line);
  if (io && typeof io.stderr === 'function') return io.stderr(line);
  if (io && io.stderr && typeof io.stderr.write === 'function') return io.stderr.write(line + '\n');
  if (typeof process !== 'undefined' && process.stderr && typeof process.stderr.write === 'function') {
    try {
      process.stderr.write(line + '\n');
    } catch {
      /* best effort */
    }
  }
}

async function runCli(ctx, rest, io, deps) {
  rest = rest || [];
  const sub = rest[0];
  try {
    if (sub === 'usable') {
      const rawArgs = rest.slice(1);
      let jsonFlag = false;
      const pos = [];
      for (let i = 0; i < rawArgs.length; i++) {
        const a = rawArgs[i];
        if (a === '--json') {
          jsonFlag = true;
        } else if (a.startsWith('-')) {
          return usageFail(io, 'unknown flag for pools usable: ' + a);
        } else {
          pos.push(a);
        }
      }
      if (pos.length !== 1) {
        return usageFail(io, 'usage: keyflip pools usable <source>[:<account>] [--json]');
      }
      let res;
      try {
        res = checkUsable(ctx, pos[0], deps);
      } catch (e) {
        if (e && e.code === 'USAGE') return usageFail(io, e.message);
        const rawErr = e && typeof e === 'object' && e.message !== undefined ? e.message : e;
        const detail = scrubUsableText(rawErr, ctx) || 'unexpected error';
        warnUsable(io, detail);
        res = {
          target: String(pos[0] || '').trim(),
          source: null,
          account: null,
          usable: true,
          reason: 'unknown',
          opensAt: null,
        };
      }
      if (!res.usable) {
        if (io.setExitCode) io.setExitCode(1);
        else process.exitCode = 1;
      }
      if (io.JSON_MODE || jsonFlag) return io.jsonOut(res);
      if (res.usable) {
        return io.print(res.target + ': usable' + (res.reason ? ' (' + res.reason + ')' : ''));
      }
      return io.print(res.target + ': not usable — ' + res.reason);
    }
    if (sub === 'pick') return await _poolspick.runPick(ctx, rest.slice(1), io, deps);
    if (sub === 'record') {
      const f = parseCliArgs(rest.slice(1));
      if (f.console !== undefined) {
        const others = Object.keys(f).filter((k) => k !== 'console' && k !== '_');
        if (others.length || (f._ && f._.length)) throw new Error('--console takes no other flag');
        const text =
          f.console === '-'
            ? deps && deps.stdinText !== undefined
              ? deps.stdinText
              : await readStdinCapped((deps && deps.stdin) || process.stdin, DETECT_MAX_BYTES + 1)
            : fs.readFileSync(String(f.console), 'utf8');
        const result = recordConsole(ctx, text, deps);
        if (result.invalid.length) {
          if (io.setExitCode) io.setExitCode(1);
          else process.exitCode = 1;
        }
        if (io.JSON_MODE) return io.jsonOut(result);
        io.print(
          'Imported ' +
            result.applied.length +
            ' account(s)' +
            (result.skipped.length ? '; skipped: ' + result.skipped.join(', ') : ''),
        );
        result.invalid.forEach((iv) => io.print('invalid: line ' + iv.line + ': ' + iv.reason));
        return;
      }
      const rec = recordPool(ctx, f);
      if (io.JSON_MODE) return io.jsonOut({ recorded: rec });
      return io.print(
        'Recorded ' +
          rec.source +
          ' ' +
          rec.account +
          ' ' +
          rec.pool +
          ': ' +
          describe(makePool(Object.assign({ kind: 'balance' }, rec), nowOf(ctx, deps))),
      );
    }
    if (sub === 'parked') {
      const f = parseCliArgs(rest.slice(1));
      const res = await readParked(ctx, deps);
      if (f._[0] !== undefined) {
        // "is this key stopped?": its own park, its account's or its source's. Exit 1 when nothing parks it.
        const q = validatePoolKey(f._[0]);
        const found = parkedHit(res.parked, q.source, q.account, q.model);
        const out = { key: q.key, parked: !!found, by: found ? found.key : null, entry: found ? found.entry : null };
        if (!found) {
          if (io.setExitCode) io.setExitCode(1);
          else process.exitCode = 1;
        }
        if (io.JSON_MODE || f.json) return io.jsonOut(out);
        return io.print(
          found
            ? q.key +
                ' is parked by ' +
                found.key +
                ' until ' +
                found.entry.until +
                ' (' +
                (found.entry.reason || 'manual') +
                ')'
            : q.key + ' is not parked',
        );
      }
      if (io.JSON_MODE || f.json) return io.jsonOut(res);
      return io.print(renderParkedText(res));
    }
    if (sub === 'park') {
      const f = parseCliArgs(rest.slice(1));
      const key = f._[0];
      if (f.detect) {
        const nowMs = nowOf(ctx, deps);
        const parsed = validatePoolKey(key);
        validateBy(f.by);
        resolveUntil(parsed, f.until, nowMs);
        const text =
          deps && deps.stdinText !== undefined
            ? deps.stdinText
            : await readStdinCapped((deps && deps.stdin) || process.stdin, DETECT_MAX_BYTES);
        const r = await detectAndPark(ctx, { key: key, until: f.until, by: f.by, input: text }, deps);
        if (!r.matched) {
          if (io.JSON_MODE || f.json) io.jsonOut({ parked: false, matched: false, key: r.key });
          if (io.setExitCode) io.setExitCode(1);
          else process.exitCode = 1;
          return;
        }
        if (io.JSON_MODE || f.json) {
          return io.jsonOut({
            parked: true,
            matched: true,
            alreadyParked: r.alreadyParked,
            key: r.key,
            entry: r.entry,
            patternIndex: r.patternIndex,
          });
        }
        return io.print(
          (r.alreadyParked ? 'Already parked ' : 'Parked ') +
            r.key +
            ' until ' +
            r.entry.until +
            ' (' +
            (r.entry.reason || 'manual') +
            ')',
        );
      }
      const r = await parkPool(ctx, { key: key, until: f.until, reason: f.reason, by: f.by }, deps);
      if (io.JSON_MODE || f.json) return io.jsonOut({ parked: true, key: r.key, entry: r.entry });
      return io.print('Parked ' + r.key + ' until ' + r.entry.until + ' (' + r.entry.reason + ')');
    }
    if (sub === 'unpark') {
      const f = parseCliArgs(rest.slice(1));
      const r = await unparkPool(ctx, { key: f._[0], by: f.by }, deps);
      if (io.JSON_MODE || f.json) return io.jsonOut(r);
      return io.print(r.removed ? 'Unparked ' + r.key : r.key + ' was not parked');
    }
    if (sub === 'sample') {
      // keyflipd's `compute` part, once a minute
      const r = await _compute.sample(ctx, Object.assign({}, deps, { nowMs: nowOf(ctx, deps) }));
      if (io.JSON_MODE) return io.jsonOut(r);
      if (r.skipped) return io.print(r.skipped);
      return io.print(
        'mac-gpu ' +
          (r.gpuPct === null ? 'not read: ioreg gave no "Device Utilization %"' : r.gpuPct + '% busy') +
          (r.idleStarted.length ? '; idle now: ' + r.idleStarted.join(', ') : ''),
      );
    }
    if (sub === 'watch') {
      const w = await watch(ctx, deps);
      if (io.JSON_MODE)
        return io.jsonOut({
          readAt: w.snapshot.readAt,
          pools: w.snapshot.pools.length,
          raised: w.raised,
          closed: w.closed,
        });
      return io.print(
        'Read ' +
          w.snapshot.pools.length +
          ' pools; ' +
          w.raised.length +
          ' open exception(s), ' +
          w.closed.length +
          ' closed.',
      );
    }
    if (sub === 'history') {
      const f = parseCliArgs(rest.slice(1));
      const weeks = f.weeks !== undefined ? parseInt(f.weeks, 10) : undefined;
      const inp = await burnedInputs(ctx, deps);
      const rows = burnedUnused(inp.samples, inp.resets, { nowMs: nowOf(ctx, deps), weeks: weeks });
      if (io.JSON_MODE || f.json) return io.jsonOut({ burnedUnused: rows });
      return io.print(renderBurned(rows));
    }
    const fresh = rest.indexOf('--fresh') !== -1 || !!(deps && deps.fresh);
    if (rest.indexOf('--compute') !== -1) {
      const rep = await readCompute(ctx, fresh ? Object.assign({}, deps, { fresh: true }) : deps);
      if (io.JSON_MODE || rest.indexOf('--json') !== -1) return io.jsonOut(rep);
      if (rest.indexOf('--line') !== -1) return io.print(rep.line);
      const table = renderText(
        { readAt: rep.readAt, pools: rep.pools, computeIdle: rep.idle, willExpireUnused: [] },
        ctx,
      );
      const missing = rep.notSetUp.map((n) => n.source + ': ' + n.reason);
      return io.print([table].concat(missing).filter(Boolean).join('\n'));
    }
    if (rest.indexOf('--line') !== -1) return usageFail(io, '--line goes with --compute');
    const snap = await readPools(ctx, fresh ? Object.assign({}, deps, { fresh: true }) : deps);
    await alarmBurnRisk(ctx, snap, deps);
    if (rest.indexOf('--burn-risk') !== -1) {
      const f = parseCliArgs(rest);
      const rows = snap.burnRisk.map((r) => Object.assign({ line: burnRiskLine(r) }, r));
      if (io.JSON_MODE || f.json) return io.jsonOut({ schemaVersion: 1, readAt: snap.readAt, burnRisk: rows });
      return io.print(rows.length ? rows.map((r) => r.line).join('\n') : 'No pool is on course to reset unused.');
    }
    if (io.JSON_MODE) return io.jsonOut(snap);
    return io.print(renderText(snap, ctx));
  } catch (e) {
    if (e && e.code === 'USAGE') return usageFail(io, e.message);
    return io.fail(e.message);
  }
}

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const MUT_PARK = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const mcpTools = [
  {
    name: 'keyflip_pools',
    title: 'Every quota pool on the machine',
    description:
      'THE quota tool for agents (the admin keeps no quota files of its own): every pool in one reading - Claude accounts (5h/weekly/Fable), Antigravity (agy) groups and credits, Kiro credits, Codex, GitHub Copilot monthly premium requests, Command Code monthly credits and weekly/five-hour windows, keysmith gateway spend caps (Console API, failover, TokenRouter, DeepSeek), Qoder credits (no expiry), recorded API credits with exact amounts and expiry dates, and parked pools (state: "parked", parked: {since, until, reason}). A keysmith cap whose window is over or whose source is switched off has state "ended" with the reason and no left; a row that could not be read carries "reason". "allocation" says what the account is for (config pools.allocations); an account named there with no reading has a row with the reason. USED comes first, then what is left. "willExpireUnused" lists pools that end soon with a real share still unused, soonest first. Each weekly or monthly row also carries pace {elapsedPct, projectedUsePct, projectedUnusedPct, burnRisk} and "burnRisk" lists the rows on course to reset unused, soonest reset first; Rows with group "compute" are computing power: Kaggle GPU/TPU weekly hours (pools.kaggleCommand), Colab units (pools.colabCommand or a hand record), and on macOS the GPU and Neural Engine of this machine as an hourly busy share; "computeIdle" names the local ones that have been idle for pools.localIdleMinutes. Measures only; never stops or throttles anything.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: RO,
    run: async function (ctx) {
      const snap = await readPools(ctx);
      await alarmBurnRisk(ctx, snap);
      return Object.assign({}, snap, { text: renderText(snap, ctx) });
    },
  },
  {
    name: 'keyflip_pools_park',
    title: 'Park or unpark a quota pool',
    description:
      'Mark a quota pool as exhausted/parked until an ISO timestamp (default next monthly reset for copilot), or remove its parked mark (unpark: true). Writes pools/parked.json and a pool.parked/pool.reset ledger event only; never switches or modifies account logins. Requires confirm: true.',
    inputSchema: {
      type: 'object',
      properties: {
        key: {
          type: 'string',
          description:
            'Pool key: <source>, <source>:<account> (every model of that account) or <source>:<account>:<model> (that model only; the model is everything after the second ":"), e.g. "copilot", "claude:work" or "deepseek:tokenrouter-2:deepseek/deepseek-chat".',
        },
        until: {
          type: 'string',
          description:
            'ISO timestamp when the park expires (optional for copilot; required for other keys when parking).',
        },
        reason: { type: 'string', description: 'Short non-secret reason for parking.' },
        unpark: { type: 'boolean', description: 'When true, remove the parked mark instead of parking.' },
        by: { type: 'string', description: 'Actor label recorded on the park and ledger event (defaults to "mcp").' },
        confirm: { type: 'boolean', description: 'Must be true — set it only after the user has agreed.' },
      },
      required: ['key', 'confirm'],
      additionalProperties: false,
    },
    annotations: MUT_PARK,
    run: async function (ctx, args) {
      if (!args || args.confirm !== true) {
        throw new Error('confirmation required: ask the user first, then call again with confirm=true');
      }
      const key = String(args.key);
      const by = args.by ? String(args.by) : 'mcp';
      if (args.unpark === true) {
        return await unparkPool(ctx, { key: key, by: by });
      }
      return await parkPool(ctx, {
        key: key,
        until: args.until !== undefined ? String(args.until) : undefined,
        reason: args.reason !== undefined ? String(args.reason) : undefined,
        by: by,
      });
    },
  },
];

export {
  recordsPath as recordsPathForTest,
  parkedPath as parkedPathForTest,
  RECORDS_FILE,
  PARKED_FILE,
  EXPIRY_ALERT_MS,
  CONSOLE_PROMO_ALERT_MS,
  COPILOT_PARK_PATTERNS,
  COMMANDCODE_API_HOST,
  COMMANDCODE_TIMEOUT_MS,
  COMMANDCODE_CACHE_FILE,
  nextMonthlyResetIso,
  makePool,
  paceOf,
  paceCfg,
  burnRiskLine,
  alarmBurnRisk,
  READER_NAMES,
  GATEWAY_USE,
  rowKey,
  recordedKeys,
  lastRows,
  readKiro,
  readKaggle,
  readColab,
  readCompute,
  readCopilot,
  readCommandCode,
  commandCodeAuthSig,
  readAgy,
  readQoder,
  readPools,
  checkUsable,
  KNOWN_POOL_SOURCES,
  readParked,
  parkPool,
  unparkPool,
  detectAndPark,
  matchParkPattern,
  parkedHit,
  validatePoolKey,
  renderText,
  evaluate,
  applyExceptions,
  watch,
  watchIfDue,
  recordPool,
  recordConsole,
  burnedUnused,
  burnedInputs,
  renderBurned,
  runCli,
  mcpTools,
};
