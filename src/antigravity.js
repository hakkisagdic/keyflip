// @ts-check
// Antigravity surface adapter. Antigravity (formerly Gemini CLI) stores its OAuth
// token in the macOS Keychain under service "gemini", account "antigravity".
// The value is a JSON blob containing refresh/access tokens and metadata.
//
// Unlike Claude/Kiro, Antigravity uses a single keychain entry per machine —
// there's no separate IDE store. Account switching requires writing a new
// keychain item and optionally logging out the current session.
//
// Secrets live in 0600 files under <configDir>/surfaces/antigravity/<slug>/
// (already git-ignored by the state repo); meta.json is secret-free.
import fs from 'fs';
import path from 'path';
import { run as defaultRun } from './exec.js';
import { writeJsonStable } from './fsutil.js';
import * as loginhold from './loginhold.js';
import * as savedlogin from './savedlogin.js';
import * as _ownergate from './ownergate.js';

const KEYCHAIN_SERVICE = 'gemini';
const KEYCHAIN_ACCOUNT = 'antigravity';
const SECURITY = '/usr/bin/security';
const PROC_NAMES = ['Antigravity', 'agy', 'antigravity-cli'];

// exec.run is synchronous and never throws: it returns { code, stdout, stderr }. (The first version of these
// three functions used try/catch around it and passed an options object as stdin, so a real write threw and a
// switch that removed the entry first left the owner signed out; found 4 Dec 2026, FAB-2262.)
const TOKEN_SAFE = /^[A-Za-z0-9+/=:._-]+$/;

// Read the current Antigravity OAuth token from macOS Keychain.
// Returns { found, token: string | null, error?: string }.
/** @param {any} [opts] */
async function readKeychainToken(opts = {}) {
  // The login is a macOS Keychain item; on any other system there is nothing to read (and no `security` to run).
  const plat = (opts && opts.platform) || process.platform;
  if (plat !== 'darwin') return { found: false };
  const run = (opts && opts.run) || defaultRun;
  const out = await run(SECURITY, ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w']);
  if (out && out.code === 0 && out.stdout && out.stdout.trim()) return { found: true, token: out.stdout.trim() };
  // Exit code 44 = item not found
  if (!out || out.code === 44 || /could not be found/.test(String(out.stderr || ''))) return { found: false };
  return {
    found: false,
    error: String(out.stderr || 'security exit ' + out.code)
      .trim()
      .slice(0, 120),
  };
}

// A write can wait for a person who answers a Keychain window, but not without an end: a switch holds keyflip's lock.
const WRITE_MS = 60000;

// Write an Antigravity OAuth token to macOS Keychain (create or update, `-U`). The value goes through
// `security -i` on stdin, never argv. go-keyring values are base64 text, so the quoted form is exact.
/** @param {string} token @param {any} [opts] */
async function writeKeychainToken(token, opts = {}) {
  if (!token || typeof token !== 'string') throw new Error('token must be a non-empty string');
  const plat = (opts && opts.platform) || process.platform;
  if (plat !== 'darwin') throw new Error('the Antigravity login is a macOS Keychain item');
  if (!TOKEN_SAFE.test(token)) throw new Error('the saved token has characters the keychain writer will not quote');
  const run = (opts && opts.run) || defaultRun;
  const script =
    "add-generic-password -s '" + KEYCHAIN_SERVICE + "' -a '" + KEYCHAIN_ACCOUNT + "' -w '" + token + "' -U\n";
  const r = await run(SECURITY, ['-i'], script, { timeoutMs: WRITE_MS });
  if (!r || r.code !== 0) throw new Error('failed to write keychain token: security exit ' + (r && r.code));
  return true;
}

// Delete the Antigravity keychain entry (logout).
/** @param {any} [opts] */
async function deleteKeychainToken(opts = {}) {
  const plat = (opts && opts.platform) || process.platform;
  if (plat !== 'darwin') return true;
  const run = (opts && opts.run) || defaultRun;
  const args = ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT];
  const r = await run(SECURITY, args, undefined, { timeoutMs: WRITE_MS });
  if (r && (r.code === 0 || r.code === 44)) return true; // already gone is fine
  throw new Error('failed to delete keychain token: security exit ' + (r && r.code));
}

// What a keychain value says about whose login it is. agy (a Go program) stores
// "go-keyring-base64:" + base64(JSON { token: { access_token, refresh_token, expiry, ... }, auth_method,
// id_token_email }). Plain JSON is accepted too. Returns { email, expiry, hasRefresh } or null; never a token.
function decodeBlob(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let text = raw.trim();
  try {
    if (text.indexOf('go-keyring-base64:') === 0)
      text = Buffer.from(text.slice('go-keyring-base64:'.length), 'base64').toString('utf8');
    const j = JSON.parse(text);
    if (!j || typeof j !== 'object') return null;
    const t = j.token && typeof j.token === 'object' ? j.token : {};
    const email = String(j.id_token_email || j.email || j.account || '')
      .trim()
      .toLowerCase();
    return {
      email: email || null,
      expiry: typeof t.expiry === 'string' ? t.expiry : null,
      hasRefresh: !!t.refresh_token,
    };
  } catch (e) {
    return null;
  }
}

// The same account: the same e-mail, or, where a login names none, the same refresh token (Google keeps it when agy
// renews the access token).
function sameAccount(a, b) {
  const [x, y] = [decodeBlob(a), decodeBlob(b)];
  if (!x || !y) return false;
  if (x.email && y.email) return x.email === y.email;
  return sameLogin(a, b);
}

// The same login, gone on: not merely another one of the same account.
function sameLogin(a, b) {
  const [x, y] = [decodeBlob(a), decodeBlob(b)];
  return !!x && !!y && x.hasRefresh && y.hasRefresh && refreshOf(a) === refreshOf(b);
}

function refreshOf(raw) {
  const text = raw.trim().replace(/^go-keyring-base64:(.*)$/s, (_, b) => Buffer.from(b, 'base64').toString('utf8'));
  return JSON.parse(text).token.refresh_token;
}

// Resolve keychain adapter: allows tests to inject an in-memory fake without touching macOS Keychain.
/** @param {any} [opts] */
function keychainOf(opts = {}) {
  const kc = (opts && opts.keychain) || {};
  return {
    read: typeof kc.read === 'function' ? kc.read : () => readKeychainToken(opts),
    write: typeof kc.write === 'function' ? kc.write : (t) => writeKeychainToken(t, opts),
    remove: typeof kc.remove === 'function' ? kc.remove : () => deleteKeychainToken(opts),
  };
}

function surfaceDir(ctx) {
  return path.join(ctx.configDir, 'surfaces', 'antigravity');
}

// A saved-account name becomes a folder name, so it must be a plain name: no separators,
// no dot-only names, nothing that can leave the antigravity folder.
function isValidSlug(slug) {
  return (
    typeof slug === 'string' && slug.length <= 64 && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug) && !/^\.+$/.test(slug)
  );
}

function badSlug(slug) {
  const e = new Error('invalid antigravity account name: ' + JSON.stringify(String(slug).slice(0, 40)));
  /** @type {any} */ (e).code = 'EBADSLUG';
  return e;
}

// The capture folder for a slug; throws EBADSLUG unless the name is valid and the folder is strictly inside the root.
function captureDir(ctx, slug) {
  if (!isValidSlug(slug)) throw badSlug(slug);
  const root = surfaceDir(ctx);
  const dir = path.join(root, slug);
  const rel = path.relative(root, dir);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw badSlug(slug);
  return dir;
}

function activePath(ctx) {
  return path.join(surfaceDir(ctx), 'active.json');
}

function writeActive(ctx, slug, atIso) {
  writeJsonStable(
    activePath(ctx),
    {
      activeSlug: slug,
      activeAt: atIso || new Date().toISOString(),
    },
    0o600,
  );
}

// Read the currently active Antigravity capture slug (secret-free), or null if unset/unreadable.
function activeSlug(ctx) {
  if (!ctx || !ctx.configDir) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(activePath(ctx), 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && typeof raw.activeSlug === 'string') {
      const s = raw.activeSlug.trim();
      return s || null;
    }
    return null;
  } catch (e) {
    return null;
  }
}

// Persist normalized last usage stats (never raw output or secrets) on a capture's meta.json.
function writeLastUsage(ctx, slug, lastUsage) {
  if (!ctx || !ctx.configDir || !slug) return false;
  const metaPath = path.join(surfaceDir(ctx), slug, 'meta.json');
  try {
    if (!fs.existsSync(metaPath)) return false;
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
    meta.lastUsage = lastUsage;
    writeJsonStable(metaPath, meta);
    return true;
  } catch (e) {
    return false;
  }
}

// Attribute-only existence check (never passes -w, so macOS never prompts).
/** @param {any} [opts] */
async function hasKeychainItem(opts = {}) {
  const plat = (opts && opts.platform) || process.platform;
  if (plat !== 'darwin') return false;
  const run = (opts && opts.run) || defaultRun;
  const r = await run(SECURITY, ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT]);
  return !!(r && r.code === 0);
}

// May the value of the keychain item be read here (a permission window can open)?
/** @param {any} [opts] */
function kcAllowed(opts = {}) {
  const env = (opts && opts.env) || process.env;
  const plat = (opts && opts.platform) || process.platform;
  return (
    plat !== 'darwin' ||
    !!(opts && (opts.keychain || opts.readKeychain === true || opts.allowKeychainPrompt === true)) ||
    env.KEYFLIP_ANTIGRAVITY_KEYCHAIN === '1' ||
    env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT === '1'
  );
}

// Who the live login is: { found, email, expiry } from the keychain (never the token). found false = signed out.
/** @param {any} [opts] */
async function liveIdentity(opts = {}) {
  if (!kcAllowed(opts)) {
    return { found: false, email: null, skipped: true, error: undefined, expiry: null };
  }
  const r = await keychainOf(opts).read();
  if (!r || !r.found) return { found: false, email: null, skipped: false, error: r && r.error, expiry: null };
  const d = decodeBlob(r.token);
  return { found: true, email: d ? d.email : null, skipped: false, error: undefined, expiry: d ? d.expiry : null };
}

function tokenPathOf(ctx, slug) {
  return path.join(captureDir(ctx, slug), 'token.json');
}

// The saved account whose e-mail is the live login's. Null when the live login is not saved (a new Google
// account was signed in and not captured yet). active.json is only the fallback when the keychain holds no
// readable identity: it says what keyflip last wrote, not who is signed in now.
async function liveSlug(ctx, opts) {
  return (await liveAccount(ctx, opts)).slug;
}

// The same with `unanswered`: the keychain gave no answer, so the slug says nothing about who is signed in now.
async function liveAccount(ctx, opts) {
  const id = await liveIdentity(opts);
  if (!id.found || !id.email) return { slug: activeSlug(ctx), unanswered: !!id.error };
  const hit = listCaptures(ctx).filter(function (c) {
    return c.email === id.email;
  })[0];
  return { slug: hit ? hit.slug : null, unanswered: false };
}

// A saved login that gave no agy reading right after a switch is held back for 24 hours, or until its token.json
// changes (a new capture or a save-back): see loginhold.js.
const LOGIN_FAILED_HOLD_MS = loginhold.HOLD_MS;
const LOGIN_FAILED_REASON = 'no agy reading after the switch';

function loginFailedPath(ctx, slug) {
  return path.join(captureDir(ctx, slug), loginhold.HOLD_FILE);
}

// Mark a capture's saved login as failed. True when the hold was written; false when there is no saved token.
// A write error throws: the caller decides how to report it.
function markLoginFailed(ctx, slug, nowMs) {
  const token = savedlogin.placeNow(tokenPathOf(ctx, slug));
  return loginhold.mark(loginFailedPath(ctx, slug), token, nowMs, LOGIN_FAILED_REASON);
}

// The live hold of a capture ({ at, reason }), or null, also for an invalid name. Never throws.
function loginFailed(ctx, slug, nowMs) {
  try {
    const token = savedlogin.placeNow(tokenPathOf(ctx, slug));
    return loginhold.read(loginFailedPath(ctx, slug), token, nowMs, LOGIN_FAILED_REASON);
  } catch (e) {
    return null;
  }
}

// Capture the current Antigravity login into a slug directory.
// Writes meta.json (public) and token.json (secret, 0600).
async function capture(ctx, slug, opts) {
  opts = opts || {};
  const kc = keychainOf(opts);
  const dir = captureDir(ctx, slug);

  const tokenResult = await kc.read();
  if (!tokenResult || !tokenResult.found) {
    throw new Error(
      'no Antigravity login found in keychain (service: ' + KEYCHAIN_SERVICE + ', account: ' + KEYCHAIN_ACCOUNT + ')',
    );
  }
  const ident = decodeBlob(tokenResult.token);
  const email = ident && ident.email ? ident.email : 'unknown';
  // One Google account, one name: a second name for the same login would make two rows read the same quota.
  if (email !== 'unknown') {
    const dup = listCaptures(ctx).filter(function (c) {
      return c.email === email && c.slug !== slug;
    })[0];
    if (dup) {
      throw new Error(
        'that Google account is already saved as "' +
          dup.slug +
          '"; sign in to the other account in agy first, or capture under that name',
      );
    }
  }
  // The other way round: a name that holds another account's login keeps it, it may be the only copy.
  const held = listCaptures(ctx).filter((c) => c.slug === slug && c.email !== 'unknown')[0];
  if (held && held.email !== email) {
    throw new Error(
      '"' +
        slug +
        '" is already saved for ' +
        held.email +
        ' and agy is signed in as ' +
        (email === 'unknown' ? 'an account keyflip cannot read' : email) +
        '; choose another name',
    );
  }
  // The record of a name can be gone or damaged; the login itself says whose it is too.
  const old = decodeBlob(readSaved(ctx, slug));
  if (!held && old && old.email && old.email !== email)
    throw new Error(
      '"' + slug + '" has the login of ' + old.email + ', though its meta.json does not say so; choose another name',
    );
  const saved = saveLogin(ctx, slug, tokenResult.token, 'person');

  const nowIso = new Date().toISOString();
  const meta = {
    tool: 'antigravity',
    slug: slug,
    capturedAt: nowIso,
    email: email,
    surfaces: ['cli'],
  };
  const prev = (function () {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    } catch (e) {
      return null;
    }
  })();
  if (prev && prev.email === email && prev.lastUsage) meta.lastUsage = prev.lastUsage;

  writeJsonStable(path.join(dir, 'meta.json'), meta);
  // A fresh capture is a person saying "this login works": it ends a hold even when the bytes are the same.
  fs.rmSync(loginFailedPath(ctx, slug), { force: true });
  writeActive(ctx, slug, nowIso);

  return {
    slug: slug,
    email: meta.email,
    surfaces: meta.surfaces,
    capturedAt: meta.capturedAt,
    kept: saved.kept || null,
  };
}

// agy renews its login in the keychain, and a person may sign in there again: the saved copy falls behind, and one that
// no longer counts ends at a sign-in after a switch to it. So a login that just answered is saved again, when it is still
// that account's. An account that was removed while the Keychain was asked stays removed. True when the copy was renewed.
// Never throws.
async function renewCopy(ctx, slug, opts) {
  try {
    if (!kcAllowed(opts)) return false;
    const cap = listCaptures(ctx).filter((c) => c.slug === slug)[0];
    const was = cap ? savedlogin.markOf(loginOf(ctx, slug)) : null;
    const live = cap ? await keychainOf(opts).read() : null;
    const id = live && live.found ? decodeBlob(live.token) : null;
    if (!id || !id.email || id.email !== cap.email) return false;
    return !!savedlogin.renew(ctx, loginOf(ctx, slug), was, () => saveLive(ctx, slug, live.token));
  } catch {
    return false; // the older copy stays
  }
}

// Write a live login over the saved copy of its own account. A saved login that can be renewed is never given up for
// one that cannot. True when it was written.
function saveLive(ctx, slug, token) {
  const saved = readSaved(ctx, slug);
  const [kept, live] = [decodeBlob(saved), decodeBlob(token)];
  if (saved === token || (kept && kept.hasRefresh && !(live && live.hasRefresh))) return false;
  return !!saveLogin(ctx, slug, token, 'account').wrote;
}

const loginOf = (ctx, slug) => ({
  account: slug,
  kind: 'antigravity',
  parts: { 'token.json': tokenPathOf(ctx, slug) },
});

// Throws a sentence for the person when nothing was written.
function saveLogin(ctx, slug, token, owner) {
  const same = sameLogin(readSaved(ctx, slug), token);
  const how = { owner: owner, holds: !!String(token || '').trim(), same: same };
  const r = savedlogin.save(ctx, loginOf(ctx, slug), { 'token.json': token }, how);
  if (!r.ok) throw new Error('nothing was saved: ' + r.detail);
  return r;
}

// '' when there is none. One that is there and cannot be read says nothing here; savedlogin.js does not write over it.
function readSaved(ctx, slug) {
  try {
    return fs.readFileSync(savedlogin.placeNow(tokenPathOf(ctx, slug)), 'utf8').trim();
  } catch {
    return '';
  }
}

// The saved account that the login in place is of, or null.
function ownerOfLive(ctx, token) {
  const was = decodeBlob(token);
  const captures = listCaptures(ctx);
  return (
    captures.find((c) => was && was.email && c.email === was.email) ||
    captures.find((c) => sameAccount(readSaved(ctx, c.slug), token)) ||
    null
  );
}

// Bring the login in place into a saved copy before another takes its place. Throws when that cannot be done: then it
// would be lost, and going back to it would need a sign-in.
function saveOutgoing(ctx, token) {
  const mine = ownerOfLive(ctx, token);
  if (mine) {
    try {
      saveLive(ctx, mine.slug, token);
    } catch (e) {
      throw new Error('the login in place could not be saved to "' + mine.slug + '" first: ' + ((e && e.message) || e));
    }
  } else if (!isSaved(ctx, token)) {
    const was = decodeBlob(token);
    throw new Error(
      'agy is signed in as ' +
        ((was && was.email) || 'an account keyflip cannot read') +
        ', which is not saved: `keyflip antigravity capture <name>` keeps it, --force replaces it',
    );
  }
}

const isSaved = (ctx, token) => listCaptures(ctx).some((c) => readSaved(ctx, c.slug) === token);

// Switch the active Antigravity account to the given slug: save the live login back to its own capture (agy
// refreshes its token in the keychain, so the saved copy would be older), write the target's token, then READ
// IT BACK and compare the e-mail; on a mismatch the previous value is restored and the call throws.
// The account that is signed in already keeps its live login: the saved copy can only be older. opts.force (a person's)
// writes the saved copy all the same, and replaces a login that is not saved. told.kept: where the replaced one was put.
async function switchTo(ctx, slug, opts, told) {
  opts = opts || {};
  const kc = keychainOf(opts);
  const force = opts.force === true;
  const tokenPath = savedlogin.placeNow(tokenPathOf(ctx, slug));

  if (!fs.existsSync(tokenPath)) {
    throw new Error('no saved token for antigravity/' + slug);
  }
  const token = fs.readFileSync(tokenPath, 'utf8').trim();
  if (!token) {
    throw new Error('empty token file for antigravity/' + slug);
  }
  const want = decodeBlob(token);
  if (!want) {
    throw new Error(
      'the saved token of antigravity/' + slug + ' is damaged; sign in to it in agy and capture it again',
    );
  }
  let aside = null;
  const unchanged = 'agy was not switched, nothing was changed: ';

  const before = await kc.read();
  // Not with --force either: what cannot be read cannot be kept.
  if (before && !before.found && before.error) {
    throw new Error(unchanged + 'the login in place could not be read (' + before.error + ')');
  }
  const was = before && before.found ? decodeBlob(before.token) : null;
  const same = !!was && sameAccount(before.token, token);
  const already = !force && same && (was.hasRefresh || !want.hasRefresh);
  if (before && before.found) {
    try {
      // with --force the saved copy is what is asked for: the same account's live login does not go over it
      if (!(force && same)) saveOutgoing(ctx, before.token);
    } catch (e) {
      if (!force) throw new Error(unchanged + e.message);
    }
    // What is replaced and is in no saved copy may be the only one there is, also when it is of the same account.
    if (!already && !isSaved(ctx, before.token)) {
      const owner = ownerOfLive(ctx, before.token);
      const kept = savedlogin.keep(ctx, owner && owner.slug, 'antigravity', { 'token.json': before.token });
      if (!kept.ok) throw new Error(unchanged + kept.detail);
      aside = told.kept = kept.kept || null;
    }
  }

  if (!already) {
    // Whatever goes wrong from here on, the login of before is put back, and the message says whether it is there again.
    const undo = async function () {
      if (!before || !before.found) return 'there was no login before';
      const there = async () => {
        const r = await kc.read();
        if (r && !r.found && r.error) return null; // no answer
        return !!r && r.found && r.token === before.token;
      };
      try {
        if (await there()) return 'the previous login is still in place';
        await kc.write(before.token);
        const back = await there();
        if (back) return 'the previous login was put back';
        if (back === null)
          return 'the previous login was written back, but the keychain did not answer whether it is in place';
      } catch {
        /* told below */
      }
      return 'the previous login could NOT be put back';
    };
    // The entry is updated in place (`-U`): removing it first would leave the owner signed out whenever the
    // write fails. `opts.logout` keeps the old remove-first behaviour for a caller that asks for it.
    let back;
    try {
      if (opts.logout === true) await kc.remove();
      await kc.write(token);
      back = await kc.read();
    } catch (e) {
      throw new Error('antigravity/' + slug + ': ' + ((e && e.message) || e) + '; ' + (await undo()));
    }

    const got = back && back.found ? decodeBlob(back.token) : null;
    if (!back || !back.found || (want.email ? !got || got.email !== want.email : back.token !== token)) {
      throw new Error('antigravity/' + slug + ': the keychain did not read back as that account; ' + (await undo()));
    }
  }

  const nowIso = new Date().toISOString();
  writeActive(ctx, slug, nowIso);

  return {
    slug: slug,
    switchedAt: nowIso,
    surfaces: ['cli'],
    readBack: true,
    already: already,
    aside: aside,
  };
}

// switchTo; when it fails after the login in place was put aside, the error names that copy.
async function switchAndTell(ctx, slug, opts) {
  const told = { kept: null };
  try {
    return await switchTo(ctx, slug, opts, told);
  } catch (e) {
    throw savedlogin.tellKept(e, told.kept);
  }
}

// List all captured Antigravity accounts.
function listCaptures(ctx) {
  const base = surfaceDir(ctx);
  if (!fs.existsSync(base)) return [];

  const entries = fs.readdirSync(base, { withFileTypes: true });
  return entries
    .filter(function (ent) {
      return ent.isDirectory() && ent.name !== '.backups';
    })
    .map(function (ent) {
      const slug = ent.name;
      const metaPath = path.join(base, slug, 'meta.json');
      if (!fs.existsSync(metaPath)) return null;
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        let email = meta.email && meta.email !== 'unknown' ? String(meta.email).toLowerCase() : null;
        if (!email) {
          // Captures made before the go-keyring value was decoded say "unknown": the saved login still knows.
          try {
            const d = decodeBlob(readSaved(ctx, slug));
            if (d && d.email) email = d.email;
          } catch (e) {
            /* stays unknown */
          }
        }
        return {
          tool: 'antigravity',
          slug: slug,
          email: email || 'unknown',
          capturedAt: meta.capturedAt,
          surfaces: meta.surfaces || ['cli'],
          lastUsage: meta.lastUsage || null,
        };
      } catch (e) {
        return null;
      }
    })
    .filter(Boolean);
}

// Resolve a user reference to a saved slug: an exact slug, or a 1-based number into listCaptures. Null when none.
function resolveCapture(ctx, ref) {
  if (ref == null) return null;
  const captures = listCaptures(ctx);
  const s = String(ref);
  for (let i = 0; i < captures.length; i++) if (captures[i].slug === s) return captures[i].slug;
  if (/^[0-9]+$/.test(s)) {
    const i = parseInt(s, 10);
    return i >= 1 && i <= captures.length ? captures[i - 1].slug : null;
  }
  return null;
}

// Check if Antigravity is currently logged in, and as whom (e-mail and the saved name, when saved).
/** @param {any} ctx @param {any} [opts] */
async function status(ctx, opts = {}) {
  // What the context carries stands unless the call says otherwise.
  const effOpts = Object.assign({}, opts);
  ['platform', 'env', 'run', 'allowKeychainPrompt'].forEach(function (k) {
    if (effOpts[k] === undefined && ctx && ctx[k] !== undefined) effOpts[k] = ctx[k];
  });
  const id = await liveIdentity(effOpts);
  if (id.skipped) {
    const present = await hasKeychainItem(effOpts);
    // Signed out: the account it was on last is not the account it is on.
    const active = present ? activeSlug(ctx) : null;
    const cap = active ? listCaptures(ctx).filter((c) => c.slug === active)[0] : null;
    return {
      tool: 'antigravity',
      signedIn: present,
      email: cap && cap.email && cap.email !== 'unknown' ? cap.email : null,
      slug: active,
      saved: !!(active && cap),
      surfaces: ['cli'],
      keychainSkipped: true,
    };
  }
  let slug = null;
  if (id.found && id.email) {
    const hit = listCaptures(ctx).filter((c) => c.email === id.email)[0];
    slug = hit ? hit.slug : null;
  }
  return {
    tool: 'antigravity',
    signedIn: id.found,
    email: id.email || null,
    slug: slug,
    saved: !!slug,
    surfaces: ['cli'],
    error: id.error,
  };
}

// Remove a captured account (does NOT touch keychain).
function removeCapture(ctx, slug) {
  const dir = captureDir(ctx, slug);
  if (!fs.existsSync(dir)) {
    throw new Error('no capture for antigravity/' + slug);
  }
  _ownergate.need(ctx, 'remove', 'antigravity/' + slug, 'Antigravity: ' + slug);
  const r = savedlogin.remove(ctx, loginOf(ctx, slug), { person: true, folder: dir });
  if (!r.ok) throw new Error('antigravity/' + slug + ' was not removed: ' + r.detail);
  return { removed: slug, stays: r.stays };
}

export {
  isValidSlug,
  resolveCapture,
  capture,
  switchAndTell as switchTo,
  listCaptures,
  status,
  removeCapture,
  activeSlug,
  liveIdentity,
  liveSlug,
  liveAccount,
  renewCopy,
  decodeBlob,
  writeLastUsage,
  markLoginFailed,
  loginFailed,
  LOGIN_FAILED_HOLD_MS,
  readKeychainToken,
  writeKeychainToken,
  deleteKeychainToken,
  PROC_NAMES,
};
