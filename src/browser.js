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
import * as profiles from './profiles.js';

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
    prev = null;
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
// store is an account id (extensionIds).
const CLAUDE_EXTENSION_ID = 'fcoeoabgfenejglbffodgkkbkcdhcgfn';
const EXT_META = 'keyflip-ext.json';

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

// Beside a saved copy, what later saves took the place of although nothing showed that it was the same sign-in: the last
// copy that was known to be the account's, and the last one that was not. A person can put them back by hand.
const KNOWN = '.known';
const EARLIER = '.earlier';
function earlierCopies(configDir, name, browserId) {
  const dest = extensionSnapshotPath(configDir, name, browserId);
  return [KNOWN, EARLIER].map((s) => dest + s).filter(isDir);
}

// What a copy says about itself: { note } or { why }. Every copy gets its note before it gets its name, so one without a
// note that can be read is damaged, and nobody can say what it holds or whose it is.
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

// Where a copy goes that says nothing about itself: a place that is free, if there is one.
function placeFor(dest) {
  return [EARLIER, KNOWN].find((s) => !hasDir(dest + s)) || EARLIER;
}

// The end of a save, or of one that was cut there: the copy it replaced goes, or to the place that the new one names.
function settleOld(dest) {
  const old = dest + '.old';
  if (!hasDir(dest) || !hasDir(old)) return;
  const { note } = copyNote(dest);
  const keep = note ? note.keep : placeFor(dest);
  if (keep === KNOWN || keep === EARLIER) {
    fs.rmSync(dest + keep, { recursive: true, force: true });
    fs.renameSync(old, dest + keep);
  } else rmTree(old);
}

// { at, stores, sure } of a saved extension snapshot, or null. Never touches the stores themselves. sure: false when
// nothing showed that it is the account's; a copy from before this was written down counts as sure. Null also for a copy
// whose note cannot be read: unreadExtensionCopy() tells the two apart.
function extensionSnapshotInfo(configDir, name, b) {
  const id = typeof b === 'string' ? b : b && b.id;
  if (!configDir || !name || !id) return null;
  const m = copyNote(snapshotDir(configDir, name, id)).note;
  return m ? { at: m.at || null, stores: m.stores, sure: m.sure !== false } : null;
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
function setExtensionOwner(configDir, b, account, restoring) {
  const mark = { account: account || null };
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
  const cut = mark && !mark.account ? mark.restoring || {} : null;
  // Without the mark nobody can say which of the two is the profile's own: both stay until a person says whose sign-in
  // the profile holds (`keyflip browser capture`).
  if (!mark || !(mark.account || mark.restoring))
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
        if (mark && mark.account) return rmTree(bak);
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

// How often each of `ids` occurs in the extension's stores under `root` (a profile, or a saved copy), and every other
// account id that the extension keeps under a key of that name (an account keyflip has not saved has no other sign).
// A plain byte search, as hasSessionCookie() does for cookie names. An id that is there says that the account was signed
// in at some time (LevelDB keeps old values for a while); one that is not there says nothing by itself: the extension
// may not write it. `only`: look in this one store. `unread`: a file could not be read, so what is missing here may be in it.
const ACCOUNT_KEY = /account_?(?:uu)?id[^0-9a-z]{1,8}([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/gi;
function extensionIds(root, ids, extId, only) {
  const found = new Map();
  let unread = false;
  const add = (id) => found.set(id, (found.get(id) || 0) + 1);
  const look = function (dir) {
    fs.readdirSync(dir, { withFileTypes: true }).forEach(function (e) {
      const p = path.join(dir, e.name);
      try {
        if (e.isDirectory()) return look(p);
        if (!e.isFile() || e.name === 'LOCK') return; // always empty, and locked on Windows while the browser is open
        const buf = fs.readFileSync(p);
        ids.forEach(function (id) {
          for (let at = buf.indexOf(id); at !== -1; at = buf.indexOf(id, at + 1)) add(id);
        });
        for (const m of buf.toString('latin1').matchAll(ACCOUNT_KEY)) if (ids.indexOf(m[1]) === -1) add(m[1]);
      } catch {
        unread = true;
      }
    });
  };
  extensionStoreCandidates(extId).forEach(function (rel) {
    if (only && rel !== only) return;
    try {
      if (hasDir(path.join(root, rel))) look(path.join(root, rel));
    } catch {
      unread = true;
    }
  });
  return { count: (id) => found.get(id) || 0, all: () => [...found.keys()], unread: unread };
}

// The name of a file that LevelDB sorted: it may be packed and holds old values in no order of time, so its text does
// not say who signed in last. A log is plain, and the last value in it is the newest.
const SORTED_TABLE = /\.(?:ldb|sst)$/i;
const LOG_BLOCK = 32768;
const LOG_HEADER = 7;

// What came into the extension's stores under `root` after `copy` was made: the end of a log that grew, and every file
// that is new or another one. -> { texts, sorted: [{ store, text }] the new or other sorted tables, unread }. A file of
// the copy that cannot be read counts as one that is not there, and says so.
function extensionNews(root, copy, extId) {
  const out = { texts: [], sorted: [], unread: false };
  const read = function (p) {
    try {
      return fs.readFileSync(p);
    } catch (e) {
      if (!e || (e.code !== 'ENOENT' && e.code !== 'ENOTDIR')) out.unread = true;
      return Buffer.alloc(0);
    }
  };
  const look = function (store, rel) {
    fs.readdirSync(path.join(root, rel), { withFileTypes: true }).forEach(function (e) {
      const at = path.join(rel, e.name);
      try {
        if (e.isDirectory()) return look(store, at);
        if (!e.isFile() || e.name === 'LOCK') return;
        const now = fs.readFileSync(path.join(root, at));
        const then = read(path.join(copy, at));
        if (now.equals(then)) return;
        if (SORTED_TABLE.test(e.name)) return out.sorted.push({ store: store, text: now.toString('latin1') });
        const from = now.subarray(0, then.length).equals(then) ? then.length : 0;
        const parts = [];
        // A value that runs over the edge of a block has the header of the next part in it.
        for (let p = from; p < now.length;) {
          const end = (Math.floor(p / LOG_BLOCK) + 1) * LOG_BLOCK;
          parts.push(now.toString('latin1', p, Math.min(end, now.length)));
          p = /\.log$/i.test(e.name) ? end + LOG_HEADER : end;
        }
        out.texts.push(parts.join(''));
      } catch {
        out.unread = true;
      }
    });
  };
  extensionStoreCandidates(extId).forEach(function (rel) {
    try {
      if (hasDir(path.join(root, rel))) look(rel, rel);
    } catch {
      out.unread = true;
    }
  });
  return out;
}

// Whose sign-in do the logs name last? True: not that of `name`, but another account, one that keyflip has saved, or an id
// where the extension keeps account ids, by the name of the key or by standing where an id of `name` stands. False says
// only that nothing shows it.
function signedInElsewhere(own, mine, theirs, texts) {
  const places = new Set();
  texts.forEach(function (text) {
    own
      .filter((id) => UUID.test(id))
      .forEach(function (id) {
        for (let at = text.indexOf(id); at !== -1; at = text.indexOf(id, at + 1))
          if (at >= PLACE) places.add(text.slice(at - PLACE, at));
      });
  });
  return texts.some(function (text) {
    let last = Math.max(-1, ...theirs.map((id) => text.lastIndexOf(id)));
    for (const m of text.matchAll(ACCOUNT_KEY)) if (own.indexOf(m[1]) === -1) last = Math.max(last, m.index);
    for (const m of text.matchAll(ANY_UUID))
      if (own.indexOf(m[0]) === -1 && places.has(text.slice(Math.max(0, m.index - PLACE), m.index)))
        last = Math.max(last, m.index);
    return last > Math.max(-1, ...mine.map((id) => text.lastIndexOf(id)));
  });
}

// What the profile shows about the sign-in it holds now, next to the saved copy of `name`:
//   'other'     somebody else signed in since
//   'same'      it is named by an id that nobody shares, and all that came in since could be read and names nobody else
//   'likely'    the same, but the id is only that of the organization, and somebody whom keyflip does not know can share it
//   'unclear'   no such id, a file or an account's record that cannot be read, a store that is gone, or a table sorted
//               where the ids are kept: it can hide a sign-in
// Without a saved copy everything in the profile is asked, and an account that only an old value names is not taken for
// the one of now. Every automatic save goes by this, and so does what happens to the copy that it replaces.
function extensionSays(configDir, name, b, extId) {
  const root = profileDirOf(b);
  const copy = snapshotDir(configDir, name, b.id);
  const own = accountIds(configDir, name);
  const { ids: others, unread } = otherIds(configDir, name);
  const mine = own.filter((id) => others.indexOf(id) === -1);
  const theirs = others.filter((id) => own.indexOf(id) === -1);
  const news = extensionNews(root, copy, extId);
  if (signedInElsewhere(own, mine, theirs, news.texts)) return 'other';
  // Tables are older than the log: they speak when the log names nobody.
  if (news.sorted.length && !mine.some((id) => news.texts.some((text) => text.indexOf(id) !== -1))) {
    const then = extensionIds(copy, own.concat(theirs), extId);
    const now = extensionIds(root, own, extId);
    const isNew = (id) => own.indexOf(id) === -1 && !then.count(id);
    const names = (text) =>
      theirs.some((id) => isNew(id) && text.indexOf(id) !== -1) ||
      [...text.matchAll(ACCOUNT_KEY)].some((m) => isNew(m[1]));
    if ((isDir(copy) || !own.some(now.count)) && !then.unread && news.sorted.some((t) => names(t.text))) return 'other';
  }
  // An id that others share, or none at all, does not say who it is.
  if (unread || news.unread || !mine.some(extensionIds(root, mine, extId).count)) return 'unclear';
  const gone = (rel) => isDir(path.join(copy, rel)) && !isDir(path.join(root, rel));
  if (extensionStoreCandidates(extId).some(gone)) return 'unclear';
  // In the stores without ids a new table says nothing.
  const holdsIds = (rel) => own.some(extensionIds(root, own, extId, rel).count);
  if (news.sorted.some((t) => holdsIds(t.store))) return 'unclear';
  const person = accountUuid(configDir, name);
  return !person || extensionIds(root, [person], extId).count(person) ? 'same' : 'likely';
}
function extensionMoved(configDir, name, b, extId) {
  return !!profileDirOf(b) && extensionSays(configDir, name, b, extId) === 'other';
}
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ANY_UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;
const PLACE = 6; // the end of the key and what stands between it and the id

// A switch that found no saved sign-in for the account it went to left the extension on the one before. On the way back
// to that one its live state is newer than the saved copy, and claude.ai renews the sign-in while it is used: the saved
// copy may be refused by now, and must not replace the live one. True when the mark says that the extension is still on
// `name`, the stores carry an id that only `name` has (an organization can be shared), and all that came in since the
// saved copy could be read and names nobody else. `jarAccount`: the account of the cookies ('' = not known).
function extensionStays(configDir, name, b, jarAccount, opts) {
  const extId = opts && opts.extId;
  const root = profileDirOf(b);
  if (!root || extensionOwner(configDir, b).account !== name) return false;
  const own = accountIds(configDir, name);
  const others = otherIds(configDir, name).ids;
  const live = extensionIds(root, own.concat(others), extId);
  if (live.unread || !own.some((id) => others.indexOf(id) === -1 && live.count(id))) return false;
  if (jarAccount && jarAccount !== name)
    if (accountIds(configDir, jarAccount).some((id) => own.indexOf(id) === -1 && live.count(id))) return false;
  return ['same', 'likely'].includes(extensionSays(configDir, name, b, extId));
}

// The saved copy shows whose it is and the profile no longer does: the extension was removed and installed again, or is
// on another account.
function lostItsSignIn(configDir, name, b, extId) {
  if (!profileDirOf(b)) return false;
  const own = accountIds(configDir, name);
  if (!own.some(extensionIds(snapshotDir(configDir, name, b.id), own, extId).count)) return false;
  const live = extensionIds(profileDirOf(b), own, extId);
  return !live.unread && !own.some(live.count);
}

// Do the profile and the copy hold the same files?
function sameStores(root, copy, extId) {
  return [extensionNews(root, copy, extId), extensionNews(copy, root, extId)].every(
    (news) => !news.unread && !news.sorted.length && !news.texts.length,
  );
}

function storeError(rel, e) {
  return rel + ' (' + ((e && e.code) || 'error') + ')';
}

// Save the extension's state under `name`. Returns { ok, reason?, detail?, stores?, kept? }; reason is
// no-extension-state | browser-running | other-account | signed-out | copy-failed.
// signed-out (automatic saves only): the saved copy names `name` and the profile does not any more; the copy stays.
// opts.auto: 'jar' = the caller only knows the cookies' account (refused when the extension is known to
// be on another one); 'refresh' = only when the extension is known to be on `name`. Without it the
// user named the account (`keyflip browser capture`).
// The copy that is there is deleted only when the user named the account or the profile's own data shows that it is the
// same sign-in, gone on. Else it stays beside the new one, `kept` says where (KNOWN, EARLIER).
// A copy whose note cannot be read is no reason to write over it: an automatic save does nothing then and says which
// file it is (copy-failed), and a capture by the user keeps that copy too.
// opts.aside: `name` is no account (ASIDE), opts.beside: leave the copy that is there and save into its EARLIER place.
function snapshotExtension(configDir, name, b, opts) {
  opts = opts || {};
  let stores = extensionStorePaths(b, opts.extId);
  if (!stores.length && !cutRestore(configDir, b, opts.extId)) return { ok: false, reason: 'no-extension-state' };
  if (isRunning(b, opts.run)) return { ok: false, reason: 'browser-running' };
  // An explicit capture takes the profile as it is now: the user says whose it is.
  if (opts.auto || opts.aside) {
    try {
      undoCutRestore(configDir, b, opts.extId);
    } catch (e) {
      return { ok: false, reason: 'copy-failed', detail: storeError('the state a cut restore left', e) };
    }
  }
  const owner = extensionOwner(configDir, b);
  stores = extensionStorePaths(b, opts.extId);
  if (!stores.length) return { ok: false, reason: 'no-extension-state' };
  if (opts.auto && owner.account !== name && (owner.known || opts.auto === 'refresh'))
    return { ok: false, reason: 'other-account' };
  // The cookies and the mark can both say `name` while the person has signed the extension in as somebody else.
  const says = opts.auto || opts.aside ? extensionSays(configDir, name, b, opts.extId) : 'same';
  if (opts.auto && says === 'other') return { ok: false, reason: 'other-account' };
  if (opts.auto && lostItsSignIn(configDir, name, b, opts.extId)) return { ok: false, reason: 'signed-out' };
  const dest = extensionSnapshotPath(configDir, name, b.id) + (opts.beside ? EARLIER : '');
  const root = profileDirOf(b);
  const tmp = dest + '.tmp-' + process.pid;
  const old = dest + '.old';
  let keep = null;
  let sure = true;
  let at = 'the profile';
  try {
    stores = extensionStoreCandidates(opts.extId).filter((rel) => hasDir(path.join(root, rel)));
    at = 'the copy saved before';
    const unread = unreadCopy(dest);
    if (unread && (opts.auto || opts.aside))
      return { ok: false, reason: 'copy-failed', detail: at + ' cannot be read, and it stays: ' + unread };
    clearCutSaves(dest);
    rmTree(tmp);
    if (!hasDir(dest) && hasDir(old)) fs.renameSync(old, dest); // the only saved copy, see snapshotDir()
    settleOld(dest);
    const had = extensionSnapshotInfo(configDir, name, b);
    // The copy that is there goes when it holds nothing else, or when what came since is the same sign-in.
    const goesOn = says === 'same' || (!!had && sameStores(root, dest, opts.extId));
    if (unread) keep = placeFor(dest);
    else if (had && !goesOn && !opts.beside) keep = had.sure ? KNOWN : EARLIER;
    if (opts.auto || opts.aside) sure = goesOn && (!had || had.sure);
    stores.forEach(function (rel) {
      at = rel;
      copyStore(path.join(root, rel), path.join(tmp, rel));
    });
    at = 'the snapshot folder';
    fs.chmodSync(tmp, 0o700);
    // Written last: a folder without it is an unfinished copy and is never restored.
    fs.writeFileSync(
      path.join(tmp, EXT_META),
      JSON.stringify(
        Object.assign(
          { at: opts.at || new Date().toISOString(), stores: stores, sure: sure },
          keep ? { keep: keep } : null,
        ),
      ) + '\n',
      { mode: 0o600 },
    );
    if (hasDir(dest)) fs.renameSync(dest, old);
    try {
      fs.renameSync(tmp, dest);
    } catch (e) {
      if (isDir(old)) fs.renameSync(old, dest);
      throw e;
    }
    at = 'the copy saved before';
    settleOld(dest);
    if (!opts.aside) setExtensionOwner(configDir, b, name);
    return Object.assign({ ok: true, stores: stores }, keep ? { kept: dest + keep } : null);
  } catch (e) {
    rmTree(tmp);
    return { ok: false, reason: 'copy-failed', detail: storeError(at, e) };
  }
}

// Put `name`'s saved extension state back into the profile. The snapshot is the WHOLE state: a store the
// profile has and the snapshot does not is taken away too, or the extension would start on a mix of two
// accounts. Everything is staged beside its target first, then renamed; any failure puts the profile's
// own folders back. Returns { ok, reason?, detail?, stores? }; reason is no-snapshot | unreadable | browser-running |
// failed. unreadable: there is a saved copy, and nobody can say what is in it.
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
    return { ok: false, reason: 'failed', detail: storeError('the state a cut restore left', e) };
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

// The name an extension sign-in is kept under when nobody knows whose it is. No account can have it.
const ASIDE = _capturekeep.ASIDE;

// Before the extension moves to `target`, with the browser closed: save what it holds under `jarAccount`, the saved
// account the cookies are on ('' = none), if nothing says that it is on another one. The mark alone names nobody
// here: after a switch that left the extension alone the person may have signed it in again. With the stores agreeing
// (extensionStays) it does, and the newest state goes to that account. What cannot be saved
// under a name is kept aside, one copy per browser, when `target` has a saved sign-in that would replace it.
// Returns { saved: name|null, aside: path|null, reason?, stays?, signedOut?, lost? }, or null when the profile has no
// such extension. stays: it is on `target` already and newer than the saved copy (extensionStays); leave it. signedOut:
// not saved, because it is not signed in as `jarAccount` any more. lost: the copy under `jarAccount` failed, and why.
function saveLeavingExtension(configDir, jarAccount, target, b, opts) {
  opts = opts || {};
  if (!extensionStorePaths(b, opts.extId).length && !cutRestore(configDir, b, opts.extId)) return null;
  if (isRunning(b, opts.run)) return { saved: null, aside: null, reason: 'browser-running' };
  // Also when nothing is saved below: the browser must not open on a half-restored profile.
  try {
    undoCutRestore(configDir, b, opts.extId);
  } catch (e) {
    return { saved: null, aside: null, reason: 'copy-failed', detail: storeError('the state a cut restore left', e) };
  }
  if (!extensionStorePaths(b, opts.extId).length) return null; // a cut restore into an empty profile was undone
  const save = (name, o) =>
    snapshotExtension(configDir, name, b, Object.assign({ run: opts.run, extId: opts.extId }, o));
  const kept = jarAccount ? save(jarAccount, { auto: 'jar' }) : null;
  if (kept && kept.ok) return { saved: jarAccount, aside: null };
  if (extensionStays(configDir, target, b, jarAccount, opts)) return { saved: null, aside: null, stays: true };
  const left = extensionOwner(configDir, b).account;
  let stay = null;
  if (left && left !== jarAccount && extensionStays(configDir, left, b, jarAccount, opts))
    stay = save(left, { auto: 'refresh' });
  if (stay && stay.ok) return { saved: left, aside: null };
  const why = {};
  if (kept && kept.reason === 'signed-out') why.signedOut = true;
  const failed = [stay, kept].find((x) => x && x.reason === 'copy-failed');
  if (failed) why.lost = failed.detail || failed.reason;
  if (!extensionSnapshotInfo(configDir, target, b)) return Object.assign({ saved: null, aside: null }, why);
  // Stores without any account id are most likely an extension that was installed again: they take no place of a copy
  // that may be the only one of somebody's sign-in.
  const live = extensionIds(profileDirOf(b), [], opts.extId);
  const beside = !!why.signedOut && !live.all().length && !!extensionSnapshotInfo(configDir, ASIDE, b);
  const r = save(ASIDE, { aside: true, beside: beside });
  const aside = r.ok ? extensionSnapshotPath(configDir, ASIDE, b.id) + (beside ? EARLIER : '') : null;
  return Object.assign({ saved: null, aside: aside, reason: r.reason }, why);
}

// `name` is removed: its saved cookies and extension sign-ins go, for every browser, with what a cut save left of them.
// An account name may hold `__` too, a browser id never does: the last `__` is where the name ends. A mark that names
// the account becomes "not known" instead of going away: the extension may still be signed in to it, and without a mark
// the next save would file that sign-in under the cookies' account. A sign-in kept aside (ASIDE) may be any account's,
// so it stays.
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
  names.forEach(function (n) {
    const p = path.join(dir, n);
    try {
      const m = /^(.+)__[A-Za-z0-9-]+\.(?:sql|meta\.json|ext(?:\.known|\.earlier)?(?:\.old|\.tmp-\d+)?)$/.exec(n);
      if (m && m[1] === name) return fs.rmSync(p, { recursive: true, force: true });
      if (m && m[1] === ASIDE)
        return stays.push({ path: p, why: 'an extension sign-in a switch replaced; it does not say whose it is' });
      if (!n.endsWith('.ext-owner.json')) return;
      const b = { id: n.slice(0, -'.ext-owner.json'.length) };
      const mark = readOwnerMark(configDir, b) || {};
      const cut = mark.restoring;
      if (mark.account === name) setExtensionOwner(configDir, b, null);
      else if (cut && cut.from && cut.from.account === name)
        setExtensionOwner(configDir, b, null, Object.assign({}, cut, { from: { known: true, account: null } }));
    } catch (e) {
      stays.push({ path: p, why: 'could not be removed (' + ((e && e.code) || 'error') + ')' });
    }
  });
  return stays;
}

// The extension half of putting a browser on `name`, with the browser closed. Returns the word the
// caller reports: restored | no-snapshot | failed, or null when this profile has no such extension. earlier: where the
// copies are that this one took the place of, when nothing had shown whose it was.
function switchExtension(configDir, name, b, opts) {
  const r = restoreExtension(configDir, name, b, opts);
  if (r.ok) {
    const info = extensionSnapshotInfo(configDir, name, b);
    const earlier = info && !info.sure ? earlierCopies(configDir, name, b.id) : [];
    return Object.assign({ extension: 'restored' }, earlier.length ? { earlier: earlier } : null);
  }
  const failed = r.reason === 'no-snapshot' ? null : { extension: 'failed', detail: r.detail || r.reason };
  if (failed && r.reason !== 'unreadable') return failed;
  if (cutRestore(configDir, b, opts && opts.extId) && !isRunning(b, opts && opts.run)) {
    try {
      undoCutRestore(configDir, b, opts && opts.extId);
    } catch (e) {
      return { extension: 'failed', detail: storeError('the state a cut restore left', e) };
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
