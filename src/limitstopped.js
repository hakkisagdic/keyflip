// The open Desktop sessions that stand at a usage limit (desktop.resumeAtLimit, FAB-4800). A session of the Code tab
// keeps the login it was started with, so a new account reaches it only when Claude is opened again, and it goes on only
// when it gets a message. Before a switch closes Claude, their ids are taken here; when the app is on the new account they
// go into the record that the Desktop scheduled task reads (resumerecord.js). Nothing is sent from here.
// Read: the session files of Claude Code and the end of each transcript. Never printed: a word of it.
import fs from 'fs';
import * as _config from './config.js';
import { readDefaultSessions } from './desktopguard.js';
import { inTurn, isTurnEdge, transcriptOf } from './forceafter.js';
import { detect } from './limitswitch.js';

const TAIL_BYTES = 512 * 1024;
// One that has stood for longer was left by its person: as long as the resume record itself lives.
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

function lastEdge(file) {
  const fd = fs.openSync(file, 'r');
  let text;
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, TAIL_BYTES));
    text = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, size - buf.length)).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
  const line = text.split('\n').filter(isTurnEdge).pop();
  return line === undefined ? null : JSON.parse(line);
}

// Did the last turn end at the limit of the subscription? A message of the person after it, an interrupt included, is
// another edge: that session is theirs again.
function endedAtLimit(o, nowMs) {
  if (!o || o.type !== 'assistant' || o.isApiErrorMessage !== true) return false;
  const at = Date.parse(o.timestamp);
  if (!(at <= nowMs + 60000 && nowMs - at <= MAX_AGE_MS)) return false;
  if (o.quotaLimits && o.quotaLimits.status === 'rejected') return true;
  const c = o.message.content;
  const said = typeof c === 'string' ? c : (Array.isArray(c) ? c : []).map((b) => (b && b.text) || '').join('\n');
  return detect(said, { nowMs: nowMs }).limit;
}

/** -> the hostSessionIds; none while the setting is off. o: isIgnored(session), nowMs, sessions (tests). Never throws. */
function stoppedAtLimit(ctx, o) {
  o = o || {};
  const nowMs = o.nowMs !== undefined ? o.nowMs : Date.now();
  const ids = [];
  try {
    if (_config.get(ctx, 'desktop.resumeAtLimit') !== true) return ids;
    (o.sessions || readDefaultSessions(ctx)).forEach(function (s) {
      const id = s && s.hostSessionId;
      if (typeof id !== 'string' || !id || ids.indexOf(id) !== -1 || inTurn(s)) return;
      if (typeof o.isIgnored === 'function' && o.isIgnored(s)) return;
      try {
        const file = transcriptOf(ctx, s);
        if (file && endedAtLimit(lastEdge(file), nowMs)) ids.push(id);
      } catch {
        /* a transcript that cannot be read says nothing */
      }
    });
  } catch {
    /* the switch does not depend on this */
  }
  return ids;
}

export { stoppedAtLimit, MAX_AGE_MS };
