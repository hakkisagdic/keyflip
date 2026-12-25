// One isolated Claude Code config directory per saved account: <configDir>/accounts/<acct>/claude.
//
// A headless job on account A runs the OFFICIAL `claude` binary with CLAUDE_CONFIG_DIR pointing at A's
// home, so jobs on different accounts run at the same time and nothing is switched. There is no proxy,
// no per-request token injection and no request rewriting: one official client process per account.
//
// One login, one holder. A refresh token is single-use: two holders of the same login that renew it
// independently log each other out. So an account runs where its login already lives:
//   live     the account is the machine's live CLI login: the job shares ~/.claude (no copy is made);
//   session  a parallel session (`keyflip run <name>`) is using it: the job shares that session's dir;
//   own      otherwise its own directory here, seeded from the saved login.
// While a job runs on an account, keyflip's own renewal leaves that saved login alone
// (identity.inUseAccounts counts runner jobs).
//
// Credentials in the own directory. Claude keeps them in .credentials.json (0600) and, on macOS, may
// move them into its Keychain item named from a hash of the directory. By default on macOS, background/runner
// paths skip reading the Keychain copy (since the claude binary creates it and `-w` prompts without consent)
// and rely on .credentials.json; only with explicit consent (allowKeychainPrompt / KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1)
// are both copies read and compared by expiry. A renewed login is written back only to the SAME account,
// and only after the directory's identity (.claude.json oauthAccount) is checked against that account: a directory
// signed in to someone else is never saved anywhere.
//
// Shared, read-mostly items (settings.json, CLAUDE.md, skills, commands, agents) follow the user in
// through the same manifest-tracked links the parallel session uses (session.js), set up once.
import fs from 'fs';
import path from 'path';
import * as profiles from './profiles.js';
import * as session from './session.js';
import * as claudeCfg from './claude.js';
import * as _capturekeep from './capturekeep.js';
import * as _login from './login.js';
import * as longtoken from './longtoken.js';
import * as _oauth from './oauth.js';
import * as _log from './log.js';
import { run as execRun } from './exec.js';
import { hasKeychainConsent } from './keychainconsent.js';
import { atomicWrite } from './fsutil.js';

const MANIFEST = '.keyflip-shared.json';
// Left by forget() in a directory whose Keychain copy it could not remove: whatever that copy holds belongs to a
// removed account, so prepare() treats the directory as another account's.
const FORGOTTEN = '.keyflip-forgotten';

function accountsRoot(ctx) {
  return path.join(ctx.configDir, 'accounts');
}

function dirOf(ctx, name) {
  if (!profiles.isValidName(name)) throw new Error("invalid account name: '" + name + "'");
  return path.join(accountsRoot(ctx), name, 'claude');
}

function expiresOf(blob) {
  try {
    const d = JSON.parse(blob);
    const e = d && d.claudeAiOauth && d.claudeAiOauth.expiresAt;
    return typeof e === 'number' && isFinite(e) ? e : 0;
  } catch {
    return 0;
  }
}

function oauthBlob(blob) {
  try {
    const d = JSON.parse(blob);
    return !!(d && d.claudeAiOauth && typeof d.claudeAiOauth.accessToken === 'string' && d.claudeAiOauth.accessToken);
  } catch {
    return false;
  }
}

function platformOf(ctx, opts) {
  return (opts && opts.platform) || ctx.platform || process.platform;
}
function runOf(opts) {
  return opts && opts.run !== undefined ? opts.run : execRun;
}

// Both copies the directory may hold: { file, keychain } (each a blob or null). keychainKnown says whether the
// Keychain copy was really read (or is proven absent): false without consent and after a failed or timed-out read.
function dirCopies(ctx, dir, opts) {
  let file = null;
  try {
    file = _login.validBlob(fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8'));
  } catch {
    file = null;
  }
  let keychain = null;
  let keychainKnown = false;
  const run = runOf(opts);
  const env = (opts && opts.env) || (ctx && ctx.env) || process.env;
  const kcAllowed =
    !!(opts && opts.allowKeychainPrompt === true) ||
    !!(ctx && ctx.allowKeychainPrompt === true) ||
    (env && env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT === '1');
  if (platformOf(ctx, opts) === 'darwin' && run && kcAllowed) {
    try {
      const svc = _login.isoKeychainService(dir);
      const probe = run('/usr/bin/security', ['find-generic-password', '-s', svc], undefined, { timeoutMs: 8000 });
      if (probe && probe.code === 0) {
        const r = run('/usr/bin/security', ['find-generic-password', '-s', svc, '-w'], undefined, {
          timeoutMs: 8000,
        });
        if (r && r.code === 0 && r.stdout) {
          keychain = _login.validBlob(String(r.stdout).trim());
          keychainKnown = true;
        }
      } else if (probe && probe.code === 44) keychainKnown = true; // no such item
    } catch {
      keychain = null;
      keychainKnown = false;
    }
  }
  return { file: file, keychain: keychain, keychainKnown: keychainKnown };
}

// The newer of the directory's copies.
function dirCredential(ctx, dir, opts) {
  return newerOf(dirCopies(ctx, dir, opts));
}
function newerOf(c) {
  if (c.file && c.keychain) return expiresOf(c.keychain) > expiresOf(c.file) ? c.keychain : c.file;
  return c.file || c.keychain;
}

// Before prepare() replaces a login: is the identity file there but unreadable (a permission, a disk error)? Then nobody
// can tell whose login the directory holds, and it stays as it is. A file that is just being written is read again.
function requireReadableIdentity(name, dir) {
  const file = path.join(dir, '.claude.json');
  for (let i = 0; ; i++) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') return;
      throw stop(name, 'its .claude.json could not be read (' + ((e && e.code) || 'error') + ')');
    }
    try {
      JSON.parse(text);
      return;
    } catch {
      if (i === 2) return; // damaged: isUnknown() below
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}
function stop(name, why) {
  const e = /** @type {any} */ (
    new Error("the job directory of '" + name + "' was left as it is: " + why + '; fix that and try again')
  );
  e.code = 'JOB_LOGIN_UNREADABLE';
  return e;
}

function isKept(ctx, name, blob) {
  return _capturekeep.list(ctx, name, 'cli').some(function (b) {
    try {
      return fs.readFileSync(path.join(b.dir, 'cli.json'), 'utf8') === blob;
    } catch {
      return false;
    }
  });
}

// The logins a directory holds that prepare() is about to delete or write over are kept as a dated backup of `name`,
// marked as not confirmed (they can be another account's). One that cannot be read or kept stops prepare().
function keepReplaced(ctx, name, dir, stored, opts) {
  const blobs = [];
  try {
    blobs.push(fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8'));
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw stop(name, 'its .credentials.json could not be read');
  }
  if (hasKeychainConsent(ctx, opts) && !noKeychainCopy(ctx, dir, opts)) {
    const copies = dirCopies(ctx, dir, opts);
    if (!copies.keychainKnown) throw stop(name, 'its Keychain copy could not be read');
    if (copies.keychain) blobs.push(copies.keychain);
  }
  blobs.forEach(function (raw, i) {
    const blob = _login.validBlob(raw);
    if (!blob || blob === stored || blobs.indexOf(raw) !== i || isKept(ctx, name, blob)) return;
    const kept = _capturekeep.backupCli(ctx, name, blob, { unconfirmed: true });
    if (!kept) throw stop(name, 'a copy of its login could not be written');
    _log.log(
      'jobs: the login in the job directory of ' +
        name +
        ' was replaced; it is not known to be the login of this account and is kept as ' +
        path.basename(kept) +
        ' (keyflip restore-capture ' +
        name +
        ' --list)',
    );
  });
}

// The identity the directory is signed in to (.claude.json oauthAccount), and whether it is `name`.
function identityOf(dir) {
  const cfg = claudeCfg.readConfig(path.join(dir, '.claude.json')) || {};
  return cfg.oauthAccount && typeof cfg.oauthAccount === 'object' ? cfg.oauthAccount : null;
}
function sameAccount(ctx, name, acct) {
  const meta = profiles.read(ctx.configDir, name) || {};
  const want = meta.oauthAccount || null;
  if (!want || !acct) return null; // cannot tell
  if (want.accountUuid && acct.accountUuid) return want.accountUuid === acct.accountUuid;
  if (want.emailAddress && acct.emailAddress)
    return String(want.emailAddress).toLowerCase() === String(acct.emailAddress).toLowerCase();
  return null;
}

// Which login a headless job on `name` would use: 'oauth' (the saved CLI OAuth profile), 'long-lived'
// (no OAuth profile, but a usable one-year `keyflip login --long-lived` token) or null (none, or no known
// identity). The OAuth profile wins when both exist. A known identity (oauthAccount in the saved metadata)
// is needed for both: without one a renewed login could never be checked and saved back, and the saved
// copy would be left holding a spent refresh token.
function loginKind(ctx, name) {
  return loginState(ctx, name).kind;
}

// The saved CLI login of `name` as { kind: 'oauth'|'long-lived'|null, unreadable: string|null }.
// unreadable says the credential store could not be read (Keychain timeout, locked keychain, refused
// access): the login may well be there, so callers must say "keychain unreadable", never "no saved
// CLI login", and must not treat the account as gone.
function loginState(ctx, name) {
  const meta = profiles.read(ctx.configDir, name) || {};
  const o = meta.oauthAccount || {};
  if (!o.accountUuid && !o.emailAddress) return { kind: null, unreadable: null };
  let fault = null;
  const read = function (key) {
    try {
      return ctx.store.getProfile(key);
    } catch (e) {
      if (e && e.code === 'EKEYCHAIN' && !fault) fault = e;
      return null;
    }
  };
  if (oauthBlob(read(name))) return { kind: 'oauth', unreadable: null };
  const ll = read(longtoken.storeName(name));
  if (ll && longtoken.isUsable(ll)) return { kind: 'long-lived', unreadable: null };
  return { kind: null, unreadable: fault ? keychainText(fault) : null };
}

// A store error in a few words (never a secret: the Keychain errors carry the service name only).
function keychainText(e) {
  return String((e && e.message) || (e && e.code) || e || 'keychain error')
    .replace(/\s+—\s+unlock the login keychain and try again$/, '')
    .slice(0, 160);
}

// Why `name` cannot take a job, for the "skipped" lists: a dead login, a duplicate credential, an unreadable Keychain, or
// genuinely no saved CLI login. r: a reading with deadReason / unreadable (pace.readAccounts).
function notRunnableReason(r) {
  if (r.deadReason) return r.deadReason;
  if (r.duplicate) return r.duplicate;
  // pace rows carry the Keychain fault in `keychainUnreadable`; their `unreadable` is the no-reading reason
  const ku = Object.prototype.hasOwnProperty.call(r, 'keychainUnreadable') ? r.keychainUnreadable : r.unreadable;
  if (ku) return r.account + ': keychain unreadable, the saved login could not be read (' + ku + ')';
  return r.account + ': no saved CLI login';
}

// A saved OAuth login that is past its expiry AND whose last refresh was rejected (`dead`): it cannot
// authenticate and nothing renews it but a sign-in. -> a reason string, or null. A long-lived token, a
// still-valid token and an expired one that was never tried / failed transiently / was refreshed are NOT dead.
function deadLogin(ctx, name, opts) {
  opts = opts || {};
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  let st = null;
  try {
    st = _oauth.tokenStatusForAccount(ctx, name, { nowMs: nowMs });
  } catch {
    return null;
  }
  if (!st || st.tokenKind !== 'oauth') return null;
  if (typeof st.tokenExpiresAtMs !== 'number' || st.tokenExpiresAtMs > nowMs) return null;
  if (!st.lastRefresh || st.lastRefresh.result !== 'dead') return null;
  // The rejection must be about THIS saved login: a newer one (after `keyflip login`) is untried.
  let entry = null;
  try {
    entry = _oauth.readRefreshState(ctx)[name] || null;
  } catch {
    entry = null;
  }
  if (entry && typeof entry.deadForExpiresAt === 'number' && entry.deadForExpiresAt !== st.tokenExpiresAtMs)
    return null;
  return name + ': saved login expired, refresh rejected (run: keyflip login ' + name + ')';
}

// Can this account run headless at all? It needs a saved CLI login of either kind (loginKind) that is not dead.
function runnable(ctx, name, opts) {
  if (loginKind(ctx, name) === null) return false;
  return deadLogin(ctx, name, opts) === null;
}

// Where a job on `name` runs: { mode: 'live'|'session'|'own', dir } (dir null for live: ~/.claude).
async function homeFor(ctx, name, opts) {
  opts = opts || {};
  let why = {};
  try {
    const identity = await import('./identity.js');
    why = (opts.inUseAccounts || identity.inUseAccounts)(ctx).why || {};
  } catch {
    why = {};
  }
  const w = why[name] || '';
  if (/live/.test(w)) return { mode: 'live', dir: null, why: w };
  if (/parallel session/.test(w)) return { mode: 'session', dir: session.sessionDir(ctx, name), why: w };
  return { mode: 'own', dir: dirOf(ctx, name), why: null };
}

// -> true when the directory has no Keychain copy any more (always so off macOS).
function removeKeychainCopy(ctx, dir, opts) {
  return _login.cleanIsolatedKeychain(dir, { platform: platformOf(ctx, opts), run: runOf(opts) });
}

// Is it certain that the Keychain holds no copy for this directory? A look at the item's attributes, which never asks.
function noKeychainCopy(ctx, dir, opts) {
  if (platformOf(ctx, opts) !== 'darwin') return true;
  const run = runOf(opts);
  if (!run) return false;
  try {
    const r = run('/usr/bin/security', ['find-generic-password', '-s', _login.isoKeychainService(dir)], undefined, {
      timeoutMs: 8000,
    });
    return !!r && r.code === 44;
  } catch {
    return false;
  }
}

// A directory that does not say who it is signed in to (a missing or damaged .claude.json) is `name`'s own only when
// its credential file is the saved login of `name` and nothing else is there.
function isUnknown(ctx, name, dir, stored, opts) {
  const o = (profiles.read(ctx.configDir, name) || {}).oauthAccount || {};
  if (!o.accountUuid && !o.emailAddress) return false; // no saved identity: the directory gets none either
  let file = null;
  try {
    file = fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8');
  } catch (e) {
    if (!e || e.code !== 'ENOENT') return true;
  }
  return !((file === null || file === stored) && noKeychainCopy(ctx, dir, opts));
}

// The directory holds another account's login, or one nobody can tell (`unknown`): its Keychain copy goes before
// anything is written for `name`. Without consent (asked first), or when the removal is not confirmed, this throws and
// the directory stays as it is.
function foreignCopyError(name, unknown, why) {
  const e = /** @type {any} */ (
    new Error(
      "the job directory of '" +
        name +
        (unknown
          ? "' does not say which account it is signed in to, and "
          : "' was signed in to another account, and ") +
        why,
    )
  );
  e.code = 'KEYCHAIN_FOREIGN_LOGIN';
  return e;
}
function requireRemovable(ctx, name, dir, opts, unknown) {
  if ((unknown && noKeychainCopy(ctx, dir, opts)) || hasKeychainConsent(ctx, opts)) return;
  if (platformOf(ctx, opts) !== 'darwin') return;
  throw foreignCopyError(
    name,
    unknown,
    'removing its Keychain copy needs your consent; run this once with KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1',
  );
}
function removeForeignCopy(ctx, name, dir, opts, unknown) {
  if (unknown && noKeychainCopy(ctx, dir, opts)) return;
  if (removeKeychainCopy(ctx, dir, opts)) return;
  throw foreignCopyError(
    name,
    unknown,
    'its Keychain copy could not be removed; unlock the login keychain and try again',
  );
}

// Create or refresh the account's own directory. Returns { dir, wrote }: wrote says whether the saved
// login was written in (false when the directory already held a newer login of the same account).
// An account with only a one-year token (no OAuth profile) gets the directory and no credential file:
// { dir, wrote: false, env: { CLAUDE_CODE_OAUTH_TOKEN } }. That env is for the job's process only.
function prepare(ctx, name, opts) {
  opts = opts || {};
  const stored = ctx.store.getProfile(name);
  let token = null;
  if (!oauthBlob(stored)) {
    token = longtoken.usableToken(ctx.store, name);
    if (!token) {
      if (!stored)
        throw new Error("account '" + name + "' has no saved CLI login — run 'keyflip add' while signed in to it");
      throw new Error("account '" + name + "' has an unreadable CLI login — re-add the account");
    }
  }
  const dir = dirOf(ctx, name);
  const fresh = !fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // A directory signed in to another identity (a removed and re-added name, a `claude /login` inside it)
  // keeps nothing: the saved login of `name` replaces it. So does one that forget() marked, and one that does not say
  // whose login it holds: it gets the identity of `name` below, and syncBack() would then save that login as `name`'s.
  const marker = path.join(dir, FORGOTTEN);
  const removed = fs.existsSync(marker);
  if (!removed && !fresh) requireReadableIdentity(name, dir);
  const same = removed ? false : sameAccount(ctx, name, identityOf(dir));
  const unknown = same === null && !fresh && isUnknown(ctx, name, dir, stored, opts);
  const foreign = same === false || unknown;
  if (foreign) {
    requireRemovable(ctx, name, dir, opts, unknown);
    if (!removed) keepReplaced(ctx, name, dir, stored, opts); // a removed account's login is not kept
    removeForeignCopy(ctx, name, dir, opts, unknown);
    // With a one-year token no file is written over it.
    if (token) fs.rmSync(path.join(dir, '.credentials.json'), { force: true });
  }
  const copies = foreign || token ? null : dirCopies(ctx, dir, opts);
  const current = copies ? newerOf(copies) : null;
  let wrote = false;
  if (!token && (!current || expiresOf(stored) > expiresOf(current))) {
    atomicWrite(path.join(dir, '.credentials.json'), stored, 0o600);
    // An older Keychain copy must not shadow it (a foreign one is gone already). Only a consented read can tell
    // that the copy is older: claude may have moved a NEWER login out of .credentials.json into the Keychain, and
    // deleting that one would lose the only valid login. Without consent, or when the read gave no answer, it stays.
    if (hasKeychainConsent(ctx, opts) && copies && copies.keychainKnown) removeKeychainCopy(ctx, dir, opts);
    wrote = true;
  }
  const meta = profiles.read(ctx.configDir, name) || {};
  const cfgPath = path.join(dir, '.claude.json');
  const existing = claudeCfg.readConfig(cfgPath) || {};
  let changed = existing.hasCompletedOnboarding !== true;
  existing.hasCompletedOnboarding = true;
  if (meta.oauthAccount && (foreign || !existing.oauthAccount)) {
    existing.oauthAccount = meta.oauthAccount;
    changed = true;
  }
  if (meta.userID && (foreign || !existing.userID)) {
    existing.userID = meta.userID;
    changed = true;
  }
  if (changed) claudeCfg.writeConfig(cfgPath, existing);
  fs.rmSync(marker, { force: true }); // last: until here a failed prepare leaves the directory marked
  // The shared links are set up once; re-linking under a running job would pull them away from it.
  if (fresh || !fs.existsSync(path.join(dir, MANIFEST))) session.syncShared(ctx, dir, opts.share !== false, []);
  if (token) return { dir: dir, wrote: false, env: { CLAUDE_CODE_OAUTH_TOKEN: token } };
  return { dir: dir, wrote: wrote };
}

// The job's environment for a home (homeFor): the config directory set (or, for the live login, left
// at its default), and every variable that would carry the login elsewhere or replace it removed: an
// API key or OAuth token in the environment, and ANTHROPIC_BASE_URL (a subscription token must never
// go to a gateway).
function envForHome(ctx, home, baseEnv) {
  const base = Object.assign({}, baseEnv || process.env);
  if (home.mode === 'live') {
    session.AUTH_OVERRIDE_ENV_VARS.forEach(function (k) {
      delete base[k];
    });
    delete base.ANTHROPIC_BASE_URL;
    delete base.CLAUDE_CONFIG_DIR;
    return base;
  }
  return session.sessionEnv(ctx, home.dir, base, { envOverrides: { ANTHROPIC_BASE_URL: null } }).env;
}

function envFor(ctx, name, baseEnv) {
  return envForHome(ctx, { mode: 'own', dir: dirOf(ctx, name) }, baseEnv);
}

// A Claude Code settings file that routes requests to a gateway would carry the account's login there.
function gatewayRouting(settingsPath) {
  let cfg = null;
  try {
    cfg = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  } catch {
    return null;
  }
  if (!cfg || typeof cfg !== 'object') return null;
  if (cfg.apiKeyHelper) return 'apiKeyHelper is set';
  const env = cfg.env && typeof cfg.env === 'object' ? cfg.env : {};
  if (env.ANTHROPIC_BASE_URL) return 'env.ANTHROPIC_BASE_URL is set';
  if (env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY) return 'an API key or token is set in env';
  return null;
}

// After Claude renewed the login inside the directory, keep the saved login current. Only this
// account's own saved login is ever written: the directory must be signed in to that account, and
// only a newer credential that can still renew replaces it.
function syncBack(ctx, name, opts) {
  const dir = dirOf(ctx, name);
  if (!fs.existsSync(dir)) return { account: name, result: 'no-dir' };
  if (!profiles.exists(ctx.configDir, name)) {
    // Removed meanwhile (the rule of session.syncBack): nothing brings its login back, and the one a job wrote since
    // then goes too.
    const stays = forgetDir(ctx, dir, opts, true);
    stays.forEach((s) => _log.log('jobs: ' + name + ' is removed, but ' + s.path + ' stays: ' + s.why));
    return { account: name, result: stays.length ? 'removed-stays' : 'removed' };
  }
  // A one-year-token account holds no renewable login in its directory: nothing to save back.
  if (loginKind(ctx, name) === 'long-lived') return { account: name, result: 'long-lived' };
  const same = sameAccount(ctx, name, identityOf(dir));
  if (same === false) return { account: name, result: 'wrong-account' };
  if (same === null) return { account: name, result: 'unverified' };
  const cur = dirCredential(ctx, dir, opts);
  if (!cur) return { account: name, result: 'no-credential' };
  let prev = null;
  try {
    prev = ctx.store.getProfile(name);
  } catch {
    prev = null;
  }
  if (cur === prev) return { account: name, result: 'same' };
  if (prev && expiresOf(cur) <= expiresOf(prev)) return { account: name, result: 'saved-is-newer' };
  if (!_capturekeep.cliVerdict(prev, cur).ok) return { account: name, result: 'refused' };
  try {
    ctx.store.setProfile(name, cur);
    return { account: name, result: 'saved' };
  } catch (e) {
    return { account: name, result: 'error', error: String((e && e.message) || e).slice(0, 120) };
  }
}

// opts.removed: also the directories of removed accounts that hold a login again.
function dirNames(ctx, opts) {
  try {
    return fs.readdirSync(accountsRoot(ctx)).filter(function (n) {
      if (!profiles.isValidName(n)) return false;
      if (profiles.exists(ctx.configDir, n)) return true;
      return !!(opts && opts.removed) && fs.existsSync(path.join(dirOf(ctx, n), '.credentials.json'));
    });
  } catch {
    return [];
  }
}

// Directory -> saved login, for every account directory. Run BEFORE any renewal of the saved logins,
// so a renewal never spends a refresh token a job has already rotated.
function syncBackAll(ctx, opts) {
  return dirNames(ctx, { removed: true }).map(function (n) {
    return syncBack(ctx, n, opts);
  });
}

// Saved login -> directory, for every account directory no job is using now.
function syncForwardAll(ctx, opts) {
  opts = opts || {};
  const busy = opts.busy || {};
  return dirNames(ctx).map(function (n) {
    if (busy[n]) return { account: n, result: 'in-use' };
    try {
      return { account: n, result: prepare(ctx, n, opts).wrote ? 'written' : 'current' };
    } catch (e) {
      return { account: n, result: 'error', error: String((e && e.message) || e).slice(0, 120) };
    }
  });
}

function syncAll(ctx, opts) {
  const back = syncBackAll(ctx, opts);
  const fwd = syncForwardAll(ctx, opts);
  return back.map(function (b) {
    const f = fwd.find((x) => x.account === b.account); // a removed account has none
    return { account: b.account, back: b.result, forward: f ? f.result : null };
  });
}

// The account is removed: its job directory and the directory of its parallel session (`keyflip run`) keep no login (the
// credential file and the identity go, and the Keychain copy with explicit Keychain consent; conversation files stay).
// Where the Keychain copy may remain, the job directory is marked for prepare().
// -> what stays: [{ path, why }]
function forget(ctx, name, opts) {
  let dir;
  try {
    dir = dirOf(ctx, name);
  } catch {
    return [];
  }
  return forgetDir(ctx, dir, opts, true).concat(forgetDir(ctx, session.sessionDir(ctx, name), opts, false));
}
function forgetDir(ctx, dir, opts, mark) {
  if (!fs.existsSync(dir)) return [];
  const stays = [];
  const file = path.join(dir, '.credentials.json');
  try {
    fs.rmSync(file, { force: true });
  } catch (e) {
    stays.push({ path: file, why: 'could not be removed (' + ((e && e.code) || 'error') + ')' });
  }
  const removed = hasKeychainConsent(ctx, opts) && removeKeychainCopy(ctx, dir, opts);
  if (!removed && !noKeychainCopy(ctx, dir, opts))
    stays.push({
      path: dir,
      why: "its login may still be in the Keychain, as '" + _login.isoKeychainService(dir) + "' (Keychain Access)",
    });
  try {
    // Before the identity goes: if the mark cannot be written, the identity still tells whose directory it was.
    if (mark && !removed) atomicWrite(path.join(dir, FORGOTTEN), '', 0o600);
    const cfgPath = path.join(dir, '.claude.json');
    const cfg = claudeCfg.readConfig(cfgPath);
    if (cfg) {
      delete cfg.oauthAccount;
      delete cfg.userID;
      claudeCfg.writeConfig(cfgPath, cfg);
    }
  } catch {
    /* ignore */
  }
  return stays;
}

export {
  accountsRoot,
  dirOf,
  homeFor,
  prepare,
  envFor,
  envForHome,
  gatewayRouting,
  syncBack,
  syncBackAll,
  syncForwardAll,
  syncAll,
  forget,
  runnable,
  deadLogin,
  loginKind,
  loginState,
  keychainText,
  notRunnableReason,
  expiresOf,
  dirCopies,
};
