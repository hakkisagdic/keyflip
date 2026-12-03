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
import { atomicWrite, writeJsonStable } from './fsutil.js';

const KEYCHAIN_SERVICE = 'gemini';
const KEYCHAIN_ACCOUNT = 'antigravity';
const SECURITY = '/usr/bin/security';
const PROC_NAMES = ['Antigravity', 'agy', 'antigravity-cli'];

// Read the current Antigravity OAuth token from macOS Keychain.
// Returns { found, token: string | null, error?: string }.
async function readKeychainToken() {
  try {
    const out = await defaultRun(SECURITY, [
      'find-generic-password',
      '-s',
      KEYCHAIN_SERVICE,
      '-a',
      KEYCHAIN_ACCOUNT,
      '-w', // password only (the JSON token)
    ]);
    if (!out || !out.stdout) return { found: false };
    const token = out.stdout.trim();
    if (!token) return { found: false };
    return { found: true, token: token };
  } catch (e) {
    // Exit code 44 = item not found
    if (e.code === 44 || (e.message && e.message.includes('could not be found'))) {
      return { found: false };
    }
    return { found: false, error: e.message };
  }
}

// Write an Antigravity OAuth token to macOS Keychain.
// Creates or updates the generic password item.
async function writeKeychainToken(token) {
  if (!token || typeof token !== 'string') throw new Error('token must be a non-empty string');
  // Use security -i for stdin-based write (avoids exposing token in argv)
  const script = `add-generic-password -s '${KEYCHAIN_SERVICE}' -a '${KEYCHAIN_ACCOUNT}' -w "$(cat)" -U`;
  try {
    await defaultRun(SECURITY, ['-i'], { input: script + '\n' + token });
    return true;
  } catch (e) {
    throw new Error('failed to write keychain token: ' + e.message);
  }
}

// Delete the Antigravity keychain entry (logout).
async function deleteKeychainToken() {
  try {
    await defaultRun(SECURITY, ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT]);
    return true;
  } catch (e) {
    // Already gone is fine
    if (e.code === 44 || (e.message && e.message.includes('could not be found'))) {
      return true;
    }
    throw new Error('failed to delete keychain token: ' + e.message);
  }
}

// Resolve keychain adapter: allows tests to inject an in-memory fake without touching macOS Keychain.
function keychainOf(opts) {
  const kc = (opts && opts.keychain) || {};
  return {
    read: typeof kc.read === 'function' ? kc.read : readKeychainToken,
    write: typeof kc.write === 'function' ? kc.write : writeKeychainToken,
    remove: typeof kc.remove === 'function' ? kc.remove : deleteKeychainToken,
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

// Capture the current Antigravity login into a slug directory.
// Writes meta.json (public) and token.json (secret, 0600).
async function capture(ctx, slug, opts) {
  opts = opts || {};
  const kc = keychainOf(opts);
  const dir = captureDir(ctx, slug);
  fs.mkdirSync(dir, { recursive: true });

  const tokenResult = await kc.read();
  if (!tokenResult || !tokenResult.found) {
    throw new Error(
      'no Antigravity login found in keychain (service: ' + KEYCHAIN_SERVICE + ', account: ' + KEYCHAIN_ACCOUNT + ')',
    );
  }

  // Parse token to extract email/account info
  let tokenData;
  try {
    tokenData = JSON.parse(tokenResult.token);
  } catch (e) {
    // Raw token string — store as-is
    tokenData = { raw: tokenResult.token };
  }

  const nowIso = new Date().toISOString();
  const meta = {
    tool: 'antigravity',
    slug: slug,
    capturedAt: nowIso,
    email: tokenData.email || tokenData.account || 'unknown',
    surfaces: ['cli'],
  };

  // Write public meta
  writeJsonStable(path.join(dir, 'meta.json'), meta);

  // Write secret token (0600)
  atomicWrite(path.join(dir, 'token.json'), tokenResult.token, 0o600);

  // Record active capture (secret-free)
  writeActive(ctx, slug, nowIso);

  return {
    slug: slug,
    email: meta.email,
    surfaces: meta.surfaces,
    capturedAt: meta.capturedAt,
  };
}

// Switch the active Antigravity account to the given slug.
// Reads the stored token and writes it to the keychain.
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

  // Optionally logout first (clear existing keychain entry)
  if (!opts.skipLogout) {
    await kc.remove();
  }

  // Write new token
  await kc.write(token);

  const nowIso = new Date().toISOString();
  writeActive(ctx, slug, nowIso);

  return {
    slug: slug,
    switchedAt: nowIso,
    surfaces: ['cli'],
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
        return {
          tool: 'antigravity',
          slug: slug,
          email: meta.email || 'unknown',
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

// Check if Antigravity is currently logged in.
async function status(ctx, opts) {
  const kc = keychainOf(opts);
  const result = await kc.read();
  return {
    tool: 'antigravity',
    signedIn: !!(result && result.found),
    surfaces: ['cli'],
    error: result && result.error,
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
  writeLastUsage,
  readKeychainToken,
  writeKeychainToken,
  deleteKeychainToken,
  PROC_NAMES,
};
