// @ts-check
// A saved login that the tool itself refused right after a switch is held back for 24 hours, or until the saved
// login changes (a new capture or a save-back), so the background loops do not write a dead login into the live
// place on every check. Shared by Antigravity and Kiro.
//
// The hold file sits next to the saved login (0600) and holds only a sha256 of it, never the login.
import crypto from 'crypto';
import fs from 'fs';
import { atomicWrite } from './fsutil.js';

const HOLD_FILE = 'login-failed.json';
const HOLD_MS = 24 * 3600 * 1000;

// A network or server fault: it says nothing about the login.
const NO_VERDICT_TEXT =
  /ENOTFOUND|EAI_AGAIN|ECONN|ETIMEDOUT|EPIPE|ENOSPC|EMFILE|network|no such host|dial tcp|connection|timed?[- ]?out|deadline|unavailable|overloaded|too many requests|rate.?limit|\b(429|5\d\d)\b|internal (server )?error|not found/i;

// Did the tool run to an end of its own? Not started, out of time or ended by a signal is no answer.
function answered(res) {
  if (!res || res.timedOut || res.error) return false;
  return res.code !== 126 && res.code !== 127 && !(res.code > 128);
}

function hash(secret) {
  return crypto.createHash('sha256').update(secret, 'utf8').digest('hex');
}

// Hold the login in secretFile. True when the hold was written; false when there is no saved login.
// A write error throws: the caller decides how to report it.
function mark(holdFile, secretFile, nowMs, reason) {
  const at = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  let secret;
  try {
    secret = fs.readFileSync(secretFile, 'utf8').trim();
  } catch {
    return false;
  }
  if (!secret) return false;
  atomicWrite(
    holdFile,
    JSON.stringify({ at: new Date(at).toISOString(), reason: reason, tokenSha256: hash(secret) }) + '\n',
    0o600,
  );
  return true;
}

// The hold that counts now ({ at, reason }), or null: no hold, an expired one, a login that changed since, a corrupt
// file or a missing login. Never throws.
function read(holdFile, secretFile, nowMs, reason) {
  const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  try {
    const raw = JSON.parse(fs.readFileSync(holdFile, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (typeof raw.at !== 'string' || typeof raw.tokenSha256 !== 'string') return null;
    const secret = fs.readFileSync(secretFile, 'utf8').trim();
    if (!secret || hash(secret) !== raw.tokenSha256) return null;
    const atMs = Date.parse(raw.at);
    if (!Number.isFinite(atMs)) return null;
    const age = now - atMs;
    if (age < 0 || age >= HOLD_MS) return null;
    return { at: raw.at, reason: typeof raw.reason === 'string' ? raw.reason : reason };
  } catch {
    return null;
  }
}

export { HOLD_FILE, HOLD_MS, NO_VERDICT_TEXT, answered, mark, read };
