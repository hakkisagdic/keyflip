// Parallel session mode (ported from claude-swap's session.py): run Claude Code
// as a stored account in THIS terminal only, by pointing CLAUDE_CONFIG_DIR at a
// per-account profile under <configDir>/sessions/<name>/. The default ~/.claude
// login — and every other terminal, the desktop app, the VS Code extension —
// stays untouched.
//
// The profile is seeded with a plaintext .credentials.json: that's Claude's
// stable fallback (its only mechanism on Linux); on macOS Claude migrates it
// into its own keychain entry (hashed from the CLAUDE_CONFIG_DIR value) on
// first write.
//
// Sharing: settings.json, keybindings.json, CLAUDE.md, skills/, commands/ and
// agents/ follow the user into the session via symlinks (copies on Windows,
// re-synced each launch). A manifest records what keyflip created so cleanup
// never touches user data. Account-scoped things (projects/, sessions/,
// .claude.json, .credentials.json) are deliberately NOT shared.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import * as profiles from './profiles.js';
import * as _capturekeep from './capturekeep.js';
import * as _loginwrite from './loginwrite.js';
import * as claudeCfg from './claude.js';
import { atomicWrite } from './fsutil.js';
import { safeCause } from './redact.js';
import * as identity from './identity.js';
import * as longtoken from './longtoken.js';
import * as _log from './log.js';

const SHARED_ITEMS = ['settings.json', 'keybindings.json', 'CLAUDE.md', 'skills', 'commands', 'agents'];
const SHARE_MANIFEST = '.keyflip-shared.json';

// Env vars that make claude bypass account OAuth entirely — scrubbed from the
// session launch env (running account N is an explicit request for account N).
const AUTH_OVERRIDE_ENV_VARS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
];

// Multi-provider launch specs (Traycer-compatible `launchCommand` model):
// each surface defines its isolated home/config env var, binary name, and
// shell env vars that must be explicitly unset so leaked API keys never
// override the isolated OAuth profile.
const SURFACE_LAUNCH_SPECS = Object.freeze({
  claude: Object.freeze({
    id: 'claude',
    configEnv: 'CLAUDE_CONFIG_DIR',
    bin: 'claude',
    unsetVars: Object.freeze(AUTH_OVERRIDE_ENV_VARS.slice()),
  }),
  codex: Object.freeze({
    id: 'codex',
    configEnv: 'CODEX_HOME',
    bin: 'codex',
    unsetVars: Object.freeze(['OPENAI_API_KEY', 'OPENAI_BASE_URL']),
  }),
  grok: Object.freeze({
    id: 'grok',
    configEnv: 'GROK_HOME',
    bin: 'grok',
    unsetVars: Object.freeze(['XAI_API_KEY', 'GROK_API_KEY']),
  }),
  qwen: Object.freeze({
    id: 'qwen',
    configEnv: 'QWEN_HOME',
    bin: 'qwen',
    unsetVars: Object.freeze(['DASHSCOPE_API_KEY', 'QWEN_API_KEY', 'OPENAI_API_KEY']),
  }),
  kimi: Object.freeze({
    id: 'kimi',
    configEnv: 'KIMI_HOME',
    bin: 'kimi',
    unsetVars: Object.freeze(['MOONSHOT_API_KEY', 'KIMI_API_KEY']),
  }),
  hermes: Object.freeze({
    id: 'hermes',
    configEnv: 'HERMES_HOME',
    bin: 'hermes',
    unsetVars: Object.freeze(['NOUS_API_KEY', 'OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY']),
  }),
  droid: Object.freeze({
    id: 'droid',
    configEnv: 'FACTORY_HOME',
    bin: 'droid',
    unsetVars: Object.freeze(['FACTORY_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY']),
  }),
  amp: Object.freeze({
    id: 'amp',
    configEnv: 'AMP_HOME',
    bin: 'amp',
    unsetVars: Object.freeze(['AMP_API_KEY', 'SRC_ACCESS_TOKEN']),
  }),
  kilocode: Object.freeze({
    id: 'kilocode',
    configEnv: 'KILOCODE_HOME',
    bin: 'kilocode',
    unsetVars: Object.freeze(['KILOCODE_API_KEY', 'OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY']),
  }),
  'command-code': Object.freeze({
    id: 'command-code',
    configEnv: 'COMMAND_CODE_HOME',
    bin: 'cmd',
    unsetVars: Object.freeze(['COMMAND_CODE_API_KEY']),
  }),
});

function sessionDir(ctx, name) {
  return path.join(ctx.configDir, 'sessions', name);
}

function surfaceProfileDir(ctx, surfaceId, name) {
  if (!surfaceId || surfaceId === 'claude' || surfaceId === 'claude-code') return sessionDir(ctx, name);
  return path.join(ctx.configDir, 'surfaces', surfaceId, name);
}

function readManifest(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, SHARE_MANIFEST), 'utf8')).created || [];
  } catch (e) {
    return [];
  }
}
function writeManifest(dir, created) {
  atomicWrite(path.join(dir, SHARE_MANIFEST), JSON.stringify({ created: created }, null, 2), 0o600);
}

// Mirror the user's customizations into the session profile. Only ever creates
// (and later removes) entries listed in the manifest — never user data.
// `extra` adds opt-in items (e.g. 'projects' for --share-history, issue #74:
// two accounts sharing the same conversation history).
function syncShared(ctx, dir, share, extra) {
  const items = SHARED_ITEMS.concat(extra || []);
  const src = path.join(ctx.home, '.claude');
  const prev = readManifest(dir);
  // remove what we created before (re-synced below when share is on)
  prev.forEach(function (n) {
    const p = path.join(dir, n);
    try {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink() || ctx.platform === 'win32') fs.rmSync(p, { recursive: true, force: true });
    } catch (e) {
      /* already gone */
    }
  });
  const created = [];
  if (share) {
    items.forEach(function (n) {
      const from = path.join(src, n);
      const to = path.join(dir, n);
      if (!fs.existsSync(from) || fs.existsSync(to)) return; // never clobber user files
      try {
        if (ctx.platform === 'win32') fs.cpSync(from, to, { recursive: true });
        else fs.symlinkSync(from, to);
        created.push(n);
      } catch (e) {
        /* best-effort */
      }
    });
  }
  writeManifest(dir, created);
  return created;
}

// Seed (or refresh) the session profile from the stored account. Returns the dir.
function prepareSession(ctx, name, opts) {
  opts = opts || {};
  const dir = sessionDir(ctx, name);
  // What the last session left in the folder and nothing saved yet (it was killed, or started by `launch-cmd`).
  if (fs.existsSync(dir)) {
    const same = sameAccount(ctx, name, identityOf(dir));
    const foreign = same === false || (same === null && !!ownerOf(ctx, identityOf(dir)));
    if (foreign && identity.parallelSession(ctx, name))
      throw new Error(
        "a parallel session of '" + name + "' is running and was signed in to another account; end that session first",
      );
    const left = endSession(ctx, name, { atStart: true });
    if (left.note && opts.onNote) opts.onNote(left.note);
    if (left.keepFailed || left.result === 'error')
      throw new Error("the login in the session folder of '" + name + "' could not be saved, so it was left: " + dir);
  }
  const blob = ctx.store.getProfile(name);
  if (!blob)
    throw new Error("profile '" + name + "' has no stored CLI credentials — run 'keyflip add' while logged into it");
  try {
    const d = JSON.parse(blob);
    if (!d || !d.claudeAiOauth) throw 0;
  } catch (e) {
    throw new Error("profile '" + name + "' credentials are unreadable — re-add the account", { cause: safeCause(e) });
  }

  fs.mkdirSync(dir, { recursive: true });
  atomicWrite(path.join(dir, '.credentials.json'), blob, 0o600);
  noteKnown(dir, blob, true);

  // Minimal .claude.json so the session skips onboarding and knows its account.
  const meta = profiles.read(ctx.configDir, name) || {};
  const cfgPath = path.join(dir, '.claude.json');
  const existing = claudeCfg.readConfig(cfgPath) || {};
  existing.hasCompletedOnboarding = true;
  // Never the identity of whoever was signed in here before.
  // An account saved with its e-mail only says that much, so that its renewed login is known to be its own.
  const whose = savedIdentity(ctx, name) || meta.oauthAccount;
  if (whose) existing.oauthAccount = whose;
  else delete existing.oauthAccount;
  if (meta.userID) existing.userID = meta.userID;
  else delete existing.userID;
  claudeCfg.writeConfig(cfgPath, existing);

  syncShared(ctx, dir, opts.share !== false, opts.shareHistory ? ['projects'] : []);
  return dir;
}

// Launch env: point Claude at the session profile and scrub auth overrides.
// Supports optional per-session `envOverrides` (string to set, null to unset).
// Returns { env, scrubbed } — scrubbed lists removed override vars for warning.
function sessionEnv(ctx, dir, baseEnv, opts) {
  opts = opts || {};
  const surfaceKey = opts.surface && SURFACE_LAUNCH_SPECS[opts.surface] ? opts.surface : 'claude';
  const spec = SURFACE_LAUNCH_SPECS[surfaceKey];
  const env = Object.assign({}, baseEnv || process.env);
  const scrubbed = [];
  spec.unsetVars.forEach(function (k) {
    if (env[k] !== undefined) {
      scrubbed.push(k);
      delete env[k];
    }
  });
  if (opts.envOverrides && typeof opts.envOverrides === 'object') {
    Object.keys(opts.envOverrides).forEach(function (k) {
      const val = opts.envOverrides[k];
      if (val === null) {
        if (env[k] !== undefined && scrubbed.indexOf(k) === -1) scrubbed.push(k);
        delete env[k];
      } else if (typeof val === 'string') {
        env[k] = val;
      }
    });
  }
  env[spec.configEnv] = dir;
  return { env: env, scrubbed: scrubbed };
}

function posixQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function psQuote(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

/**
 * Generate a copyable shell launch command (POSIX + PowerShell) for an isolated
 * profile without mutating the ambient terminal login (Traycer `launchCommand` model).
 * @param {object} ctx - Keyflip context.
 * @param {string} name - Account/profile name.
 * @param {object} [opts] - Options ({ surface, prepare, share, shareHistory, envOverrides }).
 */
function launchCommand(ctx, name, opts) {
  opts = opts || {};
  const rawSurface = opts.surface === 'claude-code' ? 'claude' : opts.surface || 'claude';
  const spec = SURFACE_LAUNCH_SPECS[rawSurface];
  if (!spec) {
    throw new Error(
      "unsupported launch-cmd surface: '" +
        rawSurface +
        "' (supported: " +
        Object.keys(SURFACE_LAUNCH_SPECS).join(', ') +
        ')',
    );
  }
  if (!profiles.isValidName(name)) {
    throw new Error("invalid profile name: '" + name + "'");
  }
  let dir = surfaceProfileDir(ctx, spec.id, name);
  if (opts.prepare && spec.id === 'claude') {
    dir = prepareSession(ctx, name, {
      share: opts.share !== false,
      shareHistory: !!opts.shareHistory,
      onNote: opts.onNote,
    });
  }
  const unsetList = spec.unsetVars.slice();
  const setPairs = [{ key: spec.configEnv, value: dir }];
  if (opts.envOverrides && typeof opts.envOverrides === 'object') {
    Object.keys(opts.envOverrides).forEach(function (k) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) return;
      const v = opts.envOverrides[k];
      if (v === null) {
        if (unsetList.indexOf(k) === -1) unsetList.push(k);
      } else if (typeof v === 'string') {
        setPairs.push({ key: k, value: v });
      }
    });
  }
  const posixUnset = unsetList.length ? 'unset ' + unsetList.join(' ') + '; ' : '';
  const posixEnv = setPairs
    .map(function (p) {
      return p.key + '=' + posixQuote(p.value);
    })
    .join(' ');
  const posix = posixUnset + posixEnv + ' ' + spec.bin;

  const psUnset = unsetList.length
    ? 'Remove-Item ' +
      unsetList
        .map(function (u) {
          return 'Env:' + u;
        })
        .join(',') +
      ' -ErrorAction SilentlyContinue; '
    : '';
  const psEnv = setPairs
    .map(function (p) {
      return '$env:' + p.key + '=' + psQuote(p.value) + '; ';
    })
    .join('');
  const powershell = psUnset + psEnv + spec.bin;

  return {
    surface: spec.id,
    account: name,
    configEnv: spec.configEnv,
    configDir: dir,
    unsetVars: unsetList,
    posix: posix,
    powershell: powershell,
  };
}

// ---- whose login a config directory holds, and saving it back (the parallel session's and the job's, accountdir.js) ----

function expiresOf(blob) {
  try {
    const d = JSON.parse(blob);
    const e = d && d.claudeAiOauth && d.claudeAiOauth.expiresAt;
    return typeof e === 'number' && isFinite(e) ? e : 0;
  } catch {
    return 0;
  }
}

// The identity the directory is signed in to (.claude.json oauthAccount), and whether it is `name`.
function identityOf(dir) {
  const cfg = claudeCfg.readConfig(path.join(dir, '.claude.json')) || {};
  return cfg.oauthAccount && typeof cfg.oauthAccount === 'object' ? cfg.oauthAccount : null;
}
function sameAccount(ctx, name, acct) {
  return sameIdentity(savedIdentity(ctx, name), acct);
}
// Whose login `name` is, as saved: an account that was added from a file or shared can have its e-mail only. null: not known.
function savedIdentity(ctx, name) {
  const meta = profiles.read(ctx.configDir, name) || {};
  const o = meta.oauthAccount;
  if (o && (o.accountUuid || o.emailAddress)) return o;
  return /.@./.test(String(meta.email || '')) ? { emailAddress: meta.email } : null; // it can be a mere label
}
// The same person, signed in for another organization: a login of its own, which takes the place of the saved one.
function otherOrg(ctx, name, dir) {
  const want = savedIdentity(ctx, name) || {};
  const got = identityOf(dir) || {};
  return !!want.organizationUuid && !!got.organizationUuid && want.organizationUuid !== got.organizationUuid;
}
function sameIdentity(want, acct) {
  if (!want || !acct) return null; // cannot tell
  if (want.accountUuid && acct.accountUuid) return want.accountUuid === acct.accountUuid;
  if (want.emailAddress && acct.emailAddress)
    return String(want.emailAddress).toLowerCase() === String(acct.emailAddress).toLowerCase();
  return null;
}

// The account `name` was removed. Is `dir` certainly signed in to another one? Then its login is nobody's to delete.
function isOthersAfterRemoval(ctx, name, dir) {
  const was = profiles.listTombstones(ctx.configDir).find((t) => t && t.name === name);
  const acct = identityOf(dir);
  // No record of a removal: an `undo`, or an older record that came back, took the account away. Nobody meant the login.
  if (!was) return !!(acct && (acct.accountUuid || acct.emailAddress));
  return sameIdentity({ accountUuid: was.accountUuid, emailAddress: was.email }, acct) === false;
}

// Did `write` keep a copy of a login? One that throws did not.
function keepCopy(write) {
  try {
    return !!write();
  } catch {
    return false;
  }
}

// After Claude renewed the login inside `dir`, keep the saved login of `name` current. Only this account's own saved
// login is ever written: the directory must be signed in to that account, and only a newer credential that can still
// renew replaces it. read(): the directory's credential, or null.
// opts.nameless: see below. opts.atStart: before a session starts. opts.onlyNew: a login that keyflip put there, or dealt
// with, is not saved again.
// opts.keep: a login that is not saved is copied to the backups.
// opts.overOneYear: a full login that the session made also replaces the one-year token it began with, which expires later.
function saveBack(ctx, name, dir, read, opts) {
  let same = sameAccount(ctx, name, identityOf(dir));
  // Nobody knows whose login `name` is. Not saving a renewal would leave it with a spent one, so it is saved unless it is
  // another saved account's, and the one it replaces is kept.
  const nameless = !!(opts && opts.nameless) && same === null && !savedIdentity(ctx, name);
  if (nameless) same = !ownerOf(ctx, identityOf(dir));
  if (same === false) return { account: name, result: 'wrong-account' };
  if (same === null) return { account: name, result: 'unverified' };
  const cur = read();
  if (!cur) return { account: name, result: 'no-credential' };
  let prev;
  try {
    prev = ctx.store.getProfile(name);
  } catch (e) {
    // It may be the newer one: nothing is written over a login that cannot be read. A renewed one is kept meanwhile.
    const why = String((e && e.message) || e);
    const out = { account: name, result: 'error', error: why.slice(0, 120) };
    if (isKnown(dir, cur)) return out;
    const kept = _loginwrite.keptText(name, _loginwrite.keepNew(ctx, name, cur));
    return Object.assign(out, { unsaved: 'the saved login could not be read (' + why + '); ' + kept });
  }
  if (cur === prev) return { account: name, result: 'same' };
  const damaged = prev && !longtoken.parseBlob(prev) ? prev : undefined; // there is no login to lose
  if (damaged) prev = null;
  const known = isKnown(dir, cur);
  // Known already: whoever changed the saved login since then (a restore, a new sign-in) meant to.
  if (prev && known && opts && opts.onlyNew) return { account: name, result: 'known' };
  // Did the session begin with the login that is saved now? Then what it holds was made from that one, and is newer.
  const began = knownIn(dir).find((h) => h.startsWith(BEGAN));
  const derived = !!prev && began === BEGAN + hashOf(prev);
  const upgrade =
    !!(opts && opts.overOneYear) &&
    derived &&
    longtoken.isLongLived(prev) &&
    !longtoken.isLongLived(cur) &&
    !longtoken.isDead(cur);
  if (prev && !upgrade && !(derived && !longtoken.isLongLived(prev))) {
    // Somebody saved another login since the session began. When that session was killed, theirs is the last word; when
    // it ends now, the login that lasts longer is. The other one is kept.
    const changed = !!(opts && opts.atStart) && !derived;
    // A one-year token expires last, but a full login that somebody saved is the better one.
    const lesser = longtoken.isLongLived(cur) && !longtoken.isLongLived(prev) && !longtoken.isDead(prev);
    if (changed || lesser || expiresOf(cur) <= expiresOf(prev)) {
      const kept = known || !opts || !opts.keep || keepCopy(() => _capturekeep.keepUnconfirmed(ctx, name, cur).dir);
      if (kept) return { account: name, result: 'saved-is-newer' };
      return { account: name, result: 'error', error: 'the login in the folder could not be kept' };
    }
  }
  if (!_capturekeep.cliVerdict(prev, cur).ok) return { account: name, result: 'refused' };
  // The login that this one was made from is spent. Every other one gets a copy before it gives way.
  const spent = derived && !(nameless || upgrade || otherOrg(ctx, name, dir));
  try {
    _loginwrite.writeSaved(ctx, name, cur, { madeFrom: spent ? prev : damaged, keepNew: true });
    return { account: name, result: 'saved' };
  } catch (e) {
    const why = String((e && e.message) || e);
    return { account: name, result: 'error', error: why.slice(0, 120), unsaved: why };
  }
}

// keyflip notes which logins it put in a session's folder, and which it found there and dealt with. Those are never saved
// again: only a login that the session made since then is new. The notes are hashes, no logins.
const KNOWN_LOGINS = '.keyflip-login';
const BEGAN = 'began ';
const hashOf = (blob) => crypto.createHash('sha256').update(blob).digest('hex');
function knownIn(dir) {
  try {
    return fs.readFileSync(path.join(dir, KNOWN_LOGINS), 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}
// `began`: the session goes on from this login. It stands first, marked.
function noteKnown(dir, blob, began) {
  const hash = hashOf(blob);
  const old = knownIn(dir);
  const first = began ? BEGAN + hash : old.find((h) => h.startsWith(BEGAN));
  const others = [hash].concat(old.map((h) => h.replace(BEGAN, ''))).filter((h, n, all) => all.indexOf(h) === n);
  const lines = (first ? [first] : []).concat(others.filter((h) => BEGAN + h !== first)).slice(0, 10);
  atomicWrite(path.join(dir, KNOWN_LOGINS), lines.join('\n') + '\n', 0o600);
}
const isKnown = (dir, blob) => !!blob && knownIn(dir).some((h) => h.replace(BEGAN, '') === hashOf(blob));
// The login in `file` could not be deleted with its account: it is not saved as the next account of that name.
function neverSave(dir, file) {
  try {
    noteKnown(dir, fs.readFileSync(file, 'utf8'));
  } catch {
    /* the file is named to the person */
  }
}

// After the session exits. A renewed login goes back to the saved account. Another account's (`/login` in the session),
// or one that nobody can tell, is saved to no account: it stays in the folder, a dated backup keeps it (the next session
// writes over the folder), and `note` says so with the command that saves it.
// -> { result, note, keepFailed }
function endSession(ctx, name, opts) {
  const done = (result) => ({ result: result, note: null, keepFailed: false });
  const dir = sessionDir(ctx, name);
  if (!profiles.exists(ctx.configDir, name)) {
    // Removed meanwhile: nothing brings its login back, and the one the session wrote since then goes too.
    const file = path.join(dir, '.credentials.json');
    try {
      if (!isOthersAfterRemoval(ctx, name, dir)) fs.rmSync(file, { force: true });
    } catch (e) {
      const why = (e && e.code) || 'error';
      neverSave(dir, file);
      const note = "'" + name + "' was removed, but its login in " + file + ' could not be deleted (' + why + ')';
      return { result: 'removed', note: note, keepFailed: false };
    }
    return done('removed');
  }
  let blob = null;
  let unreadable = false;
  try {
    blob = fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8');
    const d = JSON.parse(blob);
    if (!d || !d.claudeAiOauth || !d.claudeAiOauth.accessToken) blob = null;
  } catch (e) {
    blob = null; // migrated to the Keychain, gone or damaged
    unreadable = !!(e && e.code && e.code !== 'ENOENT');
  }
  const r = saveBack(ctx, name, dir, () => blob, {
    nameless: true,
    atStart: !!(opts && opts.atStart),
    overOneYear: true,
    onlyNew: true,
    keep: true,
  });
  // At the start the folder is written over next, and noted then; a run cut before that finds the login again.
  const saved = r.result === 'saved';
  if (blob && (saved || (!(opts && opts.atStart) && r.result !== 'error' && r.result !== 'unverified')))
    try {
      noteKnown(dir, blob, saved);
    } catch {
      /* it is looked at again the next time */
    }
  if (r.unsaved)
    return {
      result: r.result,
      note: "the login that the session of '" + name + "' renewed could not be saved: " + r.unsaved,
      keepFailed: false,
    };
  const foreign = r.result === 'wrong-account';
  if (!foreign && r.result !== 'unverified') return done(r.result);
  let changed = !!blob;
  try {
    changed = changed && blob !== ctx.store.getProfile(name);
  } catch {
    /* not known to be the saved one */
  }
  if (!foreign && !changed && !unreadable) return done(r.result);
  let kept = { dir: null, isNew: false };
  if (changed) {
    try {
      kept = _capturekeep.keepUnconfirmed(ctx, name, blob);
    } catch {
      /* told below */
    }
    if (kept.isNew)
      _log.log(
        'session: the login in the session folder of ' +
          name +
          (foreign ? " is another account's" : ' does not say whose it is') +
          '; it was not saved' +
          (kept.dir ? ' and is kept as ' + path.basename(kept.dir) : ''),
      );
  }
  return {
    result: r.result,
    // At the next start only what nobody was told yet.
    note: opts && opts.atStart && kept.dir && !kept.isNew ? null : noteOf(ctx, name, dir, foreign, kept.dir),
    keepFailed: unreadable || (changed && !kept.dir),
  };
}

// The saved account that `acct` certainly is, else undefined.
function ownerOf(ctx, acct) {
  return profiles.list(ctx.configDir).find((n) => sameAccount(ctx, n, acct) === true);
}

function noteOf(ctx, name, dir, foreign, kept) {
  const acct = identityOf(dir) || {};
  const email = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$/.test(String(acct.emailAddress || '')) ? acct.emailAddress : null;
  const lines = [
    (foreign
      ? 'this session was signed in to ' + (email || 'another account') + ", not to '" + name + "'"
      : "the session does not say which account it was signed in to ('" + name + "' or another)") +
      ": its login was not saved, and the saved login of '" +
      name +
      "' is unchanged.",
    'It is still in ' + dir + (kept ? ', with a copy in ' + kept : '') + '.',
  ];
  if (!foreign) {
    if (kept)
      lines.push(
        "If it is the login of '" +
          name +
          "': keyflip restore-capture " +
          name +
          ' --surface cli --from ' +
          path.basename(kept),
      );
    return lines.join('\n');
  }
  const names = profiles.list(ctx.configDir);
  const owner = ownerOf(ctx, acct);
  if (owner) lines.push("'" + owner + "' is saved already and keeps its own login.");
  if (!email) return lines.join('\n');
  const base =
    profiles
      .sanitizeName(email)
      .replace(/^[^a-z0-9]+/, '')
      .slice(0, 40) || 'account';
  let to = owner || base;
  for (let i = 2; !owner && (names.indexOf(to) !== -1 || !profiles.isValidName(to)); i++) {
    if (i > 99) return lines.join('\n');
    to = base + '-' + i;
  }
  // On macOS the file can be older than the login, which Claude keeps in the Keychain: a new sign-in is the sure way.
  if (kept && ctx.platform !== 'darwin') {
    const file = path.join(kept, 'cli.json');
    lines.push(
      'To save this one as ' +
        "'" +
        to +
        "': keyflip add " +
        to +
        ' --token ' +
        (ctx.platform === 'win32' ? psQuote(file) : posixQuote(file)) +
        ' --email ' +
        email +
        (owner ? ' --force' : ''),
    );
  } else lines.push("To save it as '" + to + "': keyflip login " + to + ' --email ' + email);
  return lines.join('\n');
}

// -> true when a renewed login was saved back to the account.
function syncBack(ctx, name) {
  return endSession(ctx, name).result === 'saved';
}

export {
  prepareSession,
  sessionEnv,
  launchCommand,
  syncBack,
  endSession,
  saveBack,
  expiresOf,
  identityOf,
  sameAccount,
  sameIdentity,
  savedIdentity,
  neverSave,
  noteKnown,
  isOthersAfterRemoval,
  sessionDir,
  surfaceProfileDir,
  syncShared,
  SHARED_ITEMS,
  AUTH_OVERRIDE_ENV_VARS,
  SURFACE_LAUNCH_SPECS,
};
