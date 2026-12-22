// CLI for the runner (`keyflip run --owner … -- cmd`, `keyflip run list|status|logs|wait|stop|critical|
// orphans-at-risk|serve|install|uninstall|service`) and the ledger (`keyflip ledger query`).
// `keyflip run <account>` (a parallel Claude session) stays in cli.js: isRunnerInvocation tells them apart.
import os from 'os';
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import * as runner from './runner.js';
import * as ledger from './ledger.js';
import * as pace from './pace.js';
import * as accountdir from './accountdir.js';
import * as profiles from './profiles.js';
import * as slowlog from './slowlog.js';
import { readLoopStats, fmtLoopStats } from './runnerloopstats.js';
import * as mcprun from './mcprun.js';
import * as callcount from './callcount.js';

const RUN_USAGE = [
  'usage: keyflip run [start] --owner <tool>:<session-or-name> [--critical-lock <path>] [--critical] [--light]',
  '                   [--priority high|normal|low] [--reason <text>] [--detach] [--cwd D] [--log F] [--label L]',
  '                   [--owner-pid N] [--max-hours N] [--env KEY=VALUE]... [--mcp <set>] -- <cmd...>',
  "                   (an option this command does not know is refused; --env cannot set the job's login or API key;",
  '                    --priority high requires --reason <text>)',
  '                   (--mcp: only the servers of that MCP set, see keyflip mcpreg set; the command must be',
  '                    claude, codex or gemini itself; also with --account)',
  '                   (--detach / KEYFLIP_RUN_DETACH=1: return once queued without waiting for the runner to take it)',
  '       keyflip run [start] --account auto|<name> [--model M] [--strategy pace|use-it-or-lose-it] [--force]',
  '                   [--fallback <provider>] [--owner …] [--critical] [--light]',
  '                   [--priority high|normal|low] [--reason <text>] [--detach] [--attach] -- claude -p "…"',
  "                   (--attach: run it here, on this terminal's stdio, not under the runner; it counts as",
  "                    a running job on that account until it exits; the exit code is the command's,",
  '                    or 75 when no account has room now or the pick queue stayed full)',
  '                   (without --attach: exit 75 when the pick queue stayed full, nothing submitted;',
  '                    the wait is KEYFLIP_PICK_LOCK_WAIT_MS, default 60000, 1000..300000)',
  '                   (a headless Claude Code job on that account, in its own config directory',
  '                    ~/.config/keyflip/accounts/<name>/claude; auto = the pacing model picks;',
  '                    --fallback: when every account rests, a job that needs no Claude runs on that',
  '                    keyflip provider profile, e.g. the keysmith gateway)',
  '       keyflip run list [--owner X] [--tool T] [--running] [--all] [--archive]',
  '                        (--all: include jobs-done; --archive: include jobs-done and jobs-archive)',
  '       keyflip run status|logs|wait|stop <id>      (logs --tail N; wait --timeout S --poll-ms N; stop --signal S --grace S [--force])',
  '       keyflip run status --runner                 (how long the runner passes take, how late its loop runs)',
  '       keyflip run light|unlight <id>             (re-class a running job on the next scheduling pass)',
  '       keyflip run prio <id> <high|normal|low> [--by <tool>:<name>] [--reason <text>]',
  '                                                   (change a waiting/queued job priority; high requires --reason)',
  '       keyflip run critical enter|leave [<id>]     (id defaults to $KEYFLIP_JOB_ID inside a job)',
  '       keyflip run heavy-wait enter|leave [<id>] [--pid <pid>]  (inside a job: waiting for a heavy slot, not counted)',
  '       keyflip run orphans-at-risk [--tool T]      (read-only: what would die if that app quit)',
  '       keyflip run install [--force]|uninstall|service [--check]|serve (the launchd agent ' + runner.LABEL + ')',
  '  tools: ' + runner.TOOLS.join(', '),
  '  orphan idle stop: config runner.orphanIdleMin (default 120, 0 = off) and runner.orphanGraceMin (default 10)',
  '  The job runs under the keyflip runner in its own process group, not under the caller, so it',
  '  survives the caller (and its app) quitting. keyflip run <account> still starts a parallel session.',
].join('\n');

const PRIO_USAGE = 'usage: keyflip run prio <id> <high|normal|low> [--by <tool>:<name>] [--reason <text>]';
const HEAVY_WAIT_USAGE =
  'usage: keyflip run heavy-wait enter|leave <id> [--pid <pid>]   (inside a job the id defaults to $KEYFLIP_JOB_ID)';

const LEDGER_USAGE = [
  'usage: keyflip ledger [query] [--since 2h] [--until T] [--tool T] [--kind K] [--owner X]',
  '                      [--account A] [--job ID] [--limit N] [--json]',
  '  The append-only record of what keyflip did (jobs, switch steps, captures, renewals, autoswitch',
  '  ticks). --kind takes a kind (job.start) or a family (job, switch). Read-only.',
  '       keyflip ledger calls [--days 30] [--json]',
  '  How often each command and MCP tool was called, by name only (kept for ' + callcount.KEEP_DAYS + ' days).',
].join('\n');

// `keyflip run …` is a runner call when it names an owner or a runner subcommand before `--`. A saved
// account that happens to be named like a subcommand (`keyflip run list`) keeps meaning that account,
// as it did before the runner existed; its jobs are then reached by `keyflip run --owner …` and MCP.
function isRunnerInvocation(rest, hasProfile) {
  const dd = rest.indexOf('--');
  const own = dd === -1 ? rest : rest.slice(0, dd);
  if (own.indexOf('--owner') !== -1 || own.some((a) => a.indexOf('--owner=') === 0)) return true;
  if (own.indexOf('--account') !== -1 || own.some((a) => a.indexOf('--account=') === 0)) return true;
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
function parseArgs(args, valued, multi) {
  const flags = {};
  const pos = [];
  multi = multi || [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.indexOf('--') === 0) {
      const eq = a.indexOf('=');
      const k = eq === -1 ? a.slice(2) : a.slice(2, eq);
      if (valued.indexOf(k) !== -1) {
        const v = eq === -1 ? args[++i] : a.slice(eq + 1);
        if (v === undefined) throw new Error('--' + k + ' needs a value');
        if (multi.indexOf(k) !== -1) (flags[k] = flags[k] || []).push(v);
        else flags[k] = v;
      } else flags[k] = true;
    } else pos.push(a);
  }
  return { flags: flags, pos: pos };
}

function fmtClockHHMM(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return null;
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

function fmtJob(j) {
  const flagNames =
    j.flags && typeof j.flags === 'object'
      ? Object.keys(j.flags).filter(function (k) {
          return !!j.flags[k];
        })
      : [];
  const flg = flagNames.length ? ' FLAG(' + flagNames.join(',') + ')' : '';
  const ownerNote = flagNames.indexOf('owner-gone') !== -1 ? ' starter process gone (session may live)' : '';
  const idleHHMM = j.state === 'running' && j.orphanStopAt ? fmtClockHHMM(j.orphanStopAt) : null;
  const idleStop = idleHHMM ? ' idle-stop-at=' + idleHHMM : '';
  const crit = j.inCritical ? ' CRITICAL(' + j.criticalReasons.join(',') + ')' : '';
  const unknown = j.state === 'running' && j.alive === null ? ' alive=unknown' : '';
  let stateStr = j.state;
  if (j.state === 'waiting') {
    const sinceMs = Date.parse(j.waitingSince || j.requestedAt || '');
    if (Number.isFinite(sinceMs)) stateStr += ' (' + runner.fmtAge(Math.max(0, Date.now() - sinceMs)) + ')';
  }
  const end =
    j.state === 'running' || j.state === 'queued' || j.state === 'waiting'
      ? ''
      : ' exit=' +
        (j.exitCode === null || j.exitCode === undefined ? '-' : j.exitCode) +
        (j.signal ? ' ' + j.signal : '');
  const prio =
    (j.state === 'waiting' || j.state === 'queued' || j.state === 'running') && j.priority && j.priority !== 'normal'
      ? ' prio=' + j.priority
      : '';
  return (
    j.id +
    '  ' +
    stateStr +
    unknown +
    end +
    prio +
    flg +
    ownerNote +
    (j.light && j.lightBy ? ' lightBy=' + j.lightBy : '') +
    idleStop +
    crit +
    '  ' +
    j.owner +
    (j.label ? ' [' + j.label + ']' : '') +
    (j.account ? '  account=' + j.account : '') +
    '  pid=' +
    (j.pid || '-') +
    ' pgid=' +
    (j.pgid || '-') +
    '  ' +
    (j.startedAt || j.waitingSince || j.requestedAt || '')
  );
}

// Flags the starting form (`keyflip run [--account …] -- cmd`) understands. `json` is the global flag the
// dispatcher may leave in place; `help` is answered before this point.
const START_FLAGS = [
  'owner',
  'critical-lock',
  'cwd',
  'log',
  'label',
  'owner-pid',
  'max-hours',
  'account',
  'model',
  'fallback',
  'strategy',
  'env',
  'mcp',
  'critical',
  'light',
  'priority',
  'reason',
  'detach',
  'no-detach',
  'attach',
  'force',
  'json',
  'help',
];
const WAIT_POLL_DEFAULT_MS = 500;
const WAIT_POLL_MIN_MS = 100;
const WAIT_POLL_MAX_MS = 60000;

function parsePollMs(raw) {
  const s = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!/^\d+$/.test(s)) {
    throw new Error('--poll-ms must be an integer between ' + WAIT_POLL_MIN_MS + ' and ' + WAIT_POLL_MAX_MS);
  }
  const n = parseInt(s, 10);
  if (n < WAIT_POLL_MIN_MS || n > WAIT_POLL_MAX_MS) {
    throw new Error(
      '--poll-ms must be an integer between ' + WAIT_POLL_MIN_MS + ' and ' + WAIT_POLL_MAX_MS + ' (got ' + n + ')',
    );
  }
  return n;
}

function resolveDetach(flags, env) {
  if (flags && flags.detach) return true;
  if (flags && flags['no-detach']) return false;
  const e = env || process.env;
  return String((e && e.KEYFLIP_RUN_DETACH) || '').trim() === '1';
}
// Names that would swap the job's login or put it on the paid API: not settable by --env (the account the
// job runs on is chosen by --account, the pacing model, or the runner, never by an environment override).
const FORBIDDEN_ENV =
  /^(ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL)|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CONFIG_DIR|KEYFLIP_ACCOUNT)$/;

// --env KEY=VALUE (repeatable) -> { KEY: VALUE }. Refuses a bad name, a missing =, and the login/API names.
function parseEnvPairs(list) {
  const out = {};
  (Array.isArray(list) ? list : [list]).forEach(function (kv) {
    const eq = String(kv).indexOf('=');
    const k = eq === -1 ? String(kv) : String(kv).slice(0, eq);
    if (eq === -1 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
      throw new Error('--env needs KEY=VALUE (got an invalid name or no "=")');
    if (FORBIDDEN_ENV.test(k))
      throw new Error(
        '--env ' + k + " is refused: the job's login is chosen by --account, not by an environment override",
      );
    out[k] = String(kv).slice(eq + 1);
  });
  return out;
}

// The pick lock (pace-pick) stayed held for the whole wait: other starts are queued ahead. Nothing was
// started or reserved, so this is the same class as "no account has room now": exit 75, ask again later.
// Any other error passes through unchanged.
function pickBusy(e) {
  if (!(e && e.code === 'ELOCKED' && e.resource === 'pace-pick')) return e;
  const secs = typeof e.waitedMs === 'number' ? Math.round(e.waitedMs / 1000) : null;
  const err = new Error(
    'the account pick queue is full right now (other keyflip starts held it' +
      (secs !== null ? ' for ' + secs + ' s' : '') +
      '); nothing was started, try again',
  );
  // @ts-ignore
  err.code = 'PICK_BUSY';
  return err;
}

// Exit code of a start that failed before the job ran: 75 (EX_TEMPFAIL) when no account has room now or
// the pick queue is full (a caller may ask again later), else 1.
function startFailCode(e) {
  return e && (e.code === 'NO_ACCOUNT' || e.code === 'PICK_BUSY') ? 75 : 1;
}

// Start a headless job on one Claude account, in that account's own config directory, without
// switching anything. `--account auto` lets the pacing model pick (and reserves the pick, so starts
// in the same second spread); a named account is refused while it rests unless --force.
// deps: submit (runner.submit), pace (pace deps: infos, jobs, nowMs, …), env (the base environment).
async function startOnAccount(ctx, f, cmd, deps) {
  deps = deps || {};
  // A set that cannot be used is found before an account is picked and reserved.
  if (f.mcp) mcprun.plan(ctx, f.mcp, cmd, { env: deps.env || process.env, cwd: f.cwd || process.cwd() });
  const startPriority = f.priority !== undefined ? runner.parsePriority(f.priority, true) : 'normal';
  runner.parsePriorityReason(startPriority, f.reason);
  const submit = deps.submit || runner.submit;
  const paceDeps = Object.assign({ model: f.model, strategy: f.strategy }, deps.pace || {});
  let account;
  let reason;
  let token = null;
  if (f.account === 'auto') {
    pace.strategyOf(ctx, f.strategy); // an unknown --strategy fails before anything is reserved
    let r;
    try {
      r = await pace.reserve(ctx, paceDeps);
    } catch (e) {
      throw pickBusy(e);
    }
    if (!r.account && f.fallback && !f.attach) return startOnFallback(ctx, f, cmd, deps, r.reason);
    if (!r.account) {
      const e = new Error(r.reason);
      // @ts-ignore
      e.code = 'NO_ACCOUNT';
      throw e;
    }
    account = r.account;
    reason = r.reason;
    token = r.token;
  } else {
    account = String(f.account);
    if (!profiles.isValidName(account) || !profiles.exists(ctx.configDir, account))
      throw new Error("no saved account '" + account + "' (keyflip list)");
    const dead = accountdir.deadLogin(ctx, account, { nowMs: paceDeps.nowMs });
    if (dead) throw new Error(dead);
    if (!accountdir.runnable(ctx, account, { nowMs: paceDeps.nowMs })) {
      const ls = accountdir.loginState(ctx, account);
      if (ls.unreadable)
        throw new Error(
          "account '" + account + "': the keychain could not be read (" + ls.unreadable + '); try again shortly',
        );
      throw new Error("account '" + account + "' has no saved CLI login — run 'keyflip add' while signed in to it");
    }
    const p = await pace.pace(ctx, paceDeps);
    const row = p.accounts.filter(function (x) {
      return x.account === account;
    })[0];
    if (row && row.recommendation === 'rest' && !f.force)
      throw new Error("account '" + account + "' is resting (" + row.reason + '); pass --force to start anyway');
    reason = row ? 'asked for by name (' + row.recommendation + ')' : 'asked for by name';
  }
  let rec;
  try {
    // The same directory→account rules a switch honours (keyflip policy).
    const policy = deps.policy || (await import('./policy.js'));
    const pol = policy.evaluate(ctx, { cwd: path.resolve(f.cwd || process.cwd()), account: account });
    if (pol && pol.allowed === false) throw new Error("policy denies account '" + account + "' here: " + pol.reason);
    // Claude Code settings that route to a gateway would carry this account's login there.
    const routed = accountdir.gatewayRouting(deps.settingsPath || ctx.claudeSettingsPath);
    if (routed)
      throw new Error(
        'Claude Code settings route requests elsewhere (' +
          routed +
          '): a subscription login is not sent to a gateway; end the provider/failover mode first',
      );
    const home = await accountdir.homeFor(ctx, account, { inUseAccounts: deps.inUseAccounts });
    const prepared = home.mode === 'own' ? accountdir.prepare(ctx, account, { run: deps.run }) : null;
    const env = accountdir.envForHome(ctx, home, deps.env || process.env);
    // A one-year-token account: the token goes into the child's environment only, after the step that
    // strips auth overrides. It is in no log line, ledger entry, job record or argument.
    if (prepared && prepared.env) Object.assign(env, prepared.env);
    env.KEYFLIP_ACCOUNT = account;
    if (f.extraEnv) Object.assign(env, f.extraEnv);
    if (prepared && prepared.env && !/long-lived/.test(reason)) reason += '; login: long-lived token';
    if (home.mode !== 'own') reason += '; shares the login where it already lives (' + home.why + ')';
    if (f.attach)
      return await runAttached(ctx, f, cmd, { account: account, reason: reason, token: token, env: env }, deps);
    rec = await submit(ctx, {
      owner: f.owner || 'claude:' + (f.label ? String(f.label).replace(/[\r\n\0]/g, ' ') : 'account-' + account),
      cmd: cmd,
      cwd: f.cwd,
      log: f.log,
      label: f.label || 'account ' + account,
      critical: !!f.critical,
      criticalLock: f['critical-lock'],
      light: !!f.light,
      priority: f.priority,
      reason: f.reason,
      ownerPid: f['owner-pid'],
      maxHours: f['max-hours'],
      env: env,
      mcpSet: f.mcp,
      account: account,
      accountDir: home.dir,
      ...(f.detach !== undefined ? { detach: !!f.detach } : {}),
    });
  } catch (e) {
    await pace.release(ctx, token, null);
    throw e;
  }
  await pace.release(ctx, token, rec && rec.id);
  // Why this account: the pick (strategy and reason) next to the runner's job.start in the ledger.
  ledger.append(ctx, {
    kind: 'pace.pick',
    tool: 'claude',
    account: account,
    owner: rec && rec.owner,
    job_id: rec && rec.id,
    result: f.account === 'auto' ? pace.strategyOf(ctx, f.strategy) : 'by-name',
    reason: reason,
  });
  return { job: rec, account: account, reason: reason };
}

// An attached run: the command runs HERE, with this process's stdin/stdout/stderr (a caller that talks to
// Claude over stdio, such as the Agent SDK, needs that), on the picked account's environment. It is not a
// runner job: the reservation holds its pid and counts as a running job on that account until it ends, and
// keyflip leaves that account's saved login alone meanwhile (identity.inUseAccounts). Signals to this
// process are passed on. -> { account, reason, pid, exitCode, signal }
// deps.spawn (tests) replaces child_process.spawn.
async function runAttached(ctx, f, cmd, pick, deps) {
  const sp = deps.spawn || spawn;
  const cwd = f.cwd ? path.resolve(f.cwd) : process.cwd();
  const mcp = f.mcp ? mcprun.start(ctx, f.mcp, cmd, { env: pick.env, cwd: cwd }) : null;
  const argv = mcp ? mcp.cmd : cmd;
  const child = sp(argv[0], argv.slice(1), { cwd: cwd, env: mcp ? mcp.env : pick.env, stdio: 'inherit' });
  const exited = new Promise(function (resolve) {
    child.on('error', function (e) {
      resolve({ code: 127, signal: null, error: e });
    });
    child.on('exit', function (code, signal) {
      resolve({ code: code, signal: signal, error: null });
    });
  });
  const pass = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  const fwd = {};
  pass.forEach(function (sig) {
    fwd[sig] = function () {
      try {
        child.kill(sig);
      } catch {
        /* already gone */
      }
    };
    if (!deps.spawn) process.on(sig, fwd[sig]);
  });
  const owner = f.owner || 'claude:attached-' + pick.account;
  if (child.pid) await pace.attach(ctx, pick.token, child.pid);
  ledger.append(ctx, {
    kind: 'pace.pick',
    tool: 'claude',
    account: pick.account,
    owner: owner,
    pid: child.pid || undefined,
    result: f.account === 'auto' ? pace.strategyOf(ctx, f.strategy) : 'by-name',
    reason: 'attached run; ' + pick.reason,
  });
  const r = await exited;
  if (mcp) mcp.done();
  if (!deps.spawn)
    pass.forEach(function (sig) {
      process.removeListener(sig, fwd[sig]);
    });
  await pace.release(ctx, pick.token, null);
  ledger.append(ctx, {
    kind: 'job.exit',
    tool: 'claude',
    account: pick.account,
    owner: owner,
    pid: child.pid || undefined,
    result: r.error ? 'spawn failed' : r.signal ? 'signal ' + r.signal : 'exit ' + r.code,
    reason: 'attached run',
  });
  if (r.error) throw new Error('could not start ' + cmd[0] + ': ' + r.error.message);
  return { account: pick.account, reason: pick.reason, pid: child.pid, exitCode: r.code, signal: r.signal };
}

// Every Claude account rests or is at its safe rate: a job that does not need a Claude subscription
// runs on a keyflip provider profile instead (the keysmith gateway: a free model first, then API keys),
// through ANTHROPIC_BASE_URL and that profile's key. A subscription OAuth token is never used here.
async function startOnFallback(ctx, f, cmd, deps, why) {
  const providerMod = deps.provider || (await import('./provider.js'));
  const session = await import('./session.js');
  const name = String(f.fallback);
  const meta = providerMod.read(ctx, name);
  if (!meta) throw new Error(why + "; and no provider profile '" + name + "' for the fallback (keyflip provider add)");
  const penv = providerMod.envFor(ctx, meta, {});
  const key = penv.ANTHROPIC_AUTH_TOKEN || penv.ANTHROPIC_API_KEY || '';
  if (!key) throw new Error(why + "; and provider '" + name + "' holds no key");
  if (/^sk-ant-oat/i.test(key)) throw new Error("provider '" + name + "' holds a subscription OAuth token; not used");
  const base = Object.assign({}, deps.env || process.env);
  session.AUTH_OVERRIDE_ENV_VARS.forEach(function (k) {
    delete base[k];
  });
  // An empty config directory of its own: no Claude login exists where the fallback job runs, so the
  // provider's key is the only credential it can send.
  const fdir = path.join(ctx.configDir, 'fallback', name, 'claude');
  fs.mkdirSync(fdir, { recursive: true, mode: 0o700 });
  const env = Object.assign(base, f.extraEnv || {}, penv, { KEYFLIP_FALLBACK: name, CLAUDE_CONFIG_DIR: fdir });
  const submit = deps.submit || runner.submit;
  const rec = await submit(ctx, {
    owner: f.owner || 'claude:fallback-' + name,
    cmd: cmd,
    cwd: f.cwd,
    log: f.log,
    label: f.label || 'fallback ' + name,
    critical: !!f.critical,
    criticalLock: f['critical-lock'],
    light: !!f.light,
    priority: f.priority,
    reason: f.reason,
    ownerPid: f['owner-pid'],
    maxHours: f['max-hours'],
    env: env,
    mcpSet: f.mcp,
    ...(f.detach !== undefined ? { detach: !!f.detach } : {}),
  });
  return { job: rec, account: null, provider: name, reason: 'fallback to provider ' + name + ' — ' + why };
}

async function runCli(ctx, rest, io, deps) {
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
    p = parseArgs(
      sub ? own.slice(1) : own,
      [
        'owner',
        'critical-lock',
        'cwd',
        'log',
        'label',
        'owner-pid',
        'max-hours',
        'tool',
        'tail',
        'timeout',
        'signal',
        'grace',
        'account',
        'model',
        'fallback',
        'strategy',
        'priority',
        'reason',
        'by',
        'env',
        'mcp',
        'poll-ms',
      ].concat(sub === 'heavy-wait' ? ['pid'] : []),
      ['env'],
    );
  } catch (e) {
    if (sub === 'heavy-wait') {
      io.fail(e.message + '\n' + HEAVY_WAIT_USAGE);
      process.exitCode = 2;
      return;
    }
    return io.fail(e.message + '\n' + RUN_USAGE);
  }
  const f = p.flags;
  const isStart = !sub || sub === 'start';

  // FAB-2223: an option this command does not know is refused, never silently dropped (`--env FOO=1` used to
  // vanish and the job ran without it). The starting form knows these; the subcommands keep their own.
  if (isStart) {
    const known = START_FLAGS;
    const bad = Object.keys(f).filter((k) => known.indexOf(k) === -1);
    if (bad.length)
      return io.fail(
        'unknown option' + (bad.length > 1 ? 's' : '') + ': ' + bad.map((k) => '--' + k).join(', ') + '\n' + RUN_USAGE,
      );
    if (f.priority !== undefined) {
      try {
        const parsedPrio = runner.parsePriority(f.priority, true);
        runner.parsePriorityReason(parsedPrio, f.reason);
      } catch (e) {
        return io.fail(e.message + '\n' + RUN_USAGE);
      }
    }
  }
  let extraEnv = null;
  if (f.env) {
    try {
      extraEnv = parseEnvPairs(f.env);
    } catch (e) {
      return io.fail(e.message);
    }
    f.extraEnv = extraEnv; // read by startOnAccount / startOnFallback
  }

  if (isStart) {
    if (!cmd.length) return io.fail('nothing to run: put the command after --\n' + RUN_USAGE);
    if (f.detach && f['no-detach']) return io.fail('cannot pass both --detach and --no-detach\n' + RUN_USAGE);
    const detach = resolveDetach(f, process.env);
    if (f.attach && detach && f.detach) return io.fail('--attach and --detach cannot be used together\n' + RUN_USAGE);
    let rec;
    let picked = null;
    try {
      if (f.account && f.attach) {
        let r;
        try {
          r = await startOnAccount(ctx, f, cmd, {});
        } catch (e) {
          io.fail(e.message);
          // 75 (EX_TEMPFAIL): no account has room now, or the pick queue is full; a caller may ask again later
          process.exitCode = startFailCode(e);
          return;
        }
        process.exitCode = r.signal
          ? 128 + ((os.constants.signals && os.constants.signals[r.signal]) || 0)
          : r.exitCode;
        return;
      }
      if (f.attach) throw new Error('--attach needs --account auto|<name>');
      if (f.account) {
        let r;
        try {
          r = await startOnAccount(ctx, Object.assign({}, f, { detach: detach }), cmd, {});
        } catch (e) {
          // The pick queue was full: nothing was submitted, exit 75 so the caller asks again later.
          if (e && e.code === 'PICK_BUSY') {
            io.fail(e.message);
            process.exitCode = 75;
            return;
          }
          throw e;
        }
        rec = r.job;
        picked = r;
      } else {
        rec = await runner.submit(ctx, {
          owner: f.owner,
          cmd: cmd,
          cwd: f.cwd,
          log: f.log,
          label: f.label,
          critical: !!f.critical,
          criticalLock: f['critical-lock'],
          light: !!f.light,
          priority: f.priority,
          reason: f.reason,
          detach: detach,
          ownerPid: f['owner-pid'],
          maxHours: f['max-hours'],
          env: extraEnv ? Object.assign({}, process.env, extraEnv) : undefined,
          mcpSet: f.mcp,
        });
      }
    } catch (e) {
      return io.fail(e.message);
    }
    const runnerDown = detach && rec.runnerPid === null;
    const runnerWarning = rec.runnerAlive === null ? runner.RUNNER_UNVERIFIED_MESSAGE : runner.RUNNER_DOWN_MESSAGE;
    const payload = picked ? { job: rec, account: picked.account, reason: picked.reason } : { job: rec };
    if (detach) {
      payload.detached = true;
      payload.recordPath = runner.jobFile(ctx, rec.id);
      payload.queuePath = runner.queueFile(ctx, rec.id);
      if (runnerDown) {
        payload.runnerAlive = rec.runnerAlive === null ? null : false;
        payload.warning = runnerWarning;
      }
    }
    out(payload, function () {
      io.print(rec.id);
      if (picked)
        io.print(
          '  ' +
            (picked.account ? 'account: ' + picked.account : 'provider: ' + picked.provider) +
            ' (' +
            picked.reason +
            ')',
        );
      if (rec.state === 'waiting') {
        // The runner records the slot count when it parks the job; scanning every record took seconds under load.
        const slots =
          rec.waitSlots && typeof rec.waitSlots.used === 'number' ? rec.waitSlots : runner.slotsSummary(ctx);
        const ahead = runner.waitingAhead(ctx, rec.id);
        io.print('  waiting for a runner slot (' + slots.used + '/' + slots.max + ' busy, ' + ahead + ' ahead)');
      } else if (detach) {
        io.print('  waiting for the runner to take it (detached)');
      } else {
        io.print(
          '  ' + rec.state + ' under the runner' + (rec.pid ? ' (pid ' + rec.pid + ', group ' + rec.pgid + ')' : ''),
        );
      }
      io.print('  log: ' + rec.log);
      io.print('  keyflip run status ' + rec.id + '   ·   keyflip run stop ' + rec.id);
      if (runnerDown) {
        io.print('  ' + runnerWarning);
      }
    });
    if (rec.state === 'failed') process.exitCode = 1;
    return;
  }

  switch (sub) {
    case 'list': {
      const timing = slowlog.start(ctx, 'run', 'list');
      try {
        timing.step('records');
        let records;
        const missing = [];
        const jobs = runner.list(
          ctx,
          { owner: f.owner, tool: f.tool, running: !!f.running, all: !!f.all, archive: !!f.archive, fast: true },
          {
            ...deps,
            slowlog: timing,
            onUnreadable: (message) => missing.push(message),
            onRecords: (rows) => {
              records = rows;
            },
          },
        );
        const rs = runner.runnerState(ctx, { ...deps, fast: true, records });
        timing.step('output');
        if (missing.length) process.exitCode = 1;
        out(Object.assign({ jobs: jobs, runner: rs }, missing.length ? { unreadable: missing } : null), function () {
          if (rs.slots && rs.slots.max > 0) {
            io.print('slots: ' + rs.slots.used + '/' + rs.slots.max + ' busy, ' + rs.slots.waiting + ' waiting');
          }
          if (!jobs.length && !missing.length) io.print('no jobs' + (f.running ? ' running' : ''));
          jobs.forEach(function (j) {
            io.print(fmtJob(j));
          });
          missing.forEach((message) => io.print('❌ ' + message));
        });
      } finally {
        timing.finish();
      }
      return;
    }
    case 'status': {
      if (f.runner && !p.pos[0]) {
        const loop = readLoopStats(runner.runnerDir(ctx));
        out({ runnerLoop: loop }, function () {
          io.print(fmtLoopStats(loop));
        });
        return;
      }
      if (!p.pos[0]) return io.fail('usage: keyflip run status <id> | --runner');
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
        io.print('  priority: ' + (j.priority || 'normal'));
        if (j.priorityReason) io.print('  priority reason: ' + j.priorityReason);
        if (j.parentJob) io.print('  parent job: ' + j.parentJob);
        io.print('  light: ' + !!j.light + (j.lightBy ? ' (by ' + j.lightBy + ')' : ''));
        if (j.heavyWaitSince) io.print('  heavy wait since: ' + j.heavyWaitSince);
        if (j.waitingSince) io.print('  waiting since: ' + j.waitingSince);
        if (j.orphanIdleSince) io.print('  orphan idle since: ' + j.orphanIdleSince);
        if (j.orphanStopAt) io.print('  orphan stop at: ' + j.orphanStopAt);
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
      if (!p.pos[0]) return io.fail('usage: keyflip run wait <id> [--timeout S] [--poll-ms N]');
      let pollMs = WAIT_POLL_DEFAULT_MS;
      if (f['poll-ms'] !== undefined) {
        try {
          pollMs = parsePollMs(f['poll-ms']);
        } catch (e) {
          return io.fail(e.message);
        }
      }
      let w;
      try {
        w = await runner.wait(ctx, p.pos[0], {
          timeoutMs: f.timeout ? parseFloat(f.timeout) * 1000 : 0,
          pollMs: pollMs,
        });
      } catch (e) {
        return io.fail(e.message);
      }
      out(w, function () {
        io.print(fmtJob(w.record));
        if (!w.done)
          io.print('  still ' + (w.record.state === 'waiting' ? 'waiting' : 'running') + ' after the timeout');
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
    case 'light':
    case 'unlight': {
      const light = sub === 'light';
      if (!p.pos[0]) {
        io.fail('usage: keyflip run ' + sub + ' <id>');
        process.exitCode = 2;
        return;
      }
      let r;
      try {
        r = runner.setLight(ctx, p.pos[0], light);
      } catch (e) {
        io.fail(e.message);
        process.exitCode = 2;
        return;
      }
      out({ job: r }, function () {
        io.print(r.id + ' ' + sub + ': ' + fmtJob(r));
      });
      return;
    }
    case 'prio': {
      const badPrioFlags = Object.keys(f).filter((k) => ['by', 'reason', 'json', 'help'].indexOf(k) === -1);
      if (badPrioFlags.length) {
        return io.fail(
          'unknown option' +
            (badPrioFlags.length > 1 ? 's' : '') +
            ': ' +
            badPrioFlags.map((k) => '--' + k).join(', ') +
            '\n' +
            PRIO_USAGE,
        );
      }
      if (!p.pos[0] || !p.pos[1] || p.pos.length > 2) {
        return io.fail(PRIO_USAGE);
      }
      try {
        const parsedPrio = runner.parsePriority(p.pos[1], true);
        runner.parsePriorityReason(parsedPrio, f.reason);
      } catch (e) {
        return io.fail(e.message + '\n' + PRIO_USAGE);
      }
      let r;
      try {
        r = runner.prio(ctx, p.pos[0], p.pos[1], { by: f.by, reason: f.reason });
      } catch (e) {
        return io.fail(e.message);
      }
      out(r, function () {
        io.print(
          r.job.id +
            '  priority ' +
            r.from +
            ' -> ' +
            r.to +
            ' (by ' +
            (r.by || '-') +
            ')' +
            (r.reason ? '  why: ' + r.reason : ''),
        );
      });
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
    case 'heavy-wait': {
      const badFlags = Object.keys(f).filter((k) => ['pid', 'json', 'help'].indexOf(k) === -1);
      if (badFlags.length) {
        io.fail(
          'unknown option' +
            (badFlags.length > 1 ? 's' : '') +
            ': ' +
            badFlags.map((k) => '--' + k).join(', ') +
            '\n' +
            HEAVY_WAIT_USAGE,
        );
        process.exitCode = 2;
        return;
      }
      const which = p.pos[0];
      const id = p.pos.length >= 2 ? p.pos[1] : process.env.KEYFLIP_JOB_ID;
      if ((which !== 'enter' && which !== 'leave') || !id || p.pos.length > 2) {
        io.fail(HEAVY_WAIT_USAGE);
        process.exitCode = 2;
        return;
      }
      const pidArg = Object.prototype.hasOwnProperty.call(f, 'pid')
        ? f.pid
        : deps && deps.ppid !== undefined
          ? deps.ppid
          : process.ppid;
      let r;
      try {
        r = runner.heavyWait(ctx, id, which === 'enter', pidArg, deps);
      } catch (e) {
        io.fail(e.message);
        process.exitCode = 2;
        return;
      }
      out({ job: r.record, result: r.result }, function () {
        io.print(r.record.id + ' heavy-wait ' + which + ': ' + fmtJob(r.record));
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
      if (r && r.ok === false) {
        if (r.reason === 'runner-unverified') {
          // The recorded pid may be the runner, but we could not verify it. Never start a second one;
          // exit non-zero so launchd notices that this attempt did not become the serving runner.
          io.print(
            'the recorded keyflip runner (pid ' +
              r.pid +
              ') could not be verified as serving; not starting a second one — ' +
              runner.RUNNER_UNVERIFIED_MESSAGE,
          );
          process.exitCode = 1;
        } else {
          // Exit 0: launchd restarts only a failed runner, so a second one does not loop every few seconds.
          io.print('a keyflip runner is already serving (pid ' + r.pid + '); nothing to do');
        }
      }
      return;
    }
    case 'install': {
      const installOpts = Object.assign({}, (deps && deps.launchd) || {}, f.force ? { force: true } : {});
      const r = runner.install(ctx, installOpts);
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
      const r = runner.runnerState(ctx, deps);
      out({ runner: r }, function () {
        io.print(
          runner.LABEL +
            ': ' +
            (r.alive === null
              ? 'unknown (process check unavailable)'
              : r.alive
                ? 'serving (pid ' + r.pid + ', since ' + r.startedAt + ')'
                : 'not running') +
            (r.installed === false ? ' — not installed (keyflip run install)' : ''),
        );
      });
      if (f.check && !r.alive) process.exitCode = 1;
      return;
    }
  }
}

function ledgerCallsCli(ctx, args, io) {
  let p;
  try {
    p = parseArgs(args, ['days']);
  } catch (e) {
    return io.fail(e.message + '\n' + LEDGER_USAGE);
  }
  const days = p.flags.days === undefined ? 30 : Number(p.flags.days);
  if (p.pos.length || !Number.isInteger(days) || days < 1 || days > callcount.KEEP_DAYS)
    return io.fail('usage: keyflip ledger calls [--days 1..' + callcount.KEEP_DAYS + '] [--json]');
  let r;
  try {
    r = callcount.totals(ctx, { days: days });
  } catch (e) {
    return io.fail(e.message);
  }
  if (io.JSON_MODE) return io.jsonOut(r);
  if (p.flags.json) {
    process.stdout.write(JSON.stringify(Object.assign({ schemaVersion: 1 }, r)) + '\n');
    return;
  }
  if (!r.calls.length) return io.print('no calls counted since ' + r.since);
  io.print('calls since ' + (r.countingSince > r.since ? r.countingSince + ' (counting began)' : r.since));
  r.calls.forEach(function (c) {
    io.print(
      [String(c.calls).padStart(7), c.via, c.name, 'last ' + c.last].join('  ') +
        (c.failed ? '  failed ' + c.failed : ''),
    );
  });
}

async function ledgerCli(ctx, rest, io) {
  if (rest.indexOf('--help') !== -1 || rest.indexOf('-h') !== -1) {
    io.print(LEDGER_USAGE);
    return;
  }
  if (rest[0] === 'calls') return ledgerCallsCli(ctx, rest.slice(1), io);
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

export {
  runCli,
  ledgerCli,
  startOnAccount,
  isRunnerInvocation,
  exitCodeOf,
  parsePollMs,
  resolveDetach,
  pickBusy,
  startFailCode,
  RUN_USAGE,
  LEDGER_USAGE,
};
