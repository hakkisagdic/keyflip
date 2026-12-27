// @ts-check
// Account-switching logic. Pure with respect to `ctx` (see context.js): every
// side effect goes through ctx.store / ctx paths, so tests inject fakes.
import fs from 'fs';
import path from 'path';
import * as claude from './claude.js';
import * as profiles from './profiles.js';
import * as _stores from './stores/index.js';
import * as _log from './log.js';
import * as _longtoken from './longtoken.js';
import * as _identity from './identity.js';
import * as _livesince from './livesince.js';
import * as _capturekeep from './capturekeep.js';
import * as _ledger from './ledger.js';
import * as _accountdir from './accountdir.js';
import * as _session from './session.js';
import * as _browser from './browser.js';
import * as _sync from './sync.js';
import * as _importbackup from './importbackup.js';
import { claudeInstances } from './platform.js';
import * as _dupcred from './dupcred.js';

/**
 * Get the email of the currently logged-in Claude account.
 * @param {import('./context.js').KeyflipContext} ctx - Application context.
 * @returns {string} The current account email, or empty string if none.
 */
function currentEmail(ctx) {
  const acc = claude.currentAccount(claude.readConfig(ctx.claudeConfigPath));
  return acc ? acc.email : '';
}

// Save a CLI credential into profile `name` the capturekeep way: a login that cannot renew never
// replaces one that can (the saved one stays), and a different previous credential is kept in a
// dated backup first. A refusal throws ECAPTUREREFUSED so no metadata is written either.
function keepCli(ctx, name, blob) {
  const r = _capturekeep.saveCli(ctx, name, blob);
  if (!r.ok) {
    _log.log('capture refused ' + name + ' (cli): ' + r.reason);
    /** @type {any} */
    const e = new Error("not saved for '" + name + "': " + r.reason);
    e.code = 'ECAPTUREREFUSED';
    throw e;
  }
  return r;
}

// Is the saved login of `name` certainly newer than `live`, a login of the same account? A session or a job can have
// renewed it since, and then `live` is spent. A full login is better than a one-year token, which only lasts longer.
function savedIsNewer(ctx, name, live) {
  let saved = null;
  try {
    saved = ctx.store.getProfile(name);
  } catch {
    return false;
  }
  if (!live || !saved || saved === live || !_capturekeep.cliCanRenew(saved)) return false;
  const oneYear = _longtoken.isLongLived(live);
  if (_longtoken.isLongLived(saved) !== oneYear) return oneYear && _longtoken.isUsable(saved);
  const end = _session.expiresOf(live);
  return end > 0 && _session.expiresOf(saved) > end;
}

// A switch is about to write over the live login, and it is not saved as the one of `name`: keep a copy. Never throws.
// own: it is known to be the login of `name`, and may be the newer one, so a plain `restore-capture` offers it.
function keepLive(ctx, name, own) {
  try {
    const live = ctx.store.getLive();
    if (!live || [name, _longtoken.storeName(name)].some((n) => ctx.store.getProfile(n) === live)) return;
    if (!(own ? _capturekeep.backupCli(ctx, name, live) : _capturekeep.keepUnconfirmed(ctx, name, live).dir))
      throw new Error('no copy');
    _log.log('switch: the saved login of ' + name + ' stays; the one that was live is kept in its backups');
  } catch (e) {
    _log.log(
      'switch: the live login of ' + name + ' could not be kept: ' + ((e && /** @type {any} */ (e).code) || 'error'),
    );
  }
}

// The other accounts that already hold `blob`'s token, when `name` holds a different one (saving it
// under `name` would create a duplicate credential). Fingerprints only. Never throws.
function dupTwins(ctx, name, blob) {
  let tok = null;
  try {
    tok = JSON.parse(blob).claudeAiOauth.accessToken || null;
  } catch {
    tok = null;
  }
  if (!tok) return [];
  try {
    if (_dupcred.switchToken(ctx, name) === tok) return [];
    return _dupcred.twinsOf(ctx, name, { token: tok });
  } catch {
    return [];
  }
}

/**
 * Save the live (currently-logged-in) account into a named profile.
 * @param {import('./context.js').KeyflipContext} ctx - Application context.
 * @param {string} name - Profile name to save as.
 * @param {string} [why] - 'preserve' when a switch re-saves the outgoing account (not a capture).
 * @returns {string} The profile name that was saved.
 */
function saveAs(ctx, name, why) {
  if (!profiles.isValidName(name)) {
    throw new Error("invalid profile name: '" + name + "' (allowed: A-Z a-z 0-9 . _ -)");
  }
  const blob = ctx.store.getLive();
  if (!blob) throw new Error('No live Claude session found. Log in first (Claude /login).');
  // Never make a duplicate credential: the live token is already saved under another account and
  // `name` holds something else. On a switch ('preserve') that is a wrong label, so nothing is
  // copied; on a capture the save goes ahead with a warning in the log and the ledger.
  const twins = dupTwins(ctx, name, blob);
  if (twins.length && why === 'preserve') {
    _log.log(
      'preserve skipped for ' +
        name +
        ': the live token is already saved as ' +
        twins.join(', ') +
        ' (duplicate credential)',
    );
    return name;
  }
  if (why === 'preserve' && savedIsNewer(ctx, name, blob)) {
    keepLive(ctx, name);
    return name;
  }
  keepCli(ctx, name, blob);
  if (twins.length) {
    const w = _dupcred.saveWarning(ctx, name);
    if (w) {
      _log.log(w);
      _ledger.append(ctx, {
        kind: 'needs-human',
        tool: 'keyflip',
        account: name,
        surface: 'claude-login',
        result: 'login-duplicate',
        reason: w,
      });
    }
  }
  _identity.noteSaved(ctx, name, blob);
  const cfg = claude.readConfig(ctx.claudeConfigPath) || {};
  const oa = cfg.oauthAccount || {};
  const prev = profiles.read(ctx.configDir, name) || {};
  const tomb = profiles.findTombstone(ctx.configDir, oa.emailAddress || '', oa.accountUuid || '');
  /** @type {any} */
  const nextMeta = {
    name: name,
    email: oa.emailAddress || '',
    userID: cfg.userID || '',
    oauthAccount: oa,
    savedAt: ctx.now(),
  };
  if (prev.enabled === false) nextMeta.enabled = false;
  if (typeof prev.tier === 'string') nextMeta.tier = prev.tier;
  else if (tomb && typeof tomb.tier === 'string') nextMeta.tier = tomb.tier;
  profiles.write(ctx.configDir, nextMeta);
  // A capture is one ledger event; re-saving the outgoing account's rotated token during a switch is not.
  if (why !== 'preserve')
    _ledger.append(ctx, { kind: 'account.capture', tool: 'claude', surface: 'cli', account: name, result: 'ok' });
  return name;
}

// Pick a profile name that is either free or already belongs to `email`,
// appending -2, -3, ... so we never overwrite a *different* account.
function uniqueName(ctx, base, email) {
  let candidate = base;
  let n = 1;
  while (profiles.exists(ctx.configDir, candidate) && profiles.email(ctx.configDir, candidate) !== email) {
    n += 1;
    candidate = base + '-' + n;
  }
  return candidate;
}

// Auto-derive a profile name from an email that never collides across DIFFERENT
// accounts: the bare local-part when it's free (or already this email's), else
// disambiguated by domain (jane-gmail), else by number. So jane@gmail.com and
// jane@hotmail.com don't both try to become "jane". Used by every capture path.
function autoName(ctx, email) {
  const base = profiles.sanitizeName(email);
  if (!profiles.exists(ctx.configDir, base) || profiles.email(ctx.configDir, base) === email) return base;
  const dom = (String(email || '').split('@')[1] || '').split('.')[0];
  return uniqueName(ctx, dom ? base + '-' + dom : base, email);
}

// "Find & save": detect the logged-in account and store it, auto-naming from the
// email. If it's already saved (matched by email or accountUuid), refresh its tokens instead.
function addCurrent(ctx, nameOverride) {
  // The TOKEN decides which saved account this login is. When it belongs to a saved profile but
  // ~/.claude.json carries another account's label, refresh THAT profile's credential and leave
  // both metas alone — saving it under the label is how one account's token ended up in another's.
  const id = _identity.liveSync(ctx);
  // Only when the label names ANOTHER SAVED account: a label naming an unsaved email is a new
  // account being added, whatever a fixture's recycled token says.
  if (!nameOverride && id.mismatch && id.name && id.labelName && id.labelName !== id.name) {
    keepCli(ctx, id.name, ctx.store.getLive());
    return {
      name: id.name,
      email: id.email || profiles.email(ctx.configDir, id.name),
      refreshed: true,
      labelMismatch: true,
    };
  }
  // The endpoint said this login is an account keyflip has NO profile for, while the label names a
  // saved one: saving by the label would overwrite that profile with this login.
  if (!nameOverride && id.verified && id.unsaved && id.labelName) {
    const saved = captureVerified(ctx, id);
    if (saved) return { name: saved, email: id.email, refreshed: false, labelMismatch: true };
  }
  const email = currentEmail(ctx);
  if (!email) {
    throw new Error('No logged-in account detected (~/.claude.json has no account). Log in in Claude first.');
  }
  const cfg = claude.readConfig(ctx.claudeConfigPath) || {};
  const liveUuid = (cfg.oauthAccount && cfg.oauthAccount.accountUuid) || '';
  const existing = profiles.list(ctx.configDir);
  for (let i = 0; i < existing.length; i++) {
    const m = profiles.read(ctx.configDir, existing[i]);
    const existingUuid = (m && m.oauthAccount && m.oauthAccount.accountUuid) || '';
    if (
      profiles.email(ctx.configDir, existing[i]) === email ||
      (liveUuid && existingUuid && liveUuid === existingUuid)
    ) {
      saveAs(ctx, existing[i]);
      return { name: existing[i], email: email, refreshed: true };
    }
  }

  let name;
  let reusedTombstone = false;
  if (nameOverride) {
    if (!profiles.isValidName(nameOverride)) {
      throw new Error("invalid profile name: '" + nameOverride + "' (allowed: A-Z a-z 0-9 . _ -)");
    }
    if (profiles.exists(ctx.configDir, nameOverride) && profiles.email(ctx.configDir, nameOverride) !== email) {
      throw new Error(
        "profile '" +
          nameOverride +
          "' already exists for " +
          profiles.email(ctx.configDir, nameOverride) +
          '; choose another name.',
      );
    }
    name = nameOverride;
  } else {
    const tomb = profiles.findTombstone(ctx.configDir, email, liveUuid);
    if (tomb && tomb.name && !profiles.exists(ctx.configDir, tomb.name)) {
      name = tomb.name;
      reusedTombstone = true;
    } else {
      name = autoName(ctx, email);
    }
  }
  saveAs(ctx, name);
  const out = { name: name, email: email, refreshed: false };
  if (reusedTombstone) out.reusedTombstone = true;
  return out;
}

// A stored credential must at least be a non-empty string, and if it looks like
// JSON it must parse — a truncated blob is refused instead of restored.
function validateBlob(name, blob) {
  if (typeof blob !== 'string' || !blob.trim()) {
    throw new Error("profile '" + name + "' credential data is empty — remove it and run 'keyflip add' again");
  }
  const t = blob.trim();
  if (t[0] === '{' || t[0] === '[') {
    try {
      JSON.parse(t);
    } catch (e) {
      throw new Error(
        "profile '" +
          name +
          "' credential data is unreadable (corrupt/truncated) — remove it and run 'keyflip add' again",
      );
    }
  }
}

// Load a saved profile: write its token to the live store and patch the pointer.
//
// Ordering is credential-FIRST, pointer-second:
//   * The credential (Keychain / creds file) is Claude Code's actual login; the
//     ~/.claude.json pointer is derived metadata Claude re-syncs from the token.
//     So a crash between the two writes leaves the *credential* authoritative and
//     the pointer merely lagging (Claude reconciles it) — never the reverse, which
//     would let a later "save the current account" grab the wrong token.
//   * If the pointer write fails, we roll the credential back to what it was.
function applyProfile(ctx, name) {
  const meta = profiles.read(ctx.configDir, name);
  if (!meta) throw new Error("no such profile: '" + name + "'");
  // The normal login while it is alive or refreshable; the account's one-year `--long-lived` token
  // when the normal login is dead for good (expired, no refresh token). See longtoken.js.
  const blob = _longtoken.pick(ctx.store, name).blob; // ctx.now() is an ISO string, not ms: wall clock
  if (!blob) throw new Error("profile '" + name + "' has no stored credentials");
  validateBlob(name, blob);
  const cfg = /** @type {any} */ (claude.loadForWrite(ctx.claudeConfigPath)); // {} if missing, throws if corrupt
  // Point ~/.claude.json at the target account. An empty {} oauthAccount (e.g. a
  // --token import with no identity) is NOT a valid pointer — clear the stale keys
  // so we never leave a mixed identity (new account's token + old account's userID).
  const hasOauth = meta.oauthAccount && Object.keys(meta.oauthAccount).length > 0;
  if (hasOauth) cfg.oauthAccount = meta.oauthAccount;
  else delete cfg.oauthAccount;
  if (meta.userID) cfg.userID = meta.userID;
  else delete cfg.userID;

  let prevBlob;
  try {
    prevBlob = ctx.store.getLive();
  } catch (e) {
    // captured for rollback if the pointer write fails
    prevBlob = undefined;
  } // can't read previous (locked keychain) — no rollback possible

  ctx.store.setLive(blob); // credential first (Claude's real login)
  try {
    claude.writeConfig(ctx.claudeConfigPath, cfg);
  } catch (e) {
    if (prevBlob !== undefined && prevBlob !== null) {
      try {
        ctx.store.setLive(prevBlob);
      } catch (e2) {
        /* best effort */
      }
    }
    const err = /** @type {any} */ (
      new Error(
        'switch failed while writing the account pointer (credential rolled back): ' +
          ((e && /** @type {any} */ (e).message) || e),
      )
    );
    err.code = (e && /** @type {any} */ (e).code) || 'ESWITCH';
    throw err;
  }
  // Claude Code reads the Keychain before the credentials file — after a file
  // write, clear any stale Keychain copy so it can't resurrect the old account.
  try {
    _stores.reconcileStaleKeychain(ctx);
  } catch (e) {
    /* best effort */
  }
}

// Before switching away, preserve the live account's (possibly rotated) token:
//  - if it already has a matching profile, re-save it there;
//  - otherwise auto-save it under a derived name so it is never lost.
// writes: the login of `targetName` takes the place of the live one next.
function refreshCurrent(ctx, targetName, writes) {
  // Token first: the live credential is saved under the profile it BELONGS to. Only when the token
  // is unknown (no exact match, nothing cached) does the label decide, as before.
  let id = null;
  try {
    id = _identity.liveSync(ctx);
  } catch (e) {
    id = null;
  }
  if (id && id.source && id.source !== 'label') {
    // A real account keyflip has no profile for (the endpoint said so): capture it, or the switch
    // would overwrite the only copy of that login.
    if (id.unsaved) {
      try {
        captureVerified(ctx, id);
      } catch (e) {
        /* non-fatal */
      }
      return;
    }
    if (!id.name) return;
    if (id.name === targetName) {
      if (writes) keepLive(ctx, targetName, id.verified);
      return;
    }
    // An OFFLINE match that contradicts the label proves only that profile `id.name` holds this exact
    // token already — re-saving it there changes nothing, and saving it under the label could be the
    // very overwrite P2 exists to stop. Only a verified identity moves a token between names.
    if (id.mismatch && !id.verified) return;
    try {
      const live = ctx.store.getLive();
      if (!id.mismatch) saveAs(ctx, id.name, 'preserve');
      else if (savedIsNewer(ctx, id.name, live)) keepLive(ctx, id.name);
      else keepCli(ctx, id.name, live); // credential only; the label is wrong
    } catch (e) {
      /* non-fatal */
    }
    return;
  }
  const cur = currentEmail(ctx);
  if (!cur) return;
  const acct = (claude.readConfig(ctx.claudeConfigPath) || {}).oauthAccount || {};
  const names = profiles.list(ctx.configDir);
  const uuidOf = (n) => ((profiles.read(ctx.configDir, n) || {}).oauthAccount || {}).accountUuid;
  // An exact match first: two accounts can be saved for one person.
  const same = [
    (n) => profiles.email(ctx.configDir, n) === cur,
    (n) => !!acct.accountUuid && uuidOf(n) === acct.accountUuid,
    (n) => profiles.sameEmail(profiles.email(ctx.configDir, n), cur),
  ];
  const labelled = same.map((is) => names.find(is)).find(Boolean);
  if (labelled) {
    if (labelled === targetName) {
      if (writes) keepLive(ctx, targetName);
      return;
    }
    try {
      saveAs(ctx, labelled, 'preserve');
    } catch (e) {
      /* non-fatal */
    }
    return;
  }
  // Current account isn't saved yet — capture it so its token survives the switch.
  try {
    addCurrent(ctx);
  } catch (e) {
    /* non-fatal */
  }
}

// Save a live login the profile endpoint named but no profile holds, under a name derived from the
// email the ENDPOINT gave (never the label's, which may be another account's). The label's richer
// metadata is used only when it names this same account.
function captureVerified(ctx, id) {
  if (!id || !id.email) return null;
  const name = autoName(ctx, id.email);
  const label = claude.currentAccount(claude.readConfig(ctx.claudeConfigPath));
  if (label && label.email && String(label.email).toLowerCase() === String(id.email).toLowerCase()) {
    saveAs(ctx, name);
    return name;
  }
  const blob = ctx.store.getLive();
  if (!blob) return null;
  keepCli(ctx, name, blob);
  /** @type {any} */
  const oa = { emailAddress: id.email };
  if (id.accountUuid) oa.accountUuid = id.accountUuid;
  if (id.org) oa.organizationUuid = id.org;
  profiles.write(ctx.configDir, { name: name, email: id.email, userID: '', oauthAccount: oa, savedAt: ctx.now() });
  _identity.noteSaved(ctx, name, blob);
  return name;
}

// Before any switch that can wait for the network: ask the profile endpoint whose login is live
// (once per token, cached), so the outgoing token is preserved under the account it belongs to and
// not under whatever ~/.claude.json says. Never throws; offline it changes nothing.
async function prepareSwitch(ctx, opts) {
  opts = opts || {};
  try {
    return await _identity.resolveLive(ctx, { fetch: opts.fetch || ctx.fetch, timeoutMs: opts.timeoutMs || 4000 });
  } catch (e) {
    return null;
  }
}

function doSwitch(ctx, name) {
  refreshCurrent(ctx, name, true);
  applyProfile(ctx, name);
}

/**
 * Switch to a named profile, preserving the current account first.
 * @param {import('./context.js').KeyflipContext} ctx - Application context.
 * @param {string} name - Profile name to switch to.
 * @param {object} [opts] - Optional switch options.
 * @returns {{ cli: boolean }} Whether the CLI login was switched.
 */
function performSwitch(ctx, name, opts) {
  // getProfile still throws on a locked keychain (that must not read as "no CLI login"); a profile
  // whose only CLI credential is a `--long-lived` token still counts as having one.
  const hasCli = !!ctx.store.getProfile(name) || !!_longtoken.pick(ctx.store, name).blob;
  // A saved login that is a copy of another account's token: the switch would change the label and
  // nothing else (the same account keeps paying). Refused, loudly, before anything is written.
  const dup = hasCli && !(opts && /** @type {any} */ (opts).allowDuplicate) ? _dupcred.switchRefusal(ctx, name) : null;
  if (dup) {
    _ledger.append(ctx, {
      kind: 'switch.fail',
      tool: 'claude',
      surface: 'cli',
      account: name,
      result: 'refused-duplicate',
      reason: dup.reason,
    });
    const err = new Error(dup.reason);
    /** @type {any} */ (err).code = 'EDUPCRED';
    throw err;
  }
  if (hasCli) {
    doSwitch(ctx, name);
    _livesince.writeLiveSince(ctx, opts);
  } else refreshCurrent(ctx, name); // still preserve the current CLI account's tokens
  // The ONE canonical "this account is now live" record. Switches reach here from the CLI, the
  // menu, the TUI, MCP, fleet and autoswitch; each caller adds its own flavour of message, so a
  // reader that wants the full timeline (attrib.js) must not have to know all of them. Written
  // after the switch lands: a switch that threw never gets here. Name only — never a token.
  _log.log('active -> ' + name);
  _ledger.append(ctx, {
    kind: 'switch.swap',
    tool: 'claude',
    surface: 'cli',
    account: name,
    result: hasCli ? 'ok' : 'no-cli-login',
    reason: (opts && /** @type {any} */ (opts).reason) || null,
  });
  return { cli: hasCli };
}

/**
 * List all saved profiles with their index, name, email, active status, enabled state, and duplicate info.
 * @param {import('./context.js').KeyflipContext} ctx - Application context.
 * @returns {{ index: number, name: string, email: string, active: boolean, enabled: boolean, duplicateOf: string | null }[]} Profile list.
 */
function listProfiles(ctx) {
  const cur = currentEmail(ctx);
  // The active row is the account the LIVE TOKEN belongs to (offline: cache or exact match); the
  // ~/.claude.json label decides only when the token is unknown.
  let byToken = null;
  try {
    const id = _identity.liveSync(ctx);
    if (id.source && id.source !== 'label') byToken = id.name || '';
  } catch (e) {
    byToken = null;
  }
  return profiles.list(ctx.configDir).map(function (name, i) {
    const email = profiles.email(ctx.configDir, name);
    return {
      index: i + 1,
      name: name,
      email: email,
      active: byToken !== null ? name === byToken : !!email && email === cur,
      enabled: profiles.isEnabled(ctx.configDir, name),
      duplicateOf: profiles.duplicateOf(ctx.configDir, name),
    };
  });
}

// Is `name` the account the live CLI login belongs to? By token when the token is known, else by
// label (listProfiles' rule). A label that names another account must never make a switch a no-op.
function isActive(ctx, name) {
  return listProfiles(ctx).some(function (e) {
    return e.name === name && e.active;
  });
}

// Is `name` live with a login that needs no switch? Its saved one can be older than what Claude renewed, and a switch
// would put that in its place. Not so when the live one is gone or cannot renew, or the saved one is newer.
function isLiveAlready(ctx, name) {
  try {
    const live = ctx.store.getLive();
    return !!live && _capturekeep.cliCanRenew(live) && isActive(ctx, name) && !savedIsNewer(ctx, name, live);
  } catch {
    return false;
  }
}

/**
 * Enable or disable a profile for automatic rotation and failover proxy routing.
 * @param {import('./context.js').KeyflipContext} ctx - Application context.
 * @param {string} name - Profile name.
 * @param {boolean} enabled - True to enable, false to disable.
 * @returns {object} Updated profile metadata.
 */
function setProfileEnabled(ctx, name, enabled) {
  const res = profiles.setEnabled(ctx.configDir, name, enabled);
  _log.log((enabled ? 'enable' : 'disable') + ' -> ' + name);
  return res;
}

// Resolve a user argument to a profile name.
//  - a pure number is the 1-based menu index (matches what `list` shows);
//  - anything else must be an exact profile name.
function resolveProfile(ctx, arg) {
  if (arg == null) return null;
  arg = String(arg);
  const names = profiles.list(ctx.configDir);
  if (/^[0-9]+$/.test(arg)) {
    const i = parseInt(arg, 10);
    return i >= 1 && i <= names.length ? names[i - 1] : null;
  }
  return names.indexOf(arg) !== -1 ? arg : null;
}

// What a removal takes, for the question before it (the command and the menu).
const REMOVAL = 'Its saved logins (CLI, desktop app, browsers) and their backups are removed for good.';

/**
 * Why a profile must not be removed now unless the removal is forced: something that runs is using its login. The
 * command, the menu and the MCP tool all ask this first.
 * @param {import('./context.js').KeyflipContext} ctx - Application context.
 * @param {string} name - Profile name.
 * @returns {string | null} What uses it and what to do about it, or null.
 */
function removalBlocker(ctx, name) {
  const em = profiles.email(ctx.configDir, name);
  if ((em && em === currentEmail(ctx)) || isActive(ctx, name)) {
    const live = claudeInstances(ctx.home);
    if (live.length) {
      const pids = live.map((i) => i.pid).join(', ');
      return `'${em || name}' is the account ${live.length} running Claude session(s) are using (pid ${pids}) — close them first`;
    }
  }
  if (_identity.parallelSession(ctx, name))
    return `a parallel session of '${name}' is running (keyflip run ${name}) — close it first`;
  if (_identity.jobAccounts(ctx)[name])
    return `a keyflip job is running on '${name}' (see: keyflip run list) — stop it or let it end first`;
  return null;
}

function savedLoginOf(ctx, name) {
  try {
    return ctx.store.getProfile(name);
  } catch {
    return null; // the Keychain does not answer: the identity in the folder decides
  }
}

/**
 * Remove a profile: its metadata and every login keyflip saved for it (CLI, desktop app, browsers) with their
 * backups. A non-secret tombstone is recorded so historical attribution and re-add label/tier recovery work.
 * The profile record goes last: a removal that was cut is finished by the next one.
 * @param {import('./context.js').KeyflipContext} ctx - Application context.
 * @param {string} name - Profile name to remove.
 * @returns {{ stays: Array<{ path: string, why: string }> }} what is still on this machine and holds, or may hold, its login.
 */
function removeProfile(ctx, name) {
  const meta = profiles.read(ctx.configDir, name);
  if (meta) {
    profiles.recordTombstone(ctx.configDir, meta, typeof ctx.now === 'function' ? ctx.now() : undefined);
  }
  const longLived = _longtoken.storeName(name); // its one-year token, if it had one
  // The job directories first: while the record is there, accountdir.syncBack saves the login it finds in one.
  const inDirs = _accountdir.forget(ctx, name, {
    run: /** @type {any} */ (ctx).run,
    oauthAccount: _session.savedIdentity(ctx, name),
    login: savedLoginOf(ctx, name),
  });
  const copies = [].concat(
    _capturekeep.forgetAccount(ctx, name),
    _browser.forgetAccount(ctx.configDir, name),
    _sync.forgetAccount(ctx, name, meta && meta.email),
    _importbackup.forgetAccount(ctx, name, meta && meta.email),
  );
  // Before the store's own files go: they tell whose the Keychain items are.
  const inKeychain = forgetKeychainLogins(ctx, name, [name, longLived]);
  let longGone;
  try {
    longGone = ctx.store.delProfile(longLived);
  } catch (e) {
    longGone = false; // named below
  }
  const gone = ctx.store.delProfile(name);
  profiles.remove(ctx.configDir, name);
  return {
    stays: [].concat(
      gone === false ? storeCopies(ctx, name) : [],
      longGone === false ? storeCopies(ctx, longLived) : [],
      inKeychain,
      copies,
      inDirs,
      desktopCopies(ctx),
    ),
  };
}

// macOS with the file store: what the Keychain still holds under `slots`, from before Claude had a credentials file.
// The name may have been another account's then, also when the file store has nothing of this one: a login goes only
// when it is certainly this account's, everything else is named.
// -> what stays: [{ path, why }]
function forgetKeychainLogins(ctx, name, slots) {
  const kc = _stores.keychainBeside(ctx);
  if (!kc) return [];
  const stays = [];
  slots.forEach(function (slot) {
    try {
      const held = kc.getProfile(slot);
      if (held === null) return;
      if (!_identity.isLoginOf(ctx, name, held, ctx.store.getProfile(slot))) {
        stays.push({
          path: 'keyflip:' + slot,
          why: "an older login in the Keychain that may be another account's; look for it in Keychain Access",
        });
        return;
      }
      if (!kc.delProfile(slot)) stays.push(unconfirmedItem(slot));
    } catch (e) {
      if (!(e && /** @type {any} */ (e).code === 'EKEYCHAIN')) throw e;
      stays.push(unconfirmedItem(slot));
    }
  });
  return stays;
}

function unconfirmedItem(slot) {
  return {
    path: 'keyflip:' + slot,
    why: 'the Keychain did not confirm that this item is gone; look for it in Keychain Access',
  };
}

// The credential store did not confirm that the login under `slot` is gone: where a copy of it may be.
function storeCopies(ctx, slot) {
  const file = path.join(ctx.configDir, 'creds', slot + '.cred');
  const inFile = ctx.store.type === 'file';
  const out = [];
  if (inFile || fs.existsSync(file)) out.push({ path: file, why: 'could not be removed' });
  if (!inFile) out.push(unconfirmedItem(slot));
  return out;
}

// The copies a desktop switch makes of the app's own files carry no account name, so nobody can tell whose they are.
function desktopCopies(ctx) {
  const dir = path.join(ctx.configDir, 'backups');
  let n = 0;
  try {
    n = fs.readdirSync(dir).filter((f) => /^(?:cookies|config)-\d{4}-/.test(f)).length;
  } catch {
    /* none */
  }
  return n
    ? [{ path: dir, why: n + ' desktop app backup(s) that do not say whose login they hold; new ones replace them' }]
    : [];
}

export {
  currentEmail,
  saveAs,
  uniqueName,
  autoName,
  addCurrent,
  applyProfile,
  refreshCurrent,
  doSwitch,
  performSwitch,
  prepareSwitch,
  captureVerified,
  listProfiles,
  isActive,
  isLiveAlready,
  setProfileEnabled,
  resolveProfile,
  REMOVAL,
  removalBlocker,
  removeProfile,
};
