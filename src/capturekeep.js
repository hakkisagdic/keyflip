// @ts-check
// Never lose a good login.
//
// A capture is the saved copy of one account's sign-in on one surface:
//   app     — the desktop app's token cache (<configDir>/app/<acct>.json) + its session Cookies DB
//             (<configDir>/app/<acct>.cookies). The sessionKey cookie IS the login.
//   cli     — the Claude Code OAuth credential in the credential store (ctx.store, profile <acct>).
//   browser — the claude.ai cookie rows saved per browser (<configDir>/browser-sessions/<acct>__<id>.sql).
//
// Three rules live here, so every capture path follows the same ones:
//   1. A capture that cannot authenticate never replaces one that can (desktop: no sessionKey;
//      OAuth: no refresh token and not a one-year token).
//   2. Before any overwrite, the previous capture is copied into a dated backup:
//      <configDir>/capture-backups/<acct>/<surface>/<stamp>/ — the last KEEP per account and surface.
//   3. `keyflip restore-capture <acct> --surface app|cli|browser [--from <date>]` puts one back.
//
// Backups hold credentials: files are 0600 under a 0700 tree, and the tree is excluded from the
// versioned state repo (vcs.js). Nothing here prints or logs a value.
import fs from 'fs';
import path from 'path';
import * as backuprotate from './backuprotate.js';
import * as loginwrite from './loginwrite.js';
import * as savedlogin from './savedlogin.js';
import { isMissing, unreadable } from './readfault.js';

const KEEP = 3;
const SURFACES = ['app', 'cli', 'browser'];
const SESSION_MARKERS = ['sessionKey'];
const UNCONFIRMED = 'unconfirmed.txt';
// The slot of the browser logins a switch replaced without knowing whose they are. No account can have this
// name.
const ASIDE = '.replaced';

function safeSegment(s) {
  return String(s == null ? '' : s).replace(/[^A-Za-z0-9._-]/g, '_') || '_';
}

function rootDir(ctx) {
  return path.join(ctx.configDir, 'capture-backups');
}

function surfaceDir(ctx, account, surface) {
  return path.join(rootDir(ctx), safeSegment(account), safeSegment(surface));
}

function nowIso(ctx) {
  try {
    const v = ctx && typeof ctx.now === 'function' ? ctx.now() : null;
    if (v) return new Date(v).toISOString();
  } catch (e) {
    /* fall through */
  }
  return new Date().toISOString();
}

// 2026-12-01T14:39:00.123Z -> 2026-12-01T14-39-00-123Z: sortable, and a date prefix (`--from
// 2026-12-01`) matches it directly.
function stampOf(iso) {
  return String(iso).replace(/[:.]/g, '-');
}

function mkdirPrivate(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

// Does a cookie DB, a cookie-row dump or any buffer carry the claude.ai login cookie? Cookie NAMES
// are plaintext in Chromium's DB and in the INSERT dump, so a name scan is reliable (the same test
// appauth.cookiesLookLoggedIn uses). Never reads a value.
function hasSessionCookie(data) {
  if (data == null) return false;
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
  return SESSION_MARKERS.some(function (m) {
    return buf.includes(m);
  });
}

function parseOauth(blob) {
  if (!blob || typeof blob !== 'string') return null;
  try {
    const d = JSON.parse(blob);
    return d && d.claudeAiOauth && typeof d.claudeAiOauth === 'object' ? d.claudeAiOauth : null;
  } catch (e) {
    return null;
  }
}

// Can this CLI credential keep authenticating without a human? A refresh token, or a one-year
// inference token (`claude setup-token` shape: no refresh token, inference-only scope).
function cliCanRenew(blob) {
  const o = parseOauth(blob);
  if (!o || typeof o.accessToken !== 'string' || !o.accessToken) return false;
  if (typeof o.refreshToken === 'string' && o.refreshToken.length > 0) return true;
  const scopes = Array.isArray(o.scopes) ? o.scopes : [];
  return scopes.indexOf('user:inference') !== -1 && scopes.indexOf('user:profile') === -1;
}

// Rule 1 for the CLI: refuse only when it would REPLACE a renewable capture with one that is not.
// A first capture is never refused (there is no good login to lose).
function cliVerdict(prevBlob, nextBlob) {
  if (!nextBlob) return { ok: false, reason: 'no credential to save' };
  if (prevBlob && cliCanRenew(prevBlob) && !cliCanRenew(nextBlob))
    return {
      ok: false,
      reason: 'the new CLI login has no refresh token (and is not a one-year token); kept the saved one',
    };
  return { ok: true };
}

// Write one backup set. `files` maps a file name to its content (Buffer|string) or to
// { from: <path> } to copy. Prunes the account+surface folder to the last KEEP sets.
// opts.whole: a set that lacks one of its files would say something else than it should, so it is all or nothing:
// the first file that cannot be written ends it, and the ones after it are not written.
function backup(ctx, account, surface, files, opts) {
  const whole = !!(opts && opts.whole);
  const names = Object.keys(files || {});
  if (!names.length) return null;
  const base = surfaceDir(ctx, account, surface);
  let dir = path.join(base, stampOf(nowIso(ctx)));
  // Two captures in the same millisecond (or a frozen test clock) must not share one folder.
  for (let n = 2; fs.existsSync(dir); n++) dir = path.join(base, stampOf(nowIso(ctx)) + '-' + n);
  mkdirPrivate(dir);
  let wrote = 0;
  names.every(function (name) {
    const v = files[name];
    const dest = path.join(dir, safeSegment(name));
    try {
      if (v && typeof v === 'object' && !Buffer.isBuffer(v) && v.from) {
        if (!fs.existsSync(v.from)) return !whole;
        fs.copyFileSync(v.from, dest);
      } else if (v != null) {
        fs.writeFileSync(dest, v, { mode: 0o600 });
      } else return !whole;
      fs.chmodSync(dest, 0o600);
      wrote++;
      return true;
    } catch (e) {
      // One unreadable file must not block the rest; a half-written one is not a copy.
      try {
        fs.rmSync(dest, { force: true });
      } catch {
        /* ignore */
      }
      return !whole;
    }
  });
  if (!wrote || (whole && wrote < names.length)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      /* ignore */
    }
    return null;
  }
  prune(ctx, account, surface);
  return dir;
}

function listStamps(ctx, account, surface) {
  try {
    return fs
      .readdirSync(surfaceDir(ctx, account, surface), { withFileTypes: true })
      .filter(function (e) {
        return e.isDirectory();
      })
      .map(function (e) {
        return e.name;
      })
      .sort();
  } catch (e) {
    if (!isMissing(e)) throw unreadable('the login backups', surfaceDir(ctx, account, surface), e);
    return [];
  }
}

// Does this set hold a login? A run that was cut leaves an empty folder, or one with the mark alone. -> its files, null
// when it cannot be read.
function filesOfSet(dir) {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return null;
  }
}
const isEmptySet = (files) => !!files && files.every((f) => f === UNCONFIRMED);

function prune(ctx, account, surface, keep, opts) {
  const base = surfaceDir(ctx, account, surface);
  const entries = backuprotate.collectEntries(base, function (name, dirent) {
    // An empty set takes no place from a real one.
    return dirent.isDirectory() && !isEmptySet(filesOfSet(path.join(base, name)));
  });
  const rotateOpts = Object.assign({}, opts || {});
  if (keep !== undefined) rotateOpts.keep = keep;
  return backuprotate.rotate(ctx, entries, rotateOpts);
}

// Newest first: [{ stamp, dir, files: [names], unreadable? }]. Never returns a content.
function list(ctx, account, surface) {
  const surfaces = surface ? [surface] : SURFACES;
  const out = [];
  surfaces.forEach(function (s) {
    listStamps(ctx, account, s)
      .reverse()
      .forEach(function (stamp) {
        const dir = path.join(surfaceDir(ctx, account, s), stamp);
        const files = filesOfSet(dir);
        if (isEmptySet(files)) return;
        const row = { surface: s, stamp: stamp, dir: dir, files: files || [] };
        out.push(files ? row : Object.assign(row, { unreadable: true }));
      });
  });
  return out;
}

// The backup to restore: the newest, or the newest whose stamp starts with `from` (a date such as
// 2026-12-01, or a longer stamp prefix). `from` is matched on the normalised stamp form.
function pick(ctx, account, surface, from) {
  const all = list(ctx, account, surface);
  if (!from)
    return (
      all.find(function (b) {
        return !b.unreadable && b.files.indexOf(UNCONFIRMED) === -1;
      }) || null
    );
  const want = stampOf(String(from));
  for (let i = 0; i < all.length; i++) if (all[i].stamp.indexOf(want) === 0) return all[i];
  return null;
}

// ---- per-surface capture files -------------------------------------------------------------------

function appFiles(ctx, account) {
  const dir = path.join(ctx.configDir, 'app');
  return { 'app.json': path.join(dir, account + '.json'), cookies: path.join(dir, account + '.cookies') };
}

function browserFile(ctx, account, browserId) {
  return path.join(ctx.configDir, 'browser-sessions', account + '__' + browserId + '.sql');
}

// `account` is removed: its desktop capture (with what a cut save left of it) and its dated backups go. A backup marked
// as not confirmed may be the only copy of another account's login, so it stays. So do the logins kept aside.
// -> what stays: [{ path, why }]
function forgetAccount(ctx, account) {
  const stays = [];
  const failed = (p, verb, e) => {
    if (!isMissing(e)) stays.push({ path: p, why: 'could not be ' + verb + ' (' + ((e && e.code) || 'error') + ')' });
  };
  const remove = function (p) {
    try {
      fs.rmSync(p, { recursive: true, force: true });
    } catch (e) {
      failed(p, 'removed', e);
    }
  };
  const app = path.join(ctx.configDir, 'app');
  try {
    fs.readdirSync(app).forEach(function (n) {
      if (n.indexOf(account + '.') !== 0) return;
      if (/^(?:json|cookies)(?:\.new-\d+|\.tmp-\d+-\d+)?$/.test(n.slice(account.length + 1))) remove(path.join(app, n));
    });
  } catch (e) {
    failed(app, 'read', e);
  }
  // A name that is no valid account name (a copied `work 2.json`) has no folder of its own: it maps to another account's.
  if (safeSegment(account) !== account) return stays;
  SURFACES.forEach(function (s) {
    const base = surfaceDir(ctx, account, s);
    try {
      fs.readdirSync(base).forEach(function (stamp) {
        const dir = path.join(base, stamp);
        const files = filesOfSet(dir);
        if (!files) stays.push({ path: dir, why: 'could not be read' });
        else if (files.indexOf(UNCONFIRMED) === -1 || isEmptySet(files)) remove(dir);
        else stays.push({ path: dir, why: "a login that may be another account's" });
      });
    } catch (e) {
      failed(base, 'read', e);
    }
  });
  const dropIfEmpty = function (d) {
    try {
      fs.rmdirSync(d);
    } catch {
      /* not there, or something stays in it */
    }
  };
  SURFACES.map((s) => surfaceDir(ctx, account, s))
    .concat(path.join(rootDir(ctx), safeSegment(account)))
    .forEach(dropIfEmpty);
  const kept = savedlogin.remove(
    ctx,
    { account: account, kind: 'app', parts: appFiles(ctx, account) },
    { person: true },
  );
  if (kept.stays) stays.push(...kept.stays);
  else stays.push({ path: savedlogin.keptDir(ctx, account, 'app'), why: kept.detail || 'could not be removed' });
  const aside = surfaceDir(ctx, ASIDE, 'browser');
  try {
    const n = list(ctx, ASIDE, 'browser').length;
    if (n) stays.push({ path: aside, why: n + ' browser login(s) a switch replaced; they do not say whose they are' });
  } catch (e) {
    failed(aside, 'read', e.cause || e);
  }
  return stays;
}

// Back up the current desktop capture of `account` (both halves), if there is one.
function backupApp(ctx, account) {
  const f = appFiles(ctx, account);
  if (!fs.existsSync(f['app.json']) && !fs.existsSync(f.cookies)) return null;
  return backup(ctx, account, 'app', { 'app.json': { from: f['app.json'] }, cookies: { from: f.cookies } });
}

function backupBrowser(ctx, account, browserId) {
  const p = browserFile(ctx, account, browserId);
  if (!fs.existsSync(p)) return null;
  const files = {};
  files[browserId + '.sql'] = { from: p };
  return backup(ctx, account, 'browser', files);
}

// A browser login of no known account, before another one takes its place. `sql`: its cookie rows.
function backupBrowserLogin(ctx, slot, browserId, sql) {
  const files = {};
  files[UNCONFIRMED] = 'It is not known which account this login belongs to.\n';
  files[browserId + '.sql'] = sql;
  return backup(ctx, slot, 'browser', files, { whole: true });
}

// opts.unconfirmed: it is not known whose login this is; such a set is restored only when --from names it.
function backupCli(ctx, account, blob, opts) {
  if (!blob) return null;
  if (!opts || !opts.unconfirmed) return backup(ctx, account, 'cli', { 'cli.json': blob });
  // The mark goes first: a run cut in between leaves a mark without a login, never a login without its mark.
  const files = {};
  files[UNCONFIRMED] = 'It is not known that this login belongs to the account.\n';
  files['cli.json'] = blob;
  return backup(ctx, account, 'cli', files, { whole: true });
}

// A login that is not known to belong to `account`, kept once: a set that already holds it is used again.
// -> { dir, isNew }; dir is null when it could not be written.
function keepUnconfirmed(ctx, account, blob) {
  const had = setWith(ctx, account, blob);
  if (had) return { dir: had.dir, isNew: false };
  return { dir: backupCli(ctx, account, blob, { unconfirmed: true }), isNew: true };
}

function holdsCli(b, blob) {
  try {
    return fs.readFileSync(path.join(b.dir, 'cli.json'), 'utf8') === blob;
  } catch {
    return false;
  }
}

// The backup of `account` that holds this CLI login, or undefined.
function setWith(ctx, account, blob) {
  return list(ctx, account, 'cli').find((b) => holdsCli(b, blob));
}

// Is `blob` what a plain `restore-capture` would put back now? -> the folder, or null. An older set is not enough: the
// login that was replaced last is the one to offer.
function newestIs(ctx, account, blob) {
  const b = pick(ctx, account, 'cli');
  return b && holdsCli(b, blob) ? b.dir : null;
}

// Save a CLI credential under rule 1 + 2: refuse a downgrade, back up a different previous blob,
// then write (loginwrite.js). Returns { ok, saved, refused?, why?, reason?, backup? }. Never throws for a refusal.
// why: 'no-renew', 'unreadable' (what is saved now may be the better one) or 'no-backup' (it could not be copied).
function saveCli(ctx, account, blob) {
  try {
    const r = loginwrite.writeSaved(ctx, account, blob, { check: (prev) => cliVerdict(prev, blob) });
    return { ok: true, saved: true, backup: r.backup };
  } catch (e) {
    if (!e || e.code !== 'EKEEPLOGIN') throw e;
    return { ok: false, saved: false, refused: true, why: e.why, reason: e.message };
  }
}

// ---- restore -------------------------------------------------------------------------------------

// Copy the files a restore is about to replace, all of them or none. A path that cannot be looked at counts as there.
// -> why they could not be copied, or null
function keepFiles(ctx, account, surface, files) {
  const there = {};
  Object.keys(files).forEach(function (name) {
    try {
      fs.lstatSync(files[name]);
    } catch (e) {
      if (isMissing(e)) return;
    }
    there[name] = { from: files[name] };
  });
  if (!Object.keys(there).length) return null;
  let code = '';
  try {
    if (backup(ctx, account, surface, there, { whole: true })) return null;
  } catch (e) {
    code = ' (' + ((e && e.code) || 'error') + ')';
  }
  return 'what is saved now could not be copied to the backups' + code + '; nothing was changed';
}

function restore(ctx, account, surface, opts) {
  opts = opts || {};
  if (SURFACES.indexOf(surface) === -1)
    return { ok: false, reason: "unknown surface '" + surface + "' (use app, cli or browser)" };
  const b = pick(ctx, account, surface, opts.from);
  if (!b)
    return {
      ok: false,
      reason:
        'no ' +
        surface +
        ' backup for ' +
        account +
        (opts.from ? ' from ' + opts.from : '') +
        ' (see: keyflip restore-capture ' +
        account +
        ' --list)',
    };
  // The chosen backup is read into memory FIRST: backing up the current capture below can prune the
  // oldest backup folder, and that may be the very one being restored.
  function readMaybe(p) {
    try {
      return fs.readFileSync(p);
    } catch (e) {
      if (!isMissing(e)) damaged = path.basename(p) + ' of backup ' + b.stamp + ' could not be read' + codeText(e);
      return null;
    }
  }
  let damaged = null; // a set that is put back in part would mix two logins
  const codeText = (e) => ' (' + ((e && e.code) || 'error') + ')';
  function writePrivate(dest, buf) {
    mkdirPrivate(path.dirname(dest));
    fs.writeFileSync(dest, buf, { mode: 0o600 });
    fs.chmodSync(dest, 0o600);
  }
  if (surface === 'app') {
    const f = appFiles(ctx, account);
    const cfgBuf = readMaybe(path.join(b.dir, 'app.json'));
    const ckBuf = readMaybe(path.join(b.dir, 'cookies'));
    if (damaged) return { ok: false, reason: damaged };
    if (ckBuf && !hasSessionCookie(ckBuf))
      return { ok: false, reason: 'backup ' + b.stamp + ' has no sessionKey cookie; not restoring it' };
    if (!cfgBuf && !ckBuf) return { ok: false, reason: 'backup is empty' };
    // Keep what is there now: a restore is itself an overwrite.
    const lost = keepFiles(ctx, account, 'app', f);
    if (lost) return { ok: false, reason: lost };
    let n = 0;
    if (cfgBuf) {
      writePrivate(f['app.json'], cfgBuf);
      n++;
    }
    if (ckBuf) {
      writePrivate(f.cookies, ckBuf);
      n++;
    }
    return { ok: true, surface: surface, stamp: b.stamp, files: n };
  }
  if (surface === 'cli') {
    const raw = readMaybe(path.join(b.dir, 'cli.json'));
    if (!raw) return { ok: false, reason: damaged || 'backup ' + b.stamp + ' has no CLI credential' };
    const blob = raw.toString('utf8');
    const o = parseOauth(blob);
    if (!o) return { ok: false, reason: 'backup ' + b.stamp + ' is not a Claude credential' };
    try {
      loginwrite.writeSaved(ctx, account, blob);
    } catch (e) {
      if (!e || e.code !== 'EKEEPLOGIN') throw e;
      return { ok: false, reason: e.message + '; nothing was changed' };
    }
    // Claude rotates refresh tokens: an older backup may hold one the server already replaced.
    const nowMs = Date.parse(nowIso(ctx));
    const expired = typeof o.expiresAt === 'number' && o.expiresAt <= nowMs;
    return {
      ok: true,
      surface: surface,
      stamp: b.stamp,
      files: 1,
      warning: b.files.includes(UNCONFIRMED)
        ? 'it was not known that this login belongs to the account; check: keyflip verify ' + account
        : expired
          ? 'its access token has expired and its refresh token may have been rotated since; check: keyflip verify ' +
            account
          : null,
    };
  }
  // browser: one .sql per browser id in the set
  const picked = [];
  const skipped = [];
  b.files.forEach(function (name) {
    if (!/\.sql$/.test(name)) return;
    const id = name.replace(/\.sql$/, '');
    if (opts.browser && opts.browser !== id) return;
    const buf = readMaybe(path.join(b.dir, name));
    if (!buf || !hasSessionCookie(buf)) {
      skipped.push(id);
      return;
    }
    picked.push({ id: id, buf: buf });
  });
  if (!picked.length)
    return {
      ok: false,
      reason: skipped.length ? 'backup has no sessionKey cookie for ' + skipped.join(', ') : 'backup is empty',
    };
  for (const p of picked) {
    const lost = keepFiles(ctx, account, 'browser', { [p.id + '.sql']: browserFile(ctx, account, p.id) });
    if (lost) return { ok: false, reason: lost };
  }
  picked.forEach(function (p) {
    writePrivate(browserFile(ctx, account, p.id), p.buf);
  });
  return { ok: true, surface: surface, stamp: b.stamp, files: picked.length };
}

export {
  KEEP,
  SURFACES,
  ASIDE,
  rootDir,
  surfaceDir,
  stampOf,
  hasSessionCookie,
  cliCanRenew,
  cliVerdict,
  backup,
  backupApp,
  backupBrowser,
  backupBrowserLogin,
  backupCli,
  keepUnconfirmed,
  setWith,
  newestIs,
  saveCli,
  forgetAccount,
  list,
  pick,
  prune,
  restore,
};
