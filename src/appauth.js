// Switch the Claude *desktop app*'s own login (separate from the CLI creds).
//
// The app keeps its OAuth login as encrypted blobs in
//   <appData>/config.json  ->  "oauth:tokenCache" and "oauth:tokenCacheV2"
// encrypted with a machine-stable key in the Keychain ("Claude Safe Storage").
// The account is inside the token (no plaintext account field), so swapping these
// blobs — while the app is closed — logs the app into the other account without a
// manual re-login. We snapshot them per profile on `add` and restore on `switch`.
//
// Cross-platform: macOS (Keychain), Windows (DPAPI + Local State, AES-256-GCM), and
// Linux (libsecret via secret-tool, same v10 blob format as macOS). The apply/sign-out
// side is file-copy of the opaque blobs + cookies, so it is platform-agnostic given
// ctx.appDataDir (set per-platform in context.js). Detection of WHICH account differs
// only in how the safeStorage key is obtained (getSafeStoragePassword / decryptAppBlobWin).
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { atomicWrite, stageWrite } from './fsutil.js';
import { run } from './exec.js';
import * as profiles from './profiles.js';
import * as _win from './wincrypt.js';
import * as _capturekeep from './capturekeep.js';
import * as _savedlogin from './savedlogin.js';
import * as _ledger from './ledger.js';
import * as _appsignin from './appsignin.js';
import * as _sessionage from './sessionage.js';
import * as _sqliteread from './sqliteread.js';
import * as _log from './log.js';
import { isMissing } from './readfault.js';
import { hasKeychainConsent } from './keychainconsent.js';

const KEYS = ['oauth:tokenCache', 'oauth:tokenCacheV2'];

// The app's REAL login is its claude.ai session cookie (sessionKey) in the Cookies
// SQLite DB — config.json's oauth:tokenCache is only a derived cache the app
// re-creates from the cookie on launch. So sign-out/switch must handle Cookies too.
function cookiesPath(ctx) {
  return ctx.appDataDir ? path.join(ctx.appDataDir, 'Cookies') : null;
}
function cookiesJournalPath(ctx) {
  return ctx.appDataDir ? path.join(ctx.appDataDir, 'Cookies-journal') : null;
}
function profileCookiesPath(ctx, name) {
  return path.join(ctx.configDir, 'app', name + '.cookies');
}

function configPath(ctx) {
  return ctx.appDataDir ? path.join(ctx.appDataDir, 'config.json') : null;
}
// Kept in an "app/" subdir so it never shows up in profiles.list() (which scans
// configDir for <name>.json).
function profilePath(ctx, name) {
  return path.join(ctx.configDir, 'app', name + '.json');
}
// There from just before a switch replaces the first of the app's two files until both are in place, or both are what
// they were again. Holds the time (epoch ms). While it is there, the token of one account may lie beside the cookies of
// another.
function unfinishedPath(ctx) {
  return path.join(ctx.configDir, 'app', '.unfinished-switch');
}
function readJSON(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    return null;
  }
}

function hasProfile(ctx, name) {
  try {
    return fs.existsSync(profilePath(ctx, name));
  } catch (e) {
    return false;
  }
}

// Best-effort: which org the desktop app is currently signed into, inferred from
// the most recently touched "dxt:allowlistLastUpdated:<orgUuid>" key in config.json.
// Lets `capture-app` attach the token to the right account without trusting the CLI.
function detectActiveOrg(ctx) {
  const cp = configPath(ctx);
  if (!cp) return null;
  const cfg = readJSON(cp);
  if (!cfg) return null;
  let best = null,
    bestTs = '';
  Object.keys(cfg).forEach(function (k) {
    const m = /^dxt:allowlistLastUpdated:(.+)$/.exec(k);
    if (m && typeof cfg[k] === 'string' && cfg[k] > bestTs) {
      bestTs = cfg[k];
      best = m[1];
    }
  });
  return best;
}

// ---- decrypting the app's token cache (Electron safeStorage, macOS) ----
// Format: base64( "v10" + AES-128-CBC(data) ), key = PBKDF2-SHA1(password,
// "saltysalt", 1003, 16), IV = 16 spaces; password lives in the login Keychain
// ("Claude Safe Storage"/"Claude Key"). We only use this to identify WHICH
// account the app is signed into — nothing decrypted is ever written or printed.
// v10 (macOS/Chromium) or v11 (Windows) encrypted-value prefix.
function isEncBlob(b64) {
  try {
    const p = Buffer.from(String(b64), 'base64').slice(0, 3).toString();
    return p === 'v10' || p === 'v11';
  } catch (e) {
    return false;
  }
}
// Windows: decrypt the app's AES-256-GCM token cache using the DPAPI-protected master key from
// the Electron "Local State" file. Isolated + gated to win32; ctx.dpapi is injectable for tests.
function decryptAppBlobWin(ctx, b64) {
  const win = _win;
  const lsPath = ctx.localStatePath || (ctx.appDataDir ? path.join(ctx.appDataDir, 'Local State') : null);
  if (!lsPath) return null;
  let ls;
  try {
    ls = fs.readFileSync(lsPath, 'utf8');
  } catch (e) {
    return null;
  }
  const key = win.masterKey(ls, ctx.dpapi ? { unprotect: ctx.dpapi } : {});
  if (!key) return null;
  return win.decryptValue(b64, key);
}
function decryptBlob(b64, password) {
  try {
    const buf = Buffer.from(String(b64), 'base64');
    if (buf.slice(0, 3).toString() !== 'v10') return null;
    const key = crypto.pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1');
    const d = crypto.createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
    return Buffer.concat([d.update(buf.slice(3)), d.final()]).toString('utf8');
  } catch (e) {
    return null;
  }
}
// May this call learn which account the app is on without asking the person at the Mac? A background pass has
// no consent to open the Keychain window, so there the answer is no and nothing it does can be checked.
function canReadSafeStorage(ctx) {
  // Set on the context, even to null, it is the whole answer (see getSafeStoragePassword).
  if (ctx && Object.prototype.hasOwnProperty.call(ctx, 'safeStoragePassword')) return !!ctx.safeStoragePassword;
  if (process.env.KEYFLIP_SAFE_STORAGE_PW) return true;
  return hasKeychainConsent(ctx);
}
function getSafeStoragePassword(ctx) {
  // An explicitly-set property (even null) is authoritative — lets tests inject a
  // locked/denied keychain without shelling out to the real `security`/`secret-tool` binary.
  if (ctx && Object.prototype.hasOwnProperty.call(ctx, 'safeStoragePassword')) return ctx.safeStoragePassword;
  // Same door for a SPAWNED CLI (integration tests): the property cannot cross a process boundary,
  // so an env override stands in. Never set in normal use — the real key comes from the Keychain.
  if (process.env.KEYFLIP_SAFE_STORAGE_PW) return process.env.KEYFLIP_SAFE_STORAGE_PW;
  if (ctx && ctx.platform === 'linux') {
    // Linux Electron safeStorage keeps the key in the OS keyring (libsecret / gnome-keyring /
    // kwallet), the same as Chromium's OSCrypt. Look it up with secret-tool by the schema
    // Chromium/Electron use: attribute `application=Claude`. NEEDS-VERIFICATION: the exact
    // attribute/schema can vary by build; if this returns nothing, the app may be on the
    // "basic_text" backend (hardcoded password) — inject ctx.safeStoragePassword to override.
    const r = run('secret-tool', ['lookup', 'application', 'Claude']);
    return r.code === 0 && r.stdout ? r.stdout.replace(/\r?\n$/, '') : null;
  }
  if (!(ctx && ctx.allowKeychainPrompt === true) && process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT !== '1') {
    return null;
  }
  // One consented operation may read the login more than once: ctx.safeStorageMemo keeps the key in memory for
  // it, so the person answers one dialog. ctx.run is the usual runner seam, never consent.
  const memo = (ctx && ctx.safeStorageMemo) || {};
  if (memo.key) return memo.key;
  const exec = (ctx && ctx.run) || run;
  const r = exec('/usr/bin/security', ['find-generic-password', '-s', 'Claude Safe Storage', '-a', 'Claude Key', '-w']);
  if (!r || r.code !== 0) return null;
  memo.key = String(r.stdout || '').replace(/\r?\n$/, '');
  return memo.key;
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

// Scan a small tree for an "emailAddress" field (bounded; best-effort).
function findEmailUnder(dir, budget) {
  let left = budget || 80;
  function walk(d) {
    if (left <= 0) return null;
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch (e) {
      return null;
    }
    for (const ent of entries) {
      if (left <= 0) return null;
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) {
        const r = walk(p);
        if (r) return r;
      } else if (ent.isFile() && /\.(json|backup\.[0-9]+)$/.test(ent.name)) {
        left -= 1;
        try {
          const txt = fs.readFileSync(p, 'utf8');
          const m = /"emailAddress"\s*:\s*"([^"]+)"/.exec(txt);
          if (m) return m[1];
        } catch (e) {
          /* skip */
        }
      }
    }
    return null;
  }
  return walk(dir);
}

// The account folder (in claude-code-sessions) whose org subfolder matches `org`.
function accountForOrg(ctx, org) {
  if (!org || !ctx.appDataDir) return null;
  const store = path.join(ctx.appDataDir, 'claude-code-sessions');
  let accts;
  try {
    accts = fs.readdirSync(store);
  } catch (e) {
    return null;
  }
  for (const a of accts) {
    let orgs;
    try {
      orgs = fs.readdirSync(path.join(store, a));
    } catch (e) {
      continue;
    }
    if (orgs.indexOf(org) !== -1) return a;
  }
  return null;
}

// Best-effort email for an account uuid — the app scatters it across a couple of
// per-account stores, so try both.
function emailForAccount(ctx, account) {
  if (!account || !ctx.appDataDir) return null;
  return (
    findEmailUnder(path.join(ctx.appDataDir, 'local-agent-mode-sessions', account), 80) ||
    findEmailUnder(path.join(ctx.appDataDir, 'claude-code-sessions', account), 80) ||
    null
  );
}

// Identify the account the desktop app is CURRENTLY signed into, independent of
// the CLI. Primary signal: decrypt the token cache -> org uuid -> account -> email.
// When that's unavailable (no cache yet, keychain locked, decrypt fails) it FALLS
// BACK to the config's allowlist timestamps, which still name the active org — enough
// to match a saved profile. ALWAYS returns { org, account, email, reason } (fields may
// be null); `reason` names why a read is partial: 'no-desktop-config' | 'no-token-cache'
// | 'keychain-locked' | 'decrypt-failed', or null on a full decrypt.
function detectAppAccount(ctx) {
  if (!ctx || !ctx.appDataDir) return { org: null, account: null, email: null, reason: 'no-desktop-config' };
  const cfg = readJSON(configPath(ctx));
  if (!cfg) return { org: null, account: null, email: null, reason: 'no-desktop-config' };

  const orgFromCfg = detectActiveOrg(ctx); // most-recently-touched allowlist org (no keychain access)
  function fromConfigOnly(reason) {
    // The allowlist org is only trustworthy if the app is ACTUALLY signed in — otherwise
    // it's stale (signOutApp leaves the allowlist keys), which would falsely present a
    // signed-out app as an account. Keep the caller's `reason` (locked/decrypt/no-cache)
    // so the hint stays accurate.
    const org = cookiesLookLoggedIn(cookiesPath(ctx)) ? orgFromCfg || null : null;
    const acct = accountForOrg(ctx, org);
    const em = emailForAccount(ctx, acct);
    return {
      org: org,
      account: acct,
      email: em,
      emailSource: em ? 'store' : null,
      accountSource: acct ? 'store' : null,
      tokenUuids: [],
      reason: reason,
    };
  }

  let blob = null;
  ['oauth:tokenCacheV2', 'oauth:tokenCache'].forEach(function (k) {
    if (!blob && typeof cfg[k] === 'string' && isEncBlob(cfg[k])) blob = cfg[k]; // v10 (macOS) or v10/v11 (Windows GCM)
  });
  if (!blob) return fromConfigOnly('no-token-cache'); // no encrypted blob -> config-only (avoids a Keychain prompt)
  let text;
  if (ctx.platform === 'win32') {
    // Windows: the value is AES-256-GCM under the DPAPI-protected master key (no Keychain).
    text = decryptAppBlobWin(ctx, blob);
    if (!text) return fromConfigOnly('decrypt-failed');
  } else {
    const pw = getSafeStoragePassword(ctx);
    if (!pw) return fromConfigOnly('keychain-locked');
    text = decryptBlob(blob, pw);
    if (!text) return fromConfigOnly('decrypt-failed');
  }

  const uuids = [];
  let m;
  const re = new RegExp(UUID_RE.source, 'g');
  while ((m = re.exec(text)) !== null) {
    if (uuids.indexOf(m[0]) === -1) uuids.push(m[0]);
  }

  const store = path.join(ctx.appDataDir, 'claude-code-sessions');
  let org = null,
    account = null;
  uuids.forEach(function (u) {
    if (!org && cfg['dxt:allowlistLastUpdated:' + u] !== undefined) org = u;
  });
  const accts = (function () {
    try {
      return fs.readdirSync(store);
    } catch (e) {
      return [];
    }
  })();
  accts.forEach(function (a) {
    let orgs;
    try {
      orgs = fs.readdirSync(path.join(store, a));
    } catch (e) {
      return;
    }
    orgs.forEach(function (o) {
      if (org ? o === org : uuids.indexOf(o) !== -1) {
        org = org || o;
        if (!account) account = a;
      }
    });
  });
  // Fall back to the allowlist org ONLY if the decrypted token corroborates it — using
  // the most-recent allowlist org unconditionally can confidently mislabel a brand-new
  // account (whose org isn't in the allowlist yet) as a different, stale one.
  if (!org && orgFromCfg && uuids.indexOf(orgFromCfg) !== -1) org = orgFromCfg;
  if (org && !account) account = accountForOrg(ctx, org);
  // The live token names its own account when one of its uuids is an account folder: that wins over the
  // first folder that happens to hold the org (keyflip's session sharing puts copies in every folder).
  const tokenAccounts = accts.filter(function (a) {
    return uuids.indexOf(a) !== -1;
  });
  // Several: the one that also holds the org.
  const tokenAccount =
    tokenAccounts.find(function (a) {
      return !!org && fs.existsSync(path.join(store, a, org));
    }) ||
    tokenAccounts[0] ||
    null;
  if (tokenAccount) account = tokenAccount;
  // An email inside the decrypted token is the live login's own; an email found by scanning the account's
  // store files is only a hint (copied records can carry another account's address).
  const tokenEmailMatch = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(text);
  const tokenEmail = tokenEmailMatch ? tokenEmailMatch[0] : null;
  const storeEmail = tokenEmail ? null : emailForAccount(ctx, account);
  // A decrypt that yields no resolvable org is ambiguous — don't present it as confident.
  return {
    org: org || null,
    account: account || null,
    email: tokenEmail || storeEmail,
    emailSource: tokenEmail ? 'token' : storeEmail ? 'store' : null,
    accountSource: tokenAccount ? 'token' : account ? 'store' : null,
    tokenUuids: uuids,
    reason: org ? null : 'unresolved-org',
  };
}

// Does a cookie DB (or a snapshot of it) contain the claude.ai login cookie?
// Cookie NAMES are plaintext in Chromium's DB, so a substring scan is reliable
// and works on non-SQLite test fixtures too.
function cookiesLookLoggedIn(file) {
  try {
    return fs.readFileSync(file).includes('sessionKey');
  } catch (e) {
    return false;
  }
}

// Does this cookie DB hold a claude.ai session cookie row? Asked with a real query, like
// liveAppSession: a byte scan can be fooled by a freed page still holding a deleted row's name. Falls
// back to the scan only when sqlite3 cannot read the file at all (also keeps text fixtures working).
// Never reads a cookie value.
function jarHasSession(file, runner) {
  return jarSession(file, runner) === true;
}
// The same, and null when nothing could read the file.
function jarSession(file, runner) {
  if (!file || !fs.existsSync(file)) return false;
  let r = null;
  try {
    r = (runner || run)('sqlite3', [
      'file:' + file + '?mode=ro',
      "SELECT count(*) FROM cookies WHERE host_key LIKE '%claude.ai' AND name IN ('" +
        SESSION_COOKIE_NAMES.join("','") +
        "');",
    ]);
  } catch (e) {
    r = null;
  }
  if (r && r.code === 0 && /^\s*\d+\s*$/.test(String(r.stdout || ''))) return parseInt(r.stdout, 10) > 0;
  if (isCutShort(file)) return false;
  try {
    return fs.readFileSync(file).includes('sessionKey');
  } catch (e) {
    return isMissing(e) ? false : null; // another program may hold it for a moment
  }
}

// Is this a SQLite file that is shorter than its own header says (a write that stopped half way)? SQLite refuses such a
// file, so it is no login, although the cookie's name can be in the part that is there. The header's number of pages
// counts only while its two change counters agree.
function isCutShort(file) {
  try {
    const b = fs.readFileSync(file);
    const pageSize = _sqliteread.open(b).pageSize; // throws when it is no SQLite file
    return b.compare(b, 92, 96, 24, 28) === 0 && b.length < b.readUInt32BE(28) * pageSize;
  } catch {
    return false;
  }
}

// Did a switch that failed leave the files of two accounts, with no sign-in made since? `jar`: the app's cookies or a
// copy of them.
function isUnfinished(ctx, jar, runner) {
  let at;
  try {
    at = readOrNull(unfinishedPath(ctx));
  } catch {
    return true;
  }
  if (at === null) return false;
  let since = Number(at);
  if (!(since > 0)) {
    // Emptied by a power cut: the file itself was written then.
    try {
      since = fs.statSync(unfinishedPath(ctx)).mtimeMs;
    } catch {
      return true;
    }
  }
  let made = _sessionage.jarTimes(jar, { run: runner });
  if (made === undefined) made = signInWithoutSqlite(jar); // no sqlite3 on this machine (Windows has none)
  return !(made && made.signedInAt > since);
}

// jarTimes() for a machine without the sqlite3 program: the same two columns, read here. null: it cannot be read.
function signInWithoutSqlite(jar) {
  try {
    const b = fs.readFileSync(jar);
    const cols = _sqliteread.tableColumns(b, 'cookies');
    const at = ['host_key', 'name', 'creation_utc', 'expires_utc'].map((c) => cols.indexOf(c));
    const [host, cookie, created, expires] = at;
    const rows = _sqliteread
      .readTable(b, 'cookies')
      .filter((row) => /claude\.ai$/.test(String(row[host])) && SESSION_COOKIE_NAMES.includes(String(row[cookie])));
    return _sessionage.newest(rows.map((row) => ({ created: row[created], expires: row[expires] })));
  } catch {
    return null;
  }
}

// The same question about the app as it is now. An app that is "already on" an account by its token may still have the
// cookies of another then.
function switchUnfinished(ctx) {
  return isUnfinished(ctx, cookiesPath(ctx), ctx.run);
}

// Copy the live Cookies DB as consistently as possible: prefer sqlite3's online
// .backup (safe while the app writes), fall back to a plain copy.
function copyCookieDb(src, dest, runner) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.rmSync(dest, { force: true });
  } catch (e) {
    /* ignore */
  }
  const r = (runner || run)('sqlite3', [src, '.backup "' + dest.replace(/"/g, '""') + '"']);
  if (r.code !== 0 || !fs.existsSync(dest)) fs.copyFileSync(src, dest);
  try {
    fs.chmodSync(dest, 0o600);
  } catch (e) {
    /* best effort */
  }
}

const SESSION_COOKIE_NAMES = ['sessionKey', 'sessionKeyV3'];

// Where the desktop app bundle lives, so we can date the last UPDATE. macOS only; other
// platforms return null (no equivalent single bundle path worth guessing).
function appBundlePath(ctx) {
  if (!ctx) return null;
  // Override hooks: ctx (unit tests) and KEYFLIP_APP_BUNDLE (the spawned CLI in tests). Without an
  // override the path is machine-GLOBAL (/Applications/Claude.app), so a test HOME cannot isolate
  // it — an update story would leak from the developer's real app into a test run.
  if (ctx.appBundlePath) return ctx.appBundlePath;
  if (process.env.KEYFLIP_APP_BUNDLE) return process.env.KEYFLIP_APP_BUNDLE;
  if (ctx.platform === 'win32') return null;
  return '/Applications/Claude.app';
}

// Version + the time the installed binary was last written. Returns { version, mtimeMs, path }.
//
// WHY this exists: an in-app auto-update (Squirrel/ShipIt) replaces the .app and relaunches it.
// On that relaunch Chromium may not have flushed the claude.ai session cookie back to disk yet, so
// the LIVE jar reads as signed-out while keyflip's saved capture is intact — which looks exactly
// like a broken capture but is really a timing window. Dating the bundle lets the report say
// "the app was updated <when>", which is the honest explanation, instead of blaming the capture.
function appInstallInfo(ctx) {
  const p = appBundlePath(ctx);
  if (!p) return { version: null, mtimeMs: null, path: null };
  const bin = path.join(p, 'Contents', 'MacOS', 'Claude');
  let mtimeMs = null;
  try {
    mtimeMs = fs.statSync(bin).mtimeMs;
  } catch (e) {
    try {
      mtimeMs = fs.statSync(p).mtimeMs;
    } catch (e2) {
      mtimeMs = null;
    }
  }
  let version = null;
  try {
    // The Info.plist is a binary plist; CFBundleShortVersionString is stored as a plain
    // UTF-8 string in it, so a narrow scan is enough and avoids shelling out to plutil.
    const buf = fs.readFileSync(path.join(p, 'Contents', 'Info.plist'));
    const m = /CFBundleShortVersionString[\s\S]{0,40}?(\d+\.\d+(?:\.\d+)?)/.exec(buf.toString('latin1'));
    if (m) version = m[1];
  } catch (e) {
    /* version is decoration; the mtime is the load-bearing part */
  }
  return { version: version, mtimeMs: mtimeMs, path: p };
}

// Is the desktop app signed in RIGHT NOW? i.e. does its own cookie jar hold a
// claude.ai session cookie.
//
// This is the one question config.json cannot answer: the token cache there is a
// DERIVED store — on launch the app calls /authorize *with* its sessionKey cookie to
// re-mint it. So an app whose jar has no session cookie shows the sign-in screen even
// though keyflip's capture (and the intact token blob) look perfectly healthy, and no
// automated restore can talk it out of that: the exchange needs a human click. That is
// exactly how a "switched" account can reopen on its onboarding screen.
//
// Cookie NAMES are plaintext in the DB. Prefer a real query — a raw byte scan can be
// fooled by a freed page still holding a deleted row's name — and fall back to the scan
// only when sqlite3 cannot read the file at all (which also keeps plain-text fixtures
// working). Never reads cookie VALUES.
function liveAppSession(ctx, opts) {
  opts = opts || {};
  const runner = opts.run || run;
  const ck = cookiesPath(ctx);
  if (!ck || !fs.existsSync(ck))
    return { signedIn: false, expiresAt: null, checked: 'none', file: ck || null, reason: 'no-cookie-db' };
  const tmp = path.join(os.tmpdir(), 'keyflip-livesess-' + process.pid + '-' + Date.now() + '.db');
  let rows = null;
  try {
    copyCookieDb(ck, tmp, runner);
    const r = runner('sqlite3', [
      '-separator',
      '\t',
      'file:' + tmp + '?mode=ro',
      "SELECT name, expires_utc FROM cookies WHERE host_key LIKE '%claude.ai' AND name IN ('" +
        SESSION_COOKIE_NAMES.join("','") +
        "');",
    ]);
    if (r && r.code === 0 && String(r.stdout || '').trim()) rows = String(r.stdout).trim().split('\n');
    else if (r && r.code === 0) rows = [];
  } catch (e) {
    rows = null;
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch (e) {
      /* ignore */
    }
  }
  if (rows === null)
    return {
      signedIn: cookiesLookLoggedIn(ck),
      expiresAt: null,
      checked: 'scan',
      file: ck,
      reason: cookiesLookLoggedIn(ck) ? 'sqlite-unreadable' : 'sqlite-unreadable-no-session',
    };
  let best = 0;
  rows.forEach(function (line) {
    const parts = line.split('\t');
    const v = Number(parts[1]);
    if (isFinite(v) && v > best) best = v;
  });
  // Chromium stamps expiries in microseconds since 1601-01-01; 0 / absent = a session
  // cookie that dies with the app, which still counts as signed in today.
  let expiresAt = null;
  if (best > 0) {
    const secs = Math.floor(best / 1000000) - 11644473600;
    if (isFinite(secs) && secs > 0) expiresAt = new Date(secs * 1000).toISOString();
  }
  return { signedIn: rows.length > 0, expiresAt: expiresAt, checked: 'query', file: ck, reason: null };
}

// Capture the app's current login (token cache + the session Cookies DB that is
// the actual auth) into profile <name>. Returns { ok, cookies } where cookies is
// 'ok' | 'incomplete' | 'missing' — 'incomplete' means the DB was copied but has
// no sessionKey yet (Chromium hadn't flushed a fresh login to disk; capturing
// again with the app closed fixes it). Both halves are saved or neither is (savedlogin.js): `ok` never stands beside a
// session cookie that was there and could not be written.
// When opts.instanceUserDataDir is given, the cookie snapshot goes into that
// isolated clone instead of the base app dir; the token cache still lands in
// config.json because Electron's safeStorage key is machine-wide.
function snapshotToProfile(ctx, name, opts) {
  opts = opts || {};
  const cp = configPath(ctx);
  if (!cp) return { ok: false, reason: 'no Claude desktop app data directory on this platform' };
  const cfg = readJSON(cp);
  if (!cfg) return { ok: false, reason: 'no desktop config.json' };
  const snap = {};
  let any = false;
  KEYS.forEach(function (k) {
    if (typeof cfg[k] === 'string' && cfg[k]) {
      snap[k] = cfg[k];
      any = true;
    }
  });
  if (!any) return { ok: false, reason: 'no desktop login token in config.json' };
  const snapText = JSON.stringify(snap, null, 2);
  const dest = opts.instanceUserDataDir
    ? path.join(opts.instanceUserDataDir, 'Cookies')
    : profileCookiesPath(ctx, name);
  // Stage the cookie copy first: whether it may replace the saved one is decided on what was
  // actually copied, before anything of the saved capture is touched.
  let cookies = 'missing';
  let staged = null;
  let jar = null; // its content
  try {
    const ck = cookiesPath(ctx);
    if (ck && fs.existsSync(ck)) {
      staged = dest + '.new-' + process.pid;
      copyCookieDb(ck, staged, opts.run);
      jar = fs.readFileSync(staged);
      cookies = jarHasSession(staged, opts.run) ? 'ok' : 'incomplete';
    }
  } catch (e) {
    /* cookies snapshot is best-effort */
    dropFile(staged);
    staged = null;
    jar = null;
    cookies = 'missing';
  }
  // opts.accept(file): is the copy still the sign-in the caller looked at? Nothing is written when it is not.
  if (typeof opts.accept === 'function' && !opts.accept(staged)) {
    dropFile(staged);
    return { ok: false, changed: true, reason: "the desktop app's sign-in changed while it was being saved" };
  }
  if (isUnfinished(ctx, staged, opts.run)) {
    dropFile(staged);
    const reason =
      'a switch of the desktop app did not finish, so its files may hold the logins of two accounts, and they are not ' +
      'saved until a switch succeeds or you sign in in Claude again';
    try {
      _log.log("warning: kept the saved desktop capture of '" + name + "': " + reason);
    } catch {
      /* logging is best effort */
    }
    return { ok: false, refused: true, unfinished: true, reason: reason };
  }
  // Never save a cookie-less capture over a saved one: a copy without the sessionKey cookie (the app had
  // not flushed it, or is signed out) never replaces an existing capture of this account, whether or not
  // the saved one still has its cookie. Both halves stay as they were and a warning is logged. (Incident
  // 1 Dec 2026: an automatic switch preserved a cookie-less outgoing login over a working capture, and the
  // next switch failed with "has no session cookie".) A first capture is still saved, marked incomplete.
  const previous = fs.existsSync(dest) || (!opts.instanceUserDataDir && fs.existsSync(profilePath(ctx, name)));
  if (cookies !== 'ok' && previous) {
    dropFile(staged);
    try {
      _log.log(
        "warning: kept the saved desktop capture of '" +
          name +
          "': the live app login has no sessionKey cookie on disk" +
          (opts.preserve ? ' (outgoing login during a switch)' : ''),
      );
    } catch (e) {
      /* logging is best effort */
    }
    return {
      ok: false,
      refused: true,
      cookies: 'kept',
      reason:
        "the desktop app's current login has no sessionKey cookie on disk, so it cannot sign in; kept the saved capture of '" +
        name +
        "'. If you just signed in, quit Claude fully (Chromium writes the cookie on quit), then: keyflip add " +
        name +
        ' --app',
    };
  }
  // The same session, renewed since it was saved?
  const madeAt = staged && previous ? signedInAt(staged, opts.run || ctx.run) : null;
  const same = madeAt !== null && madeAt === signedInAt(dest, opts.run || ctx.run);
  dropFile(staged);
  // A dated backup too (skipped when nothing changed): `keyflip restore-capture` reads those.
  if (!opts.instanceUserDataDir && !sameCapture(profilePath(ctx, name), snapText, dest, jar)) {
    try {
      _capturekeep.backupApp(ctx, name);
    } catch (e) {
      /* the save below keeps a copy of its own, and stops when it cannot */
    }
  }
  const login = { account: name, kind: 'app', parts: { 'app.json': profilePath(ctx, name), cookies: dest } };
  // The two halves belong together: a Ctrl+C waits until both are written.
  const put = signalsLater(() =>
    _savedlogin.save(
      ctx,
      login,
      { 'app.json': snapText, cookies: jar },
      {
        // A switch and the background passes have read whose login it is; else a person named the account.
        owner: opts.preserve || opts.accept ? 'account' : 'person',
        // Without its cookie only a first capture gets here: it replaces nothing, and says whose login the app has.
        holds: cookies === 'ok' || !previous,
        same: same,
      },
    ),
  );
  if (!put.ok) return { ok: false, reason: put.detail };
  if (put.kept) clearSpentCopies(ctx, name, put.kept, opts.run);
  // Re-saving the outgoing login during a switch is not a capture (opts.preserve).
  if (!opts.preserve)
    _ledger.append(ctx, {
      kind: 'account.capture',
      tool: 'claude-desktop',
      surface: 'desktop',
      account: name,
      result: 'ok',
      reason: 'cookies ' + cookies,
    });
  return { ok: true, cookies: cookies };
}

// Run synchronous work that Ctrl+C, a closed terminal or a stop may not cut in half. A signal that comes meanwhile
// reaches the handler only once the work is done, and then ends the process as it would have, unless someone else
// handles it.
function signalsLater(work) {
  const signals = process.platform === 'win32' ? ['SIGINT'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const mine = signals.filter((s) => process.listenerCount(s) === 0);
  let got = null;
  const note = function (s) {
    got = got || s;
  };
  mine.forEach((s) => process.on(s, note));
  try {
    return work();
  } finally {
    // One turn of the event loop later: a signal that is on its way is delivered there.
    setImmediate(() =>
      setImmediate(function () {
        mine.forEach((s) => process.removeListener(s, note));
        if (got && process.listenerCount(got) === 0) process.kill(process.pid, got);
      }),
    );
  }
}

function dropFile(p) {
  if (!p) return;
  try {
    fs.rmSync(p, { force: true });
  } catch (e) {
    /* ignore */
  }
}

// Is the new capture byte-identical to the saved one? Then a backup would only push a real older
// capture out of the last-5 window.
function sameCapture(snapPath, snapText, cookieDest, jar) {
  try {
    if (fs.readFileSync(snapPath, 'utf8') !== snapText) return false;
  } catch (e) {
    return false;
  }
  try {
    const a = fs.existsSync(cookieDest) ? fs.readFileSync(cookieDest) : null;
    return a === null || jar === null ? a === jar : a.equals(jar);
  } catch (e) {
    return false;
  }
}

function nextBackupSeq(dir, stem, ext) {
  let maxSeq = -1;
  try {
    const names = fs.readdirSync(dir);
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (name === stem + ext) {
        if (maxSeq < 0) maxSeq = 0;
        continue;
      }
      if (name.indexOf(stem + '.') === 0 && (!ext || name.endsWith(ext))) {
        const mid = ext ? name.slice(stem.length + 1, name.length - ext.length) : name.slice(stem.length + 1);
        if (/^\d+$/.test(mid)) {
          const seq = Number(mid);
          if (seq > maxSeq) maxSeq = seq;
        }
      }
    }
  } catch {
    /* ignore: exclusive open below still guarantees uniqueness */
  }
  return maxSeq + 1;
}

function copyBackupExclusive(src, dir, stem, ext) {
  fs.mkdirSync(dir, { recursive: true });
  const data = fs.readFileSync(src);
  for (let n = nextBackupSeq(dir, stem, ext); ; n++) {
    const name = n === 0 ? stem + ext : stem + '.' + n + ext;
    const dest = path.join(dir, name);
    let fd;
    try {
      fd = fs.openSync(dest, 'wx', 0o600);
    } catch (e) {
      if (e && e.code === 'EEXIST') continue;
      throw e;
    }
    try {
      fs.writeFileSync(fd, data);
    } catch (e) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
      try {
        fs.unlinkSync(dest);
      } catch {
        /* ignore */
      }
      throw e;
    }
    fs.closeSync(fd);
    return dest;
  }
}

function backupSortKey(name, prefix, ext) {
  let body = name.slice(prefix.length);
  if (ext && body.endsWith(ext)) body = body.slice(0, -ext.length);
  const m = /^(.*?)\.(\d+)$/.exec(body);
  return m ? { stem: m[1], seq: Number(m[2]) } : { stem: body, seq: 0 };
}

function compareBackupEntries(prefix, ext) {
  return function (a, b) {
    const ka = backupSortKey(a, prefix, ext);
    const kb = backupSortKey(b, prefix, ext);
    if (ka.stem !== kb.stem) return ka.stem < kb.stem ? -1 : 1;
    if (ka.seq !== kb.seq) return ka.seq - kb.seq;
    return a < b ? -1 : a > b ? 1 : 0;
  };
}

function pruneConfigBackups(ctx, keep) {
  try {
    const bdir = path.join(ctx.configDir, 'backups');
    [
      { prefix: 'config-', ext: '.json' },
      { prefix: 'cookies-', ext: '' },
    ].forEach(function (kind) {
      const entries = fs
        .readdirSync(bdir)
        .filter(function (n) {
          return n.indexOf(kind.prefix) === 0;
        })
        .sort(compareBackupEntries(kind.prefix, kind.ext));
      for (let i = 0; i < entries.length - keep; i++) fs.rmSync(path.join(bdir, entries[i]), { force: true });
    });
  } catch (e) {
    /* ignore */
  }
}

const UNTOUCHED = 'the app keeps the login it had';

function readOrNull(file) {
  try {
    return fs.readFileSync(file);
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
}

// Make a file what it was (null: absent) after a write that failed. -> is it?
function putBack(file, before) {
  const is = function () {
    try {
      const now = readOrNull(file);
      return now === null || before === null ? now === before : now.equals(before);
    } catch {
      return false;
    }
  };
  if (is()) return true; // the write did not get as far as the file
  if (before === null) dropFile(file);
  else {
    try {
      atomicWrite(file, before);
    } catch (e) {
      dropFile(e && e.tmpPath);
      try {
        fs.writeFileSync(file, before); // no room for a second copy
      } catch {
        /* is() says so */
      }
    }
  }
  return is();
}

// Why the saved desktop login of <name> cannot be put in place, whatever the app holds, or null. Asked before Claude is
// closed for a switch too: closing it for a login that is refused afterwards interrupts work for nothing.
function savedLoginProblem(ctx, name) {
  const snap = readJSON(profilePath(ctx, name));
  if (!snap) return 'no saved desktop login for this profile';
  // The session cookie IS the login. Refuse to restore a snapshot without it —
  // that would boot the app straight to the login screen (better to leave the
  // current session in place and say why).
  const saved = profileCookiesPath(ctx, name);
  if (!fs.existsSync(saved) || !cookiesLookLoggedIn(saved))
    return (
      "saved desktop login for '" +
      name +
      "' has no session cookie — sign the app into that account and run 'keyflip add' again"
    );
  return KEYS.some((k) => typeof snap[k] === 'string') ? null : 'saved desktop login was empty';
}

// Is the app's sign-in older than the saved one of <name>? One session renewed since it was saved has the same time, and
// what the app holds of it is the later copy: that is not older. null: the times cannot be read.
function liveSignInIsOlder(ctx, name) {
  const live = signedInAt(cookiesPath(ctx), ctx.run);
  const saved = signedInAt(profileCookiesPath(ctx, name), ctx.run);
  return live === null || saved === null ? null : live < saved;
}
// When the person signed in to the session of this cookie file (ms), or null.
function signedInAt(jar, run) {
  const t = signInTimes(jar, run);
  return t && t.signedInAt ? t.signedInAt : null;
}

// The times of the sign-in in a cookie file ({ signedInAt, expiresAt }), or null.
function signInTimes(jar, run) {
  return _sessionage.jarTimes(jar, { run: run }) || signInWithoutSqlite(jar);
}

// Of the copies of desktop logins, those of `account` (null: nobody's) that are of no use any more go.
function clearSpentCopies(ctx, account, last, run) {
  _savedlogin.clearSpent(ctx, account, 'app', last, (dir) => signInTimes(path.join(dir, 'cookies'), run || ctx.run));
}

// Is what the app holds (its token keys and cookie file) saved to an account? 'whole': the very same files are.
// 'sign-in': the same sign-in is, gone on since. Else null.
function savedAs(ctx, tokens, jar) {
  const bytes = fs.readFileSync(jar);
  const at = signedInAt(jar, ctx.run);
  let found = null;
  for (const name of profiles.list(ctx.configDir)) {
    const saved = profileCookiesPath(ctx, name);
    const snap = readJSON(profilePath(ctx, name)) || {};
    try {
      if (KEYS.every((k) => (snap[k] || '') === (tokens[k] || '')) && bytes.equals(fs.readFileSync(saved)))
        return 'whole';
      if (at !== null && at === signedInAt(saved, ctx.run)) found = 'sign-in';
    } catch {
      /* a saved login that is not there, or cannot be read, is not shown to be this one */
    }
  }
  return found;
}

// Copy the login the app holds to the kept ones (savedlogin.js): it is about to be replaced and nobody knows, or keyflip
// never saved, whose it is. The copy stays, whatever becomes of the switch. App must be closed.
// -> { dir } | { none: true } (no login there, or the files of two accounts that a failed switch left)
//  | { failed: why } (it could not be kept: do not replace it)
function setAside(ctx, opts) {
  const inst = (opts && opts.instanceUserDataDir) || null; // a clone has files of its own
  const jar = inst ? path.join(inst, 'Cookies') : cookiesPath(ctx);
  if (!mayHoldLogin(ctx, jar) || (!inst && switchUnfinished(ctx))) return { none: true };
  const staged = path.join(ctx.configDir, 'app', '.aside-' + process.pid);
  try {
    copyCookieDb(jar, staged, ctx.run);
    if (!jarHasSession(staged, ctx.run)) return { failed: 'its cookies could not be copied' };
    const cfg = readJSON(inst ? path.join(inst, 'config.json') : configPath(ctx)) || {};
    const tokens = {};
    KEYS.forEach(function (k) {
      if (typeof cfg[k] === 'string' && cfg[k]) tokens[k] = cfg[k];
    });
    const parts = { 'app.json': JSON.stringify(tokens, null, 2), cookies: fs.readFileSync(staged) };
    const saved = savedAs(ctx, tokens, staged);
    if (saved === 'whole') return { none: true };
    const kept = _savedlogin.keep(ctx, null, 'app', parts);
    if (!kept.ok) return { failed: kept.detail };
    clearSpentCopies(ctx, null, kept.kept);
    return { dir: kept.kept, saved: saved !== null };
  } catch (e) {
    return { failed: (e && e.code) || 'error' };
  } finally {
    dropFile(staged);
  }
}

// Restore profile <name>'s desktop login into config.json. App must be closed.
// When opts.instanceUserDataDir is given, both files go into that isolated clone (Electron's safeStorage key is
// machine-wide, so it can read them) and the main app keeps its own: the token of this account beside the main app's
// cookies would be saved as the login of the account that is open there.
function applyFromProfile(ctx, name, opts) {
  opts = opts || {};
  const inst = opts.instanceUserDataDir || null;
  const cp = inst ? path.join(inst, 'config.json') : configPath(ctx);
  if (!cp) return { ok: false, reason: 'no Claude desktop app data directory on this platform' };
  const problem = savedLoginProblem(ctx, name);
  if (problem) return { ok: false, reason: problem };
  const snap = readJSON(profilePath(ctx, name));
  const savedCkPre = profileCookiesPath(ctx, name);
  const cfg = readJSON(cp) || (inst && !fs.existsSync(cp) ? {} : null); // a clone that was never opened may have none
  if (!cfg) return { ok: false, reason: 'no desktop config.json' };

  // Back up config.json once (keep the last few).
  let copy = null;
  try {
    const ts = String(ctx.now()).replace(/[:.]/g, '-');
    const bdir = path.join(ctx.configDir, 'backups');
    copy = copyBackupExclusive(cp, bdir, 'config-' + ts, '.json');
    pruneConfigBackups(ctx, 5);
  } catch (e) {
    /* non-fatal */
  }

  // Restore exactly the snapshot's token keys; clear any counterpart that isn't in
  // the snapshot, so we never leave a stale V1/V2 blob from the previous account.
  KEYS.forEach(function (k) {
    if (typeof snap[k] === 'string') cfg[k] = snap[k];
    else delete cfg[k];
  });

  // The session cookies are the app's actual login: without them the app re-authenticates from the old cookie and
  // rewrites the old tokens. The two files belong together, so either both are written (a Ctrl+C waits for that) or the
  // app keeps the login it had: the token of one account beside the cookie of another would be saved as the first one's.
  // Both are complete beside their targets before the first one is replaced. The cookies go first: the app holds that
  // file open more often, and while it cannot be written nothing else has changed.
  const ck = inst ? path.join(inst, 'Cookies') : cookiesPath(ctx);
  const journal = inst ? path.join(inst, 'Cookies-journal') : cookiesJournalPath(ctx);
  const notPut = function (e, left) {
    const code = (e && ((e.cause && e.cause.code) || e.code)) || 'error';
    const why = "the saved desktop login for '" + name + "' could not be put in place (" + code + '); ';
    return { ok: false, reason: why + left };
  };
  const mark = inst ? null : unfinishedPath(ctx); // it speaks of the main app's two files
  let markBefore = null; // an earlier switch may have left one
  let files;
  try {
    if (mark) markBefore = readOrNull(mark);
    // One that a power cut emptied says when only by its own time, which putting it back would make now: a sign-in made
    // since that switch would count as older.
    if (markBefore && !(Number(markBefore) > 0))
      markBefore = Buffer.from(String(Math.floor(fs.statSync(mark).mtimeMs)));
    files = [
      { at: ck, data: fs.readFileSync(savedCkPre), before: readOrNull(ck) },
      { at: cp, data: JSON.stringify(cfg, null, 2), before: readOrNull(cp) },
    ];
  } catch (e) {
    return notPut(e, UNTOUCHED);
  }
  return signalsLater(function () {
    const staged = [];
    const tried = [];
    try {
      files.forEach((f) => staged.push(stageWrite(f.at, f.data))); // keeps the file's mode
      // Before the first file is replaced: after a failure the disk may have no room for it.
      if (mark) fs.writeFileSync(mark, String(Date.now()), { mode: 0o600 });
      files.forEach(function (f, i) {
        tried.push(f);
        staged[i].put();
      });
    } catch (e) {
      staged.forEach((s) => dropFile(s.tmp)); // first, for they take the room; the saved login still holds the same
      const lost = tried.filter((f) => !putBack(f.at, f.before)).map((f) => f.at);
      if (mark && !lost.length) putBack(mark, markBefore);
      // half: the app does not hold the login it had any more.
      return Object.assign(notPut(e, lost.length ? notPutBack(lost, cp, copy) : UNTOUCHED), { half: !!lost.length });
    }
    dropFile(journal); // a stale journal of the cookies before
    if (!inst) _appsignin.notePut(ctx);
    dropFile(mark);
    return { ok: true };
  });
}

// What is wrong with the app's login now, and what to do. lost: the files that are not what they were.
function notPutBack(lost, cp, copy) {
  const one = lost.length === 1;
  const config = lost.indexOf(cp) !== -1;
  return (
    lost.join(' and ') +
    ' could not be put back either and may be damaged, so the app may be signed out or on the wrong account. ' +
    'Quit Claude' +
    (config && copy ? ', copy ' + copy + ' over ' + (one ? 'that file' : cp) : '') +
    ' and run the same command again, or sign in in Claude once'
  );
}

// Sign the desktop app out: remove its login tokens from config.json (app closed).
function signOutApp(ctx) {
  const cp = configPath(ctx);
  if (!cp) return { ok: false, reason: 'no Claude desktop app data directory on this platform' };
  const cfg = readJSON(cp);
  if (!cfg) return { ok: false, reason: 'no desktop config.json' };

  const ck = cookiesPath(ctx);
  const hasCookies = ck && fs.existsSync(ck);
  let hasTokens = false;
  KEYS.forEach(function (k) {
    if (k in cfg) hasTokens = true;
  });
  if (!hasTokens && !hasCookies) return { ok: false, reason: 'already signed out' };

  // Back up config.json and the Cookies DB before touching them.
  try {
    const ts = String(ctx.now()).replace(/[:.]/g, '-');
    const bdir = path.join(ctx.configDir, 'backups');
    copyBackupExclusive(cp, bdir, 'config-' + ts, '.json');
    if (hasCookies) copyBackupExclusive(ck, bdir, 'cookies-' + ts, '');
    pruneConfigBackups(ctx, 5);
  } catch (e) {
    /* non-fatal */
  }

  // The real login is the session cookie — delete the Cookies DB (the app
  // recreates an empty one), then strip the derived token cache.
  if (hasCookies) {
    try {
      fs.rmSync(ck, { force: true });
    } catch (e) {
      /* ignore */
    }
    try {
      fs.rmSync(cookiesJournalPath(ctx), { force: true });
    } catch (e) {
      /* ignore */
    }
  }
  KEYS.forEach(function (k) {
    delete cfg[k];
  });
  let mode = 0o600;
  try {
    mode = fs.statSync(cp).mode & 0o777;
  } catch (e) {
    /* keep default */
  }
  atomicWrite(cp, JSON.stringify(cfg, null, 2), mode);
  return { ok: true };
}

function sameAccountEmail(a, b) {
  const left = String(a || '');
  const right = String(b || '');
  if (!left || !right) return false;
  return left.toLowerCase() === right.toLowerCase();
}

// The saved profile a login that was read from the app belongs to (det: detectAppAccount without a reason).
// Among the profiles of its organization the account id in its token decides, then the e-mail in its token. An
// e-mail found in the app's records is only asked when no profile there has an account id: session sharing copies
// those records between accounts.
// '' = a login that is not saved, null = several could be meant.
function ownerOfLogin(ctx, det) {
  const ids = Array.isArray(det.tokenUuids) ? det.tokenUuids : [];
  const inOrg = [];
  profiles.list(ctx.configDir).forEach(function (n) {
    const m = profiles.read(ctx.configDir, n);
    const oa = (m && m.oauthAccount) || {};
    if (det.org && oa.organizationUuid === det.org)
      inOrg.push({ name: n, id: oa.accountUuid || '', email: m.email || '' });
  });
  const same = inOrg.filter(function (p) {
    return p.id && ids.indexOf(p.id) !== -1;
  });
  if (same.length) {
    // Two different accounts of one organization in the token: nothing says which one the app is on. Two profiles of
    // one account are the same person: the one that carries the token's e-mail, else the first.
    const oneId = same.every(function (p) {
      return p.id === same[0].id;
    });
    if (!oneId) return null;
    const named = same.find(function (p) {
      return det.emailSource === 'token' && det.email && p.email && sameAccountEmail(p.email, det.email);
    });
    return (named || same[0]).name;
  }
  const noIds = inOrg.every(function (p) {
    return !p.id;
  });
  const email = det.emailSource === 'token' || (noIds && inOrg.length > 1) ? det.email : null;
  // What the token says rules out the profiles that say otherwise.
  const left = inOrg.filter(function (p) {
    if (p.id && det.accountSource === 'token') return false;
    return !(email && p.email && !sameAccountEmail(p.email, email));
  });
  const byEmail = left.filter(function (p) {
    return email && sameAccountEmail(p.email, email);
  });
  if (byEmail.length === 1) return byEmail[0].name;
  if (!left.length) return '';
  return left.length === 1 && inOrg.length === 1 ? left[0].name : null;
}

// The saved profile the desktop app is on, and whether that was READ from its login or only guessed. det:
// detectAppAccount's answer. A partial read (det.reason) names its organization from the app's dated list, which can
// be another account's: `profile` is then a hint, and nothing may call it the app's account.
// -> { profile, confirmed, why }
//    confirmed true:  profile is a saved one, '' (a login that is not saved) or null (the app holds no login).
//    confirmed false: why = det.reason, or 'several-accounts' (read, but more than one saved account fits it).
function loginOf(ctx, det) {
  if (det && det.org && !det.reason) {
    const owner = ownerOfLogin(ctx, det);
    return { profile: owner, confirmed: owner !== null, why: owner === null ? 'several-accounts' : null };
  }
  if (!mayHoldLogin(ctx)) return { profile: null, confirmed: true, why: null };
  // Without the Keychain the cookie still tells: one made at the very moment of a saved account's is that sign-in.
  const same = det && det.reason === 'keychain-locked' ? _appsignin.sameAs(ctx) : null;
  if (same) return { profile: same, confirmed: true, why: null };
  const guess = det && det.org ? soleProfileOfOrg(ctx, det.org) : null;
  return { profile: guess, confirmed: false, why: (det && det.reason) || 'unreadable' };
}

// Why an app login was not confirmed, in a few words for a status line. '' = it was.
function unconfirmedNote(ctx, login) {
  if (!login || login.confirmed) return '';
  if (login.why === 'keychain-locked' && !canReadSafeStorage(ctx))
    return 'not confirmed: needs Keychain access, run `keyflip status --read-keychain`';
  const words = {
    'keychain-locked':
      ctx && ctx.platform === 'linux' ? 'the system keyring did not give its key' : 'the Keychain did not give its key',
    'several-accounts': 'it fits several saved accounts',
  };
  return 'not confirmed: ' + (words[login.why] || login.why);
}

// Can the app's cookie jar hold a claude.ai login? A jar that cannot be read counts as yes.
// jar: another cookie file than the main app's.
function mayHoldLogin(ctx, jar) {
  jar = jar || cookiesPath(ctx);
  if (!jar || !fs.existsSync(jar)) return false;
  try {
    fs.accessSync(jar, fs.constants.R_OK);
  } catch {
    return true;
  }
  return jarSession(jar, ctx.run) !== false;
}

// The only saved profile of an organization: '' = none is saved, null = several are, so the organization alone names
// nobody.
function soleProfileOfOrg(ctx, org) {
  const hits = profiles.list(ctx.configDir).filter(function (n) {
    const m = profiles.read(ctx.configDir, n);
    return !!(org && m && m.oauthAccount && m.oauthAccount.organizationUuid === org);
  });
  if (!hits.length) return '';
  return hits.length === 1 ? hits[0] : null;
}

// Which saved profile is the desktop app CURRENTLY signed into? A login that was read says whose it
// is (ownerOfLogin); one that was not is matched by the org of the app's list only, when one profile has it. Never by token or
// cookie values, which rotate. Returns the profile name, or null. (Decrypts the token cache; may prompt
// the Keychain once — so call sparingly, not on every render.)
function activeProfileName(ctx) {
  const det = detectAppAccount(ctx);
  if (!det || !det.org) return null;
  if (!det.reason) return ownerOfLogin(ctx, det) || null;
  return soleProfileOfOrg(ctx, det.org) || null;
}

// Read-only decrypt of the desktop app's live config token cache (oauth:tokenCacheV2, then
// oauth:tokenCache). Never writes config.json, never logs or prints any token or password.
// -> { cache: object|null, note: string|null }
function readLiveTokenCache(ctx) {
  const cp = configPath(ctx);
  if (!cp) return { cache: null, note: 'no desktop app config' };
  const cfg = readJSON(cp);
  if (!cfg) return { cache: null, note: 'no desktop app config' };
  let blob = null;
  if (typeof cfg['oauth:tokenCacheV2'] === 'string' && cfg['oauth:tokenCacheV2']) blob = cfg['oauth:tokenCacheV2'];
  else if (typeof cfg['oauth:tokenCache'] === 'string' && cfg['oauth:tokenCache']) blob = cfg['oauth:tokenCache'];
  if (!blob) return { cache: null, note: 'the desktop config holds no token cache' };
  let text = null;
  if (ctx && ctx.platform === 'win32') {
    text = decryptAppBlobWin(ctx, blob);
  } else {
    const pw = getSafeStoragePassword(ctx);
    if (!pw) return { cache: null, note: 'the desktop Safe Storage key was unavailable' };
    text = decryptBlob(blob, pw);
  }
  if (!text) return { cache: null, note: 'the desktop token cache could not be decrypted' };
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { cache: parsed, note: null };
    return { cache: null, note: 'the desktop token cache could not be parsed' };
  } catch {
    return { cache: null, note: 'the desktop token cache could not be parsed' };
  }
}

export {
  sameAccountEmail,
  ownerOfLogin,
  loginOf,
  unconfirmedNote,
  mayHoldLogin,
  soleProfileOfOrg,
  snapshotToProfile,
  applyFromProfile,
  switchUnfinished,
  signOutApp,
  pruneConfigBackups,
  activeProfileName,
  readLiveTokenCache,
  hasProfile,
  savedLoginProblem,
  liveSignInIsOlder,
  setAside,
  detectActiveOrg,
  detectAppAccount,
  canReadSafeStorage,
  cookiesLookLoggedIn,
  jarHasSession,
  liveAppSession,
  appInstallInfo,
  appBundlePath,
  SESSION_COOKIE_NAMES,
  decryptBlob,
  decryptAppBlobWin,
  isEncBlob,
  configPath,
  profilePath,
  cookiesPath,
  profileCookiesPath,
  KEYS,
};
