// At most ONE Kiro login read waits on the whole machine (FAB-3890).
//
// On macOS a read of the Kiro item can open a permission window. Nobody may be there to answer it, and the
// system's Keychain service gives every unanswered read one of its few places: on 13 Dec 2026 about a hundred of
// them stopped every Keychain read on a Mac. Ending the waiting `security` process does NOT give the place back,
// so a time limit is not enough: the second read must never begin.
//
// <configDir>/kiro-read.json is the claim of the read that is running. It outlives the process:
//   no file                     a read may start (it creates the file first, exclusively)
//   state 'waiting'             a read is running, or its process died without an answer: no other read starts
//   state 'held'                a read ended without an answer: no read starts until a person runs
//                               `keyflip kiro check`, or the Mac restarted (a switch does not start either while it stands)
// A second stop is the hold file named by config `kiro.holdFile`: while it exists no Kiro read starts at all.
// Whatever cannot be read here counts as "do not start" (fail closed). No secret is ever written to the file.
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as config from './config.js';
import { atomicWrite } from './fsutil.js';
import { createExclusive, removeIfSame } from './lock.js';

const FILE = 'kiro-read.json';
const CHECK = 'run `keyflip kiro check` while you are at the Mac';

function filePath(ctx) {
  return path.join(ctx.configDir, FILE);
}

function bootMs(deps) {
  if (deps && typeof deps.bootMs === 'number') return deps.bootMs;
  return Date.now() - os.uptime() * 1000;
}

// The claim file as it is now. -> { raw, c }: raw is the exact text (null: no file), c the claim that counts
// (null: none, or one from before the last start of the machine; state 'unreadable': it cannot be understood).
function look(ctx, deps) {
  let raw;
  try {
    raw = fs.readFileSync(filePath(ctx), 'utf8');
  } catch (e) {
    return { raw: null, c: e && e.code === 'ENOENT' ? null : { state: 'unreadable' } };
  }
  let j = null;
  try {
    j = JSON.parse(raw);
  } catch {
    j = null;
  }
  if (!j || typeof j !== 'object' || typeof j.at !== 'number') {
    // an empty or cut file: its own age decides whether it is from before the last start of the machine
    try {
      j = { state: 'unreadable', at: fs.statSync(filePath(ctx)).mtimeMs };
    } catch {
      return { raw: raw, c: { state: 'unreadable' } };
    }
  }
  // the Keychain service starts empty with the machine (a minute of slack for the clock)
  return { raw: raw, c: j.at < bootMs(deps) - 60 * 1000 ? null : j };
}

// The hold file of config `kiro.holdFile`. -> a reason, or null.
function holdFileReason(ctx) {
  let file = '';
  try {
    file = String(config.get(ctx, 'kiro.holdFile') || '').trim();
  } catch {
    return 'the setting kiro.holdFile could not be read';
  }
  if (!file) return null;
  try {
    fs.statSync(file);
    return 'the hold file of kiro.holdFile exists';
  } catch (e) {
    return e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')
      ? null
      : 'the hold file of kiro.holdFile could not be checked';
  }
}

// Why no Kiro read may start now, or null.
function blocked(ctx, deps) {
  return holdFileReason(ctx) || claimReason(look(ctx, deps).c);
}

function claimReason(c) {
  if (!c) return null;
  if (c.state === 'held') return 'the last read of the Kiro login got no answer; ' + CHECK;
  if (c.state === 'waiting') return 'another read of the Kiro login has not ended with an answer; ' + CHECK;
  return 'the record of the last Kiro read is unreadable; ' + CHECK;
}

// Claim the one read. -> { ok: true, token } | { ok: false, reason }. opts.person: a person asked for this check;
// it passes the hold file and an earlier read without an answer, but never a read whose process is still alive.
function begin(ctx, what, deps, opts) {
  const person = !!(opts && opts.person);
  const seen = look(ctx, deps);
  const c = seen.c;
  if (person) {
    if (c && c.state === 'waiting' && alive(c.pid, deps))
      return { ok: false, reason: 'a read of the Kiro login is still waiting (pid ' + c.pid + ')' };
  } else {
    const why = holdFileReason(ctx) || claimReason(c);
    if (why) return { ok: false, reason: why };
  }
  const token = process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
  const rec = { state: 'waiting', pid: process.pid, at: Date.now(), what: String(what || ''), token: token };
  const first = { ok: false, reason: 'another read of the Kiro login started first' };
  const st = { linkable: true };
  try {
    fs.mkdirSync(ctx.configDir, { recursive: true, mode: 0o700 });
    // A claim that counts no more (from before the machine started, or a person's check goes past it) is removed only
    // while it is still exactly the one judged above: never the claim another process has made since.
    if (seen.raw !== null && removeIfSame(filePath(ctx), seen.raw, 10 * 1000, st, 0) !== 'removed') return first;
    if (!createExclusive(filePath(ctx), JSON.stringify(rec) + '\n', st)) return first;
  } catch {
    return { ok: false, reason: 'the claim for a Kiro read could not be written' };
  }
  return { ok: true, token: token };
}

// The read ended. answered: it got any answer (a value, "no such item", a refusal); false: the time ran out.
function end(ctx, token, answered) {
  const c = look(ctx).c;
  if (!c || c.token !== token) return; // not ours any more: never clear another read's claim
  if (answered) {
    try {
      fs.unlinkSync(filePath(ctx));
    } catch {
      /* the claim stays, and with it the stop: the safe side */
    }
    return;
  }
  atomicWrite(
    filePath(ctx),
    JSON.stringify({ state: 'held', pid: c.pid, at: Date.now(), what: c.what, token: token }) + '\n',
    0o600,
  );
}

function alive(pid, deps) {
  if (deps && typeof deps.alive === 'function') return deps.alive(pid);
  if (!(pid > 0)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM');
  }
}

// Run one call under the claim. fn() -> an exec.run result. -> { ok: true, result } | { ok: false, reason }
// A call that ran out of time, or never came back, leaves the stop behind. One that exec.run skipped because another
// item gave no answer just now (keychainwait.js) never started, so nothing waits and no stop is left.
function guarded(ctx, what, deps, fn, opts) {
  const b = begin(ctx, what, deps, opts);
  if (!b.ok) return b;
  let answered = false;
  try {
    const r = fn();
    answered = !(r && r.timedOut) || r.skipped === true;
    return { ok: true, result: r };
  } finally {
    end(ctx, b.token, answered);
  }
}

export { FILE, filePath, blocked, begin, end, guarded, holdFileReason };
