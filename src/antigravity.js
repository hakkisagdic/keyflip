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
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { run as defaultRun } from './exec.js';
import { atomicWrite, writeJsonStable } from './fsutil.js';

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
  const r = await run(SECURITY, ['-i'], script);
  if (!r || r.code !== 0) throw new Error('failed to write keychain token: security exit ' + (r && r.code));
  return true;
}

// Delete the Antigravity keychain entry (logout).
/** @param {any} [opts] */
async function deleteKeychainToken(opts = {}) {
  const plat = (opts && opts.platform) || process.platform;
  if (plat !== 'darwin') return true;
  const run = (opts && opts.run) || defaultRun;
  const r = await run(SECURITY, ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT]);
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

// Who the live login is: { found, email, expiry } from the keychain (never the token). found false = signed out.
/** @param {any} [opts] */
async function liveIdentity(opts = {}) {
  const env = (opts && opts.env) || process.env;
  const plat = (opts && opts.platform) || process.platform;
  const kcAllowed =
    !!(opts && (opts.keychain || opts.readKeychain === true || opts.allowKeychainPrompt === true)) ||
    env.KEYFLIP_ANTIGRAVITY_KEYCHAIN === '1' ||
    env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT === '1';
  if (!kcAllowed && plat === 'darwin') {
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
  const id = await liveIdentity(opts);
  if (!id.found || !id.email) return activeSlug(ctx);
  const hit = listCaptures(ctx).filter(function (c) {
    return c.email === id.email;
  })[0];
  return hit ? hit.slug : null;
}

// A saved login that gave no agy reading right after a switch is held back for 24 hours, or until its token.json
// changes (a new capture or a save-back), so the background loops do not write a dead login into the live slot
// on every check. The hold file sits next to the token (0600) and holds only a sha256 of it, never the token.
const LOGIN_FAILED_HOLD_MS = 24 * 3600 * 1000;

function loginFailedPath(ctx, slug) {
  return path.join(captureDir(ctx, slug), 'login-failed.json');
}

function tokenHash(token) {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

// Mark a capture's saved login as failed. True when the hold was written; false when there is no saved token.
// A write error throws: the caller decides how to report it.
function markLoginFailed(ctx, slug, nowMs) {
  const at = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  let token;
  try {
    token = fs.readFileSync(tokenPathOf(ctx, slug), 'utf8').trim();
  } catch (e) {
    if (e && /** @type {any} */ (e).code === 'EBADSLUG') throw e;
    return false;
  }
  if (!token) return false;
  atomicWrite(
    loginFailedPath(ctx, slug),
    JSON.stringify({
      at: new Date(at).toISOString(),
      reason: 'no agy reading after the switch',
      tokenSha256: tokenHash(token),
    }) + '\n',
    0o600,
  );
  return true;
}

// The live hold of a capture ({ at, reason }), or null: no hold, an expired one, a token that changed since, a
// corrupt file, a missing token or an invalid name. Never throws.
function loginFailed(ctx, slug, nowMs) {
  const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  try {
    const raw = JSON.parse(fs.readFileSync(loginFailedPath(ctx, slug), 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (typeof raw.at !== 'string' || typeof raw.tokenSha256 !== 'string') return null;
    const token = fs.readFileSync(tokenPathOf(ctx, slug), 'utf8').trim();
    if (!token || tokenHash(token) !== raw.tokenSha256) return null;
    const atMs = Date.parse(raw.at);
    if (!Number.isFinite(atMs)) return null;
    const age = now - atMs;
    if (age < 0 || age >= LOGIN_FAILED_HOLD_MS) return null;
    return { at: raw.at, reason: typeof raw.reason === 'string' ? raw.reason : 'no agy reading after the switch' };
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
  fs.mkdirSync(dir, { recursive: true });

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
  atomicWrite(path.join(dir, 'token.json'), tokenResult.token, 0o600);
  // A fresh capture is a person saying "this login works": it ends a hold even when the bytes are the same.
  fs.rmSync(loginFailedPath(ctx, slug), { force: true });
  writeActive(ctx, slug, nowIso);

  return {
    slug: slug,
    email: meta.email,
    surfaces: meta.surfaces,
    capturedAt: meta.capturedAt,
  };
}

// Switch the active Antigravity account to the given slug: save the live login back to its own capture (agy
// refreshes its token in the keychain, so the saved copy would be older), write the target's token, then READ
// IT BACK and compare the e-mail; on a mismatch the previous value is restored and the call throws.
async function switchTo(ctx, slug, opts) {
  opts = opts || {};
  const kc = keychainOf(opts);
  const dir = captureDir(ctx, slug);
  const tokenPath = path.join(dir, 'token.json');

  if (!fs.existsSync(tokenPath)) {
    throw new Error('no saved token for antigravity/' + slug);
  }
  const token = fs.readFileSync(tokenPath, 'utf8').trim();
  if (!token) {
    throw new Error('empty token file for antigravity/' + slug);
  }
  const want = decodeBlob(token);

  const before = await kc.read();
  if (before && before.found) {
    const was = decodeBlob(before.token);
    if (was && was.email && was.email !== (want && want.email)) {
      const mine = listCaptures(ctx).filter(function (c) {
        return c.email === was.email;
      })[0];
      if (mine) {
        try {
          atomicWrite(tokenPathOf(ctx, mine.slug), before.token, 0o600);
        } catch (e) {
          /* the older copy stays */
        }
      }
    }
  }

  // The entry is updated in place (`-U`): removing it first would leave the owner signed out whenever the
  // write fails. `opts.logout` keeps the old remove-first behaviour for a caller that asks for it.
  if (opts.logout === true) await kc.remove();
  await kc.write(token);

  const back = await kc.read();
  const got = back && back.found ? decodeBlob(back.token) : null;
  if (!back || !back.found || (want && want.email && (!got || got.email !== want.email))) {
    if (before && before.found) {
      try {
        await kc.write(before.token);
      } catch (e) {
        /* reported below */
      }
    }
    throw new Error(
      'antigravity/' + slug + ': the keychain did not read back as that account; the previous login was put back',
    );
  }

  const nowIso = new Date().toISOString();
  writeActive(ctx, slug, nowIso);

  return {
    slug: slug,
    switchedAt: nowIso,
    surfaces: ['cli'],
    readBack: true,
  };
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
            const d = decodeBlob(fs.readFileSync(path.join(base, slug, 'token.json'), 'utf8'));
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
  fs.rmSync(dir, { recursive: true, force: true });
  return { removed: slug };
}

export {
  isValidSlug,
  resolveCapture,
  capture,
  switchTo,
  listCaptures,
  status,
  removeCapture,
  activeSlug,
  liveIdentity,
  liveSlug,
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
