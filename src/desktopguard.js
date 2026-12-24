// The one question before keyflip closes Claude Desktop or writes its login (FAB-4800). What a flow decided on can be old
// by then: it waited for the lock, for a quiet moment or for a person's answer, or it is taken up after a crash. So
// every flow asks here once more, under the lock and right before it acts:
//   - did a person choose another account for the desktop meanwhile?
//   - does Claude run (a login is only written while it is closed)?
//   - which sessions are in a turn that nobody has decided about?
// The answer is `go`, `stop` (with the reason; a person's newer choice is never undone) or `ask` (with the reason; the
// decision has to be made again). guarded() acts on `go` only, so there is nothing between the answer and the act.
// test/desktop-guard.test.js lists every quit and every write of the login in src and fails on one outside guarded().
import fs from 'fs';
import path from 'path';
import * as _desktophold from './desktophold.js';
import { inTurn } from './forceafter.js';
import { pidAlive } from './pid.js';

const NOBODY_WORKS = { ids: [], skipped: 0, count: 0, list: [] };
// The `target` of a sign-out: any account a person chose since is another one.
const SIGNED_OUT = '';

function readDefaultSessions(ctx, aliveFn) {
  const alive = aliveFn || pidAlive;
  const dir = path.join(ctx.home, '.claude', 'sessions');
  let files;
  try {
    files = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  files.forEach(function (f) {
    if (!/^[0-9]+\.json$/.test(f)) return;
    let j;
    try {
      j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    } catch {
      return;
    }
    if (!j || j.entrypoint !== 'claude-desktop' || !j.pid || !alive(j.pid)) return;
    out.push(j);
  });
  return out;
}

/**
 * The Desktop sessions in a turn, which a quit would cut: 'busy' (it works) and 'waiting' (it asks the person
 * something), see forceafter.inTurn.
 * o: sessions(ctx) (default: Claude's own session files), isIgnored(session), pidAlive(pid).
 * -> { ids: what Desktop's session messages accept, skipped: how many have no such id, count: all of them,
 *      list: the sessions themselves (empty, with a count of 1, when they could not be read) }
 */
async function turnsNow(ctx, o) {
  o = o || {};
  let list;
  try {
    list = await (o.sessions || readDefaultSessions)(ctx);
  } catch {
    return { ids: [], skipped: 1, count: 1, list: [] }; // unreadable is not idle
  }
  const out = { ids: [], skipped: 0, count: 0, list: [] };
  (Array.isArray(list) ? list : []).forEach(function (s) {
    if (!s || s.entrypoint !== 'claude-desktop' || !inTurn(s)) return;
    if (o.pidAlive && s.pid && !o.pidAlive(s.pid)) return;
    if (typeof o.isIgnored === 'function' && o.isIgnored(s)) return;
    out.count++;
    out.list.push(s);
    const id = typeof s.hostSessionId === 'string' && s.hostSessionId ? s.hostSessionId : null;
    if (!id) out.skipped++;
    else if (out.ids.indexOf(id) === -1) out.ids.push(id);
  });
  return out;
}

// Is one of `working` missing in `seen`, the sessions the decision knew?
function isNews(working, seen) {
  return (
    working.skipped > seen.skipped ||
    working.ids.some(function (id) {
      return seen.ids.indexOf(id) === -1;
    })
  );
}

/** The account a person chose instead of o.target (see look), or why an automatic request must not go there; or null. */
function newerChoice(ctx, o) {
  if (o.target === null || o.target === undefined) return null;
  const to =
    typeof o.asked === 'number'
      ? _desktophold.askedAfter(ctx, o.target, o.asked)
      : typeof o.since === 'number'
        ? _desktophold.movedSince(ctx, o.target, o.since)
        : null;
  if (to) return { target: to, reason: 'a person chose ' + to + ' for the desktop meanwhile' };
  const why = o.automatic ? _desktophold.refuseAuto(ctx, o.target, { nowMs: o.nowMs, minHours: o.minHours }) : null;
  return why ? { target: null, reason: why } : null;
}

/**
 * May this flow act now? o:
 *   target     the account the app is on afterwards (SIGNED_OUT: none); left out when its login stays as it is
 *   since      when the flow was decided on: another account chosen since then stops it
 *   asked      for a command of a person instead: when they gave it, so that the newest of two commands wins
 *   automatic  nobody asked for it: the hold after a switch by hand counts too (nowMs, minHours: desktophold.refuseAuto)
 *   isRunning  () -> does Claude run?
 *   closed     Claude has to be closed for this
 *   seen       the sessions in a turn (turnsNow) the decision to close Claude knew; any other one asks again
 *   cut        a person said to close Claude whatever it does
 *   sessions, isIgnored, pidAlive: see turnsNow
 * -> { answer: 'go', running, working } | { answer: 'stop', reason, chosen } | { answer: 'ask', reason }
 */
async function look(ctx, o) {
  const other = newerChoice(ctx, o);
  if (other) return { answer: 'stop', reason: other.reason, chosen: other.target };
  const running = !!o.isRunning();
  if (o.closed && running) return { answer: 'ask', reason: 'Claude was opened meanwhile' };
  const working = running ? await turnsNow(ctx, o) : NOBODY_WORKS;
  if (!o.cut && isNews(working, o.seen || NOBODY_WORKS))
    return { answer: 'ask', reason: 'Claude is in the middle of a turn (' + working.count + ' session(s))' };
  return { answer: 'go', running: running, working: working };
}

/** look(), and on `go` act(what it found) at once. -> the answer; of a `go` with { value: what act returned } */
async function guarded(ctx, o, act) {
  const g = await look(ctx, o);
  return g.answer === 'go' ? Object.assign(g, { value: await act(g) }) : g;
}

export { SIGNED_OUT, readDefaultSessions, turnsNow, newerChoice, look, guarded };
