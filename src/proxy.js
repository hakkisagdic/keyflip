// Command-activated failover proxy. NOT a resident daemon — it runs only after
// `keyflip proxy start` (a detached background process) and stops on
// `keyflip proxy stop`. It sits on 127.0.0.1 in front of the Anthropic API,
// routes each request to the active account/provider, and on a retryable failure
// (429/5xx/auth) BEFORE any response byte reached the client, rotates to the next
// healthy account (breaker-aware) and retries the same request. Token usage is
// recorded for `keyflip proxy stats`. Binds localhost only.
import fs from 'fs';
import path from 'path';
import http from 'http';
import https from 'https';
import * as core from './core.js';
import * as usage from './usage.js';
import * as breaker from './breaker.js';
import * as provider from './provider.js';
import * as history from './history.js';
import * as _cost from './cost.js';
import * as prices from './prices.js';
import * as proxyroutes from './proxyroutes.js';
import * as proxybody from './proxybody.js';
import * as proxycache from './proxycache.js';
import * as proxyguard from './proxyguard.js';
import * as proxystream from './proxystream.js';
import * as proxytranslate from './proxytranslate.js';
import * as virtualkeys from './virtualkeys.js';
import * as tiers from './tiers.js';
import * as _profiles from './profiles.js';
import * as _settings from './settings.js';
import * as _fsutil from './fsutil.js';
import * as _config from './config.js';
import * as ledger from './ledger.js';
import * as _pace from './pace.js';
import _child_process from 'child_process';
import { fileURLToPath } from 'url';
import { pidAlive } from './pid.js';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_PORT = 8787;
const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 3600 * 1000;
// How long an answer that a virtual key asked for is still waited for, and then read, after its client hung up.
// Long enough for a long unstreamed answer: the provider bills that one whether anybody reads it or not.
const GONE_MS = 10 * 60 * 1000;
const UNCAP_COOLDOWN_KINDS = new Set(['auth', 'billing']);
const RELEASE_PARK_KINDS = new Set(['quota', 'throttled']);
const RETRYABLE = function (s) {
  return s === 401 || s === 403 || s === 408 || s === 429 || (s >= 500 && s <= 599);
};

// Why a response should (or should not) move traffic to the next account (#3):
//   throttled         — 429 rate limit: waiting or another account both help
//   billing           — 429 billing/credit/org-disabled: another account would only MASK
//                       a payment problem, so it is surfaced to the client instead
//   model_unavailable — 400/404 model not found / unavailable: trying the same model on
//                       another account on the same provider is pointless; jump to modelChain
//   auth              — 401/403: this account needs a re-login, park it for a while
//   overloaded        — 529: Anthropic's own overload, short park
//   server            — other 5xx: short park
//   none              — everything else (never retried)
const BILLING_RE =
  /billing|credit balance|insufficient (credit|fund|balance)|payment|spend limit|account[^.]{0,40}(disabled|deactivated|suspended)|organi[sz]ation[^.]{0,40}(disabled|deactivated|suspended)|subscription[^.]{0,40}(expired|inactive|disabled)/i;
const MODEL_UNAVAILABLE_RE =
  /model[^.]{0,60}(not[_ ]found|unavailable|does not exist|not supported|deprecated)|not_found_error[^.]{0,60}model/i;
const COOLDOWN_SUFFIX = {
  billing: 'Quota',
  throttled: 'Throttled',
  overloaded: 'Overloaded',
  auth: 'Auth',
  server: 'Server',
};

function headerOf(headers, name) {
  if (!headers) return null;
  const want = name.toLowerCase();
  const key = Object.keys(headers).find(function (k) {
    return k.toLowerCase() === want;
  });
  return key ? headers[key] : null;
}

// Retry-After is either delta-seconds or an HTTP-date (RFC 7231). Unknown or
// malformed values return null so the caller falls back to the kind's TTL.
function retryAfterMs(headers, nowMs) {
  const raw = headerOf(headers, 'retry-after');
  if (raw == null) return null;
  const s = String(Array.isArray(raw) ? raw[0] : raw).trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.min(MAX_COOLDOWN_MS, Math.round(parseFloat(s) * 1000));
  const t = Date.parse(s);
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.min(MAX_COOLDOWN_MS, t - (nowMs || Date.now())));
}

function errorText(body) {
  if (body == null) return '';
  const text = Buffer.isBuffer(body) ? body.toString('utf8', 0, Math.min(body.length, 16384)) : String(body);
  try {
    const j = JSON.parse(text);
    const e = j && j.error;
    if (e) return [e.type, e.message, e.code].filter(Boolean).join(' ');
  } catch (e) {
    /* not JSON — fall through to the raw prefix */
  }
  return text.slice(0, 4096);
}

function classify(status, headers, body) {
  if (status === 429) return BILLING_RE.test(errorText(body)) ? 'billing' : 'throttled';
  if (status === 401 || status === 403) return 'auth';
  if (status === 408) return 'throttled';
  if (status === 529) return 'overloaded';
  if (status >= 500 && status <= 599) return 'server';
  if ((status === 400 || status === 404) && body != null && MODEL_UNAVAILABLE_RE.test(errorText(body))) {
    return 'model_unavailable';
  }
  return 'none';
}

function cfgOn(ctx, key) {
  try {
    return _config.get(ctx, key) === true;
  } catch {
    return false;
  }
}

function cfgInt(ctx, key) {
  try {
    return _config.get(ctx, key);
  } catch (e) {
    return 0;
  }
}

function cfgString(ctx, key) {
  try {
    return String(_config.get(ctx, key) || '');
  } catch (e) {
    return '';
  }
}

function maxParkMs(ctx, kind) {
  if (UNCAP_COOLDOWN_KINDS.has(kind)) return 0;
  const s = cfgInt(ctx, 'proxy.maxParkSeconds');
  return typeof s === 'number' && s > 0 ? s * 1000 : 0;
}

function parkLedger(ctx, info, nowMs) {
  const retryPart = typeof info.retryAfterMs === 'number' ? String(info.retryAfterMs) : 'none';
  const reason =
    'kind=' +
    info.kind +
    ' action=' +
    info.action +
    ' retryAfterMs=' +
    retryPart +
    ' parkedMs=' +
    info.parkedMs +
    (info.reason ? ' reason=' + info.reason : '');
  ledger.append(
    ctx,
    {
      kind: 'proxy.park',
      tool: 'claude',
      surface: 'proxy',
      account: info.account,
      result: info.action,
      reason: reason,
    },
    { nowMs: nowMs },
  );
}

// How long to park an account for this error kind. An upstream Retry-After that
// is LONGER than our baseline wins (it is authoritative), capped by
// proxy.maxParkSeconds (except auth/billing whose cooldown comes from config);
// a shorter one never releases an account early. 0 in config disables parking
// for that kind.
function cooldownMsFor(ctx, kind, retryAfter) {
  const suffix = COOLDOWN_SUFFIX[kind];
  if (!suffix) return 0;
  let ms = cfgInt(ctx, 'proxy.cooldown' + suffix + 'Seconds') * 1000;
  const capMs = maxParkMs(ctx, kind);
  if (retryAfter != null) {
    const effective = capMs > 0 ? Math.min(retryAfter, capMs) : retryAfter;
    if (effective > ms) ms = effective;
  }
  return Math.min(ms, MAX_COOLDOWN_MS);
}

function park(ctx, name, kind, retryAfter, nowMs) {
  const ms = cooldownMsFor(ctx, kind, retryAfter);
  if (!ms) return 0;
  const atMs = nowMs !== undefined ? nowMs : Date.now();
  const markOpts = { nowMs: atMs };
  if (typeof retryAfter === 'number' && isFinite(retryAfter) && retryAfter > 0) {
    markOpts.retryAfterMs = retryAfter;
  }
  const until = breaker.markCooldown(ctx, name, ms, kind, markOpts);
  const capMs = maxParkMs(ctx, kind);
  if (capMs > 0 && typeof retryAfter === 'number' && isFinite(retryAfter) && retryAfter > ms) {
    parkLedger(
      ctx,
      {
        account: name,
        kind: kind,
        action: 'capped',
        retryAfterMs: retryAfter,
        parkedMs: ms,
        reason: 'retry-after capped at proxy.maxParkSeconds',
      },
      atMs,
    );
  }
  return until;
}

function maxWaitMs(ctx) {
  return cfgInt(ctx, 'proxy.maxWaitSeconds') * 1000;
}

function debugEnabled(ctx, opts) {
  if (opts && opts.debugHeaders !== undefined) return !!opts.debugHeaders;
  try {
    return _config.get(ctx, 'proxy.debugHeaders') !== false;
  } catch (e) {
    return true;
  }
}

function priorityNames(ctx) {
  return cfgString(ctx, 'proxy.priority')
    .split(',')
    .map(function (s) {
      return s.trim();
    })
    .filter(Boolean);
}

function defaultSleep(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

function toBuffer(x) {
  return Buffer.isBuffer(x) ? x : Buffer.from(String(x));
}

// A 429's JSON body is small and decides failover AND cooldown, so read it
// (bounded) instead of blindly draining the stream. Returns '' on timeout.
function peekError(res, opts) {
  opts = opts || {};
  const maxBytes = opts.errorBodyMaxBytes || 16384;
  const budget = opts.errorBodyTimeoutMs || 1500;
  return new Promise(function (resolve) {
    if (!res || typeof res.on !== 'function') return resolve(Buffer.alloc(0));
    const chunks = [];
    let size = 0;
    let done = false;
    function finish() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        if (res.destroy) res.destroy();
      } catch (e) {
        /* */
      }
      resolve(Buffer.concat(chunks));
    }
    const timer = setTimeout(finish, budget);
    res.on('data', function (c) {
      if (done) return;
      if (size < maxBytes) {
        chunks.push(c);
        size += c.length;
      }
      if (size >= maxBytes) finish();
    });
    res.on('end', finish);
    res.on('error', finish);
  });
}

function drain(resp) {
  try {
    if (resp && resp.res && resp.res.resume) resp.res.resume();
  } catch (e) {
    /* */
  }
}

function metaPath(ctx) {
  return path.join(ctx.configDir, 'proxy.json');
}
function costFile(ctx) {
  return path.join(ctx.configDir, 'proxy-usage.jsonl');
}
function readMeta(ctx) {
  try {
    return JSON.parse(fs.readFileSync(metaPath(ctx), 'utf8'));
  } catch (e) {
    return null;
  }
}

// Tier eligibility filtering (#12) is on by default. `keyflip config set
// proxy.tierFilter false` disables it for a machine where the vendor's tier
// strings are wrong; unknown tiers never block anything either way.
function tierFilterEnabled(ctx) {
  try {
    return _config.get(ctx, 'proxy.tierFilter') !== false;
  } catch (e) {
    return true;
  }
}

function msOf(v) {
  if (typeof v === 'number' && isFinite(v)) return v;
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return isFinite(t) ? t : null;
  }
  return null;
}

function parseCachedReading(entry, nowMs) {
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.used === 'number' && isFinite(entry.used)) {
    const readAtMs = msOf(entry.readAt !== undefined ? entry.readAt : entry.at);
    if (readAtMs === null) return null;
    return {
      used: entry.used,
      fiveHour: typeof entry.fiveHour === 'number' && isFinite(entry.fiveHour) ? entry.fiveHour : null,
      pools: Array.isArray(entry.pools) ? entry.pools : [],
      readAtMs: readAtMs,
    };
  }
  let u = entry.usage || null;
  let readAtMs = u ? msOf(entry.readAt !== undefined ? entry.readAt : entry.at) : null;
  if (!u && entry.lastGood && typeof entry.lastGoodAt === 'number' && nowMs - entry.lastGoodAt < HOUR_MS) {
    u = entry.lastGood;
    readAtMs = entry.lastGoodAt;
  }
  if (!u || readAtMs === null) return null;
  const wins = usage.windowsOf(u);
  const wk = wins.filter(function (w) {
    return w.name === 'weekly';
  })[0];
  if (!wk) return null;
  const fh = wins.filter(function (w) {
    return w.name === '5h';
  })[0];
  return {
    used: wk.pct,
    fiveHour: fh ? fh.pct : null,
    pools: wins
      .filter(function (w) {
        return w.name.indexOf('weekly:') === 0;
      })
      .map(function (w) {
        return { pool: w.name, used: w.pct };
      }),
    readAtMs: readAtMs,
  };
}

function readingShowsRoom(reading, parkedAtMs, hardStopPct, model) {
  if (!reading || reading.used == null || reading.readAtMs == null || parkedAtMs == null) return false;
  if (reading.readAtMs <= parkedAtMs) return false;
  if (reading.used >= hardStopPct) return false;
  if (typeof reading.fiveHour === 'number' && reading.fiveHour >= hardStopPct) return false;
  if (model) {
    const overModel = (reading.pools || []).some(function (p) {
      return _pace.poolGatesModel(p.pool, model) && typeof p.used === 'number' && p.used >= hardStopPct;
    });
    if (overModel) return false;
  }
  return true;
}

// Every account that holds a credential, with its breaker state, tier and (when
// a model is given) whether that tier can serve it. Ordered per rank(); callers
// decide what to drop. opts.model turns tier filtering and model-scoped cooldowns on.
// Disabled accounts (`enabled: false`) are skipped unless `opts.includeDisabled` is true.
function candidateRows(ctx, opts) {
  opts = opts || {};
  const nowMs = opts.nowMs !== undefined ? opts.nowMs : Date.now();
  const prio = priorityNames(ctx);
  const all = breaker.readAll(ctx);
  let providerActive = false;
  try {
    providerActive = !!provider.readActive(ctx);
  } catch (e) {
    providerActive = false;
  }
  // A provider profile is an API-key endpoint, not a Claude plan: tier rules do
  // not apply, because the endpoint serves whatever its key is allowed to.
  const filterModel = opts.model && !providerActive && tierFilterEnabled(ctx) ? opts.model : null;
  const reqFamily = opts.model ? tiers.familyOf(opts.model) : null;
  const probeCfg = cfgInt(ctx, 'proxy.parkProbeMinutes');
  const probeMs = (typeof probeCfg === 'number' && probeCfg > 0 ? probeCfg : 15) * 60 * 1000;
  let cachedMap = null;
  let hardStopPct = null;
  const rows = [];
  core.listProfiles(ctx).forEach(function (e) {
    if (!opts.includeDisabled && e.enabled === false) return;
    let blob = null;
    let hasKey = providerActive;
    if (!hasKey) {
      try {
        blob = ctx.store.getProfile(e.name);
      } catch (err) {
        blob = null;
      }
      hasKey = !!blob;
    }
    if (!hasKey) return;
    let cd = breaker.cooldownOf(ctx, e.name, { nowMs: nowMs });
    if (!opts.readOnly && cd.active && RELEASE_PARK_KINDS.has(cd.kind) && cd.at !== null && nowMs - cd.at >= probeMs) {
      let rawEntry = null;
      if (typeof opts.readUsage === 'function') {
        try {
          rawEntry = opts.readUsage(e.name, ctx);
        } catch {
          rawEntry = null;
        }
      } else {
        if (cachedMap === null) cachedMap = _cost.readUsageCache(ctx);
        rawEntry = cachedMap[e.name] || null;
      }
      const reading = parseCachedReading(rawEntry, nowMs);
      if (reading) {
        if (hardStopPct === null) hardStopPct = _pace.settings(ctx, { env: opts.env }).hardStopPct;
        if (readingShowsRoom(reading, cd.at, hardStopPct, opts.model)) {
          breaker.markCooldown(ctx, e.name, 0, null, { nowMs: nowMs });
          parkLedger(
            ctx,
            {
              account: e.name,
              kind: cd.kind,
              action: 'released',
              retryAfterMs: cd.retryAfterMs,
              parkedMs: Math.max(0, nowMs - cd.at),
              reason: 'newer usage reading below stop line',
            },
            nowMs,
          );
          cd = { active: false, remainingMs: 0, until: 0, kind: null, at: null, retryAfterMs: null };
        }
      }
    }
    const mcd = reqFamily ? breaker.modelCooldownOf(ctx, e.name, reqFamily, { nowMs: nowMs }) : { active: false };
    const effectiveCoolingMs = Math.max(cd.active ? cd.remainingMs : 0, mcd.active ? mcd.remainingMs : 0);
    const effectiveKind = cd.active ? cd.kind : mcd.active ? mcd.kind : null;
    const meta = _profiles.read(ctx.configDir, e.name);
    const tier = tiers.resolve(blob, meta);
    const elig = filterModel ? tiers.allows(tier, filterModel) : null;
    rows.push({
      name: e.name,
      active: !!e.active,
      enabled: e.enabled !== false,
      broken: breaker.state(ctx, e.name, { nowMs: nowMs }) === 'open',
      coolingMs: effectiveCoolingMs,
      cooldownKind: effectiveKind,
      lastUsedAt: (all[e.name] && all[e.name].lastUsedAt) || 0,
      priority: prio.indexOf(e.name),
      tier: tier,
      eligible: elig ? elig.allowed : true,
      ineligibleReason: elig && !elig.allowed ? elig.reason : null,
    });
  });
  return rows;
}

function rankRows(a, b) {
  // A configured priority list wins over "active": if the user names an order,
  // that IS the order. Unlisted accounts fall back to active-first, then LRU.
  const pa = a.priority === -1 ? Number.MAX_SAFE_INTEGER : a.priority;
  const pb = b.priority === -1 ? Number.MAX_SAFE_INTEGER : b.priority;
  if (pa !== pb) return pa - pb;
  if (a.active !== b.active) return a.active ? -1 : 1;
  if (a.lastUsedAt !== b.lastUsedAt) return a.lastUsedAt - b.lastUsedAt;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

// Ordered accounts to try. Deterministic (#9): the ACTIVE account first, then
// `proxy.priority` names in listed order, then least-recently-used, then name.
// An account that is breaker-open, inside a cooldown, or whose plan cannot serve
// `opts.model` is skipped; if every account is parked, the one that frees up
// soonest comes back with `waitMs` so the request can wait it out.
function candidates(ctx, opts) {
  opts = opts || {};
  const rows = candidateRows(ctx, opts);
  const eligible = rows.filter(function (r) {
    return r.eligible !== false;
  });
  const usable = eligible.filter(function (r) {
    return !r.broken && !r.coolingMs;
  });
  usable.sort(rankRows);
  if (usable.length) return usable;
  // Everything parked: offer the soonest-expiring cooldown, with the wait hint.
  const soonest = eligible
    .filter(function (r) {
      return !r.broken;
    })
    .sort(function (a, b) {
      return a.coolingMs - b.coolingMs || rankRows(a, b);
    })[0];
  if (soonest) {
    soonest.waitMs = soonest.coolingMs;
    return [soonest];
  }
  // Every account breaker-open: the configured/active one is still the only
  // sensible last resort (breaker half-open recovery will re-admit it soon).
  const active = eligible.filter(function (r) {
    return r.active;
  })[0];
  return active ? [active] : [];
}

// Accounts a model is excluded from (#12), with the reason. Empty when tier
// filtering is off, no model was given, or every account is eligible.
function tierBlocked(ctx, opts) {
  opts = opts || {};
  return candidateRows(ctx, Object.assign({}, opts, { readOnly: true }))
    .filter(function (r) {
      return r.eligible === false;
    })
    .map(function (r) {
      return { name: r.name, tier: r.tier.id, label: r.tier.label, reason: r.ineligibleReason };
    });
}

// The auth header + upstream base for a given account name. Uses the active
// provider's endpoint/key when one is set; otherwise the account's OAuth token.
function upstreamFor(ctx, name) {
  const active = provider.readActive(ctx);
  if (active) {
    const meta = provider.read(ctx, active.name);
    let key = null;
    try {
      key = ctx.store.getProfile('provider__' + active.name);
    } catch (e) {
      key = null;
    }
    return {
      base: meta.baseUrl.replace(/\/$/, ''),
      authKey: meta.authScheme === 'api-key' ? 'x-api-key' : 'authorization',
      authVal: meta.authScheme === 'api-key' ? key : 'Bearer ' + key,
      // A Claude login's own token saved as a provider key is still a subscription.
      subscription: /^sk-ant-o[a-z]t/.test(String(key || '')),
      compat: meta.compat === 'openai' ? 'openai' : 'anthropic',
    };
  }
  let token = null;
  try {
    token = usage.accessTokenOf(ctx.store.getProfile(name) || '');
  } catch (e) {
    token = null;
  }
  return {
    base: 'https://api.anthropic.com',
    authKey: 'authorization',
    authVal: token ? 'Bearer ' + token : null,
    subscription: true,
  };
}

// The counter with the HIGHEST value for a quoted numeric field. Counts only
// grow across SSE chunks (message_start -> message_delta), so the max is the
// final value and a re-sent partial never undercounts. The leading quote means
// "input_tokens" cannot be matched inside "cache_read_input_tokens".
function maxInt(text, field) {
  const re = new RegExp('"' + field + '"\\s*:\\s*(\\d+)', 'g');
  let best = null,
    m;
  while ((m = re.exec(text))) {
    const n = parseInt(m[1], 10);
    if (best === null || n > best) best = n;
  }
  return best;
}

// Best-effort token accounting from a (possibly SSE) response buffer. Returns
// { model, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens,
//   cacheCreation1hTokens, fast } -- cacheCreationTokens is the 5-MINUTE share
// (a 1h write is reported separately so the two are never double-counted) and
// fast is true when the response says so or the served id ends in -fast.
function extractUsage(buf) {
  const text = buf.toString('utf8');
  let model = null,
    speed = null;
  try {
    const j = JSON.parse(text);
    const msg = j && j.message && typeof j.message === 'object' ? j.message : j;
    if (msg) {
      if (typeof msg.model === 'string') model = msg.model;
      if (msg.usage && typeof msg.usage.speed === 'string') speed = msg.usage.speed;
    }
  } catch (e) {
    /* not plain JSON (SSE stream), the regex scan below covers it */
  }
  if (!model) {
    const mm = /"model"\s*:\s*"([^"]{1,120})"/.exec(text);
    if (mm) model = mm[1];
  }
  if (!speed) {
    const sm = /"speed"\s*:\s*"([a-z]{1,20})"/.exec(text);
    if (sm) speed = sm[1];
  }
  const writeTotal = maxInt(text, 'cache_creation_input_tokens');
  const e1 = maxInt(text, 'ephemeral_1h_input_tokens');
  const write1h = writeTotal === null ? e1 : Math.min(writeTotal, e1 === null ? 0 : e1);
  const write5m =
    writeTotal === null ? maxInt(text, 'ephemeral_5m_input_tokens') : Math.max(0, writeTotal - (write1h || 0));
  return {
    model: model,
    inputTokens: maxInt(text, 'input_tokens'),
    outputTokens: maxInt(text, 'output_tokens'),
    cacheReadTokens: maxInt(text, 'cache_read_input_tokens'),
    cacheCreationTokens: write5m,
    cacheCreation1hTokens: write1h,
    fast: speed === 'fast' || (!!model && /-fast$/.test(model)),
  };
}

// Append one metered request to the cost log. costUSD is computed HERE, at the
// per-request level, so the 200K long-context premium and fast mode are priced
// on the request that incurred them (see cost.costBreakdown).
function recordCost(ctx, account, u, vkeyId) {
  if (!u) return 0;
  const b = _cost.costBreakdown({
    model: u.model,
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    cacheReadTokens: u.cacheReadTokens,
    cacheCreationTokens: u.cacheCreationTokens,
    cacheCreation1hTokens: u.cacheCreation1hTokens,
    fast: u.fast === true,
    prices: prices.overlay(ctx),
  });
  try {
    fs.appendFileSync(
      costFile(ctx),
      JSON.stringify({
        at: ctx.now(),
        account: account,
        model: u.model,
        inputTokens: u.inputTokens,
        outputTokens: u.outputTokens,
        cacheReadTokens: u.cacheReadTokens,
        cacheCreationTokens: u.cacheCreationTokens,
        cacheCreation1hTokens: u.cacheCreation1hTokens,
        fast: u.fast === true,
        longContext: b.longContext.applied,
        costUSD: b.totalUSD,
        vkey: vkeyId || undefined,
      }) + '\n',
      { mode: 0o600 },
    );
  } catch (e) {
    /* */
  }
  return b.totalUSD;
}

// Has this path no `..` segment, however it is written? Each segment is decoded by itself, so one stray % cannot
// hide an encoded `..` in another.
function staysBelow(where) {
  try {
    return where.split(/[/\\]/).every(function (segment) {
      return decodeURIComponent(segment).split(/[/\\]/).indexOf('..') === -1;
    });
  } catch {
    return false; // not valid percent-encoding: what the provider makes of it is unknown
  }
}

// The path of a request is joined to the provider's base URL, and the provider's key goes wherever that leads. A
// raw target such as `munity://v1/messages` would turn api.anthropic.com into api.anthropic.community, and a `..`
// segment would climb out of a base URL that has a path. So only a plain absolute path is taken.
function safeTarget(target) {
  const t = String(target == null ? '' : target);
  // eslint-disable-next-line no-control-regex
  if (!/^\/(?![/\\])[^\x00-\x20\x7f]*$/.test(t)) return false;
  return staysBelow(t.split(/[?#]/)[0]);
}

const TARGET_REFUSAL = {
  status: 400,
  type: 'invalid_request_error',
  message:
    'the request target must be a plain, correctly encoded path that starts with one slash, such as /v1/messages',
};

// The only place an upstream URL is made. safeTarget() has already looked at the path; this holds even when a
// caller forgets to ask it: the finished URL keeps the base's origin and lies below the base's path.
function upstreamUrl(base, reqPath) {
  const home = new URL(base);
  const u = new URL(base + reqPath);
  if (u.origin !== home.origin || u.username !== home.username || u.password !== home.password)
    throw new Error('the request path leads away from the configured provider');
  const root = home.pathname.replace(/\/$/, '');
  const rest = u.pathname.slice(root.length);
  if (u.pathname.indexOf(root) !== 0 || !/^(?:\/|$)/.test(rest) || !staysBelow(rest))
    throw new Error('the request path leads out of the configured base URL');
  return u;
}

// Real upstream forwarder (https). Returns a promise of { status, headers, res }
// where res is the IncomingMessage stream (not yet consumed).
function httpForward(up, reqInfo, how) {
  return new Promise(function (resolve, reject) {
    const u = upstreamUrl(up.base, reqInfo.path);
    const headers = proxybody.framed(reqInfo.headers, reqInfo.body);
    delete headers['authorization'];
    delete headers['x-api-key'];
    delete headers['host'];
    if (up.authVal) headers[up.authKey] = up.authVal;
    if (up.authKey === 'authorization' && up.compat !== 'openai')
      headers['anthropic-beta'] =
        (headers['anthropic-beta'] ? headers['anthropic-beta'] + ',' : '') + 'oauth-2025-04-20';
    const lib = u.protocol === 'http:' ? http : https;
    const r = lib.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: reqInfo.method,
        headers: headers,
        signal: how && how.signal,
      },
      function (res) {
        resolve({ status: res.statusCode, headers: res.headers, res: res });
      },
    );
    r.on('error', reject);
    if (reqInfo.body && reqInfo.body.length) r.write(reqInfo.body);
    r.end();
  });
}

// Whether the client is still there -> { gone, onGone(fn) }. Watched from the first moment, because a client can
// hang up long before there is an answer, and a 'close' that nobody listened to does not come again.
function watchClient(clientRes) {
  const waiting = [];
  const watch = {
    gone: !!clientRes.destroyed,
    onGone: function (fn) {
      if (watch.gone) fn();
      else waiting.push(fn);
    },
  };
  if (typeof clientRes.on === 'function')
    clientRes.on('close', function () {
      watch.gone = true;
      waiting.splice(0).forEach(function (fn) {
        fn();
      });
    });
  return watch;
}

function destroyQuietly(stream) {
  try {
    if (stream) stream.destroy();
  } catch {
    /* already gone */
  }
}

// forward() for a request with a virtual key. When its client hangs up, the provider still works on the answer
// and bills it, so it is still waited for, but not for ever: null after `ms` more.
function forwardWhileBilled(forward, up, outgoing, watch, ms) {
  const stop = new AbortController();
  return new Promise(function (resolve, reject) {
    let timer = null;
    let over = false;
    function finish(then, value) {
      clearTimeout(timer);
      if (over) return destroyQuietly(value && value.res);
      over = true;
      then(value);
    }
    watch.onGone(function () {
      if (over) return;
      timer = setTimeout(function () {
        finish(resolve, null);
        stop.abort();
      }, ms);
    });
    Promise.resolve(forward(up, outgoing, { signal: stop.signal })).then(
      function (resp) {
        finish(resolve, resp);
      },
      function (e) {
        finish(reject, e);
      },
    );
  });
}

// Book what a request reserved, when its real cost will never be known.
function bookReservation(ctx, acct, grant, model) {
  const tag = grant.tag;
  if (tag.free) return grant.settle();
  const u = { model: model || tag.model, inputTokens: tag.inputTokens, outputTokens: tag.outputTokens, fast: tag.fast };
  const usd = Math.max(recordCost(ctx, acct, u, grant.id), grant.estimateUsd);
  grant.settle({ usd: usd, model: u.model, estimated: true });
}

// Only printable ASCII is legal in a header value; a rule's name is user text.
function headerSafe(s) {
  return String(s).replace(/[^\x20-\x7e]/g, '-');
}

// An answer the proxy gives by itself instead of asking an upstream, in the API's own error shape.
function refuse(clientRes, refusal, protocol) {
  const error = { type: refusal.type, message: 'keyflip proxy: ' + refusal.message };
  const body = JSON.stringify(
    protocol ? proxytranslate.openaiError(refusal.status, error) : { type: 'error', error: error },
  );
  clientRes.writeHead(refusal.status, Object.assign({ 'content-type': 'application/json' }, refusal.headers));
  clientRes.end(body);
  return { status: refusal.status, error: refusal.type, route: refusal.message };
}

// A Claude subscription login serves Claude Code and nothing else. Handing it out as an API, which is what a
// virtual key or an OpenAI-style client would do with it, breaks the subscription's terms (TODO.md rules that
// bridge out), so such a request needs a provider with its own API key or a local one.
const SUBSCRIPTION_REFUSAL = {
  status: 403,
  type: 'permission_error',
  message:
    'virtual keys and OpenAI-style requests are not sent through a Claude subscription login; ' +
    'choose an API-key or local provider first: keyflip provider use <name>',
};

// How a request has to be translated for the provider in use (FAB-3374, `proxy.translate`), decided once for
// the whole request -> { info, client, compat, plan } or { refusal }.
//   client  the OpenAI API the client speaks, null for Anthropic's
//   plan    what the answer needs on its way back; null when it passes as it is
function translateRequest(ctx, reqInfo, client) {
  const same = { info: reqInfo, client: client, compat: null, plan: null };
  if (!cfgOn(ctx, 'proxy.translate')) return same;
  let up;
  try {
    up = upstreamFor(ctx, '');
  } catch {
    return same;
  }
  if (up.subscription) return client ? { refusal: SUBSCRIPTION_REFUSAL } : same;
  same.compat = up.compat;
  if (client && up.compat === 'openai') return same;
  const where = proxytranslate.plainPath(reqInfo.path);
  const create = reqInfo.method === 'POST' && /^\/v1\/(chat\/completions|responses)$/.test(where);
  if (!client || !create) {
    if (!client && !(up.compat === 'openai' && where.indexOf('/v1/messages') === 0)) return same;
    if (!client && where === '/v1/messages') return Object.assign(same, { plan: { from: 'openai' } });
    return {
      refusal: { status: 404, type: 'not_found_error', message: where + ' cannot be translated for this provider' },
    };
  }
  const plain = proxybody.decode(reqInfo.headers || {}, reqInfo.body);
  let t;
  try {
    t = proxytranslate.requestToAnthropic(client, plain.error ? null : proxybody.jsonOf(plain.body));
  } catch (e) {
    if (!(e instanceof proxytranslate.Unsupported)) throw e;
    return { refusal: { status: 400, type: 'invalid_request_error', message: e.message } };
  }
  const headers = proxybody.without(plain.headers, ['anthropic-version', 'openai-beta', 'openai-organization']);
  headers['anthropic-version'] = '2023-06-01';
  headers['content-type'] = 'application/json';
  return Object.assign(same, {
    info: Object.assign({}, reqInfo, {
      path: '/v1/messages',
      headers: headers,
      body: Buffer.from(JSON.stringify(t.body)),
    }),
    plan: { from: 'anthropic', includeUsage: t.includeUsage, dropped: t.dropped },
  });
}

// The request in the words of an OpenAI-style provider, at the moment it is sent: everything before this
// (guard, routing, model chain) worked on Anthropic's format. `plan` learns what was left out.
function forOpenai(up, info, plan) {
  // A base URL with a path of its own already ends in the API's root (http://127.0.0.1:11434/v1).
  const base = new URL(up.base);
  const rooted = base.pathname !== '/' && base.pathname !== '';
  let wanted = info.path;
  let body = info.body;
  if (plan) {
    const t = proxytranslate.requestToChat(proxybody.jsonOf(body), { openaiHost: base.hostname === 'api.openai.com' });
    plan.dropped = t.dropped;
    body = Buffer.from(JSON.stringify(t.body));
    wanted = '/v1/chat/completions';
  }
  return Object.assign({}, info, {
    path: rooted ? wanted.replace(/^\/v1(?=\/)/, '') : wanted,
    headers: proxybody.without(info.headers, ['anthropic-version', 'anthropic-beta']),
    body: body,
  });
}

// The virtual key of a request (FAB-3370) -> { grant } (null when it carries none) or { refusal }.
function virtualKeyOf(ctx, reqInfo, nowMs) {
  const secret = virtualkeys.secretFrom(reqInfo.headers);
  const required = heldSetting(ctx, 'proxy.requireVirtualKey') === true;
  if (!secret) {
    if (!required) return { grant: null };
    return {
      refusal: {
        status: 401,
        type: 'authentication_error',
        message: 'proxy.requireVirtualKey is on: send a key made with `keyflip budget key create`',
      },
    };
  }
  const grant = virtualkeys.admit(ctx, secret, Object.assign({ nowMs: nowMs }, priceOf(ctx, reqInfo)));
  return grant.refusal ? grant : { grant: grant };
}

// The most a request can cost as it stands -> { tag, estimateUsd }. A model without a known price counts at
// cost.js's default for one.
function priceOf(ctx, reqInfo) {
  const tag = virtualkeys.priceTag(reqInfo);
  const estimateUsd = _cost.costBreakdown({
    model: tag.model,
    inputTokens: tag.cacheWrite ? 0 : tag.inputTokens,
    cacheCreationTokens: tag.cacheWrite === '5m' ? tag.inputTokens : 0,
    cacheCreation1hTokens: tag.cacheWrite === '1h' ? tag.inputTokens : 0,
    outputTokens: tag.outputTokens,
    fast: tag.fast || undefined, // the model's own name can say it too
    prices: prices.overlay(ctx),
  }).totalUSD;
  return { tag: tag, estimateUsd: estimateUsd };
}

// A rule, a transform or the model chain may send another model or another output limit than the one that was
// reserved for. Called before such a request is sent -> null, or { refusal } when its price does not fit the cap.
function reserveChanged(ctx, grant, info, nowMs) {
  if (!grant || grant.tag.free) return null;
  const price = priceOf(ctx, info);
  const other = price.tag.model !== grant.tag.model;
  const why = other ? ', at the price of ' + price.tag.model + ', where the proxy routes send it' : '';
  return grant.raise(Object.assign({ nowMs: nowMs, why: why }, price));
}

// A protective setting. A config.json that is broken for a moment (a hand edit) reads as all defaults, which
// would switch the protection off without a word: then the last value this proxy saw stays in force. A proxy
// that never saw a good one cannot know whether it has to protect anything, so it answers nothing until the
// file is repaired. A missing file is not broken: it means the defaults.
const lastSeen = new Map();
class SettingsUnreadable extends Error {}
function heldSetting(ctx, key) {
  const slot = ctx.configDir + '\n' + key;
  let stored;
  try {
    stored = _fsutil.readJsonForWrite(path.join(ctx.configDir, 'config.json'));
  } catch {
    stored = null;
  }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    if (!lastSeen.has(slot)) throw new SettingsUnreadable();
    return lastSeen.get(slot);
  }
  const value = _config.get(ctx, key);
  lastSeen.set(slot, value);
  return value;
}

const SETTINGS_REFUSAL = {
  status: 503,
  type: 'api_error',
  message:
    "keyflip's config.json cannot be read, so it is unknown whether the outbound guard or a virtual key is " +
    'required; repair or remove the file, then send the request again',
};

// The outbound guard (FAB-3371), after the user's own transforms and before any account is chosen, so every
// retry, failover and model-chain step sends the same checked body. Returns { info, note } or { refusal }.
function guardRequest(ctx, info, nowMs) {
  const mode = heldSetting(ctx, 'proxy.guard');
  if (mode === 'off') return { info: info, note: null };
  const res = proxyguard.inspect(ctx, {
    mode: mode,
    path: info.path,
    headers: info.headers,
    body: info.body,
    categories: proxyguard.parseCategories(heldSetting(ctx, 'proxy.guardCategories')),
  });
  const what = proxyguard.summary(res);
  if (res.total || res.unreadable) {
    const did = res.action === 'block' ? 'blocked' : mode === 'mask' ? 'masked' : 'reported';
    ledger.append(ctx, { kind: 'proxy.guard', surface: 'proxy', result: did, reason: what }, { nowMs: nowMs });
  }
  if (res.action === 'block') {
    return {
      refusal: {
        status: 400,
        type: 'invalid_request_error',
        message: 'the outbound guard (proxy.guard=' + mode + ') stopped this request: ' + what,
        headers: { 'x-keyflip-guard': headerSafe('block; ' + what) },
      },
    };
  }
  return {
    info: Object.assign({}, info, { headers: res.headers, body: res.body }),
    note: res.total || res.unreadable ? mode + '; ' + what : null,
  };
}

// Move the preferred account to the front, keeping every other relative order.
// A name that is not usable right now (cooling/breaker-open) changes nothing.
function prefer(list, name) {
  if (!name) return list;
  const idx = list.findIndex(function (r) {
    return r.name === name;
  });
  if (idx <= 0) return list;
  const out = list.slice();
  out.unshift(out.splice(idx, 1)[0]);
  return out;
}

// The next model to degrade to for `model-chain`: the first chain entry that is
// not the model already in use. An unlisted current model starts at chain[0].
function nextChainModel(chain, current) {
  for (let i = 0; i < chain.length; i++) {
    if (chain[i] !== current) return chain[i];
  }
  return null;
}

// Core request handler. opts.forward(up, reqInfo) -> { status, headers, res }
// (res is a readable stream) OR { status, headers, body:Buffer } for tests.
// opts.sleep(ms) is injectable so a Retry-After wait is testable without real time.
// Routing (proxy-routes.json) is decided up front from the ORIGINAL request
// (facts/sticky), then a transformed copy is what actually goes upstream.
async function handleRequest(ctx, reqInfo, clientRes, opts) {
  if (!safeTarget(reqInfo.path)) return refuse(clientRes, TARGET_REFUSAL, null);
  const client = proxytranslate.protocolOf(reqInfo.path);
  const watch = watchClient(clientRes);
  try {
    return await admitAndDispatch(ctx, reqInfo, clientRes, opts || {}, { client: client, watch: watch });
  } catch (e) {
    // Only thrown before anything was sent or answered.
    if (e instanceof SettingsUnreadable) return refuse(clientRes, SETTINGS_REFUSAL, client);
    throw e;
  }
}

async function admitAndDispatch(ctx, reqInfo, clientRes, opts, who) {
  const vk = virtualKeyOf(ctx, reqInfo, (opts.now || Date.now)());
  if (vk.refusal) return refuse(clientRes, vk.refusal, who.client);
  if (!vk.grant) return dispatch(ctx, reqInfo, clientRes, opts, who);
  // What the key spent is read from the answer, so the answer has to be readable. The key itself stops here.
  const info = Object.assign({}, reqInfo, {
    headers: Object.assign(proxybody.without(reqInfo.headers, ['authorization', 'x-api-key', 'accept-encoding']), {
      'accept-encoding': 'identity',
    }),
  });
  let answered = false;
  try {
    const out = await dispatch(ctx, info, clientRes, opts, Object.assign({ grant: vk.grant }, who));
    answered = !!out.account;
    return out;
  } finally {
    if (!answered) vk.grant.settle(); // refused or failed: nothing was spent
  }
}

// The cache entry this request would use (FAB-3372), or null. Only a request that goes to a provider with its
// own key takes part: a subscription login is never a source of answers for anyone else.
function cachePlanOf(ctx, req, acct, grant) {
  if (!cfgOn(ctx, 'proxy.cache')) return null; // asked first: the next line reads the credential store
  const up = upstreamFor(ctx, acct);
  if (up.subscription) return null;
  const active = provider.readActive(ctx);
  return proxycache.plan(ctx, {
    method: req.method,
    path: req.path,
    headers: req.headers,
    body: req.body,
    provider: active && active.name,
    base: up.base,
    vkeyId: grant && grant.id,
  });
}

// Answer from the cache in the client's own format.
function serveCached(ctx, clientRes, cached, hit, info) {
  const answer = proxytranslate.createAnswer({
    from: 'anthropic',
    client: info.client,
    inStream: false,
    outStream: cached.stream,
    includeUsage: !!(info.plan && info.plan.includeUsage),
    created: Math.floor(info.nowMs / 1000),
  });
  answer.push(Buffer.from(JSON.stringify(hit.message)));
  const headers = { 'content-type': cached.stream ? 'text/event-stream; charset=utf-8' : 'application/json' };
  if (info.debug) {
    headers['x-keyflip-cache'] = 'hit; age=' + Math.round((hit.ageMs || 0) / 1000);
    if (info.guard) headers['x-keyflip-guard'] = headerSafe(info.guard);
  }
  clientRes.writeHead(200, headers);
  clientRes.end(answer.end());
  proxycache.recordHit(ctx, cached, hit.message, info.nowMs);
  return { status: 200, cached: true, model: cached.model, route: 'answer cache' };
}

// The request on its way to an account. who = { client, grant, watch }: the OpenAI API its client speaks, if any,
// its virtual key, if any, and whether the client is still there.
async function dispatch(ctx, original, clientRes, opts, who) {
  const grant = who.grant || null;
  const goneMs = opts.goneMs || GONE_MS;
  const way = translateRequest(ctx, original, who.client);
  if (way.refusal) return refuse(clientRes, way.refusal, who.client);
  const plan = way.plan;
  const reqInfo = way.info;
  const forward = opts.forward || httpForward;
  const sleep = opts.sleep || defaultSleep;
  const clock = opts.now || Date.now;
  const debug = debugEnabled(ctx, opts);

  // Declarative routing (#4–#8, #19): rules / sticky / custom hook pick the
  // account to try FIRST, and may rewrite the model. The usable set decides
  // what a rule or hook is allowed to name — a cooldown is never overridden.
  const live = proxyroutes.load(ctx);
  const routes = live.routes;
  const userKey = proxyroutes.userKeyOf(reqInfo);
  const facts = {
    model: proxyroutes.modelOf(reqInfo.body),
    path: original.path, // a routing rule names the path the client asked for
    tokens: proxyroutes.estimateTokens(reqInfo.body),
    headers: reqInfo.headers || {},
    user: userKey,
  };
  const routed = proxyroutes.applyTransforms(reqInfo, routes);
  const guarded = guardRequest(ctx, routed.info, clock());
  if (guarded.refusal) return refuse(clientRes, guarded.refusal, who.client);
  let upstreamReq = guarded.info;

  const list = candidates(ctx, {
    nowMs: clock(),
    model: facts.model,
    readUsage: opts.readUsage,
    env: opts.env,
  });
  if (!list.length) {
    // Distinguish "every plan refuses this model" from "nothing available".
    const blocked = tierBlocked(ctx, { nowMs: clock(), model: facts.model });
    const msg = blocked.length
      ? 'no account can serve ' +
        facts.model +
        ' (tier: ' +
        blocked
          .map(function (b) {
            return b.name + ' ' + b.label;
          })
          .join(', ') +
        ')'
      : 'no usable account';
    clientRes.writeHead(503);
    clientRes.end('keyflip proxy: ' + msg);
    return { status: 503, route: msg };
  }
  const usable = list.map(function (r) {
    return r.name;
  });
  const decision = await proxyroutes.decide(routes, facts, {
    accounts: usable,
    nowMs: clock(),
    skipHook: opts.skipHook === true,
    hook: opts.hook,
  });
  if (decision.model) {
    const rewritten = proxyroutes.withModel(upstreamReq.body, decision.model);
    if (rewritten) upstreamReq = Object.assign({}, upstreamReq, { body: rewritten });
  }
  let currentModel = proxyroutes.modelOf(upstreamReq.body) || facts.model;
  const order = prefer(list, decision.account);
  const fallback = routes.fallback;
  const apiClient = !!grant || !!who.client;
  if (apiClient && upstreamFor(ctx, order[0].name).subscription)
    return refuse(clientRes, SUBSCRIPTION_REFUSAL, who.client);
  const cached = cachePlanOf(ctx, upstreamReq, order[0].name, grant);
  const hit = cached && proxycache.lookup(ctx, cached, clock());
  if (hit)
    return serveCached(ctx, clientRes, cached, hit, {
      client: who.client,
      plan: plan,
      debug: debug,
      guard: guarded.note,
      nowMs: clock(),
    });
  const over = upstreamReq.body === original.body ? null : reserveChanged(ctx, grant, upstreamReq, clock());
  if (over) {
    grant.settle(); // now, so that its share is free for the requests that arrived with it
    return refuse(clientRes, over.refusal, who.client);
  }
  if (plan) {
    const wanted = proxybody.jsonOf(upstreamReq.body);
    plan.client = who.client;
    plan.outStream = !!wanted && wanted.stream === true;
    plan.inputEstimate = facts.tokens;
  }
  if (plan || cached) {
    // The answer is read on its way through, so it must not come compressed.
    upstreamReq = Object.assign({}, upstreamReq, {
      headers: Object.assign(proxybody.without(upstreamReq.headers, ['accept-encoding']), {
        'accept-encoding': 'identity',
      }),
    });
  }
  function remember(acct) {
    if (!routes.sticky.enabled || !userKey) return;
    proxyroutes.stickySet(userKey, acct, routes.sticky.ttlSeconds * 1000, clock());
  }
  // All accounts parked but one frees up inside the wait budget: wait it out.
  const waitCap = maxWaitMs(ctx);
  if (order[0].waitMs && order[0].waitMs <= waitCap) await sleep(order[0].waitMs);
  let lastErr = null;
  const failed = [];
  let attempts = 0;
  for (let i = 0; i < order.length; i++) {
    const acct = order[i].name;
    const up = upstreamFor(ctx, acct);
    // Asked again for every account: the active provider can be switched off while a request waits.
    if (apiClient && up.subscription) return refuse(clientRes, SUBSCRIPTION_REFUSAL, who.client);
    if (way.compat && up.compat !== way.compat) {
      const changed = {
        status: 503,
        type: 'api_error',
        message: 'the active provider changed; send the request again',
      };
      return refuse(clientRes, changed, who.client);
    }
    // For the same reason an answer is only kept when it came from where the cache entry says.
    const keep = cached && up.base === cached.base && !up.subscription ? cached : null;
    if (!up.authVal) {
      lastErr = 'no credential for ' + acct;
      continue;
    }
    // Per-account budget for retries that keep the SAME model (one Retry-After
    // wait, plus the model-chain descents); each is otherwise uncounted.
    for (let sameRetry = 0; ;) {
      // Nobody is left to read another answer, and this key would pay for it.
      if (grant && who.watch.gone) return { status: 499, error: 'the client hung up', attempts: attempts };
      attempts++;
      let resp;
      let outgoing = upstreamReq;
      if (way.compat === 'openai') {
        try {
          outgoing = forOpenai(up, upstreamReq, plan);
        } catch (e) {
          if (!(e instanceof proxytranslate.Unsupported)) throw e;
          return refuse(clientRes, { status: 400, type: 'invalid_request_error', message: e.message }, who.client);
        }
      }
      try {
        resp = grant ? await forwardWhileBilled(forward, up, outgoing, who.watch, goneMs) : await forward(up, outgoing);
      } catch (e) {
        const atMs = clock();
        breaker.recordFailure(ctx, acct, { nowMs: atMs });
        park(ctx, acct, 'server', null, atMs);
        lastErr = (e && e.message) || 'network';
        failed.push(acct);
        break;
      }
      if (!resp) {
        bookReservation(ctx, acct, grant, currentModel);
        return { status: 499, error: 'the client hung up', account: acct, attempts: attempts };
      }
      let body = resp.body != null ? toBuffer(resp.body) : null;
      const peeked =
        body == null &&
        (resp.status === 429 || resp.status === 400 || resp.status === 404) &&
        resp.res &&
        typeof resp.res.on === 'function';
      if (peeked) body = await peekError(resp.res, opts);
      const kind = classify(resp.status, resp.headers, body);
      const retryAfter = retryAfterMs(resp.headers, clock());
      const canFailover = fallback !== 'off' && i < order.length - 1;
      // #2: a SHORT authoritative Retry-After is cheaper to wait out than to
      // spend another account's quota on — retry the SAME account once.
      if (
        fallback !== 'off' &&
        kind === 'throttled' &&
        retryAfter != null &&
        retryAfter <= waitCap &&
        sameRetry === 0
      ) {
        drain(resp);
        sameRetry++;
        await sleep(retryAfter);
        continue;
      }
      // #3: billing / credit / org-disabled is NOT a rate limit — failing over
      // would only hide a payment problem behind another account's quota.
      if (kind === 'billing') {
        const atMs = clock();
        breaker.recordFailure(ctx, acct, { nowMs: atMs });
        park(ctx, acct, kind, retryAfter, atMs);
        return commit(ctx, resp, clientRes, {
          acct: acct,
          attempts: attempts,
          failed: failed,
          kind: kind,
          debug: debug,
          bodyOverride: peeked ? body : null,
          model: currentModel,
          route: decision.reason,
          guard: guarded.note,
          grant: grant,
          plan: plan,
          cached: keep,
          watch: who.watch,
          goneMs: goneMs,
          nowMs: atMs,
        });
      }
      // Traycer per-problem routing (`model_unavailable`) + `model-chain`:
      // When the model itself is unavailable (`kind === 'model_unavailable'`), trying
      // another account on the same provider with the same broken model is futile —
      // jump straight to `routes.modelChain` if configured, or fail fast without
      // blaming the account's breaker.
      if (
        fallback !== 'off' &&
        sameRetry === 0 &&
        (kind === 'model_unavailable' ||
          (fallback === 'model-chain' && RETRYABLE(resp.status) && kind !== 'auth' && kind !== 'billing'))
      ) {
        const next = nextChainModel(routes.modelChain, currentModel);
        const rewritten = next ? proxyroutes.withModel(upstreamReq.body, next) : null;
        const nextReq = rewritten && Object.assign({}, upstreamReq, { body: rewritten });
        // A step that does not fit a virtual key's cap is not taken: this answer is handled as at the chain's end.
        if (nextReq && !reserveChanged(ctx, grant, nextReq, clock())) {
          history.recordEvent(ctx, {
            kind: 'proxy-model-chain',
            account: acct,
            from: currentModel,
            to: next,
            reason: 'upstream ' + resp.status + (kind !== 'none' ? ' (' + kind + ')' : ''),
          });
          drain(resp);
          currentModel = next;
          upstreamReq = nextReq;
          sameRetry++;
          continue;
        }
      }
      // Retry to the next account only while nothing has been sent to the client.
      if (RETRYABLE(resp.status) && canFailover) {
        const atMs = clock();
        breaker.recordFailure(ctx, acct, { nowMs: atMs });
        park(ctx, acct, kind, retryAfter, atMs);
        failed.push(acct);
        history.recordEvent(ctx, {
          kind: 'proxy-failover',
          from: acct,
          to: order[i + 1] && order[i + 1].name,
          reason: 'upstream ' + resp.status + (kind !== 'none' ? ' (' + kind + ')' : ''),
        });
        drain(resp);
        break;
      }
      // Commit this response to the client. A retryable status only reaches here
      // when there was no other account to fail over to (or fallback is off) —
      // that is still a FAILURE for this account's breaker (never a success),
      // otherwise a persistently rate-limited/expired sole account could never
      // trip open.
      const atMs = clock();
      if (RETRYABLE(resp.status)) {
        breaker.recordFailure(ctx, acct, { nowMs: atMs });
        park(ctx, acct, kind, retryAfter, atMs);
      } else {
        breaker.recordSuccess(ctx, acct, { nowMs: atMs });
        remember(acct);
      }
      return commit(ctx, resp, clientRes, {
        acct: acct,
        attempts: attempts,
        failed: failed,
        kind: kind,
        debug: debug,
        bodyOverride: peeked ? body : null,
        model: currentModel,
        route: decision.reason,
        guard: guarded.note,
        grant: grant,
        plan: plan,
        cached: keep,
        watch: who.watch,
        goneMs: goneMs,
        nowMs: atMs,
      });
    }
  }
  clientRes.writeHead(502);
  clientRes.end('keyflip proxy: all accounts failed (' + lastErr + ')');
  return { status: 502, error: lastErr, attempts: attempts, route: decision.reason };
}

// The way back of a translated request: { push(chunk) -> text, end() -> text, status(), late, type }. `late`
// means that the status line waits for the end, because only then is it known whether there is an answer.
function answerRewriter(resp, info) {
  const plan = info.plan;
  const packed = proxybody.headerOf(resp.headers, 'content-encoding');
  const unreadable = !!packed && String(packed).toLowerCase() !== 'identity';
  if (resp.status >= 400 || unreadable) {
    const status = unreadable && resp.status < 400 ? 502 : resp.status;
    const chunks = [];
    return {
      late: true,
      type: 'application/json',
      push: function (c) {
        if (!unreadable) chunks.push(c);
        return '';
      },
      end: function () {
        return JSON.stringify(proxytranslate.errorFor(plan.client, status, Buffer.concat(chunks).toString('utf8')));
      },
      status: function () {
        return status;
      },
    };
  }
  const answer = proxytranslate.createAnswer({
    from: plan.from,
    client: plan.client,
    inStream: proxystream.isEventStream(resp.headers),
    outStream: plan.outStream,
    includeUsage: plan.includeUsage,
    created: Math.floor(info.nowMs / 1000),
  });
  return {
    late: !plan.outStream,
    type: plan.outStream ? 'text/event-stream; charset=utf-8' : 'application/json',
    push: answer.push,
    end: answer.end,
    status: function () {
      return answer.failed() ? 502 : resp.status;
    },
  };
}

// Reads a passing answer for the cache. A model the chain fell back to is not the one that was asked, so its
// answer is not kept.
function cacheTap(ctx, resp, info) {
  if (!info.cached || resp.status !== 200 || info.model !== info.cached.model) return null;
  return proxytranslate.createAnswer({
    from: info.plan ? info.plan.from : 'anthropic',
    client: null,
    inStream: proxystream.isEventStream(resp.headers),
    outStream: false,
    created: 0,
    onMessage: function (message, exact) {
      try {
        if (exact) proxycache.store(ctx, info.cached, message, info.nowMs);
      } catch {
        /* an answer that could not be stored is only paid for again */
      }
    },
  });
}

// Write the upstream response to the client exactly once, adding the route
// debug headers (#10) when enabled. bodyOverride carries a peeked 429 body whose
// stream has already been consumed.
function commit(ctx, resp, clientRes, info) {
  const rewrite = info.plan ? answerRewriter(resp, info) : null;
  let headers = sanitizeHeaders(resp.headers);
  if (rewrite) {
    headers = proxybody.without(headers, ['content-length', 'content-encoding', 'content-type']);
    headers['content-type'] = rewrite.type;
    if (info.debug && info.plan.dropped && info.plan.dropped.length)
      headers['x-keyflip-dropped'] = headerSafe(info.plan.dropped.join(','));
  }
  if (info.debug) {
    headers['x-keyflip-account'] = info.acct;
    headers['x-keyflip-attempts'] = String(info.attempts);
    if (info.failed && info.failed.length) headers['x-keyflip-failover'] = info.failed.join(',');
    if (info.kind && info.kind !== 'none') headers['x-keyflip-error-class'] = info.kind;
    if (info.model) headers['x-keyflip-model'] = headerSafe(info.model);
    if (info.route) headers['x-keyflip-route'] = headerSafe(info.route);
    if (info.guard) headers['x-keyflip-guard'] = headerSafe(info.guard);
    if (info.grant) headers['x-keyflip-key'] = info.grant.id;
    if (info.cached) headers['x-keyflip-cache'] = 'miss';
    const cd = breaker.cooldownOf(ctx, info.acct, { nowMs: info.nowMs });
    if (cd.active) headers['x-keyflip-cooldown'] = String(Math.ceil(cd.remainingMs / 1000));
  }
  const payload = info.bodyOverride != null ? info.bodyOverride : resp.body;
  if (!rewrite || !rewrite.late) clientRes.writeHead(resp.status, headers);
  // The last bytes, and the status line when it waited for them.
  function finish(tail) {
    if (rewrite) {
      const last = rewrite.end();
      if (rewrite.late) clientRes.writeHead(rewrite.status(), headers);
      return clientRes.end(last);
    }
    return tail === undefined ? clientRes.end() : clientRes.end(tail);
  }
  // A request with a virtual key is metered to the last event, also when its client hangs up half way:
  // otherwise closing the connection early would be free. A translated answer is metered because its usage may
  // be in OpenAI's words.
  const streamed = proxystream.isEventStream(resp.headers);
  const meter =
    info.grant || info.plan
      ? proxystream.createMeter({
          stream: streamed,
          inputEstimate: info.plan ? info.plan.inputEstimate : info.grant.tag.inputTokens,
          model: info.model,
        })
      : null;
  const tap = cacheTap(ctx, resp, info);
  let counted = false;
  function settleCost(usageOf, finished) {
    if (counted) return;
    counted = true;
    if (!meter) return void recordCost(ctx, info.acct, usageOf());
    if (resp.status >= 400) {
      if (info.grant) info.grant.settle();
      return void recordCost(ctx, info.acct, { model: info.model || null }, info.grant && info.grant.id);
    }
    const u = meter.usage(finished);
    if (info.grant && info.grant.tag.free) return info.grant.settle();
    const usd = recordCost(ctx, info.acct, u, info.grant && info.grant.id);
    if (info.grant) info.grant.settle({ usd: usd, model: u.model, estimated: u.estimated });
  }
  if (payload != null) {
    // buffered (tests / small JSON / a peeked error body)
    const whole = toBuffer(payload);
    if (meter) meter.push(whole);
    if (tap) tap.push(whole);
    const head = rewrite ? rewrite.push(whole) : '';
    if (head) clientRes.write(head);
    finish(payload);
    settleCost(function () {
      return extractUsage(whole);
    }, true);
    if (tap) tap.end();
  } else {
    // stream, teeing for accounting
    const chunks = [];
    const upstream = resp.res;
    let timer = null;
    function hangUp() {
      clearTimeout(timer);
      destroyQuietly(upstream);
    }
    // The client is gone. A stream that has begun is counted as far as it came, and closing it ends the work. An
    // answer that has not begun, or that comes in one piece, says at its end what it cost, so a virtual key's is
    // read on without a reader; one that does not end in time costs all it reserved. Hanging up is never free.
    function leave() {
      const open = !counted && info.grant && !info.grant.tag.free && resp.status < 400;
      if (!open || (streamed && meter.started())) {
        if (meter) settleCost(null, false);
        return hangUp();
      }
      timer = setTimeout(function () {
        if (!counted) bookReservation(ctx, info.acct, info.grant, info.model);
        counted = true;
        hangUp();
      }, info.goneMs);
      upstream.resume();
    }
    // Honor client backpressure so a slow reader can't make us buffer the whole
    // upstream stream in memory; tear down the upstream if the client goes away.
    upstream.on('data', function (c) {
      if (meter) meter.push(c);
      else if (chunks.length < 4096) chunks.push(c);
      if (tap) tap.push(c);
      if (info.watch.gone) {
        if (!counted && streamed && meter && meter.started()) {
          settleCost(null, false);
          hangUp();
        }
        return;
      }
      const out = rewrite ? rewrite.push(c) : c;
      if (out.length && clientRes.write(out) === false) upstream.pause();
    });
    clientRes.on('drain', function () {
      upstream.resume();
    });
    upstream.on('end', function () {
      clearTimeout(timer);
      finish();
      settleCost(function () {
        return extractUsage(Buffer.concat(chunks));
      }, true);
      if (tap) tap.end();
    });
    upstream.on('error', function () {
      clearTimeout(timer);
      if (meter) settleCost(null, false);
      try {
        finish();
      } catch (e) {
        /* */
      }
    });
    info.watch.onGone(leave);
  }
  const out = { status: resp.status, account: info.acct, attempts: info.attempts, route: info.route || null };
  if (info.model) out.model = info.model;
  if (info.failed && info.failed.length) out.failover = info.failed.slice();
  return out;
}

function sanitizeHeaders(h) {
  const out = {};
  Object.keys(h || {}).forEach(function (k) {
    if (['transfer-encoding', 'connection'].indexOf(k.toLowerCase()) === -1) out[k] = h[k];
  });
  return out;
}

// The actual server (run in the detached child by `__proxy-serve`).
function serve(ctx, opts) {
  opts = opts || {};
  // 0 is a valid port (OS picks a free one), so only fall back on a missing/invalid value.
  const port = Number.isInteger(opts.port) && opts.port >= 0 ? opts.port : DEFAULT_PORT;
  const MAX_BODY = opts.maxBody || 32 * 1024 * 1024; // cap buffered request body (DoS guard)
  const server = http.createServer(function (req, res) {
    // Identity marker so `stop` can confirm it's really OUR proxy on this port
    // (not a PID-reused stranger) before sending a kill signal.
    if (req.url === '/__keyflip_ping') {
      res.writeHead(200);
      res.end('keyflip-proxy ' + process.pid);
      return;
    }
    const bodyChunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', function (c) {
      if (aborted) return;
      size += c.length;
      if (size > MAX_BODY) {
        aborted = true;
        try {
          res.writeHead(413);
          res.end('request too large');
        } catch (e) {
          /* */
        }
        req.destroy();
        return;
      }
      bodyChunks.push(c);
    });
    req.on('end', function () {
      if (aborted) return;
      const reqInfo = { method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(bodyChunks) };
      handleRequest(ctx, reqInfo, res, opts).catch(function () {
        try {
          res.writeHead(500);
          res.end('proxy error');
        } catch (e) {
          /* */
        }
      });
    });
  });
  return new Promise(function (resolve, reject) {
    // e.g. EADDRINUSE: reject instead of crashing the process with an unhandled 'error'.
    server.once('error', reject);
    server.listen(port, '127.0.0.1', function () {
      server.removeListener('error', reject);
      resolve({ server: server, port: server.address().port });
    });
  });
}

// Read the cost log and roll up per account/model.
function stats(ctx) {
  let lines = [];
  try {
    lines = fs
      .readFileSync(costFile(ctx), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(function (l) {
        try {
          return JSON.parse(l);
        } catch (e) {
          return null;
        }
      })
      .filter(Boolean);
  } catch (e) {
    lines = [];
  }
  const byAccount = {};
  let totalCost = 0;
  lines.forEach(function (r) {
    const a =
      byAccount[r.account] ||
      (byAccount[r.account] = {
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        cacheCreation1hTokens: 0,
        costUSD: 0,
        estimated: false,
      });
    a.requests++;
    a.inputTokens += r.inputTokens || 0;
    a.outputTokens += r.outputTokens || 0;
    a.cacheReadTokens += r.cacheReadTokens || 0;
    a.cacheCreationTokens += r.cacheCreationTokens || 0;
    a.cacheCreation1hTokens += r.cacheCreation1hTokens || 0;
    // Lines written before per-request cost accounting carry no costUSD; price
    // them now (one line = one request, so the premium logic still applies).
    let usd = typeof r.costUSD === 'number' && isFinite(r.costUSD) ? r.costUSD : null;
    if (usd === null) {
      usd = _cost.costBreakdown({
        model: r.model,
        inputTokens: r.inputTokens,
        outputTokens: r.outputTokens,
        cacheReadTokens: r.cacheReadTokens,
        cacheCreationTokens: r.cacheCreationTokens,
        cacheCreation1hTokens: r.cacheCreation1hTokens,
        fast: r.fast === true,
        prices: prices.overlay(ctx),
      }).totalUSD;
    }
    a.costUSD += usd;
    totalCost += usd;
    if (_cost.priceFor(r.model, prices.overlay(ctx)).fallback) a.estimated = true;
  });
  return { total: lines.length, costUSD: totalCost, byAccount: byAccount };
}

// Read-only view of the current routing decision (#10/#11): the order a request
// would take right now, every eligible account's breaker/cooldown state, and the
// policy that produced it. Backs `keyflip proxy status` and the MCP status tool.
function routeState(ctx) {
  const nowMs = Date.now();
  const prio = priorityNames(ctx);
  let providerActive = false;
  try {
    providerActive = !!provider.readActive(ctx);
  } catch (e) {
    providerActive = false;
  }
  const rows = candidateRows(ctx, { nowMs: nowMs, readOnly: true });
  const accounts = rows.map(function (r) {
    return {
      name: r.name,
      active: r.active,
      enabled: r.enabled,
      breaker: r.broken ? 'open' : breaker.state(ctx, r.name, { nowMs: nowMs }),
      coolingSeconds: r.coolingMs ? Math.ceil(r.coolingMs / 1000) : 0,
      cooldownKind: r.cooldownKind,
      cooldownUntil: r.coolingMs ? new Date(nowMs + r.coolingMs).toISOString() : null,
      priority: r.priority,
      lastUsedAt: r.lastUsedAt ? new Date(r.lastUsedAt).toISOString() : null,
      tier: r.tier.id,
      tierLabel: r.tier.label,
      tierSource: r.tier.source,
      tierKnown: r.tier.known,
    };
  });
  const cands = candidates(ctx, { nowMs: nowMs, readOnly: true });
  return {
    order: cands.map(function (r) {
      return r.name;
    }),
    // >0 means every account is parked and this is the soonest to free up.
    waitSeconds: Math.ceil(((cands[0] && cands[0].waitMs) || 0) / 1000),
    accounts: accounts,
    // The declarative layer (#4–#8, #19): what proxy-routes.json says, or
    // `exists:false` when the file was never written (the proxy then just uses
    // the order above).
    routes: proxyroutes.describe(ctx),
    policy: {
      priority: prio,
      providerActive: providerActive,
      maxWaitSeconds: cfgInt(ctx, 'proxy.maxWaitSeconds'),
      maxParkSeconds: cfgInt(ctx, 'proxy.maxParkSeconds'),
      parkProbeMinutes: cfgInt(ctx, 'proxy.parkProbeMinutes'),
      debugHeaders: debugEnabled(ctx),
      tierFilter: tierFilterEnabled(ctx),
      translate: cfgOn(ctx, 'proxy.translate'),
      cache: cfgOn(ctx, 'proxy.cache'),
      requireVirtualKey: cfgOn(ctx, 'proxy.requireVirtualKey'),
      guard: cfgString(ctx, 'proxy.guard') || 'off',
      guardCategories: proxyguard.parseCategories(cfgString(ctx, 'proxy.guardCategories')),
      cooldownSeconds: {
        quota: cfgInt(ctx, 'proxy.cooldownQuotaSeconds'),
        throttled: cfgInt(ctx, 'proxy.cooldownThrottledSeconds'),
        overloaded: cfgInt(ctx, 'proxy.cooldownOverloadedSeconds'),
        auth: cfgInt(ctx, 'proxy.cooldownAuthSeconds'),
        server: cfgInt(ctx, 'proxy.cooldownServerSeconds'),
      },
    },
  };
}

// Answer "where would THIS request go?" without sending it: the live order, the
// rule/sticky/hook decision and the resulting order. Backs `proxy explain` and
// the MCP equivalent. The hook only runs when opts.runHook is true (a human
// asking), never for the read-only default.
async function explain(ctx, sel, opts) {
  sel = sel || {};
  opts = opts || {};
  const nowMs = opts.nowMs || Date.now();
  const live = proxyroutes.load(ctx);
  const facts = {
    model: sel.model || null,
    path: sel.path || '/v1/messages',
    tokens: Number.isInteger(sel.tokens) && sel.tokens > 0 ? sel.tokens : 0,
    headers: sel.headers || {},
    user: sel.user || null,
  };
  const list = candidates(ctx, { nowMs: nowMs, model: facts.model, readOnly: true });
  const skipped = tierBlocked(ctx, { nowMs: nowMs, model: facts.model });
  const decision = await proxyroutes.decide(live.routes, facts, {
    accounts: list.map(function (r) {
      return r.name;
    }),
    nowMs: nowMs,
    skipHook: !opts.runHook,
    hook: opts.hook,
  });
  const order = prefer(list, decision.account);
  return {
    input: facts,
    decision: decision,
    order: order.map(function (r) {
      return r.name;
    }),
    defaultOrder: list.map(function (r) {
      return r.name;
    }),
    // Accounts excluded before any rule ran because their plan cannot serve the
    // requested model (#12). Empty unless a Claude model was named.
    skipped: skipped,
    waitSeconds: Math.ceil(((order[0] && order[0].waitMs) || 0) / 1000),
    routes: proxyroutes.describe(ctx),
  };
}

// Read-only per-account tier view (#12): what keyflip believes each plan is,
// where that came from, and any override. Backs `keyflip tier` and the MCP tool.
function tierState(ctx) {
  return {
    at: new Date().toISOString(),
    filter: tierFilterEnabled(ctx),
    accounts: candidateRows(ctx, { readOnly: true }).map(function (r) {
      return {
        name: r.name,
        active: r.active,
        tier: r.tier.id,
        label: r.tier.label,
        source: r.tier.source, // credentials | override | null
        known: r.tier.known,
        families: r.tier.families,
        override: r.tier.override,
        coolingSeconds: Math.ceil(r.coolingMs / 1000),
        breaker: r.broken ? 'open' : 'closed',
      };
    }),
  };
}

// Clear cooldowns for one account or all of them (#11 reset). Returns the names
// whose cooldown was actually present.
function clearCooldowns(ctx, name) {
  const names = name
    ? [name]
    : core.listProfiles(ctx).map(function (e) {
        return e.name;
      });
  return names.filter(function (n) {
    try {
      return breaker.clearCooldown(ctx, n);
    } catch (e) {
      return false;
    }
  });
}

// Is THIS proxy still the one listening on its recorded port? Guards against PID
// reuse: a bare pidAlive() could match an unrelated process that inherited the
// number after our child died. We probe the recorded port for our health marker.
function verifyAlive(meta, cb) {
  if (!meta || !meta.pid || !pidAlive(meta.pid)) return cb(false);
  const req = http.request(
    { hostname: '127.0.0.1', port: meta.port, path: '/__keyflip_ping', method: 'GET', timeout: 800 },
    function (res) {
      let d = '';
      res.on('data', function (c) {
        d += c;
      });
      res.on('end', function () {
        cb(d.indexOf('keyflip-proxy') !== -1);
      });
    },
  );
  req.on('error', function () {
    cb(false);
  });
  req.on('timeout', function () {
    req.destroy();
    cb(false);
  });
  req.end();
}
function isRunning(ctx) {
  const m = readMeta(ctx);
  return !!(m && m.pid && pidAlive(m.pid));
}

// Set/clear ANTHROPIC_BASE_URL in settings.json (safe: throws on corrupt).
function wireSettings(ctx, url) {
  const settings = _settings;
  const { writeJsonStable } = _fsutil;
  const cfg = settings.read(ctx.claudeSettingsPath);
  cfg.env = cfg.env || {};
  if (url) cfg.env.ANTHROPIC_BASE_URL = url;
  else delete cfg.env.ANTHROPIC_BASE_URL;
  if (!Object.keys(cfg.env).length) delete cfg.env;
  writeJsonStable(ctx.claudeSettingsPath, cfg, 0o600);
}

// Spawn the detached background server and record it. Shared by the CLI and MCP.
function start(ctx, opts) {
  opts = opts || {};
  if (isRunning(ctx)) {
    const m = readMeta(ctx);
    return { already: true, pid: m.pid, port: m.port, url: m.url };
  }
  const port = opts.port || DEFAULT_PORT;
  const bin = path.join(__dirname, '..', 'bin', 'keyflip.js');
  const child = _child_process.spawn(process.execPath, [bin, '__proxy-serve', '--port', String(port)], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  const url = 'http://127.0.0.1:' + port;
  _fsutil.writeJsonStable(
    metaPath(ctx),
    { pid: child.pid, port: port, url: url, wired: !!opts.wire, at: ctx.now() },
    0o600,
  );
  let wireError = null;
  if (opts.wire) {
    try {
      wireSettings(ctx, url);
    } catch (e) {
      wireError = e.message;
    }
  }
  return { pid: child.pid, port: port, url: url, wired: !!opts.wire, wireError: wireError };
}

// Async: verifies the process identity (port ping) before killing, so a
// PID-reused stranger is never signalled. Stale meta is cleaned up regardless.
function stop(ctx) {
  return new Promise(function (resolve) {
    const meta = readMeta(ctx);
    if (!meta) return resolve({ running: false });
    verifyAlive(meta, function (ours) {
      if (ours && meta.pid) {
        try {
          process.kill(meta.pid);
        } catch (e) {
          /* */
        }
      }
      if (meta.wired) {
        try {
          wireSettings(ctx, null);
        } catch (e) {
          /* */
        }
      }
      try {
        fs.rmSync(metaPath(ctx), { force: true });
      } catch (e) {
        /* */
      }
      resolve({ stopped: true, wired: !!meta.wired });
    });
  });
}

export {
  serve,
  handleRequest,
  candidates,
  candidateRows,
  tierBlocked,
  tierState,
  upstreamFor,
  upstreamUrl,
  extractUsage,
  stats,
  routeState,
  explain,
  prefer,
  clearCooldowns,
  retryAfterMs,
  classify,
  cooldownMsFor,
  metaPath,
  readMeta,
  costFile,
  start,
  stop,
  isRunning,
  wireSettings,
  pidAlive,
  DEFAULT_PORT,
  RETRYABLE,
};
