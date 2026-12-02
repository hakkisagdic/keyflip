// CLI for the runner (`keyflip run --owner … -- cmd`, `keyflip run list|status|logs|wait|stop|critical|
// orphans-at-risk|serve|install|uninstall|service`) and the ledger (`keyflip ledger query`).
// `keyflip run <account>` (a parallel Claude session) stays in cli.js: isRunnerInvocation tells them apart.
import os from 'os';
import * as runner from './runner.js';
import * as ledger from './ledger.js';

const RUN_USAGE = [
  'usage: keyflip run --owner <tool>:<session-or-name> [--critical-lock <path>] [--critical]',
  '                   [--cwd D] [--log F] [--label L] -- <cmd...>',
  '       keyflip run list [--owner X] [--tool T] [--running]',
  '       keyflip run status|logs|wait|stop <id>      (logs --tail N; wait --timeout S; stop --signal S --grace S [--force])',
  '       keyflip run critical enter|leave [<id>]     (id defaults to $KEYFLIP_JOB_ID inside a job)',
  '       keyflip run orphans-at-risk [--tool T]      (read-only: what would die if that app quit)',
  '       keyflip run install|uninstall|service|serve (the launchd agent ' + runner.LABEL + ')',
  '  tools: ' + runner.TOOLS.join(', '),
  '  The job runs under the keyflip runner in its own process group, not under the caller, so it',
  '  survives the caller (and its app) quitting. keyflip run <account> still starts a parallel session.',
].join('\n');

const LEDGER_USAGE = [
  'usage: keyflip ledger [query] [--since 2h] [--until T] [--tool T] [--kind K] [--owner X]',
  '                      [--account A] [--job ID] [--limit N] [--json]',
  '  The append-only record of what keyflip did (jobs, switch steps, captures, renewals, autoswitch',
  '  ticks). --kind takes a kind (job.start) or a family (job, switch). Read-only.',
].join('\n');

// `keyflip run …` is a runner call when it names an owner or a runner subcommand before `--`. A saved
// account that happens to be named like a subcommand (`keyflip run list`) keeps meaning that account,
// as it did before the runner existed; its jobs are then reached by `keyflip run --owner …` and MCP.
function isRunnerInvocation(rest, hasProfile) {
  const dd = rest.indexOf('--');
  const own = dd === -1 ? rest : rest.slice(0, dd);
  if (own.indexOf('--owner') !== -1 || own.some((a) => a.indexOf('--owner=') === 0)) return true;
  if (!(own.length > 0 && runner.SUBCOMMANDS.indexOf(own[0]) !== -1)) return false;
  return !(typeof hasProfile === 'function' && hasProfile(own[0]));
}

// The shell's convention: the job's code, 128 + signal for a signal, 1 when the end is unknown.
function exitCodeOf(rec) {
  if (typeof rec.exitCode === 'number') return rec.exitCode;
  if (rec.signal) return 128 + ((os.constants.signals && os.constants.signals[rec.signal]) || 0);
  return 1;
}

// Flags with values (--x v or --x=v) and booleans; positionals in order.
function parseArgs(args, valued) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.indexOf('--') === 0) {
      const eq = a.indexOf('=');
      const k = eq === -1 ? a.slice(2) : a.slice(2, eq);
      if (valued.indexOf(k) !== -1) {
        const v = eq === -1 ? args[++i] : a.slice(eq + 1);
        if (v === undefined) throw new Error('--' + k + ' needs a value');
        flags[k] = v;
      } else flags[k] = true;
    } else pos.push(a);
  }
  return { flags: flags, pos: pos };
}

function fmtJob(j) {
  const crit = j.inCritical ? ' CRITICAL(' + j.criticalReasons.join(',') + ')' : '';
  const end =
    j.state === 'running' || j.state === 'queued'
      ? ''
      : ' exit=' +
        (j.exitCode === null || j.exitCode === undefined ? '-' : j.exitCode) +
        (j.signal ? ' ' + j.signal : '');
  return (
    j.id +
    '  ' +
    j.state +
    end +
    crit +
    '  ' +
    j.owner +
    (j.label ? ' [' + j.label + ']' : '') +
    '  pid=' +
    (j.pid || '-') +
    ' pgid=' +
    (j.pgid || '-') +
    '  ' +
    (j.startedAt || j.requestedAt || '')
  );
}

async function runCli(ctx, rest, io) {
  const out = function (obj, human) {
    if (io.JSON_MODE) io.jsonOut(obj);
    else human();
  };
  const dd = rest.indexOf('--');
  const own = dd === -1 ? rest : rest.slice(0, dd);
  const cmd = dd === -1 ? [] : rest.slice(dd + 1);
  if (own.indexOf('--help') !== -1 || own.indexOf('-h') !== -1) {
    io.print(RUN_USAGE);
    return;
  }
  const sub = runner.SUBCOMMANDS.indexOf(own[0]) !== -1 ? own[0] : null;
  let p;
  try {
    p = parseArgs(sub ? own.slice(1) : own, [
      'owner',
      'critical-lock',
      'cwd',
      'log',
      'label',
      'tool',
      'tail',
      'timeout',
      'signal',
      'grace',
    ]);
  } catch (e) {
    return io.fail(e.message + '\n' + RUN_USAGE);
  }
  const f = p.flags;

  if (!sub) {
    if (!cmd.length) return io.fail('nothing to run: put the command after --\n' + RUN_USAGE);
    let rec;
    try {
      rec = await runner.submit(ctx, {
        owner: f.owner,
        cmd: cmd,
        cwd: f.cwd,
        log: f.log,
        label: f.label,
        critical: !!f.critical,
        criticalLock: f['critical-lock'],
      });
    } catch (e) {
      return io.fail(e.message);
    }
    out({ job: rec }, function () {
      io.print(rec.id);
      io.print(
        '  ' + rec.state + ' under the runner' + (rec.pid ? ' (pid ' + rec.pid + ', group ' + rec.pgid + ')' : ''),
      );
      io.print('  log: ' + rec.log);
      io.print('  keyflip run status ' + rec.id + '   ·   keyflip run stop ' + rec.id);
    });
    if (rec.state === 'failed') process.exitCode = 1;
    return;
  }

  switch (sub) {
    case 'list': {
      const jobs = runner.list(ctx, { owner: f.owner, tool: f.tool, running: !!f.running });
      out({ jobs: jobs, runner: runner.runnerState(ctx) }, function () {
        if (!jobs.length) io.print('no jobs' + (f.running ? ' running' : ''));
        jobs.forEach(function (j) {
          io.print(fmtJob(j));
        });
      });
      return;
    }
    case 'status': {
      if (!p.pos[0]) return io.fail('usage: keyflip run status <id>');
      let j;
      try {
        j = runner.status(ctx, p.pos[0]);
      } catch (e) {
        return io.fail(e.message);
      }
      out({ job: j }, function () {
        io.print(fmtJob(j));
        io.print('  tool: ' + j.tool + '   cwd: ' + j.cwd);
        io.print('  command: ' + j.cmd.join(' '));
        io.print('  log: ' + j.log);
        if (j.criticalLock) io.print('  critical lock: ' + j.criticalLock);
      });
      return;
    }
    case 'logs': {
      if (!p.pos[0]) return io.fail('usage: keyflip run logs <id> [--tail N]');
      let l;
      try {
        l = runner.logs(ctx, p.pos[0], { tail: f.tail === undefined ? 200 : f.tail });
      } catch (e) {
        return io.fail(e.message);
      }
      out(l, function () {
        process.stdout.write(l.lines.join('\n') + (l.lines.length ? '\n' : ''));
      });
      return;
    }
    case 'wait': {
      if (!p.pos[0]) return io.fail('usage: keyflip run wait <id> [--timeout S]');
      let w;
      try {
        w = await runner.wait(ctx, p.pos[0], { timeoutMs: f.timeout ? parseFloat(f.timeout) * 1000 : 0 });
      } catch (e) {
        return io.fail(e.message);
      }
      out(w, function () {
        io.print(fmtJob(w.record));
        if (!w.done) io.print('  still running after the timeout');
      });
      // A job killed by a signal, lost, failed or ended with an unknown status is never a success.
      process.exitCode = w.done ? exitCodeOf(w.record) : 124;
      return;
    }
    case 'stop': {
      if (!p.pos[0])
        return io.fail('usage: keyflip run stop <id> [--signal SIGTERM] [--grace 5] [--no-kill] [--force]');
      let r;
      try {
        r = await runner.stop(ctx, p.pos[0], {
          signal: f.signal,
          graceMs: f.grace !== undefined ? parseFloat(f.grace) * 1000 : undefined,
          force: !f['no-kill'],
          forceGroup: !!f.force,
          by: 'cli',
        });
      } catch (e) {
        return io.fail(e.message);
      }
      out(r, function () {
        io.print((r.stopped ? 'stopped' : 'not stopped') + ' (' + (r.result || r.reason) + ')  ' + fmtJob(r.record));
      });
      if (!r.stopped && r.result !== 'signalled') process.exitCode = 1;
      return;
    }
    case 'critical': {
      const which = p.pos[0];
      const id = p.pos[1] || process.env.KEYFLIP_JOB_ID;
      if ((which !== 'enter' && which !== 'leave') || !id)
        return io.fail(
          'usage: keyflip run critical enter|leave <id>   (inside a job the id defaults to $KEYFLIP_JOB_ID)',
        );
      let r;
      try {
        r = runner.critical(ctx, id, which === 'enter');
      } catch (e) {
        return io.fail(e.message);
      }
      out({ job: r }, function () {
        io.print(r.id + ' ' + (which === 'enter' ? 'entered' : 'left') + ' its critical section');
      });
      return;
    }
    case 'orphans-at-risk': {
      let r;
      try {
        r = runner.orphansAtRisk(ctx, { tool: f.tool });
      } catch (e) {
        return io.fail(e.message);
      }
      out({ apps: r }, function () {
        if (!r.length) io.print('no app of ' + (f.tool || 'any tool') + ' is running');
        r.forEach(function (a) {
          io.print(
            a.tool + ' (' + a.app.bundle + ', pid ' + a.app.pid + '): ' + a.processes.length + ' process(es) at risk',
          );
          a.processes.forEach(function (x) {
            io.print('  ' + x.pid + '  ' + x.age + '  ' + (x.cwd || '?') + '  ' + x.command.slice(0, 160));
          });
        });
      });
      return;
    }
    case 'serve': {
      const r = await runner.serve(ctx, {});
      // Exit 0: launchd restarts only a failed runner, so a second one does not loop every few seconds.
      if (r && r.ok === false) io.print('a keyflip runner is already serving (pid ' + r.pid + '); nothing to do');
      return;
    }
    case 'install': {
      const r = runner.install(ctx, {});
      out(r, function () {
        if (r.ok) io.print('installed ' + runner.LABEL + ' (' + r.path + '), log: ' + r.log);
        else io.print('not installed: ' + r.reason + (r.detail ? ' — ' + r.detail : ''));
      });
      if (!r.ok) process.exitCode = 1;
      return;
    }
    case 'uninstall': {
      const r = runner.uninstall(ctx, {});
      out(r, function () {
        io.print((r.existed ? 'removed ' : 'was not installed: ') + r.path + ' (' + r.note + ')');
      });
      return;
    }
    case 'service': {
      const r = runner.runnerState(ctx);
      out({ runner: r }, function () {
        io.print(
          runner.LABEL +
            ': ' +
            (r.alive ? 'serving (pid ' + r.pid + ', since ' + r.startedAt + ')' : 'not running') +
            (r.installed === false ? ' — not installed (keyflip run install)' : ''),
        );
      });
      return;
    }
  }
}

async function ledgerCli(ctx, rest, io) {
  if (rest.indexOf('--help') !== -1 || rest.indexOf('-h') !== -1) {
    io.print(LEDGER_USAGE);
    return;
  }
  const args = rest[0] === 'query' ? rest.slice(1) : rest;
  let p;
  try {
    p = parseArgs(args, ['since', 'until', 'tool', 'kind', 'owner', 'account', 'job', 'limit']);
  } catch (e) {
    return io.fail(e.message + '\n' + LEDGER_USAGE);
  }
  if (p.pos.length) return io.fail("unknown ledger argument '" + p.pos[0] + "'\n" + LEDGER_USAGE);
  const f = p.flags;
  let events;
  try {
    events = ledger.query(ctx, {
      since: f.since,
      until: f.until,
      tool: f.tool,
      kind: f.kind,
      owner: f.owner,
      account: f.account,
      job: f.job,
      limit: f.limit,
    });
  } catch (e) {
    return io.fail(e.message);
  }
  if (io.JSON_MODE) return io.jsonOut({ events: events });
  if (f.json) {
    process.stdout.write(JSON.stringify({ schemaVersion: 1, events: events }) + '\n');
    return;
  }
  if (!events.length) io.print('no ledger events match');
  events.forEach(function (e) {
    io.print(
      [e.ts, e.kind, e.tool || '-', e.account || '-', e.owner || '-', e.job_id || '-', e.result || '-'].join('  ') +
        (e.reason ? '  — ' + e.reason : ''),
    );
  });
}

export { runCli, ledgerCli, isRunnerInvocation, exitCodeOf, RUN_USAGE, LEDGER_USAGE };
