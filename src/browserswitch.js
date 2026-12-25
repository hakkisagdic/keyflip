// The BROWSER leg of a switch: put each browser's claude.ai session (which the Claude browser
// extension inherits) on the account being switched to, as part of `keyflip <account>` — not as a
// separate opt-in. "Switch to X" means every surface ends up on X; a surface that cannot move is
// skipped AND named, never silently left on the old account.
//
// Two things make this leg different from the CLI/app legs:
//   1. Chromium keeps cookies in memory and rewrites its Cookies DB on exit, so the browser has to be
//      CLOSED for a restore to stick. Closing a browser that does not restore its tabs on relaunch
//      throws the user's tabs away — so an open browser is only closed when it will bring them back
//      (Chromium's "Continue where you left off", `session.restore_on_startup === 1`) or when the user
//      asked for the browser explicitly (`--only browser` / `--browser`).
//   2. A saved session ages: claude.ai rotates it. So before the incoming account's snapshot is
//      written, the OUTGOING account's live session is re-snapshotted under that account — but only
//      when its org identifies a saved profile and it actually carries a sessionKey (a signed-out jar
//      must never overwrite a good capture).
//
// `decide()` is pure (the whole policy, tested without a browser); `align()` executes it with
// injectable deps.
import fs from 'fs';
import path from 'path';
import * as _browser from './browser.js';
import * as _capturekeep from './capturekeep.js';
import * as _chat from './chat.js';
import * as profiles from './profiles.js';
import { run as _run } from './exec.js';

// The Chromium profile directory that holds `Preferences`: on macOS `Cookies` sits directly in
// `<Profile>/Cookies`; on Windows Network Service puts it in `<Profile>/Network/Cookies`.
const profileDirOf = _browser.profileDirOf;

// Chromium reopens the previous session after a quit only with restore_on_startup === 1. Anything
// else (unset = the platform default, 4 = specific pages, 5 = new tab) loses the open tabs.
function restoresTabs(b, opts) {
  opts = opts || {};
  const read =
    opts.readFile ||
    function (p) {
      return fs.readFileSync(p, 'utf8');
    };
  try {
    const j = JSON.parse(read(path.join(profileDirOf(b), 'Preferences')));
    return !!(j && j.session && j.session.restore_on_startup === 1);
  } catch (e) {
    return false; // unknown → assume tabs would be lost (the safe answer)
  }
}

function signedIn(ck) {
  return !!(ck && ck.cookie && /(?:^|;\s*)sessionKey(?:V3)?=[^;\s]+/.test(ck.cookie));
}

const DEFAULT_VERIFY_TIMEOUT_MS = 5000;

async function verifySession(cookie, wantOrg, opts) {
  opts = opts || {};
  const res = await _chat.api('/api/organizations', cookie, {
    fetch: opts.fetch,
    timeoutMs: opts.timeoutMs || DEFAULT_VERIFY_TIMEOUT_MS,
    redirect: 'manual',
  });
  if (!Array.isArray(res)) {
    throw Object.assign(new Error('unexpected /api/organizations response'), { code: 'invalid-response' });
  }
  return res;
}

function classifyVerifyResult(res, err, wantOrg) {
  if (err) {
    const msg = String(err.message || '');
    if (
      err.status === 401 ||
      err.status === 403 ||
      err.code === 'login-redirect' ||
      /\b(401|403)\b/.test(msg) ||
      /\/login(?:[/?#]|$)/i.test(msg)
    ) {
      return { outcome: 'stale-session', reason: 'stale-session' };
    }
    if (
      err.name === 'TimeoutError' ||
      err.name === 'AbortError' ||
      err.code === 'ETIMEDOUT' ||
      /timeout|timed out|aborted/i.test(msg)
    ) {
      return { outcome: 'unverified', reason: 'timeout' };
    }
    if (typeof err.status === 'number') {
      return { outcome: 'unverified', reason: 'http-' + err.status };
    }
    if (err.code === 'invalid-response') {
      return { outcome: 'unverified', reason: 'invalid-response' };
    }
    return { outcome: 'unverified', reason: 'network-error' };
  }

  function checkOrgs(arr) {
    const uuids = arr
      .map(function (o) {
        return o && (typeof o === 'string' ? o : o.uuid);
      })
      .filter(Boolean);
    if (!uuids.length) return { outcome: 'stale-session', reason: 'stale-session' };
    if (wantOrg) {
      return uuids.indexOf(wantOrg) !== -1 ? { outcome: 'ok' } : { outcome: 'wrong-org', reason: 'wrong-org' };
    }
    return { outcome: 'ok' };
  }

  if (Array.isArray(res)) return checkOrgs(res);

  if (res && typeof res === 'object') {
    if (
      res.status === 401 ||
      res.status === 403 ||
      res.reason === 'stale-session' ||
      (typeof res.redirect === 'string' && /\/login(?:[/?#]|$)/.test(res.redirect))
    ) {
      return { outcome: 'stale-session', reason: 'stale-session' };
    }
    if (res.reason === 'wrong-org') return { outcome: 'wrong-org', reason: 'wrong-org' };
    if (res.outcome === 'unverified' || res.reason === 'timeout' || res.reason === 'network-error') {
      return { outcome: 'unverified', reason: res.reason || 'network-error' };
    }
    if (Array.isArray(res.orgs)) return checkOrgs(res.orgs);
    if (res.ok === true) {
      if (wantOrg && res.org && res.org !== wantOrg) return { outcome: 'wrong-org', reason: 'wrong-org' };
      return { outcome: 'ok' };
    }
    if (res.ok === false) {
      if (res.org && wantOrg && res.org !== wantOrg) return { outcome: 'wrong-org', reason: 'wrong-org' };
      return {
        outcome: 'unverified',
        reason: res.reason || (typeof res.status === 'number' ? 'http-' + res.status : 'verify-failed'),
      };
    }
    if (res.org) {
      if (wantOrg && res.org !== wantOrg) return { outcome: 'wrong-org', reason: 'wrong-org' };
      return { outcome: 'ok' };
    }
  }

  return { outcome: 'unverified', reason: 'verify-failed' };
}

async function runVerify(verifyFn, cookie, wantOrg, opts) {
  try {
    const res = await verifyFn(cookie, wantOrg, opts);
    return classifyVerifyResult(res, null, wantOrg);
  } catch (err) {
    return classifyVerifyResult(null, err, wantOrg);
  }
}

// The saved profile that owns a claude.ai org, or '' when none does.
function orgOwner(configDir, org) {
  if (!org) return '';
  let found = '';
  profiles.list(configDir).forEach(function (n) {
    if (found) return;
    const m = profiles.read(configDir, n);
    if (m && m.oauthAccount && m.oauthAccount.organizationUuid === org) found = n;
  });
  return found;
}

// The login a restore into this browser is about to replace is kept first: under its account when exactly one saved
// account has its organization, else as an unconfirmed copy. With the browser closed.
// -> { saved: account } | { aside: folder } | { lost: reason } (it could not be kept: do not replace it) | {} (none)
function keepLeavingLogin(ctx, ck, name, b, br, run) {
  if (ck && !signedIn(ck)) return {};
  const owners = !ck
    ? []
    : profiles.list(ctx.configDir).filter(function (n) {
        const m = profiles.read(ctx.configDir, n);
        return !!(ck.org && m && m.oauthAccount && m.oauthAccount.organizationUuid === ck.org);
      });
  if (owners.length === 1 && owners[0] === name) return {};
  try {
    if (owners.length === 1 && br.saveSession(ctx.configDir, owners[0], b, { run: run })) return { saved: owners[0] };
  } catch {
    /* a copy without its account is still a copy */
  }
  let sql = null;
  try {
    sql = br.snapshotClaudeCookies(b, { run: run });
  } catch {
    sql = null;
  }
  // Cookies that could not be read (no Keychain consent) still hold a login when they carry its row.
  if (!_capturekeep.hasSessionCookie(sql)) return ck ? { lost: 'its cookies could not be copied' } : {};
  try {
    const dir = _capturekeep.backupBrowserLogin(ctx, _capturekeep.ASIDE, b.id, sql);
    if (dir) return { aside: dir };
  } catch {
    /* said below */
  }
  return { lost: 'its copy could not be written' };
}

// What to do with ONE browser. s = { onTarget, hasSnapshot, running, restoresTabs, explicit }.
//   already — it is signed in as the target right now (nothing to write; its snapshot gets refreshed)
//   skip    — with a reason the caller prints verbatim-ish: no-snapshot | would-lose-tabs
//   sync    — restore the target's snapshot; quit:true when it has to be closed first
function decide(s) {
  s = s || {};
  if (s.onTarget) return { action: 'already' };
  if (!s.hasSnapshot) return { action: 'skip', reason: 'no-snapshot' };
  if (s.snapshotStale) return { action: 'skip', reason: s.staleReason || 'stale-session' };
  if (s.running && !s.restoresTabs && !s.explicit) return { action: 'skip', reason: 'would-lose-tabs' };
  return { action: 'sync', quit: !!s.running };
}

function canReadBrowserKeychain(ctx, opts) {
  if (ctx && ctx.platform !== 'darwin') return true;
  const env = (opts && opts.env) || process.env;
  return !!(
    (opts && (opts.readKeychain === true || opts.allowKeychainPrompt === true)) ||
    (ctx && ctx.allowKeychainPrompt === true) ||
    env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT === '1'
  );
}

// A caller that must not raise a Keychain window (opts.noKeychainPrompt) reads no cookies without consent.
function mayReadCookies(ctx, opts) {
  const hasFakeBrowser = !!(opts.browser && opts.browser !== _browser);
  return opts.noKeychainPrompt !== true || hasFakeBrowser || canReadBrowserKeychain(ctx, opts);
}

// Read ONE browser's state for `name` (read-only) and decide what the leg would do with it.
function inspect(ctx, name, b, wantOrg, br, opts) {
  let ck = null;
  if (mayReadCookies(ctx, opts)) {
    try {
      ck = br.readClaudeCookies(b, { unprotect: opts.dpapi || (ctx && ctx.dpapi), run: opts.run });
    } catch (e) {
      ck = null;
    }
  }
  const sql = br.loadSession(ctx.configDir, name, b);
  const readMeta = typeof br.readSessionMeta === 'function' ? br.readSessionMeta : _browser.readSessionMeta;
  const meta = sql ? readMeta(ctx.configDir, name, b) : null;
  const snapshotStale = !!(meta && meta.stale);
  const staleReason = snapshotStale && meta.reason === 'wrong-org' ? 'wrong-org' : 'stale-session';
  const running = !!br.isRunning(b, opts.run);
  const d = decide({
    onTarget: !!(wantOrg && ck && ck.org === wantOrg && signedIn(ck)),
    hasSnapshot: !!sql,
    snapshotStale: snapshotStale,
    staleReason: staleReason,
    running: running,
    restoresTabs: opts.restoresTabs ? opts.restoresTabs(b) : restoresTabs(b),
    explicit: !!opts.explicit,
  });
  return { ck: ck, sql: sql, running: running, d: d };
}

function targetOrg(ctx, name) {
  const meta = profiles.read(ctx.configDir, name) || {};
  return (meta.oauthAccount && meta.oauthAccount.organizationUuid) || null;
}

function isSupportedPlatform(br, platform) {
  return br && typeof br.supported === 'function'
    ? br.supported(platform)
    : platform === 'darwin' || platform === 'win32';
}

// The dry-run view of the leg: per browser, what align() WOULD do. Writes nothing, quits nothing.
// Returns [{ browser, action: 'already'|'skip'|'sync', reason?, quit?, extension? }]; extension: extensionOutlook().
function preview(ctx, name, opts) {
  opts = opts || {};
  const br = opts.browser || _browser;
  if (!isSupportedPlatform(br, ctx.platform) && !opts.anyPlatform) return [];
  const effOpts = opts.noKeychainPrompt === undefined ? Object.assign({}, opts, { noKeychainPrompt: true }) : opts;
  const wantOrg = targetOrg(ctx, name);
  const list = opts.installed || br.installed(ctx.home, { platform: ctx.platform, localAppData: ctx.localAppData });
  return list.map(function (b) {
    const s = inspect(ctx, name, b, wantOrg, br, effOpts);
    const ext = s.d.action === 'skip' ? null : extensionOutlook(ctx, name, b, br, s);
    return Object.assign({ browser: b.name }, s.d, ext ? { extension: ext } : null);
  });
}

// The extension's own data can say that somebody else signed in, whatever keyflip's mark says.
function movedOn(ctx, name, b, br) {
  return typeof br.extensionMoved === 'function' && br.extensionMoved(ctx.configDir, name, b);
}

// The cookies are on `name`. Is the extension not? 'other-account', 'signed-out' (its own data has no sign-in), or null.
// The person can have signed it in as `name` by hand: then its data says so, whatever the mark says.
function extensionOff(ctx, name, b, br) {
  if (typeof br.extensionStays === 'function' && br.extensionStays(ctx.configDir, name, b)) return null;
  const owner = br.extensionOwner(ctx.configDir, b).account;
  if ((owner && owner !== name) || movedOn(ctx, name, b, br)) return 'other-account';
  return typeof br.lostItsSignIn === 'function' && br.lostItsSignIn(ctx.configDir, name, b) ? 'signed-out' : null;
}

// What align() would do with the Claude extension of this browser, read from keyflip's own files: 'moves' (its saved
// sign-in comes back), 'no-snapshot' (it stays as it is, nothing is saved), 'other-account' or 'signed-out' (it is on
// another account, or on none, and stays so while the browser is open), 'unreadable' (there is a saved copy and nobody
// can say what is in it: it stays, and so does the extension), or null (nothing to say).
function extensionOutlook(ctx, name, b, br, s) {
  if (typeof br.extensionCopy !== 'function' || typeof br.extensionStorePaths !== 'function') return null;
  try {
    const present = br.extensionStorePaths(b).length > 0;
    const copy = br.extensionCopy(ctx.configDir, name, b);
    if (s.d.action === 'already') {
      const off = present ? extensionOff(ctx, name, b, br) : null;
      if (!off) return null;
      if (s.running && (copy.dir || off !== 'signed-out')) return off; // without a copy nothing would come back
    }
    if (copy.note) {
      return typeof br.extensionStays === 'function' && br.extensionStays(ctx.configDir, name, b) ? null : 'moves';
    }
    if (copy.unread) return 'unreadable';
    return present ? 'no-snapshot' : null;
  } catch {
    return null;
  }
}

// The extension part of the leg (FAB-648). Best-effort both ways: the extension never fails a switch.
function saveExtension(ctx, account, b, br, run) {
  if (typeof br.snapshotExtension !== 'function') return null;
  try {
    return br.snapshotExtension(ctx.configDir, account, b, { run: run, auto: 'jar' });
  } catch {
    return null;
  }
}
// Before another account comes in: what the extension holds is saved, or kept aside when nobody knows whose it is.
function saveLeavingExtension(ctx, jarAccount, name, b, br, run) {
  if (typeof br.saveLeavingExtension !== 'function') return null;
  try {
    return br.saveLeavingExtension(ctx.configDir, jarAccount, name, b, { run: run });
  } catch (e) {
    return { saved: null, aside: null, reason: (e && e.code) || 'error' };
  }
}
// `saved` is what saveLeavingExtension said. A sign-in that is replaced without having been saved under an account is
// reported (`unsaved`, and `aside` = where it is kept); one that could not be kept at all is not replaced. 'current': it
// is on `name` already and newer than the saved copy, so it stays.
function moveExtension(ctx, name, b, br, run, saved) {
  if (typeof br.switchExtension !== 'function') return null;
  if (saved && saved.stays)
    return Object.assign({ browser: b.name, extension: 'current' }, saved.lost ? { detail: saved.lost } : null);
  if (saved && saved.reason && !saved.saved && !saved.aside)
    return {
      browser: b.name,
      extension: 'failed',
      detail: 'the sign-in it holds could not be kept: ' + (saved.detail || saved.reason),
    };
  let r;
  try {
    r = br.switchExtension(ctx.configDir, name, b, { run: run, unkept: !saved || !(saved.saved || saved.aside) });
  } catch (e) {
    r = { extension: 'failed', detail: (e && e.code) || 'error' };
  }
  if (!r) return null;
  const lost = r.extension === 'restored' && saved && !saved.saved;
  const out = Object.assign({ browser: b.name }, r, lost ? { unsaved: true, aside: saved.aside } : null);
  if (lost && saved.signedOut) out.signedOut = true;
  // It stays, unsaved, and the person is about to be told to sign in over it.
  if ((lost || r.extension === 'no-snapshot') && saved && saved.lost) out.detail = saved.lost;
  return out;
}

// The cookies are on `name` already, the extension is known to be on another account, or on none any more: with the
// browser closed its saved sign-in comes back as in a switch, with the browser open that is said. Null when there is
// nothing to do or say.
function extensionBehind(ctx, name, b, br, run) {
  if (typeof br.extensionOwner !== 'function' || typeof br.extensionStorePaths !== 'function') return null;
  try {
    const off = br.extensionStorePaths(b).length ? extensionOff(ctx, name, b, br) : null;
    if (!off) return null;
    if (br.isRunning(b, run)) {
      // "Its saved sign-in comes back when the browser is closed" is said only where there is one.
      if (off === 'signed-out' && !br.extensionCopy(ctx.configDir, name, b).dir)
        return { browser: b.name, extension: 'no-snapshot' };
      return { browser: b.name, extension: off, detail: 'browser-running' };
    }
  } catch {
    return null;
  }
  return moveExtension(ctx, name, b, br, run, saveLeavingExtension(ctx, name, name, b, br, run));
}

// Execute the browser leg for `name`. Returns
//   { synced: [browserName], already: [browserName], skipped: [{ browser, reason }], preserved: [{ browser, account }], unverified: [{ browser, reason }],
//     asides: [{ browser, path }] (a replaced login of no saved account, kept as a copy),
//     extensions: [{ browser, extension: 'restored'|'current'|'no-snapshot'|'other-account'|'signed-out'|'not-saved'|'failed', detail?, unsaved?, signedOut?, aside? }] } (extensions: only profiles that have the extension)
async function align(ctx, name, opts) {
  opts = opts || {};
  const br = opts.browser || _browser;
  const run = opts.run || _run;
  const sleep =
    opts.sleep ||
    function (ms) {
      return new Promise(function (r) {
        setTimeout(r, ms);
      });
    };
  if (!isSupportedPlatform(br, ctx.platform) && !opts.anyPlatform) {
    return { synced: [], already: [], skipped: [], preserved: [] };
  }
  const out = { synced: [], already: [], skipped: [], preserved: [], asides: [], unverified: [], extensions: [] };
  const wantOrg = targetOrg(ctx, name);
  const list = opts.installed || br.installed(ctx.home, { platform: ctx.platform, localAppData: ctx.localAppData });
  // Several profiles of the SAME browser share one process: quit it once, restore every profile,
  // and reopen once at the end — otherwise profile #2 would quit the browser profile #1 reopened.
  const quitDone = {};
  const reopen = {};
  const restored = [];
  for (let i = 0; i < list.length; i++) {
    const b = list[i];
    const s = inspect(ctx, name, b, wantOrg, br, opts);
    const ck = s.ck;
    const sql = s.sql;
    const d = s.d;
    if (d.action === 'already') {
      // It IS this account and signed in: keep its saved snapshot as fresh as the live one.
      try {
        br.saveSession(ctx.configDir, name, b, { run: run });
      } catch (e) {
        /* best-effort */
      }
      const kept = saveExtension(ctx, name, b, br, run); // refused by itself while the browser is open
      if (!(kept && kept.ok)) {
        const failed = kept && (kept.reason === 'copy-failed' || kept.reason === 'unclear');
        const ext =
          extensionBehind(ctx, name, b, br, run) ||
          (failed ? { browser: b.name, extension: 'not-saved', detail: kept.detail } : null);
        if (ext) out.extensions.push(ext);
      }
      out.already.push(b.name);
      continue;
    }
    if (d.action === 'skip') {
      out.skipped.push({ browser: b.name, reason: d.reason });
      continue;
    }
    if (d.quit) {
      reopen[b.proc] = b;
      if (!quitDone[b.proc]) {
        quitDone[b.proc] = true;
        br.quit(b, run);
        for (let t = 0; t < 40 && br.isRunning(b, run); t++) await sleep(250);
      }
      if (br.isRunning(b, run)) {
        // Never write the Cookies DB of a browser that is still running — it would be overwritten
        // on exit at best and corrupted at worst.
        out.skipped.push({ browser: b.name, reason: 'did-not-quit' });
        continue;
      }
    }
    // Re-snapshot the account this browser is LEAVING (after the quit, so the jar is flushed).
    const outgoing = ck && signedIn(ck) ? orgOwner(ctx.configDir, ck.org) : '';
    const kept = keepLeavingLogin(ctx, ck, name, b, br, run);
    if (kept.lost) {
      out.skipped.push({ browser: b.name, reason: 'outgoing-unsaved', detail: kept.lost });
      continue;
    }
    if (kept.saved) out.preserved.push({ browser: b.name, account: kept.saved });
    if (kept.aside) out.asides.push({ browser: b.name, path: kept.aside });
    const extSaved = saveLeavingExtension(ctx, outgoing, name, b, br, run);
    const r = br.restoreClaudeCookies(b, sql, { force: true, run: run });
    if (r && r.ok) {
      restored.push(b);
      const ext = moveExtension(ctx, name, b, br, run, extSaved);
      if (ext) out.extensions.push(ext);
    } else out.skipped.push({ browser: b.name, reason: 'restore-failed' });
  }
  Object.keys(reopen).forEach(function (proc) {
    const b = reopen[proc];
    if (br && typeof br.reopen === 'function') br.reopen(b, run);
    else if (ctx.platform === 'win32') run('cmd', ['/c', 'start', '', proc]);
    else run('open', ['-a', proc]);
  });
  const shouldVerify =
    opts.verify !== false &&
    (typeof opts.verify === 'function' ||
      opts.verify === true ||
      typeof opts.fetch === 'function' ||
      process.env.KEYFLIP_TEST_OFFLINE !== '1');
  if (!shouldVerify) {
    restored.forEach(function (b) {
      out.synced.push(b.name);
    });
    return out;
  }
  const verifyFn = typeof opts.verify === 'function' ? opts.verify : verifySession;
  const markStale = typeof br.markSessionStale === 'function' ? br.markSessionStale : _browser.markSessionStale;
  for (let i = 0; i < restored.length; i++) {
    const b = restored[i];
    let afterCk = null;
    if (mayReadCookies(ctx, opts)) {
      try {
        afterCk = br.readClaudeCookies(b, { unprotect: opts.dpapi || (ctx && ctx.dpapi), run: run });
      } catch {
        afterCk = null;
      }
    }
    if (!afterCk || !afterCk.cookie) {
      out.unverified.push({ browser: b.name, reason: 'cookies-unreadable' });
      continue;
    }
    if (!signedIn(afterCk)) {
      out.skipped.push({ browser: b.name, reason: 'stale-session' });
      markStale(ctx.configDir, name, b, 'stale-session');
      continue;
    }
    const verdict = await runVerify(verifyFn, afterCk.cookie, wantOrg, {
      browser: b,
      fetch: opts.fetch,
      timeoutMs: opts.timeoutMs || DEFAULT_VERIFY_TIMEOUT_MS,
    });
    if (verdict.outcome === 'ok') {
      out.synced.push(b.name);
    } else if (verdict.outcome === 'stale-session' || verdict.outcome === 'wrong-org') {
      out.skipped.push({ browser: b.name, reason: verdict.outcome });
      markStale(ctx.configDir, name, b, verdict.outcome);
    } else {
      out.unverified.push({ browser: b.name, reason: verdict.reason || 'network-error' });
    }
  }
  return out;
}

function skippedBrowserRow(b) {
  return {
    id: b.id,
    name: b.name,
    signedIn: null,
    org: null,
    account: null,
    email: null,
    label: 'unknown (keychain skipped)',
    verified: null,
    rotated: false,
    note: 'not rotated',
    keychainSkipped: true,
  };
}

// §11: Read-only browser surface status. Shows Chrome's (and other installed browsers') claude.ai
// account and explicitly marks it "not rotated" (no automatic rotation, never on the gateway).
function status(ctx, opts) {
  opts = opts || {};
  const br = opts.browser || _browser;
  if (!isSupportedPlatform(br, ctx.platform) && !opts.anyPlatform) {
    const unsupported = {
      supported: false,
      rotated: false,
      note: 'not rotated',
      gateway: 'not on the gateway (cannot use it)',
      chrome: null,
      browsers: [],
      summary: 'Chrome: not rotated',
    };
    return opts.verify ? Promise.resolve(unsupported) : unsupported;
  }
  const list = opts.installed || br.installed(ctx.home, { platform: ctx.platform, localAppData: ctx.localAppData });
  const hasFakeBrowser = !!(opts.browser && opts.browser !== _browser);
  const allowRead = canReadBrowserKeychain(ctx, opts) || (hasFakeBrowser && opts.noKeychainPrompt !== true);
  const cookiesByRow = [];
  const rows = list.map(function (b) {
    if (!allowRead) {
      cookiesByRow.push(null);
      return skippedBrowserRow(b);
    }
    let ck = null;
    let unread = false; // no key, no readable jar: not the same as a jar without a login
    try {
      ck = br.readClaudeCookies(b, {
        unprotect: opts.dpapi || (ctx && ctx.dpapi),
        run: opts.run,
        onUnread: function () {
          unread = true;
        },
      });
    } catch {
      ck = null;
      unread = true;
    }
    cookiesByRow.push(ck);
    const isSigned = unread ? null : signedIn(ck);
    const org = isSigned && ck && ck.org ? ck.org : null;
    const acct = isSigned && org ? orgOwner(ctx.configDir, org) || null : null;
    const email = acct ? profiles.email(ctx.configDir, acct) || null : null;
    const label = acct
      ? email || acct
      : isSigned
        ? org
          ? org.slice(0, 8) + '…'
          : 'signed in'
        : unread
          ? 'unknown (could not be read)'
          : 'not signed in';
    return {
      id: b.id,
      name: b.name,
      signedIn: isSigned,
      org: org,
      account: acct,
      email: email,
      label: label,
      verified: null,
      rotated: false,
      note: 'not rotated',
    };
  });
  function finish() {
    const chrome =
      rows.find(function (r) {
        return r.id === 'chrome' || /^chrome/i.test(r.id);
      }) ||
      rows[0] ||
      null;
    return {
      supported: true,
      rotated: false,
      note: 'not rotated',
      gateway: 'not on the gateway (cannot use it)',
      chrome: chrome,
      browsers: rows,
      summary: chrome ? chrome.name + ': ' + chrome.label + ' (not rotated)' : 'Chrome: not rotated',
    };
  }
  if (!opts.verify) return finish();
  const verifyFn =
    typeof opts.verify === 'function'
      ? opts.verify
      : typeof opts.fetch === 'function' || process.env.KEYFLIP_TEST_OFFLINE !== '1'
        ? verifySession
        : null;
  if (!verifyFn) return Promise.resolve(finish());
  return (async function () {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const ck = cookiesByRow[i];
      if (!row.signedIn || !ck || !ck.cookie) {
        row.verified = null;
        continue;
      }
      const verdict = await runVerify(verifyFn, ck.cookie, row.org, {
        browser: list[i],
        fetch: opts.fetch,
        timeoutMs: opts.timeoutMs || DEFAULT_VERIFY_TIMEOUT_MS,
      });
      if (verdict.outcome === 'ok') row.verified = true;
      else if (verdict.outcome === 'stale-session' || verdict.outcome === 'wrong-org') row.verified = false;
      else row.verified = null;
    }
    return finish();
  })();
}

export {
  align,
  keepLeavingLogin,
  saveLeavingExtension,
  moveExtension,
  preview,
  status,
  decide,
  restoresTabs,
  profileDirOf,
  signedIn,
  orgOwner,
  verifySession,
  classifyVerifyResult,
};
