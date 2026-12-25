// Phase 2/3: Chromium browser claude.ai session inspection + reset + snapshot/restore.
// The native-messaging bridge rejects the connection ("Invalid token or user
// mismatch") when the browser's claude.ai account != the active CLI/desktop
// account. So keyflip must see, and be able to reset, the browser session too.
//
// Cookie decryption reuses chat.js's polymorphic decryptCookie:
//   • macOS: Keychain `<Browser> Safe Storage` password → PBKDF2 + AES-128-CBC (`v10`).
//   • Windows: `<User Data>\Local State` `os_crypt.encrypted_key` → DPAPI + AES-256-GCM (`v10`/`v11`).
import fs from 'fs';
import os from 'os';
import path from 'path';
import { run } from './exec.js';
import { decryptCookie, sqliteRoArg } from './chat.js';
import * as _win from './wincrypt.js';
import * as _capturekeep from './capturekeep.js';
import { atomicWrite } from './fsutil.js';
import * as leveldb from './leveldb.js';
import * as profiles from './profiles.js';
import * as savedlogin from './savedlogin.js';

function supported(platform) {
  return platform === 'darwin' || platform === 'win32';
}

function winLocalAppData(home, opts) {
  if (opts && opts.localAppData) return opts.localAppData;
  if (process.env.LOCALAPPDATA) {
    try {
      if (!home || path.resolve(home) === path.resolve(os.homedir())) return process.env.LOCALAPPDATA;
    } catch (e) {
      /* fall back to home-relative path */
    }
  }
  return path.join(home, 'AppData', 'Local');
}

// Known Chromium browsers: default-profile Cookies DB, OS key source, and process name.
//
// One Chromium profile holds exactly ONE claude.ai account, so a user who wants two
// accounts live at once needs two profiles. `catalog` therefore expands each browser
// into one entry per profile it finds in Local State (`Default` keeps the bare id,
// so existing captures and tests are untouched); the REST of keyflip (snapshot
// store, switch leg, chat reads) already keys everything by browser id.
//
// `opts` defaults `platform` to `'darwin'` when omitted so existing unit tests calling
// `catalog('/Users/x')` behave identically on macOS, Linux, and Windows CI runners;
// runtime callers pass `{ platform: ctx.platform }`.
function catalog(home, opts) {
  const o = typeof opts === 'string' ? { platform: opts } : opts || {};
  const platform = o.platform || 'darwin';
  const exists = o.exists || fs.existsSync;
  let base;
  if (platform === 'win32') {
    const LA = winLocalAppData(home, o);
    const msixArc = path.join(
      LA,
      'Packages',
      'TheBrowserCompany.Arc_ttt1ap7aakyb4',
      'LocalCache',
      'Local',
      'Arc',
      'User Data',
    );
    const plainArc = path.join(LA, 'Arc', 'User Data');
    base = {
      chrome: {
        id: 'chrome',
        name: 'Chrome',
        dataDir: path.join(LA, 'Google', 'Chrome', 'User Data'),
        proc: 'chrome.exe',
      },
      brave: {
        id: 'brave',
        name: 'Brave',
        dataDir: path.join(LA, 'BraveSoftware', 'Brave-Browser', 'User Data'),
        proc: 'brave.exe',
      },
      edge: {
        id: 'edge',
        name: 'Edge',
        dataDir: path.join(LA, 'Microsoft', 'Edge', 'User Data'),
        proc: 'msedge.exe',
      },
      arc: {
        id: 'arc',
        name: 'Arc',
        dataDir: exists(msixArc) ? msixArc : plainArc,
        proc: 'Arc.exe',
      },
    };
  } else {
    const AS = path.join(home, 'Library', 'Application Support');
    base = {
      chrome: {
        id: 'chrome',
        name: 'Chrome',
        dataDir: path.join(AS, 'Google', 'Chrome'),
        service: 'Chrome Safe Storage',
        account: 'Chrome',
        proc: 'Google Chrome',
      },
      brave: {
        id: 'brave',
        name: 'Brave',
        dataDir: path.join(AS, 'BraveSoftware', 'Brave-Browser'),
        service: 'Brave Safe Storage',
        account: 'Brave',
        proc: 'Brave Browser',
      },
      edge: {
        id: 'edge',
        name: 'Edge',
        dataDir: path.join(AS, 'Microsoft Edge'),
        service: 'Microsoft Edge Safe Storage',
        account: 'Microsoft Edge',
        proc: 'Microsoft Edge',
      },
      arc: {
        id: 'arc',
        name: 'Arc',
        dataDir: path.join(AS, 'Arc', 'User Data'),
        service: 'Arc Safe Storage',
        account: 'Arc',
        proc: 'Arc',
      },
    };
  }
  const out = {};
  Object.keys(base).forEach(function (k) {
    withProfiles(base[k], platform, exists).forEach(function (entry) {
      out[entry.id] = entry;
    });
  });
  return out;
}

// The local profile directories a Chromium browser has (from Local State's info_cache),
// `Default` first. A missing/unreadable Local State degrades to `Default` alone — the
// pre-profile behaviour — so this can never hide a browser that used to be found.
function withProfiles(b, platform, exists) {
  let labels = {};
  const localState = path.join(b.dataDir, 'Local State');
  try {
    const st = JSON.parse(fs.readFileSync(localState, 'utf8'));
    labels = (st && st.profile && st.profile.info_cache) || {};
  } catch (e) {
    labels = {}; /* no Local State → just Default */
  }
  const profiles = ['Default'].concat(
    Object.keys(labels)
      .filter(function (p) {
        return p !== 'Default';
      })
      .sort(),
  );
  return profiles.map(function (p, i) {
    // The id becomes part of snapshot file names (`<account>__<id>.sql`), so it must stay
    // filesystem-safe: `chrome` for the default profile, `chrome-Profile-2` for a named one.
    const id = i === 0 ? b.id : b.id + '-' + String(p).replace(/[^A-Za-z0-9]+/g, '-');
    // `Default` is commonly named "Person 1"; the human label only disambiguates the others.
    const label = labels[p] && labels[p].name ? labels[p].name : p;
    const profileDir = path.join(b.dataDir, p);
    let cookies = path.join(profileDir, 'Cookies');
    if (platform === 'win32') {
      const netCookies = path.join(profileDir, 'Network', 'Cookies');
      // Modern Chromium on Windows keeps Cookies under `<Profile>\Network\Cookies`; fall back to
      // `<Profile>\Cookies` only when a legacy/flat fixture exists without `Network\Cookies`.
      cookies = !exists(netCookies) && exists(cookies) ? cookies : netCookies;
    }
    return {
      id: id,
      name: i === 0 ? b.name : b.name + ' (' + label + ')',
      platform: platform,
      profile: p,
      profileDir: profileDir,
      dataDir: b.dataDir,
      localState: localState,
      cookies: cookies,
      service: b.service, // every profile of a browser shares its Safe Storage / Local State key
      account: b.account,
      proc: b.proc,
    };
  });
}

// Chromium browsers actually present on this machine (a Cookies DB exists).
function installed(home, opts) {
  opts = opts || {};
  const exists = opts.exists || fs.existsSync;
  const all = catalog(home, opts);
  return Object.keys(all)
    .map(function (k) {
      return all[k];
    })
    .filter(function (b) {
      return exists(b.cookies);
    });
}

// The browser's cookie-encryption key:
//   • macOS: login Keychain string password (`security find-generic-password`)
//   • Windows: 32-byte AES-256 master key Buffer from `<dataDir>\Local State` via DPAPI
// Second argument accepts either a `runner` function (legacy callers) or `{ run, unprotect }`.
function safeKey(b, runnerOrOpts) {
  const opts = typeof runnerOrOpts === 'function' ? { run: runnerOrOpts } : runnerOrOpts || {};
  const runner = opts.run || run;
  if (b && b.platform === 'win32') {
    const lsPath = b.localState || (b.dataDir ? path.join(b.dataDir, 'Local State') : null);
    return _win.masterKeyFromFile(lsPath, { run: runner, unprotect: opts.unprotect });
  }
  const r = runner('/usr/bin/security', ['find-generic-password', '-s', b.service, '-a', b.account, '-w']);
  return r && r.code === 0 ? String(r.stdout).replace(/\r?\n$/, '') : null;
}

// Is the browser running? Writing its on-disk Cookies DB while it runs is unsafe
// (Chromium keeps cookies in memory and rewrites on exit), so callers guard on it.
function isRunning(b, runner) {
  const execRun = runner || run;
  if (b && b.platform === 'win32') {
    const r = execRun('tasklist', ['/FI', 'IMAGENAME eq ' + b.proc, '/NH']);
    return !!(
      r &&
      r.code === 0 &&
      String(r.stdout || '')
        .toLowerCase()
        .indexOf(String(b.proc).toLowerCase()) !== -1
    );
  }
  const r = execRun('/usr/bin/pgrep', ['-x', b.proc]);
  return !!(r && r.code === 0 && String(r.stdout).trim());
}

// Gracefully quit the browser so its Cookies DB unlocks and we can clear/restore it.
function quit(b, runner) {
  const execRun = runner || run;
  if (b && b.platform === 'win32') {
    // Graceful WM_CLOSE (no `/F`) so Chromium flushes cookies and preserves session state.
    return execRun('taskkill', ['/IM', b.proc]);
  }
  return execRun('/usr/bin/osascript', ['-e', 'tell application "' + b.proc + '" to quit']);
}

// Relaunch a browser after a cookie sync.
function reopen(b, runner) {
  const execRun = runner || run;
  if (b && b.platform === 'win32') {
    return execRun('cmd', ['/c', 'start', '', b.proc]);
  }
  return execRun('open', ['-a', b.proc]);
}

// True if any sqlite `name\x01X'hex'` row carries a Windows `v20` App-Bound Encryption prefix.
function hasAppBoundRows(stdout) {
  return String(stdout || '')
    .trim()
    .split('\n')
    .some(function (line) {
      const i = line.indexOf('\x01');
      if (i === -1) return false;
      const hex = line.slice(i + 1).replace(/^X'|'$/g, '');
      try {
        return _win.isAppBoundCookie(Buffer.from(hex, 'hex'));
      } catch (e) {
        return false;
      }
    });
}

// Read + decrypt this browser's claude.ai cookies. Returns { cookie, org } | null,
// where `org` is the lastActiveOrg cookie (the account's org uuid) if present.
function readClaudeCookies(b, opts) {
  opts = opts || {};
  const runner = opts.run || run;
  // null also means "could not look": opts.onUnread is told, so that a caller does not report it as signed out.
  const unread = function () {
    if (opts.onUnread) opts.onUnread(b);
    return null;
  };
  const key = opts.key || safeKey(b, { run: runner, unprotect: opts.unprotect });
  if (!key) return unread();
  const tmp = path.join(os.tmpdir(), 'keyflip-bck-' + process.pid + '-' + b.id + '.db');
  try {
    fs.copyFileSync(b.cookies, tmp);
  } catch (e) {
    return unread();
  }
  try {
    const r = runner('sqlite3', [
      '-separator',
      '\x01',
      sqliteRoArg(tmp),
      "SELECT name,quote(encrypted_value) FROM cookies WHERE host_key LIKE '%claude.ai';",
    ]);
    if (!r || r.code !== 0) return unread();
    const parsed = parseCookieRows(r.stdout, key);
    if (!parsed && String(r.stdout || '').trim()) unread(); // there are cookies, but none could be decrypted
    if (!parsed && opts.onAppBound && hasAppBoundRows(r.stdout)) opts.onAppBound(b);
    return parsed;
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch (e) {
      /* ignore */
    }
  }
}

// Parse the sqlite `name\x01X'hex'` rows and decrypt each. Split out for testing.
function parseCookieRows(stdout, key) {
  const pairs = [];
  let org = null;
  String(stdout || '')
    .trim()
    .split('\n')
    .forEach(function (line) {
      const i = line.indexOf('\x01');
      if (i === -1) return;
      const name = line.slice(0, i);
      const hex = line.slice(i + 1).replace(/^X'|'$/g, '');
      let val = null;
      try {
        val = decryptCookie(Buffer.from(hex, 'hex'), key);
      } catch (e) {
        val = null;
      }
      if (val == null) return;
      pairs.push(name + '=' + val);
      if (name === 'lastActiveOrg') org = val;
    });
  if (!pairs.length) return null;
  return { cookie: pairs.join('; '), org: org };
}

// Snapshot this browser's claude.ai cookie ROWS as portable INSERT statements
// (encrypted_value bytes preserved verbatim — no decrypt, so it works even for
// app-bound v20 cookies as long as it's the same browser+machine). Returns the SQL
// string, or null. Used to save an account's browser session for later restore.
function snapshotClaudeCookies(b, opts) {
  opts = opts || {};
  const runner = opts.run || run;
  const tmp = path.join(os.tmpdir(), 'keyflip-snap-' + process.pid + '-' + b.id + '.db');
  try {
    fs.copyFileSync(b.cookies, tmp);
  } catch (e) {
    return null;
  }
  try {
    const r = runner('sqlite3', [
      '-cmd',
      '.mode insert cookies',
      sqliteRoArg(tmp),
      "SELECT * FROM cookies WHERE host_key LIKE '%claude.ai';",
    ]);
    if (!r || r.code !== 0) return null;
    const sql = String(r.stdout || '').trim();
    return sql || null;
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch (e) {
      /* ignore */
    }
  }
}

// Restore a saved claude.ai session (from snapshotClaudeCookies) into this browser:
// drop the current claude.ai cookies, re-insert the saved rows. REFUSES while the
// browser runs (unless force) and backs up the Cookies DB first.
function restoreClaudeCookies(b, sql, opts) {
  opts = opts || {};
  const runner = opts.run || run;
  if (!sql) return { ok: false, reason: 'no-snapshot' };
  if (!opts.force && isRunning(b, runner)) return { ok: false, reason: 'browser-running' };
  let backup;
  try {
    backup = b.cookies + '.keyflip-bak';
    fs.copyFileSync(b.cookies, backup);
  } catch (e) {
    return { ok: false, reason: 'no-cookies-db' };
  }
  const script = "DELETE FROM cookies WHERE host_key LIKE '%claude.ai';\n" + sql + '\n';
  const r = runner('sqlite3', [b.cookies], script);
  if (!r || r.code !== 0) return { ok: false, reason: 'sqlite-failed', detail: r && r.stderr, backup: backup };
  return { ok: true, backup: backup };
}

// Phase 3 (conservative): clear this browser's claude.ai cookies so the next
// visit prompts a fresh login as the right account. Backs up the Cookies DB
// first and REFUSES while the browser is running (unless force). Reversible via
// the returned backup path.
function clearClaudeCookies(b, opts) {
  opts = opts || {};
  const runner = opts.run || run;
  if (!opts.force && isRunning(b, runner)) return { ok: false, reason: 'browser-running' };
  let backup;
  try {
    backup = b.cookies + '.keyflip-bak';
    fs.copyFileSync(b.cookies, backup);
  } catch (e) {
    return { ok: false, reason: 'no-cookies-db' };
  }
  const r = runner('sqlite3', [b.cookies, "DELETE FROM cookies WHERE host_key LIKE '%claude.ai';"]);
  if (!r || r.code !== 0) return { ok: false, reason: 'sqlite-failed', detail: r && r.stderr, backup: backup };
  return { ok: true, backup: backup };
}

// Where keyflip stores a saved browser (claude.ai) session per account+browser.
function sessionStorePath(configDir, name, browserId) {
  return path.join(configDir, 'browser-sessions', name + '__' + browserId + '.sql');
}
function sessionMetaPath(configDir, name, browserId) {
  return path.join(configDir, 'browser-sessions', name + '__' + browserId + '.meta.json');
}
function readSessionMeta(configDir, name, b) {
  const id = typeof b === 'string' ? b : b && b.id;
  if (!configDir || !name || !id) return null;
  try {
    return JSON.parse(fs.readFileSync(sessionMetaPath(configDir, name, id), 'utf8'));
  } catch {
    return null;
  }
}
function markSessionStale(configDir, name, b, reason) {
  const id = typeof b === 'string' ? b : b && b.id;
  if (!configDir || !name || !id) return false;
  const p = sessionMetaPath(configDir, name, id);
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(
      p,
      JSON.stringify({ stale: true, reason: reason || 'stale-session', at: new Date().toISOString() }) + '\n',
      { mode: 0o600 },
    );
    try {
      fs.chmodSync(p, 0o600);
    } catch {
      /* non-POSIX FS */
    }
    return true;
  } catch {
    return false;
  }
}
// Snapshot the account's current browser session and stash it (best-effort).
// Never lose a good login: rows without the sessionKey cookie never replace a saved session that has
// one, and a different previous session goes to a dated backup first (capturekeep.js).
function saveSession(configDir, name, b, opts) {
  const sql = snapshotClaudeCookies(b, opts);
  if (!sql) return false;
  const p = sessionStorePath(configDir, name, b.id);
  let prev = null;
  try {
    prev = fs.readFileSync(p, 'utf8');
  } catch (e) {
    if (!isGone(e)) return false; // it is there, and may be the only copy
  }
  if (prev !== null && _capturekeep.hasSessionCookie(prev) && !_capturekeep.hasSessionCookie(sql)) return false;
  if (prev !== null && prev !== sql) {
    try {
      _capturekeep.backupBrowser({ configDir: configDir }, name, b.id);
    } catch (e) {
      /* a failed backup must not block a good capture */
    }
  }
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, sql, { mode: 0o600 });
    try {
      fs.chmodSync(p, 0o600);
    } catch (e) {
      /* non-POSIX FS */
    } // tighten a pre-existing loose file
    try {
      fs.rmSync(sessionMetaPath(configDir, name, b.id), { force: true });
    } catch {
      /* ignore */
    }
    return true;
  } catch (e) {
    return false;
  }
}
function loadSession(configDir, name, b) {
  try {
    return fs.readFileSync(sessionStorePath(configDir, name, b.id), 'utf8');
  } catch (e) {
    return null;
  }
}

// ---- the Claude in Chrome extension's own sign-in (FAB-648) ----------------------------------------
//
// The extension does not sign in through the cookie jar: it keeps its state in the profile's extension
// storage. Which of Chromium's stores holds the sign-in is the extension's choice and can change with a
// version, so all of them move together, as whole folders. Nothing here prints or returns a file's content:
// results carry store names (relative to the profile) and error codes only. The one thing looked for inside a
// store is an account id (extensionState).
const CLAUDE_EXTENSION_ID = 'fcoeoabgfenejglbffodgkkbkcdhcgfn';
const EXT_META = 'keyflip-ext.json';
const CUT_STATE = 'the state a cut restore left';

// Every folder that may hold the extension's state, relative to the profile. IndexedDB keeps large
// values in a `.blob` folder beside its LevelDB, and one without the other is a broken database.
function extensionStoreCandidates(extId) {
  const id = extId || CLAUDE_EXTENSION_ID;
  if (!/^[a-p]{32}$/.test(id)) return []; // a Chromium extension id, never a path
  return [
    'Local Extension Settings/' + id,
    'Sync Extension Settings/' + id,
    'IndexedDB/chrome-extension_' + id + '_0.indexeddb.leveldb',
    'IndexedDB/chrome-extension_' + id + '_0.indexeddb.blob',
  ];
}

// The profile folder. The Cookies DB sits directly in it, or in its `Network` folder (Windows).
function profileDirOf(b) {
  if (b && b.profileDir) return b.profileDir;
  if (!b || !b.cookies) return null;
  const dir = path.dirname(b.cookies);
  return path.basename(dir) === 'Network' ? path.dirname(dir) : dir;
}

function isDir(p) {
  try {
    return fs.lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

// The same question where the answer decides what is written or deleted: a folder that nobody may look at is not one that
// is not there. Throws then.
const isGone = (e) => !!e && (e.code === 'ENOENT' || e.code === 'ENOTDIR');
function hasDir(p) {
  try {
    return fs.lstatSync(p).isDirectory();
  } catch (e) {
    if (isGone(e)) return false;
    throw e;
  }
}

// The stores this profile really has.
function extensionStorePaths(b, extId) {
  const root = profileDirOf(b);
  if (!root) return [];
  return extensionStoreCandidates(extId).filter(function (rel) {
    return isDir(path.join(root, rel));
  });
}
// The same before something is written: one that cannot be looked at stops it. Throws then.
function liveStores(b, extId) {
  const root = profileDirOf(b);
  return root ? extensionStoreCandidates(extId).filter((rel) => hasDir(path.join(root, rel))) : [];
}

// Copy a store folder: private modes whatever the source had; links and sockets are never followed.
function copyStore(src, dest) {
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  fs.chmodSync(dest, 0o700);
  fs.readdirSync(src, { withFileTypes: true }).forEach(function (e) {
    const from = path.join(src, e.name);
    const to = path.join(dest, e.name);
    if (e.isDirectory()) copyStore(from, to);
    else if (e.isFile()) {
      fs.copyFileSync(from, to);
      fs.chmodSync(to, 0o600);
    }
  });
}

function rmTree(p) {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch {
    /* best-effort: a leftover is cleared by the next run */
  }
}

function extensionSnapshotPath(configDir, name, browserId) {
  return path.join(configDir, 'browser-sessions', name + '__' + browserId + '.ext');
}

// Where the saved copy really is: a save that was cut between its two renames leaves it under the `.old` name.
function snapshotDir(configDir, name, browserId) {
  const dest = extensionSnapshotPath(configDir, name, browserId);
  return !isDir(dest) && isDir(dest + '.old') ? dest + '.old' : dest;
}

// A save that was cut also leaves its unfinished copy, which holds a sign-in: cleared once that process is gone.
function clearCutSaves(dest) {
  const prefix = path.basename(dest) + '.tmp-';
  let names = [];
  try {
    names = fs.readdirSync(path.dirname(dest));
  } catch {
    return; // nothing saved yet
  }
  names.forEach(function (n) {
    const pid = n.indexOf(prefix) === 0 ? Number(n.slice(prefix.length)) : 0;
    if (!(pid > 0)) return;
    try {
      process.kill(pid, 0);
    } catch (e) {
      if (e && e.code === 'ESRCH') rmTree(path.join(path.dirname(dest), n));
    }
  });
}

// What a copy says about itself: { note } or { why }. Every copy gets its note before it gets its name, so one without a
// note that can be read is damaged, and nobody can say what it holds.
function copyNote(dir) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, EXT_META), 'utf8'));
    return m && Array.isArray(m.stores) && m.stores.length ? { note: m } : { why: 'damaged' };
  } catch (e) {
    return { why: isGone(e) ? 'missing' : (e && e.code) || 'damaged' };
  }
}

// The saved copy is there and its note cannot be read: where, and why. Else null.
function unreadCopy(dest) {
  const dir = [dest, dest + '.old'].find(hasDir);
  const why = dir && copyNote(dir).why;
  return why ? path.join(dir, EXT_META) + ' (' + why + ')' : null;
}

// The saved extension sign-in of `name`, for savedlogin.js, which alone writes and removes it.
const extensionKind = (browserId) => 'extension-' + browserId;
function extensionLogin(configDir, name, browserId) {
  const at = extensionSnapshotPath(configDir, name, browserId);
  return { account: name, kind: extensionKind(browserId), parts: { ext: at } };
}

// { at, stores } of a saved extension snapshot, or null. Never touches the stores themselves. Null also for a copy whose
// note cannot be read: unreadExtensionCopy() tells the two apart.
function extensionSnapshotInfo(configDir, name, b) {
  const id = typeof b === 'string' ? b : b && b.id;
  if (!configDir || !name || !id) return null;
  const m = copyNote(snapshotDir(configDir, name, id)).note;
  return m ? { at: m.at || null, stores: m.stores } : null;
}
function unreadExtensionCopy(configDir, name, b) {
  try {
    return unreadCopy(extensionSnapshotPath(configDir, name, b.id));
  } catch (e) {
    return storeError(extensionSnapshotPath(configDir, name, b.id), e);
  }
}

// Whose sign-in the profile's extension holds, as far as keyflip knows. The cookie jar says nothing
// about it: after a switch to an account with no saved extension sign-in, the cookies are the new
// account's while the extension is still on the old one. Saving it under the cookies' account then
// would file one account's sign-in as another's, so an automatic save asks this mark first.
//   no file          → nothing known yet (first use: the cookies' account is taken)
//   { account: X }   → X
//   { account: null} → known to be uncertain; only an explicit capture settles it. So is a file that cannot be read.
//   { account: null, restoring: { from, absent, stores } } → a restore is under way, or was cut: see undoCutRestore
//   { account: null, done: true } → its account was removed; what a restore left had come to its end
function extensionOwnerPath(configDir, browserId) {
  return path.join(configDir, 'browser-sessions', browserId + '.ext-owner.json');
}
function readOwnerMark(configDir, b) {
  let text;
  try {
    text = fs.readFileSync(extensionOwnerPath(configDir, b.id), 'utf8');
  } catch (e) {
    return e && (e.code === 'ENOENT' || e.code === 'ENOTDIR') ? null : {};
  }
  try {
    const m = JSON.parse(text);
    return m && typeof m === 'object' ? m : {};
  } catch {
    return {};
  }
}
function extensionOwner(configDir, b) {
  const m = readOwnerMark(configDir, b);
  return { known: !!m, account: (m && typeof m.account === 'string' && m.account) || null };
}
function setExtensionOwner(configDir, b, account, restoring, done) {
  const mark = { account: account || null };
  if (done) mark.done = true;
  if (restoring) mark.restoring = restoring;
  atomicWrite(extensionOwnerPath(configDir, b.id), JSON.stringify(mark) + '\n', 0o600);
}
// Put the mark back to what extensionOwner() said before.
function putOwnerBack(configDir, b, before) {
  if (before && before.known) setExtensionOwner(configDir, b, before.account);
  else fs.rmSync(extensionOwnerPath(configDir, b.id), { force: true });
}

// A restore that was cut (a crash, a power loss) leaves the profile's own stores under the backup name and perhaps the
// other account's in their place. The mark still says so, and the profile gets its own state back: it may be the only
// copy of that sign-in. When the mark names an account the restore had finished and only its leftovers are cleared.
// Throws when a folder cannot be moved; nothing is deleted before what replaces it is known to be there.
function cutRestore(configDir, b, extId) {
  const root = profileDirOf(b);
  if (!root) return false;
  const mark = readOwnerMark(configDir, b);
  return (
    !!(mark && mark.restoring) ||
    extensionStoreCandidates(extId).some(function (rel) {
      return isDir(path.join(root, rel) + '.keyflip-bak') || isDir(path.join(root, rel) + '.keyflip-new');
    })
  );
}
function undoCutRestore(configDir, b, extId) {
  const root = profileDirOf(b);
  if (!root) return;
  const all = extensionStoreCandidates(extId).map((rel) => ({ rel: rel, live: path.join(root, rel) }));
  const mark = readOwnerMark(configDir, b);
  const done = !!mark && !!(mark.account || mark.done);
  const cut = mark && !done ? mark.restoring || {} : null;
  // Without the mark nobody can say which of the two is the profile's own: both stay until a person says whose sign-in
  // the profile holds (`keyflip browser capture`).
  if (!mark || !(done || mark.restoring))
    if (all.some((s) => hasDir(s.live + '.keyflip-bak') && hasDir(s.live)))
      throw Object.assign(new Error('no mark'), { code: 'its mark is ' + (mark ? 'damaged' : 'missing') });
  const absent = cut && Array.isArray(cut.absent) ? cut.absent : [];
  const coming = cut && Array.isArray(cut.stores) ? cut.stores : null;
  // Cut before its first rename: nothing in the profile is the restore's. A store that was absent then and is there now
  // is the browser's own since, perhaps a new sign-in, and nobody knows whose.
  const untouched =
    !!coming &&
    coming.every((rel) => hasDir(path.join(root, rel) + '.keyflip-new')) &&
    !all.some((s) => hasDir(s.live + '.keyflip-bak'));
  const since = untouched && absent.some((rel) => hasDir(path.join(root, rel)));
  if (!untouched)
    all.forEach(function (s) {
      const bak = s.live + '.keyflip-bak';
      if (hasDir(bak)) {
        // A named mark is written after the last rename: what is left is the account that was replaced, also where the
        // new one has no such store.
        if (done) return rmTree(bak);
        fs.rmSync(s.live, { recursive: true, force: true });
        fs.renameSync(bak, s.live);
      } else if (absent.indexOf(s.rel) !== -1) fs.rmSync(s.live, { recursive: true, force: true });
    });
  if (mark && mark.restoring) {
    if (since) setExtensionOwner(configDir, b, null);
    else putOwnerBack(configDir, b, mark.restoring.from);
  }
  // Last: until the mark is settled they say how far the restore had come.
  all.forEach((s) => rmTree(s.live + '.keyflip-new'));
}

// The ids by which a saved account can be told in the extension's stores.
function accountIds(configDir, name) {
  const m = profiles.read(configDir, name);
  const o = (m && m.oauthAccount) || {};
  return [o.accountUuid, o.organizationUuid].filter((v) => typeof v === 'string' && v.length >= 8);
}

function accountUuid(configDir, name) {
  const m = profiles.read(configDir, name);
  return (m && m.oauthAccount && m.oauthAccount.accountUuid) || null;
}

// The ids of every other saved account. unread: a record cannot be read, or not even the list of them, so an id that
// looks like nobody else's may be shared.
function otherIds(configDir, name) {
  const names = profiles.list(configDir);
  const others = names.filter((n) => n !== name);
  return {
    ids: [].concat(...others.map((n) => accountIds(configDir, n))),
    unread: others.length === names.length || others.some((n) => !profiles.read(configDir, n)),
  };
}

// What the extension's stores under `root` (a profile, or a saved copy) hold now: { stores: Map(rel -> Map(key -> value)),
// places, unread }. The stores are databases, and old values stay in their files for a while: leveldb.js says what counts.
// places: the keys that hold one of `ids`, or did (rel + key). unread: the file that could not be read or understood; what
// is missing here may be in it.
function extensionState(root, extId, ids) {
  const out = { stores: new Map(), places: new Set(), unread: null };
  extensionStoreCandidates(extId).forEach(function (rel) {
    const dir = path.join(root, rel);
    try {
      if (!hasDir(dir)) return;
      const seen = (key, value) => ids.some((id) => holds(value, id)) && out.places.add(rel + '\n' + key);
      out.stores.set(rel, rel.endsWith('.blob') ? filesIn(dir) : leveldb.read(dir, seen));
    } catch (e) {
      out.unread = out.unread || path.join(rel, (e && e.file) || '') + ' (' + ((e && e.code) || 'error') + ')';
    }
  });
  return out;
}
function filesIn(dir, rel = '', out = new Map()) {
  fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).forEach(function (e) {
    const at = path.join(rel, e.name);
    if (e.isDirectory()) filesIn(dir, at, out);
    else if (e.isFile()) out.set(at, fs.readFileSync(path.join(dir, at)));
  });
  return out;
}

// Chromium keeps a text as bytes or as pairs of bytes, at any place.
const holds = (buf, id) => buf.includes(id, 0, 'latin1') || buf.includes(Buffer.from(id, 'utf16le'));
const textsOf = (buf) =>
  [buf.toString('latin1'), buf.toString('utf16le'), buf.subarray(1).toString('utf16le')].join('\n');
const named = (state, ids) =>
  ids.some((id) => [...state.stores.values()].some((m) => [...m.values()].some((v) => holds(v, id))));
const sameState = (a, b) =>
  a.stores.size === b.stores.size &&
  [...a.stores].every(function ([rel, m]) {
    const n = b.stores.get(rel);
    return !!n && n.size === m.size && [...m].every(([k, v]) => n.has(k) && v.equals(n.get(k)));
  });

const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;
const ACCOUNT_KEY = /account_?(?:uu)?id/i;
const ACCOUNT_FIELD = /account_?(?:uu)?id[^0-9a-z]{1,8}([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/gi;
// The parts of a sign-in, by the names of their keys, also inside a value that is JSON. A session can be a chat's too, so
// it counts only where nothing better is there. What a sign-in needs on its way in only comes and goes.
const SECRET_KEY = /token|credential|secret|oauth/i;
const SESSION_KEY = /session/i;
const PASSING_KEY = /state|verifier|nonce|challenge|expir/i;

// { keys: places of the secrets that hold something, emptied: there are places for secrets and all of them are empty }
function secretsIn(stores, re) {
  const keys = new Set();
  let empty = 0;
  const walk = function (at, isOne, v) {
    if (v && typeof v === 'object' && !Array.isArray(v))
      return Object.keys(v).forEach((k) => walk(at + '\n' + k, (isOne || re.test(k)) && !PASSING_KEY.test(k), v[k]));
    if (!isOne || typeof v === 'number' || v === true) return;
    if (v && String(v).trim()) keys.add(at);
    else empty++;
  };
  stores.forEach((m, rel) =>
    m.forEach(function (value, key) {
      const text = value.toString('latin1');
      let v = text;
      try {
        v = JSON.parse(text);
      } catch {
        /* no JSON: the text itself */
      }
      walk(rel + '\n' + key, re.test(key) && !PASSING_KEY.test(key), v);
    }),
  );
  return { keys: keys, emptied: empty > 0 && !keys.size };
}

// Does the profile hold the sign-in of somebody else than `name`? That is so where another saved account is named that
// the saved copy does not name there, and where an id that is not of `name` stands in the place of an account id: by the
// name of its key, or because an id of `name` stood there. An account that keyflip has not saved shows only that way.
function namesSomebodyElse(live, copy, own, theirs) {
  const own1 = (v) => own.some((id) => holds(v, id));
  const strange = (text) => [...text.matchAll(UUID)].some((m) => own.indexOf(m[0]) === -1);
  return [...live.stores].some(([rel, m]) =>
    [...m].some(function ([key, value]) {
      const then = (copy && copy.stores.get(rel) && copy.stores.get(rel).get(key)) || null;
      if (then && then.equals(value)) return false;
      const text = textsOf(value);
      const isNew = (id) => own.indexOf(id) === -1 && !(then && holds(then, id));
      if ([...text.matchAll(ACCOUNT_FIELD)].some((x) => isNew(x[1]))) return true;
      if (own1(value)) return false;
      if (theirs.some((id) => isNew(id) && holds(value, id))) return true;
      const place = rel + '\n' + key;
      return (ACCOUNT_KEY.test(key) || live.places.has(place) || !!(copy && copy.places.has(place))) && strange(text);
    }),
  );
}

// What the profile shows about the sign-in it holds now, next to the saved copy of `name`:
//   'other'     somebody else is signed in
//   'gone'      nobody is: the saved copy names the account and the profile does not, or its tokens are deleted
//   'same'      it is named by the person's id, or nothing has changed since the copy was made
//   'likely'    the same, but the id is only that of the organization, and somebody whom keyflip does not know can share it
//   'unclear'   no such id, a part of the sign-in is not there any more, or a store or an account's record that cannot be
//               read
// An id alone is no sign-in: it can stay behind when the person signs out.
// Every automatic save goes by this. -> { says, why, renews, unchanged }; renews: the saved copy is the same sign-in too.
// unchanged: it holds the same, word for word.
function extensionSays(configDir, name, b, extId) {
  const at = snapshotDir(configDir, name, b.id);
  const own = accountIds(configDir, name);
  const { ids: others, unread } = otherIds(configDir, name);
  const mine = own.filter((id) => others.indexOf(id) === -1);
  const live = extensionState(profileDirOf(b), extId, mine);
  const copy = isDir(at) ? extensionState(at, extId, mine) : null;
  const theirs = others.filter((id) => own.indexOf(id) === -1);
  const say = (says, why) => ({ says: says, why: why, renews: false, unchanged: false });
  if (namesSomebodyElse(live, copy, own, theirs)) return say('other', 'another account is signed in');
  const unreadFile = live.unread || (copy && copy.unread && path.join(at, copy.unread));
  if (unreadFile) return say('unclear', 'this cannot be read: ' + unreadFile);
  const [now, then] = [live.stores, copy ? copy.stores : new Map()];
  const nobody = say('gone', 'nobody is signed in');
  const has = secretsIn(now, SECRET_KEY);
  if (has.emptied || ![...now.values()].some((m) => m.size)) return nobody;
  if (copy && now.size && sameState(live, copy))
    return Object.assign(say('same', ''), { renews: true, unchanged: true });
  if ([...then.keys()].some((rel) => !now.has(rel))) return say('unclear', 'one of its stores is not there any more');
  const had = secretsIn(then, SECRET_KEY);
  if (had.keys.size && !has.keys.size) return nobody;
  if ([...had.keys].some((k) => !has.keys.has(k))) return say('unclear', 'a part of its sign-in is not there any more');
  if (!had.keys.size) {
    const were = secretsIn(then, SESSION_KEY).keys;
    const are = secretsIn(now, SESSION_KEY).keys;
    if (were.size && ![...were].some((k) => are.has(k))) return nobody;
  }
  if (!named(live, own) && copy && named(copy, own)) return nobody;
  if (unread) return say('unclear', "the record of another account cannot be read, and it may be that one's");
  if (!named(live, mine)) return say('unclear', 'nothing in it says that it is that of ' + name);
  const person = accountUuid(configDir, name);
  const sure = !!person && named(live, [person]);
  const renews = sure && !!has.keys.size && !!copy && named(copy, [person]);
  return Object.assign(say(sure ? 'same' : 'likely', ''), { renews: renews });
}
function extensionMoved(configDir, name, b, extId) {
  return !!profileDirOf(b) && extensionSays(configDir, name, b, extId).says === 'other';
}

// A switch that found no saved sign-in for the account it went to left the extension on the one before. On the way back
// to that one its live state is newer than the saved copy, and claude.ai renews the sign-in while it is used: the saved
// copy may be refused by now, and must not replace the live one. True when the mark says that the extension is still on
// `name`, and the stores say so too (extensionSays).
function extensionStays(configDir, name, b, opts) {
  if (!profileDirOf(b) || extensionOwner(configDir, b).account !== name) return false;
  return ['same', 'likely'].includes(extensionSays(configDir, name, b, opts && opts.extId).says);
}

// Signed out, or removed and installed again: the saved copy shows whose it is and the profile does not any more.
function lostItsSignIn(configDir, name, b, extId) {
  return !!profileDirOf(b) && extensionSays(configDir, name, b, extId).says === 'gone';
}

function storeError(rel, e) {
  return rel + ' (' + ((e && e.code) || 'error') + ')';
}

// Save the extension's state under `name`. Returns { ok, reason?, detail?, stores?, kept? }; reason is
// no-extension-state | browser-running | other-account | signed-out | unclear | copy-failed.
// signed-out: nobody is signed in to the extension. unclear (automatic saves only): nothing says that it is `name`.
// opts.auto: 'jar' = the caller only knows the cookies' account (refused when the extension is known to
// be on another one); 'refresh' = only when the extension is known to be on `name`. Without it the
// user named the account (`keyflip browser capture`).
// What becomes of the copy that is there is the rule of savedlogin.js; `kept` says where it is, unless it is the same
// sign-in, gone on.
function snapshotExtension(configDir, name, b, opts) {
  opts = opts || {};
  if (!extensionStorePaths(b, opts.extId).length && !cutRestore(configDir, b, opts.extId))
    return { ok: false, reason: 'no-extension-state' };
  if (isRunning(b, opts.run)) return { ok: false, reason: 'browser-running' };
  // An explicit capture takes the profile as it is now: the user says whose it is.
  if (opts.auto) {
    try {
      undoCutRestore(configDir, b, opts.extId);
    } catch (e) {
      return { ok: false, reason: 'copy-failed', detail: storeError(CUT_STATE, e) };
    }
  }
  const owner = extensionOwner(configDir, b);
  if (!extensionStorePaths(b, opts.extId).length) return { ok: false, reason: 'no-extension-state' };
  if (opts.auto && owner.account !== name && (owner.known || opts.auto === 'refresh'))
    return { ok: false, reason: 'other-account' };
  // The cookies and the mark can both say `name` while the person has signed the extension in as somebody else.
  const { says, why, renews, unchanged } = extensionSays(configDir, name, b, opts.extId);
  if (says === 'gone') return { ok: false, reason: 'signed-out', detail: why };
  if (opts.auto && says === 'other') return { ok: false, reason: 'other-account' };
  if (opts.auto && says === 'unclear') return { ok: false, reason: 'unclear', detail: why };
  const login = extensionLogin(configDir, name, b.id);
  const dest = login.parts.ext;
  const root = profileDirOf(b);
  // The program rewrites its files at every start. Where they say the same as the saved copy, that stays as it is: one
  // more of the same would push out an older one.
  if (unchanged && copyNote(dest).note) {
    try {
      setExtensionOwner(configDir, b, name);
    } catch (e) {
      return { ok: false, reason: 'copy-failed', detail: storeError('the mark', e) };
    }
    return { ok: true, stores: copyNote(dest).note.stores };
  }
  const tmp = dest + '.tmp-' + process.pid;
  let at = 'the profile';
  try {
    const stores = extensionStoreCandidates(opts.extId).filter((rel) => hasDir(path.join(root, rel)));
    clearCutSaves(dest);
    rmTree(tmp);
    stores.forEach(function (rel) {
      at = rel;
      copyStore(path.join(root, rel), path.join(tmp, rel));
    });
    at = 'the snapshot folder';
    fs.chmodSync(tmp, 0o700);
    // Written last: a folder without it is an unfinished copy and is never restored.
    const note = { at: opts.at || new Date().toISOString(), stores: stores };
    fs.writeFileSync(path.join(tmp, EXT_META), JSON.stringify(note) + '\n', { mode: 0o600 });
    const r = savedlogin.save(
      { configDir: configDir },
      login,
      { ext: { folder: tmp } },
      {
        owner: opts.auto ? 'account' : 'person',
        holds: true,
        same: renews,
      },
    );
    rmTree(tmp);
    if (!r.ok) return { ok: false, reason: 'copy-failed', detail: r.detail };
    at = 'the mark';
    setExtensionOwner(configDir, b, name);
    return Object.assign({ ok: true, stores: stores }, r.kept && !renews ? { kept: r.kept } : null);
  } catch (e) {
    rmTree(tmp);
    return { ok: false, reason: 'copy-failed', detail: storeError(at, e) };
  }
}

// Keep the extension's state as that of nobody known, before another one takes its place. -> { ok, kept, detail? }
function keepExtension(configDir, b, extId) {
  const root = profileDirOf(b);
  const parts = {};
  liveStores(b, extId).forEach((rel) => (parts[rel] = { folder: path.join(root, rel) }));
  return savedlogin.keep({ configDir: configDir }, null, extensionKind(b.id), parts);
}

// Put `name`'s saved extension state back into the profile. The snapshot is the WHOLE state: a store the
// profile has and the snapshot does not is taken away too, or the extension would start on a mix of two
// accounts. Everything is staged beside its target first, then renamed; any failure puts the profile's
// own folders back. Returns { ok, reason?, detail?, stores? }; reason is no-snapshot | unreadable | browser-running |
// failed. unreadable: there is a saved copy, and nobody can say what is in it.
// opts.unkept: what the profile holds is in no saved copy, as far as the caller knows. Then nothing takes its place.
function restoreExtension(configDir, name, b, opts) {
  opts = opts || {};
  const rename = opts.rename || fs.renameSync;
  const info = extensionSnapshotInfo(configDir, name, b);
  const root = profileDirOf(b);
  const unread = info ? null : unreadExtensionCopy(configDir, name, b);
  if (unread) return { ok: false, reason: 'unreadable', detail: 'its saved copy cannot be read: ' + unread };
  if (!info || !root) return { ok: false, reason: 'no-snapshot' };
  if (isRunning(b, opts.run)) return { ok: false, reason: 'browser-running' };
  const from = snapshotDir(configDir, name, b.id);
  const all = extensionStoreCandidates(opts.extId);
  const stores = info.stores.filter(function (rel) {
    return all.indexOf(rel) !== -1; // the list is ours, but it is read from a file: never leave these folders
  });
  if (!stores.length) return { ok: false, reason: 'no-snapshot' };
  const live = function (rel) {
    return path.join(root, rel);
  };
  try {
    undoCutRestore(configDir, b, opts.extId);
  } catch (e) {
    return { ok: false, reason: 'failed', detail: storeError(CUT_STATE, e) };
  }
  if (opts.unkept) {
    try {
      if (liveStores(b, opts.extId).length)
        return { ok: false, reason: 'failed', detail: 'the sign-in it holds is in no saved copy; try it again' };
    } catch (e) {
      return { ok: false, reason: 'failed', detail: storeError('the sign-in it holds', e) };
    }
  }
  const before = extensionOwner(configDir, b);
  const moved = [];
  const placed = [];
  let at = '';
  try {
    stores.forEach(function (rel) {
      at = rel;
      fs.mkdirSync(path.dirname(live(rel)), { recursive: true, mode: 0o700 });
      copyStore(path.join(from, rel), live(rel) + '.keyflip-new');
    });
    // A crash from here on leaves a state nobody may save as an account's; the next run undoes it.
    const absent = all.filter((rel) => !hasDir(live(rel)));
    setExtensionOwner(configDir, b, null, { from: before, absent: absent, stores: stores });
    all.forEach(function (rel) {
      at = rel;
      if (hasDir(live(rel))) {
        rename(live(rel), live(rel) + '.keyflip-bak');
        moved.push(rel);
      }
      if (stores.indexOf(rel) !== -1) {
        rename(live(rel) + '.keyflip-new', live(rel));
        placed.push(rel);
      }
    });
    setExtensionOwner(configDir, b, name);
  } catch (e) {
    let back = true;
    placed.forEach(function (rel) {
      rmTree(live(rel));
    });
    moved.forEach(function (rel) {
      try {
        fs.renameSync(live(rel) + '.keyflip-bak', live(rel));
      } catch {
        back = false;
      }
    });
    stores.forEach(function (rel) {
      rmTree(live(rel) + '.keyflip-new');
    });
    try {
      if (back) putOwnerBack(configDir, b, before);
    } catch {
      /* the mark stays "uncertain", which only stops automatic saves */
    }
    return { ok: false, reason: 'failed', detail: storeError(at, e) };
  }
  moved.forEach(function (rel) {
    rmTree(live(rel) + '.keyflip-bak');
  });
  return { ok: true, stores: stores };
}

// Before the extension moves to `target`, with the browser closed: save what it holds under `jarAccount`, the saved
// account the cookies are on ('' = none), if nothing says that it is on another one. The mark alone names nobody
// here: after a switch that left the extension alone the person may have signed it in again. With the stores agreeing
// (extensionStays) it does, and the newest state goes to that account. What cannot be saved
// under a name is kept aside when `target` has a saved sign-in that would replace it.
// Returns { saved: name|null, aside: path|null, reason?, stays?, signedOut?, lost? }, or null when the profile has no
// such extension. stays: it is on `target` already and newer than the saved copy (extensionStays); leave it. signedOut:
// not saved, because it is not signed in as `jarAccount` any more. lost: the copy under `jarAccount` failed, and why.
// Neither saved nor aside: it is in no saved copy, and whoever puts another one in its place says so (opts.unkept).
function saveLeavingExtension(configDir, jarAccount, target, b, opts) {
  opts = opts || {};
  const present = function () {
    try {
      return liveStores(b, opts.extId).length > 0;
    } catch {
      return true; // told below, where it is copied
    }
  };
  if (!present() && !cutRestore(configDir, b, opts.extId)) return null;
  if (isRunning(b, opts.run)) return { saved: null, aside: null, reason: 'browser-running' };
  // Also when nothing is saved below: the browser must not open on a half-restored profile.
  try {
    undoCutRestore(configDir, b, opts.extId);
  } catch (e) {
    return { saved: null, aside: null, reason: 'copy-failed', detail: storeError(CUT_STATE, e) };
  }
  if (!present()) return null; // a cut restore into an empty profile was undone
  const save = (name, o) =>
    snapshotExtension(configDir, name, b, Object.assign({ run: opts.run, extId: opts.extId }, o));
  const kept = jarAccount ? save(jarAccount, { auto: 'jar' }) : null;
  if (kept && kept.ok) return { saved: jarAccount, aside: null };
  if (extensionStays(configDir, target, b, opts)) return { saved: null, aside: null, stays: true };
  const left = extensionOwner(configDir, b).account;
  let stay = null;
  if (left && left !== jarAccount && extensionStays(configDir, left, b, opts)) stay = save(left, { auto: 'refresh' });
  if (stay && stay.ok) return { saved: left, aside: null };
  const why = {};
  if (kept && kept.reason === 'signed-out') why.signedOut = true;
  const failed = [stay, kept].find((x) => x && (x.reason === 'copy-failed' || x.reason === 'unclear'));
  if (failed) why.lost = failed.detail || failed.reason;
  if (!extensionSnapshotInfo(configDir, target, b) && !unreadExtensionCopy(configDir, target, b))
    return Object.assign({ saved: null, aside: null }, why);
  let r;
  try {
    r = keepExtension(configDir, b, opts.extId);
  } catch (e) {
    r = { ok: false, reason: 'copy-failed', detail: storeError('the sign-in it holds', e) };
  }
  return Object.assign(
    { saved: null, aside: r.ok ? r.kept : null },
    r.ok ? null : { reason: r.reason, detail: r.detail },
    why,
  );
}

// `name` is removed: its saved cookies and extension sign-ins go, for every browser, with what a cut save left of them.
// An account name may hold `__` too, a browser id never does: the last `__` is where the name ends. A mark that names
// the account becomes "not known" instead of going away: the extension may still be signed in to it, and without a mark
// the next save would file that sign-in under the cookies' account. What an older keyflip kept aside
// (`.replaced`) may be any account's, so it stays, and so does what savedlogin.js keeps of nobody known.
// -> what stays: [{ path, why }]
function forgetAccount(configDir, name) {
  const dir = path.join(configDir, 'browser-sessions');
  const stays = [];
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if (e.code !== 'ENOENT') stays.push({ path: dir, why: 'could not be read (' + e.code + ')' });
  }
  const ctx = { configDir: configDir };
  const kinds = new Set();
  names.forEach(function (n) {
    const p = path.join(dir, n);
    try {
      const m = /^(.+)__([A-Za-z0-9-]+)\.(sql|meta\.json|ext(?:\.old|\.tmp-\d+)?)$/.exec(n);
      if (m && m[1] === name) {
        const kind = m[3].startsWith('ext') ? extensionKind(m[2]) : 'browser-' + m[2];
        const r = savedlogin.remove(ctx, { account: name, kind: kind, parts: { login: p } }, { person: true });
        if (!r.ok) stays.push({ path: p, why: String(r.detail) });
        else if (!kinds.has(kind)) stays.push(...(r.stays || []));
        kinds.add(kind);
        return;
      }
      if (m && m[1] === _capturekeep.ASIDE)
        return stays.push({ path: p, why: 'an extension sign-in a switch replaced; it does not say whose it is' });
      if (!n.endsWith('.ext-owner.json')) return;
      const b = { id: n.slice(0, -'.ext-owner.json'.length) };
      const mark = readOwnerMark(configDir, b) || {};
      const cut = mark.restoring;
      if (mark.account === name) setExtensionOwner(configDir, b, null, undefined, true);
      else if (cut && cut.from && cut.from.account === name)
        setExtensionOwner(configDir, b, null, Object.assign({}, cut, { from: { known: true, account: null } }));
    } catch (e) {
      stays.push({ path: p, why: 'could not be removed (' + ((e && e.code) || 'error') + ')' });
    }
  });
  return stays;
}

// The extension half of putting a browser on `name`, with the browser closed. Returns the word the
// caller reports: restored | no-snapshot | failed, or null when this profile has no such extension.
function switchExtension(configDir, name, b, opts) {
  const r = restoreExtension(configDir, name, b, opts);
  if (r.ok) return { extension: 'restored' };
  const failed = r.reason === 'no-snapshot' ? null : { extension: 'failed', detail: r.detail || r.reason };
  if (failed && r.reason !== 'unreadable') return failed;
  if (cutRestore(configDir, b, opts && opts.extId) && !isRunning(b, opts && opts.run)) {
    try {
      undoCutRestore(configDir, b, opts && opts.extId);
    } catch (e) {
      return { extension: 'failed', detail: storeError(CUT_STATE, e) };
    }
  }
  if (!extensionStorePaths(b, opts && opts.extId).length) return null;
  // The cookies move on, the extension stays: from now on it is not simply "the cookies' account".
  if (!extensionOwner(configDir, b).known) {
    try {
      setExtensionOwner(configDir, b, null);
    } catch {
      /* best-effort */
    }
  }
  return failed || { extension: 'no-snapshot' };
}

export {
  supported,
  catalog,
  installed,
  sessionStorePath,
  sessionMetaPath,
  readSessionMeta,
  markSessionStale,
  saveSession,
  loadSession,
  safeKey,
  isRunning,
  quit,
  reopen,
  hasAppBoundRows,
  readClaudeCookies,
  parseCookieRows,
  clearClaudeCookies,
  snapshotClaudeCookies,
  restoreClaudeCookies,
  CLAUDE_EXTENSION_ID,
  profileDirOf,
  extensionStorePaths,
  extensionSnapshotPath,
  extensionSnapshotInfo,
  unreadExtensionCopy,
  extensionOwner,
  extensionStays,
  extensionMoved,
  lostItsSignIn,
  snapshotExtension,
  restoreExtension,
  forgetAccount,
  saveLeavingExtension,
  switchExtension,
};
