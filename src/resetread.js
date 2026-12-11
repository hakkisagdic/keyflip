// When does an account's weekly window reset? The `soonest-reset` strategy needs the answer even while
// the usage endpoint throttles (it often does), so it is read in this order:
//   a. the live usage reading (usage.js), or the last good one while its reset is still ahead;
//   b. the last value ever read, kept in <configDir>/reset-cache.json. A weekly window turns over on a
//      fixed weekday and hour, so a value in the past is rolled forward by 7 days until it is ahead,
//      and marked `estimated`;
//   c. the account's saved claude.ai web session: the usage API over HTTP first, then a Chrome read
//      through ./kfagent/ui.js when that module exists, then a screenshot read, which reports
//      "unavailable" until it exists (a reset time is never invented);
//   d. the owner's seed (`autoswitch.resetSeed`), only for an account that has never had a reading.
// -> { resetsAt, source, readAt, estimated } or null.
//
// The cache stores { resetsAt, source, readAt } per account name and nothing else: never a cookie, a
// token or a usage body. Every field is rebuilt from a parsed date before it is written.
import fs from 'fs';
import path from 'path';
import { atomicWrite } from './fsutil.js';
import * as _config from './config.js';
import * as _usage from './usage.js';
import * as _chat from './chat.js';
import * as _chatsession from './chatsession.js';
import * as _needshuman from './needshuman.js';

const CACHE_FILE = 'reset-cache.json';
// When a web read last failed per account, so an unattended tick does not retry it every few minutes.
const WEB_TRIES_FILE = '.reset-web-tries.json';
const WEEK_MS = 7 * 24 * 3600 * 1000;
const WEB_RETRY_MS = 6 * 3600 * 1000;
const CACHED_SOURCES = ['live', 'last-good', 'web', 'chrome'];
// eslint-disable-next-line no-control-regex
const CTRL = /[\u0000-\u001f\u007f]/;

function okName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 128 && !CTRL.test(name);
}

// A date-like value -> canonical ISO string, or null.
function isoOf(v) {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const ms = typeof v === 'number' ? v : Date.parse(v);
  return isFinite(ms) ? new Date(ms).toISOString() : null;
}

function cachePath(ctx) {
  return path.join(ctx.configDir, CACHE_FILE);
}

function readJson(p) {
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : null;
  } catch (e) {
    return null;
  }
}

// name -> { resetsAt, source, readAt }, every entry re-validated (a hand-edited file injects nothing).
function readCache(ctx) {
  const out = Object.create(null);
  const j = readJson(cachePath(ctx));
  const accounts = j && j.accounts && typeof j.accounts === 'object' ? j.accounts : null;
  if (!accounts) return out;
  Object.keys(accounts).forEach(function (name) {
    const e = accounts[name];
    if (!okName(name) || !e || typeof e !== 'object') return;
    const resetsAt = isoOf(e.resetsAt);
    if (!resetsAt || CACHED_SOURCES.indexOf(e.source) === -1) return;
    out[name] = { resetsAt: resetsAt, source: e.source, readAt: isoOf(e.readAt) };
  });
  return out;
}

function writeCache(ctx, map) {
  const accounts = {};
  Object.keys(map)
    .sort()
    .forEach(function (name) {
      const e = map[name];
      accounts[name] = { resetsAt: e.resetsAt, source: e.source, readAt: e.readAt };
    });
  try {
    atomicWrite(cachePath(ctx), JSON.stringify({ version: 1, accounts: accounts }, null, 2) + '\n', 0o600);
  } catch (e) {
    /* best effort: the next reading writes it again */
  }
}

// Keep a reading. Only a parseable date, a known source and the reading time are stored.
function remember(ctx, name, resetsAt, source, nowMs) {
  const iso = isoOf(resetsAt);
  if (!okName(name) || !iso || CACHED_SOURCES.indexOf(source) === -1) return null;
  const map = readCache(ctx);
  const prev = map[name];
  if (prev && prev.resetsAt === iso && prev.source === source) return prev;
  map[name] = { resetsAt: iso, source: source, readAt: new Date(nowMs).toISOString() };
  writeCache(ctx, map);
  return map[name];
}

// A past weekly reset rolled forward by whole weeks until it is ahead of now.
function rollForward(ms, nowMs) {
  if (ms > nowMs) return ms;
  return ms + Math.ceil((nowMs - ms + 1) / WEEK_MS) * WEEK_MS;
}

// (a) A reading's weekly reset, when it is still ahead.
function readingResetOf(info, nowMs) {
  if (!info || typeof info !== 'object') return null;
  const pick = function (u) {
    const iso = u && u.sevenDay ? isoOf(u.sevenDay.resetsAt) : null;
    return iso && Date.parse(iso) > nowMs ? iso : null;
  };
  const live = pick(info.usage);
  if (live) return { resetsAt: live, source: 'live' };
  const lg = pick(info.lastGood);
  if (lg) return { resetsAt: lg, source: 'last-good' };
  return null;
}

// (d) `autoswitch.resetSeed`: one ISO date for every account, or `name=ISO,name2=ISO`.
function seedFor(ctx, name, opts) {
  let raw = opts.seed;
  if (raw === undefined) {
    try {
      raw = _config.get(ctx, 'autoswitch.resetSeed');
    } catch (e) {
      raw = '';
    }
  }
  raw = String(raw || '').trim();
  if (!raw) return null;
  if (raw.indexOf('=') === -1) return isoOf(raw);
  const parts = raw.split(',');
  for (let i = 0; i < parts.length; i++) {
    const eq = parts[i].indexOf('=');
    if (eq !== -1 && parts[i].slice(0, eq).trim() === name) return isoOf(parts[i].slice(eq + 1).trim());
  }
  return null;
}

function webTries(ctx) {
  return readJson(path.join(ctx.configDir, WEB_TRIES_FILE)) || {};
}
function markWebTry(ctx, name, nowMs, failed) {
  const t = webTries(ctx);
  const out = {};
  Object.keys(t).forEach(function (k) {
    if (okName(k) && typeof t[k] === 'number' && nowMs - t[k] < WEB_RETRY_MS) out[k] = t[k];
  });
  if (failed) out[name] = nowMs;
  else delete out[name];
  try {
    atomicWrite(path.join(ctx.configDir, WEB_TRIES_FILE), JSON.stringify(out) + '\n', 0o600);
  } catch (e) {
    /* best effort */
  }
}

async function importOptional(spec) {
  try {
    return await import(spec);
  } catch (e) {
    return null;
  }
}

function defaultFetch() {
  return typeof fetch !== 'undefined' && !process.env.KEYFLIP_TEST_OFFLINE ? fetch : null;
}

// (c1) claude.ai's own usage API with the account's saved browser session. Same window shape as the
// OAuth usage endpoint ({ seven_day: { utilization, resets_at } }), parsed by usage.parseUsage.
async function readWebHttp(ctx, name, opts, nowMs) {
  const r = await webUsage(ctx, name, opts);
  if (!r.usage) return null;
  const reset = readingResetOf({ usage: r.usage }, nowMs);
  return reset ? reset.resetsAt : null;
}

// The whole usage reading (every window) from claude.ai's usage API with the account's SAVED browser
// session: the way to read an account whose CLI login cannot (a long-lived, inference-only token).
// -> { usage } | { usage: null, reason }. Never the live browser, never a keychain prompt for nothing.
async function webUsage(ctx, name, opts) {
  opts = opts || {};
  const doFetch = opts.webFetch || opts.fetch || defaultFetch();
  if (!doFetch) return { usage: null, reason: 'offline' };
  const find = opts.findSession || _chatsession.findSession;
  if (!opts.findSession && !_chatsession.snapshotsFor(ctx, name).length)
    return { usage: null, reason: 'no saved claude.ai browser session for this account' };
  const plat = (ctx && ctx.platform) || process.platform;
  if (
    plat === 'darwin' &&
    !opts.findSession &&
    opts.allowKeychainPrompt !== true &&
    !(ctx && ctx.allowKeychainPrompt === true) &&
    process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT !== '1'
  ) {
    return { usage: null, reason: 'browser Safe Storage Keychain read skipped (avoids macOS Keychain prompt)' };
  }
  let s = null;
  try {
    s = find(ctx, { account: name, run: opts.run });
  } catch (e) {
    s = null;
  }
  if (!s || !s.cookie) return { usage: null, reason: 'the saved claude.ai browser session could not be read' };
  // A page that wants a person (sign-in, CAPTCHA, consent) stops the step with a "needs human"
  // notice: the saved session is only ever read, nothing is typed, solved or approved.
  const humanStop = async function (res, url) {
    let text = '';
    try {
      text = res && typeof res.text === 'function' ? String(await res.text()).slice(0, 20000) : '';
    } catch {
      text = '';
    }
    const ct = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-type') : '';
    const hit = _needshuman.guardPage(
      ctx,
      { url: (res && res.url) || url, text: text, status: res && res.status, contentType: ct || '' },
      {
        source: 'browser:claude.ai',
        account: name,
        what: 'Reading the claude.ai usage page with the saved browser session',
        fix: 'sign in to claude.ai as this account in the browser, then `keyflip browser sync` (or capture again)',
      },
      { nowMs: opts.nowMs },
    );
    if (!hit) return null;
    const e = new Error('needs human: claude.ai showed ' + hit.kind);
    // @ts-ignore
    e.needsHuman = hit.kind;
    return e;
  };
  const get = async function (p) {
    const url = 'https://claude.ai' + p;
    const res = await doFetch(url, { headers: _chat.headers(s.cookie) });
    if (!res || !res.ok) {
      const human = res ? await humanStop(res, url) : null;
      if (human) throw human;
      const e = new Error('claude.ai answered ' + ((res && res.status) || 'nothing'));
      throw e;
    }
    const ct =
      res.headers && typeof res.headers.get === 'function' ? String(res.headers.get('content-type') || '') : '';
    if (ct && ct.indexOf('json') === -1) {
      const human = await humanStop(res, url);
      if (human) throw human;
      throw new Error('claude.ai answered a page, not data');
    }
    return res.json();
  };
  try {
    let org = s.org || null;
    if (!org) {
      const orgs = await get('/api/organizations');
      org = Array.isArray(orgs) && orgs[0] && orgs[0].uuid ? orgs[0].uuid : null;
    }
    if (!org || !/^[A-Za-z0-9-]+$/.test(org)) return { usage: null, reason: 'no organization in the saved session' };
    const body = await get('/api/organizations/' + org + '/usage');
    const u = _usage.parseUsage(body);
    if (u)
      // the session reads again: a person-only page met earlier is no longer in the way
      ['captcha', 'password', 'oauth-consent', 'two-factor'].forEach(function (k) {
        try {
          _needshuman.clear(ctx, 'browser:claude.ai/' + name + '/' + k);
        } catch {
          /* best effort */
        }
      });
    return u ? { usage: u } : { usage: null, reason: 'claude.ai returned no usage windows' };
  } catch (e) {
    if (e && e.needsHuman)
      return { usage: null, needsHuman: e.needsHuman, reason: 'needs human: claude.ai showed ' + e.needsHuman };
    return { usage: null, reason: 'the saved browser session could not read usage: ' + ((e && e.message) || e) };
  }
}

// (c2) The usage page read in Chrome by the desktop agent's UI driver, when that module is installed.
async function readWebChrome(ctx, name, opts, nowMs) {
  const ui = opts.ui !== undefined ? opts.ui : await importOptional('./kfagent/ui.js');
  if (!ui || typeof ui.readUsageReset !== 'function') return null;
  try {
    const r = await ui.readUsageReset(ctx, name, { nowMs: nowMs });
    const iso = isoOf(r && typeof r === 'object' ? r.resetsAt : r);
    return iso && Date.parse(iso) > nowMs ? iso : null;
  } catch (e) {
    return null;
  }
}

// (c3) A screenshot of the usage page read by a vision model. Not built yet: it says so.
function readWebScreenshot() {
  return { ok: false, reason: 'unavailable' };
}

async function readWeb(ctx, name, opts, nowMs, trace) {
  if (opts.web === false) return null;
  const last = webTries(ctx)[name];
  if (typeof last === 'number' && nowMs - last < WEB_RETRY_MS && nowMs >= last) {
    trace.push('web: retried after ' + new Date(last + WEB_RETRY_MS).toISOString());
    return null;
  }
  const http = await readWebHttp(ctx, name, opts, nowMs);
  if (http) {
    markWebTry(ctx, name, nowMs, false);
    return { resetsAt: http, source: 'web' };
  }
  trace.push('web: no reading over HTTP');
  const chrome = await readWebChrome(ctx, name, opts, nowMs);
  if (chrome) {
    markWebTry(ctx, name, nowMs, false);
    return { resetsAt: chrome, source: 'chrome' };
  }
  trace.push('chrome: no reading');
  trace.push('screenshot: ' + readWebScreenshot().reason);
  markWebTry(ctx, name, nowMs, true);
  return null;
}

// The reset time for one account. opts: { info (a usage info already read; skips the fetch), fetch,
// nowMs, cacheTtlMs, web (false = skip c), findSession, webFetch, ui, seed, trace (array of notes) }.
async function readReset(ctx, name, opts) {
  opts = opts || {};
  if (!okName(name)) return null;
  const nowMs = opts.nowMs !== undefined ? opts.nowMs : Date.now();
  const trace = Array.isArray(opts.trace) ? opts.trace : [];
  // a. live
  let info = opts.info;
  if (info === undefined) {
    try {
      info = (
        await _usage.usageForProfiles(ctx, [name], { fetch: opts.fetch, nowMs: nowMs, cacheTtlMs: opts.cacheTtlMs })
      )[name];
    } catch (e) {
      info = null;
    }
  }
  const live = readingResetOf(info, nowMs);
  if (live) {
    remember(ctx, name, live.resetsAt, live.source, nowMs);
    return { resetsAt: live.resetsAt, source: live.source, readAt: new Date(nowMs).toISOString(), estimated: false };
  }
  trace.push('live: no weekly reset in the reading' + (info && info.status ? ' (' + info.status + ')' : ''));
  // b. last known value
  const cached = readCache(ctx)[name];
  if (cached) {
    const ms = Date.parse(cached.resetsAt);
    const rolled = rollForward(ms, nowMs);
    return {
      resetsAt: new Date(rolled).toISOString(),
      source: 'cache',
      readAt: cached.readAt,
      estimated: rolled !== ms,
    };
  }
  // c. saved web session
  const web = await readWeb(ctx, name, opts, nowMs, trace);
  if (web) {
    remember(ctx, name, web.resetsAt, web.source, nowMs);
    return { resetsAt: web.resetsAt, source: web.source, readAt: new Date(nowMs).toISOString(), estimated: false };
  }
  // d. the owner's seed: only when there has never been a reading
  const seed = seedFor(ctx, name, opts);
  if (seed) {
    return {
      resetsAt: new Date(rollForward(Date.parse(seed), nowMs)).toISOString(),
      source: 'seed',
      readAt: null,
      estimated: true,
    };
  }
  trace.push('seed: none');
  return null;
}

export { readReset, webUsage, readCache, remember, rollForward, cachePath, CACHE_FILE, WEEK_MS };
