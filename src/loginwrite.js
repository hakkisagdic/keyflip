// @ts-check
// The one place that writes a Claude login: a saved one (ctx.store.setProfile) or the live one (setLive).
//
//   1. What is there is read first. A read that fails is never "nothing there": nothing is written.
//   2. When another login is there that is saved nowhere else, it is copied to the dated backups (capturekeep.js). When
//      no copy can be made, nothing is written.
//   3. Then the new one is written.
//
// A renewal is the exception: the login it was made from is spent and needs no copy (madeFrom), and the new one exists
// nowhere else, so it goes to the backups when it cannot be saved (keepNew).
// Every refusal is an error with the code EKEEPLOGIN. Nothing here prints or logs a login.
import * as capturekeep from './capturekeep.js';
import * as longtoken from './longtoken.js';
import * as profiles from './profiles.js';
import * as _log from './log.js';

const RETRY_MS = 400; // the live login is read a second time after this

function messageOf(e) {
  return String((e && e.message) || e);
}

function codeOf(e) {
  return ' (' + ((e && e.code) || 'error') + ')';
}

// why: 'no-renew', 'unreadable' or 'no-backup' (capturekeep.saveCli tells them on).
function refused(why, message) {
  const e = /** @type {any} */ (new Error(message));
  e.code = 'EKEEPLOGIN';
  e.why = why;
  return e;
}

// Has nobody anything to lose when `held` goes and `other` stays? The same login, or the same access token without the
// refresh token that `other` has.
function covers(other, held) {
  if (!other || !held) return !held;
  if (other === held) return true;
  const a = longtoken.parseBlob(other);
  const b = longtoken.parseBlob(held);
  return !!a && !!b && !!b.accessToken && a.accessToken === b.accessToken && !b.refreshToken && !!a.refreshToken;
}

// Does the saved account `name` have `blob` already, as its login or its one-year token? One that cannot be read does not
// count.
function isSaved(ctx, name, blob) {
  return [name, longtoken.storeName(name)].some(function (slot) {
    try {
      return covers(ctx.store.getProfile(slot), blob);
    } catch {
      return false;
    }
  });
}

// The live login, asked twice: a Keychain that is busy for a moment does not stop a switch. Throws when both fail.
function readLive(ctx) {
  try {
    return ctx.store.getLive();
  } catch {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_MS);
  }
  try {
    return ctx.store.getLive();
  } catch (e) {
    throw refused(
      'unreadable',
      'the login that is live could not be read (' +
        messageOf(e) +
        '). Unlock the login keychain, or make the credentials file of Claude Code readable, and try again',
    );
  }
}

// Copy `held` to the backups of `name`, unless they hold it. unconfirmed: it may be another account's, so only --from
// offers it. -> the folder; throws when there is no copy.
function copyFirst(ctx, name, held, unconfirmed, what) {
  let dir = null;
  let code = '';
  try {
    dir = unconfirmed
      ? capturekeep.keepUnconfirmed(ctx, name, held).dir
      : capturekeep.newestIs(ctx, name, held) || capturekeep.backupCli(ctx, name, held);
  } catch (e) {
    code = codeOf(e);
  }
  if (!dir) throw refused('no-backup', what + ' could not be copied to the backups' + code);
  return dir;
}

/**
 * Steps 1 and 2 for a saved login: may `blob` be written into the slot?
 * @param {any} ctx
 * @param {string} name the account
 * @param {string} blob the new login
 * @param {{ slot?: string, madeFrom?: string, unconfirmed?: boolean, check?: (prev: string|null) => { ok: boolean, reason?: string } }} [o]
 *   slot: the name in the store, when it is not the account's own; check: a further rule about what is there.
 * @returns {string|null} where the copy of the login that gives way is
 */
function makeRoom(ctx, name, blob, o) {
  const opts = o || {};
  let prev;
  try {
    prev = ctx.store.getProfile(opts.slot || name);
  } catch (e) {
    throw refused('unreadable', 'the saved login could not be read (' + messageOf(e) + ')');
  }
  const v = opts.check ? opts.check(prev) : { ok: true };
  if (!v.ok) throw refused('no-renew', v.reason);
  if (!prev || covers(blob, prev) || prev === opts.madeFrom) return null;
  return copyFirst(ctx, name, prev, opts.unconfirmed, 'the login saved before');
}

/**
 * Write a saved login. Options as in makeRoom. keepNew: it exists nowhere else, so it goes to the backups when it cannot
 * be saved, and the error says so.
 * @returns {{ backup: string|null }}
 */
function writeSaved(ctx, name, blob, o) {
  const opts = o || {};
  try {
    const dir = makeRoom(ctx, name, blob, opts);
    ctx.store.setProfile(opts.slot || name, blob);
    return { backup: dir };
  } catch (e) {
    if (!opts.keepNew) throw e;
    const other = !!opts.slot && opts.slot !== name;
    const kept = keepNew(ctx, name, blob, other);
    const err = refused(
      (e && /** @type {any} */ (e).why) || 'write',
      messageOf(e) + '; ' + keptText(name, kept, other),
    );
    err.kept = kept;
    throw err;
  }
}

// A new login that could not be saved. -> its folder in the backups, or null. yearly: it is the one-year token, which a
// plain restore-capture must not put in the place of the normal login.
function keepNew(ctx, name, blob, yearly) {
  let dir = null;
  try {
    dir = yearly
      ? capturekeep.keepUnconfirmed(ctx, name, blob).dir
      : capturekeep.newestIs(ctx, name, blob) || capturekeep.backupCli(ctx, name, blob);
  } catch {
    /* told by the caller */
  }
  _log.log('a new login of ' + name + ' could not be saved' + (dir ? '; it is kept in the backups' : ' or kept'));
  return dir;
}

function keptText(name, dir, yearly) {
  if (yearly)
    return (
      'the new one-year token ' +
      (dir ? 'is kept in the backups (' + dir + ')' : 'could not be kept in the backups either') +
      '; make a new one with: keyflip login ' +
      name +
      ' --long-lived'
    );
  return dir
    ? 'the new login is kept in the backups; put it back with: keyflip restore-capture ' + name + ' --surface cli'
    : 'the new login could not be kept in the backups either: sign in again with: keyflip login ' + name;
}

// Is `held` in the backups of a saved account, or of `name`?
function isInBackups(ctx, name, held) {
  return [name].concat(profiles.list(ctx.configDir)).some(function (n) {
    try {
      return !!capturekeep.setWith(ctx, n, held);
    } catch {
      return false;
    }
  });
}

/**
 * Put `blob` in the place of the live login. `name`: the account it belongs to; its backups take a login that nobody has.
 * owner: the saved account that the live login is known to belong to (looked at first).
 * @returns {{ prev: string|null }}
 */
function writeLive(ctx, name, blob, owner) {
  const prev = readLive(ctx);
  if (prev && !covers(blob, prev)) {
    const names = profiles.list(ctx.configDir);
    const saved = (owner ? [owner].concat(names) : names).some((n) => isSaved(ctx, n, prev));
    if (!saved && !isInBackups(ctx, name, prev)) {
      copyFirst(ctx, owner || name, prev, true, 'the login that is live');
      _log.log('the login that was live is kept in the backups of ' + (owner || name));
    }
  }
  ctx.store.setLive(blob);
  return { prev: prev };
}

export { covers, isSaved, readLive, copyFirst, makeRoom, writeSaved, keepNew, keptText, writeLive };
