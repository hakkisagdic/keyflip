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
// before any signal, and one other turn in it starts the question over.
//
// An answer is on disk in the step that reads it. A no belongs to the account that the switch goes to: every switch to
// that account sees it, whichever process or surface asked, until the switch that has it is over (done, failed or given
// up) or the person takes it back (`keyflip agent abort`). It is a file of its own, so a process that updates the
// question cannot lose it.
//
// Everything that can end a Claude session (a quit, a signal, closing an instance) passes cut() first;
// test/forceafter-quit.test.js lists every such place.
import fs from 'fs';
import path from 'path';
import * as _log from './log.js';
import { atomicWrite } from './fsutil.js';
import { pidAlive } from './pid.js';
import { run as _run } from './exec.js';
import { ownerLive, ownerState, processStartMs } from './lockowner.js';
import * as _journal from './kfagent/journal.js';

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

// Is this session in a turn? 'busy' works; 'waiting' asks the person something in the middle of one. Closing Claude
// cuts both. Nothing else tests the status of a session.
const inTurn = (s) => !!s && !!s.status && s.status !== 'idle';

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

// The last such line at the end of a transcript, parsed, or null. counts(line): leave others out.
const EDGE_BYTES = 512 * 1024;
function lastEdge(file, counts) {
  const fd = fs.openSync(file, 'r');
  let text;
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, EDGE_BYTES));
    text = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, size - buf.length)).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
  const edges = text
    .split('\n')
    .filter(isTurnEdge)
    .map((l) => JSON.parse(l));
  return (counts ? edges.filter(counts) : edges).pop() || null;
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
  // A file that cannot be read says nothing.
  const ended = function (s) {
    const now = status(s);
    return now !== null && !inTurn({ status: now });
  };
  const out = { stopped: 0, left: 0, cut: [] };
  if (process.platform === 'win32') return Object.assign(out, { left: sessions.length }); // the quit ends them
  const mine = ancestorsOf(process.pid, run);
  await Promise.all(
    sessions.map(async function (s) {
      const pid = Number(s && s.pid);
      const was = named(ctx, s, turns);
      if (!was || was.start === null || mine.has(pid)) return void out.left++;
      const done = () => !alive(pid) || ended(s) || !sameTurn(ctx, s, was.turn);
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

const YES = /^(y|yes|e|evet)$/i;
const NO = /^(n|no|h|hay[ıi]r)$/i;
const TAKE_BACK = 'to take the no back: keyflip agent abort';
const KEPT = 'a Claude session is still working, and you said no to cutting it (' + TAKE_BACK + ')';
const UNASKED = 'nobody could be told that working agents would be cut, so they are not cut (see: keyflip notify)';

// ---- the question on disk ----------------------------------------------------------------------
// <id>.json: { id, target, by: 'terminal' | 'notice', starter: 'hand' | 'service', asker: pid, at, shown,
//              sessions: [identify], answer?, cutting? }
// <id>.no: { target }: the person wants to wait until the agents are done. Each switch to that account has a file of
// its own (carry), so the end of one (forget) does not take the no from another.
// The id is the one of the desktop flow, run-<pid>-<time> for a switch that lives in one process, or REQUEST.
const RUN_ID = /^run-(\d+)-(\d+)$/;
const REQUEST = 'request'; // a recorded desktop switch that has no flow yet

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
function sayNo(ctx, sw) {
  writeJson(ctx, noFile(ctx, sw.id), { target: sw.target });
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

// Is this switch over? One that lives in a process ends with it, a desktop flow when its journal is closed.
function isOver(ctx, id) {
  const run = RUN_ID.exec(id);
  if (run) return !ownerLive(Number(run[1]), Number(run[2]));
  const rec = _journal.read(ctx, id);
  return !!rec && rec.status === 'closed';
}

// Does a no stand for the account of this switch? sw: { id, target }; without a target (Claude is closed for something
// else than a switch) every no counts.
function kept(ctx, sw) {
  return files(ctx).some(function (f) {
    if (!f.endsWith('.no')) return false;
    const id = f.slice(0, -3);
    if (id === sw.id) return true;
    return !isOver(ctx, id) && (!sw.target || (readJson(noFile(ctx, id)) || {}).target === sw.target);
  });
}

// The same, and this switch has the no from now on, also when the one that got it ends.
function carry(ctx, sw) {
  if (!kept(ctx, sw)) return false;
  if (!fs.existsSync(noFile(ctx, sw.id))) sayNo(ctx, sw);
  return true;
}

// Only one desktop switch is recorded at a time: what others than this one left behind is over. A switch that lives in
// a running process looks after itself.
function sweep(ctx, id) {
  files(ctx).forEach(function (f) {
    const old = f.replace(/\.(json|no)$/, '');
    if (old === id || (RUN_ID.test(old) && !isOver(ctx, old))) return;
    fs.rmSync(path.join(dirOf(ctx), f), { force: true });
  });
}

// A new desktop flow: a no said while its request had no flow yet, or to another switch to that account, goes on.
function adopt(ctx, sw) {
  carry(ctx, sw);
  sweep(ctx, sw.id);
}

// The person says no to this switch. -> false: too late (the cut has begun, or the switch is over); it is not kept then
function decline(ctx, sw) {
  const late = function () {
    const q = readQuestion(ctx, sw.id);
    return q ? !!q.cutting : isOver(ctx, sw.id);
  };
  if (late()) return false;
  const before = fs.existsSync(noFile(ctx, sw.id));
  if (!before) sayNo(ctx, sw);
  // The cut says that it begins and then looks for a no; here it is the other way round, so one of them sees it.
  // No question any more, but not over: the agents were done just now, and the no is for those that begin later.
  if (!late()) return true;
  if (!before) fs.rmSync(noFile(ctx, sw.id), { force: true });
  return false;
}

// The person says no (`keyflip agent wait`), from anywhere, as long as the question stands and nothing is cut yet.
// -> { kept: [account], late: [account] } (late: the cut has begun)
function keepAgents(ctx) {
  const out = { kept: [], late: [] };
  files(ctx).forEach(function (f) {
    if (!f.endsWith('.json')) return;
    const id = f.slice(0, -5);
    if (isOver(ctx, id)) return forget(ctx, id);
    const q = readQuestion(ctx, id);
    if (q) (decline(ctx, { id: id, target: q.target }) ? out.kept : out.late).push(q.target);
  });
  return out;
}

// The person takes the no back (`keyflip agent abort`). The questions to its accounts go first: one that is still up
// would count as unanswered, and its minute is long over. A switch that still waits asks again.
// -> [account]
function takeBack(ctx) {
  const targetOf = (f) => (readJson(path.join(dirOf(ctx), f)) || {}).target;
  const all = files(ctx);
  const nos = all.filter((f) => f.endsWith('.no'));
  const targets = new Set(nos.filter((f) => !isOver(ctx, f.slice(0, -3))).map(targetOf));
  all
    .filter((f) => f.endsWith('.json') && targets.has(targetOf(f)))
    .concat(nos)
    .forEach((f) => fs.rmSync(path.join(dirOf(ctx), f), { force: true }));
  return Array.from(targets).filter(Boolean);
}

// Throw away what was typed so far. The terminal is raw meanwhile, or a line without its Enter would stay in it.
// -> was Ctrl+C among it?
const DISCARD_MS = 50;
async function discardTyped(input) {
  let stop = false;
  const eat = function (chunk) {
    if (String(chunk).indexOf('\u0003') !== -1) stop = true;
  };
  if (input.isTTY) input.setRawMode(true);
  input.on('data', eat);
  input.resume();
  // The immediate comes after a read, however late the timer is.
  await new Promise((r) => setTimeout(() => setImmediate(r), DISCARD_MS));
  input.removeListener('data', eat);
  input.pause();
  if (input.isTTY) input.setRawMode(false);
  return stop;
}

// The question on a terminal. It does not block: the switch goes on looking whether the agent has finished.
// io: { input, output, createInterface }. said(yes) writes the answer down, in the step that reads it.
function terminalAsker(io) {
  let rl = null;
  function close() {
    if (rl) rl.close();
    rl = null;
  }
  // readline takes Ctrl+C for itself; here it stops the switch, as everywhere else.
  const interrupt = () => process.kill(process.pid, 'SIGINT');
  return {
    by: 'terminal',
    ask: async function (text, answerMs, _target, said) {
      if (rl) io.output.write('\n');
      close();
      const wait = Math.round(answerMs / 1000);
      io.output.write(text + '.\nCut it and switch? Type y or n (no answer in ' + wait + ' s means yes).\n');
      // Only a key pressed after the question was there answers it.
      if (await discardTyped(io.input)) interrupt();
      rl = io.createInterface({ input: io.input, output: io.output });
      const put = function () {
        rl.question('[y/n] ', function (a) {
          const t = String(a || '').trim();
          if (!NO.test(t) && !YES.test(t)) return put(); // an empty line is no answer
          said(YES.test(t));
          close();
        });
      };
      rl.on('SIGINT', function () {
        close();
        interrupt();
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
// is at one. opts.service: the background service asks, not a command line.
function create(ctx, opts) {
  return {
    afterMs: opts.seconds * 1000,
    answerMs: ctx.forceAnswerMs === undefined ? ANSWER_MS : ctx.forceAnswerMs, // tests
    starter: opts.service ? 'service' : 'hand',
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

// Was the question put by this asker? The background service is a new process at every round, so its question counts
// for whichever round comes next; the one of a command line belongs to its process. Neither stands for the other, even
// if both are notifications: the one that comes later waits its own time and asks for itself.
function isMine(force, q) {
  if (!q || !q.shown || q.starter !== force.starter) return false;
  return q.asker === process.pid || force.starter === 'service';
}
const asking = (ctx, sw) => !kept(ctx, sw) && !!readQuestion(ctx, sw.id);

// The person answered the question on the terminal.
function answered(ctx, force, sw, yes) {
  if (!yes) return void decline(ctx, sw);
  const q = readQuestion(ctx, sw.id);
  if (isMine(force, q)) writeQuestion(ctx, Object.assign(q, { answer: true }));
}

// One look at the agents: asks when it is time, and says how it goes on. sw: { id, target, startedAt }.
// -> 'wait' | 'keep' (the person wants to wait) | 'cut' | 'unasked' (the question reached nobody: nothing is cut)
async function look(ctx, force, sw, sessions, now) {
  if (carry(ctx, sw)) {
    force.asker.close();
    return 'keep';
  }
  const q = readQuestion(ctx, sw.id); // after the no, for takeBack() removes the question first
  const mine = isMine(force, q);
  if (mine) {
    // One that has finished is no longer part of it.
    const turns = q.sessions.filter((was) => sessions.some((s) => isTurn(ctx, s, was)));
    if (sessions.every((s) => named(ctx, s, turns))) {
      const yes = q.answer === true || now - q.at >= force.answerMs;
      if (yes || turns.length < q.sessions.length)
        writeQuestion(ctx, Object.assign(q, { sessions: turns }, yes ? { answer: true } : null));
      if (yes) force.asker.close();
      return yes ? 'cut' : 'wait';
    }
  } else if (now - sw.startedAt < force.afterMs) return 'wait';
  // It reached nobody a moment ago: tried again after as long as an answer may take, not at every look.
  if (force.unaskedAt !== undefined && now - force.unaskedAt < force.answerMs) return 'unasked';
  // Asked for the first time, or over again for a turn that the question did not name.
  const next = {
    id: sw.id,
    target: sw.target,
    by: force.asker.by,
    starter: force.starter,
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
    shown = await force.asker.ask(describe(ctx, sessions, now), force.answerMs, sw.target, (yes) =>
      answered(ctx, force, sw, yes),
    );
  } catch (e) {
    why = (e && e.message) || String(e);
  }
  if (!shown) {
    dropQuestion(ctx, sw.id);
    force.unaskedAt = now;
    _log.log('switch: the question about the working agents could not be shown: ' + why);
    return 'unasked';
  }
  // The minute runs from when it was shown: a slow notification channel takes nothing from it.
  const took = Date.now() - began;
  writeQuestion(ctx, Object.assign(next, { shown: true, at: now + (took < 1000 ? 0 : took) }));
  return 'wait';
}

// Right before Claude is closed, for whatever reason: the list is read again, and only turns that may be cut are.
// read() -> the working sessions. Without force nobody is asked here (the switch has its own wait, or the person was
// asked whether to close Claude); then only a no that stands keeps Claude open.
// -> { again: a session works that may not be cut, so Claude may not be closed; all: the sessions that were allowed;
//      stopped, left, cut: see stopSessions }
async function cut(ctx, force, sw, read) {
  const out = { again: false, all: [], stopped: 0, left: 0, cut: [] };
  if (!force && !kept(ctx, sw)) return out;
  const sessions = await read();
  if (!sessions.length) return out;
  const q = readQuestion(ctx, sw.id);
  const may = () => !!force && isMine(force, q) && q.answer === true && !kept(ctx, sw);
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
// -> 'unasked': nobody could be asked, also not at a second try. The switch has to stop: the agents may not be cut, and
// nobody is there to see that it waits.
async function hold(ctx, force, sw, deps) {
  const nap = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now || Date.now;
  let said = null;
  let unasked = null; // since when
  for (;;) {
    const sessions = deps.sessions();
    if (!sessions.length) {
      force.asker.close();
      return dropQuestion(ctx, sw.id);
    }
    const what = await look(ctx, force, sw, sessions, now());
    if (what === 'cut') return;
    if (what !== 'unasked') unasked = null;
    else if (unasked === null) unasked = now();
    else if (now() - unasked >= force.answerMs) return what;
    if (what !== said && deps.onWait)
      deps.onWait(
        what === 'keep'
          ? 'waiting until they are done (Ctrl+C stops the switch; ' + TAKE_BACK + ')'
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
  KEPT,
  UNASKED,
  REQUEST,
  inTurn,
  isTurnEdge,
  lastEdge,
  transcriptOf,
  parse,
  describe,
  identify,
  stopSessions,
  keepAgents,
  takeBack,
  create,
  newRun,
  look,
  cut,
  hold,
  kept,
  carry,
  asking,
  dropQuestion,
  forget,
  adopt,
  sweep,
};
