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
// the returned backup path. opts.configDir: where undoCutRestore() finds its note.
function clearClaudeCookies(b, opts) {
  opts = opts || {};
  const runner = opts.run || run;
  if (!opts.force && isRunning(b, runner)) return { ok: false, reason: 'browser-running' };
  const cut = opts.configDir ? undoCutRestore(opts.configDir, b, runner) : null;
  if (cut) return { ok: false, reason: 'extension-aside', detail: cut };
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

const isGone = (e) => !!e && (e.code === 'ENOENT' || e.code === 'ENOTDIR');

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

// ---- the Claude in Chrome extension (FAB-648) --------------------------------------------------------
//
// It signs in by itself from the browser's claude.ai session, so the cookies are all that a switch moves. Nothing here
// opens, prints or returns a file's content: results carry folder names (relative to the profile) and error codes only.
const EXTENSION_ID = 'fcoeoabgfenejglbffodgkkbkcdhcgfn';

// The folders that hold the extension's data, relative to the profile. IndexedDB keeps large values in a `.blob` folder
// beside its LevelDB, and one without the other is a broken database: they stay together.
const EXTENSION_STORES = [
  ['Local Extension Settings/' + EXTENSION_ID],
  ['Sync Extension Settings/' + EXTENSION_ID],
  [
    'IndexedDB/chrome-extension_' + EXTENSION_ID + '_0.indexeddb.leveldb',
    'IndexedDB/chrome-extension_' + EXTENSION_ID + '_0.indexeddb.blob',
  ],
];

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

function hasClaudeExtension(b) {
  const root = profileDirOf(b);
  return !!root && EXTENSION_STORES.flat().some((rel) => isDir(path.join(root, rel)));
}

function rmTree(p) {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch {
    /* best-effort: a leftover is cleared by the next run */
  }
}

// An older keyflip put a saved copy of these folders into the profile at a switch, and kept a note about it per browser:
//   { account: X } → the last one was finished; what is still under the backup name is of the account before it
//   { account: null, restoring: { from, absent, stores } } → it was cut (a crash, a power loss). from: whose data it was
//     before; absent: the folders that the profile did not have; stores: the ones that were to come in
// The note was written when the new folders were complete under `.keyflip-new`, before the first one got its place.
const BAK = '.keyflip-bak';
const NEW = '.keyflip-new';
function restoreNotePath(configDir, browserId) {
  return path.join(configDir, 'browser-sessions', browserId + '.ext-owner.json');
}
// -> { note, time }; time: when it was written. Throws when it is there and cannot be read. A damaged one says nothing.
function readRestoreNote(configDir, browserId) {
  const p = restoreNotePath(configDir, browserId);
  let text = '';
  let time = 0;
  try {
    text = fs.readFileSync(p, 'utf8');
    time = fs.statSync(p).mtimeMs;
  } catch (e) {
    if (!isGone(e)) throw e;
  }
  let note = null;
  try {
    note = JSON.parse(text);
  } catch {
    /* none, or damaged */
  }
  return { note: note && typeof note === 'object' ? note : {}, time: time };
}

function writtenSince(dir, time) {
  return fs.readdirSync(dir, { withFileTypes: true }).some(function (e) {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? writtenSince(p, time) : fs.lstatSync(p).mtimeMs > time;
  });
}

// Undo such a cut restore, with the browser closed, before anything else is done with the profile: the person's own
// folders lie under the backup name and go back to their place. Only when nothing has been written in that place since:
// there is nothing in it, or the copy that the restore itself put there. Else both stay as they are.
// -> null (done, or nothing to do), or a sentence that says what could not be put back.
function undoCutRestore(configDir, b, runner) {
  const root = profileDirOf(b);
  if (!root) return null;
  const at = (rel, end) => path.join(root, rel) + (end || '');
  const all = EXTENSION_STORES.flat();
  let what = 'the note about it';
  try {
    const { note, time } = readRestoreNote(configDir, b.id);
    const cut = note.restoring;
    if (!cut && !all.some((rel) => isDir(at(rel, BAK)) || isDir(at(rel, NEW)))) return null;
    if (isRunning(b, runner)) return null;
    const lists = (names, rel) => Array.isArray(names) && names.includes(rel);
    // An older keyflip that removed the account wrote the note again, without the name: its time then says nothing.
    const timed = !!cut && !(cut.from && cut.from.known && !cut.from.account);
    const isTheCopy = function (rel) {
      if (!timed || (cut.stores && !lists(cut.stores, rel)) || isDir(at(rel, NEW))) return false;
      return !writtenSince(at(rel), cut.at || time);
    };
    EXTENSION_STORES.forEach(function (together) {
      const moved = together.filter((rel) => isDir(at(rel, BAK)) || (cut && lists(cut.absent, rel) && isDir(at(rel))));
      if (!moved.length) return;
      if (note.account) return moved.forEach((rel) => rmTree(at(rel, BAK)));
      what = moved[0];
      if (moved.some((rel) => isDir(at(rel)) && !isTheCopy(rel))) return;
      moved.forEach(function (rel) {
        what = rel;
        fs.rmSync(at(rel), { recursive: true, force: true });
        if (isDir(at(rel, BAK))) fs.renameSync(at(rel, BAK), at(rel));
      });
    });
    what = 'the note about it';
    if (cut) fs.rmSync(restoreNotePath(configDir, b.id), { force: true });
    // Last: until the note is gone they say how far the restore had come.
    all.forEach((rel) => rmTree(at(rel, NEW)));
    return null;
  } catch (e) {
    return (
      "the Claude extension's own data, which an interrupted switch of an older keyflip put aside, could not be put back: " +
      what +
      ' (' +
      ((e && e.code) || 'error') +
      ')'
    );
  }
}

// The account that a note names is removed: the note goes. One about a cut restore is still needed, and loses the name.
function forgetInNote(configDir, browserId, name) {
  const { note, time } = readRestoreNote(configDir, browserId);
  const p = restoreNotePath(configDir, browserId);
  const cut = note.restoring;
  if (note.account === name) fs.rmSync(p, { force: true });
  else if (cut && cut.from && cut.from.account === name) {
    const left = { absent: cut.absent, stores: cut.stores, at: cut.at || time };
    atomicWrite(p, JSON.stringify({ account: null, restoring: left }) + '\n', 0o600);
  }
}

// `name` is removed: its saved cookies go, for every browser, and the copies of the extension's data that an older
// keyflip saved, with what a cut save left of them: they hold sign-ins. An account name may hold `__` too, a browser id
// never does: the last `__` is where the name ends. A copy of nobody known (ASIDE) may be any account's, so it stays.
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
      const m = /^(.+)__[A-Za-z0-9-]+\.(?:sql|meta\.json|ext(?:\.old|\.tmp-\d+)?)$/.exec(n);
      if (m && m[1] === name) return fs.rmSync(p, { recursive: true, force: true });
      if (m && m[1] === _capturekeep.ASIDE)
        return stays.push({ path: p, why: 'an extension sign-in a switch replaced; it does not say whose it is' });
      if (n.endsWith('.ext-owner.json')) forgetInNote(configDir, n.slice(0, -'.ext-owner.json'.length), name);
    } catch (e) {
      stays.push({ path: p, why: 'could not be removed (' + ((e && e.code) || 'error') + ')' });
    }
  });
  return stays;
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
  profileDirOf,
  hasClaudeExtension,
  undoCutRestore,
  forgetAccount,
};
