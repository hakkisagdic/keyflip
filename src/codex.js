// ChatGPT / Codex surface adapter.
//
// The ChatGPT desktop app (bundle com.openai.codex) and the Codex CLI share ONE
// credential file: $CODEX_HOME/auth.json, default ~/.codex/auth.json (mode 0600).
// There is no separate app cookie login to swap: the app's Cookies DB holds only
// Cloudflare/analytics cookies, and the real ChatGPT session is this file.
//
// Shape (observed, not guessed):
//   { auth_mode: 'chatgpt'|'apikey', OPENAI_API_KEY: null|string,
//     tokens: { id_token, access_token, refresh_token, account_id },
//     last_refresh: ISO }
// The id_token carries the e-mail + plan claims; the access_token's `exp` is the
// usable expiry (~10 days). Codex rotates both tokens when it refreshes, so:
//   * a capture stores the raw file byte-for-byte (0600) — switching writes it back;
//   * the background refresh only touches the LIVE file, and only while neither
//     ChatGPT.app nor the Codex CLI is running (they rewrite the file on exit);
//   * a capture is updated when it shares the exact refresh-token lineage that was
//     just rotated — never refreshed on its own, so two copies cannot fight.
// Secrets live under <configDir>/surfaces/codex/<slug>/ (git-ignored as a whole);
// meta.json is secret-free. Nothing here ever prints or returns a token.
import fs from 'fs';
import path from 'path';
import os from 'os';
import { run as defaultRun } from './exec.js';
import { atomicWrite, writeJsonStable } from './fsutil.js';
import * as profiles from './profiles.js';
import * as _log from './log.js';
import * as backuprotate from './backuprotate.js';
import { compareBackupNames, writeNewBackup } from './backupnames.js';
import { isMissing, unreadable } from './readfault.js';
import * as _ownergate from './ownergate.js';

const SURFACE = 'codex';
const TOKEN_URL = 'https://auth.openai.com/oauth/token';
// Codex's public OAuth client id (present in the shipped binary; not a secret).
const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const DAY_MS = 24 * 60 * 60 * 1000;
const REFRESH_THRESHOLD_MS = DAY_MS; // refresh when < 24h of access token left
const STALE_AGE_DAYS = 8;
const REFRESH_TIMEOUT_MS = 10 * 1000;
// The server may have renewed the login before the answer was lost; the old refresh token is dead then.
const TIMED_OUT = 'token refresh timed out; if the next try is refused, a new sign-in may be needed';
const PROCESS_NAMES = ['ChatGPT', 'Codex', 'codex', 'codex-cli'];
const MIN_SECRET_LEN = 8;
const MIN_SECRET_PIECE_LEN = 12;
const PERCENT_ESCAPE_RE = /%[0-9a-fA-F]{2}/g;

function err(message, code) {
  const e = /** @type {any} */ (new Error(message));
  e.code = code || 'CODEX';
  return e;
}

function depsOf(d) {
  d = d || {};
  return {
    run: d.run || defaultRun,
    now:
      typeof d.now === 'function'
        ? d.now
        : d.now
          ? function () {
              return String(d.now);
            }
          : null,
    running: Array.isArray(d.running) ? d.running : null,
    fetch: d.fetch || null,
  };
}

function nowIso(deps) {
  return deps.now ? deps.now() : new Date().toISOString();
}

function clockMs(ctx, opts) {
  if (opts && opts.now !== undefined && opts.now !== null) {
    const v = typeof opts.now === 'function' ? opts.now() : opts.now;
    const ms = typeof v === 'number' ? v : new Date(v).getTime();
    if (Number.isFinite(ms)) return ms;
  }
  if (ctx && ctx.nowMs !== undefined && ctx.nowMs !== null) {
    const v = typeof ctx.nowMs === 'function' ? ctx.nowMs() : ctx.nowMs;
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return Date.now();
}

// ---- locations ---------------------------------------------------------------------------

function codexHome(ctx) {
  if (ctx && ctx.codexHome) return ctx.codexHome;
  const env = (ctx && ctx.env) || process.env;
  if (env && env.CODEX_HOME) return env.CODEX_HOME;
  return path.join((ctx && ctx.home) || os.homedir(), '.codex');
}

function authPath(ctx) {
  return path.join(codexHome(ctx), 'auth.json');
}

function surfaceRoot(ctx) {
  return path.join(ctx.configDir, 'surfaces', SURFACE);
}

function accountDir(ctx, slug) {
  return path.join(surfaceRoot(ctx), slug);
}

// ---- small parsers -----------------------------------------------------------------------

// eslint-disable-next-line no-control-regex
const CTRL = /[\u0000-\u001f\u007f]/g;

function safeStr(v, max) {
  if (typeof v !== 'string') return null;
  const s = v.replace(CTRL, '').trim();
  return s ? s.slice(0, max || 200) : null;
}

function normalizeEmail(v) {
  const s = safeStr(v, 320);
  return s ? s.toLowerCase() : null;
}

function decodeJwt(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    const b = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const obj = JSON.parse(Buffer.from(b, 'base64').toString('utf8'));
    return obj && typeof obj === 'object' ? obj : null;
  } catch (e) {
    return null;
  }
}

// Public identity from a parsed auth.json. Never includes a token.
function identityFromAuth(auth) {
  if (!auth || typeof auth !== 'object') return null;
  const tokens = auth.tokens && typeof auth.tokens === 'object' ? auth.tokens : {};
  const id = decodeJwt(tokens.id_token) || {};
  const access = decodeJwt(tokens.access_token) || {};
  const idAuth = id['https://api.openai.com/auth'] || {};
  const acAuth = access['https://api.openai.com/auth'] || {};
  const exp = Number(access.exp) || Number(id.exp) || 0;
  return {
    email: normalizeEmail(safeSecretFreeStr(id.email, auth, 320)),
    name: safeSecretFreeStr(id.name, auth),
    accountId:
      safeSecretFreeStr(tokens.account_id, auth) ||
      safeSecretFreeStr(acAuth.chatgpt_account_id, auth) ||
      safeSecretFreeStr(idAuth.chatgpt_account_id, auth),
    plan: safeSecretFreeStr(acAuth.chatgpt_plan_type, auth) || safeSecretFreeStr(idAuth.chatgpt_plan_type, auth),
    userId: safeSecretFreeStr(acAuth.chatgpt_user_id, auth) || safeSecretFreeStr(idAuth.chatgpt_user_id, auth),
    authMode: safeSecretFreeStr(auth.auth_mode, auth),
    expiresAt: exp ? new Date(exp * 1000).toISOString() : null,
    hasRefreshToken: typeof tokens.refresh_token === 'string' && !!tokens.refresh_token,
    hasApiKey: typeof auth.OPENAI_API_KEY === 'string' && !!auth.OPENAI_API_KEY,
  };
}

// Read auth.json without ever throwing at the caller. `raw`/`rawBytes` stay in-process.
function readAuthFile(file) {
  let rawBytes;
  try {
    rawBytes = fs.readFileSync(file);
  } catch (e) {
    if (e && e.code === 'ENOENT')
      return { present: false, raw: null, rawBytes: null, auth: null, identity: null, error: null };
    return { present: false, raw: null, rawBytes: null, auth: null, identity: null, error: e.message };
  }
  const raw = rawBytes.toString('utf8');
  let auth;
  try {
    auth = JSON.parse(raw);
  } catch (e) {
    return {
      present: true,
      raw: raw,
      rawBytes: rawBytes,
      auth: null,
      identity: null,
      error: 'auth.json is not valid JSON',
    };
  }
  if (!auth || typeof auth !== 'object' || Array.isArray(auth)) {
    return {
      present: true,
      raw: raw,
      rawBytes: rawBytes,
      auth: null,
      identity: null,
      error: 'auth.json is not a JSON object',
    };
  }
  return { present: true, raw: raw, rawBytes: rawBytes, auth: auth, identity: identityFromAuth(auth), error: null };
}

function readMeta(ctx, slug) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(accountDir(ctx, slug), 'meta.json'), 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : null;
  } catch (e) {
    return null;
  }
}

// ---- process detection -------------------------------------------------------------------

// ChatGPT.app and the Codex CLI both own the file; either can rewrite it on exit.
function runningProcesses(ctx, opts) {
  const deps = depsOf(opts);
  if (deps.running) return deps.running.slice();
  const platform = (ctx && ctx.platform) || process.platform;
  const found = [];
  if (platform === 'win32') {
    PROCESS_NAMES.forEach(function (name) {
      const r = deps.run('tasklist', ['/FI', 'IMAGENAME eq ' + name + '.exe'], undefined, { timeoutMs: 5000 });
      if (r && r.code === 0 && new RegExp('\\b' + name + '\\.exe\\b', 'i').test(r.stdout || '')) found.push(name);
    });
    return found;
  }
  const pgrep = platform === 'darwin' ? '/usr/bin/pgrep' : 'pgrep';
  PROCESS_NAMES.forEach(function (name) {
    const r = deps.run(pgrep, ['-x', name], undefined, { timeoutMs: 5000 });
    if (r && r.code === 0) found.push(name);
  });
  return found;
}

// ---- expiry / refresh --------------------------------------------------------------------

function needsRefresh(auth, opts) {
  opts = opts || {};
  const id = identityFromAuth(auth);
  const thresholdMs = opts.thresholdMs === undefined ? REFRESH_THRESHOLD_MS : opts.thresholdMs;
  if (!id || !id.expiresAt) return { needs: false, reason: 'no-expiry', expiresAt: null, msLeft: null };
  if (id.authMode === 'apikey' || !id.hasRefreshToken) {
    return { needs: false, reason: 'not-refreshable', expiresAt: id.expiresAt, msLeft: null };
  }
  const nowMs = opts.now ? new Date(opts.now).getTime() : Date.now();
  const msLeft = new Date(id.expiresAt).getTime() - nowMs;
  return {
    needs: msLeft <= thresholdMs,
    reason: msLeft <= 0 ? 'expired' : msLeft <= thresholdMs ? 'expiring' : 'fresh',
    expiresAt: id.expiresAt,
    msLeft: msLeft,
  };
}

function normalizePercentEscapes(s) {
  return s.replace(PERCENT_ESCAPE_RE, function (m) {
    return m.toUpperCase();
  });
}

function secretStrings(auth) {
  const seen = new Set();
  if (!auth || typeof auth !== 'object') return [];
  const add = function (v) {
    if (typeof v !== 'string') return;
    if (v.trim().length < MIN_SECRET_LEN) return;
    seen.add(v);
    try {
      const enc = encodeURIComponent(v);
      if (enc && enc !== v) seen.add(enc);
    } catch {
      /* malformed surrogate */
    }
    try {
      const formEnc = new URLSearchParams([['x', v]]).toString().slice(2);
      if (formEnc && formEnc !== v) seen.add(formEnc);
    } catch {
      /* ignore */
    }
  };
  add(auth.OPENAI_API_KEY);
  const t = auth.tokens && typeof auth.tokens === 'object' ? auth.tokens : null;
  if (t) {
    add(t.refresh_token);
    add(t.access_token);
    add(t.id_token);
  }
  return Array.from(seen).sort(function (a, b) {
    return b.length - a.length;
  });
}

function buildSecretMatcher(auth) {
  const secrets = secretStrings(auth);
  if (!secrets.length) return null;
  const shortSet = new Set();
  const windows = new Set();
  for (let i = 0; i < secrets.length; i++) {
    const w = normalizePercentEscapes(secrets[i]);
    if (w.length < MIN_SECRET_PIECE_LEN) {
      shortSet.add(w);
    } else {
      for (let j = 0; j <= w.length - MIN_SECRET_PIECE_LEN; j++) {
        windows.add(w.slice(j, j + MIN_SECRET_PIECE_LEN));
      }
    }
  }
  return { shortWritings: Array.from(shortSet), windows: windows };
}

function markSpan(marked, start, end, posMap) {
  const from = posMap ? posMap[start] : start;
  const to = posMap ? posMap[end - 1] : end - 1;
  for (let k = from; k <= to; k++) marked[k] = 1;
}

function markMatchesInNormalized(norm, matcher, marked, posMap) {
  for (let i = 0; i < matcher.shortWritings.length; i++) {
    const w = matcher.shortWritings[i];
    let pos = 0;
    while (pos <= norm.length - w.length) {
      const idx = norm.indexOf(w, pos);
      if (idx === -1) break;
      markSpan(marked, idx, idx + w.length, posMap);
      pos = idx + 1;
    }
  }
  if (matcher.windows.size && norm.length >= MIN_SECRET_PIECE_LEN) {
    for (let i = 0; i <= norm.length - MIN_SECRET_PIECE_LEN; i++) {
      if (matcher.windows.has(norm.slice(i, i + MIN_SECRET_PIECE_LEN))) {
        markSpan(marked, i, i + MIN_SECRET_PIECE_LEN, posMap);
      }
    }
  }
}

function stripSecrets(text, auth) {
  const s = String(text || '');
  if (!s) return s;
  const matcher = buildSecretMatcher(auth);
  if (!matcher) return s;
  const marked = new Uint8Array(s.length);

  markMatchesInNormalized(normalizePercentEscapes(s), matcher, marked, null);

  let hasCtrl = false;
  const noCtrlChars = [];
  const posMap = [];
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      hasCtrl = true;
    } else {
      noCtrlChars.push(s[i]);
      posMap.push(i);
    }
  }
  if (hasCtrl && noCtrlChars.length >= MIN_SECRET_LEN) {
    markMatchesInNormalized(normalizePercentEscapes(noCtrlChars.join('')), matcher, marked, posMap);
  }

  let anyMarked = false;
  for (let i = 0; i < marked.length; i++) {
    if (marked[i]) {
      anyMarked = true;
      break;
    }
  }
  if (!anyMarked) return s;

  let out = '';
  let i = 0;
  while (i < s.length) {
    if (marked[i]) {
      out += '[redacted]';
      while (i < s.length && marked[i]) i++;
    } else {
      const start = i;
      while (i < s.length && !marked[i]) i++;
      out += s.slice(start, i);
    }
  }
  return out;
}

function safeSecretFreeStr(v, auth, max) {
  if (typeof v !== 'string') return null;
  const cleaned = stripSecrets(v, auth).replace(CTRL, '').trim();
  if (!cleaned) return null;
  return stripSecrets(cleaned, auth).slice(0, max || 200);
}

function rawErrorText(e) {
  if (e && typeof e.message === 'string') return e.message;
  if (typeof e === 'string') return e;
  if (e == null || (typeof e === 'object' && e.toString === Object.prototype.toString)) return '';
  try {
    return String(e);
  } catch {
    return '';
  }
}

function extractRefreshError(payload, auth) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { combined: '', detail: '' };
  }
  let rawCode = '';
  let rawMessage = '';
  let code = '';
  let message = '';
  const e = payload.error;
  if (typeof e === 'string') {
    rawCode = e;
    code = safeSecretFreeStr(e, auth, 200) || '';
  } else if (e && typeof e === 'object' && !Array.isArray(e)) {
    rawCode =
      typeof e.code === 'string' && e.code.trim() ? e.code : typeof e.type === 'string' && e.type.trim() ? e.type : '';
    if (rawCode) code = safeSecretFreeStr(rawCode, auth, 200) || '';
    if (typeof e.message === 'string') {
      rawMessage = e.message;
      message = safeSecretFreeStr(e.message, auth, 400) || '';
    }
  }
  const rawDesc = typeof payload.error_description === 'string' ? payload.error_description : '';
  const desc = rawDesc ? safeSecretFreeStr(rawDesc, auth, 400) || '' : '';
  if (!message && desc) {
    message = desc;
  } else if (message && desc && desc !== message) {
    message = message + '; ' + desc;
  }
  const parts = [];
  if (code) parts.push(code);
  if (message && message !== code) parts.push(message);
  const detail = safeSecretFreeStr(parts.join(': '), auth, 200) || '';
  const rawParts = [];
  if (rawCode) rawParts.push(rawCode);
  if (rawMessage) rawParts.push(rawMessage);
  if (rawDesc) rawParts.push(rawDesc);
  const combined = rawParts.join(' ').toLowerCase();
  return { combined: combined, detail: detail };
}

// POST the refresh_token grant and write the merged auth.json (0600).
// Returns the public outcome only; the caller gets the previous refresh token in
// `previousRefreshToken` solely to propagate the same lineage to captures.
async function refreshAuth(opts) {
  opts = opts || {};
  const file = opts.authPath;
  if (!file) throw err('refreshAuth needs authPath', 'CODEX_REFRESH');
  const read = opts.auth ? { auth: opts.auth } : readAuthFile(file);
  const auth = read.auth;
  if (!auth || typeof auth !== 'object')
    throw err('cannot refresh: ' + file + ' is missing or unreadable', 'CODEX_REFRESH');
  const tokens = auth.tokens && typeof auth.tokens === 'object' ? auth.tokens : {};
  if (typeof tokens.refresh_token !== 'string' || !tokens.refresh_token) {
    throw err('cannot refresh: auth.json holds no refresh_token (API-key or signed-out login)', 'CODEX_NO_REFRESH');
  }
  const fetchFn = opts.fetch || globalThis.fetch;
  if (typeof fetchFn !== 'function') throw err('cannot refresh: no fetch available', 'CODEX_NO_FETCH');
  const timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : REFRESH_TIMEOUT_MS;
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: tokens.refresh_token,
    client_id: CLIENT_ID,
  });
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  let timedOut = false;
  const timeoutPromise = new Promise(function (_, reject) {
    timer = setTimeout(function () {
      timedOut = true;
      if (ac) ac.abort();
      const te = err(TIMED_OUT, 'CODEX_REFRESH_TRANSIENT');
      te.timedOut = true;
      te.transient = true;
      te.refused = false;
      te.httpStatus = null;
      reject(te);
    }, timeoutMs);
    // Not unref'd: when fetch holds no socket, this timer alone keeps the process up until the answer is known.
    // The finally below clears it.
  });
  const fetchPromise = Promise.resolve().then(async function () {
    const r = await fetchFn(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: body.toString(),
      signal: ac ? ac.signal : undefined,
    });
    let payload;
    try {
      payload = await r.json();
    } catch {
      payload = null;
    }
    return { resp: r, payload: payload };
  });
  fetchPromise.catch(function () {
    /* prevent unhandled rejection when timeout wins the race */
  });
  let resp;
  let payload;
  try {
    const res = await Promise.race([fetchPromise, timeoutPromise]);
    resp = res.resp;
    payload = res.payload;
  } catch (e) {
    if (timedOut || (e && e.timedOut)) {
      const te = err(TIMED_OUT, 'CODEX_REFRESH_TRANSIENT');
      te.timedOut = true;
      te.transient = true;
      te.refused = false;
      te.httpStatus = null;
      throw te;
    }
    const msg = safeSecretFreeStr(rawErrorText(e), auth, 200) || 'network error';
    const ne = err('token refresh request failed: ' + msg, 'CODEX_REFRESH_TRANSIENT');
    ne.transient = true;
    ne.refused = false;
    ne.httpStatus = null;
    throw ne;
  } finally {
    if (timer) clearTimeout(timer);
  }
  const httpStatus = resp && typeof resp.status === 'number' ? resp.status : 0;
  if (!resp || !resp.ok || !payload || typeof payload.access_token !== 'string' || !payload.access_token) {
    const errInfo = extractRefreshError(payload, auth);
    const isRefusedPayload =
      /invalid_grant|revoked|reused|refresh_token_reused|token_revoked|invalid_token|expired_token/.test(
        errInfo.combined,
      );
    const isRefused =
      httpStatus === 400 || httpStatus === 401 || (httpStatus >= 400 && httpStatus < 500 && isRefusedPayload);
    const detail = errInfo.detail ? ': ' + errInfo.detail : '';
    const ex = err(
      'token refresh rejected (HTTP ' + httpStatus + ')' + detail,
      isRefused ? 'CODEX_REFRESH_REFUSED' : 'CODEX_REFRESH_TRANSIENT',
    );
    ex.httpStatus = httpStatus;
    ex.refused = isRefused;
    ex.transient = !isRefused;
    throw ex;
  }
  const merged = Object.assign({}, auth, {
    tokens: Object.assign({}, tokens, {
      access_token: payload.access_token,
      refresh_token:
        typeof payload.refresh_token === 'string' && payload.refresh_token
          ? payload.refresh_token
          : tokens.refresh_token,
      id_token: typeof payload.id_token === 'string' && payload.id_token ? payload.id_token : tokens.id_token,
    }),
    last_refresh: opts.now || new Date().toISOString(),
  });
  // The server has already ended the old refresh token: the saved copy comes first, so that a live file that cannot be
  // written does not lose the only new one. `keep` never throws; it returns the names of the copies that hold it.
  const kept = (typeof opts.keep === 'function' && opts.keep(merged)) || [];
  try {
    atomicWrite(file, JSON.stringify(merged, null, 2), 0o600);
  } catch (e) {
    throw liveWriteError(file, kept, e);
  }
  const id = identityFromAuth(merged);
  return {
    ok: true,
    auth: merged,
    expiresAt: id ? id.expiresAt : null,
    rotatedRefreshToken: typeof payload.refresh_token === 'string' && payload.refresh_token !== tokens.refresh_token,
    previousRefreshToken: tokens.refresh_token,
  };
}

function errCode(e) {
  return e && typeof e.code === 'string' ? ' (' + e.code + ')' : '';
}

// The login was renewed and the live file could not take it: says where the new one is.
function liveWriteError(file, kept, cause) {
  const ex = err(
    'the login was renewed, but ' +
      file +
      ' could not be written' +
      errCode(cause) +
      (kept.length
        ? ". The renewed login is kept in the saved copy '" +
          kept[0] +
          "': run `keyflip chatgpt switch " +
          kept[0] +
          '` once the file can be written.'
        : '. The renewed login could not be kept: a new sign-in may be needed.'),
    'CODEX_LIVE_WRITE',
  );
  ex.kept = kept;
  ex.writeCode = (cause && cause.code) || null;
  return ex;
}

// The saved copy of the live account that was refreshed after the live file was, or null: a renewed login whose live
// write failed. The live file then holds a refresh token the server has already replaced; it must neither overwrite
// that copy nor be offered to the server again.
//
// A live file that does not say when it was refreshed is compared by the end of its access token, and counts as older
// when that is not known either: both callers keep the live login in a backup, while a saved copy written over is gone.
function newerSavedCopy(ctx, live) {
  if (!live || !live.auth) return null;
  const liveMs = Date.parse(live.auth.last_refresh || '');
  const dated = Number.isFinite(liveMs);
  const liveEnd = Date.parse((live.identity && live.identity.expiresAt) || '');
  const liveToken = live.auth.tokens && live.auth.tokens.refresh_token;
  let best = null;
  let bestMs = dated ? liveMs : -Infinity;
  listCaptureSlugs(ctx).forEach(function (slug) {
    const read = readAuthFile(path.join(accountDir(ctx, slug), 'auth.json'));
    const id = read.identity;
    const meta = readMeta(ctx, slug) || {};
    if (!read.auth || !id || !id.hasRefreshToken || id.authMode === 'apikey' || meta.refused === true) return;
    if (!isSameLiveAccount(savedLogin(read, meta), live)) return;
    const ms = Date.parse(read.auth.last_refresh || '');
    if (!(ms > bestMs)) return;
    // the same token is the same login; a comparison with an unknown end is never true
    if (!dated && (read.auth.tokens.refresh_token === liveToken || Date.parse(id.expiresAt || '') < liveEnd)) return;
    best = { slug: slug, read: read };
    bestMs = ms;
  });
  return best;
}

// No saved copy took the renewed login either: a backup file is the last place that can hold it. Returns the error to
// throw: one that names the backup, or `cause` when that could not be written too.
function keepRenewedInBackup(ctx, renewed, file, cause, deps) {
  let backup;
  try {
    backup = backupLiveAuth(ctx, { raw: JSON.stringify(renewed, null, 2) }, deps);
  } catch {
    return cause;
  }
  const ex = err(
    'the login was renewed, but ' +
      file +
      ' could not be written' +
      (cause.writeCode ? ' (' + cause.writeCode + ')' : '') +
      '. The renewed login is kept in a backup' +
      restoreHint(backup),
    'CODEX_LIVE_WRITE',
  );
  ex.kept = [];
  ex.backup = backup;
  return ex;
}

// The daemon path: refresh ONLY the live file, never a dormant capture, and never
// while an owner process is running. A capture whose refresh token is the exact
// one just rotated is updated in place so the saved copy stays usable.
async function refreshLive(ctx, opts) {
  opts = opts || {};
  const deps = depsOf(opts);
  const file = authPath(ctx);
  const live = readAuthFile(file);
  if (!live.present) return { ok: false, skipped: 'no-live-auth', path: file };
  if (!live.auth) return { ok: false, skipped: 'unreadable', path: file, error: live.error };
  const due = needsRefresh(live.auth, { now: opts.now, thresholdMs: opts.thresholdMs });
  if (!opts.force && !due.needs) {
    return {
      ok: true,
      skipped: 'not-due',
      path: file,
      reason: due.reason,
      expiresAt: due.expiresAt,
      msLeft: due.msLeft,
    };
  }
  const running = runningProcesses(ctx, deps);
  if (running.length) {
    return { ok: false, skipped: 'running', path: file, running: running };
  }
  const newer = newerSavedCopy(ctx, live);
  if (newer) {
    // an earlier refresh could keep its result only in the saved copy: put it in place, the live token is dead.
    // That is an inference (a sign-in on another machine is newer too), so the live login is backed up first, and
    // without a backup it stays.
    const backup = backupLiveAuth(ctx, live, deps);
    atomicWrite(file, newer.read.rawBytes, 0o600);
    return {
      ok: true,
      refreshed: true,
      path: file,
      expiresAt: newer.read.identity.expiresAt,
      rotatedRefreshToken: false,
      updatedCaptures: [],
      restoredFrom: newer.slug,
      backup: backup,
    };
  }
  const at = nowIso(deps);
  const updatedCaptures = [];
  const oldToken = live.auth.tokens && live.auth.tokens.refresh_token;
  let renewed = null;
  const keep = function (auth) {
    renewed = auth;
    listCaptureSlugs(ctx).forEach(function (slug) {
      const captured = readAuthFile(path.join(accountDir(ctx, slug), 'auth.json'));
      const t = captured.auth && captured.auth.tokens;
      if (!t || t.refresh_token !== oldToken) return;
      try {
        atomicWrite(path.join(accountDir(ctx, slug), 'auth.json'), JSON.stringify(auth, null, 2), 0o600);
        updatedCaptures.push(slug);
        const prev = readMeta(ctx, slug) || {};
        const id = identityFromAuth(auth);
        writeJsonStable(
          path.join(accountDir(ctx, slug), 'meta.json'),
          {
            schemaVersion: 1,
            tool: SURFACE,
            slug: slug,
            email: prev.email || (id && id.email) || '',
            accountId: prev.accountId || (id && id.accountId) || null,
            plan: prev.plan || (id && id.plan) || null,
            authMode: (id && id.authMode) || prev.authMode || null,
            capturedAt: at,
            updatedAt: at,
            expiresAt: id ? id.expiresAt : null,
            source: prev.source || 'live',
          },
          0o600,
        );
      } catch (e) {
        /* a read-only or half-written capture must not undo a good live refresh */
      }
    });
    return updatedCaptures;
  };
  let r;
  try {
    r = await refreshAuth({ authPath: file, auth: live.auth, fetch: deps.fetch, now: at, keep: keep });
  } catch (e) {
    if (!e || e.code !== 'CODEX_LIVE_WRITE' || updatedCaptures.length) throw e;
    throw keepRenewedInBackup(ctx, renewed, file, e, deps);
  }
  return {
    ok: true,
    refreshed: true,
    path: file,
    expiresAt: r.expiresAt,
    rotatedRefreshToken: r.rotatedRefreshToken,
    updatedCaptures: updatedCaptures,
  };
}

// ---- captures ----------------------------------------------------------------------------

function listCaptureSlugs(ctx) {
  let entries;
  try {
    entries = fs.readdirSync(surfaceRoot(ctx), { withFileTypes: true });
  } catch (e) {
    return [];
  }
  return entries
    .filter(function (e) {
      return e.isDirectory() && e.name[0] !== '.';
    })
    .map(function (e) {
      return e.name;
    });
}

function refreshTokenOf(read) {
  const t = read && read.auth && read.auth.tokens;
  return (t && typeof t === 'object' && typeof t.refresh_token === 'string' && t.refresh_token) || null;
}

// What a saved copy says about whose login it is.
function savedLogin(read, meta) {
  const id = (read && read.identity) || {};
  return {
    email: normalizeEmail(meta && meta.email) || id.email || null,
    accountId: id.accountId || safeStr(meta && meta.accountId) || null,
    userId: id.userId || null,
    token: refreshTokenOf(read),
  };
}

// Is the live login the one of this saved copy? The account id names a workspace, and its members share it, so it can
// only speak against a match. Where one side has no e-mail, the person's own id or the very same token decides; with
// neither it is not known, and that is a no: each caller then leaves both logins as they are.
function isSameLiveAccount(saved, live) {
  const liveId = live && live.auth && live.identity;
  if (!liveId || liveId.authMode === 'apikey') return false;
  if (saved.email && liveId.email) return sameCodexLogin(saved, liveId.email, liveId.accountId);
  if (saved.token && saved.token === refreshTokenOf(live)) return true;
  if (saved.accountId && liveId.accountId && saved.accountId !== liveId.accountId) return false;
  return !!(saved.userId && liveId.userId && saved.userId === liveId.userId);
}

// Decide whether a saved copy's refresh token may already be revoked.
// All token comparisons stay inside this function: neither a token, nor a hash,
// nor its length ever leaves.
function stalenessForCapture(stored, id, meta, authMode, capturedMs, rawAgeDays, live) {
  if (authMode === 'apikey' || !id.hasRefreshToken) {
    return { maybeStale: false, staleReason: null };
  }
  if (live && live.present && isSameLiveAccount(savedLogin(stored, meta), live)) {
    const storedTokens =
      stored.auth && stored.auth.tokens && typeof stored.auth.tokens === 'object' ? stored.auth.tokens : null;
    const liveTokens = live.auth.tokens && typeof live.auth.tokens === 'object' ? live.auth.tokens : null;
    const storedRefresh =
      storedTokens && typeof storedTokens.refresh_token === 'string' ? storedTokens.refresh_token : null;
    const liveRefresh = liveTokens && typeof liveTokens.refresh_token === 'string' ? liveTokens.refresh_token : null;
    if (storedRefresh && liveRefresh && liveRefresh !== storedRefresh) {
      return { maybeStale: true, staleReason: 'live refresh token changed' };
    }
    const liveRefreshMs = live.auth.last_refresh ? Date.parse(live.auth.last_refresh) : NaN;
    const storedRefreshMs = stored.auth && stored.auth.last_refresh ? Date.parse(stored.auth.last_refresh) : NaN;
    const baseRefreshMs = Number.isFinite(storedRefreshMs) ? storedRefreshMs : capturedMs;
    if (Number.isFinite(liveRefreshMs) && Number.isFinite(baseRefreshMs) && liveRefreshMs > baseRefreshMs) {
      return { maybeStale: true, staleReason: 'live last_refresh is newer' };
    }
  }
  if (rawAgeDays !== null && rawAgeDays > STALE_AGE_DAYS) {
    return { maybeStale: true, staleReason: 'older than ' + STALE_AGE_DAYS + ' days' };
  }
  return { maybeStale: false, staleReason: null };
}

// Meta is optional: captures made before this adapter existed only have auth.json,
// and the identity is still recoverable from the stored JWT.
function captureInfo(ctx, slug, opts) {
  opts = opts || {};
  const nowMs = clockMs(ctx, opts);
  const live = opts.live !== undefined ? opts.live : readAuthFile(authPath(ctx));
  const dir = accountDir(ctx, slug);
  const meta = readMeta(ctx, slug) || {};
  const stored = readAuthFile(path.join(dir, 'auth.json'));
  const id = stored.identity || {};
  let capturedAt = meta.capturedAt || null;
  if (!capturedAt) {
    try {
      capturedAt = fs.statSync(path.join(dir, 'auth.json')).mtime.toISOString();
    } catch (e) {
      capturedAt = null;
    }
  }
  const capturedMs = capturedAt ? Date.parse(capturedAt) : NaN;
  const rawAgeDays = Number.isFinite(capturedMs) ? Math.max(0, (nowMs - capturedMs) / DAY_MS) : null;
  const ageDays = rawAgeDays !== null ? Math.round(rawAgeDays * 10) / 10 : null;
  const email = normalizeEmail(meta.email) || id.email || '';
  const accountId = meta.accountId || id.accountId || null;
  const authMode = meta.authMode || id.authMode || null;
  const stale = stalenessForCapture(stored, id, meta, authMode, capturedMs, rawAgeDays, live);
  const due = stored.auth
    ? needsRefresh(stored.auth, { now: nowMs })
    : { needs: false, reason: 'missing', expiresAt: null };
  return {
    tool: SURFACE,
    slug: slug,
    email: email,
    accountId: accountId,
    plan: meta.plan || id.plan || null,
    authMode: authMode,
    capturedAt: capturedAt,
    ageDays: ageDays,
    maybeStale: stale.maybeStale,
    staleReason: stale.staleReason,
    expiresAt: id.expiresAt || meta.expiresAt || null,
    usable: !!(stored.auth && (id.hasApiKey || id.hasRefreshToken || id.expiresAt)),
    needsRefresh: due.needs,
    refreshReason: due.reason,
    refused: meta.refused === true,
    refusedAt: meta.refused === true ? meta.refusedAt || null : null,
    refusedReason: meta.refused === true ? meta.refusedReason || null : null,
    bytes: stored.raw ? Buffer.byteLength(stored.raw) : 0,
  };
}

function listCaptures(ctx, opts) {
  opts = opts || {};
  const nowMs = clockMs(ctx, opts);
  const live = opts.live !== undefined ? opts.live : readAuthFile(authPath(ctx));
  return listCaptureSlugs(ctx)
    .map(function (slug) {
      return captureInfo(ctx, slug, { now: nowMs, live: live });
    })
    .sort(function (a, b) {
      return a.slug.localeCompare(b.slug);
    });
}

function resolveCapture(ctx, arg) {
  if (arg == null) return null;
  const accounts = listCaptures(ctx);
  const s = String(arg);
  if (/^[0-9]+$/.test(s)) {
    const i = parseInt(s, 10);
    return i >= 1 && i <= accounts.length ? accounts[i - 1].slug : null;
  }
  for (let i = 0; i < accounts.length; i++) if (accounts[i].slug === s) return accounts[i].slug;
  const lower = s.toLowerCase();
  for (let i = 0; i < accounts.length; i++) if (accounts[i].slug.toLowerCase() === lower) return accounts[i].slug;
  const email = normalizeEmail(s);
  for (let i = 0; i < accounts.length; i++)
    if (accounts[i].email && accounts[i].email === email) return accounts[i].slug;
  return null;
}

// Same login when the normalized e-mails match. When both sides have an accountId
// it must match too: a shared e-mail must not overwrite a different account.
function sameCodexLogin(hit, email, accountId) {
  if (!email || !hit || !hit.email || hit.email !== email) return false;
  if (accountId && hit.accountId && hit.accountId !== accountId) return false;
  return true;
}

function slugFor(ctx, name, email, accountId) {
  const normalized = normalizeEmail(email);
  const accounts = listCaptures(ctx);
  const base = profiles.sanitizeName(name || normalized || 'codex');
  // No explicit name: refresh an existing capture of this login in place, even
  // when it was stored under a custom slug. A collision-chain slug (base, base-2,
  // …) still wins when one exists, so today's auto-named capture stays the one
  // that is updated. Any other duplicate is left on disk.
  if (!name && normalized) {
    const matches = accounts.filter(function (a) {
      return sameCodexLogin(a, normalized, accountId);
    });
    if (matches.length) {
      let candidate = base;
      for (let n = 2; n <= accounts.length + 2; n++) {
        const onChain = matches.filter(function (a) {
          return a.slug === candidate;
        })[0];
        if (onChain) return onChain.slug;
        const occupied = accounts.filter(function (a) {
          return a.slug === candidate;
        })[0];
        if (!occupied) break;
        candidate = base + '-' + n;
      }
      return matches[0].slug;
    }
  }
  let candidate = base;
  for (let n = 2; ; n++) {
    const hit = accounts.filter(function (a) {
      return a.slug === candidate;
    })[0];
    if (!hit) return candidate;
    // Explicit name keeps the old rule (e-mail match refreshes that slug).
    // With no name, a same-e-mail hit is a different account when accountIds disagree.
    if (name && normalized && hit.email && hit.email === normalized) return candidate;
    if (!name && sameCodexLogin(hit, normalized, accountId)) return candidate;
    candidate = base + '-' + n;
  }
}

// Capture the live auth.json. `name` overrides the slug. With no name, refresh
// an existing capture of the same normalized e-mail in place (same accountId
// when both have one) so a custom slug keeps the rotated login; otherwise the
// e-mail local part wins (matching the existing hasanugur / ozguraric captures).
function capture(ctx, opts) {
  opts = opts || {};
  const deps = depsOf(opts);
  const live = readAuthFile(authPath(ctx));
  if (!live.present) {
    throw err(
      'no live ChatGPT/Codex login at ' + authPath(ctx) + ' — sign in with ChatGPT.app or run `codex login` first.',
      'CODEX_NO_LIVE',
    );
  }
  if (!live.auth) throw err('live auth.json is unreadable: ' + (live.error || 'unknown error'), 'CODEX_CORRUPT');
  const id = live.identity || {};
  const email = normalizeEmail(opts.email) || id.email;
  if (!opts.name && !email) {
    throw err(
      'could not detect the account e-mail from auth.json; pass a name: keyflip chatgpt capture <name>',
      'CODEX_NO_EMAIL',
    );
  }
  // The stored bytes are the live file, so its accountId wins. opts.accountId
  // fills in when the file itself carries none (switchTo passes the live one).
  const accountId = id.accountId || safeSecretFreeStr(opts.accountId, live.auth) || null;
  const slug = slugFor(ctx, opts.name, email, accountId);
  const dir = accountDir(ctx, slug);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch (e) {
    /* best effort */
  }
  atomicWrite(path.join(dir, 'auth.json'), live.raw, 0o600);
  const prev = readMeta(ctx, slug) || {};
  const at = nowIso(deps);
  const meta = {
    schemaVersion: 1,
    tool: SURFACE,
    slug: slug,
    email: email || prev.email || '',
    accountId: id.accountId || prev.accountId || null,
    plan: id.plan || prev.plan || null,
    authMode: id.authMode || prev.authMode || null,
    capturedAt: at,
    updatedAt: at,
    expiresAt: id.expiresAt || null,
    source: opts.source || prev.source || 'live',
  };
  writeJsonStable(path.join(dir, 'meta.json'), meta);
  return {
    slug: slug,
    email: meta.email,
    plan: meta.plan,
    capturedAt: meta.capturedAt,
    expiresAt: meta.expiresAt,
    source: meta.source,
  };
}

function removeCapture(ctx, slug) {
  const dir = accountDir(ctx, slug);
  if (!fs.existsSync(dir)) throw err('no capture for ' + SURFACE + '/' + slug, 'CODEX_NOT_FOUND');
  _ownergate.need(ctx, 'remove', 'chatgpt/' + slug, 'ChatGPT/Codex: ' + slug);
  fs.rmSync(dir, { recursive: true, force: true });
  return { removed: slug };
}

// ---- live status -------------------------------------------------------------------------

function newestCaptureSlug(ctx, accounts) {
  if (!accounts || !accounts.length) return null;
  const usable = accounts.filter(function (a) {
    return a.usable;
  });
  const pool = usable.length ? usable : accounts;
  let best = null;
  let bestMs = -Infinity;
  pool.forEach(function (a) {
    let ts = a.capturedAt ? Date.parse(a.capturedAt) : NaN;
    if (!Number.isFinite(ts)) {
      const meta = readMeta(ctx, a.slug);
      if (meta && meta.updatedAt) ts = Date.parse(meta.updatedAt);
    }
    const score = Number.isFinite(ts) ? ts : -Infinity;
    if (!best || score > bestMs) {
      best = a.slug;
      bestMs = score;
    }
  });
  return best;
}

function status(ctx, opts) {
  const deps = depsOf(opts);
  const file = authPath(ctx);
  const live = readAuthFile(file);
  const nowMs = clockMs(ctx, opts);
  const id = live.identity;
  const due = live.auth ? needsRefresh(live.auth, { now: nowMs }) : null;
  const accounts = listCaptures(ctx, { now: nowMs, live: live });
  const liveMissing = !live.present && !live.error;
  const suggest = liveMissing && accounts.length ? newestCaptureSlug(ctx, accounts) : null;
  return {
    tool: SURFACE,
    path: file,
    signedIn: !!(live.present && live.auth),
    liveMissing: liveMissing,
    suggest: suggest,
    live:
      live.present && live.auth
        ? {
            email: id.email,
            accountId: id.accountId,
            plan: id.plan,
            authMode: id.authMode,
            expiresAt: id.expiresAt,
            hasRefreshToken: id.hasRefreshToken,
            needsRefresh: due ? due.needs : false,
            refreshReason: due ? due.reason : 'unreadable',
          }
        : null,
    error: live.error || null,
    running: runningProcesses(ctx, deps),
    accounts: accounts,
  };
}

// ---- switching ---------------------------------------------------------------------------

function backupLiveAuth(ctx, live, deps) {
  const dir = path.join(ctx.configDir, 'backups');
  const stamp = String(nowIso(deps)).replace(/[-:]/g, '').replace(/\..*$/, '');
  const dest = writeNewBackup(dir, 'codex-auth-' + stamp, '.json', live.rawBytes || live.raw);
  pruneAuthBackups(ctx);
  return dest;
}

function pruneAuthBackups(ctx, keep, opts) {
  const dir = path.join(ctx.configDir, 'backups');
  const entries = backuprotate.collectEntries(dir, function (n) {
    return /^codex-auth-.*\.json$/.test(n);
  });
  const rotateOpts = Object.assign({}, opts || {});
  if (keep !== undefined) rotateOpts.keep = keep;
  return backuprotate.rotate(ctx, entries, rotateOpts).trashed.length;
}

// Every auth.json snapshot written before a switch/refresh, newest first. Identity only —
// the file contents never leave this module. The list is what a human needs to undo a bad
// switch: which account it held, when, and whether it still carries a refresh token.
function listBackups(ctx) {
  const dir = path.join(ctx.configDir, 'backups');
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if (!isMissing(e)) throw unreadable('the backups', dir, e);
    return [];
  }
  return names
    .filter(function (n) {
      return /^codex-auth-.*\.json$/.test(n);
    })
    .sort(compareBackupNames('.json'))
    .reverse()
    .map(function (n) {
      const file = path.join(dir, n);
      const r = readAuthFile(file);
      let size = 0;
      try {
        size = fs.statSync(file).size;
      } catch (e) {
        /* raced */
      }
      return {
        file: n,
        path: file,
        bytes: size,
        email: r.identity ? r.identity.email : null,
        plan: r.identity ? r.identity.plan : null,
        expiresAt: r.identity ? r.identity.expiresAt : null,
        hasRefreshToken: !!(r.identity && r.identity.hasRefreshToken),
        valid: !!(r.present && r.auth),
      };
    });
}

// Resolve a backup by exact name, unique prefix, or 1-based index from `listBackups`.
function resolveBackup(ctx, ref) {
  const all = listBackups(ctx);
  const needle = String(ref == null ? '' : ref).trim();
  if (!needle) return null;
  if (/^\d+$/.test(needle)) {
    const i = parseInt(needle, 10) - 1;
    return all[i] || null;
  }
  const exact = all.find(function (b) {
    return b.file === needle;
  });
  if (exact) return exact;
  const hits = all.filter(function (b) {
    return b.file.indexOf(needle) === 0 || b.file.indexOf('codex-auth-' + needle) === 0;
  });
  return hits.length === 1 ? hits[0] : null;
}

// Write a backup back to the live auth.json. The CURRENT live file is backed up first, so a
// restore is itself reversible. Refuses while ChatGPT/Codex runs unless forced: the app owns
// auth.json and rewrites it on exit.
function restoreBackup(ctx, ref, opts) {
  opts = opts || {};
  const deps = depsOf(opts);
  const b = resolveBackup(ctx, ref);
  if (!b) return { ok: false, reason: 'not-found', backups: listBackups(ctx) };
  const stored = readAuthFile(b.path);
  if (!stored.present || !stored.auth) return { ok: false, reason: 'corrupt', file: b.file };
  const running = runningProcesses(ctx, deps);
  if (opts.dryRun) {
    return {
      ok: true,
      dryRun: true,
      plan: {
        file: b.file,
        email: b.email,
        plan: b.plan,
        expiresAt: b.expiresAt,
        path: authPath(ctx),
        running: running,
      },
    };
  }
  if (running.length && !opts.force) return { ok: false, reason: 'running', running: running, file: b.file };
  const live = readAuthFile(authPath(ctx));
  const saved = live.present && live.raw ? backupLiveAuth(ctx, live, deps) : null;
  atomicWrite(authPath(ctx), stored.raw, 0o600);
  const readback = readAuthFile(authPath(ctx));
  return {
    ok: true,
    restored: b.file,
    email: readback.identity ? readback.identity.email : null,
    plan: readback.identity ? readback.identity.plan : null,
    expiresAt: readback.identity ? readback.identity.expiresAt : null,
    verified: !!(readback.present && readback.auth && readback.raw === stored.raw),
    previous: saved,
    path: authPath(ctx),
  };
}

function restoreHint(backup) {
  if (backup) {
    return ' (restore backup with `keyflip chatgpt backups restore ' + path.basename(backup) + '`)';
  }
  return ' (see `keyflip chatgpt backups restore`)';
}

function rollbackLive(file, live) {
  try {
    if (live && live.present && live.rawBytes !== null) {
      atomicWrite(file, live.rawBytes, 0o600);
    } else {
      fs.rmSync(file, { force: true });
    }
    return true;
  } catch {
    return false;
  }
}

function rollbackSummary(live, rolledBack) {
  if (live && live.present) {
    return rolledBack
      ? 'Previous live login was restored.'
      : 'Could not restore previous live auth.json automatically.';
  }
  return rolledBack
    ? 'Live auth.json was removed to restore the previous signed-out state.'
    : 'Could not remove live auth.json automatically.';
}

function markCaptureRefused(ctx, slug, stored, cause, deps) {
  const prev = readMeta(ctx, slug) || {};
  const id = stored.identity || {};
  const at = nowIso(deps);
  let existingCapturedAt = prev.capturedAt || null;
  if (!existingCapturedAt) {
    try {
      existingCapturedAt = fs.statSync(path.join(accountDir(ctx, slug), 'auth.json')).mtime.toISOString();
    } catch {
      existingCapturedAt = null;
    }
  }
  const reason =
    cause && cause.httpStatus
      ? 'HTTP ' + cause.httpStatus
      : cause && cause.code === 'CODEX_NO_REFRESH'
        ? 'no-refresh-token'
        : 'refused';
  writeJsonStable(
    path.join(accountDir(ctx, slug), 'meta.json'),
    {
      schemaVersion: 1,
      tool: SURFACE,
      slug: slug,
      email: prev.email || id.email || '',
      accountId: prev.accountId || id.accountId || null,
      plan: prev.plan || id.plan || null,
      authMode: prev.authMode || id.authMode || null,
      capturedAt: existingCapturedAt,
      updatedAt: at,
      expiresAt: id.expiresAt || prev.expiresAt || null,
      source: prev.source || 'live',
      refused: true,
      refusedAt: at,
      refusedReason: reason,
    },
    0o600,
  );
}

function liveBelongsToTarget(live, stored, meta) {
  if (!live || !live.present) return false;
  if (stored.identity && stored.identity.authMode === 'apikey') return false;
  return isSameLiveAccount(savedLogin(stored, meta), live);
}

async function switchTo(ctx, target, opts) {
  opts = opts || {};
  const deps = depsOf(opts);
  const slug = resolveCapture(ctx, target);
  if (!slug)
    throw err("no such ChatGPT/Codex account: '" + target + "' (see `keyflip chatgpt list`)", 'CODEX_NOT_FOUND');
  const stored = readAuthFile(path.join(accountDir(ctx, slug), 'auth.json'));
  if (!stored.present || !stored.auth) {
    throw err(
      "the capture for '" + slug + "' has no readable auth.json; re-run `keyflip chatgpt capture`",
      'CODEX_CORRUPT',
    );
  }
  const meta = readMeta(ctx, slug) || {};
  const storedId = stored.identity || {};
  const expectedEmail = normalizeEmail(meta.email) || storedId.email;
  const file = authPath(ctx);
  const live = readAuthFile(file);
  const liveId = live.identity || {};
  const running = runningProcesses(ctx, deps);
  const plan = {
    target: slug,
    email: expectedEmail || '',
    path: file,
    live: { email: liveId.email || '', authMode: liveId.authMode || null, expiresAt: liveId.expiresAt || null },
    write: { expiresAt: storedId.expiresAt, bytes: Buffer.byteLength(stored.raw) },
    running: running,
  };
  if (opts.dryRun) return { dryRun: true, plan: plan };

  if (running.length && !opts.force) {
    throw err(
      'quit ' +
        running.join(' and ') +
        ' before switching (they own ' +
        file +
        '), or pass --force. ' +
        'ChatGPT/Codex rewrites the file on exit and can undo the swap.',
      'CODEX_RUNNING',
    );
  }

  // Preserve the outgoing login first: its refresh token may have rotated since
  // it was last captured, and switching away must not lose a working account.
  let capturedOutgoing = null;
  const newer = live.present && live.auth ? newerSavedCopy(ctx, live) : null;
  if (newer) {
    capturedOutgoing = newer.slug; // already saved, and newer than the live file
  } else if (live.present && live.auth) {
    try {
      const outgoingOpts = { email: liveId.email, source: 'live-outgoing', now: deps.now };
      if (liveId.accountId) outgoingOpts.accountId = liveId.accountId;
      capturedOutgoing = capture(ctx, outgoingOpts).slug;
    } catch (e) {
      /* non-fatal: the switch is still what the user asked for */
    }
  }

  let source = stored;
  let sourceId = storedId;
  if (capturedOutgoing === slug) {
    const reread = readAuthFile(path.join(accountDir(ctx, slug), 'auth.json'));
    if (reread.present && reread.auth) {
      source = reread;
      sourceId = reread.identity || {};
    } else if (live.present && live.auth) {
      source = live;
      sourceId = liveId;
    }
  } else if (liveBelongsToTarget(live, stored, meta)) {
    source = newer ? newer.read : live;
    sourceId = source.identity || {};
  }
  const sourceEmail = source === stored ? expectedEmail : sourceId.email || expectedEmail;
  const expectedBytes = source.rawBytes || Buffer.from(source.raw, 'utf8');

  const backup = live.present && live.rawBytes && live.rawBytes.length ? backupLiveAuth(ctx, live, deps) : null;
  atomicWrite(file, expectedBytes, 0o600);

  let verified = false;
  let savedError = null;
  let expiresAt = sourceId.expiresAt;
  if (opts.noVerify !== true) {
    const after = readAuthFile(file);
    if (!after.present || !after.rawBytes || Buffer.compare(after.rawBytes, expectedBytes) !== 0) {
      rollbackLive(file, live);
      throw err(
        'post-switch check failed: ' + file + ' did not read back identically' + restoreHint(backup),
        'CODEX_VERIFY',
      );
    }
    const afterEmail = after.identity && after.identity.email;
    if (sourceEmail && afterEmail && afterEmail !== sourceEmail) {
      rollbackLive(file, live);
      throw err(
        'post-switch check failed: auth.json reports ' + afterEmail + ', expected ' + sourceEmail + restoreHint(backup),
        'CODEX_VERIFY',
      );
    }

    const isApiKey = sourceId.authMode === 'apikey' || (!sourceId.hasRefreshToken && sourceId.hasApiKey);
    if (isApiKey) {
      verified = 'file-only';
    } else {
      const at = nowIso(deps);
      let renewed = null;
      const keep = function (auth) {
        renewed = auth;
        try {
          atomicWrite(path.join(accountDir(ctx, slug), 'auth.json'), JSON.stringify(auth, null, 2), 0o600);
        } catch (e) {
          savedError = e || new Error('unknown error');
          return [];
        }
        const prevMeta = readMeta(ctx, slug) || {};
        const id = identityFromAuth(auth) || {};
        try {
          writeJsonStable(
            path.join(accountDir(ctx, slug), 'meta.json'),
            {
              schemaVersion: 1,
              tool: SURFACE,
              slug: slug,
              email: sourceEmail || prevMeta.email || id.email || '',
              accountId: id.accountId || prevMeta.accountId || null,
              plan: id.plan || prevMeta.plan || null,
              authMode: id.authMode || prevMeta.authMode || null,
              capturedAt: at,
              updatedAt: at,
              expiresAt: id.expiresAt || null,
              source: prevMeta.source || 'live',
            },
            0o600,
          );
        } catch {
          /* the login itself is kept; its notes are written again at the next capture */
        }
        return [slug];
      };
      let refreshed;
      try {
        refreshed = await refreshAuth({
          authPath: file,
          auth: source.auth,
          fetch: deps.fetch,
          now: at,
          timeoutMs: opts.timeoutMs,
          keep: keep,
        });
      } catch (e) {
        const rolledBack = rollbackLive(file, live);
        if (e && e.code === 'CODEX_LIVE_WRITE') {
          const noted = renewed && !(e.kept && e.kept.length) ? keepRenewedInBackup(ctx, renewed, file, e, deps) : e;
          const sameAccount = liveBelongsToTarget(live, stored, meta);
          const ex = err(
            "switch to '" +
              slug +
              "' not done: " +
              noted.message +
              ' ' +
              (sameAccount
                ? 'The live auth.json is from before the renewal and may no longer work.'
                : rollbackSummary(live, rolledBack) + restoreHint(backup)),
            'CODEX_LIVE_WRITE',
          );
          ex.kept = e.kept;
          if (noted !== e) ex.renewedBackup = noted.backup;
          ex.rolledBack = rolledBack;
          ex.backup = backup;
          throw ex;
        }
        const isRefused = !!(
          e &&
          (e.code === 'CODEX_REFRESH_REFUSED' || e.code === 'CODEX_NO_REFRESH' || e.refused === true)
        );
        if (isRefused) {
          try {
            markCaptureRefused(ctx, slug, source, e, deps);
          } catch {
            /* best effort */
          }
          const statusPart = e && e.httpStatus ? ' (HTTP ' + e.httpStatus + ')' : '';
          const ex = err(
            "switch to '" +
              slug +
              "' refused by server" +
              statusPart +
              ': this account needs a new sign-in (sign in again and run `keyflip chatgpt capture`). ' +
              rollbackSummary(live, rolledBack) +
              restoreHint(backup),
            'CODEX_SWITCH_REFUSED',
          );
          ex.refused = true;
          ex.rolledBack = rolledBack;
          ex.backup = backup;
          ex.httpStatus = (e && e.httpStatus) || null;
          throw ex;
        }
        const detailPart =
          e && e.timedOut ? ' (timed out)' : e && e.httpStatus ? ' (HTTP ' + e.httpStatus + ')' : ' (network error)';
        const ex = err(
          "switch to '" +
            slug +
            "' could not be verified" +
            detailPart +
            ': try again later' +
            (e && e.timedOut
              ? '; the server may already have renewed the login, so if the next try is refused this account needs a new sign-in. '
              : '. ') +
            rollbackSummary(live, rolledBack) +
            restoreHint(backup),
          'CODEX_SWITCH_TRANSIENT',
        );
        ex.refused = false;
        ex.transient = true;
        ex.rolledBack = rolledBack;
        ex.backup = backup;
        ex.httpStatus = (e && e.httpStatus) || null;
        ex.timedOut = !!(e && e.timedOut);
        throw ex;
      }

      verified = 'refresh';
      expiresAt = refreshed.expiresAt || expiresAt;
    }
  }

  // The one record that "this ChatGPT/Codex account is now live". The conversation layer reads
  // it to say which account a Codex thread was worked on (the Claude timeline cannot answer for
  // Codex: the accounts live in their own namespace). Written after the switch lands and never
  // for a failed one. Name only — never a token.
  _log.log('codex -> ' + slug);

  if (savedError) {
    const ex = err(
      "switched to '" +
        slug +
        "', but its saved copy could not be written" +
        errCode(savedError) +
        ': the renewed login is only in ' +
        file +
        '. Run `keyflip chatgpt capture ' +
        slug +
        '` once it can be written.',
      'CODEX_SAVED_WRITE',
    );
    ex.switched = true;
    ex.backup = backup;
    throw ex;
  }

  return {
    slug: slug,
    email: sourceEmail || '',
    backup: backup,
    capturedOutgoing: capturedOutgoing,
    verified: verified,
    expiresAt: expiresAt,
    dryRun: false,
  };
}

export {
  SURFACE,
  TOKEN_URL,
  CLIENT_ID,
  REFRESH_THRESHOLD_MS,
  REFRESH_TIMEOUT_MS,
  STALE_AGE_DAYS,
  codexHome,
  authPath,
  surfaceRoot,
  accountDir,
  identityFromAuth,
  needsRefresh,
  refreshAuth,
  refreshLive,
  captureInfo,
  listCaptures,
  resolveCapture,
  capture,
  removeCapture,
  status,
  switchTo,
  runningProcesses,
  pruneAuthBackups,
  listBackups,
  resolveBackup,
  restoreBackup,
};
