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
//   4. Kept copies are deleted only when a newer copy of the SAME login took their place (the last few of those stay),
//      when the login in them has run out, or when a person removes the account. One that may be the only copy of a login
//      that still works is never deleted: a person is told where it is.
//   5. A command holds keyflip's lock while it writes. What runs without it (a reading) writes through renew(), which
//      brings back no login that was removed or replaced meanwhile.
// Every answer that is not `ok` has a `detail`, a sentence for the person: say it.
//
// test/saved-login-writes.test.js fails for a write that goes around this module.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { stageWrite } from './fsutil.js';
import * as lock from './lock.js';
import { pidAlive } from './pid.js';
import { causeOf, isMissing } from './readfault.js';

const ROOT = 'kept-logins';
const NOTE = 'kept.json';
const KEEP_RENEWED = 3;
// A clock that is a little off must not make a login one that has run out.
const RUN_OUT_MS = 30 * 86400000;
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
    rmQuiet(tmp);
    throw stop('not-kept', 'the login that is there could not be copied to ' + base + ' (' + causeOf(e) + ')');
  }
}

// The half copies in `dir`: `.unfinished-<pid>-*` and `*.tmp-<pid>-*`, of the file `of` when it is given. alive: its
// process runs and may still finish it. Of a dead one nothing is lost: the login itself was still in its place then.
// Throws when `dir` cannot be read.
function halvesIn(dir, of) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if (isMissing(e)) return [];
    throw stop('unreadable', dir + ' cannot be read (' + causeOf(e) + ')');
  }
  return names
    .filter((n) => !of || n.startsWith(of + '.tmp-'))
    .map((n) => ({ path: path.join(dir, n), pid: /^\.unfinished-(\d+)-/.exec(n) || /\.tmp-(\d+)-\d+$/.exec(n) }))
    .filter((h) => h.pid)
    .map((h) => ({ path: h.path, alive: pidAlive(h.pid[1]) }));
}

function clearUnfinished(base) {
  try {
    halvesIn(base).forEach((h) => h.alive || rmQuiet(h.path));
  } catch {
    /* they go the next time */
  }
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
// last: the one kept just now, which is the newest also when the clock went back.
function clearRenewed(ctx, account, kind, last) {
  try {
    const old = list(ctx, account, kind).filter((k) => k.note && k.note.renewed === true && k.dir !== last);
    old.slice(0, Math.max(0, old.length - KEEP_RENEWED + 1)).forEach((k) => rmQuiet(k.dir));
  } catch {
    /* they go the next time */
  }
}

/**
 * Delete the kept copies that are of no use any more: the login in them has run out, or the last few copies of the same
 * sign-in are newer. One that ran out takes the place of none of those few. One that says nothing about its times stays.
 * @param {any} ctx
 * @param {string | null} account
 * @param {string} kind
 * @param {string | null | undefined} last  the folder of the copy made just now: it stays
 * @param {(dir: string) => { signedInAt?: number | null, expiresAt?: number | null } | null | undefined} timesOf
 */
function clearSpent(ctx, account, kind, last, timesOf) {
  try {
    const now = Date.parse(nowIso(ctx));
    const newer = new Map();
    list(ctx, account, kind)
      .filter((k) => k.note)
      .sort((a, b) => Number(b.dir === last) - Number(a.dir === last) || (a.stamp < b.stamp ? 1 : -1))
      .forEach(function (k) {
        const t = timesOf(k.dir);
        if (!t || !t.signedInAt) return;
        const ranOut = !!t.expiresAt && t.expiresAt + RUN_OUT_MS < now;
        const n = newer.get(t.signedInAt) || 0;
        if (!ranOut) newer.set(t.signedInAt, n + 1);
        if (k.dir !== last && (ranOut || n >= KEEP_RENEWED)) rmQuiet(k.dir);
      });
  } catch {
    /* they go the next time */
  }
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
 * @typedef {{ owner: string | null, holds: boolean, same?: boolean, why?: string }} How
 * @param {any} ctx
 * @param {Login} login
 * @param {Record<string, Content>} next  the content of every part of `login`
 * @param {How} how
 * @returns {{ ok: boolean, wrote?: boolean, kept?: string | null, reason?: string, detail?: string }}
 *   kept: where the login is that it took the place of. reason: unclear | empty | unreadable | not-kept | not-written.
 */
function save(ctx, login, next, how) {
  const r = saveAll(ctx, [{ login: login, next: next, how: how }]);
  return r.ok ? Object.assign({ ok: true }, r.saved[0]) : refuse(r.reason, r.detail);
}

/**
 * The same for logins that belong together: all of them are written, or none is.
 * @param {any} ctx
 * @param {{ login: Login, next: Record<string, Content>, how: How }[]} items
 * @returns {{ ok: boolean, saved: { wrote: boolean, kept: string | null }[], reason?: string, detail?: string }}
 */
function saveAll(ctx, items) {
  const no = (login, reason, why) =>
    Object.assign(refuse(reason, 'the ' + login.kind + ' login saved as ' + login.account + ' stays' + why), {
      saved: [],
    });
  let at = items[0] && items[0].login;
  const todo = [];
  try {
    for (const { login, next, how } of items) {
      at = login;
      const names = Object.keys(login.parts);
      if (typeof how.holds !== 'boolean') throw new TypeError('savedlogin.save: how.holds is missing');
      if (names.some((n) => next[n] === undefined)) throw new TypeError('savedlogin.save: a part is missing');
      if (OWNERS.indexOf(String(how.owner)) === -1)
        return no(login, 'unclear', ': ' + (how.why || 'it is not clear whose the new one is'));
      const now = {};
      names.forEach((n) => (now[n] = contentOf(next[n])));
      if (!how.holds || names.every((n) => isEmptyPart(now[n])))
        return no(login, 'empty', ': ' + (how.why || 'the new one holds no sign-in'));
      todo.push({ login: login, next: next, now: now, same: how.same === true, kept: null, wrote: false, was: {} });
    }
    // Every copy first, then the first write.
    for (const t of todo) {
      at = t.login;
      const names = Object.keys(t.login.parts);
      putBackCut(t.login);
      keepLeftOver(ctx, t.login);
      t.was = readSaved(t.login);
      if (sameSums(sumsOf(t.was), sumsOf(t.now)) && names.every((n) => (t.was[n] == null) === (t.now[n] == null)))
        continue;
      t.wrote = true;
      if (names.some((n) => !isEmptyPart(t.was[n])))
        t.kept = keepParts(ctx, t.login.account, t.login.kind, t.was, t.same ? 'renewed' : 'replaced', t.same);
    }
    putParts(
      todo
        .filter((t) => t.wrote)
        .flatMap((t) =>
          Object.keys(t.login.parts).map((n) => ({
            place: t.login.parts[n],
            next: t.next[n],
            was: t.was[n],
            of: t,
          })),
        ),
    );
  } catch (e) {
    if (!e.reason) throw e;
    const t = e.part && e.part.of;
    const copies = e.lost ? todo.map((x) => x.kept).filter(Boolean) : [];
    const where = copies.length ? '. What was there is in ' + copies.join(' and ') : '';
    return no(t ? t.login : at, e.reason, ', and the new one was not saved: ' + e.message + where);
  }
  todo.forEach((t) => t.kept && t.same && clearRenewed(ctx, t.login.account, t.login.kind, t.kept));
  return { ok: true, saved: todo.map((t) => ({ wrote: t.wrote, kept: t.kept })) };
}

function contentOf(c) {
  return isFolder(c) ? readPlace(/** @type {any} */ (c).folder) : c;
}
const isFolder = (c) => !!c && typeof c === 'object' && !Buffer.isBuffer(c);

// All parts or none. The old ones are in the kept copy by now. A part is { place, next, was }; what was done to it is
// noted on it as it happens (moved: the old one has its `.old` name, came: the new folder is in its place), and only that
// is undone: an `.old` that this run did not make is no way back.
function putParts(parts) {
  const staged = new Map();
  const done = [];
  let on = null; // the part that is being worked on: a new file that cannot be prepared is not in `done`
  try {
    parts.forEach(function (p) {
      on = p;
      if (p.next != null && !isFolder(p.next)) staged.set(p, stageWrite(p.place, p.next, 0o600));
    });
    parts.forEach(function (p) {
      on = p;
      done.push(p);
      if (staged.has(p)) {
        staged.get(p).put();
        staged.delete(p);
      } else if (p.next == null && Buffer.isBuffer(p.was)) {
        fs.rmSync(p.place);
      } else {
        if (p.was != null) {
          fs.renameSync(p.place, p.place + '.old');
          p.moved = true;
        }
        if (isFolder(p.next)) {
          fs.renameSync(p.next.folder, p.place);
          p.came = true;
        }
      }
    });
  } catch (e) {
    const lost = done.filter((p) => !putBack(p)).map((p) => p.place);
    throw Object.assign(
      stop('not-written', causeOf(e) + (lost.length ? '; ' + lost.join(' and ') + ' could not be put back' : '')),
      { part: on, lost: lost.length > 0 },
    );
  } finally {
    staged.forEach((x) => rmQuiet(x.tmp));
  }
  parts.forEach((p) => p.moved && rmQuiet(p.place + '.old'));
}

// true: the place is as it was. A new folder goes back to where it came from: it may be the only copy of that login.
function putBack(p) {
  try {
    if (p.came) fs.renameSync(p.place, p.next.folder);
    if (p.moved) fs.renameSync(p.place + '.old', p.place);
    else if (Buffer.isBuffer(p.was)) stageWrite(p.place, p.was, 0o600).put();
    else if (p.was == null && p.next != null && !isFolder(p.next)) fs.rmSync(p.place, { force: true });
    return true;
  } catch {
    return false;
  }
}

function rmQuiet(p) {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch {
    /* it goes the next time, or stays: a leftover, or a login that is in a kept copy too */
  }
}

// A run that was cut between two renames left the login under its `.old` name. Every reader asks here where a saved file
// is now; only who holds the lock gives it its name back (putBackCut).
function placeNow(p) {
  return !fs.existsSync(p) && fs.existsSync(p + '.old') ? p + '.old' : p;
}
function putBackCut(login) {
  Object.keys(login.parts).forEach(function (n) {
    const place = login.parts[n];
    if (readKind(place) !== null || readKind(place + '.old') === null) return;
    try {
      fs.renameSync(place + '.old', place);
    } catch (e) {
      throw stop('unreadable', place + '.old holds the login and cannot get its name back (' + causeOf(e) + ')');
    }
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
  Object.keys(old).forEach(function (n) {
    try {
      fs.rmSync(login.parts[n] + '.old', { recursive: true, force: true });
    } catch (e) {
      throw stop('not-written', login.parts[n] + '.old is in the way and cannot be removed (' + causeOf(e) + ')');
    }
  });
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
    Object.keys(parts).forEach((n) => (now[n] = contentOf(parts[n])));
    if (Object.keys(now).every((n) => isEmptyPart(now[n]))) return { ok: true, kept: null };
    return { ok: true, kept: keepParts(ctx, account, kind, now, 'replaced in place', false) };
  } catch (e) {
    if (!e.reason) throw e;
    return refuse(e.reason, e.message);
  }
}

// The error of a switch that failed after keep() put a login aside: it names the copy (also as `kept`), and it says no more
// that nothing was changed.
function tellKept(e, kept) {
  if (!kept) return e;
  const out = e instanceof Error ? e : new Error(String(e));
  const text = out.message
    .replace(/nothing was changed/g, 'the login in place was not changed')
    .replace(/Nothing was changed/g, 'The login in place was not changed');
  out.message = text.replace(/\.?$/, '.') + ' The login that was in place is kept in ' + kept;
  return Object.assign(out, { kept: kept });
}

// Which login is saved there now, for renew(); null: none, or one that cannot be read.
function markOf(login) {
  try {
    const sums = sumsOf(readSaved(login));
    return Object.keys(sums).length ? JSON.stringify(sums) : null;
  } catch {
    return null;
  }
}

/**
 * The write of a reading, which runs without keyflip's lock: `write` is called under the lock, and only while the login is
 * still there that was there before the reading asked for the new one. It must not wait for a Keychain or a program. When
 * another keyflip has the lock it is left for the next reading.
 * @template T
 * @param {any} ctx
 * @param {Login} login
 * @param {string | null} was  markOf(login) of before
 * @param {() => T} write
 * @returns {T | null} null: nothing was written
 */
function renew(ctx, login, was, write) {
  const held = was === null ? null : lock.tryAcquire(ctx.configDir);
  if (!held) return null;
  try {
    return markOf(login) === was ? write() : null;
  } finally {
    held.release();
  }
}

// What else is on disk of a login that a person removes. go: the kept copies that a newer one of the same login followed,
// what a run that was cut has left, and a copy of nobody's that is this very login. stays: what may be the only copy of a
// login, or somebody else's, and what a running process still writes. Throws when the account's own cannot be listed.
function leftOf(ctx, login) {
  const own = list(ctx, login.account, login.kind);
  const followed = own.filter((k) => k.note && k.note.renewed === true);
  const sums = followed.map((k) => k.note.sums);
  try {
    sums.push(sumsOf(readSaved(login)));
  } catch {
    /* it goes all the same, only no copy can be known by it */
  }
  const isThis = (k) => !!k.note && sums.some((s) => sameSums(s, k.note.sums)) && holdsStill(k);
  const stays = own
    .filter((k) => !followed.includes(k))
    .map((k) => ({ path: k.dir, why: 'a login that another one took the place of; it may be the only copy' }));
  let halves = halvesIn(keptDir(ctx, login.account, login.kind));
  Object.values(login.parts).forEach((p) => (halves = halves.concat(halvesIn(path.dirname(p), path.basename(p)))));
  const nobodys = keptDir(ctx, null, login.kind);
  let loose = [];
  try {
    loose = list(ctx, null, login.kind);
    halves = halves.concat(halvesIn(nobodys));
  } catch (e) {
    stays.push({ path: nobodys, why: e.message });
  }
  const unnamed = loose.filter((k) => !isThis(k)).length;
  const what = login.kind === 'app' ? 'desktop' : login.kind;
  if (unnamed)
    stays.push({
      path: nobodys,
      why: unnamed + ' ' + what + ' login(s) a switch replaced; they do not say whose they are',
    });
  halves
    .filter((h) => h.alive)
    .forEach((h) => stays.push({ path: h.path, why: 'a half copy; the process that writes it is still running' }));
  const go = followed.concat(loose.filter(isThis)).map((k) => k.dir);
  return { go: go.concat(halves.filter((h) => !h.alive).map((h) => h.path)), stays: stays };
}

/**
 * Take saved logins away. how.person: a person removes this account: the login is deleted, and so is all that leftOf()
 * knows as its own; `stays` names the rest, and what could not be deleted once the login was gone. Without a person it goes
 * to the kept ones. how.folder: the account's own folder, which goes with all that is left in it.
 * Not ok: the login is still there, or `detail` says which part of it is gone.
 * @param {any} ctx
 * @param {Login | Login[]} logins
 * @param {{ person: boolean, folder?: string }} how
 * @returns {{ ok: boolean, kept?: string | null, stays?: { path: string, why: string }[], reason?: string, detail?: string }}
 */
function remove(ctx, logins, how) {
  const all = /** @type {Login[]} */ ([].concat(/** @type {any} */ (logins)));
  const aside = [];
  let left = [];
  let kept = null;
  try {
    all.forEach(putBackCut);
    // Listed before the first login goes: what cannot be listed stops the removal while all is still there.
    if (how.person) left = all.map((login) => leftOf(ctx, login));
    else
      all.forEach(function (login) {
        keepLeftOver(ctx, login);
        const was = readSaved(login);
        if (Object.keys(was).some((n) => !isEmptyPart(was[n])))
          kept = keepParts(ctx, login.account, login.kind, was, 'removed', false);
      });
    // All or none: every place gets its `.old` name first, and only then the first one is deleted.
    const places = all.flatMap((login) => Object.values(login.parts));
    places.forEach(function (p) {
      if (readKind(p) === null) return;
      fs.rmSync(p + '.old', { recursive: true, force: true });
      fs.renameSync(p, p + '.old');
      aside.push(p);
    });
    const gone = [];
    while (aside.length) {
      const p = aside[0];
      try {
        fs.rmSync(p + '.old', { recursive: true, force: true });
      } catch (e) {
        throw gone.length ? stop('not-removed', causeOf(e) + ' at ' + p + '; removed: ' + gone.join(', ')) : e;
      }
      gone.push(aside.shift());
    }
  } catch (e) {
    aside.forEach(function (p) {
      try {
        if (readKind(p) === null) fs.renameSync(p + '.old', p);
      } catch {
        /* it keeps its `.old` name, where every reader looks for it */
      }
    });
    return refuse(e.reason || 'not-removed', e.reason ? e.message : 'it could not be removed (' + causeOf(e) + ')');
  }
  // The logins are gone. From here on nothing says "not removed": what does not go is named.
  const stays = left.flatMap((l) => l.stays);
  const drop = function (p) {
    try {
      fs.rmSync(p, { recursive: true, force: true });
    } catch (e) {
      stays.push({ path: p, why: 'could not be removed (' + causeOf(e) + ')' });
    }
  };
  left.flatMap((l) => l.go).forEach(drop);
  if (how.folder) withoutBusy(how.folder, stays).forEach(drop);
  if (how.person)
    all.forEach((login) => [login.account, null].forEach((name) => dropEmpty(keptDir(ctx, name, login.kind))));
  return { ok: true, kept: kept, stays: stays };
}

// The folder, or, when something in it stays, all the rest of it.
function withoutBusy(folder, stays) {
  const busy = stays.map((s) => s.path).filter((p) => path.dirname(p) === folder);
  if (!busy.length) return [folder];
  try {
    return fs
      .readdirSync(folder)
      .map((n) => path.join(folder, n))
      .filter((p) => !busy.includes(p));
  } catch (e) {
    stays.push({ path: folder, why: 'could not be read (' + causeOf(e) + ')' });
    return [];
  }
}

function dropEmpty(dir) {
  try {
    fs.rmdirSync(dir);
    fs.rmdirSync(path.dirname(dir));
  } catch {
    /* not there, or something stays in it */
  }
}

export {
  ROOT,
  NOTE,
  NOBODY,
  KEEP_RENEWED,
  keptDir,
  list,
  save,
  saveAll,
  keep,
  clearSpent,
  tellKept,
  markOf,
  renew,
  remove,
  placeNow,
  putBackCut,
};
