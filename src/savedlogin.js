// @ts-check
// The one way to write, replace or remove a saved login.
//
// A saved login is the copy of one account's sign-in on one surface: a few files, or a folder. Going back to a lost one
// needs a person at a sign-in page, and the next copy to be written may be somebody else's. So no module decides that by
// itself; each says what it has, and the rule is here:
//   1. A login is written only when it is the account's: shown to be (owner 'account'), or a person named the account
//      (owner 'person'). Else nothing is written.
//   2. One that holds no sign-in (signed out, damaged, empty) is never written.
//   3. What is there already is copied to <configDir>/kept-logins/<account>/<kind>/<stamp>/ first, and that copy is read
//      back. When it cannot be read or cannot be copied, nothing is written.
//   4. Kept copies are deleted only when a newer copy of the SAME login took their place (the last few of those stay), or
//      when a person removes the account. One that may be the only copy of a login is never deleted: a person is told
//      where it is.
// Every answer that is not `ok` has a `detail`, a sentence for the person: say it.
//
// test/saved-login-writes.test.js fails for a write that goes around this module.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { stageWrite } from './fsutil.js';
import { causeOf, isMissing } from './readfault.js';

const ROOT = 'kept-logins';
const NOTE = 'kept.json';
const KEEP_RENEWED = 3;
// The place of the logins that nobody knows the owner of. No account can have this name.
const NOBODY = '.unknown';
const OWNERS = ['account', 'person'];

/**
 * @typedef {{ account: string, kind: string, parts: Record<string, string> }} Login
 *   parts: what the login consists of, and where each part is saved: { 'token.json': '/…/token.json' }.
 * @typedef {string | Buffer | null | { folder: string }} Content
 *   the content of a part; null: this login has no such part; folder: a finished folder beside the place, moved there.
 */

const segment = (s) => String(s == null ? '' : s).replace(/[^A-Za-z0-9._-]/g, '_') || '_';

function keptDir(ctx, account, kind) {
  return path.join(ctx.configDir, ROOT, segment(account || NOBODY), segment(kind));
}

function nowIso(ctx) {
  const v = ctx && typeof ctx.now === 'function' ? ctx.now() : null;
  const at = v ? new Date(v) : new Date();
  return (isNaN(at.getTime()) ? new Date() : at).toISOString();
}

function refuse(reason, detail) {
  return { ok: false, reason: reason, detail: detail };
}

function stop(reason, detail) {
  return Object.assign(new Error(detail), { reason: reason });
}

// ---- reading ---------------------------------------------------------------------------------------

// What is at `p`: null when nothing is, else a Buffer, or for a folder { folder, files: Map(rel -> Buffer) }. Throws when
// something is there and cannot be read: that is no empty place.
function readPlace(p) {
  let st;
  try {
    st = fs.lstatSync(p);
    if (!st.isDirectory()) return fs.readFileSync(p);
    return { folder: p, files: readFolder(p, '', new Map()) };
  } catch (e) {
    if (isMissing(e) && !st) return null;
    throw stop('unreadable', p + ' is there and cannot be read (' + causeOf(e) + ')');
  }
}

// LOCK: always empty, and locked on Windows while its program is open. Links and sockets are never followed.
function readFolder(root, rel, out) {
  fs.readdirSync(path.join(root, rel), { withFileTypes: true }).forEach(function (e) {
    const at = path.join(rel, e.name);
    if (e.isDirectory()) readFolder(root, at, out);
    else if (e.isFile() && e.name !== 'LOCK') out.set(at, fs.readFileSync(path.join(root, at)));
  });
  return out;
}

function isEmptyPart(c) {
  if (c == null) return true;
  if (typeof c === 'string' || Buffer.isBuffer(c)) return !String(c).trim();
  return !!c.files && ![...c.files.values()].some((b) => b.length);
}

function sumOf(c) {
  const h = crypto.createHash('sha256');
  if (typeof c === 'string' || Buffer.isBuffer(c)) return h.update(c).digest('hex');
  [...c.files.keys()].sort().forEach(function (rel) {
    h.update(JSON.stringify([rel.split(path.sep).join('/'), c.files.get(rel).length])).update(c.files.get(rel));
  });
  return h.digest('hex');
}

function sumsOf(parts) {
  const out = {};
  Object.keys(parts)
    .filter((n) => !isEmptyPart(parts[n]))
    .sort()
    .forEach((n) => (out[n] = sumOf(parts[n])));
  return out;
}
const sameSums = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---- the kept copies -------------------------------------------------------------------------------

function readNote(dir) {
  try {
    const n = JSON.parse(fs.readFileSync(path.join(dir, NOTE), 'utf8'));
    return n && typeof n === 'object' && n.sums ? n : null;
  } catch {
    return null;
  }
}

// The kept copies of an account and kind, oldest first: [{ dir, stamp, note }]. note null: it says nothing about itself,
// so it counts as one that may be the only copy. A folder that a cut run left unfinished is none. Throws when the list
// cannot be read.
function list(ctx, account, kind) {
  const base = keptDir(ctx, account, kind);
  let names;
  try {
    names = fs.readdirSync(base, { withFileTypes: true });
  } catch (e) {
    if (isMissing(e)) return [];
    throw stop('unreadable', base + ' cannot be read (' + causeOf(e) + ')');
  }
  return names
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => ({ dir: path.join(base, e.name), stamp: e.name, note: readNote(path.join(base, e.name)) }))
    .sort((a, b) => (a.stamp < b.stamp ? -1 : 1));
}

function writePart(dest, c) {
  if (typeof c === 'string' || Buffer.isBuffer(c)) return fs.writeFileSync(dest, c, { mode: 0o600 });
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  c.files.forEach(function (buf, rel) {
    fs.mkdirSync(path.dirname(path.join(dest, rel)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dest, rel), buf, { mode: 0o600 });
  });
}

// Copy a login (parts: { name: content }) to the kept ones and read it back. renewed: a newer copy of the same login is
// about to take its place. -> the folder; one that holds the same already is used again. Throws when it is not there
// afterwards, whole.
function keepParts(ctx, account, kind, parts, why, renewed) {
  const sums = sumsOf(parts);
  const twin = list(ctx, account, kind).find((k) => k.note && sameSums(k.note.sums, sums) && holdsStill(k));
  if (twin) {
    // Kept once as one that a newer one followed, and needed now as itself: it is not to be cleared away any more.
    if (twin.note.renewed && !renewed) writeNote(twin.dir, Object.assign({}, twin.note, { renewed: false, why: why }));
    return twin.dir;
  }
  const base = keptDir(ctx, account, kind);
  clearUnfinished(base);
  const at = nowIso(ctx);
  const stamp = at.replace(/[:.]/g, '-');
  const tmp = path.join(base, '.unfinished-' + process.pid + '-' + crypto.randomBytes(4).toString('hex'));
  try {
    fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
    Object.keys(sums).forEach((n) => writePart(path.join(tmp, segment(n)), parts[n]));
    writeNote(tmp, { at: at, account: account || null, kind: kind, why: why, renewed: !!renewed, sums: sums });
    if (!holdsStill({ dir: tmp, note: { sums: sums } })) throw new Error('the copy does not read back');
    let dir = path.join(base, stamp);
    for (let n = 2; fs.existsSync(dir); n++) dir = path.join(base, stamp + '-' + n);
    fs.renameSync(tmp, dir);
    return dir;
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw stop('not-kept', 'the login that is there could not be copied to ' + base + ' (' + causeOf(e) + ')');
  }
}

// What a run that was cut while it copied has left. The login itself was still in its place then.
function clearUnfinished(base) {
  let names = [];
  try {
    names = fs.readdirSync(base);
  } catch {
    return;
  }
  names.forEach(function (n) {
    const m = /^\.unfinished-(\d+)-/.exec(n);
    if (!m) return;
    try {
      process.kill(Number(m[1]), 0);
    } catch (e) {
      if (e && e.code === 'ESRCH') rmQuiet(path.join(base, n));
    }
  });
}

function writeNote(dir, note) {
  stageWrite(path.join(dir, NOTE), JSON.stringify(note, null, 2) + '\n', 0o600).put();
}

function holdsStill(k) {
  try {
    return Object.keys(k.note.sums).every((n) => sumOf(readPlace(path.join(k.dir, segment(n)))) === k.note.sums[n]);
  } catch {
    return false;
  }
}

// Of the copies that a newer one of the same login followed, the last few stay. The others are never touched here.
function clearRenewed(ctx, account, kind) {
  const old = list(ctx, account, kind).filter((k) => k.note && k.note.renewed === true);
  old.slice(0, Math.max(0, old.length - KEEP_RENEWED)).forEach(function (k) {
    try {
      fs.rmSync(k.dir, { recursive: true, force: true });
    } catch {
      /* it goes the next time */
    }
  });
}

// ---- the three things a module may do --------------------------------------------------------------

function readSaved(login) {
  const was = {};
  Object.keys(login.parts).forEach((n) => (was[n] = readPlace(login.parts[n])));
  return was;
}

/**
 * Write `next` as the saved login of login.account.
 * how.owner: 'account' (something shows that it is that account's), 'person' (a person named the account), else null, and
 *   how.why says what is not clear.
 * how.holds: does it hold a sign-in that can be used? Say false, never leave it out.
 * how.same: is it the login that is saved there, gone on (renewed)? Only when that is shown; the default is no.
 * @param {any} ctx
 * @param {Login} login
 * @param {Record<string, Content>} next  the content of every part of `login`
 * @param {{ owner: string | null, holds: boolean, same?: boolean, why?: string }} how
 * @returns {{ ok: boolean, wrote?: boolean, kept?: string | null, reason?: string, detail?: string }}
 *   kept: where the login is that it took the place of. reason: unclear | empty | unreadable | not-kept | not-written.
 */
function save(ctx, login, next, how) {
  const names = Object.keys(login.parts);
  if (typeof how.holds !== 'boolean') throw new TypeError('savedlogin.save: how.holds is missing');
  if (names.some((n) => next[n] === undefined)) throw new TypeError('savedlogin.save: a part is missing');
  const what = 'the ' + login.kind + ' login saved as ' + login.account;
  if (OWNERS.indexOf(String(how.owner)) === -1)
    return refuse('unclear', what + ' stays: ' + (how.why || 'it is not clear whose the new one is'));
  try {
    const now = {};
    names.forEach(function (n) {
      const c = next[n];
      now[n] = c && typeof c === 'object' && !Buffer.isBuffer(c) ? readPlace(c.folder) : c;
    });
    if (!how.holds || names.every((n) => isEmptyPart(now[n])))
      return refuse('empty', what + ' stays: ' + (how.why || 'the new one holds no sign-in'));
    putBackCut(login);
    keepLeftOver(ctx, login);
    const was = readSaved(login);
    if (sameSums(sumsOf(was), sumsOf(now)) && names.every((n) => (was[n] == null) === (now[n] == null)))
      return { ok: true, wrote: false, kept: null };
    const hadOne = names.some((n) => !isEmptyPart(was[n]));
    const kept = hadOne
      ? keepParts(ctx, login.account, login.kind, was, how.same ? 'renewed' : 'replaced', how.same === true)
      : null;
    putParts(login, next, was);
    if (kept && how.same === true) clearRenewed(ctx, login.account, login.kind);
    return { ok: true, wrote: true, kept: kept };
  } catch (e) {
    if (!e.reason) throw e;
    return refuse(e.reason, what + ' stays, and the new one was not saved: ' + e.message);
  }
}

// All parts or none. The old ones are in the kept copy by now.
function putParts(login, next, was) {
  const names = Object.keys(login.parts);
  const staged = {};
  const done = [];
  const isFolder = (c) => !!c && typeof c === 'object' && !Buffer.isBuffer(c);
  try {
    names.forEach(function (n) {
      const c = next[n];
      if (c != null && !isFolder(c)) staged[n] = stageWrite(login.parts[n], /** @type {any} */ (c), 0o600);
    });
    names.forEach(function (n) {
      const place = login.parts[n];
      const c = next[n];
      done.push(n);
      if (staged[n]) {
        staged[n].put();
        delete staged[n];
      } else {
        if (was[n] != null) fs.renameSync(place, place + '.old');
        if (isFolder(c)) fs.renameSync(/** @type {any} */ (c).folder, place);
      }
    });
  } catch (e) {
    const back = done.filter((n) => !putBack(login.parts[n], was[n]));
    throw stop(
      'not-written',
      causeOf(e) + (back.length ? '; ' + back.map((n) => login.parts[n]).join(' and ') + ' could not be put back' : ''),
    );
  } finally {
    Object.keys(staged).forEach((n) => rmQuiet(staged[n].tmp));
  }
  names.forEach((n) => rmQuiet(login.parts[n] + '.old'));
}

function putBack(place, was) {
  try {
    if (was == null) fs.rmSync(place, { recursive: true, force: true });
    else if (Buffer.isBuffer(was)) stageWrite(place, was, 0o600).put();
    else if (fs.existsSync(place + '.old')) {
      fs.rmSync(place, { recursive: true, force: true });
      fs.renameSync(place + '.old', place);
    }
    return true;
  } catch {
    return false;
  }
}

function rmQuiet(p) {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch {
    /* a leftover that is in the kept copy too */
  }
}

// A run that was cut between two renames left the login under its `.old` name. Every reader of a folder asks for this
// first.
function putBackCut(login) {
  Object.keys(login.parts).forEach(function (n) {
    const place = login.parts[n];
    if (readKind(place) === null && readKind(place + '.old') !== null) fs.renameSync(place + '.old', place);
  });
}
// Both names are there: the run was cut later, or the `.old` one is from a version that kept no copies.
function keepLeftOver(ctx, login) {
  const old = {};
  Object.keys(login.parts).forEach(function (n) {
    const c = readPlace(login.parts[n] + '.old');
    if (c != null) old[n] = c;
  });
  if (Object.keys(old).some((n) => !isEmptyPart(old[n])))
    keepParts(ctx, login.account, login.kind, old, 'replaced', false);
  Object.keys(old).forEach((n) => fs.rmSync(login.parts[n] + '.old', { recursive: true, force: true }));
}
function readKind(p) {
  try {
    return fs.lstatSync(p).isDirectory() ? 'folder' : 'file';
  } catch (e) {
    if (isMissing(e)) return null;
    throw stop('unreadable', p + ' cannot be looked at (' + causeOf(e) + ')');
  }
}

/**
 * A login that is about to be written over where a program has it (the live one), and that no save() took: copy it to the
 * kept ones. account null: nobody knows whose it is.
 * @param {any} ctx
 * @param {string | null} account
 * @param {string} kind
 * @param {Record<string, Content>} parts
 * @returns {{ ok: boolean, kept?: string | null, reason?: string, detail?: string }} not ok: do not write over it.
 */
function keep(ctx, account, kind, parts) {
  try {
    const now = {};
    Object.keys(parts).forEach(function (n) {
      const c = parts[n];
      now[n] = c && typeof c === 'object' && !Buffer.isBuffer(c) ? readPlace(c.folder) : c;
    });
    if (Object.keys(now).every((n) => isEmptyPart(now[n]))) return { ok: true, kept: null };
    return { ok: true, kept: keepParts(ctx, account, kind, now, 'replaced in place', false) };
  } catch (e) {
    if (!e.reason) throw e;
    return refuse(e.reason, e.message);
  }
}

/**
 * Take a saved login away. how.person: a person removes this account: the login is deleted, and so are the kept copies
 * that a newer one of the same login followed; the others may be somebody's only copy, and `stays` names them. Without a
 * person it goes to the kept ones.
 * @param {any} ctx
 * @param {Login} login
 * @param {{ person: boolean }} how
 * @returns {{ ok: boolean, kept?: string | null, stays?: { path: string, why: string }[], reason?: string, detail?: string }}
 */
function remove(ctx, login, how) {
  const names = Object.keys(login.parts);
  const stays = [];
  let kept = null;
  try {
    if (!how.person) {
      putBackCut(login);
      keepLeftOver(ctx, login);
      const was = readSaved(login);
      if (names.some((n) => !isEmptyPart(was[n])))
        kept = keepParts(ctx, login.account, login.kind, was, 'removed', false);
    }
    names.forEach(function (n) {
      [login.parts[n], login.parts[n] + '.old'].forEach((p) => fs.rmSync(p, { recursive: true, force: true }));
    });
    if (how.person)
      list(ctx, login.account, login.kind).forEach(function (k) {
        if (k.note && k.note.renewed === true) fs.rmSync(k.dir, { recursive: true, force: true });
        else stays.push({ path: k.dir, why: 'a login that another one took the place of; it may be the only copy' });
      });
    return { ok: true, kept: kept, stays: stays };
  } catch (e) {
    return refuse(e.reason || 'not-removed', e.reason ? e.message : 'it could not be removed (' + causeOf(e) + ')');
  }
}

export { ROOT, NOTE, NOBODY, KEEP_RENEWED, keptDir, list, save, keep, remove, putBackCut };
