// Real quota readings for Kiro, Codex and Copilot, from each tool's OWN usage source (FAB-2245), cached in
// <configDir>/tool-usage.json so quotatable.js (no network) and toolswitch.js read the same numbers.
//
//   Kiro     GET q.us-east-1.amazonaws.com/getUsageLimits with the Kiro CLI's own login (the call the IDE logs in
//            q-client.log and kiro-cli's /usage makes); `kiro-cli whoami` first, which renews the CLI token itself.
//   Codex    GET chatgpt.com/backend-api/wham/usage with the account's own auth.json token (what `codex` /status
//            shows): weekly used_percent and reset. Live account and every capture whose token is still valid;
//            a token is never refreshed here (a rotation would be an unasked login change).
//   Copilot  GET api.github.com/copilot_internal/user with a GitHub token (GITHUB_COPILOT_TOKEN, else
//            the `copilot-cli` Keychain item for ~/.copilot/config.json `lastLoggedInUser`, else
//            `gh auth token` when `gh api user` matches the same login): premium-request quota,
//            optional AI credits snapshot, and reset.
//
// Every entry: { used (%), left (%), resetsAt, readAt, source, plan?, reason? }. Failures keep the previous reading
// (marked by its age) and write a reason; nothing here switches anything.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { atomicWrite } from './fsutil.js';
import * as kiro from './kiro.js';
import * as kirohold from './kirohold.js';
import * as codex from './codex.js';
import * as antigravity from './antigravity.js';
import * as agyusage from './agyusage.js';
import * as needshuman from './needshuman.js';
import { registerSecret } from './redact.js';
import { run as execRun } from './exec.js';

const FILE = 'tool-usage.json';
const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);

function filePath(ctx) {
  return path.join(ctx.configDir, FILE);
}
function readCache(ctx) {
  try {
    const j = JSON.parse(fs.readFileSync(filePath(ctx), 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch {
    return {};
  }
}
function writeCache(ctx, c) {
  try {
    atomicWrite(filePath(ctx), JSON.stringify(c) + '\n', 0o600);
  } catch {
    /* best effort */
  }
}
function secs(v) {
  const n = num(v);
  return n === null ? null : new Date(n * 1000).toISOString();
}
async function getJson(doFetch, url, headers, timeoutMs) {
  const res = await doFetch(url, {
    headers: headers,
    signal:
      typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs || 15000) : undefined,
  });
  if (!res || !res.ok) return { status: (res && res.status) || null, body: null };
  return { status: res.status, body: await res.json() };
}
function fetchOf(deps) {
  return deps.fetch || (!process.env.KEYFLIP_TEST_OFFLINE && typeof fetch !== 'undefined' ? fetch : null);
}

// ---- Kiro ----
function parseKiro(body) {
  const u = kiro.parseUsageLine(JSON.stringify({ output: body }));
  if (!u || u.limit === null || !(u.limit > 0)) return u ? { usage: u, used: null } : null;
  return { usage: u, used: Number(((u.current / u.limit) * 100).toFixed(2)) };
}
const KIRO_NOT_READ = 'Kiro login not read: ';
const kiroUnknown = (why) => ({ state: 'unknown', reason: KIRO_NOT_READ + why });

// The CLI renews its own token when it runs (`whoami` is read-only and cheap). It reads the Keychain itself, so it
// is not started at all while a hold stands, another read waits, or the last one got no answer (kirohold.js), nor while
// another kiro-cli works and renews the login itself (kiro.kiroInUse).
// -> { email: who is signed in, when it said so } or { why: the login must not be read now }
function wakeKiroCli(ctx, deps, run) {
  let who;
  try {
    who = kirohold.guarded(ctx, 'whoami', deps, () =>
      run(deps.kiroCli || 'kiro-cli', ['whoami'], undefined, { timeoutMs: 20000, killGroup: true }),
    );
  } catch {
    return { why: 'kiro-cli could not be started' };
  }
  if (!who.ok) return { why: who.reason };
  if (who.result && who.result.timedOut) return { why: 'kiro-cli gave no answer in time' };
  return { email: who.result && who.result.code === 0 ? kiro.parseWhoami(who.result.stdout) : null };
}
async function readKiro(ctx, deps) {
  deps = deps || {};
  const doFetch = fetchOf(deps);
  if (!doFetch) return { reason: 'offline' };
  const env = (deps && deps.env) || process.env;
  const plat = (deps && deps.platform) || (ctx && ctx.platform) || process.platform;
  const kcAllowed =
    !!(deps && (deps.readKeychain === true || deps.allowKeychainPrompt === true)) ||
    !!(ctx && ctx.allowKeychainPrompt === true) ||
    env.KEYFLIP_KIRO_KEYCHAIN === '1' ||
    env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT === '1';
  if (!kcAllowed && plat === 'darwin') {
    return { reason: 'Kiro CLI Keychain read skipped (set KEYFLIP_KIRO_KEYCHAIN=1 to read)' };
  }
  const run = deps.run || execRun;
  const held = kirohold.blocked(ctx, deps);
  if (held) return kiroUnknown(held);
  const used = kiro.kiroInUse(ctx, { run: run, running: deps.running });
  if (used && used.renewing) return kiroUnknown('kiro-cli is running and renews it now');
  // Read before kiro-cli is asked too: it may renew the login, and this one says which saved account it is.
  const before = used ? null : kiro.readCliRaw(ctx, { run: run });
  if (before && before.held && !before.present) return kiroUnknown(before.held);
  const woke = used ? { email: null } : wakeKiroCli(ctx, deps, run);
  if (woke.why) return kiroUnknown(woke.why);
  const raw = used ? used.raw : kiro.readCliRaw(ctx, { run: run });
  if (raw.held && !raw.present) return kiroUnknown(raw.held);
  // There and not readable (refused, locked) is not the same as signed out: the last reading is kept.
  if (raw.corrupt) return kiroUnknown('it could not be understood');
  if (!raw.present && !raw.missing) return kiroUnknown('the read was refused, or the Keychain is locked');
  if (!raw.present) return { reason: 'no Kiro CLI login on this machine' };
  // kiro-cli renewed it to answer: the saved one is spent, whatever the usage service says below.
  if (before && before.present && before.token !== raw.token)
    kiro.renewCopy(ctx, raw, woke.email, { run: run }, before);
  const r = await getJson(
    doFetch,
    'https://q.us-east-1.amazonaws.com/getUsageLimits?origin=AI_EDITOR&resourceType=AGENTIC_REQUEST',
    {
      Authorization: 'Bearer ' + raw.tokenObj.access_token,
      'user-agent': 'keyflip-usage',
    },
  );
  if (!r.body)
    return { reason: 'the usage call answered HTTP ' + (r.status || '?') + ' (sign in again: kiro-cli login)' };
  // The service took this login: the saved copy gets what was renewed since.
  kiro.renewCopy(ctx, raw, woke.email, { run: run }, before);
  const p = parseKiro(r.body);
  if (!p || p.used === null) return { reason: 'the usage answer carried no limit' };
  return {
    used: p.used,
    left: Number(Math.max(0, 100 - p.used).toFixed(2)),
    resetsAt: p.usage.resetAt
      ? new Date(p.usage.resetAt > 1e11 ? p.usage.resetAt : p.usage.resetAt * 1000).toISOString()
      : null,
    plan: p.usage.subscriptionType || null,
    detail: p.usage.current + ' / ' + p.usage.limit + ' ' + (p.usage.unit || ''),
  };
}

// ---- Codex ----
function readAuthTokens(file) {
  try {
    const a = JSON.parse(fs.readFileSync(file, 'utf8'));
    const t = a && a.tokens;
    if (!t || !t.access_token) return null;
    let exp = null;
    try {
      const pl = JSON.parse(Buffer.from(t.access_token.split('.')[1], 'base64url').toString('utf8'));
      exp = num(pl.exp);
    } catch {
      exp = null;
    }
    return { token: t.access_token, accountId: t.account_id || '', exp: exp };
  } catch {
    return null;
  }
}
async function readCodexOne(doFetch, auth, nowMs) {
  if (!auth) return { reason: 'no readable auth.json' };
  if (auth.exp !== null && auth.exp * 1000 <= nowMs)
    return { reason: 'its saved token is expired (codex renews it the next time it runs)' };
  const r = await getJson(doFetch, 'https://chatgpt.com/backend-api/wham/usage', {
    Authorization: 'Bearer ' + auth.token,
    'chatgpt-account-id': auth.accountId,
    'user-agent': 'codex_cli_rs',
  });
  if (!r.body) return { reason: 'the usage call answered HTTP ' + (r.status || '?') };
  const rl = r.body.rate_limit || {};
  const w = rl.primary_window || rl.secondary_window;
  if (!w || num(w.used_percent) === null) return { reason: 'the usage answer carried no window' };
  const used = rl.limit_reached ? 100 : w.used_percent;
  return {
    used: used,
    left: Number(Math.max(0, 100 - used).toFixed(2)),
    resetsAt: secs(w.reset_at),
    plan: r.body.plan_type || null,
    pool: num(w.limit_window_seconds) === 18000 ? '5h' : 'weekly',
  };
}
async function readCodexAll(ctx, deps) {
  deps = deps || {};
  const doFetch = fetchOf(deps);
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  const out = {};
  if (!doFetch) return out;
  let st = null;
  try {
    st = codex.status(ctx, {});
  } catch {
    st = null;
  }
  const live = st && st.live ? st.live.email : null;
  const caps = (st && st.accounts) || [];
  for (const c of caps) {
    const isLive = live && c.email === live;
    const file = isLive ? codex.authPath(ctx) : path.join(codex.accountDir(ctx, c.slug), 'auth.json');
    out[c.slug] = await readCodexOne(doFetch, readAuthTokens(file), nowMs);
    out[c.slug].live = !!isLive;
  }
  return out;
}

// ---- Copilot ----
const COPILOT_SERVICE = 'copilot-cli';
const COPILOT_SIGNED_OUT = 'signed out: run `copilot login`';
const COPILOT_NOTICE_SOURCE = 'copilot-login';
const COPILOT_NOTICE_KIND = 'logged-out';
const COPILOT_NOTICE_FIX = 'copilot login';

function safeIso(v) {
  if (!v) return null;
  const ms = Date.parse(String(v));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function stripJsonLineComments(text) {
  return String(text || '')
    .replace(/^\uFEFF/, '')
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*/g, function (m) {
      return m[0] === '"' ? m : '';
    });
}

function copilotHome(ctx, deps) {
  return (deps && deps.home) || (ctx && ctx.home) || os.homedir();
}

function copilotConfigPath(ctx, deps) {
  return path.join(copilotHome(ctx, deps), '.copilot', 'config.json');
}

function copilotConfigPresent(ctx, deps) {
  const file = copilotConfigPath(ctx, deps);
  if (deps && typeof deps.readFile === 'function') {
    try {
      return typeof deps.readFile(file) === 'string';
    } catch {
      return false;
    }
  }
  try {
    return fs.existsSync(file);
  } catch {
    return false;
  }
}

function copilotDirPresent(ctx, deps) {
  try {
    return fs.existsSync(path.join(copilotHome(ctx, deps), '.copilot'));
  } catch {
    return false;
  }
}

/**
 * Read the Copilot CLI signed-in user from ~/.copilot/config.json (`lastLoggedInUser` only).
 * -> { login, host } | null
 */
function copilotLogin(ctx, deps) {
  const file = copilotConfigPath(ctx, deps);
  let raw;
  try {
    raw = deps && typeof deps.readFile === 'function' ? deps.readFile(file) : fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(stripJsonLineComments(raw));
    const u = parsed && typeof parsed === 'object' ? parsed.lastLoggedInUser : null;
    if (!u || typeof u !== 'object' || Array.isArray(u)) return null;
    const login = typeof u.login === 'string' ? u.login.trim() : '';
    if (!login) return null;
    const host = typeof u.host === 'string' && u.host.trim() ? u.host.trim() : null;
    return { login: login, host: host };
  } catch {
    return null;
  }
}

function normalizeHost(h) {
  return String(h || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function parseSecurityAccount(stdout) {
  const s = String(stdout || '');
  const m = /"acct"<blob>="([^"]*)"/.exec(s);
  if (m) return m[1];
  const h = /"acct"<blob>=0x([0-9A-Fa-f]+)/.exec(s);
  if (h) {
    try {
      return Buffer.from(h[1], 'hex').toString('utf8').replace(/\0+$/, '');
    } catch {
      return null;
    }
  }
  return null;
}

function copilotKeychainAccountMatch(acct, user) {
  if (!acct || !user || !user.login) return false;
  const a = String(acct).trim();
  const loginLower = user.login.toLowerCase();
  if (a.toLowerCase() === loginLower) return true;
  const idx = a.lastIndexOf(':');
  if (idx === -1) return false;
  const acctLogin = a
    .slice(idx + 1)
    .trim()
    .toLowerCase();
  if (acctLogin !== loginLower) return false;
  if (!user.host) return true;
  return normalizeHost(a.slice(0, idx)) === normalizeHost(user.host);
}

function copilotAccountCandidates(user, seenAcct) {
  const out = [];
  const push = function (v) {
    if (v && out.indexOf(v) === -1) out.push(v);
  };
  if (seenAcct && copilotKeychainAccountMatch(seenAcct, user)) {
    push(seenAcct);
    const idx = seenAcct.lastIndexOf(':');
    if (idx !== -1) push(seenAcct.slice(0, idx + 1) + user.login);
  }
  if (user && user.host) {
    const rawHost = String(user.host).trim().replace(/\/+$/, '');
    const bareHost = normalizeHost(rawHost);
    if (rawHost) push(rawHost + ':' + user.login);
    if (bareHost) push(bareHost + ':' + user.login);
  }
  if (user && user.login) push(user.login);
  return out;
}

function normalizeKeychainResult(v) {
  if (typeof v === 'string') {
    const t = v.trim();
    return t ? { found: true, token: registerSecret(t) } : { found: false, token: null };
  }
  if (v && typeof v === 'object') {
    const tok = typeof v.token === 'string' ? v.token.trim() : '';
    if (v.found && tok) return { found: true, token: registerSecret(tok) };
    if (v.found) return { found: true, token: null };
  }
  return { found: false, token: null };
}

async function callInjectedKeychain(kc, user) {
  if (typeof kc === 'function') return normalizeKeychainResult(await kc(user));
  if (kc && typeof kc.read === 'function') return normalizeKeychainResult(await kc.read(user));
  if (kc && typeof kc.get === 'function') return normalizeKeychainResult(await kc.get(COPILOT_SERVICE, user));
  return { found: false, token: null };
}

function findCopilotSecurityAccount(user, deps) {
  const run = (deps && deps.run) || execRun;
  const meta = run('/usr/bin/security', ['find-generic-password', '-s', COPILOT_SERVICE], undefined, {
    timeoutMs: 5000,
  });
  if (!meta || meta.code !== 0) return null;
  const seenAcct = parseSecurityAccount(meta.stdout);
  if (seenAcct && copilotKeychainAccountMatch(seenAcct, user)) return seenAcct;
  const cands = copilotAccountCandidates(user, seenAcct);
  for (let i = 0; i < cands.length; i++) {
    const probe = run(
      '/usr/bin/security',
      ['find-generic-password', '-s', COPILOT_SERVICE, '-a', cands[i]],
      undefined,
      { timeoutMs: 5000 },
    );
    if (probe && probe.code === 0) return cands[i];
  }
  return null;
}

async function copilotKeychainToken(ctx, user, deps) {
  if (!user || !user.login) return { found: false, token: null };
  if (deps && deps.keychain !== undefined) {
    return deps.keychain ? callInjectedKeychain(deps.keychain, user) : { found: false, token: null };
  }
  const plat = (deps && deps.platform) || (ctx && ctx.platform) || process.platform;
  if (plat !== 'darwin') return { found: false, token: null };
  const acct = findCopilotSecurityAccount(user, deps);
  if (!acct) return { found: false, token: null };
  const run = (deps && deps.run) || execRun;
  const r = run('/usr/bin/security', ['find-generic-password', '-s', COPILOT_SERVICE, '-a', acct, '-w'], undefined, {
    timeoutMs: 5000,
  });
  if (r && r.code === 0 && r.stdout && r.stdout.trim()) {
    return { found: true, token: registerSecret(String(r.stdout).trim()) };
  }
  return { found: false, token: null };
}

async function copilotKeychainHasToken(ctx, user, deps) {
  if (!user || !user.login) return false;
  if (deps && deps.keychain !== undefined) {
    if (!deps.keychain) return false;
    const res = await callInjectedKeychain(deps.keychain, user);
    return Boolean(res.found);
  }
  const plat = (deps && deps.platform) || (ctx && ctx.platform) || process.platform;
  if (plat !== 'darwin') return null;
  return findCopilotSecurityAccount(user, deps) !== null;
}

// Copilot takes no classic personal access token (ghp_).
function copilotTakes(token) {
  const t = String(token || '').trim();
  return t !== '' && t.indexOf('ghp_') !== 0;
}

// What ~/.copilot/config.json says of a sign-in: { token, user }. Without a usable keychain the CLI keeps its token
// there in plain text; the token is only looked for, never returned. null: there is a file and it cannot be read.
function copilotConfigSignIn(ctx, deps) {
  if (!copilotConfigPresent(ctx, deps)) return { token: false, user: false };
  try {
    const raw = fs.readFileSync(copilotConfigPath(ctx, deps), 'utf8');
    const c = JSON.parse(stripJsonLineComments(raw)) || {};
    const users = [c.lastLoggedInUser, c.last_logged_in_user].concat(c.loggedInUsers || [], c.logged_in_users || []);
    return { token: /"(?:gh[ou]_|github_pat_)/.test(raw), user: users.some((u) => !!(u && u.login)) };
  } catch {
    return null;
  }
}

/**
 * The sign-in a Copilot CLI run with this environment would use, looked for in the CLI's own order: the three token
 * variables, its own sign-in, then the gh CLI. Reads no secret from the Keychain. -> { source } where `source` is
 * 'unknown' when it cannot be told from here, or null when there is none.
 */
function copilotSignIn(ctx, deps) {
  deps = deps || {};
  const env = deps.env || process.env;
  const names = ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'];
  const named = names.find((n) => copilotTakes(env[n]));
  if (named) return { source: named };
  // A provider of one's own (in the environment or in providers.json) and the offline mode need no GitHub sign-in;
  // another home is not read here.
  if (['COPILOT_PROVIDER_BASE_URL', 'COPILOT_PROVIDERS_CONFIG', 'COPILOT_OFFLINE', 'COPILOT_HOME'].some((n) => env[n]))
    return { source: 'unknown' };
  if (fs.existsSync(path.join(copilotHome(ctx, deps), '.copilot', 'providers.json'))) return { source: 'unknown' };
  const run = deps.run || execRun;
  const mac = (deps.platform || (ctx && ctx.platform) || process.platform) === 'darwin';
  if (mac) {
    const item = run('/usr/bin/security', ['find-generic-password', '-s', COPILOT_SERVICE], undefined, {
      timeoutMs: 5000,
    });
    // 44: there is no such item. A Keychain that is locked or did not answer says nothing.
    if (!item || item.code !== 44) return { source: item && item.code === 0 ? 'copilot login' : 'unknown' };
  }
  const own = copilotConfigSignIn(ctx, deps);
  if (!own) return { source: 'unknown' };
  // On a Mac the name alone is no proof: the Keychain was asked, and it has no token for it.
  if (own.token || (own.user && !mac)) return { source: 'copilot login' };
  const gh = run('gh', ['auth', 'token'], undefined, { timeoutMs: 8000 });
  if (gh && gh.timedOut) return { source: 'unknown' };
  return gh && gh.code === 0 && copilotTakes(gh.stdout) ? { source: 'gh' } : null;
}

function parseGhUserLogin(stdout) {
  try {
    const j = JSON.parse(String(stdout || ''));
    return j && typeof j.login === 'string' && j.login.trim() ? j.login.trim() : null;
  } catch {
    return null;
  }
}

async function copilotToken(ctx, user, deps) {
  const env = (deps && deps.env) || process.env;
  if (env.GITHUB_COPILOT_TOKEN && String(env.GITHUB_COPILOT_TOKEN).trim()) {
    return { token: registerSecret(String(env.GITHUB_COPILOT_TOKEN).trim()), source: 'env' };
  }
  if (deps && deps.copilotToken) {
    return { token: registerSecret(String(deps.copilotToken).trim()), source: 'deps' };
  }
  if (user && user.login) {
    // The copilot-cli Keychain item trusts only the Copilot binary: reading its secret with `security -w` puts a
    // Keychain dialog on the owner's screen at every refresh. Only on request (or an injected reader in tests).
    const kcAllowed = (deps && deps.keychain !== undefined) || env.KEYFLIP_COPILOT_KEYCHAIN === '1';
    const kc = kcAllowed ? await copilotKeychainToken(ctx, user, deps) : { found: false, token: null };
    if (kc.found && kc.token) return { token: kc.token, source: 'keychain' };
    const run = (deps && deps.run) || execRun;
    try {
      const who = run('gh', ['api', 'user'], undefined, { timeoutMs: 8000 });
      const ghLogin = who && who.code === 0 ? parseGhUserLogin(who.stdout) : null;
      if (ghLogin) {
        if (ghLogin.toLowerCase() !== user.login.toLowerCase()) {
          return { token: null, reason: 'the gh CLI is signed in as another account', ghMismatch: true };
        }
        const r = run('gh', ['auth', 'token'], undefined, { timeoutMs: 8000 });
        if (r && r.code === 0 && r.stdout && r.stdout.trim()) {
          return { token: registerSecret(String(r.stdout).trim()), source: 'gh' };
        }
      }
    } catch {
      /* none */
    }
  }
  return { token: null, reason: null, ghMismatch: false };
}

function syncCopilotNotice(ctx, signedOut, login, deps, nowMs) {
  if (!ctx || !ctx.configDir || (deps && deps.raise === false)) return;
  try {
    if (signedOut) {
      const key = COPILOT_NOTICE_SOURCE + '/' + (login || '-') + '/' + COPILOT_NOTICE_KIND;
      needshuman.list(ctx).forEach(function (n) {
        if (/^copilot-login\//.test(n.key) && n.key !== key) needshuman.clear(ctx, n.key);
      });
      needshuman.raise(
        ctx,
        {
          key: key,
          source: COPILOT_NOTICE_SOURCE,
          kind: COPILOT_NOTICE_KIND,
          account: login || null,
          text: 'GitHub Copilot CLI' + (login ? ' (' + login + ')' : '') + ' is ' + COPILOT_SIGNED_OUT,
          fix: COPILOT_NOTICE_FIX,
        },
        { nowMs: nowMs },
      );
    } else {
      needshuman.list(ctx).forEach(function (n) {
        if (/^copilot-login\//.test(n.key)) needshuman.clear(ctx, n.key);
      });
    }
  } catch {
    /* best effort */
  }
}

function extractCopilotCredits(body) {
  if (!body || typeof body !== 'object') return null;
  const resetsAt = safeIso(body.quota_reset_date);
  const parseSnap = function (snap) {
    if (!snap || typeof snap !== 'object' || snap.unlimited) return null;
    const ent = num(snap.entitlement) ?? num(snap.limit) ?? num(snap.total);
    const rem = num(snap.remaining) ?? num(snap.left);
    const usedRaw = num(snap.used);
    if (ent === null && rem === null) return null;
    let left = rem;
    let used = usedRaw;
    if (left === null && ent !== null && used !== null) left = Math.max(0, ent - used);
    if (used === null && ent !== null && left !== null) used = Math.max(0, ent - left);
    if (used === null && left === null) return null;
    return {
      used: used !== null ? Math.round(used) : null,
      left: left !== null ? Math.round(left) : null,
      entitlement: ent !== null ? Math.round(ent) : null,
      resetsAt: safeIso(snap.quota_reset_date) || resetsAt,
    };
  };
  const snaps = body.quota_snapshots;
  if (snaps && typeof snaps === 'object') {
    for (const k of Object.keys(snaps)) {
      if (!/credit/i.test(k)) continue;
      const parsed = parseSnap(snaps[k]);
      if (parsed) return parsed;
    }
  }
  for (const k of Object.keys(body)) {
    if (k === 'quota_snapshots' || !/credit/i.test(k)) continue;
    const v = body[k];
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const parsed = parseSnap(v);
      if (parsed) return parsed;
    }
  }
  let topEnt = null;
  let topRem = null;
  let topUsed = null;
  for (const k of Object.keys(body)) {
    if (!/credit/i.test(k)) continue;
    const n = num(body[k]);
    if (n === null) continue;
    if (/remaining|left/i.test(k)) topRem = n;
    else if (/used/i.test(k)) topUsed = n;
    else if (/entitlement|limit|total|quota/i.test(k)) topEnt = n;
  }
  if (topEnt !== null || topRem !== null) {
    return parseSnap({ entitlement: topEnt, remaining: topRem, used: topUsed });
  }
  return null;
}

async function readCopilot(ctx, deps) {
  deps = deps || {};
  const doFetch = fetchOf(deps);
  if (!doFetch) return { reason: 'offline' };
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  const user = copilotLogin(ctx, deps);
  const login = user ? user.login : null;
  const tok = await copilotToken(ctx, user, deps);
  if (!tok.token) {
    if (tok.ghMismatch) return { login: login, used: null, reason: tok.reason };
    // Signed in (its Keychain item is there, read without its secret) but no token keyflip may use: not signed out.
    if (user && (await copilotKeychainHasToken(ctx, user, deps)) === true) {
      return {
        login: login,
        used: null,
        reason: 'premium quota unreadable: sign the gh CLI in as this account or set GITHUB_COPILOT_TOKEN',
      };
    }
    if (user || copilotConfigPresent(ctx, deps) || copilotDirPresent(ctx, deps)) {
      syncCopilotNotice(ctx, true, login, deps, nowMs);
      return { login: login, used: null, signedOut: true, reason: COPILOT_SIGNED_OUT };
    }
    return { login: null, reason: 'no GitHub token (set GITHUB_COPILOT_TOKEN or sign in with `copilot login`)' };
  }
  const r = await getJson(doFetch, 'https://api.github.com/copilot_internal/user', {
    Authorization: 'token ' + tok.token,
    'user-agent': 'keyflip-usage',
    accept: 'application/json',
  });
  if (!r.body) {
    if (r.status === 401 || r.status === 403) {
      syncCopilotNotice(ctx, true, login, deps, nowMs);
      return { login: login, used: null, signedOut: true, reason: COPILOT_SIGNED_OUT };
    }
    return { login: login, reason: 'the Copilot usage call answered HTTP ' + (r.status || '?') };
  }
  const resolvedLogin = login || (typeof r.body.login === 'string' && r.body.login.trim()) || null;
  syncCopilotNotice(ctx, false, resolvedLogin, deps, nowMs);
  const credits = extractCopilotCredits(r.body);
  const q =
    (r.body.quota_snapshots &&
      (r.body.quota_snapshots.premium_interactions || r.body.quota_snapshots.premium_models)) ||
    null;
  let pctLeft = q ? num(q.percent_remaining) : null;
  if (q && pctLeft === null && num(q.remaining) !== null && num(q.entitlement) > 0) {
    pctLeft = (q.remaining / q.entitlement) * 100;
  }
  if (!q || q.unlimited || pctLeft === null) {
    const out = {
      login: resolvedLogin,
      reason: q && q.unlimited ? 'the plan has unlimited premium requests' : 'the answer carried no premium quota',
      plan: r.body.copilot_plan || null,
    };
    if (credits) out.credits = credits;
    return out;
  }
  const left = Number(pctLeft.toFixed(2));
  const out = {
    login: resolvedLogin,
    used: Number((100 - left).toFixed(2)),
    left: left,
    resetsAt: safeIso(r.body.quota_reset_date),
    plan: r.body.copilot_plan || null,
  };
  if (credits) out.credits = credits;
  return out;
}

const AGY_FRESH_MS = 10 * 60 * 1000;

/**
 * Antigravity (`agy`): one login per machine, so one live reading per tick, for the account that is signed in
 * NOW (keychain e-mail matched to a saved capture). The numbers go to that capture's meta.json (lastUsage), which
 * is where quotatable.js and toolswitch.js read the per-account rows; the other saved accounts keep their last
 * reading (marked by its age) because agy cannot read an account that is not the signed-in one. A reading
 * younger than 10 minutes is not repeated (each costs two ~4 s agy runs). -> { slug, status, readAt?, reason? }
 */
async function readAgy(ctx, deps) {
  deps = deps || {};
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  const id = await antigravity.liveIdentity({ keychain: deps.keychain });
  let slug = null;
  if (id.skipped) {
    slug = antigravity.activeSlug(ctx);
    if (!slug) {
      return {
        slug: null,
        status: 'unknown',
        reason: 'Antigravity Keychain read skipped (set KEYFLIP_ANTIGRAVITY_KEYCHAIN=1 or capture an account)',
      };
    }
  } else {
    const live = id.found ? await antigravity.liveAccount(ctx, { keychain: deps.keychain }) : null;
    // active.json is no answer to who is signed in now: the reading could go to another account.
    if (id.error || (live && live.unanswered))
      return { slug: null, status: 'unknown', reason: 'the Keychain did not say who is signed in to agy' };
    if (!live) return { slug: null, status: 'signed-out', reason: 'agy is not signed in' };
    slug = live.slug;
  }
  if (!slug)
    return {
      slug: null,
      status: 'unsaved',
      reason: 'the signed-in agy account is not saved: keyflip antigravity capture <name>',
    };
  const cap = antigravity.listCaptures(ctx).filter((c) => c.slug === slug)[0];
  const at = cap && cap.lastUsage && cap.lastUsage.readAt ? Date.parse(cap.lastUsage.readAt) : NaN;
  if (!deps.force && Number.isFinite(at) && nowMs - at < AGY_FRESH_MS && nowMs >= at)
    return { slug: slug, status: 'fresh', readAt: cap.lastUsage.readAt };
  const res = await agyusage.readUsage(ctx, {
    runner: deps.agyRunner,
    now: () => nowMs,
    slug: slug,
    includeCredits: deps.agyCredits !== false,
  });
  if (!res || res.status !== 'ok')
    return { slug: slug, status: 'unknown', reason: (res && res.reason) || 'agy gave no reading' };
  await antigravity.renewCopy(ctx, slug, { keychain: deps.keychain });
  return { slug: slug, status: 'ok', readAt: res.readAt };
}

/** Read all of them and write the cache. -> the cache object. */
async function refreshAll(ctx, deps) {
  deps = deps || {};
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  const cache = readCache(ctx);
  const keep = function (prev, cur, source) {
    if (cur && cur.used !== undefined && cur.used !== null)
      return Object.assign({}, cur, { readAt: nowMs, source: source });
    return Object.assign(
      {},
      prev && prev.used !== undefined
        ? {
            used: prev.used,
            left: prev.left,
            resetsAt: prev.resetsAt,
            readAt: prev.readAt,
            source: prev.source,
            plan: prev.plan,
            pool: prev.pool,
          }
        : {},
      { reason: cur && cur.reason },
    );
  };
  const which = deps.only || ['kiro', 'codex', 'copilot', 'agy'];
  if (which.indexOf('kiro') !== -1)
    cache.kiro = keep(
      cache.kiro,
      await readKiro(ctx, deps).catch((e) => ({ reason: String(e.message || e) })),
      'kiro-api',
    );
  if (which.indexOf('codex') !== -1) {
    const all = await readCodexAll(ctx, deps).catch(() => ({}));
    cache.codex = cache.codex || {};
    Object.keys(all).forEach(
      (slug) =>
        (cache.codex[slug] = Object.assign(keep(cache.codex[slug], all[slug], 'codex-api'), { live: all[slug].live })),
    );
  }
  if (which.indexOf('copilot') !== -1) {
    const prevCop = cache.copilot;
    const curCop = await readCopilot(ctx, Object.assign({}, deps, { nowMs: nowMs })).catch((e) => ({
      reason: String(e.message || e),
    }));
    if (curCop && curCop.signedOut) {
      cache.copilot = {
        login: curCop.login !== undefined ? curCop.login : (prevCop && prevCop.login) || null,
        used: null,
        left: null,
        signedOut: true,
        readAt: nowMs,
        source: 'copilot-api',
        reason: curCop.reason,
      };
    } else {
      const kept = keep(prevCop, curCop, 'copilot-api');
      const login = curCop && curCop.login !== undefined ? curCop.login : (prevCop && prevCop.login) || null;
      if (login) kept.login = login;
      const credits =
        (curCop && curCop.credits) || (!(curCop && curCop.used !== undefined) && prevCop && prevCop.credits);
      if (credits) kept.credits = credits;
      if (curCop && curCop.plan && !kept.plan) kept.plan = curCop.plan;
      cache.copilot = kept;
    }
  }
  if (which.indexOf('agy') !== -1) {
    const a = await readAgy(ctx, deps).catch((e) => ({ slug: null, status: 'error', reason: String(e.message || e) }));
    cache.agy = Object.assign({ checkedAt: nowMs }, a);
  }
  writeCache(ctx, cache);
  return cache;
}

export {
  FILE,
  KIRO_NOT_READ,
  COPILOT_SIGNED_OUT,
  readCache,
  refreshAll,
  readAgy,
  readKiro,
  readCodexAll,
  readCopilot,
  copilotLogin,
  copilotConfigPresent,
  copilotKeychainHasToken,
  copilotSignIn,
  extractCopilotCredits,
  parseKiro,
};
