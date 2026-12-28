// Who may change the Claude account over MCP, and how keyflip's own agent does it (FAB-4800).
//
// The gate: a tool that moves Claude Code or the desktop app to another account answers only as mcp.accountSwitch says:
//   off (default)  nobody
//   agent          keyflip's own agent (kfsupervisor.js, `keyflip agent switch|ask`), and no other client
//   local          every program that is connected on this machine (stdio), with the person's consent as before
// Over HTTP it is refused whatever the setting is, and the setting itself cannot be changed over MCP. Reading stays open.
// This is a rule for MCP clients, not a wall: a program that may run commands here can also run `keyflip <account>`.
//
// What sets keyflip up to change the account by itself has the same gate: installing the autoswitch service and the
// settings that decide whether and when it moves (AUTO_KEYS). And a connected program is not the person: something it read
// may have told it to switch. So under `local` all of them together make CLIENT_SWITCHES changes in five hours, then the
// person goes on by hand (`keyflip <account>`) or through keyflip's agent, which are not counted.
//
// The agent calls the same tool (keyflip_switch) through the same MCP handler as any client, so there is one way to
// switch. hold() is what the tool asks before it moves anything for the agent. Account names only, never a login.
import * as _config from './config.js';
import * as _groups from './groups.js';
import * as _ledger from './ledger.js';
import * as _lock from './lock.js';
import * as _log from './log.js';
import * as _profiles from './profiles.js';
import * as _warmcache from './warmcache.js';
import * as breaker from './breaker.js';

const SETTING = 'mcp.accountSwitch';
const SWITCH_TOOLS = new Set(['keyflip_switch', 'keyflip_next', 'keyflip_autoswitch_tick', 'keyflip_fleet_switch']);
const CONFIG_TOOLS = new Set(['keyflip_config_set', 'keyflip_config_unset']);
// Every desktop.* setting decides whether, when or past which work the desktop app moves, a later one too. Only the two
// that say what becomes of its sessions after a switch do not.
const AUTO_KEYS = /^(autoswitch\..*|pace\.switchOnLimit|desktop\.(?!(?:resumeAfterSwitch|resumeAtLimit)$).*)$/;
// Going back and forth: at most this many switches of Claude Code (whoever made them) in this time before the agent
// makes another one by itself, and never to an account that was left within it.
const WINDOW_MS = 5 * 60 * 60 * 1000;
const MAX_SWITCHES = 2;
const CLIENT_SWITCHES = 3;
const BY_HAND = 'the person switches with `keyflip <account>` or `keyflip agent switch` in a terminal';

function mode(ctx) {
  try {
    return _config.get(ctx, SETTING);
  } catch {
    return 'off'; // a setting that cannot be read opens nothing
  }
}

// keyflip_fleet_push carries out the switches that other machines queued for this one when it is given `apply`.
const switches = (tool, args) => SWITCH_TOOLS.has(tool) || (tool === 'keyflip_fleet_push' && !!(args && args.apply));

// The person's word is needed for these too, but they change no account themselves.
const setsUp = (tool, args) =>
  (tool === 'keyflip_autoswitch_service' && !(args && (args.action === 'status' || args.action === 'remove'))) ||
  (CONFIG_TOOLS.has(tool) && !!args && AUTO_KEYS.test(String(args.key).trim()));

/** Why this MCP call is not made, or null. deps: remote (HTTP), agent (set by call() below, never by a client). */
function refusal(ctx, tool, args, deps) {
  deps = deps || {};
  if (CONFIG_TOOLS.has(tool) && args && String(args.key).trim() === SETTING)
    return SETTING + ' cannot be changed over MCP; the owner changes it in a terminal: keyflip config set ' + SETTING;
  if (!switches(tool, args) && !setsUp(tool, args)) return null;
  if (deps.remote)
    return SWITCH_TOOLS.has(tool) || tool === 'keyflip_fleet_push'
      ? 'the account is not changed over remote MCP, only from this machine'
      : 'automatic account switches are not set up over remote MCP, only from this machine';
  const m = mode(ctx);
  if (m === 'local' || (m === 'agent' && deps.agent && tool === 'keyflip_switch')) return null;
  return (
    'changing the account over MCP is ' +
    (m === 'agent' ? "open for keyflip's own agent only" : 'off') +
    ' on this machine, nothing was changed. The owner switches with `keyflip <account>`, or allows it in a terminal: ' +
    'keyflip config set ' +
    SETTING +
    ' agent (keyflip\u2019s own agent) or local (every program here)'
  );
}

const inWindow = (ctx, nowMs) => _ledger.query(ctx, { since: new Date(nowMs - WINDOW_MS).toISOString(), nowMs: nowMs });

/**
 * A connected program is about to change the account: takes one of its CLIENT_SWITCHES, or throws when there is none left.
 * Taken before the call, under the lock, so that calls at the same time cannot all find the same one free. -> done(result):
 * gives it back when the call changed nothing (result: what the tool answered, undefined when it threw); null for a call
 * that is not counted.
 */
async function takeTurn(ctx, tool, args, deps) {
  if (!switches(tool, args) || (deps && deps.agent) || !args || args.confirm !== true) return null;
  const note = (result) =>
    _ledger.append(ctx, { kind: 'mcp.switch', tool: 'claude', result: result, reason: tool.replace(/^keyflip_/, '') });
  const l = await _lock.acquire(ctx.configDir);
  let from;
  try {
    let n = 0;
    try {
      for (const e of inWindow(ctx, Date.now()))
        if (e.kind === 'mcp.switch') n += e.result === 'taken' ? 1 : e.result === 'given-back' ? -1 : 0;
    } catch {
      throw new Error('the ledger cannot be read, so it is not known how often the account was changed; ' + BY_HAND);
    }
    if (n >= CLIENT_SWITCHES)
      throw new Error(
        'connected programs changed the account ' + n + ' times in the last 5 hours, nothing was changed; ' + BY_HAND,
      );
    if (!note('taken'))
      throw new Error('the ledger cannot be written, so this change could not be counted; ' + BY_HAND);
    from = Date.now();
  } finally {
    l.release();
  }
  return function (result) {
    // A call that threw may have moved the login first.
    let changed = result ? moved(tool, result) : true;
    if (!result)
      try {
        changed = recentSwitches(ctx, Date.now()).some((s) => s.ms >= from);
      } catch {
        /* not known: it stays counted */
      }
    if (!changed) note('given-back');
  };
}

// Did the answer of a switching tool come with a change, or with one that was asked for?
function moved(tool, r) {
  if (tool === 'keyflip_switch') return !r.alreadyActive && !r.held;
  if (tool === 'keyflip_autoswitch_tick') return !!r.switchedTo;
  if (tool === 'keyflip_fleet_push') return (r.applied || []).some((a) => a.ok && a.applied === 'switch');
  return true;
}

// The switches of Claude Code in the window, oldest first: [{ account, ms }]. Throws when the ledger cannot be read.
function recentSwitches(ctx, nowMs) {
  return inWindow(ctx, nowMs)
    .filter((e) => e.kind === 'switch.swap' && e.surface === 'cli' && e.result === 'ok')
    .map((e) => ({ account: e.account, ms: Date.parse(e.ts) }));
}

/**
 * May the agent's call move this surface now? Asked by keyflip_switch under the lock. -> null, or why not.
 * o: name, surface ('cli' | 'app' | 'all'), live (the account Claude Code is on, or null), appKnown (can the account of the
 *    desktop app be told?), appRefusal() -> why an automatic switch must not move the app there, or null.
 * agent: person (somebody asked for it: no limit and no wait, Claude Code is not cut by a switch), from (the account
 *    the decision was made for), spent (that account cannot answer any more, so no turn is waited for), nowMs.
 */
function hold(ctx, o, agent) {
  const nowMs = agent.nowMs !== undefined ? agent.nowMs : Date.now();
  if (o.surface === 'app') {
    if (!o.appKnown) return 'keyflip could not tell for certain which account the desktop app is on';
    return agent.person ? null : o.appRefusal(); // it waits for working sessions by itself (desktopflow.js)
  }
  if (!o.live) return 'keyflip could not tell for certain which account Claude Code is on';
  if (agent.from && o.live !== agent.from) return 'Claude Code was moved to ' + o.live + ' meanwhile';
  if (o.live === o.name) return null;
  if (!_profiles.isEnabled(ctx.configDir, o.name)) return o.name + ' is disabled';
  if (agent.person) return null;
  if (!breaker.isAvailable(ctx, o.name, { nowMs: nowMs })) return o.name + ' rests after a limit';
  let recent;
  try {
    recent = recentSwitches(ctx, nowMs);
  } catch {
    return 'the ledger cannot be read, so it is not known how often the account was changed';
  }
  if (recent.length >= MAX_SWITCHES)
    return 'the account was changed ' + recent.length + ' times in the last 5 hours; the next one is yours';
  if (recent.some((r) => r.account === o.name)) return o.name + ' was left less than 5 hours ago';
  if (!agent.spent) {
    const working = _warmcache.sessions(ctx, { nowMs: nowMs }).filter(function (s) {
      return s.inTurn && nowMs - s.lastRequestAt < s.ttlMs;
    }).length;
    if (working) return working + ' session(s) work on ' + o.live + '; it is tried again at the next pass';
  }
  return null;
}

/** For keyflip_status: may accounts be changed over MCP, and is a switch of the desktop app waiting? Names only. */
async function state(ctx) {
  const dr = await import('./desktoprestart.js');
  const pend = dr.readPending(ctx);
  const a = pend && pend.actions.find((x) => x.kind === 'account');
  let last = null;
  try {
    last = recentSwitches(ctx, Date.now()).pop() || null;
  } catch {
    /* no ledger to read: nothing to tell */
  }
  return {
    allowed: mode(ctx),
    desktopPending: a ? { to: a.target } : null,
    lastSwitch: last ? { to: last.account, at: new Date(last.ms).toISOString() } : null,
  };
}

/**
 * Call keyflip_switch as the agent, through the MCP handler. -> { ok, held, line }: line is the one line to show.
 * agent: see hold().
 */
async function call(ctx, args, agent, deps) {
  const mcp = (deps && deps.mcp) || (await import('./mcp.js'));
  const msg = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'keyflip_switch', arguments: { name: args.name, surface: args.surface, confirm: true } },
  };
  const where = args.surface === 'app' ? 'Claude Desktop' : args.surface === 'cli' ? 'Claude Code' : 'Claude';
  const r = await mcp.handle(ctx, msg, { agent: agent || {} });
  const done = (r && r.result && r.result.structuredContent) || null;
  const failed = !done || r.result.isError;
  const text = failed
    ? (r && r.error && r.error.message) || (((r && r.result && r.result.content) || [])[0] || {}).text || 'no answer'
    : null;
  let line;
  let ok = false;
  let held = null;
  if (failed || done.held) {
    held = failed ? text : done.held;
    line = where + ' was not switched to ' + args.name + ': ' + held;
  } else {
    ok = true;
    const waits = done.desktopRestart && /^pending/.test(done.desktopRestart);
    const alone = done.desktopUnknown ? '; Claude Desktop was left alone, its account could not be told' : '';
    if (done.alreadyActive) line = (alone ? 'Claude Code' : where) + ' is on ' + args.name + ' already' + alone;
    else if (args.surface === 'app')
      line = waits
        ? 'Claude Desktop goes to ' + args.name + ' when none of its sessions works'
        : 'Claude Desktop was not switched to ' + args.name + ': ' + (done.desktopRestart || 'no answer');
    else
      line =
        'Claude Code ' +
        (agent && agent.from ? agent.from + ' \u2192 ' : 'is on ') +
        args.name +
        (waits ? '; Claude Desktop follows when none of its sessions works' : '') +
        alone;
    if (args.surface === 'app' && !done.alreadyActive && !waits) ok = false;
  }
  line = String(line).split('\n')[0].slice(0, 300);
  _log.log('agent: ' + line);
  // What the loop holds back is in the line of its tick already (agent.tick); the next pass asks again.
  if (!ok && !(agent && agent.person)) return { ok: ok, held: held, line: line };
  _ledger.append(ctx, {
    kind: 'agent.switch',
    tool: 'claude',
    surface: args.surface === 'app' ? 'desktop' : 'cli',
    account: args.name,
    result: ok ? 'ok' : 'held',
    reason: line,
  });
  return { ok: ok, held: held, line: line };
}

const full = (r) =>
  Math.max(typeof r.used === 'number' ? r.used : -1, typeof r.fiveHour === 'number' ? r.fiveHour : -1);
const over = (r, limit) => full(r) >= limit;

// An old number moves nobody: a reading counts for as long as the autoswitch service lets it (autoswitch.maxStaleSeconds),
// and at least for the minutes that one pass over all accounts can take.
function isFresh(ctx, r, nowMs) {
  const maxMs = Math.max(_config.get(ctx, 'autoswitch.maxStaleSeconds'), 300) * 1000;
  return nowMs - Date.parse(r.readAt) <= maxMs;
}

/** The account with room to move to (pace.js sorts the rows, best first; autoswitch.group limits them), or null. */
function roomIn(ctx, rows, live, limit, nowMs) {
  const group = _config.get(ctx, 'autoswitch.group');
  const pool = group ? new Set(_groups.membersOf(ctx, group)) : null;
  return (
    rows.find(function (r) {
      return (
        r.account !== live &&
        (!pool || pool.has(r.account)) &&
        (r.recommendation === 'take more' || r.recommendation === 'normal') &&
        r.runnable !== false &&
        typeof r.used === 'number' &&
        !over(r, limit) &&
        isFresh(ctx, r, nowMs)
      );
    }) || null
  );
}

/**
 * One pass of the agent: an account over its threshold (autoswitch.threshold for Claude Code, autoswitch.appThreshold
 * for the desktop app) is left for one with room. p: pace's answer. -> [ call()'s answers ]; none while it is off.
 */
async function pass(ctx, p, deps) {
  deps = deps || {};
  if (mode(ctx) === 'off' || !p) return [];
  const live = deps.live !== undefined ? deps.live : await accountOn(ctx);
  const app = p.desktop && p.desktop.current;
  const nowMs = deps.nowMs !== undefined ? deps.nowMs : Date.now();
  const out = [];
  const jobs = [
    { surface: 'cli', on: live, limit: _config.get(ctx, 'autoswitch.threshold') },
    { surface: 'app', on: app, limit: _config.get(ctx, 'autoswitch.appThreshold') },
  ];
  for (const j of jobs) {
    // One that waits already is not asked for again: it goes, or is dropped, by the rules of the desktop switch.
    if (j.surface === 'app' && (await state(ctx)).desktopPending) continue;
    const row = j.on && p.accounts.find((r) => r.account === j.on);
    if (!row || !over(row, j.limit) || !isFresh(ctx, row, nowMs)) continue;
    const to = roomIn(ctx, p.accounts, j.on, j.limit, nowMs);
    if (!to) {
      out.push({
        ok: false,
        held: 'no account has room',
        line: j.on + ' is at ' + full(row) + '% and no account has room',
      });
      continue;
    }
    const agent = { from: j.on, spent: full(row) >= 100, nowMs: deps.nowMs };
    out.push(await call(ctx, { name: to.account, surface: j.surface }, agent, deps));
  }
  return out;
}

async function accountOn(ctx) {
  const core = await import('./core.js');
  const e = core.listProfiles(ctx).find((x) => x.active);
  return e ? e.name : null;
}

/** Somebody asked the agent to change the account. o: name (default: the one with the most room), surface. */
async function asked(ctx, o, deps) {
  o = o || {};
  deps = deps || {};
  const surface = o.surface || 'all';
  let name = o.name;
  const live = deps.live !== undefined ? deps.live : await accountOn(ctx);
  if (!name) {
    const pace = deps.pace ? await deps.pace(ctx) : await (await import('./pace.js')).pace(ctx, {});
    const on = surface === 'app' ? pace.desktop && pace.desktop.current : live;
    const to = roomIn(ctx, pace.accounts, on, _config.get(ctx, 'autoswitch.threshold'), deps.nowMs || Date.now());
    if (!to) return { ok: false, held: 'no account has room', line: 'Not switched: no other account has room' };
    name = to.account;
  }
  return call(ctx, { name: name, surface: surface }, { person: true, nowMs: deps.nowMs }, deps);
}

export {
  SETTING,
  SWITCH_TOOLS,
  WINDOW_MS,
  MAX_SWITCHES,
  CLIENT_SWITCHES,
  mode,
  refusal,
  takeTurn,
  hold,
  state,
  call,
  pass,
  asked,
};
