// `keyflip state`: one read-only JSON answer to "what is going on now", for an agent in any tool to ask
// before it does something that a switch could cut (or before it proposes a switch):
//   accounts       the active account per tool and surface (slugs, never emails or tokens)
//   runner         is the job runner serving, and its pid
//   runnerLoop     the runner's own timing of its passes and event loop: last, p95 and max of the last hour in
//                  ms and the file's age; status unknown when the file is missing or over 5 minutes old
//   jobs           running jobs with their critical state; critical = the ids a switch must wait for;
//                  flagged = running jobs flagged as orphaned, missing/trashed cwd, or over ceiling
//   pendingSwitch  a desktop switch that is recorded or in flight: its step, and why it is waiting
//   gates          switches held at the switch gate: waiting ('waiting for <job> (<lock>) since <t>, up to
//                  <limit>') and the last one per tool that timed out, naming the job that blocked it
//   recent         the last 20 ledger events
//   loginHealth    the refresh daemon's last login-health snapshot (null when none)
//   agent          keyflip's own agent: its last tick, the pace, the next account, the desktop advice
// Every part is read independently and a part that cannot be read is null: a broken reader never hides
// the rest of the answer.
import * as runner from './runner.js';
import { readLoopStats } from './runnerloopstats.js';
import * as ledger from './ledger.js';
import * as _identity from './identity.js';
import * as _appauth from './appauth.js';
import * as _desktoprestart from './desktoprestart.js';
import * as _journal from './kfagent/journal.js';
import * as _surface from './surface.js';
import * as _loginhealth from './loginhealth.js';
import * as _supervisor from './kfsupervisor.js';
import * as _switchgate from './switchgate.js';

function safe(fn) {
  try {
    const v = fn();
    return v === undefined ? null : v;
  } catch {
    return null;
  }
}

async function accounts(ctx, deps) {
  if (deps && typeof deps.accounts === 'function') return deps.accounts(ctx);
  let cli;
  try {
    const id = await _identity.resolveLive(ctx, { network: false });
    cli = (id && (id.name || id.likely)) || null;
  } catch {
    cli = null;
  }
  const out = {
    claude: {
      cli: cli,
      desktop: ctx.appDataDir ? safe(() => _appauth.activeProfileName(ctx)) : null,
    },
  };
  const surfaces = safe(() => _surface.detectAll(ctx)) || [];
  surfaces.forEach(function (s) {
    if (!s || !s.present) return;
    out[s.id] = { cli: s.activeAccount ? ledger.scrub(s.activeAccount, null, 120) : null };
  });
  return out;
}

function pendingSwitch(ctx, deps) {
  if (deps && typeof deps.pendingSwitch === 'function') return deps.pendingSwitch(ctx);
  const flow = safe(() => _journal.listOpen(ctx)[0]);
  const pending = safe(() => _desktoprestart.readPending(ctx));
  if (!flow && !pending) return null;
  const out = { surface: 'desktop', tool: 'claude-desktop' };
  if (flow) {
    const cur = (flow.steps && flow.steps[flow.step]) || null;
    out.flow = {
      id: flow.id,
      target: flow.target || null,
      step: flow.step,
      stepStatus: cur ? cur.status : null,
      waiting: !!(cur && cur.status === 'waiting'),
      reason: flow.reason || (cur && cur.detail) || null,
      trigger: flow.trigger || null,
      since: flow.createdAt ? new Date(flow.createdAt).toISOString() : null,
    };
  }
  if (pending) {
    const acts = pending.actions || [];
    out.recorded = {
      targets: acts.map(function (a) {
        return a && a.target ? String(a.target) : null;
      }),
      reason: acts[0] && acts[0].reason ? ledger.scrub(acts[0].reason, null, 300) : null,
      since: typeof pending.since === 'number' ? new Date(pending.since).toISOString() : null,
    };
  }
  return out;
}

async function state(ctx, deps) {
  deps = deps || {};
  const unreadable = []; // what is there and could not be read; its list below is empty for that reason only
  const orSay = function (fn) {
    try {
      return fn() || [];
    } catch (e) {
      if (e && e.code === 'UNREADABLE') unreadable.push(e.message);
      return [];
    }
  };
  const jobs = orSay(() =>
    runner.list(
      ctx,
      { running: true },
      Object.assign({ onUnreadable: (message) => unreadable.push(message) }, deps.proc),
    ),
  );
  const recent = orSay(() => ledger.query(ctx, { limit: 20 }));
  const snapshotFault = deps.loginHealth ? null : safe(() => _loginhealth.stateFault(ctx));
  if (snapshotFault) unreadable.push(snapshotFault);
  const slim = jobs.map(function (j) {
    const item = {
      id: j.id,
      owner: j.owner,
      tool: j.tool,
      label: j.label,
      pid: j.pid,
      pgid: j.pgid,
      state: j.state,
      startedAt: j.startedAt,
      cwd: j.cwd,
      inCritical: j.inCritical,
      criticalReasons: j.criticalReasons,
    };
    if (j.flags && typeof j.flags === 'object' && Object.keys(j.flags).length > 0) {
      item.flags = j.flags;
    }
    return item;
  });
  return {
    schemaVersion: 1,
    now: new Date().toISOString(),
    accounts: await accounts(ctx, deps),
    runner: safe(() => runner.runnerState(ctx)),
    runnerLoop: safe(() => readLoopStats(runner.runnerDir(ctx))),
    jobs: slim,
    critical: slim
      .filter(function (j) {
        return j.inCritical;
      })
      .map(function (j) {
        return { id: j.id, owner: j.owner, reasons: j.criticalReasons };
      }),
    flagged: slim
      .filter(function (j) {
        return j.flags && Object.keys(j.flags).length > 0;
      })
      .map(function (j) {
        return { id: j.id, owner: j.owner, flags: j.flags, reasons: Object.keys(j.flags) };
      }),
    pendingSwitch: pendingSwitch(ctx, deps),
    gates: safe(() => _switchgate.states(ctx)) || { waiting: [], failed: [] },
    recent: recent,
    loginHealth: loginHealth(ctx, deps),
    agent: agent(ctx, deps),
    unreadable: unreadable,
  };
}

// keyflip's own agent: its last tick (steps, pace, the next account, the desktop advice). null when it
// has not run yet.
function agent(ctx, deps) {
  if (deps && typeof deps.agent === 'function') return deps.agent(ctx);
  const st = safe(() => _supervisor.readState(ctx));
  if (!st) return null;
  return {
    at: st.at || null,
    steps: st.steps || {},
    pace: st.pace || [],
    next: st.next || null,
    desktop: st.desktop || null,
    limits: st.limits || [],
    advice: st.advice || null,
  };
}

// The refresh daemon's last login-health snapshot (what `keyflip state` showed before the runner).
function loginHealth(ctx, deps) {
  if (deps && typeof deps.loginHealth === 'function') return deps.loginHealth(ctx);
  const st = safe(() => _loginhealth.readState(ctx));
  if (!st) return null;
  return {
    at: st.at || null,
    renewedAt: st.renewedAt || null,
    notices: st.notices || [],
    renewals: st.renewals || {},
    rows: st.rows || [],
  };
}

export { state, accounts, pendingSwitch, loginHealth, agent };
