// One isolated Claude Code config directory per saved account: <configDir>/accounts/<acct>/claude.
//
// A headless job on account A runs the OFFICIAL `claude` binary with CLAUDE_CONFIG_DIR pointing here,
// so jobs on different accounts run at the same time and nothing is switched: the machine's live
// login (~/.claude), the desktop app and every other terminal stay where they are. There is no proxy,
// no per-request token injection and no request rewriting: one official client process per account.
//
// Credentials. The directory is seeded with the account's saved CLI login (.credentials.json, 0600;
// on macOS Claude may move it into its own Keychain item, named from a hash of this directory). The
// newer of the two copies wins, by the access token's expiry, and a renewed login is only ever written
// back to the SAME account: the directory's copy to that account's saved login, the saved login to that
// account's directory. Never across accounts.
//
// Shared, read-mostly items (settings.json, CLAUDE.md, skills, commands, agents) follow the user in
// through the same manifest-tracked links the parallel session uses (session.js).
import fs from 'fs';
import path from 'path';
import * as profiles from './profiles.js';
import * as session from './session.js';
import * as claudeCfg from './claude.js';
import * as _capturekeep from './capturekeep.js';
import * as _login from './login.js';
import { atomicWrite } from './fsutil.js';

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

// The credential the directory holds now: the plaintext file, or (macOS) the hashed Keychain item.
function dirCredential(ctx, dir, opts) {
  opts = opts || {};
  return _login.readIsolatedCredential(dir, { run: opts.run, platform: opts.platform || ctx.platform });
}

// Can this account run headless at all? It needs a saved CLI OAuth login.
function runnable(ctx, name) {
  let blob = null;
  try {
    blob = ctx.store.getProfile(name);
  } catch {
    blob = null;
  }
  return oauthBlob(blob);
}

// Create or refresh the account's directory. Returns { dir, wrote } where wrote says whether the saved
// login was written into the directory (false when the directory already held a newer one).
function prepare(ctx, name, opts) {
  opts = opts || {};
  const stored = ctx.store.getProfile(name);
  if (!stored)
    throw new Error("account '" + name + "' has no saved CLI login — run 'keyflip add' while signed in to it");
  if (!oauthBlob(stored)) throw new Error("account '" + name + "' has an unreadable CLI login — re-add the account");
  const dir = dirOf(ctx, name);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let wrote = false;
  const current = dirCredential(ctx, dir, opts);
  if (!current || expiresOf(stored) > expiresOf(current)) {
    atomicWrite(path.join(dir, '.credentials.json'), stored, 0o600);
    wrote = true;
  }
  const meta = profiles.read(ctx.configDir, name) || {};
  const cfgPath = path.join(dir, '.claude.json');
  const existing = claudeCfg.readConfig(cfgPath) || {};
  existing.hasCompletedOnboarding = true;
  if (meta.oauthAccount) existing.oauthAccount = meta.oauthAccount;
  if (meta.userID) existing.userID = meta.userID;
  claudeCfg.writeConfig(cfgPath, existing);
  session.syncShared(ctx, dir, opts.share !== false, []);
  return { dir: dir, wrote: wrote };
}

// The job's environment: CLAUDE_CONFIG_DIR = the account's directory, and every variable that would
// make claude skip the account's login (an API key, an OAuth token in the environment) removed.
function envFor(ctx, name, baseEnv) {
  return session.sessionEnv(ctx, dirOf(ctx, name), baseEnv || process.env).env;
}

// After Claude renewed the login inside the directory, keep the saved login current. Only this
// account's own saved login is ever written, and only by a newer credential that can still renew.
function syncBack(ctx, name, opts) {
  const dir = dirOf(ctx, name);
  if (!fs.existsSync(dir)) return { account: name, result: 'no-dir' };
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

// Every account that has a directory, both ways (directory -> saved login, saved login -> directory).
function syncAll(ctx, opts) {
  let names = [];
  try {
    names = fs.readdirSync(accountsRoot(ctx)).filter(function (n) {
      return profiles.isValidName(n) && profiles.exists(ctx.configDir, n);
    });
  } catch {
    names = [];
  }
  return names.map(function (n) {
    const back = syncBack(ctx, n, opts);
    let forward = null;
    try {
      forward = prepare(ctx, n, opts).wrote ? 'written' : 'current';
    } catch (e) {
      forward = 'error: ' + String((e && e.message) || e).slice(0, 120);
    }
    return { account: n, back: back.result, forward: forward };
  });
}

export { accountsRoot, dirOf, prepare, envFor, syncBack, syncAll, runnable, expiresOf };
