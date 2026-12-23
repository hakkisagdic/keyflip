// `keyflip <account> --force-after[=<seconds>]`: a switch that closes Claude waits for a working agent at most this
// long. Then the person is asked whether to cut it. No answer within a minute means yes.
//
// Where nobody can be asked (the background service, no terminal) a notification says what will happen and how to
// keep the agent (`keyflip agent wait`); the minute runs the same way, so nothing hangs.
//
// Only the turn of a session that Claude Desktop hosts is cut. A `keyflip run` job in a critical section (a push, a
// migration) is still waited for by the switch gate. A cut session keeps its transcript: its id is recorded with the
// switch, for the resume on the new account.
//
// The permission to cut belongs to the running turns that the question named, and to nothing else. The question is on
// disk: which switch, who asked, when it was shown, and each turn (session, pid, start of the process, place in the
// transcript). A yes or the silent minute counts for exactly these turns and this asker; the list is read again
// before any signal, and one other turn in it starts the question over. A no holds for the whole switch. It is a file
// of its own, so a process that updates the question cannot lose it.
import fs from 'fs';
import path from 'path';
import * as _log from './log.js';
import { atomicWrite } from './fsutil.js';
import { pidAlive } from './pid.js';
import { run as _run } from './exec.js';
import { ownerLive, ownerState, processStartMs } from './lockowner.js';

const DEFAULT_SECONDS = 60;
const MAX_SECONDS = 86400;
const ANSWER_MS = 60000;
// How long each way of stopping gets: an interrupt lets the session end its turn and write its transcript.
const STOP_STEPS = [
  ['SIGINT', 5000],
  ['SIGTERM', 5000],
  ['SIGKILL', 2000],
];

// -> { seconds: null | number, rest } or { error }. `--force-after`, `--force-after=90` and `--force-after 90`.
function parse(args) {
  let seconds = null;
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    let v;
    if (a === '--force-after') v = /^\d+$/.test(String(args[i + 1])) ? args[++i] : DEFAULT_SECONDS;
    else if (a.indexOf('--force-after=') === 0) v = a.slice('--force-after='.length);
    else {
      rest.push(args[i]);
      continue;
    }
    if (!/^\d+$/.test(String(v)) || Number(v) > MAX_SECONDS)
      return { error: '--force-after takes a number of seconds (0 to ' + MAX_SECONDS + "), not '" + v + "'" };
    seconds = Number(v);
  }
  return { seconds: seconds, rest: rest };
}

// ---- which turn a session is in ----------------------------------------------------------------
const START_SLACK_MS = 2000; // the system tells a start time to the second
const MAX_READ = 64 * 1024 * 1024;

const sessionFile = (ctx, s) => path.join(ctx.home, '.claude', 'sessions', s.pid + '.json');
const idOf = (s) => s.sessionId || s.hostSessionId || null;
const pidOf = (s) => (s.pid === undefined ? null : s.pid);

function mtimeOf(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

function transcriptOf(ctx, s) {
  if (!s || !/^[A-Za-z0-9-]+$/.test(String(s.sessionId || ''))) return null;
  const root = path.join(ctx.claudeDir || path.join(ctx.home, '.claude'), 'projects');
  const at = (dir) => path.join(root, dir, s.sessionId + '.jsonl');
  const usual = s.cwd ? at(String(s.cwd).replace(/[^A-Za-z0-9]/g, '-')) : null;
  if (usual && fs.existsSync(usual)) return usual;
  try {
    const dir = fs.readdirSync(root).find((d) => fs.existsSync(at(d)));
    return dir === undefined ? null : at(dir);
  } catch {
    return null;
  }
}

// Does this line of a transcript end a turn or begin one? A final answer, an interrupt, a new prompt.
function isTurnEdge(line) {
  let o;
  try {
    o = JSON.parse(line);
  } catch {
    return false;
  }
  if (!o || !o.message || o.isSidechain || o.isMeta || o.isCompactSummary) return false;
  if (o.type === 'assistant') return !!o.isApiErrorMessage || /^(end_turn|stop_sequence)$/.test(o.message.stop_reason);
  if (o.type !== 'user') return false;
  const c = o.message.content;
  return !Array.isArray(c) || !c.some((b) => b && b.type === 'tool_result');
}

function readBytes(file, from, to) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(to - from);
    return buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, from));
  } finally {
    fs.closeSync(fd);
  }
}

// Where the turn is now: the last full line of the transcript ({ end }). Without a transcript the time of the session
// file ({ file }), which Claude writes when the status changes: that sees a new turn too, at worst one too many.
function turnMark(ctx, s) {
  const file = transcriptOf(ctx, s);
  try {
    if (file) {
      const size = fs.statSync(file).size;
      for (let n = 65536; ; n *= 4) {
        const from = Math.max(0, size - n);
        const nl = readBytes(file, from, size).lastIndexOf(10);
        if (nl !== -1 || from === 0) return { end: nl === -1 ? 0 : from + nl + 1 };
      }
    }
  } catch {
    /* unreadable: the session file */
  }
  return { file: mtimeOf(sessionFile(ctx, s)) };
}

function sameTurn(ctx, s, mark) {
  const file = transcriptOf(ctx, s);
  if (typeof mark.end !== 'number') return !file && mtimeOf(sessionFile(ctx, s)) === mark.file;
  try {
    const size = fs.statSync(file).size;
    if (size < mark.end || size - mark.end > MAX_READ) return false;
    return !readBytes(file, mark.end, size).toString('utf8').split('\n').some(isTurnEdge);
  } catch {
    return false;
  }
}

// When the process of a session started. null: not known, or the process is younger than the session file. That one
// is somebody else's, which got the pid of a session that crashed. Without a start time nothing is signalled.
function startOf(ctx, s, opts) {
  const pid = Number(s.pid);
  const written = mtimeOf(sessionFile(ctx, s));
  if (!Number.isInteger(pid) || pid <= 1 || written === null) return null;
  const start = processStartMs(pid, opts);
  if (!Number.isFinite(start)) return null;
  return ownerState(pid, written, { startMs: () => start }) === 'dead' ? null : start;
}

function identify(ctx, s) {
  return { session: idOf(s), pid: pidOf(s), start: startOf(ctx, s), turn: turnMark(ctx, s) };
}

function sameProcess(ctx, s, was, opts) {
  const start = startOf(ctx, s, opts);
  return start === null || was.start === null ? start === was.start : Math.abs(start - was.start) <= START_SLACK_MS;
}

// Is this session still in the turn that the question named?
function isTurn(ctx, s, was) {
  return (
    idOf(s) === was.session && pidOf(s) === was.pid && sameProcess(ctx, s, was) && sameTurn(ctx, s, was.turn || {})
  );
}
const named = (ctx, s, turns) => turns.find((was) => isTurn(ctx, s, was));

function lastWroteMs(ctx, s) {
  const file = transcriptOf(ctx, s);
  return file && mtimeOf(file);
}

function clean(text) {
  return String(text)
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .slice(0, 60);
}

// "2 Claude sessions are still working: report (last wrote 14 min ago), tests"
function describe(ctx, sessions, now) {
  const names = sessions.slice(0, 3).map(function (s) {
    const at = lastWroteMs(ctx, s);
    const min = at === null ? null : Math.floor(Math.max(0, now - at) / 60000);
    return (
      clean(s.name || 'session ' + (s.pid || '?')) +
      (min === null ? '' : min < 1 ? ' (wrote just now)' : ' (last wrote ' + min + ' min ago)')
    );
  });
  const n = sessions.length;
  return (
    n +
    (n === 1 ? ' Claude session is' : ' Claude sessions are') +
    ' still working: ' +
    names.join(', ') +
    (n > names.length ? ' and ' + (n - names.length) + ' more' : '')
  );
}

// The processes this one was started by. keyflip can be run by an agent inside the very app it switches.
function ancestorsOf(pid, run) {
  const out = new Set();
  let cur = pid;
  for (let i = 0; i < 30 && cur > 1 && !out.has(cur); i++) {
    out.add(cur);
    const r = run('ps', ['-o', 'ppid=', '-p', String(cur)]);
    cur = r && r.code === 0 ? parseInt(String(r.stdout || '').trim(), 10) || 0 : 0;
  }
  return out;
}

// Stop the turn of each session: first an interrupt, then an end, at last a kill. A session that turns idle is left
// running; the quit closes it. turns: what the question named (identify). Before each signal the session must still be
// the same process in the same turn. -> { stopped: n, left: n, cut: [the sessions that got a signal] } (left: not ours
// to stop, or it did not stop). deps: run, kill, alive, status(session), sleep, steps
async function stopSessions(ctx, sessions, turns, deps) {
  deps = deps || {};
  const run = deps.run || _run;
  const kill = deps.kill || process.kill.bind(process);
  const alive = deps.alive || pidAlive;
  const nap = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const status =
    deps.status ||
    function (s) {
      try {
        return JSON.parse(fs.readFileSync(sessionFile(ctx, s), 'utf8')).status || null;
      } catch {
        return null;
      }
    };
  const out = { stopped: 0, left: 0, cut: [] };
  if (process.platform === 'win32') return Object.assign(out, { left: sessions.length }); // the quit ends them
  const mine = ancestorsOf(process.pid, run);
  await Promise.all(
    sessions.map(async function (s) {
      const pid = Number(s && s.pid);
      const was = named(ctx, s, turns);
      if (!was || was.start === null || mine.has(pid)) return void out.left++;
      const done = () => !alive(pid) || status(s) === 'idle' || !sameTurn(ctx, s, was.turn);
      for (const [signal, ms] of deps.steps || STOP_STEPS) {
        if (done() || !sameProcess(ctx, s, was, { fresh: true })) break;
        try {
          kill(pid, signal);
        } catch {
          break;
        }
        if (out.cut.indexOf(s) === -1) out.cut.push(s);
        for (let waited = 0; waited < ms && !done(); waited += 100) await nap(100);
      }
      if (done()) out.stopped++;
      else out.left++;
    }),
  );
  _log.log('switch: cut ' + out.stopped + ' working Claude session(s)' + (out.left ? ', ' + out.left + ' left' : ''));
  return out;
}

const YES = /^(y|yes|e|evet)?$/i;
const NO = /^(n|no|h|hay[ıi]r)$/i;
const UNASKED = 'nobody could be told that working agents would be cut, so nothing is cut (see: keyflip notify)';

// ---- the question on disk ----------------------------------------------------------------------
// <id>.json: { id, target, by: 'terminal' | 'notice', asker: pid, at, shown, sessions: [identify], answer?, cutting? }
// <id>.no: the person wants to wait until the agents are done; it stays until the switch is over (forget).
// The id is the one of the desktop flow, or run-<pid>-<time> for a switch that lives in one process.
const RUN_ID = /^run-(\d+)-(\d+)$/;

const dirOf = (ctx) => path.join(ctx.configDir, 'agent', 'cut');
const questionFile = (ctx, id) => path.join(dirOf(ctx), id + '.json');
const noFile = (ctx, id) => path.join(dirOf(ctx), id + '.no');

function readJson(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : null;
  } catch {
    return null;
  }
}
function writeJson(ctx, file, rec) {
  fs.mkdirSync(dirOf(ctx), { recursive: true, mode: 0o700 });
  atomicWrite(file, JSON.stringify(rec) + '\n', 0o600);
}
function readQuestion(ctx, id) {
  const q = readJson(questionFile(ctx, id));
  return q && Array.isArray(q.sessions) && typeof q.at === 'number' ? q : null;
}
function writeQuestion(ctx, q) {
  writeJson(ctx, questionFile(ctx, q.id), q);
}
function dropQuestion(ctx, id) {
  fs.rmSync(questionFile(ctx, id), { force: true });
}
const kept = (ctx, id) => fs.existsSync(noFile(ctx, id));
function sayNo(ctx, id, target) {
  writeJson(ctx, noFile(ctx, id), { target: target });
}

// The switch is done or given up: its question and its no are over.
function forget(ctx, id) {
  dropQuestion(ctx, id);
  fs.rmSync(noFile(ctx, id), { force: true });
}

function files(ctx) {
  try {
    return fs.readdirSync(dirOf(ctx));
  } catch {
    return [];
  }
}

// A new desktop flow. Only one is open at a time, so what other flows left behind is over; but a request that is tried
// again after a failed quit (again) is still the same switch, and the no goes with it.
function adopt(ctx, id, target, again) {
  files(ctx).forEach(function (f) {
    const old = f.replace(/\.(json|no)$/, '');
    if (old === id || RUN_ID.test(old)) return;
    if (again && f === old + '.no' && (readJson(noFile(ctx, old)) || {}).target === target) sayNo(ctx, id, target);
    fs.rmSync(path.join(dirOf(ctx), f), { force: true });
  });
}

// The person says no (`keyflip agent wait`), from anywhere, as long as the question stands and nothing is cut yet.
// -> { kept: [account], late: [account] } (late: the cut has begun)
function keepAgents(ctx) {
  const out = { kept: [], late: [] };
  files(ctx).forEach(function (f) {
    if (!f.endsWith('.json')) return;
    const id = f.slice(0, -5);
    const run = RUN_ID.exec(id);
    if (run && !ownerLive(Number(run[1]), Number(run[2]))) return forget(ctx, id); // that keyflip is gone
    const q = readQuestion(ctx, id);
    if (!q) return;
    const before = kept(ctx, id);
    if (!before) sayNo(ctx, id, q.target);
    // The cut says that it begins and then looks for a no; here it is the other way round, so one of them sees it.
    const now = readQuestion(ctx, id);
    if (now && !now.cutting) return void out.kept.push(q.target);
    if (!now && !before) fs.rmSync(noFile(ctx, id), { force: true }); // the switch went on meanwhile
    out.late.push(q.target);
  });
  return out;
}

// The question on a terminal. It does not block: the switch goes on looking whether the agent has finished.
// io: { input, output, createInterface }
function terminalAsker(io) {
  let rl = null;
  let answer = null;
  function close() {
    if (rl) rl.close();
    rl = null;
  }
  return {
    by: 'terminal',
    answer: () => answer,
    ask: function (text, answerMs) {
      if (rl) io.output.write('\n');
      close();
      answer = null; // what was typed before belongs to another question
      rl = io.createInterface({ input: io.input, output: io.output });
      const q = text + '.\nCut it and switch? [Y/n] (no answer in ' + Math.round(answerMs / 1000) + ' s means yes) ';
      const put = function () {
        rl.question(q, function (a) {
          const t = String(a || '').trim();
          if (NO.test(t)) answer = false;
          else if (YES.test(t)) answer = true;
          else return put();
          close();
        });
      };
      // readline takes Ctrl+C for itself; here it stops the switch, as everywhere else.
      rl.on('SIGINT', function () {
        close();
        process.kill(process.pid, 'SIGINT');
      });
      put();
      return true;
    },
    close: function () {
      if (rl) io.output.write('\n');
      close();
    },
  };
}

// Nobody at a terminal: a notification names the sessions and the way to keep them. notify -> { sent }: a message that
// reached nobody was no question.
function noticeAsker(notify) {
  return {
    by: 'notice',
    answer: () => null,
    ask: async function (text, answerMs, target) {
      const r = await notify(
        text +
          '. Claude is closed in ' +
          Math.round(answerMs / 1000) +
          ' s to switch to ' +
          target +
          '. To wait until it is done: keyflip agent wait',
      );
      return !!(r && r.sent === true);
    },
    close: function () {},
  };
}

// What a switch gets: opts.seconds, opts.notify, and opts.terminal ({ input, output, createInterface }) when a person
// is at one.
function create(ctx, opts) {
  return {
    afterMs: opts.seconds * 1000,
    answerMs: ctx.forceAnswerMs === undefined ? ANSWER_MS : ctx.forceAnswerMs, // tests
    asker: opts.terminal ? terminalAsker(opts.terminal) : noticeAsker(opts.notify),
    stop: (sessions, turns, deps) => stopSessions(ctx, sessions, turns, deps),
  };
}

// A switch that lives in this process only (the one of all surfaces). -> { id, target, startedAt }
let runs = 0;
function newRun(target) {
  const now = Date.now();
  return { id: 'run-' + process.pid + '-' + (now + runs++), target: target, startedAt: now };
}

// Was the question put by this asker? The background service is a new process at every round, so a notification counts
// for whichever round comes next; a question on a terminal belongs to the process that shows it.
function isMine(force, q) {
  if (!q || !q.shown) return false;
  return q.asker === process.pid || (q.by === 'notice' && force.asker.by === 'notice');
}
const asking = (ctx, id) => !kept(ctx, id) && !!readQuestion(ctx, id);

// One look at the agents: asks when it is time, and says how it goes on. sw: { id, target, startedAt }.
// -> 'wait' | 'keep' (the person wants to wait) | 'cut' | 'unasked' (the question reached nobody: nothing is cut)
async function look(ctx, force, sw, sessions, now) {
  const q = readQuestion(ctx, sw.id);
  const mine = isMine(force, q);
  if (mine && force.asker.answer() === false) sayNo(ctx, sw.id, sw.target);
  if (kept(ctx, sw.id)) {
    force.asker.close();
    return 'keep';
  }
  if (mine) {
    // One that has finished is no longer part of it.
    const turns = q.sessions.filter((was) => sessions.some((s) => isTurn(ctx, s, was)));
    if (sessions.every((s) => named(ctx, s, turns))) {
      const yes = q.answer === true || force.asker.answer() === true || now - q.at >= force.answerMs;
      if (yes || turns.length < q.sessions.length)
        writeQuestion(ctx, Object.assign(q, { sessions: turns }, yes ? { answer: true } : null));
      if (yes) force.asker.close();
      return yes ? 'cut' : 'wait';
    }
  } else if (now - sw.startedAt < force.afterMs) return 'wait';
  // Asked for the first time, or over again for a turn that the question did not name.
  const next = {
    id: sw.id,
    target: sw.target,
    by: force.asker.by,
    asker: process.pid,
    at: now,
    shown: false,
    sessions: sessions.map((s) => identify(ctx, s)),
  };
  writeQuestion(ctx, next); // first, so that a quick `keyflip agent wait` finds it
  const began = Date.now();
  let shown = false;
  let why = 'no notification channel took it';
  try {
    shown = await force.asker.ask(describe(ctx, sessions, now), force.answerMs, sw.target);
  } catch (e) {
    why = (e && e.message) || String(e);
  }
  if (!shown) {
    dropQuestion(ctx, sw.id);
    _log.log('switch: the question about the working agents could not be shown: ' + why);
    return 'unasked';
  }
  // The minute runs from when it was shown: a slow notification channel takes nothing from it.
  const took = Date.now() - began;
  writeQuestion(ctx, Object.assign(next, { shown: true, at: now + (took < 1000 ? 0 : took) }));
  return 'wait';
}

// Right before the quit: the list is read again, and only turns that may be cut are. read() -> the working sessions.
// -> { again: a session works that may not be cut, so Claude may not be closed; all: the sessions that were allowed;
//      stopped, left, cut: see stopSessions }
async function cut(ctx, force, sw, read) {
  const out = { again: false, all: [], stopped: 0, left: 0, cut: [] };
  const sessions = await read();
  if (!sessions.length) return out;
  const q = readQuestion(ctx, sw.id);
  const may = () => !!force && isMine(force, q) && q.answer === true && !kept(ctx, sw.id);
  if (!may() || !sessions.every((s) => named(ctx, s, q.sessions))) return Object.assign(out, { again: true });
  writeQuestion(ctx, Object.assign(q, { cutting: true }));
  if (!may()) {
    writeQuestion(ctx, Object.assign(q, { cutting: false }));
    return Object.assign(out, { again: true });
  }
  Object.assign(out, { all: sessions }, await force.stop(sessions, q.sessions));
  // Stopping takes seconds: a turn that began meanwhile was not asked about.
  out.again = (await read()).some((s) => !named(ctx, s, q.sessions));
  return out;
}

// The switch of all surfaces has no flow of its own: wait here until the agents are done or may be cut.
// deps: sessions() -> the working ones, sleep, now, onWait(why)
async function hold(ctx, force, sw, deps) {
  const nap = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now || Date.now;
  let said = null;
  for (;;) {
    const sessions = deps.sessions();
    if (!sessions.length) {
      force.asker.close();
      return dropQuestion(ctx, sw.id);
    }
    const what = await look(ctx, force, sw, sessions, now());
    if (what === 'cut') return;
    if (what !== said && deps.onWait)
      deps.onWait(
        what === 'keep'
          ? 'waiting until they are done (Ctrl+C stops the switch)'
          : what === 'unasked'
            ? UNASKED
            : describe(ctx, sessions, now()),
      );
    said = what;
    await nap(Math.min(1000, force.answerMs));
  }
}

export {
  DEFAULT_SECONDS,
  ANSWER_MS,
  UNASKED,
  parse,
  describe,
  identify,
  stopSessions,
  keepAgents,
  create,
  newRun,
  look,
  cut,
  hold,
  kept,
  asking,
  dropQuestion,
  forget,
  adopt,
};
