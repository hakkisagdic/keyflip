// Guards for the AUTOMATIC desktop switches (autoswitch, a desktop restart that follows the CLI):
//
// 1. Never undo a manual switch. When a person (or the admin) moves Claude Desktop to an account by hand,
//    the account is held for desktop.minSwitchIntervalHours: no automatic request may move the desktop to
//    another account inside that window. The hold is <configDir>/desktop-manual.json { target, at }.
// 2. Never pick a fuller account. An automatic move whose target uses more of its quota than the account
//    the desktop is on now is refused. Unknown readings never block (the threshold logic already decides
//    with what it has); only two known readings that point the wrong way do.
//
// 3. Never go back to an account whose saved desktop sign-in claude.ai refused, until a new one is saved (FAB-4800):
//    each try would close Claude for its sign-in screen.
//
// Incident 1 Dec 2026: a manual desktop switch was followed, 33 minutes later, by autoswitch moving the
// desktop back to an account at 96 %.
import fs from 'fs';
import path from 'path';
import * as _config from './config.js';
import { atomicWrite } from './fsutil.js';
import { refusedAt } from './appsignin.js';

const FILE = 'desktop-manual.json';

// The reasons / sources an automatic desktop request carries (autoswitch.js, cli.js, mcp.js).
const AUTO_REASONS = ['autoswitch', 'autoswitch-early', 'app quota'];
const AUTO_SOURCES = ['desktop-quota'];

function holdPath(ctx) {
  return path.join(ctx.configDir, FILE);
}

function minHoursOf(ctx, opts) {
  if (opts && typeof opts.minHours === 'number') return Math.max(0, opts.minHours);
  try {
    const v = _config.get(ctx, 'desktop.minSwitchIntervalHours');
    return typeof v === 'number' && isFinite(v) ? Math.max(0, v) : 12;
  } catch {
    return 12;
  }
}

/**
 * Record that the desktop was switched to `target` by hand (never throws). opts.asked: when the person said so, which can
 * be long before it was done (the command waited for the lock).
 */
function recordManual(ctx, target, opts) {
  opts = opts || {};
  if (!ctx || !ctx.configDir || !target) return null;
  const at = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const rec = { target: String(target), at: at, by: opts.by || 'manual' };
  if (typeof opts.asked === 'number') rec.asked = opts.asked;
  try {
    fs.mkdirSync(ctx.configDir, { recursive: true });
    atomicWrite(holdPath(ctx), JSON.stringify(rec, null, 2) + '\n', 0o600);
    return rec;
  } catch {
    return null;
  }
}

function readManual(ctx) {
  try {
    const j = JSON.parse(fs.readFileSync(holdPath(ctx), 'utf8'));
    return j && typeof j.target === 'string' && typeof j.at === 'number' ? j : null;
  } catch {
    return null;
  }
}

// A record from the future: the clock was set back since. It would be newer than every command until then, so it says
// nothing about which choice is the newest.
function fromFuture(h, nowMs) {
  return nowMs < h.at - 60000;
}

/** Did a person choose another account than `target` for the desktop since `sinceMs`? -> that account, or null. */
function movedSince(ctx, target, sinceMs) {
  const h = readManual(ctx);
  return h && h.target !== target && h.at >= sinceMs && !fromFuture(h, Date.now()) ? h.target : null;
}

/** The same between two commands of a person, by when each was given: the newest one wins. */
function askedAfter(ctx, target, ms) {
  const h = readManual(ctx);
  if (!h || h.target === target || fromFuture(h, Date.now())) return null;
  // Nothing is done before it was asked for: a later `asked` is from before the clock was set back.
  return (typeof h.asked === 'number' ? Math.min(h.asked, h.at) : h.at) > ms ? h.target : null;
}

/** The manual hold in force now, or null. -> { target, at, until, minHours } */
function activeHold(ctx, opts) {
  opts = opts || {};
  const h = readManual(ctx);
  if (!h) return null;
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const minHours = minHoursOf(ctx, opts);
  const until = h.at + minHours * 3600 * 1000;
  if (!minHours || nowMs >= until || fromFuture(h, nowMs)) return null;
  return { target: h.target, at: h.at, until: until, minHours: minHours };
}

/** Is this pending desktop action automatic (autoswitch or a follow of an automatic CLI move)? */
function isAutomatic(action) {
  if (!action) return false;
  if (action.source && AUTO_SOURCES.indexOf(action.source) !== -1) return true;
  return AUTO_REASONS.indexOf(action.reason) !== -1;
}

/**
 * May an automatic request move the desktop to `target`? -> null (yes) or the reason it may not.
 * opts: nowMs, minHours, current (the desktop's account now, when known), usedPct(name) -> number|null.
 */
function refuseAuto(ctx, target, opts) {
  opts = opts || {};
  const refused = refusedAt(ctx, target);
  if (refused)
    return (
      'claude.ai refused the saved desktop sign-in of ' +
      target +
      ' at ' +
      refused +
      '; an automatic switch leaves it alone until a new one is saved'
    );
  const hold = activeHold(ctx, opts);
  if (hold && hold.target !== target) {
    return (
      'the desktop was switched to ' +
      hold.target +
      ' by hand at ' +
      new Date(hold.at).toISOString() +
      '; an automatic switch does not undo it before ' +
      new Date(hold.until).toISOString() +
      ' (desktop.minSwitchIntervalHours ' +
      hold.minHours +
      ')'
    );
  }
  const cur = opts.current || null;
  // A soonest-reset (early) move goes to the account whose weekly window resets first ON PURPOSE, fuller
  // or not: the tick already required real room on it (the switch-back floor). The manual hold still wins.
  if (cur && cur !== target && typeof opts.usedPct === 'function' && !opts.early) {
    let a;
    let b;
    try {
      a = opts.usedPct(cur);
      b = opts.usedPct(target);
    } catch {
      a = b = null;
    }
    if (typeof a === 'number' && typeof b === 'number' && isFinite(a) && isFinite(b) && b > a) {
      return (
        target +
        ' is fuller (' +
        Math.round(b) +
        '% used) than ' +
        cur +
        ' (' +
        Math.round(a) +
        '% used); an automatic switch never moves to a fuller account'
      );
    }
  }
  return null;
}

export {
  FILE,
  AUTO_REASONS,
  recordManual,
  readManual,
  movedSince,
  askedAfter,
  activeHold,
  isAutomatic,
  refuseAuto,
  holdPath,
};
