// CLI for the pacing model (`keyflip pace …`) and keyflip's own supervision agent (`keyflip agent run |
// install | uninstall | supervisor`). The desktop-flow agent commands (status, rehearse, abort, ab) stay
// in cli.js.
import path from 'path';
import * as pace from './pace.js';
import * as sup from './kfsupervisor.js';
import * as ledger from './ledger.js';
import * as lock from './lock.js';
import * as profiles from './profiles.js';
import * as accountdir from './accountdir.js';

const HOOK_LOCK_BUDGET_MS = 2000;

function hookLockWaitMs(deps, env) {
  if (deps && typeof deps.lockTimeoutMs === 'number' && isFinite(deps.lockTimeoutMs) && deps.lockTimeoutMs >= 0) {
    return deps.lockTimeoutMs;
  }
  const raw = (env || process.env).KEYFLIP_HOOK_LOCK_WAIT_MS;
  const v = raw === undefined || raw === null ? '' : String(raw).trim();
  if (/^[0-9]+$/.test(v)) {
    const n = Number(v);
    if (isFinite(n)) return Math.min(10000, Math.max(50, n));
  }
  return HOOK_LOCK_BUDGET_MS;
}

const PACE_USAGE = [
  'usage: keyflip pace [--json] [--cached] [--model M] [--pools] [--strategy pace|use-it-or-lose-it] [--next N]',
  '       keyflip pace --watch [--interval S]          (a terminal view: quota bars and reset countdowns)',
  '       keyflip pace note <account> quota|rate        (record a 429: quota = spent, rate = per-minute)',
  '       keyflip pace clear <account>|--all            (remove the spent and rate marks of one or every account)',
  '       keyflip pace hook session-start|stop-failure|resume-wait  (Claude Code plugin hooks; read the hook JSON on stdin)',
  '  Per account: used, left, hours to reset, burn per hour, the safe rate per hour and the',
  '  recommendation (take more, normal, slow down, rest). Also which account takes the next',
  '  `keyflip run --account auto` job, and where the desktop app should be (it is only recommended).',
].join('\n');

const AGENT_USAGE = [
  'usage: keyflip agent run [--once] [--json]   the supervision loop (every agent.intervalMinutes)',
  '       keyflip agent install | uninstall      the launchd agent ' + sup.LABEL,
  '       keyflip agent supervisor [--json]      is the loop running, and its last tick',
  '       keyflip agent switch [<account>] [--surface cli|app|all]   change the account (default: the one with room)',
  '       keyflip agent ask "<request>"          the same in your own words, through the model of the agent',
].join('\n');

function flag(rest, name) {
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--' + name) return rest[i + 1];
    if (rest[i].indexOf('--' + name + '=') === 0) return rest[i].slice(name.length + 3);
  }
  return undefined;
}

async function readStdin(deps) {
  if (deps && typeof deps.stdin === 'string') return deps.stdin;
  if (process.stdin.isTTY) return '';
  return new Promise(function (resolve) {
    let buf = '';
    const t = setTimeout(function () {
      resolve(buf);
    }, 2000);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', function (d) {
      buf += d;
      if (buf.length > 1024 * 1024) buf = buf.slice(-1024 * 1024);
    });
    process.stdin.on('end', function () {
      clearTimeout(t);
      resolve(buf);
    });
  });
}

// Which saved account a Claude Code session runs on: its CLAUDE_CONFIG_DIR is an account directory
// (keyflip run --account), else the live login's account. null for a session that was started with a login of its own:
// its limit is not the one of the live account.
async function sessionAccount(ctx, env) {
  if (
    env.KEYFLIP_ACCOUNT &&
    profiles.isValidName(env.KEYFLIP_ACCOUNT) &&
    profiles.exists(ctx.configDir, env.KEYFLIP_ACCOUNT)
  )
    return env.KEYFLIP_ACCOUNT;
  const dir = env.CLAUDE_CONFIG_DIR ? path.resolve(env.CLAUDE_CONFIG_DIR) : null;
  if (dir) {
    // <configDir>/accounts/<n>/claude (keyflip run --account) or <configDir>/sessions/<n> (a parallel
    // session). Any other config directory is not one keyflip knows: no account is guessed for it.
    const acc = path.relative(path.resolve(accountdir.accountsRoot(ctx)), dir).split(path.sep);
    if (acc.length === 2 && acc[1] === 'claude' && profiles.isValidName(acc[0])) return acc[0];
    const ses = path.relative(path.resolve(path.join(ctx.configDir, 'sessions')), dir).split(path.sep);
    if (ses.length === 1 && profiles.isValidName(ses[0]) && profiles.exists(ctx.configDir, ses[0])) return ses[0];
    return null;
  }
  try {
    const { ownLogin } = await import('./limitresume.js');
    if (ownLogin(ctx, Number(env.CLAUDE_PID) || undefined, env)) return null;
    const identity = await import('./identity.js');
    const id = await identity.resolveLive(ctx, { network: false });
    return (id && (id.name || id.likely)) || null;
  } catch {
    return null;
  }
}

// See limitresume.js. Nothing is read, the login's name included, while the setting is off.
async function resumeWait(ctx, data, env, deps) {
  const lr = await import('./limitresume.js');
  if (!lr.enabled(ctx) || !data) return;
  // A session with a config directory of its own keeps the login of that directory.
  if (env.CLAUDE_CONFIG_DIR && path.resolve(env.CLAUDE_CONFIG_DIR) !== path.join(ctx.home, '.claude')) return;
  const accountNow = function () {
    return sessionAccount(ctx, env);
  };
  // By the last reading; the mark that the other hook is making now says nothing about a login that has just moved.
  const hasRoom = async function (name) {
    const p = await pace.pace(ctx, Object.assign({ cached: true, desktopAccount: null }, deps.pace || {}));
    const row = p.accounts.find((r) => r.account === name);
    return !!row && typeof row.used === 'number' && row.used < 100 && !(row.fiveHour >= 100);
  };
  const text = JSON.stringify(data);
  const ls = await import('./limitswitch.js');
  const r = await lr.run(
    ctx,
    {
      sessionId: typeof data.session_id === 'string' ? data.session_id : null,
      transcript: typeof data.transcript_path === 'string' ? data.transcript_path : null,
      text: text,
      entrypoint: env.CLAUDE_CODE_ENTRYPOINT,
      pid: Number(env.CLAUDE_PID) || undefined,
      cwd: typeof data.cwd === 'string' ? data.cwd : null,
      projectDir: env.CLAUDE_PROJECT_DIR || (typeof data.cwd === 'string' ? data.cwd : null),
      agentId: data.agent_id,
      account: await accountNow(),
      untilMs: ls.detect(text).untilMs,
    },
    Object.assign({ accountNow: accountNow, hasRoom: hasRoom, env: env }, deps.resume || {}),
  );
  if (!r.resume) return;
  (deps.stderr || process.stderr).write(lr.WAKE_TEXT + '\n');
  process.exitCode = 2;
}

// Claude Code hooks. They never block a session: any failure prints nothing and exits 0.
//  session-start  adds one line of context: the session's account and its pace (cached readings only)
//  stop-failure   a turn ended on an API error: a 429 is recorded against the session's account (quota:
//                 the next job goes elsewhere; rate: pace on it). The credential is never swapped: other
//                 sessions and the headless jobs keep their accounts.
//  resume-wait    the same event, in the background: waits until keyflip moved the login and lets the session go
//                 on (limitresume.js). Exit code 2 is what wakes it, and only this event ever sets it.
async function hook(ctx, event, io, deps) {
  deps = deps || {};
  const env = deps.env || process.env;
  const input = await readStdin(deps);
  let data = null;
  try {
    data = input ? JSON.parse(input) : null;
  } catch {
    data = null;
  }
  if (event === 'resume-wait') return resumeWait(ctx, data, env, deps);
  const account = await sessionAccount(ctx, env);
  if (event === 'session-start') {
    if (!account) return;
    const p = await pace.pace(ctx, Object.assign({ cached: true, desktopAccount: null }, deps.pace || {}));
    const row = p.accounts.filter(function (r) {
      return r.account === account;
    })[0];
    if (!row) return;
    let text =
      'keyflip: this session runs on account ' + account + ' — ' + row.recommendation + ' (' + row.reason + ').';
    if (row.recommendation === 'rest' && p.next.account)
      text += ' Start long or new work on ' + p.next.account + ': keyflip run --account auto -- claude -p "…"';
    process.stdout.write(
      JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } }) + '\n',
    );
    return;
  }
  if (event === 'stop-failure') {
    const text = data ? JSON.stringify(data) : input;
    const m = pace.limitMatch(text);
    const kind = m ? m.kind : null;
    if (!kind || !account) return;
    // The evidence goes with the mark: the matched text (redacted, 200 characters), the session, the
    // surface. Without it a wrong mark cannot be traced afterwards.
    const sessionId = data && typeof data.session_id === 'string' ? data.session_id : null;
    const entrypoint = env.CLAUDE_CODE_ENTRYPOINT;
    const budgetMs = hookLockWaitMs(deps, env);
    const errOut = deps.stderr || process.stderr;
    // Run-to-limit mode: a spent pool swaps the live CLI login to the next account right here, so the
    // next turn of this session (and of every session on the live login) continues on it.
    const ls = await import('./limitswitch.js');
    if (kind === 'quota' && ls.enabled(ctx, env)) {
      const waitStart = Date.now();
      const r = await ls.switchInPlace(
        ctx,
        { account: account, text: text, entrypoint: entrypoint, sessionId: sessionId },
        Object.assign({ lockTimeoutMs: budgetMs }, deps.limit || {}),
      );
      if (r && r.deferred) {
        const waitedMs = Math.max(0, Date.now() - waitStart);
        const reason = r.reason || 'deferred: lock busy';
        errOut.write('keyflip pace hook stop-failure: ' + reason + ' (waited ' + waitedMs + ' ms)\n');
      }
      return;
    }
    const acquireFn = (deps.lock && deps.lock.acquire) || lock.acquire;
    let n;
    const waitStart = Date.now();
    try {
      const probe = await acquireFn(ctx.configDir, { resource: 'pace-pick', timeoutMs: budgetMs });
      probe.release();
      n = await pace.noteLimit(ctx, account, kind, {
        source: 'hook',
        matched: pace.evidenceLine(text, m.index, m.text),
        sessionId: sessionId,
        entrypoint: entrypoint,
      });
    } catch (e) {
      if (lock.isBusy(e)) {
        const waitedMs = Math.max(0, Date.now() - waitStart);
        errOut.write('keyflip pace hook stop-failure: deferred: lock busy (waited ' + waitedMs + ' ms)\n');
        return;
      }
      throw e;
    }
    ledger.append(ctx, {
      kind: 'pace.limit',
      tool: 'claude',
      account: account,
      surface: 'cli',
      result: kind,
      reason: pace.evidenceReason(
        kind === 'quota' ? 'spent pool (StopFailure hook)' : 'per-minute limit (StopFailure hook)',
        n,
      ),
    });
    return;
  }
  return io.fail('unknown hook event: ' + event + '\n' + PACE_USAGE);
}

async function paceCli(ctx, rest, io, deps) {
  deps = deps || {};
  if (rest.indexOf('--help') !== -1 || rest.indexOf('-h') !== -1) {
    io.print(PACE_USAGE);
    return;
  }
  if (rest[0] === 'hook') {
    try {
      return await hook(ctx, rest[1], io, deps);
    } catch (e) {
      if (lock.isBusy(e)) {
        (deps.stderr || process.stderr).write('keyflip pace hook: deferred: lock busy\n');
      }
      return; // a hook never breaks the session
    }
  }
  if (rest[0] === 'clear') {
    const all = rest.indexOf('--all') !== -1;
    const account = rest.slice(1).filter(function (a) {
      return a && a.indexOf('--') !== 0;
    })[0];
    if ((!all && !account) || (all && account)) return io.fail('usage: keyflip pace clear <account>|--all');
    let r;
    try {
      r = await pace.clearMarks(ctx, all ? null : account, deps.clear || {});
    } catch (e) {
      if (lock.isBusy(e)) {
        io.fail(lock.busyMessage('pace clear', e));
        process.exitCode = lock.EXIT_TEMPFAIL;
        return;
      }
      return io.fail(e.message);
    }
    ledger.append(ctx, {
      kind: 'pace.clear',
      tool: 'claude',
      account: all ? undefined : account,
      result: r.removed.length ? 'cleared' : 'none',
      reason: r.removed.length
        ? 'cleared by hand: ' +
          r.removed
            .map(function (x) {
              return x.account + ' ' + x.kind + ' (' + (x.source || '?') + ', ' + x.at + ')';
            })
            .join(', ')
        : 'cleared by hand: no marks for ' + (all ? 'any account' : account),
    });
    if (io.JSON_MODE) return io.jsonOut(r);
    if (!r.removed.length) {
      io.print('no marks to clear' + (all ? '' : ' for ' + account));
      return;
    }
    r.removed.forEach(function (x) {
      io.print(
        x.account +
          ': removed the ' +
          x.kind +
          ' mark (at ' +
          x.at +
          ', until ' +
          x.until +
          (x.source ? ', source ' + x.source : '') +
          ')',
      );
    });
    return;
  }
  if (rest[0] === 'note') {
    const account = rest[1];
    const kind = rest[2];
    if (!account || !kind) return io.fail('usage: keyflip pace note <account> quota|rate');
    if (!profiles.exists(ctx.configDir, account)) return io.fail("no saved account '" + account + "'");
    let r;
    try {
      r = await pace.noteLimit(ctx, account, kind, Object.assign({ source: 'cli' }, deps.note || {}));
    } catch (e) {
      if (lock.isBusy(e)) {
        io.fail(lock.busyMessage('pace note', e));
        process.exitCode = lock.EXIT_TEMPFAIL;
        return;
      }
      return io.fail(e.message);
    }
    ledger.append(ctx, {
      kind: 'pace.limit',
      tool: 'claude',
      account: account,
      result: kind,
      reason: 'recorded by hand',
    });
    if (io.JSON_MODE) return io.jsonOut(r);
    io.print(account + ': ' + kind + ' limit recorded until ' + r.until);
    return;
  }
  const asJson = io.JSON_MODE || rest.indexOf('--json') !== -1;
  const nextN = parseInt(flag(rest, 'next') || '0', 10);
  const opts = Object.assign(
    {
      cached: rest.indexOf('--cached') !== -1,
      model: flag(rest, 'model'),
      strategy: flag(rest, 'strategy'),
      upcoming: nextN > 0 ? Math.min(nextN, 20) : undefined,
    },
    deps.pace || {},
  );
  try {
    pace.strategyOf(ctx, opts.strategy);
  } catch (e) {
    return io.fail(e.message);
  }
  if (rest.indexOf('--watch') !== -1) {
    const sec = Math.max(5, parseInt(flag(rest, 'interval') || '30', 10) || 30);
    for (;;) {
      const p = await pace.pace(ctx, opts);
      process.stdout.write('\x1b[2J\x1b[H');
      io.print('keyflip pace — ' + new Date().toLocaleString() + '   (every ' + sec + ' s, Ctrl-C to stop)\n');
      io.print(pace.renderText(p, { pools: true }));
      await new Promise(function (r) {
        setTimeout(r, sec * 1000);
      });
    }
  }
  const p = await pace.pace(ctx, opts);
  if (asJson) {
    if (io.JSON_MODE) return io.jsonOut(p);
    process.stdout.write(JSON.stringify(p, null, 2) + '\n');
    return;
  }
  io.print(pace.renderText(p, { pools: rest.indexOf('--pools') !== -1 }));
}

// `keyflip agent switch|ask`: a person asks the agent to change the account. One line comes back.
async function agentAccount(ctx, rest, io, deps, asJson) {
  const words = [];
  let surface;
  for (let i = 1; i < rest.length; i++) {
    if (rest[i] === '--json') continue;
    if (rest[i] === '--surface') surface = rest[++i];
    else if (rest[i].indexOf('--surface=') === 0) surface = rest[i].slice('--surface='.length);
    else if (rest[i][0] === '-') return io.fail('unknown option: ' + rest[i] + '\n' + AGENT_USAGE);
    else words.push(rest[i]);
  }
  const ask = rest[0] === 'ask';
  if ((ask && !words.length) || (!ask && words.length > 1) || (ask && surface !== undefined))
    return io.fail(AGENT_USAGE);
  if (surface !== undefined && ['cli', 'app', 'all'].indexOf(surface) === -1)
    return io.fail("--surface must be cli, app or all, not '" + surface + "'");
  let r;
  if (ask) {
    const tl = await import('./kfagent/toolloop.js');
    const a = await tl.runSkill(ctx, {
      skill: 'switch-account',
      input: words.join(' '),
      person: true,
      post: deps.post,
      provider: deps.provider,
      deps: deps.tools,
    });
    // What was done is told in keyflip's own words, not in the model's.
    const did = a.calls.filter((c) => c.line).pop();
    r = did
      ? { ok: did.ok, line: did.line }
      : {
          ok: false,
          line: a.ok
            ? 'Nothing was changed. ' + a.text.split('\n')[0].slice(0, 200)
            : 'Nothing was changed: the model gave no answer (' +
              a.reason +
              '). Without it: keyflip agent switch [<account>]',
        };
  } else {
    const as = await import('./agentswitch.js');
    r = await as.asked(ctx, { name: words[0], surface: surface }, deps.account);
  }
  if (!r.ok) process.exitCode = 1;
  if (asJson) return io.JSON_MODE ? io.jsonOut(r) : process.stdout.write(JSON.stringify(r) + '\n');
  io.print(r.line);
}

async function agentCli(ctx, rest, io, deps) {
  deps = deps || {};
  const sub = rest[0];
  const asJson = io.JSON_MODE || rest.indexOf('--json') !== -1;
  if (sub === 'run') {
    if (rest.indexOf('--once') !== -1) {
      const t = await sup.tick(ctx, deps.tick || {});
      if (asJson) return io.JSON_MODE ? io.jsonOut(t) : process.stdout.write(JSON.stringify(t, null, 2) + '\n');
      Object.keys(t.steps).forEach(function (k) {
        io.print(k.padEnd(12) + t.steps[k]);
      });
      if (t.next) io.print('next job: ' + (t.next.account || 'none') + ' — ' + t.next.reason);
      if (t.desktop)
        io.print(
          'desktop: ' + t.desktop.action + (t.desktop.to ? ' to ' + t.desktop.to : '') + ' — ' + t.desktop.reason,
        );
      (t.switches || []).forEach((s) => io.print(s.line));
      if (t.advice && t.advice.ok) io.print('advice: ' + t.advice.text);
      return;
    }
    const r = await sup.loop(ctx, {
      onTick: function (t) {
        const failed = Object.keys(t.steps).filter(function (k) {
          return t.steps[k] !== 'ok' && t.steps[k] !== 'off';
        });
        console.log(
          '[agent] ' + t.at + ' tick: ' + (failed.length ? failed.map((k) => k + ' ' + t.steps[k]).join('; ') : 'ok'),
        );
      },
    });
    if (!r.ok) io.print('a keyflip agent loop is already running (pid ' + r.pid + '); nothing to do');
    return;
  }
  if (sub === 'switch' || sub === 'ask') return agentAccount(ctx, rest, io, deps, asJson);
  if (sub === 'install') {
    const r = sup.install(ctx, {});
    if (asJson) return io.jsonOut(r);
    if (r.ok) io.print('installed ' + sup.LABEL + ' (' + r.path + '), log: ' + r.log);
    else io.print('not installed: ' + r.reason + (r.detail ? ' — ' + r.detail : ''));
    if (!r.ok) process.exitCode = 1;
    return;
  }
  if (sub === 'uninstall') {
    const r = sup.uninstall(ctx, {});
    if (asJson) return io.jsonOut(r);
    io.print((r.existed ? 'removed ' : 'was not installed: ') + r.path);
    return;
  }
  if (sub === 'supervisor') {
    const st = sup.loopState(ctx);
    if (asJson) return io.JSON_MODE ? io.jsonOut(st) : process.stdout.write(JSON.stringify(st, null, 2) + '\n');
    io.print(
      sup.LABEL +
        ': ' +
        (st.alive ? 'running (pid ' + st.pid + ', since ' + st.startedAt + ')' : 'not running') +
        (st.installed === false ? ' — not installed (keyflip agent install)' : ''),
    );
    if (st.last) {
      io.print('last tick: ' + st.last.at);
      Object.keys(st.last.steps || {}).forEach(function (k) {
        io.print('  ' + k.padEnd(12) + st.last.steps[k]);
      });
    }
    return;
  }
  return io.fail(AGENT_USAGE);
}

function isSupervisorCommand(sub) {
  return ['run', 'install', 'uninstall', 'supervisor', 'switch', 'ask'].indexOf(sub) !== -1;
}

export { paceCli, agentCli, hook, sessionAccount, isSupervisorCommand, PACE_USAGE, AGENT_USAGE };
