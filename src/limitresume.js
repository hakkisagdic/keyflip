// A session that stopped at its usage limit goes on after keyflip moved the login (FAB-4800).
//
// Claude Code reads a changed login by itself: the next request of an open session runs on the new account. A session
// that waits at a limit sends no next request. It sees that the login changed, ends its own wait ("Automatic continue
// stopped · your login changed or ended") and stays there until somebody writes a message.
//
// So the session waits here itself. The plugin starts `keyflip pace hook resume-wait` as a second StopFailure hook with
// `asyncRewake`: it runs in the background, and Claude Code goes on when it ends with exit code 2. Nothing is sent to a
// session from outside, and a session that works is never touched, because only a turn that failed starts the hook.
//
//   run(ctx, o, deps)   waits for a switch -> { resume, reason }. `resume` is the only answer that wakes the session.
//
// Off by default (`pace.resumeAfterSwitch`). What keeps it from going round in circles:
//  - never on an account at whose limit this session already stopped, until that limit is over, nor on one that pace
//    has marked spent;
//  - at most MAX_WAKES in WINDOW_MS for a session, and no second one when the first ended at a limit within
//    NOT_FOLLOWED_MS (the session holds a login of its own, and a switch does not reach it).
// The state names accounts by their keyflip name, as pace-state.json does. No login, token or e-mail is read for it.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import * as config from './config.js';
import * as fsutil from './fsutil.js';
import * as ledger from './ledger.js';
import * as pace from './pace.js';
import { pidAlive } from './pid.js';
import { readLiveSince } from './livesince.js';

const LIMIT_RESUME_DIR = 'limit-resume';
const HOUR_MS = 3600 * 1000;
const POLL_MS = 5000;
const MAX_WAKES = 2;
const WINDOW_MS = 5 * HOUR_MS;
const NOT_FOLLOWED_MS = 2 * 60000;
// Under the hook's own timeout (6 h, plugin/keyflip/hooks/hooks.json), so that it ends by itself.
const MAX_WAIT_MS = 6 * HOUR_MS - 5 * 60000;
// Claude Code keeps what it read from the macOS Keychain for 30 s (its 2.1.86 release notes); the credentials file it
// reads again for every request.
const SETTLE_MS = { darwin: 35000, other: 3000 };
const SESSION_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const TAIL_MAX = 4 * 1024 * 1024;
const WAKE_TEXT =
  'keyflip moved the Claude login of this computer to another saved account, so the usage limit that stopped you no ' +
  'longer applies. Go on with the task where it stopped.';

function enabled(ctx) {
  try {
    return config.get(ctx, 'pace.resumeAfterSwitch') === true;
  } catch {
    return false;
  }
}

// ---- state: one small file for each session ------------------------------------------------------------

function statePath(ctx, sessionId) {
  return path.join(ctx.configDir, LIMIT_RESUME_DIR, sessionId.toLowerCase() + '.json');
}

function readState(ctx, sessionId) {
  let j = null;
  try {
    j = JSON.parse(fs.readFileSync(statePath(ctx, sessionId), 'utf8'));
  } catch {
    /* none yet, or damaged: a new one */
  }
  const o = j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  return {
    waiter: typeof o.waiter === 'string' ? o.waiter : null,
    wakes: (Array.isArray(o.wakes) ? o.wakes : []).filter(Number.isFinite),
    hits: o.hits && typeof o.hits === 'object' && !Array.isArray(o.hits) ? o.hits : {},
  };
}

function writeState(ctx, sessionId, st) {
  const p = statePath(ctx, sessionId);
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  fsutil.atomicWrite(p, JSON.stringify(st) + '\n', 0o600);
}

// Files of sessions that nobody waited in for two days.
function prune(ctx, nowMs) {
  const dir = path.join(ctx.configDir, LIMIT_RESUME_DIR);
  try {
    fs.readdirSync(dir).forEach(function (f) {
      if (!f.endsWith('.json') || !SESSION_RE.test(f.slice(0, -5))) return;
      const p = path.join(dir, f);
      if (nowMs - fs.statSync(p).mtimeMs > 48 * HOUR_MS) fs.rmSync(p, { force: true });
    });
  } catch {
    /* another hook was first */
  }
}

// ---- what the session did meanwhile --------------------------------------------------------------------

function sizeOf(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return null;
  }
}

// Did the session go on, or did somebody end its wait, since `from` (bytes) of its transcript? A line that cannot be
// read counts for nothing; a transcript that cannot be read counts as yes: a session is woken only when it is known to stand still.
function movedOn(file, from) {
  let text;
  try {
    const size = fs.statSync(file).size;
    if (size < from) return 'the transcript was rewritten';
    if (size - from > TAIL_MAX) return 'the session went on';
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(size - from);
      const n = fs.readSync(fd, buf, 0, buf.length, from);
      text = buf.toString('utf8', 0, n);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return 'the transcript cannot be read';
  }
  for (const line of text.split('\n')) {
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    if (!j || j.isSidechain) continue;
    if (j.type === 'user' && !j.isMeta) return 'the session went on';
    if (j.type === 'assistant' && !j.isApiErrorMessage) return 'the session went on';
    if (j.type === 'system' && /^Automatic continue cancelled/i.test(String(j.content || '')))
      return 'the wait was cancelled in the session';
  }
  return null;
}

// `autoContinueAtUsageLimit: false` in the user's Claude settings: nothing goes on unattended, here neither.
function unattendedAllowed(ctx) {
  let text;
  try {
    text = fs.readFileSync(ctx.claudeSettingsPath, 'utf8');
  } catch (e) {
    return !!(e && e.code === 'ENOENT');
  }
  try {
    return JSON.parse(text).autoContinueAtUsageLimit !== false;
  } catch {
    return false;
  }
}

// ---- the wait ------------------------------------------------------------------------------------------

function spentUntil(ctx, account) {
  const m = (pace.readState(ctx).spent || {})[account];
  return m && typeof m.untilMs === 'number' ? m.untilMs : 0;
}

/**
 * Wait until keyflip has moved the login away from the account this session stopped on.
 * @param {import('./context.js').KeyflipContext} ctx
 * @param {{ sessionId?: string|null, transcript?: string|null, text?: string, entrypoint?: string, pid?: number,
 *   account?: string|null, untilMs?: number|null }} o  account: the live account when the hook started.
 * @param {any} deps  now, sleep, accountNow (asked again after a switch), pidAlive, notify, platform.
 */
async function run(ctx, o, deps) {
  const now = deps.now || Date.now;
  const sleep =
    deps.sleep ||
    function (ms) {
      return new Promise(function (r) {
        setTimeout(r, ms);
      });
    };
  const alive = deps.pidAlive || pidAlive;
  const no = function (reason) {
    return { resume: false, reason: reason };
  };
  if (!enabled(ctx)) return no('off');
  // The desktop app, an editor and the SDK give a session its login themselves, and `-p` has ended by now.
  if (o.entrypoint !== 'cli') return no('not a terminal session');
  if (!o.sessionId || !SESSION_RE.test(o.sessionId) || !o.transcript) return no('no session');
  if (pace.classify429(o.text) !== 'quota') return no('not a spent usage limit');
  if (!unattendedAllowed(ctx)) return no('autoContinueAtUsageLimit is off');

  const id = o.sessionId;
  const start = now();
  const from = sizeOf(o.transcript);
  if (from === null) return no('no transcript');
  const settle = (deps.platform || ctx.platform) === 'darwin' ? SETTLE_MS.darwin : SETTLE_MS.other;
  let since = readLiveSince(ctx) || 0;
  // The login moved while this request was still on its way (or the run-to-limit hook moved it just now): the limit is
  // the old account's, and which one that was is not known here.
  let justMoved = since > start - SETTLE_MS.darwin;

  prune(ctx, start);
  const st = readState(ctx, id);
  st.waiter = crypto.randomUUID();
  st.wakes = st.wakes.filter(function (t) {
    return start - t < WINDOW_MS;
  });
  Object.keys(st.hits).forEach(function (a) {
    if (!(st.hits[a] > start)) delete st.hits[a];
  });
  const last = st.wakes.length ? st.wakes[st.wakes.length - 1] : null;
  if (o.account && !justMoved) st.hits[o.account] = o.untilMs && o.untilMs > start ? o.untilMs : start + WINDOW_MS;
  writeState(ctx, id, st);
  if (last !== null && start - last < NOT_FOLLOWED_MS) return no('the session did not follow the last switch');
  if (st.wakes.length >= MAX_WAKES) return no('woken ' + MAX_WAKES + ' times in 5 hours already');

  const end = Math.min(start + MAX_WAIT_MS, o.untilMs && o.untilMs > start ? o.untilMs : Infinity);
  let changed = justMoved;
  while (now() < end) {
    if (!changed) await sleep(POLL_MS);
    if (o.pid && !alive(o.pid)) return no('the session has ended');
    if (readState(ctx, id).waiter !== st.waiter) return no('a later stop of this session waits');
    const at = readLiveSince(ctx) || 0;
    if (at !== since) changed = true;
    if (!changed) continue;
    since = at;
    const rest = since + settle - now();
    if (rest > 0) {
      await sleep(Math.min(rest, settle));
      continue; // everything is looked at again, a second switch included
    }
    changed = false;
    const moved = movedOn(o.transcript, from);
    if (moved) return no(moved);
    const live = await deps.accountNow();
    // Right after a switch pace may have put this limit on the new account, so its mark says nothing then.
    const spent = !justMoved && live && spentUntil(ctx, live) > now();
    justMoved = false;
    if (!live || spent || st.hits[live] > now()) continue;
    if (!enabled(ctx) || !unattendedAllowed(ctx)) return no('switched off meanwhile');
    st.wakes.push(now());
    writeState(ctx, id, st); // before the session goes on: a wake that is not counted could repeat for ever
    ledger.append(ctx, {
      kind: 'limit.resume',
      tool: 'claude',
      surface: 'cli',
      account: live,
      result: 'ok',
      reason: 'session ' + id.slice(0, 8) + ' stopped at a usage limit and goes on after the switch',
    });
    try {
      const send = deps.notify || (await import('./notify.js')).send;
      await send(ctx, 'switch', {
        message: 'A Claude Code session that stopped at a usage limit goes on after the switch.',
      });
    } catch {
      /* the session goes on without the banner */
    }
    return { resume: true, reason: 'switched', account: live };
  }
  return no('no switch before the limit was over');
}

export {
  run,
  enabled,
  movedOn,
  readState,
  statePath,
  LIMIT_RESUME_DIR,
  MAX_WAKES,
  WINDOW_MS,
  POLL_MS,
  SETTLE_MS,
  WAKE_TEXT,
};
