// `keyflip <account> --force-after[=<seconds>]`: a switch that closes Claude waits for a working agent at most this
// long. Then the person is asked whether to cut it. No answer within a minute means yes.
//
// Where nobody can be asked (the background service, no terminal) a notification says what will happen and how to
// keep the agent (`keyflip agent wait`); the minute runs the same way, so nothing hangs.
//
// Only the turn of a session that Claude Desktop hosts is cut. A `keyflip run` job in a critical section (a push, a
// migration) is still waited for by the switch gate. A cut session keeps its transcript: its id is recorded with the
// switch, for the resume on the new account.
import fs from 'fs';
import path from 'path';
import * as _log from './log.js';
import { atomicWrite } from './fsutil.js';
import { pidAlive } from './pid.js';
import { run as _run } from './exec.js';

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

// What to do about the agents that are still working.
// state: { startedAt, askedAt?, asker?, answer? }; it is kept by the caller, across processes for the agent's flow.
// answer: what the person said since the last look (true | false | null).
// -> 'wait' | 'ask' | 'cut' | 'keep' (the person wants to wait until the agent is done)
function decide(state, o) {
  if (state.answer === false || o.answer === false) return 'keep';
  if (state.answer === true || o.answer === true) return 'cut';
  if (typeof state.askedAt !== 'number') return o.now - state.startedAt >= o.afterMs ? 'ask' : 'wait';
  // The terminal that showed the question is gone (Ctrl+C, a closed window): that was no answer.
  if (state.asker && state.asker !== process.pid && !pidAlive(state.asker)) return 'ask';
  return o.now - state.askedAt >= (o.answerMs === undefined ? ANSWER_MS : o.answerMs) ? 'cut' : 'wait';
}

function lastWroteMs(ctx, s) {
  if (!s || !s.sessionId || !s.cwd) return null;
  const file = path.join(
    ctx.claudeDir || path.join(ctx.home, '.claude'),
    'projects',
    String(s.cwd).replace(/[^A-Za-z0-9]/g, '-'),
    s.sessionId + '.jsonl',
  );
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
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
// running; the quit closes it. -> { stopped: n, left: n } (left: not ours to stop, or it did not stop).
// A pid is only signalled while it still is a Claude process: the file of a dead session can name a pid that is
// someone else's by now. deps: run, kill, alive, status(session), sleep, steps, platform
async function stopSessions(ctx, sessions, deps) {
  deps = deps || {};
  const run = deps.run || _run;
  const kill = deps.kill || process.kill.bind(process);
  const alive = deps.alive || pidAlive;
  const nap = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const status =
    deps.status ||
    function (s) {
      try {
        const f = path.join(ctx.home, '.claude', 'sessions', s.pid + '.json');
        return JSON.parse(fs.readFileSync(f, 'utf8')).status || null;
      } catch {
        return null;
      }
    };
  const out = { stopped: 0, left: 0 };
  if (process.platform === 'win32') return Object.assign(out, { left: sessions.length }); // the quit ends them
  const mine = ancestorsOf(process.pid, run);
  await Promise.all(
    sessions.map(async function (s) {
      const pid = Number(s && s.pid);
      const isClaude = function () {
        const r = run('ps', ['-o', 'command=', '-p', String(pid)]);
        return !!r && r.code === 0 && /claude/i.test(String(r.stdout || ''));
      };
      const done = () => !alive(pid) || status(s) === 'idle';
      if (!Number.isInteger(pid) || pid <= 1 || mine.has(pid)) return void out.left++;
      for (const [signal, ms] of deps.steps || STOP_STEPS) {
        if (done()) break;
        if (!isClaude()) break;
        try {
          kill(pid, signal);
        } catch {
          break;
        }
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

// ---- the open question on disk, so that `keyflip agent wait` can answer it from anywhere ----
function askedFile(ctx) {
  return path.join(ctx.configDir, 'agent', 'cut-asked.json');
}
function readAsked(ctx) {
  try {
    const j = JSON.parse(fs.readFileSync(askedFile(ctx), 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : null;
  } catch {
    return null;
  }
}
function writeAsked(ctx, rec) {
  fs.mkdirSync(path.dirname(askedFile(ctx)), { recursive: true, mode: 0o700 });
  atomicWrite(askedFile(ctx), JSON.stringify(rec) + '\n', 0o600);
}
function dropAsked(ctx) {
  fs.rmSync(askedFile(ctx), { force: true });
}
// The person says no: the switch waits until the agents are done. -> the account of the switch, or null: nothing asks.
function keepAgents(ctx, now) {
  const rec = readAsked(ctx);
  if (!rec || !((now || Date.now()) - rec.at < 2 * ANSWER_MS)) return null;
  writeAsked(ctx, Object.assign(rec, { keep: true }));
  return rec.target || '?';
}
const kept = (ctx) => ((readAsked(ctx) || {}).keep === true ? false : null);

// The question on a terminal. It does not block: the switch goes on looking whether the agent has finished.
// io: { input, output, createInterface }
function terminalAsker(ctx, io) {
  let rl = null;
  let answer = null;
  function close() {
    if (rl) rl.close();
    rl = null;
  }
  return {
    pid: process.pid,
    answer: () => (answer === null ? kept(ctx) : answer),
    ask: function (text, answerMs, target) {
      close();
      writeAsked(ctx, { at: Date.now(), target: target });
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
    },
    close: function () {
      if (rl) io.output.write('\n');
      close();
      dropAsked(ctx);
    },
  };
}

// Nobody at a terminal: a notification names the sessions and the way to keep them.
function noticeAsker(ctx, notify) {
  return {
    pid: null,
    answer: () => kept(ctx),
    ask: async function (text, answerMs, target) {
      writeAsked(ctx, { at: Date.now(), target: target });
      await notify(
        text +
          '. Claude is closed in ' +
          Math.round(answerMs / 1000) +
          ' s to switch to ' +
          target +
          '. To wait until it is done: keyflip agent wait',
      );
    },
    close: () => dropAsked(ctx),
  };
}

// What a switch gets: opts.seconds, opts.notify, and opts.terminal ({ input, output, createInterface }) when a person
// is at one.
function create(ctx, opts) {
  return {
    afterMs: opts.seconds * 1000,
    answerMs: ctx.forceAnswerMs === undefined ? ANSWER_MS : ctx.forceAnswerMs, // tests
    asker: opts.terminal ? terminalAsker(ctx, opts.terminal) : noticeAsker(ctx, opts.notify),
    stop: (sessions, deps) => stopSessions(ctx, sessions, deps),
  };
}

// One look at the agents: asks when it is time, and says how it goes on. state is changed in place.
// -> 'wait' | 'keep' | 'cut'
async function look(ctx, force, state, sessions, target, now) {
  const what = decide(state, {
    now: now,
    afterMs: force.afterMs,
    answerMs: force.answerMs,
    // Before the question there is no answer: a "no" on disk is one that an earlier switch left behind.
    answer: typeof state.askedAt === 'number' ? force.asker.answer() : null,
  });
  if (what === 'ask') {
    state.askedAt = now;
    state.asker = force.asker.pid;
    try {
      await force.asker.ask(describe(ctx, sessions, now), force.answerMs, target);
    } catch (e) {
      _log.log('switch: the question about the working agents could not be shown: ' + ((e && e.message) || e));
    }
    return 'wait';
  }
  if (what === 'wait') return what;
  state.answer = what === 'cut';
  force.asker.close();
  return what;
}

// The switch of all surfaces has no flow of its own: wait here until the agents are done or may be cut.
// deps: sessions() -> the working ones, sleep, now, onWait(why). -> the sessions to cut ([] when they are done)
async function hold(ctx, force, target, deps) {
  const nap = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now || Date.now;
  const state = { startedAt: now() };
  let said = null;
  for (;;) {
    const sessions = deps.sessions();
    if (!sessions.length) {
      force.asker.close();
      return [];
    }
    const what = await look(ctx, force, state, sessions, target, now());
    if (what === 'cut') return sessions;
    if (what !== said && deps.onWait)
      deps.onWait(
        what === 'keep' ? 'waiting until they are done (Ctrl+C stops the switch)' : describe(ctx, sessions, now()),
      );
    said = what;
    await nap(Math.min(1000, force.answerMs));
  }
}

export { DEFAULT_SECONDS, ANSWER_MS, parse, decide, describe, stopSessions, keepAgents, create, look, hold };
