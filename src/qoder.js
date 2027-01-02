// Qoder provider slot (FAB-2262, owner 4 Dec 2026: "qoder da gelecek"). Same capture / switch / read-back shape
// as Kiro, Codex and Antigravity, so that saving a Qoder account later is one command:
//
//     keyflip qoder capture <name>        (sign in to Qoder first: `qodercli`, then /login)
//
// What is known on this machine (4 Dec 2026): `qodercli status` prints the signed-in account (Email, User Type);
// qodercli has no usage command and keeps no usage file (quotatable.js says so), so there is no quota reading and
// toolswitch.js never sees a spent Qoder account until a reader exists. Where the login itself lives was not
// verified with a second account, so the slot does not guess: the files that hold it are named by the config key
// `qoder.authPaths` (comma-separated, relative to the home folder). Empty = identity-only capture: the account
// name and e-mail are saved, switching is refused with the exact missing step. Once the paths are set, a capture
// copies those files (0600, under <configDir>/surfaces/qoder/<slug>/files/), a switch writes them back and READS
// BACK `qodercli status` to confirm the e-mail. Nothing here prints a credential.
import fs from 'fs';
import path from 'path';
import { run as defaultRun } from './exec.js';
import { atomicWrite, writeJsonStable } from './fsutil.js';
import * as _config from './config.js';
import * as _ownergate from './ownergate.js';

const SURFACE = 'qoder';
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function root(ctx) {
  return path.join(ctx.configDir, 'surfaces', SURFACE);
}
function dirOf(ctx, slug) {
  if (typeof slug !== 'string' || !SLUG.test(slug) || /^\.+$/.test(slug)) {
    const e = /** @type {any} */ (
      new Error('invalid qoder account name: ' + JSON.stringify(String(slug).slice(0, 40)))
    );
    e.code = 'EBADSLUG';
    throw e;
  }
  return path.join(root(ctx), slug);
}

// `qodercli status` -> { signedIn, email, plan } (text lines "Email: x", "User Type: y"); never throws.
function identity(ctx, deps) {
  deps = deps || {};
  const run = deps.run || defaultRun;
  let out;
  try {
    out = run(deps.bin || 'qodercli', ['status'], undefined, { timeoutMs: 15000 });
  } catch (e) {
    out = null;
  }
  const text = out && out.code === 0 ? String(out.stdout || '') : '';
  const field = (name) => {
    const m = new RegExp('^\\s*' + name + '\\s*:\\s*(.+?)\\s*$', 'mi').exec(text);
    return m ? m[1] : null;
  };
  const email = field('Email');
  return { signedIn: !!email, email: email ? email.toLowerCase() : null, plan: field('User Type') };
}

// The files that hold the login, from config `qoder.authPaths`, as absolute paths inside the home folder.
function authFiles(ctx, deps) {
  let raw = (deps && deps.authPaths) || '';
  if (!raw) {
    try {
      raw = _config.get(ctx, 'qoder.authPaths') || '';
    } catch (e) {
      raw = '';
    }
  }
  const home = ctx.home;
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((rel) => ({ rel: rel, abs: path.resolve(home, rel) }))
    .filter((f) => !path.isAbsolute(f.rel) && f.abs.startsWith(path.resolve(home) + path.sep));
}

function listCaptures(ctx) {
  let names = [];
  try {
    names = fs.readdirSync(root(ctx), { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch (e) {
    return [];
  }
  return names
    .map((e) => {
      try {
        const m = JSON.parse(fs.readFileSync(path.join(root(ctx), e.name, 'meta.json'), 'utf8'));
        return {
          tool: SURFACE,
          slug: e.name,
          email: m.email || 'unknown',
          plan: m.plan || null,
          capturedAt: m.capturedAt,
          switchable: !!(m.files && m.files.length),
        };
      } catch (x) {
        return null;
      }
    })
    .filter(Boolean);
}

function resolveCapture(ctx, ref) {
  const all = listCaptures(ctx);
  const s = String(ref == null ? '' : ref);
  const hit = all.filter((c) => c.slug === s)[0];
  if (hit) return hit.slug;
  if (/^[0-9]+$/.test(s)) {
    const i = parseInt(s, 10);
    return i >= 1 && i <= all.length ? all[i - 1].slug : null;
  }
  return null;
}

/** Save the signed-in Qoder account under <slug>. -> { slug, email, plan, files, switchable }. */
function capture(ctx, slug, deps) {
  deps = deps || {};
  const dir = dirOf(ctx, slug);
  const id = identity(ctx, deps);
  if (!id.signedIn) throw new Error('Qoder is not signed in: run `qodercli`, sign in with /login, then capture again');
  const dup = listCaptures(ctx).filter((c) => c.email === id.email && c.slug !== slug)[0];
  if (dup) throw new Error('that Qoder account is already saved as "' + dup.slug + '"');
  const files = authFiles(ctx, deps);
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
  const kept = [];
  files.forEach((f, i) => {
    try {
      atomicWrite(path.join(dir, 'files', String(i)), fs.readFileSync(f.abs), 0o600);
      kept.push(f.rel);
    } catch (e) {
      /* a path that does not exist yet is skipped; `files` in meta says what was kept */
    }
  });
  writeJsonStable(path.join(dir, 'meta.json'), {
    tool: SURFACE,
    slug: slug,
    email: id.email,
    plan: id.plan,
    capturedAt: new Date().toISOString(),
    files: kept,
  });
  return { slug: slug, email: id.email, plan: id.plan, files: kept.length, switchable: kept.length > 0 };
}

function status(ctx, deps) {
  const id = identity(ctx, deps);
  const hit = id.email ? listCaptures(ctx).filter((c) => c.email === id.email)[0] : null;
  return {
    tool: SURFACE,
    signedIn: id.signedIn,
    email: id.email,
    plan: id.plan,
    slug: hit ? hit.slug : null,
    saved: !!hit,
  };
}

/** Write the saved login back and read `qodercli status` to confirm the e-mail; restores the previous files on a miss. */
function switchTo(ctx, slug, deps) {
  deps = deps || {};
  const dir = dirOf(ctx, slug);
  let meta;
  try {
    meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  } catch (e) {
    throw new Error('no saved Qoder account "' + slug + '"');
  }
  if (!meta.files || !meta.files.length)
    throw new Error(
      'Qoder account "' +
        slug +
        '" was saved identity-only: set qoder.authPaths (the files that hold the login, relative to the home folder), sign in again and re-capture it',
    );
  const targets = meta.files.map((rel, i) => ({
    abs: path.resolve(ctx.home, rel),
    src: path.join(dir, 'files', String(i)),
  }));
  const before = targets.map((t) => {
    try {
      return fs.readFileSync(t.abs);
    } catch (e) {
      return null;
    }
  });
  targets.forEach((t) => atomicWrite(t.abs, fs.readFileSync(t.src), 0o600));
  const id = identity(ctx, deps);
  if (id.email !== String(meta.email).toLowerCase()) {
    targets.forEach((t, i) => {
      if (before[i]) atomicWrite(t.abs, before[i], 0o600);
    });
    throw new Error('qodercli did not read back as ' + slug + '; the previous login was put back');
  }
  return { slug: slug, email: id.email, readBack: true };
}

function removeCapture(ctx, slug) {
  const dir = dirOf(ctx, slug);
  if (!fs.existsSync(dir)) throw new Error('no capture for qoder/' + slug);
  _ownergate.need(ctx, 'remove', 'qoder/' + slug, 'Qoder: ' + slug);
  fs.rmSync(dir, { recursive: true, force: true });
  return { removed: slug };
}

export { identity, authFiles, listCaptures, resolveCapture, capture, status, switchTo, removeCapture };
