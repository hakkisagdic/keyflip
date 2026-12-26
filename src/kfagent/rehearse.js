// End-to-end Desktop agent rehearsal, status, and abort helpers
// (`keyflip agent rehearse|abort|status`).
import path from 'path';
import { atomicWrite } from '../fsutil.js';
import * as _identity from '../identity.js';
import * as _appctl from '../platform.js';
import * as _claudequit from '../claudequit.js';
import * as _desktoprestart from '../desktoprestart.js';
import * as _desktopnotice from '../desktopnotice.js';
import * as _desktopresume from '../desktopresume.js';
import * as _forceafter from '../forceafter.js';
import * as _ui from './ui.js';
import * as _desktopflow from './desktopflow.js';
import * as _journal from './journal.js';

const DEFAULT_PROBE_OFFSETS_MIN = [5, 30];

function defaultWait(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

function defaultReadCliIdentity(ctx) {
  try {
    const id = _identity.liveSync(ctx);
    if (!id) return { profile: null, source: null, mismatch: false };
    return {
      profile: id.name || id.labelName || null,
      source: id.source || null,
      mismatch: Boolean(id.mismatch),
    };
  } catch {
    return { profile: null, source: null, mismatch: false };
  }
}

function computeStepDurations(rec, fallbackEndMs) {
  if (!rec || typeof rec !== 'object') {
    return { steps: [], totalDurationMs: 0 };
  }
  const stepsMap = rec.steps && typeof rec.steps === 'object' ? rec.steps : {};
  let prevAt = typeof rec.createdAt === 'number' ? rec.createdAt : fallbackEndMs || 0;
  const rows = [];
  _desktopflow.STEPS.forEach(function (name) {
    const entry = stepsMap[name];
    if (!entry) {
      rows.push({ step: name, status: 'not-run', at: null, durationMs: null });
      return;
    }
    const at = typeof entry.at === 'number' ? entry.at : prevAt;
    const durationMs = Math.max(0, at - prevAt);
    prevAt = at;
    rows.push({ step: name, status: entry.status || 'done', at: at, durationMs: durationMs });
  });
  const endMs =
    typeof rec.closedAt === 'number'
      ? rec.closedAt
      : typeof rec.updatedAt === 'number'
        ? rec.updatedAt
        : fallbackEndMs || prevAt;
  const startMs = typeof rec.createdAt === 'number' ? rec.createdAt : endMs;
  return {
    steps: rows,
    totalDurationMs: Math.max(0, endMs - startMs),
  };
}

function buildRehearsalPlan(opts) {
  opts = opts || {};
  const offsets =
    Array.isArray(opts.probeOffsetsMin) && opts.probeOffsetsMin.length
      ? opts.probeOffsetsMin.slice()
      : DEFAULT_PROBE_OFFSETS_MIN.slice();
  return {
    target: opts.target || '(unspecified)',
    steps: _desktopflow.STEPS.slice(),
    checks: {
      rehearsalA: 'CLI + Desktop switch flow across all 9 steps with duration measurement',
      rehearsalB: 'Turn-edge notice and session resume / unopenable notification check',
      rehearsalC: 'Guard boundary & abort rollback readiness check',
      hypothesis2: offsets.map(function (m) {
        return '+' + m + ' min CLI identity check';
      }),
    },
    probeOffsetsMin: offsets,
  };
}

function formatRehearsalPlan(plan) {
  const lines = [
    'Desktop Agent Rehearsal Plan (dry-run — zero writes, zero app/keychain/network calls)',
    '  Target account : ' + plan.target,
    '  Flow steps     : ' + plan.steps.join(' -> '),
    '  Rehearsal A    : ' + plan.checks.rehearsalA,
    '  Rehearsal B    : ' + plan.checks.rehearsalB,
    '  Rehearsal C    : ' + plan.checks.rehearsalC,
    '  Hypothesis 2   : ' + plan.checks.hypothesis2.join(', '),
    '  Guard boundary : AXSecureTextField, challenge URLs/text, and signup buttons refused',
  ];
  return lines.join('\n');
}

function formatDateStamp(nowMs) {
  const iso = new Date(nowMs).toISOString();
  return iso.slice(0, 10);
}

function resolveDefaultUi(ctx, opts) {
  if (opts.ui !== undefined) return opts.ui;
  const candidate = _ui.createDesktopUi(ctx, {
    run: opts.uiRun || opts.run,
    which: opts.which,
    bin: opts.uiBin,
    target: opts.target,
    decide: opts.decide,
  });
  return candidate && candidate.available ? candidate : null;
}

/**
 * Run (or dry-run) an end-to-end Desktop switch rehearsal:
 * records per-step durations from journal timestamps, checks CLI identity at
 * +5 and +30 min (Hypothesis 2), and writes `<configDir>/agent/rehearsal-<date>.json`.
 */
async function rehearse(ctx, opts) {
  opts = opts || {};
  if (opts.dryRun) {
    const plan = buildRehearsalPlan(opts);
    return {
      ok: true,
      dryRun: true,
      target: opts.target || null,
      plan: plan,
      text: formatRehearsalPlan(plan),
      reportPath: null,
      written: false,
    };
  }

  if (!opts.target) {
    return { ok: false, dryRun: false, reason: 'target account is required (--to <account>)' };
  }

  const now =
    typeof opts.now === 'function'
      ? opts.now
      : function () {
          return Date.now();
        };
  const wait = typeof opts.wait === 'function' ? opts.wait : defaultWait;
  const readCli = typeof opts.readCliIdentity === 'function' ? opts.readCliIdentity : defaultReadCliIdentity;
  const writeFn = typeof opts.writeFile === 'function' ? opts.writeFile : atomicWrite;
  const runFlow = typeof opts.runFlow === 'function' ? opts.runFlow : _desktopflow.runTick;

  const startedAt = now();
  const baselineCli = await readCli(ctx);
  const ui = resolveDefaultUi(ctx, opts);
  const asides = [];

  const flowOpts = Object.assign({}, opts, {
    // A person named the target: a login that cannot be named does not stop it, it is copied aside.
    leaveUnknown: true,
    onAside: function (dir) {
      asides.push(dir);
      if (typeof opts.onAside === 'function') opts.onAside(dir);
    },
    isRunning:
      typeof opts.isRunning === 'function'
        ? opts.isRunning
        : function () {
            return _desktoprestart.isMainAppRunning(ctx, opts.run);
          },
    quit:
      typeof opts.quit === 'function'
        ? opts.quit
        : function () {
            return _claudequit.quitClaude(ctx);
          },
    open:
      typeof opts.open === 'function'
        ? opts.open
        : function () {
            return _appctl.openClaude(ctx.platform);
          },
    notify:
      typeof opts.notify === 'function'
        ? opts.notify
        : function (event, message) {
            return _desktoprestart.notifyLoud(ctx, event, message, { run: opts.run });
          },
    ui: ui || undefined,
    notice: opts.notice !== undefined ? opts.notice : _desktopnotice.createNoticeSeam(),
    resume:
      opts.resume !== undefined
        ? opts.resume
        : ui
          ? _desktopresume.createResumeSeam({ ui: ui, notify: opts.notify, target: opts.target })
          : undefined,
    isIgnoredSession:
      typeof opts.isIgnoredSession === 'function'
        ? opts.isIgnoredSession
        : function (s) {
            return _desktoprestart.isIgnoredBusySession(ctx, s);
          },
  });
  const flowTick = function () {
    return runFlow(ctx, flowOpts);
  };
  // Only the flow runs under the lock of the desktop app: the checks after it wait up to half an hour.
  const flowOut = await (typeof opts.underLock === 'function' ? opts.underLock(flowTick) : flowTick());
  const finishedAt = now();
  const durations = computeStepDurations(flowOut && flowOut.journal, finishedAt);

  // A flow that was put off switched nothing: there is nothing to check, and the person gets the reason now.
  const putOff = !!(flowOut && flowOut.result === 'deferred');
  const offsets = putOff
    ? []
    : Array.isArray(opts.probeOffsetsMin) && opts.probeOffsetsMin.length
      ? opts.probeOffsetsMin
      : DEFAULT_PROBE_OFFSETS_MIN;
  const identityChecks = [];
  let lastOffsetMin = 0;
  for (let i = 0; i < offsets.length; i++) {
    const offsetMin = offsets[i];
    const deltaMs = Math.max(0, (offsetMin - lastOffsetMin) * 60 * 1000);
    if (deltaMs > 0) await wait(deltaMs);
    lastOffsetMin = offsetMin;
    const probeNow = now();
    const curCli = await readCli(ctx);
    identityChecks.push({
      offsetMin: offsetMin,
      at: probeNow,
      profile: curCli ? curCli.profile : null,
      source: curCli ? curCli.source : null,
      mismatch: Boolean(curCli && curCli.mismatch),
      unchanged: Boolean(baselineCli && curCli && curCli.profile === baselineCli.profile),
    });
  }

  const allUnchanged = identityChecks.every(function (c) {
    return c.unchanged;
  });
  const report = {
    version: 1,
    target: _journal.sanitizeText(opts.target, ctx && ctx.home),
    startedAt: startedAt,
    finishedAt: finishedAt,
    flowResult: flowOut ? flowOut.result : 'unknown',
    flowStep: flowOut ? flowOut.step : null,
    flowReason: flowOut && flowOut.reason ? _journal.sanitizeText(flowOut.reason, ctx && ctx.home) : null,
    journalId: flowOut && flowOut.journal ? flowOut.journal.id : null,
    totalDurationMs: durations.totalDurationMs,
    stepDurations: durations.steps,
    baselineCli: baselineCli,
    identityChecks: identityChecks,
    hypothesis2: {
      cliUnchanged: putOff ? null : allUnchanged,
    },
  };

  const reportPath = path.join(ctx.configDir, 'agent', 'rehearsal-' + formatDateStamp(startedAt) + '.json');
  writeFn(reportPath, JSON.stringify(report, null, 2) + '\n', 0o600);

  return {
    ok: !!(flowOut && flowOut.result === 'completed'),
    dryRun: false,
    target: opts.target,
    flowResult: report.flowResult,
    reason: report.flowReason,
    stepDurations: durations.steps,
    totalDurationMs: durations.totalDurationMs,
    identityChecks: identityChecks,
    reportPath: reportPath,
    asides: asides,
    written: true,
    report: report,
  };
}

/**
 * Inspect the currently open Desktop agent flow journal (if any).
 */
function status(ctx, opts) {
  opts = opts || {};
  const now =
    typeof opts.now === 'function'
      ? opts.now
      : function () {
          return Date.now();
        };
  // The newest closed flow that did NOT end well: what the last attempt died of, even when no flow is open.
  const failed = _journal
    .listAll(ctx)
    .filter(function (r) {
      return r.status === 'closed' && r.result && r.result !== 'completed' && r.result !== 'unverified';
    })
    .pop();
  const lastClosedError = failed
    ? {
        step: failed.step,
        result: failed.result,
        reason: failed.reason || null,
        at: failed.closedAt,
        target: failed.target,
      }
    : null;
  const openList = _journal.listOpen(ctx);
  if (!openList.length) {
    return {
      open: false,
      status: 'idle',
      id: null,
      step: null,
      stepStatus: null,
      waitReason: null,
      lastError: lastClosedError,
      target: null,
      previous: null,
      ageMs: null,
      ageSeconds: null,
      sessions: 0,
    };
  }
  const rec = openList[0];
  const ageMs = typeof rec.createdAt === 'number' ? Math.max(0, now() - rec.createdAt) : 0;
  // The journal keeps the last reason it was given; only the status of the CURRENT step says whether
  // that reason is a wait or an error right now.
  const entry = rec.steps && rec.steps[rec.step] ? rec.steps[rec.step] : null;
  const stepStatus = entry ? entry.status : null;
  const lastError =
    stepStatus === 'failed'
      ? { step: rec.step, result: 'failed', reason: rec.reason || null, at: entry.at, target: rec.target || null }
      : lastClosedError;
  return {
    open: true,
    status: rec.status,
    id: rec.id,
    step: rec.step,
    stepStatus: stepStatus,
    waitReason: stepStatus === 'waiting' ? rec.reason || null : null,
    lastError: lastError,
    target: rec.target || null,
    previous: rec.previous || null,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    ageMs: ageMs,
    ageSeconds: Math.floor(ageMs / 1000),
    sessions: Array.isArray(rec.sessions) ? rec.sessions.length : 0,
  };
}

/**
 * Abort any open Desktop agent flow, restoring the previous login through the
 * orchestrator's rollback path when a swap has started/completed. While a session is in a turn that way back would cut
 * it: nothing is changed then ({ ok: false, inTurn: true }), unless opts.cut says that the person agreed.
 */
async function abort(ctx, opts) {
  opts = opts || {};
  const flowOpts = Object.assign({}, opts);
  if (typeof flowOpts.isRunning !== 'function') {
    flowOpts.isRunning = function () {
      return _desktoprestart.isMainAppRunning(ctx, opts.run);
    };
  }
  if (typeof flowOpts.quit !== 'function') {
    flowOpts.quit = function () {
      return _claudequit.quitClaude(ctx);
    };
  }
  if (typeof flowOpts.open !== 'function') {
    flowOpts.open = function () {
      return _appctl.openClaude(ctx.platform);
    };
  }
  if (typeof flowOpts.isIgnoredSession !== 'function') {
    flowOpts.isIgnoredSession = function (s) {
      return _desktoprestart.isIgnoredBusySession(ctx, s);
    };
  }
  const asked = Date.now();
  const res = await _desktopflow.abortFlow(ctx, flowOpts);
  // The request behind the flow goes with it. One for another account, or made since, was not aborted: say that it stays.
  if (res && res.aborted) res.stillPending = _desktoprestart.dropAborted(ctx, res.journal.target, asked);
  // Also without an open flow: the accounts whose no still stood. A flow that could not be aborted keeps its no.
  if (res && res.ok) res.takenBack = _forceafter.takeBack(ctx);
  return res;
}

export {
  DEFAULT_PROBE_OFFSETS_MIN,
  defaultReadCliIdentity,
  computeStepDurations,
  buildRehearsalPlan,
  formatRehearsalPlan,
  rehearse,
  status,
  abort,
};
