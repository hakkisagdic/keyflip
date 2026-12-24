// Desktop sessions interrupted by a restart (FAB-4800): one small record next to the pending switch. A Desktop
// scheduled task run (see docs/desktop-resume-task.md) reads it and offers to resume those sessions; nobody else
// consumes it. writeResumeRecord is its only writer: the restart that follows the CLI (desktoprestart.js) and every
// end of a desktop agent flow (kfagent/desktopflow.js endFlow) call it.
import fs from 'fs';
import path from 'path';
import { atomicWrite } from './fsutil.js';
import * as _config from './config.js';
import * as _ledger from './ledger.js';
import * as _log from './log.js';

const RESUME_FILE = 'desktop-resume.json';
const RESUME_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const RESUME_MAX_SESSIONS = 100;

function wanted(ctx) {
  try {
    const v = _config.get(ctx, 'desktop.resumeAfterSwitch');
    return v === undefined || v === null || v === true;
  } catch {
    return true;
  }
}
function resumePath(ctx) {
  return path.join(ctx.configDir, RESUME_FILE);
}
function cleanSessionIds(list) {
  const out = [];
  (Array.isArray(list) ? list : []).forEach(function (v) {
    const id = typeof v === 'string' ? v.trim() : '';
    if (!id || id.length > 512 || /[\u0000-\u001f\u007f]/.test(id)) return;
    if (out.indexOf(id) === -1) out.push(id);
  });
  return out.slice(0, RESUME_MAX_SESSIONS);
}
function skippedCount(d) {
  const n = d && d.skipped;
  return typeof n === 'number' && isFinite(n) && n > 0 ? Math.floor(n) : 0;
}
// -> { record } | { damaged: true }. A record older than 24 h is removed on read: a resume offer for
// yesterday's sessions is noise, and stale ids could even collide with new ones. Any read error but
// ENOENT means the record exists but cannot be trusted, so it is never reported as "no sessions".
function readResume(ctx, opts) {
  opts = opts || {};
  const now = opts.nowMs !== undefined ? opts.nowMs : Date.now();
  let raw;
  try {
    raw = fs.readFileSync(resumePath(ctx), 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { record: null };
    return { damaged: true };
  }
  let rec;
  try {
    rec = JSON.parse(raw);
  } catch (e) {
    return { damaged: true };
  }
  const shapeOk =
    rec &&
    typeof rec === 'object' &&
    !Array.isArray(rec) &&
    typeof rec.at === 'number' &&
    isFinite(rec.at) &&
    Array.isArray(rec.sessions) &&
    rec.sessions.every(function (s) {
      return typeof s === 'string' && s.length > 0;
    }) &&
    (rec.skipped === undefined || (typeof rec.skipped === 'number' && isFinite(rec.skipped) && rec.skipped >= 0)) &&
    (rec.from === undefined || rec.from === null || typeof rec.from === 'string') &&
    (rec.to === undefined || rec.to === null || typeof rec.to === 'string');
  if (!shapeOk) return { damaged: true };
  if (now - rec.at > RESUME_MAX_AGE_MS) {
    try {
      fs.unlinkSync(resumePath(ctx));
    } catch (e) {
      /* raced */
    }
    return { record: null };
  }
  return {
    record: {
      at: rec.at,
      from: rec.from === undefined ? null : rec.from,
      to: rec.to === undefined ? null : rec.to,
      sessions: rec.sessions.slice(),
      skipped: rec.skipped === undefined ? 0 : Math.floor(rec.skipped),
    },
  };
}
// Write only for a restart with at least one id. Never throws: a full disk or a bad config
// must not undo a restart that already happened. A second restart inside 24 h keeps the ids of the
// first that were not acked yet (a live union, never a replacement that drops work).
// opts.early: written before the quit, so that a process killed on the way loses nothing. The caller writes it again
// when the restart is done, or takes it back (takeBackResume) when Claude stayed open.
function writeResumeRecord(ctx, data, opts) {
  opts = opts || {};
  if (!wanted(ctx)) return null;
  const at = opts.nowMs !== undefined ? opts.nowMs : Date.now();
  const prev = readResume(ctx, { nowMs: at });
  const previous = prev.record ? cleanSessionIds(prev.record.sessions) : [];
  const ids = cleanSessionIds(previous.concat(data && data.sessions ? data.sessions : []));
  if (!ids.length) return null;
  const skipped = (prev.record ? prev.record.skipped || 0 : 0) + skippedCount(data);
  const to = data && typeof data.to === 'string' && data.to ? data.to : null;
  const from = data && typeof data.from === 'string' && data.from ? data.from : null;
  const rec = { at: at, from: from, to: to, sessions: ids, skipped: skipped };
  try {
    atomicWrite(resumePath(ctx), JSON.stringify(rec, null, 2) + '\n', 0o600);
  } catch (e) {
    try {
      _log.log('desktop: could not write ' + RESUME_FILE + ': ' + ((e && e.message) || e));
    } catch {
      /* logging is best effort */
    }
    return null;
  }
  if (opts.early) return rec;
  _ledger.append(ctx, {
    kind: 'desktop.resume-pending',
    tool: 'claude-desktop',
    surface: 'desktop',
    account: to,
    result: 'pending',
    reason:
      ids.length +
      ' session(s) interrupted by the restart' +
      (skipped ? ' (' + skipped + ' without a host session id)' : ''),
  });
  return rec;
}

// Undo an early record: Claude did not quit, so nothing was cut. `before` is the record there was before it (or null);
// what was acked since stays acked.
function takeBackResume(ctx, before, opts) {
  const live = readResume(ctx, opts).record;
  const left = (before && live ? before.sessions : []).filter(function (id) {
    return live.sessions.indexOf(id) !== -1;
  });
  try {
    if (left.length)
      atomicWrite(
        resumePath(ctx),
        JSON.stringify(Object.assign({}, before, { sessions: left }), null, 2) + '\n',
        0o600,
      );
    else fs.rmSync(resumePath(ctx), { force: true });
  } catch (e) {
    _log.log('desktop: could not take back ' + RESUME_FILE + ': ' + ((e && e.message) || e));
  }
}

export { resumePath, cleanSessionIds, skippedCount, readResume, writeResumeRecord, takeBackResume };
