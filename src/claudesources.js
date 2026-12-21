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
import * as _appauth from './appauth.js';
import { run as execRun } from './exec.js';

const FILE = 'usage-sources.json';
const MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
const PROBE_MODEL = 'claude-haiku-4-5';
const MIN = 60 * 1000;
const INTERVAL_MS = { 'app-oauth': 5 * MIN, web: 10 * MIN, headers: 5 * MIN };
const BACKOFF_BASE_MS = { 'app-oauth': 5 * MIN, web: 10 * MIN, headers: 5 * MIN };
const BACKOFF_MAX_MS = { 'app-oauth': 2 * 60 * MIN, web: 6 * 60 * MIN, headers: 2 * 60 * MIN };
const SOURCES = ['app-oauth', 'web', 'headers'];
const DESKTOP_KEY_RETRY_MS = 6 * 60 * MIN;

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

// A new login of this account was saved: the marks of the old one go, and its token is asked again at once. The last
// reading stays (the same account), with its age.
function forgetLoginFailure(ctx, name) {
  const st = readState(ctx);
  const e = st[name];
  if (!e) return;
  ['dead', 'duplicateOf', 'lastReason', 'proof'].forEach((k) => delete e[k]);
  if (e.tries && typeof e.tries === 'object') delete e.tries.headers;
  writeState(ctx, st);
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

// ---- the desktop app's own token store ---------------------------------------------------------------
// Claude Code's /usage reads GET /api/oauth/usage with a token that has the `user:profile` scope (the
// installed binary: that path, the scope name and the unified rate-limit headers are all in it), kept in the
// CLI credential store. The desktop app keeps the same kind of token for its own login, encrypted with its
// Safe Storage key, in config.json "oauth:tokenCacheV2" (keyflip saves it per account under app/<name>.json).
// A capture can hold the login of ANOTHER account (a mis-capture), so an entry counts only when its key
// carries this account's own uuid.
function accountUuidOf(ctx, name) {
  try {
    const m = _profiles.read(ctx.configDir, name);
    return (m && m.oauthAccount && m.oauthAccount.accountUuid) || null;
  } catch {
    return null;
  }
}
function resolveDesktopPassword(ctx, opts, nowMs) {
  if (opts && opts.safeStoragePassword !== undefined) {
    return {
      win32: false,
      pw: opts.safeStoragePassword,
      note: opts.safeStoragePassword ? null : 'the desktop Safe Storage key was unavailable',
    };
  }
  if (ctx && Object.prototype.hasOwnProperty.call(ctx, 'safeStoragePassword')) {
    return {
      win32: false,
      pw: ctx.safeStoragePassword,
      note: ctx.safeStoragePassword ? null : 'the desktop Safe Storage key was unavailable',
    };
  }
  if (process.env.KEYFLIP_SAFE_STORAGE_PW) {
    return { win32: false, pw: process.env.KEYFLIP_SAFE_STORAGE_PW, note: null };
  }
  if (ctx && ctx.platform === 'win32') {
    return { win32: true, pw: null, note: null };
  }
  const isLinux = ctx && ctx.platform === 'linux';
  if (!isLinux) {
    const allowPrompt =
      (opts && opts.allowKeychainPrompt === true) ||
      (ctx && ctx.allowKeychainPrompt === true) ||
      process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT === '1';
    if (!allowPrompt) {
      return { win32: false, pw: null, note: 'desktop Safe Storage key skipped (avoids macOS Keychain prompt)' };
    }
  }
  const st = readState(ctx);
  const last = st._desktopKey && st._desktopKey.deniedAt;
  if (typeof last === 'number' && nowMs - last < DESKTOP_KEY_RETRY_MS) {
    return { win32: false, pw: null, note: 'the desktop Safe Storage key was unavailable (asked again later)' };
  }
  // Through exec.run, so the read has a limit and is skipped while the Keychain did not answer (FAB-5184).
  const r = isLinux
    ? execRun('secret-tool', ['lookup', 'application', 'Claude'], undefined, { timeoutMs: 5000 })
    : execRun(
        '/usr/bin/security',
        ['find-generic-password', '-s', 'Claude Safe Storage', '-a', 'Claude Key', '-w'],
        undefined,
        { timeoutMs: 5000 },
      );
  if (!r || r.code !== 0 || !r.stdout) {
    // A Keychain that did not answer is not a refusal: nothing is remembered on disk, so the next run asks again
    // (a 6-hour "denied" mark here would also hide the item from the answer's list of what was not read).
    if (!r || (!r.timedOut && !r.skipped)) {
      st._desktopKey = { deniedAt: nowMs };
      writeState(ctx, st);
    }
    return { win32: false, pw: null, note: 'the desktop Safe Storage key was unavailable' };
  }
  return { win32: false, pw: r.stdout.replace(/\r?\n$/, ''), note: null };
}
function extractAccountTokens(cache, uuid) {
  const out = [];
  if (!cache || typeof cache !== 'object' || !uuid) return out;
  Object.keys(cache).forEach(function (k) {
    if (k.indexOf(uuid) === -1) return;
    const v = cache[k];
    if (!v || !v.token) return;
    out.push({
      token: v.token,
      scopes: /:user:profile$/.test(k) ? 'profile' : 'inference',
      expiresAt: typeof v.expiresAt === 'number' ? v.expiresAt : null,
    });
  });
  return out;
}
function desktopSignedInTo(appCtx, name, uuid) {
  let active = null;
  try {
    active = _appauth.activeProfileName(appCtx);
  } catch {
    active = null;
  }
  if (active) {
    return active === name
      ? { ok: true, note: null }
      : { ok: false, note: 'the desktop app is signed in to another account (' + active + ')' };
  }
  let det = null;
  try {
    det = _appauth.detectAppAccount(appCtx);
  } catch {
    det = null;
  }
  if (!det) return { ok: false, note: 'no desktop app config' };
  if (
    det.reason === 'no-desktop-config' ||
    det.reason === 'no-token-cache' ||
    det.reason === 'keychain-locked' ||
    det.reason === 'decrypt-failed'
  ) {
    return { ok: false, note: 'the desktop config could not be read (' + det.reason + ')' };
  }
  let meta = null;
  try {
    meta = _profiles.read(appCtx.configDir, name);
  } catch {
    meta = null;
  }
  const oa = (meta && meta.oauthAccount) || {};
  const myEmail = (meta && meta.email) || oa.emailAddress || null;
  if (det.account && uuid && det.account !== uuid) {
    return { ok: false, note: 'the desktop app is signed in to another account' };
  }
  if (det.org && oa.organizationUuid && det.org !== oa.organizationUuid) {
    return { ok: false, note: 'the desktop app is signed in to another account' };
  }
  if (det.email && myEmail && !_appauth.sameAccountEmail(myEmail, det.email)) {
    return { ok: false, note: 'the desktop app is signed in to another account' };
  }
  if (
    det.account === uuid ||
    (det.org && oa.organizationUuid && det.org === oa.organizationUuid) ||
    (det.email && myEmail && _appauth.sameAccountEmail(myEmail, det.email)) ||
    (Array.isArray(det.tokenUuids) && det.tokenUuids.indexOf(uuid) !== -1) ||
    (det.org === null && det.account === null && det.email === null)
  ) {
    return { ok: true, note: null };
  }
  return { ok: false, note: 'the desktop app is signed in to another account' };
}
// -> [{ token, scopes: 'profile'|'inference', expiresAt }] from the desktop app's LIVE config.json
// when the app is currently signed in to `name`. Read-only: never writes config.json, never logs tokens.
function desktopLiveTokens(ctx, name, opts) {
  opts = opts || {};
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const uuid = accountUuidOf(ctx, name);
  if (!uuid) return { tokens: [], note: 'no account id saved for it' };
  const cp = _appauth.configPath(ctx);
  if (!cp) return { tokens: [], note: 'no desktop app config' };
  let cfg = null;
  try {
    cfg = JSON.parse(fs.readFileSync(cp, 'utf8'));
  } catch {
    return { tokens: [], note: 'no desktop app config' };
  }
  if (!cfg || (!cfg['oauth:tokenCacheV2'] && !cfg['oauth:tokenCache'])) {
    return { tokens: [], note: 'the desktop config holds no token cache' };
  }
  const pwRes = resolveDesktopPassword(ctx, opts, nowMs);
  if (!pwRes.win32 && !pwRes.pw) return { tokens: [], note: pwRes.note };
  const appCtx = pwRes.win32 ? ctx : Object.assign({}, ctx, { safeStoragePassword: pwRes.pw });
  const signed = desktopSignedInTo(appCtx, name, uuid);
  if (!signed.ok) return { tokens: [], note: signed.note };
  const liveCache = _appauth.readLiveTokenCache(appCtx);
  if (!liveCache.cache) return { tokens: [], note: liveCache.note };
  const out = extractAccountTokens(liveCache.cache, uuid);
  return out.length
    ? { tokens: out, live: true }
    : { tokens: [], note: 'the desktop live config holds no token for this account' };
}
// -> [{ token, scopes: 'profile'|'inference', expiresAt }] of the account's own saved desktop-app logins
function desktopTokens(ctx, name, opts) {
  opts = opts || {};
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const uuid = accountUuidOf(ctx, name);
  if (!uuid) return { tokens: [], note: 'no account id saved for it' };
  let capture = null;
  try {
    capture = JSON.parse(fs.readFileSync(_appauth.profilePath(ctx, name), 'utf8'));
  } catch {
    return { tokens: [], note: 'no desktop capture' };
  }
  const blob = capture && (capture['oauth:tokenCacheV2'] || capture['oauth:tokenCache']);
  if (!blob) return { tokens: [], note: 'the capture holds no token cache' };
  const pwRes = resolveDesktopPassword(ctx, opts, nowMs);
  if (!pwRes.win32 && !pwRes.pw) return { tokens: [], note: pwRes.note };
  let cache = null;
  try {
    const plain = pwRes.win32 ? _appauth.decryptAppBlobWin(ctx, blob) : _appauth.decryptBlob(blob, pwRes.pw);
    cache = plain ? JSON.parse(plain) : null;
  } catch {
    cache = null;
  }
  if (!cache) return { tokens: [], note: 'the capture could not be decrypted' };
  const out = extractAccountTokens(cache, uuid);
  return out.length
    ? { tokens: out }
    : { tokens: [], note: "the capture holds another account's login, not this one's" };
}

// The usage endpoint with a desktop-app token that has the profile scope (the way /usage reads).
// Prefers the desktop app's LIVE config token cache when signed in to `name`; falls back to the saved capture.
async function readViaDesktop(ctx, name, opts, nowMs) {
  const doFetch = opts.desktopFetch || opts.fetch || null;
  const pickProfile = function (tokens) {
    return tokens.filter(function (t) {
      return t.scopes === 'profile' && (t.expiresAt === null || t.expiresAt > nowMs);
    })[0];
  };
  let liveReason = null;
  const live = desktopLiveTokens(ctx, name, { nowMs: nowMs, safeStoragePassword: opts.safeStoragePassword });
  const liveProfile = pickProfile(live.tokens);
  if (liveProfile) {
    const r = await _usage.fetchUsageDetailed(liveProfile.token, { fetch: doFetch, nowMs: nowMs });
    if (r.usage) return { usage: r.usage, appLive: true, fp: _usage.tokenFp(liveProfile.token) };
    liveReason = 'desktop token refused (HTTP ' + (r.httpStatus || '?') + ')';
  }
  const d = desktopTokens(ctx, name, { nowMs: nowMs, safeStoragePassword: opts.safeStoragePassword });
  const profile = pickProfile(d.tokens);
  if (!profile) {
    return { usage: null, reason: liveReason || d.note || live.note || 'no live profile-scoped desktop token' };
  }
  if (liveProfile && profile.token === liveProfile.token) {
    return { usage: null, reason: liveReason };
  }
  const r = await _usage.fetchUsageDetailed(profile.token, { fetch: doFetch, nowMs: nowMs });
  if (r.usage) return { usage: r.usage, appLive: false, fp: _usage.tokenFp(profile.token) };
  return {
    usage: null,
    reason: 'desktop token refused (HTTP ' + (r.httpStatus || '?') + ')',
  };
}

// Every credential this machine holds for the account, and what each one gave (no secret in it): the proof
// that a login is dead, or the way back to a reading. -> [{ source, state }]
function credentialProof(ctx, name, blob, opts) {
  opts = opts || {};
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const rows = [];
  let o = null;
  try {
    o = JSON.parse(blob).claudeAiOauth;
  } catch {
    o = null;
  }
  const exp = o && typeof o.expiresAt === 'number' ? o.expiresAt : null;
  rows.push({
    source: 'saved CLI login (keyflip store, account directory copy)',
    state: !o
      ? 'none'
      : exp && exp <= nowMs
        ? 'expired ' + new Date(exp).toISOString() + (o.refreshToken ? ', refresh token held' : ', no refresh token')
        : 'unexpired',
  });
  const dl = desktopLiveTokens(ctx, name, { nowMs: nowMs, safeStoragePassword: opts.safeStoragePassword });
  rows.push({
    source: 'desktop app live config',
    state: dl.tokens.length
      ? dl.tokens.length +
        ' own token(s), ' +
        dl.tokens.filter((t) => t.expiresAt === null || t.expiresAt > nowMs).length +
        ' unexpired'
      : dl.note || 'none',
  });
  const d = desktopTokens(ctx, name, { nowMs: nowMs, safeStoragePassword: opts.safeStoragePassword });
  rows.push({
    source: 'desktop app capture',
    state: d.tokens.length
      ? d.tokens.length +
        ' own token(s), ' +
        d.tokens.filter((t) => t.expiresAt === null || t.expiresAt > nowMs).length +
        ' unexpired'
      : d.note || 'none',
  });
  return rows;
}

function isForeignLiveToken(ctx, name, token, opts) {
  if (!token || !ctx || !ctx.store || typeof ctx.store.getLive !== 'function') return false;
  let liveTok = null;
  try {
    const liveBlob = ctx.store.getLive();
    liveTok = liveBlob ? tokenOfBlob(liveBlob) : null;
  } catch {
    liveTok = null;
  }
  if (!liveTok || fp(liveTok) !== fp(token)) return false;
  let id = null;
  if (opts && opts.liveIdentity !== undefined) {
    id = typeof opts.liveIdentity === 'function' ? opts.liveIdentity(ctx) : opts.liveIdentity;
  } else {
    try {
      id = _identity.liveSync(ctx, { nowMs: opts && opts.nowMs });
    } catch {
      id = null;
    }
  }
  return Boolean(id && id.source && id.source !== 'label' && (id.unsaved || (id.name && id.name !== name)));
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
  const learned = state._shared && state._shared[mine] && state._shared[mine].owner;
  if (learned && names.indexOf(learned) !== -1) return { names: names, owner: learned };
  const own = function (n) {
    return !(state[n] && (state[n].source === 'web' || state[n].source === 'app-oauth') && state[n].usage);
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

// Which of the accounts that share one saved token does the token really belong to? The one whose OWN reading
// (desktop token or saved web session) shows the same weekly reset as the headers the token gives. Learned
// once per half hour, kept in the state file. -> the account name, or null when nothing decides it.
async function learnSharedOwner(ctx, group, token, opts) {
  opts = opts || {};
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const st = readState(ctx);
  st._shared = st._shared && typeof st._shared === 'object' ? st._shared : {};
  const key = fp(token);
  const prev = st._shared[key];
  if (prev && nowMs - prev.at < 30 * MIN && (prev.owner === null || group.indexOf(prev.owner) !== -1))
    return prev.owner;
  const weeklyMs = function (usage) {
    const w = usage ? _usage.windowsOf(usage).filter((x) => x.name === 'weekly')[0] : null;
    const t = w && w.resetsAt ? Date.parse(w.resetsAt) : NaN;
    return isFinite(t) ? t : null;
  };
  const r = await probeHeaders(token, Object.assign({}, opts, { nowMs: nowMs }));
  const want = weeklyMs(r.usage);
  let owner = null;
  if (want !== null)
    group.forEach(function (n) {
      const e = st[n];
      if (!e || !e.usage || (e.source !== 'app-oauth' && e.source !== 'web')) return;
      const t = weeklyMs(e.usage);
      if (t !== null && Math.abs(t - want) < 10 * MIN) owner = owner === null ? n : owner;
    });
  st._shared[key] = { at: nowMs, owner: owner };
  writeState(ctx, st);
  return owner;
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
  const cachedFp = entry.readingFp || (entry.source === 'headers' ? entry.fp : null);
  if (
    entry.usage &&
    cachedFp &&
    _usage.isForeignCacheEntry(ctx, name, { fp: cachedFp }, { nowMs: nowMs, liveIdentity: opts.liveIdentity })
  ) {
    delete entry.usage;
    delete entry.source;
    delete entry.at;
    delete entry.appLive;
    delete entry.readingFp;
    st[name] = entry;
    writeState(ctx, st);
  }
  const reasons = [];
  let labelMismatch = false;
  const keep = function (res) {
    st[name] = entry;
    writeState(ctx, st);
    return res;
  };

  if (entry.usage && !opts.force && entry.source && nowMs >= entry.at && nowMs - entry.at < INTERVAL_MS[entry.source]) {
    const hit = { usage: entry.usage, source: entry.source, readAt: entry.at, cached: true };
    if (entry.source === 'app-oauth' && entry.appLive === true) hit.appLive = true;
    if (entry.readingFp) hit.fp = entry.readingFp;
    return hit;
  }

  // 0. the desktop app's own profile-scoped login: live config first, then saved capture
  if (opts.desktop !== false) {
    const t = entry.tries['app-oauth'];
    if (t && t.until > nowMs && !opts.force)
      reasons.push('desktop token: retried after ' + new Date(t.until).toISOString());
    else {
      let r;
      try {
        r = await readViaDesktop(ctx, name, opts, nowMs);
      } catch (e) {
        r = { usage: null, reason: (e && e.message) || 'failed' };
      }
      if (r.usage) {
        entry.usage = r.usage;
        entry.source = 'app-oauth';
        entry.at = nowMs;
        if (r.appLive === true) entry.appLive = true;
        else delete entry.appLive;
        if (r.fp) entry.readingFp = r.fp;
        else delete entry.readingFp;
        delete entry.tries['app-oauth'];
        const res = { usage: r.usage, source: 'app-oauth', readAt: nowMs, cached: false };
        if (r.appLive === true) res.appLive = true;
        if (r.fp) res.fp = r.fp;
        return keep(res);
      }
      entry.tries['app-oauth'] = backoffUntil(entry, 'app-oauth', nowMs, null);
      reasons.push('desktop token: ' + r.reason);
    }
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
        delete entry.appLive;
        delete entry.readingFp;
        delete entry.tries.web;
        return keep({ usage: r.usage, source: 'web', readAt: nowMs, cached: false });
      }
      entry.tries.web = backoffUntil(entry, 'web', nowMs, null);
      reasons.push('browser session: ' + ((r && r.reason) || 'no reading'));
    }
  }

  // 2. the rate-limit headers, only for the account the token really belongs to
  if (opts.headers !== false && token) {
    if (isForeignLiveToken(ctx, name, token, Object.assign({}, opts, { nowMs: nowMs }))) {
      labelMismatch = true;
      reasons.push(_usage.LABEL_MISMATCH_REASON);
    } else {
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
            delete entry.appLive;
            entry.readingFp = _usage.tokenFp(token);
            delete entry.tries.headers;
            delete entry.dead;
            return keep({ usage: r.usage, source: 'headers', readAt: nowMs, cached: false, fp: entry.readingFp });
          }
          entry.tries.headers = backoffUntil(entry, 'headers', nowMs, r.retryAfterMs);
          if (r.dead) entry.dead = true;
          reasons.push('headers: ' + r.reason);
        }
      }
    }
  }
  const out = {
    usage: null,
    reason: labelMismatch ? _usage.LABEL_MISMATCH_REASON : reasons.join('; ') || 'no fallback source available',
  };
  if (labelMismatch) out.labelMismatch = true;
  entry.lastReason = out.reason;
  try {
    entry.proof = { at: nowMs, credentials: credentialProof(ctx, name, blob, opts) };
  } catch {
    /* best effort */
  }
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
    if (dead) {
      // the proof that every credential the machine holds for it was tried (readFallback keeps it)
      const e = readState(ctx)[n];
      const proof =
        e && e.proof && Array.isArray(e.proof.credentials)
          ? '; tried: ' + e.proof.credentials.map((c) => c.source + ' = ' + c.state).join(' | ')
          : '';
      steps.push({
        name: n,
        kind: 'login-dead',
        fix: 'keyflip login ' + n,
        text: dead + proof + '; one sign-in fixes it (the same as `claude /login`, then captured)',
      });
    }
  });
  for (const group of Array.from(seen.values())) {
    if (group.length < 2) continue;
    try {
      await learnSharedOwner(ctx, group, tokenOfBlob(ctx.store.getProfile(group[0])), opts);
    } catch {
      /* the previous rule stays */
    }
  }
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
  desktopTokens,
  desktopLiveTokens,
  credentialProof,
  probeHeaders,
  usageFromHeaders,
  sharedToken,
  ownerSteps,
  intervalMs,
  readState,
  forgetLoginFailure,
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
