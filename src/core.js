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
import * as _loginwrite from './loginwrite.js';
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
    const e = new Error(unsaved(name, r.reason));
    e.code = 'ECAPTUREREFUSED';
    e.why = r.why;
    throw e;
  }
  return r;
}

// Is `saved`, the saved login of `name`, certainly better than `live`, a login of the same account? A session or a job can
// have renewed it since, and then `live` is spent. A full login is better than a one-year token, which only lasts longer.
function savedIsBetter(ctx, name, saved, live) {
  if (!saved || saved === live) return false;
  if (_dupcred.twinsOf(ctx, name).length || _identity.wrongOwnerOf(ctx, name)) return false; // another account's
  if (_longtoken.isLongLived(live) && !_longtoken.isLongLived(saved)) return !_longtoken.isDead(saved);
  const renews = _capturekeep.cliCanRenew(saved);
  if (renews !== _capturekeep.cliCanRenew(live)) return renews;
  if (_longtoken.isLongLived(saved) && !_longtoken.isLongLived(live)) return false;
  const end = _session.expiresOf(live);
  return end > 0 && _session.expiresOf(saved) > end;
}

function messageOf(e) {
  return String((e && e.message) || e);
}

function unsaved(name, why) {
  return "not saved for '" + name + "': " + why;
}

// `keyflip add` saves nothing, and the person has to choose.
function refusedAdd(why) {
  /** @type {any} */
  const e = new Error(why);
  e.code = 'ECAPTUREREFUSED';
  e.why = 'doubt';
  return e;
}

function stopped(why) {
  /** @type {any} */
  const e = new Error('the switch was stopped before any login was replaced: ' + why);
  e.code = 'EKEEPLOGIN';
  return e;
}

// A switch is about to write over the live login, and it is not saved as the one of `name`: keep a copy in the backups of
// `name`. Throws when that fails: it can be the only copy.
// own: it is known to be the login of `name`, and may be the newer one, so a plain `restore-capture` offers it.
// why: why it is not saved, when the person has to know. -> the line for the person, or null
function keepLive(ctx, name, live, own, why) {
  if (_loginwrite.isSaved(ctx, name, live)) return null;
  try {
    _loginwrite.copyFirst(ctx, name, live, !own, 'the login that is live');
  } catch (e) {
    throw stopped((why ? why + '; ' : '') + messageOf(e));
  }
  _log.log('switch: the login that was live is kept in the backups of ' + name);
  if (!why) return null;
  return why + '; the login that was live is kept in the backups (see: keyflip restore-capture ' + name + ' --list)';
}

// Before a switch writes over `live`, which is known to be a login of `name`: save it there, or keep a copy when the saved
// one is better or cannot be read.
// o.stays: the switch goes to this same account. o.verified: the account server named it. o.wrongLabel: ~/.claude.json
// names another account, so only the credential is saved. -> the line for the person, or null
function saveLive(ctx, name, live, o) {
  if (o.stays && _loginwrite.isSaved(ctx, name, live)) return null;
  let saved;
  try {
    saved = ctx.store.getProfile(name);
  } catch (e) {
    return keepLive(ctx, name, live, false, unsaved(name, 'its saved login could not be read (' + messageOf(e) + ')'));
  }
  const elsewhere = !o.wrongLabel && dupTwins(ctx, name, live).length > 0; // saveAs says so and saves nothing
  if (!elsewhere && savedIsBetter(ctx, name, saved, live)) return keepLive(ctx, name, live, o.stays && o.verified);
  try {
    if (o.wrongLabel) keepCli(ctx, name, live);
    else saveAs(ctx, name, 'preserve');
    return null;
  } catch (e) {
    const why = e && /** @type {any} */ (e).why;
    if (why === 'no-backup' || (o.stays && why !== 'no-renew')) throw stopped(messageOf(e));
    return keepLive(ctx, name, live, false, why ? messageOf(e) : unsaved(name, messageOf(e)));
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
  const prev = profiles.read(ctx.configDir, name) || {};
  // A switch saves the same account again: a label that says less does not take away the ids that tell it apart.
  const oa = Object.assign({}, why === 'preserve' ? prev.oauthAccount : null, cfg.oauthAccount);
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

// A name of its own for an account that is not saved yet, also when the same e-mail is saved for another organization.
function freeName(ctx, email) {
  let name = autoName(ctx, email);
  for (let n = 2; profiles.exists(ctx.configDir, name); n++) name = profiles.sanitizeName(email) + '-' + n;
  return name;
}

// A name the person gives to an account that is not saved yet.
function checkNewName(ctx, name) {
  if (!profiles.isValidName(name)) {
    throw new Error("invalid profile name: '" + name + "' (allowed: A-Z a-z 0-9 . _ -)");
  }
  if (profiles.exists(ctx.configDir, name)) {
    throw new Error(
      "profile '" +
        name +
        "' already exists for " +
        (profiles.email(ctx.configDir, name) || 'another account') +
        '; choose another name.',
    );
  }
}

// "Find & save": detect the logged-in account and store it, auto-naming from the
// email. If it's already saved (matched by email or accountUuid), refresh its tokens instead.
function addCurrent(ctx, nameOverride) {
  // The TOKEN decides which saved account this login is. When it belongs to a saved profile but
  // ~/.claude.json carries another account's label, refresh THAT profile's credential and leave
  // both metas alone — saving it under the label is how one account's token ended up in another's.
  const id = _identity.liveSync(ctx);
  // Offline, only when the label names ANOTHER SAVED account: a label naming an unsaved email is a new
  // account being added, whatever a fixture's recycled token says. What the endpoint said counts also against
  // such a label, and against a name given by the person.
  const otherLabel = id.verified && profiles.sameEmail(id.email, id.labelEmail) !== true;
  const other = id.mismatch && id.name && id.labelName !== id.name && (id.labelName || (otherLabel && id.labelEmail));
  if (other && (!nameOverride || id.verified)) {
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
  if (id.verified && id.unsaved && (id.labelName || (otherLabel && id.labelEmail))) {
    if (nameOverride) checkNewName(ctx, nameOverride);
    const saved = captureVerified(ctx, id, nameOverride);
    if (saved) return { name: saved, email: id.email, refreshed: false, labelMismatch: true };
  }
  const email = currentEmail(ctx);
  if (!email) {
    throw new Error('No logged-in account detected (~/.claude.json has no account). Log in in Claude first.');
  }
  const cfg = claude.readConfig(ctx.claudeConfigPath) || {};
  const liveUuid = (cfg.oauthAccount && cfg.oauthAccount.accountUuid) || '';
  // The endpoint's word, or without one the label, by the rule every switch follows (identity.js).
  let live = null;
  try {
    live = ctx.store.getLive();
  } catch {
    /* saveAs says why */
  }
  const label = _identity.labelOf(ctx, _identity.fingerprints(live));
  let saved = id.verified ? { name: id.name, among: id.among || [], fits: !!id.likely, same: label.same } : label;
  // Nobody can tell which of them it is, or it is one account under two names: the person can say.
  if (nameOverride && saved.fits !== false && saved.among.concat(saved.same).indexOf(nameOverride) !== -1)
    saved = { name: nameOverride, among: [], fits: true, same: [] };
  if (saved.name) {
    const at = label.same.concat(label.name || [], label.fits ? label.among : []);
    // The label is not this account's: only its login is saved, not what the label says.
    if (at.indexOf(saved.name) === -1) keepCli(ctx, saved.name, ctx.store.getLive());
    else saveAs(ctx, saved.name);
    return { name: saved.name, email: email, refreshed: true };
  }
  if (saved.fits)
    throw refusedAdd(
      'it is not certain which saved account the live login belongs to: ' +
        saved.among.join(' or ') +
        '. Nothing was saved; name it, for example: keyflip add ' +
        saved.among[0],
    );

  let name;
  let reusedTombstone = false;
  if (nameOverride) {
    checkNewName(ctx, nameOverride);
    name = nameOverride;
  } else {
    const tomb = profiles.findTombstone(ctx.configDir, email, liveUuid);
    if (tomb && tomb.name && !profiles.exists(ctx.configDir, tomb.name)) {
      name = tomb.name;
      reusedTombstone = true;
    } else {
      name = freeName(ctx, email);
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

// The login a switch to `name` puts in place (longtoken.pick), or null when it has none. Throws when one that would come
// first cannot be read.
function pickLogin(ctx, name) {
  const p = _longtoken.pick(ctx.store, name);
  if (p.fault) throw p.fault;
  return p.blob;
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
// The live login is copied to the backups first when it is saved nowhere (loginwrite.js). owner: whose it is, if known.
function applyProfile(ctx, name, owner) {
  const meta = profiles.read(ctx.configDir, name);
  if (!meta) throw new Error("no such profile: '" + name + "'");
  // The normal login while it is alive or refreshable; the account's one-year `--long-lived` token
  // when the normal login is dead for good (expired, no refresh token). See longtoken.js.
  const blob = pickLogin(ctx, name); // ctx.now() is an ISO string, not ms: wall clock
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

  // Credential first (Claude's real login). What it replaces is held for the rollback if the pointer write fails.
  let prevBlob;
  try {
    prevBlob = _loginwrite.writeLive(ctx, name, blob, owner).prev;
  } catch (e) {
    throw e && /** @type {any} */ (e).code === 'EKEEPLOGIN' ? stopped(messageOf(e)) : e;
  }
  try {
    claude.writeConfig(ctx.claudeConfigPath, cfg);
  } catch (e) {
    if (prevBlob) {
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

// Before a switch, preserve the live account's (possibly rotated) token:
//  - if it is known whose it is (by its token, else by what ~/.claude.json says: identity.js), save it there, also when
//    the switch goes to that same account;
//  - if that account is not saved yet, save it under a derived name so it is never lost;
//  - if nobody can tell, keep a copy in the backups.
// writes: the login of `targetName` takes the place of the live one next. Then this throws when the live login, or the
// one it would replace, cannot be kept, and the switch must not go on.
// -> a line for the person, or null
function refreshCurrent(ctx, targetName, writes) {
  try {
    return keepOutgoing(ctx, targetName, writes);
  } catch (e) {
    if (writes) throw e;
    _log.log('switch: the live login could not be kept: ' + messageOf(e));
    return null;
  }
}

function keepOutgoing(ctx, targetName, writes) {
  let live;
  try {
    live = _loginwrite.readLive(ctx);
  } catch (e) {
    throw stopped(messageOf(e));
  }
  if (!live) return null;
  const id = _identity.liveSync(ctx);
  const byToken = !!id.source && id.source !== 'label';
  if (id.name) {
    const stays = id.name === targetName;
    if (stays && !writes) return null;
    const wrongLabel = byToken && id.mismatch && id.labelName !== id.name;
    // An OFFLINE match that contradicts the label proves only that profile `id.name` holds this exact
    // token already — re-saving it there changes nothing, and saving it under the label could be the
    // very overwrite P2 exists to stop. Only a verified identity moves a token between names.
    if (wrongLabel && !id.verified && !stays) return null;
    return saveLive(ctx, id.name, live, { stays: stays, verified: !!id.verified, wrongLabel: wrongLabel });
  }
  if (id.among) {
    const at = id.among.indexOf(targetName) !== -1 ? targetName : id.among[0];
    const whose = 'the live login was not saved: it is not certain that it belongs to ' + id.among.join(' or ');
    return keepLive(ctx, at, live, false, whose);
  }
  // Not saved yet: capture it, or the switch would overwrite the only copy of that login.
  let why = 'it is not known whose login was live';
  try {
    if (byToken ? captureVerified(ctx, id) : id.labelEmail && addCurrent(ctx)) return null;
  } catch (e) {
    why = 'the live login was not saved: ' + messageOf(e);
  }
  return keepLive(ctx, targetName, live, false, why);
}

// Save a live login the profile endpoint named but no profile holds, under a name derived from the
// email the ENDPOINT gave (never the label's, which may be another account's). The label's richer
// metadata is used only when it names this same account, in the same organization.
function captureVerified(ctx, id, newName) {
  if (!id || !id.email) return null;
  const name = newName || freeName(ctx, id.email);
  const label = (claude.readConfig(ctx.claudeConfigPath) || {}).oauthAccount || {};
  const differ = (x, y) => !!x && !!y && x !== y;
  if (
    profiles.sameEmail(label.emailAddress, id.email) === true &&
    !differ(label.accountUuid, id.accountUuid) &&
    !differ(label.organizationUuid, id.org)
  ) {
    saveAs(ctx, name);
    // The ids the label lacks, or this account cannot be told from its namesake in another organization.
    const saved = profiles.read(ctx.configDir, name);
    const oa = Object.assign({}, saved.oauthAccount);
    if (id.accountUuid && !oa.accountUuid) oa.accountUuid = id.accountUuid;
    if (id.org && !oa.organizationUuid) oa.organizationUuid = id.org;
    profiles.write(ctx.configDir, Object.assign({}, saved, { oauthAccount: oa }));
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

// -> what refreshCurrent has to tell the person, or null
function doSwitch(ctx, name) {
  const note = refreshCurrent(ctx, name, true);
  applyProfile(ctx, name, _identity.liveSync(ctx).name);
  return note;
}

// Would a switch to `name`, the account that is live, put its saved login in the place of the live one? Then the saved one
// is renewed first when it runs out soon. Otherwise it can be spent already, and nobody should try to renew it.
function savedTakesOver(ctx, name) {
  try {
    if (_identity.liveSync(ctx).name !== name) return true;
    return savedIsBetter(ctx, name, ctx.store.getProfile(name), ctx.store.getLive());
  } catch {
    return false; // the switch says what cannot be read
  }
}

// Is the login that is live the one a switch to `name` would put there?
function isLiveLogin(ctx, name) {
  try {
    const live = ctx.store.getLive();
    const next = _longtoken.pick(ctx.store, name).blob;
    const token = _identity.fingerprints(live).access;
    return !!live && (live === next || (!!token && token === _identity.fingerprints(next).access));
  } catch {
    return false;
  }
}

/**
 * Switch to a named profile, preserving the current account first. The account that is live already is no exception: of
 * its two logins, the live one and the saved one, the better one is live and saved afterwards.
 * @param {import('./context.js').KeyflipContext} ctx - Application context.
 * @param {string} name - Profile name to switch to.
 * @param {object} [opts] - Optional switch options.
 * @returns {{ cli: boolean, already?: boolean, note?: string }} cli: the account has a CLI login, and it is live now.
 *   already: that same login was live before. note: a line that the person has to see.
 */
function performSwitch(ctx, name, opts) {
  // getProfile still throws on a locked keychain (that must not read as "no CLI login"); a profile
  // whose only CLI credential is a `--long-lived` token still counts as having one.
  const hasCli = !!ctx.store.getProfile(name) || !!pickLogin(ctx, name);
  // Certainly the live one: when it is only likely (listProfiles), this is a switch like any other.
  const stays = hasCli && _identity.liveSync(ctx).name === name;
  // First, so that a login saved under a wrong name gives way to the account's own live one before it is judged.
  let note = stays ? refreshCurrent(ctx, name, true) : null;
  const already = stays && isLiveLogin(ctx, name);
  // A saved login that is a copy of another account's token: the switch would change the label and
  // nothing else (the same account keeps paying). Refused, loudly, before anything is written.
  const dup =
    hasCli && !already && !(opts && /** @type {any} */ (opts).allowDuplicate)
      ? _dupcred.switchRefusal(ctx, name)
      : null;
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
  if (stays) applyProfile(ctx, name, name);
  else if (hasCli) note = doSwitch(ctx, name);
  else note = refreshCurrent(ctx, name); // still preserve the current CLI account's tokens
  const told = note ? { note: note } : {};
  if (note) {
    _log.log('switch -> ' + name + ': ' + note);
    _ledger.append(ctx, {
      kind: 'needs-human',
      tool: 'keyflip',
      account: name,
      surface: 'claude-login',
      result: 'login-kept-aside',
      reason: note,
    });
  }
  // The login that was live stays: no switch to record, and no new start for the account.
  if (already) return Object.assign({ cli: true, already: true }, told);
  if (hasCli) _livesince.writeLiveSince(ctx, opts);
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
  return Object.assign({ cli: hasCli }, told);
}

/**
 * List all saved profiles with their index, name, email, active status, enabled state, and duplicate info.
 * @param {import('./context.js').KeyflipContext} ctx - Application context.
 * @returns {{ index: number, name: string, email: string, active: boolean, enabled: boolean, duplicateOf: string | null }[]} Profile list.
 */
function listProfiles(ctx) {
  // The active row is the account the LIVE TOKEN belongs to (offline: cache or exact match); the
  // ~/.claude.json label decides only when the token is unknown. When nobody can tell which of several it is, the likely
  // one is shown; no login is saved by that (keepOutgoing).
  const id = _identity.liveSync(ctx);
  const live = id.name || id.likely;
  return profiles.list(ctx.configDir).map(function (name, i) {
    const email = profiles.email(ctx.configDir, name);
    return {
      index: i + 1,
      name: name,
      email: email,
      active: name === live,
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
      if (!_identity.isLoginOf(ctx, name, held, savedLoginOf(ctx, slot))) {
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
  freeName,
  addCurrent,
  applyProfile,
  refreshCurrent,
  doSwitch,
  performSwitch,
  savedTakesOver,
  prepareSwitch,
  captureVerified,
  listProfiles,
  isActive,
  setProfileEnabled,
  resolveProfile,
  REMOVAL,
  removalBlocker,
  removeProfile,
};
