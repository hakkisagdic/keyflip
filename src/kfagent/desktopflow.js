// Nine-step journaled Claude Desktop switch state machine:
// prepare -> notice -> turn_edge -> quit -> swap -> open -> verify -> resume -> close.
// Every side effect is injectable; optional ui/resume hooks record "skipped" when absent.
// Before the quit, the switch gate (switchgate.js) holds the flow while a keyflip run job of Claude Desktop
// is in a critical section (journal step "gate", up to desktop.criticalWaitSeconds; a timeout closes the
// flow as critical-timeout with nothing changed), records the processes the quit will cut, and after the
// resume wakes every owner that waited or was cut. opts.gate === false turns the gate off (tests of the
// other steps); opts.gate may also be an object with the switchgate functions to fake.
import * as _appauth from '../appauth.js';
import * as _appsignin from '../appsignin.js';
import * as _sessionage from '../sessionage.js';
import * as _appsessions from '../appsessions.js';
import * as _config from '../config.js';
import * as _journal from './journal.js';
import * as _rules from './rules.js';
import * as _switchgate from '../switchgate.js';
import * as _forceafter from '../forceafter.js';
import * as _log from '../log.js';
import * as _lock from '../lock.js';
import * as _guard from '../desktopguard.js';
import * as _desktoprestart from '../desktoprestart.js'; // imports this file too: use it inside functions only
import { ownerLive } from '../lockowner.js';
import { pruneResume, writeResumeRecord } from '../resumerecord.js';
import { stoppedAtLimit } from '../limitstopped.js';

const STEPS = ['prepare', 'notice', 'turn_edge', 'quit', 'swap', 'open', 'verify', 'resume', 'close'];

// What the general lock says while it is held to close Claude, change its login and open it again (lock.js): two
// quits and two openings at their longest. Another command waits that long instead of failing.
const LOCK_USE = { what: 'switching the desktop app', forMs: 2 * 60 * 1000 };
const LOCK_BUSY = 'another keyflip is at work';

// The general lock for the steps that touch the app.
// opts.lockWaitMs: how long to wait for it (default: as any command); opts.onLockWait(what): see lock.js onWait.
function lockHolder(ctx, opts) {
  let held = null;
  return {
    take: async function () {
      if (held) return true;
      try {
        held = await _lock.acquire(
          ctx.configDir,
          Object.assign({ timeoutMs: opts.lockWaitMs, onWait: opts.onLockWait }, LOCK_USE),
        );
        return true;
      } catch (e) {
        if (!_lock.isBusy(e)) throw e;
        return false;
      }
    },
    release: function () {
      if (held) held.release();
      held = null;
    },
  };
}

// The results that leave the app on the target's login; after any other the resume record names no new account.
const ON_TARGET = ['completed', 'unverified', 'open-failed', 'sign-in-needed'];

// The working sessions that the quit ended. What --force-after cut before it is written down already (cutAgents).
function recordCut(ctx, rec, to, nowMs) {
  const cut = (rec.force && rec.force.cut) || { sessions: [], skipped: 0 };
  writeResumeRecord(
    ctx,
    {
      sessions: (rec.busySessions || []).concat(cut.sessions),
      skipped: Math.max(0, (rec.busySkipped || 0) - cut.skipped),
      from: rec.previous,
      to: to,
    },
    { nowMs: nowMs },
  );
}

// Every end of a flow. Once Claude was quit its working sessions are cut, whatever came after: they are recorded.
// isRunning (every caller gives it): asked when the flow died in the middle of the quit, so that its record cannot tell.
function endFlow(ctx, rec, result, closeOpts, isRunning) {
  rec = _journal.read(ctx, rec.id) || rec; // the way back adds the sessions it cut (addCut)
  const quit = rec.steps && rec.steps.quit;
  const wasQuit = !!(quit && quit.status === 'done');
  const onTarget = ON_TARGET.indexOf(result) !== -1;
  const working = Array.isArray(rec.busySessions) && rec.busySessions.length > 0;
  const cut = rec.force && rec.force.cut; // recorded when it was done, without the new account
  if ((working && (wasQuit || (rec.step === 'quit' && !isRunning()))) || (cut && cut.sessions.length && onTarget))
    recordCut(ctx, rec, onTarget ? rec.target : null, closeOpts.nowMs);
  // They can only go on once the app is known to be on the new account.
  if (wasQuit && result === 'completed' && Array.isArray(rec.limitSessions) && rec.limitSessions.length)
    writeResumeRecord(
      ctx,
      { sessions: rec.limitSessions, from: rec.previous, to: rec.target },
      { nowMs: closeOpts.nowMs },
    );
  return _journal.close(ctx, rec.id, result, closeOpts);
}

function cfg(ctx, key, dflt) {
  try {
    const v = _config.get(ctx, key);
    return v === undefined || v === null ? dflt : v;
  } catch {
    return dflt;
  }
}

// What puts a login into the app: the caller's own, else the one every switch uses. That one keeps the login it replaces
// first, so a caller that gives none loses nothing. opts.leaveUnknown, opts.onAside: see desktoprestart.KINDS.
function applyOf(opts) {
  if (typeof opts.apply === 'function') return opts.apply;
  return function apply(ctx, target, o) {
    const own = { leaveUnknown: opts.leaveUnknown === true, onAside: opts.onAside };
    return _desktoprestart.KINDS.account(ctx, target, Object.assign(own, o));
  };
}

function sleep(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

function defaultDetect(ctx) {
  const org = _appauth.detectActiveOrg(ctx);
  if (!org) return null;
  const profile = _sessionage.profileForOrg(ctx.configDir, org);
  return { org: org, profile: profile || null, source: 'allowlist', fallback: true };
}

function normalizeDetect(raw, ctx, profileForOrgFn) {
  if (!raw) return { org: null, profile: null, source: null, fallback: false };
  if (typeof raw === 'string') {
    return { org: null, profile: raw, source: 'live', fallback: false };
  }
  const org = raw.org || null;
  let profile = raw.profile || null;
  // exact: whose login it is was read from the login, so the organization is not asked again (it can have several).
  const exact = raw.exact === true;
  // shared: only the organization is known and several saved accounts have it, so it names none of them.
  let shared = false;
  if (!profile && !exact && org && ctx && ctx.configDir) {
    shared = _appauth.soleProfileOfOrg(ctx, org) === null;
    profile = shared ? null : (profileForOrgFn || _sessionage.profileForOrg)(ctx.configDir, org) || null;
  }
  const fallback = raw.fallback === true || raw.source === 'allowlist';
  const source = typeof raw.source === 'string' && raw.source ? raw.source : fallback ? 'allowlist' : 'live';
  return { org: org, profile: profile, source: source, fallback: fallback, exact: exact, shared: shared };
}

function stepDone(rec, name) {
  const st = rec && rec.steps && rec.steps[name];
  return !!(st && (st.status === 'done' || st.status === 'skipped'));
}

function formatQuitDetailFields(detail) {
  const d = detail && typeof detail === 'object' ? detail : {};
  const parts = ['method=' + (d.method || 'unknown')];
  if (typeof d.exitCode === 'number' && Number.isFinite(d.exitCode)) {
    parts.push('exit=' + d.exitCode);
  } else {
    parts.push('result=' + (d.result || 'unknown'));
  }
  parts.push('dialog=' + (d.dialogInspected ? 'inspected' : 'not-inspected'));
  parts.push('K4=' + (d.k4Decision || 'none'));
  parts.push(
    'busy=' + (typeof d.busySessions === 'number' && Number.isFinite(d.busySessions) ? d.busySessions : 'unknown'),
  );
  return parts.join(', ');
}

async function countBusyDesktopSessions(ctx, sessionsFn, opts) {
  try {
    const raw = await sessionsFn(ctx);
    if (!Array.isArray(raw)) return null;
    return raw.filter(function (s) {
      return (
        s &&
        s.entrypoint === 'claude-desktop' &&
        (!opts.pidAlive || !s.pid || opts.pidAlive(s.pid)) &&
        !(typeof opts.isIgnoredSession === 'function' && opts.isIgnoredSession(s)) &&
        _forceafter.inTurn(s)
      );
    }).length;
  } catch {
    return null;
  }
}

function buildQuitDetail(ctx, opts, quitRes, dialogInspected, k4Decision, busySessions) {
  const qr = quitRes && typeof quitRes === 'object' ? quitRes : null;
  const platMethod =
    ctx && ctx.platform === 'win32'
      ? 'taskkill'
      : ctx && ctx.platform && ctx.platform !== 'darwin'
        ? 'unsupported'
        : 'osascript';
  const method = (qr && qr.method) || opts.quitMethod || platMethod;
  const exitCode = qr && typeof qr.exitCode === 'number' && Number.isFinite(qr.exitCode) ? qr.exitCode : null;
  const result = (qr && typeof qr.result === 'string' && qr.result) || 'timeout';
  const inspected = Boolean(
    dialogInspected ||
    (qr && (qr.dialogInspected === true || qr.result === 'foreign-dialog' || qr.result === 'needs-accessibility')),
  );
  const k4 = k4Decision || (inspected ? (qr && qr.dialogDecision) || result : 'none');
  const rawMsg = qr && typeof qr.message === 'string' ? qr.message : null;
  const cleanMsg = rawMsg ? _journal.sanitizeText(rawMsg, ctx && ctx.home) : null;
  return {
    method: method,
    exitCode: exitCode,
    result: result,
    message: cleanMsg,
    dialogInspected: inspected,
    k4Decision: String(k4),
    busySessions: typeof busySessions === 'number' && Number.isFinite(busySessions) ? busySessions : null,
  };
}

// A flow whose quit failed is closed (a later attempt starts over with a fresh notice and turn-edge wait,
// so sessions that became busy meanwhile are seen). Automatic retries for the same target wait this long,
// so Claude is not asked to quit on every service tick. A manual switch (minHours 0) is not held back.
const QUIT_RETRY_MS = 30 * 60 * 1000;

function checkCooldown(ctx, target, nowMs, minHours, opts) {
  const minMs = Math.max(0, minHours) * 3600 * 1000;
  if (!minMs) return null;
  // opts.byPerson: a person asked for this switch, so only the pause after a failed quit holds it back.
  const byPerson = Boolean(opts && opts.byPerson === true);
  const skipInterval = byPerson || Boolean(opts && opts.skipInterval === true);
  const all = _journal.listAll(ctx);
  for (let i = all.length - 1; i >= 0; i--) {
    const j = all[i];
    if (j.status !== 'closed' || typeof j.closedAt !== 'number') continue;
    if (j.result === 'quit-failed' && j.target === target && nowMs - j.closedAt < QUIT_RETRY_MS) {
      return 'Claude Desktop did not quit last time; retrying later';
    }
    if (nowMs - j.closedAt >= minMs) continue;
    if (j.result === 'stopped' && j.target === target) {
      if (byPerson) continue;
      return 'cooldown active after stopped switch for ' + target;
    }
    if (j.result === 'completed') {
      if (skipInterval) continue;
      return 'minimum switch interval active';
    }
  }
  return null;
}

// Longer than each of the two looks at the reopened app takes (appsignin.watch, desktoprestart.detectOnceTold).
const WATCH_HOLD_MS = 90000;

async function pollUntil(pred, waitMs, pollMs) {
  let waited = 0;
  while (!pred() && waited < waitMs) {
    await sleep(pollMs);
    waited += pollMs;
  }
  return pred();
}

async function runTick(ctx, opts) {
  opts = opts || {};
  const hold = lockHolder(ctx, opts);
  try {
    return await runSteps(ctx, opts, hold);
  } finally {
    hold.release();
  }
}

async function runSteps(ctx, opts, hold) {
  const now =
    typeof opts.now === 'function'
      ? opts.now
      : function () {
          return Date.now();
        };
  const isRunning =
    typeof opts.isRunning === 'function'
      ? opts.isRunning
      : function () {
          return false;
        };
  const quit = typeof opts.quit === 'function' ? opts.quit : function () {};
  const open = typeof opts.open === 'function' ? opts.open : function () {};
  const apply = applyOf(opts);
  const hasProfile =
    typeof opts.hasProfile === 'function'
      ? opts.hasProfile
      : function (c, target) {
          return _appauth.hasProfile(c, target);
        };
  const savedProblem = typeof opts.savedProblem === 'function' ? opts.savedProblem : () => null;
  const consolidate =
    typeof opts.consolidate === 'function'
      ? opts.consolidate
      : function (c, o) {
          return _appsessions.consolidate(c, o);
        };
  const mergeFields =
    typeof opts.mergeFields === 'function'
      ? opts.mergeFields
      : function (c, o) {
          return _appsessions.consolidate(c, o);
        };
  const detectRaw =
    typeof opts.detect === 'function'
      ? opts.detect
      : function (c) {
          return defaultDetect(c);
        };
  const sessionsFn =
    typeof opts.sessions === 'function'
      ? opts.sessions
      : function (c) {
          return _guard.readDefaultSessions(c);
        };
  const notifyRaw = typeof opts.notify === 'function' ? opts.notify : async function () {};
  const sendNotice = async function (msg) {
    await notifyRaw('desktop-restart', _journal.sanitizeText(msg, ctx && ctx.home));
  };
  const decideFn =
    typeof opts.decide === 'function'
      ? async function (point, state) {
          const r = await opts.decide(point, state);
          if (typeof r === 'string')
            return { point: point, choice: r, rule: r, model: null, shadow: true, source: 'injected' };
          return r;
        }
      : async function (point, state) {
          const modelId = cfg(ctx, 'agent.decisionModel', '');
          const decideOpts = { ctx: ctx };
          const fetchFn = opts.fetch || (ctx && ctx.fetch);
          if (typeof fetchFn === 'function') decideOpts.fetch = fetchFn;
          if (!modelId) {
            return _rules.decide(point, state, decideOpts);
          }
          const t0 = Date.now();
          const res = await _rules.decide(point, state, decideOpts);
          const ms = Math.max(0, Date.now() - t0);
          try {
            const judgeMod = await import('./judge.js');
            if (typeof judgeMod.recordShadow === 'function') {
              judgeMod.recordShadow(ctx, {
                point: point,
                rule: res.rule,
                modelId: modelId,
                choice: res.model,
                applied: res.choice,
                source: res.source,
                shadow: res.shadow,
                provider: res.provider,
                reason: res.reason,
                ms: ms,
              });
            }
          } catch {
            /* shadow logging is best effort */
          }
          return res;
        };
  const gate = opts.gate === false ? null : opts.gate && typeof opts.gate === 'object' ? opts.gate : _switchgate;
  const waitMs = opts.waitMs !== undefined ? opts.waitMs : 20000;
  const openWaitMs = opts.openWaitMs !== undefined ? opts.openWaitMs : 15000;
  const pollMs = opts.pollMs !== undefined ? opts.pollMs : 500;
  const turnWaitSeconds =
    opts.turnWaitSeconds !== undefined ? opts.turnWaitSeconds : cfg(ctx, 'desktop.turnWaitSeconds', 600);
  const minSwitchIntervalHours =
    opts.minSwitchIntervalHours !== undefined
      ? opts.minSwitchIntervalHours
      : cfg(ctx, 'desktop.minSwitchIntervalHours', 12);

  // A switch from a command line keeps the time given there, whoever goes on with it; with --force-after the process
  // that waits there is the only one that asks and cuts, as long as it lives. The service only begins it for one: its
  // next round is another process.
  const handForce = () => ({
    hand: true,
    afterMs: opts.force ? opts.force.afterMs : null,
    startedAt: now(),
    owner: opts.force && opts.force.starter !== 'service' ? { pid: process.pid, at: Date.now() } : null,
  });

  let rec = _journal.listOpen(ctx)[0] || null;
  const owner = rec && rec.force && rec.force.owner;
  // Not when a person chose another account since: then whoever comes first ends the flow (below).
  if (owner && owner.pid !== process.pid && !stepDone(rec, 'quit') && !movedByHand() && ownerLive(owner.pid, owner.at))
    return {
      result: 'deferred',
      step: rec.step,
      target: rec.target,
      reason: 'another keyflip is making this switch',
      journal: rec,
    };
  // A flow left open at a failed quit (written before quit failures closed the flow) is never resumed
  // straight into another quit: its turn-edge check is stale. Close it; the request starts over below.
  if (rec && rec.step === 'quit' && rec.steps && rec.steps.quit && rec.steps.quit.status === 'failed') {
    const why = rec.reason || 'Claude Desktop did not quit';
    endFlow(ctx, rec, 'quit-failed', { nowMs: now(), reason: why }, isRunning);
    rec = null;
  }
  if (!rec) {
    if (!opts.target) {
      return { result: 'none', step: null, reason: 'no target' };
    }
    const checkNow = now();
    const skipInterval = opts.exhausted === true;
    const cdReason = checkCooldown(ctx, opts.target, checkNow, minSwitchIntervalHours, {
      skipInterval: skipInterval,
      byPerson: opts.byPerson === true,
    });
    if (cdReason) {
      return { result: 'deferred', step: 'prepare', reason: cdReason };
    }
    const intervalOverridden =
      skipInterval &&
      checkCooldown(ctx, opts.target, checkNow, minSwitchIntervalHours) === 'minimum switch interval active';
    rec = _journal.open(ctx, {
      target: opts.target,
      nowMs: checkNow,
      trigger: opts.trigger,
      turnWaitSeconds: turnWaitSeconds,
      force: opts.hand ? handForce() : undefined,
    });
    _forceafter.adopt(ctx, rec);
    if (intervalOverridden) {
      _log.log(
        'desktop: exhausted account — minimum switch interval overridden for ' +
          _journal.sanitizeText(opts.target, ctx && ctx.home).replace(/[\r\n]+/g, ' '),
      );
    }
  } else if (opts.hand) {
    const f = rec.force;
    const known = f && f.hand && (opts.force ? owner && owner.pid === process.pid : f.afterMs === null);
    if (!known) rec = _journal.setForce(ctx, rec.id, handForce()); // begun by another process
  }

  _forceafter.carry(ctx, rec);

  // The working sessions as they are now, and what the question about them belongs to.
  const turns = { sessions: sessionsFn, isIgnored: opts.isIgnoredSession, pidAlive: opts.pidAlive };
  const readWorking = async function () {
    const working = await _guard.turnsNow(ctx, turns);
    if (working.count > working.list.length) throw new Error('the running Claude sessions could not be read');
    return working.list;
  };
  const forceSwitch = (since) => ({
    id: rec.id,
    target: rec.target,
    startedAt: rec.force && typeof rec.force.startedAt === 'number' ? rec.force.startedAt : since,
  });

  // Right before Claude is closed: the agents that may be cut get an interrupt first, so that their transcripts are
  // complete. Any other one that works now sends the flow back to the turn edge, for the quit would cut it unasked.
  // Only inside guarded(). -> may Claude be closed now?
  async function cutAgents() {
    const r = await _forceafter.cut(ctx, opts.force, forceSwitch(now()), readWorking);
    if (r.cut.length) {
      const ids = r.cut.map((s) => s.hostSessionId).filter(Boolean);
      const skipped = r.cut.length - ids.length;
      const was = (rec.force && rec.force.cut) || { sessions: [], skipped: 0, count: 0 };
      rec = _journal.setForce(ctx, rec.id, {
        cut: { sessions: was.sessions.concat(ids), skipped: was.skipped + skipped, count: was.count + r.cut.length },
      });
      // At once, whatever comes next. The app is still on the old account; endFlow() writes the new one.
      const cutNow = { sessions: ids, skipped: skipped, from: rec.previous, to: rec.previous };
      writeResumeRecord(ctx, cutNow, { nowMs: now() });
    }
    return !r.again;
  }
  const NOT_ASKED = { answer: 'ask', reason: 'a session works that was not asked about' };

  async function hook(stepName) {
    if (typeof opts.afterStep === 'function') {
      await opts.afterStep(stepName, rec);
    }
  }

  // Every ending names the copies of the logins that the flow replaced.
  async function closeFlow(result, reason, notifyMsg, closeOpts) {
    const kept = _desktoprestart.keptNote(_journal.asidesOf(ctx, _journal.read(ctx, rec.id)));
    const cleanReason = reason ? _journal.sanitizeText(reason + kept, ctx && ctx.home) : null;
    if (notifyMsg) await sendNotice(kept ? notifyMsg.replace(/\.?$/, '') + kept + '.' : notifyMsg);
    rec = endFlow(ctx, rec, result, Object.assign({ nowMs: now(), reason: cleanReason }, closeOpts), isRunning);
    return { result: result, step: rec.step, target: rec.target, reason: cleanReason, journal: rec };
  }

  // Take the general lock. -> null: it is held, and `rec` is what the flow is now (another keyflip may have worked on
  // it meanwhile). Otherwise the answer of this pass: nothing was touched or written, the next one goes on from here.
  async function lockOut() {
    const got = await hold.take();
    if (got) {
      rec = _journal.read(ctx, rec.id) || rec;
      if (rec.status === 'open' && !_journal.watchedElsewhere(rec)) return null;
    }
    return { result: 'deferred', step: rec.step, target: rec.target, reason: LOCK_BUSY };
  }

  // A person chose another account for the desktop since this flow began: that is not undone.
  function movedByHand() {
    const other = _guard.newerChoice(ctx, { target: rec.target, since: rec.createdAt });
    return other && other.reason;
  }

  // Take the lock, and end the flow if a person chose another account. -> the answer of this pass, or null: go on, locked.
  async function lockedOrMoved() {
    const out = await lockOut();
    if (out) return out;
    const moved = stepDone(rec, 'open') ? null : movedByHand();
    return moved ? await stopForPerson(moved) : null;
  }

  // Another process ended the flow (`keyflip agent abort`, or a pass that went on with it): its answer stands.
  function endedElsewhere() {
    const seen = _journal.read(ctx, rec.id);
    if (!seen || seen.status === 'open') return null;
    const result = seen.result === 'completed' ? 'completed' : 'stopped';
    return { result, step: seen.step, target: seen.target, reason: seen.reason, journal: seen, elsewhere: true };
  }

  // Did another switch come in between since this one put its login into the app, or is one at work? -> the answer of this
  // pass, or null: go on, locked.
  async function overtaken() {
    const ended = endedElsewhere();
    if (ended) return ended;
    const out = await lockOut();
    if (out) return endedElsewhere() || out;
    const moved = movedByHand();
    if (moved) return closeFlow('stopped', moved);
    if (rec.put !== undefined && rec.put !== putNow())
      return closeFlow('stopped', 'another switch of the desktop app came in between');
    return null;
  }
  const putNow = () => (_appsignin.lastPut(ctx) || { id: null }).id;

  async function stopForPerson(why) {
    if (stepDone(rec, 'quit') && !isRunning()) await open();
    return closeFlow('stopped', why);
  }

  // Every quit and every write of the login in this flow goes through here (desktopguard.js).
  function guarded(o, act) {
    return _guard.guarded(
      ctx,
      Object.assign({ target: rec.target, since: rec.createdAt, isRunning: isRunning }, turns, o),
      act,
    );
  }

  // The guard did not say go. -> the answer of this pass
  async function heldBack(g) {
    if (g.answer === 'stop') return await stopForPerson(g.reason);
    // The turn edge is decided again. Claude was closed for this flow and is open again: what that quit cut is written
    // down now, because the new answer takes its place, and the flow goes on from the turn edge.
    if (stepDone(rec, 'quit')) {
      if ((rec.busySessions || []).length) recordCut(ctx, rec, null, now());
      rec = _journal.advance(ctx, rec.id, 'quit', { status: 'waiting', nextStep: 'turn_edge', nowMs: now() });
    }
    const why = g.reason + '; checking the turn edge again before quitting';
    rec = _journal.advance(ctx, rec.id, 'turn_edge', {
      status: 'waiting',
      nextStep: 'turn_edge',
      nowMs: now(),
      turnWaitStartedAt: now(),
      busySessions: [],
      busySkipped: 0,
      reason: why,
    });
    return { result: 'deferred', step: 'turn_edge', target: rec.target, reason: why, journal: rec };
  }

  // Such a flow does not wait for a quiet moment first: the person's own switch may be waiting for it to end.
  if (!stepDone(rec, 'open') && movedByHand()) {
    const out = await lockedOrMoved();
    if (out) return out;
  }

  // 1. prepare
  if (!stepDone(rec, 'prepare')) {
    if (!hasProfile(ctx, rec.target)) {
      return closeFlow('apply-failed', 'no saved desktop login for ' + rec.target);
    }
    const problem = savedProblem(ctx, rec.target); // Claude is not closed for a login that cannot be put in place
    if (problem) return closeFlow('apply-failed', problem);
    let rawPre = null;
    try {
      rawPre = await detectRaw(ctx);
    } catch {
      rawPre = null;
    }
    const pre = normalizeDetect(rawPre, ctx, opts.profileForOrg);
    if (!pre.fallback && pre.profile && pre.profile === rec.target && !_appauth.switchUnfinished(ctx)) {
      return closeFlow('completed', 'already on ' + rec.target);
    }
    let sessList;
    try {
      const rawSess = await sessionsFn(ctx);
      sessList = Array.isArray(rawSess)
        ? rawSess.filter(function (s) {
            return (
              s &&
              s.entrypoint === 'claude-desktop' &&
              (!opts.pidAlive || !s.pid || opts.pidAlive(s.pid)) &&
              !(typeof opts.isIgnoredSession === 'function' && opts.isIgnoredSession(s))
            );
          })
        : [];
    } catch {
      sessList = [];
    }
    try {
      // With Claude open, its own session records are not rewritten (only missing copies are added).
      await consolidate(ctx, { target: rec.target, fieldMerge: !isRunning() });
    } catch {
      /* consolidating session pointers is best effort */
    }
    rec = _journal.advance(ctx, rec.id, 'prepare', {
      status: 'done',
      nextStep: 'notice',
      nowMs: now(),
      previous: pre.fallback ? null : pre.profile,
      previousOrg: pre.fallback ? null : pre.org,
      sessions: sessList,
    });
    await hook('prepare');
  }

  // 2. notice
  if (!stepDone(rec, 'notice')) {
    const noticeFn =
      typeof opts.notice === 'function'
        ? opts.notice
        : opts.ui && typeof opts.ui.notice === 'function'
          ? opts.ui.notice
          : null;
    if (noticeFn) {
      const noticeRes = await noticeFn(ctx, {
        target: rec.target,
        turnWaitSeconds: turnWaitSeconds,
        sessions: rec.sessions || [],
      });
      if (noticeRes && (noticeRes.skipped === true || noticeRes.status === 'skipped')) {
        rec = _journal.advance(ctx, rec.id, 'notice', {
          status: 'skipped',
          nextStep: 'turn_edge',
          nowMs: now(),
          detail: noticeRes.detail || 'skipped: ' + (noticeRes.reason || 'hook not installed'),
        });
      } else {
        rec = _journal.advance(ctx, rec.id, 'notice', {
          status: 'done',
          nextStep: 'turn_edge',
          nowMs: now(),
          detail: noticeRes && noticeRes.detail ? noticeRes.detail : undefined,
        });
      }
    } else {
      rec = _journal.advance(ctx, rec.id, 'notice', {
        status: 'skipped',
        nextStep: 'turn_edge',
        nowMs: now(),
        detail: 'skipped: hook not installed',
      });
    }
    await hook('notice');
  }

  // 3. turn_edge
  if (!stepDone(rec, 'turn_edge')) {
    // What a quit now would cut. Kept on the journal when the flow proceeds (not while it waits).
    const working = await _guard.turnsNow(ctx, turns);
    const busyCount = working.count;
    const tNow = now();
    const waitStart = typeof rec.turnWaitStartedAt === 'number' ? rec.turnWaitStartedAt : tNow;
    const elapsedMs = Math.max(0, tNow - waitStart);
    const turnWaitMs = Math.max(0, turnWaitSeconds) * 1000;
    // An exhausted account cannot run a turn at all, so a busy session may only hold the restart for a
    // short grace, not the whole turn wait. Below 100% the normal turn-edge bound is unchanged.
    const exhausted = !!opts.exhausted;
    const graceMinutes = Math.min(
      60,
      Math.max(0, opts.exhaustedGraceMinutes !== undefined ? opts.exhaustedGraceMinutes : 3),
    );
    const graceMs = graceMinutes * 60 * 1000;
    let graceStartedAt = typeof rec.exhaustedGraceStartedAt === 'number' ? rec.exhaustedGraceStartedAt : null;
    let graceExpired = false;
    if (exhausted && busyCount > 0 && !opts.onlyIdle) {
      if (graceStartedAt === null) {
        graceStartedAt = tNow;
        _log.log(
          'desktop: exhausted account — busy-session grace started (' +
            graceMinutes +
            ' min, ' +
            busyCount +
            ' busy session(s))',
        );
      }
      if (tNow - graceStartedAt >= graceMs) {
        graceExpired = true;
        _log.log(
          'desktop: exhausted account — busy-session grace expired after ' +
            graceMinutes +
            ' min; proceeding with ' +
            busyCount +
            ' busy session(s)',
        );
      }
    }
    const k2 = await decideFn('K2', {
      busyCount: busyCount,
      elapsedMs: elapsedMs,
      turnWaitMs: turnWaitMs,
      target: rec.target,
    });
    if (exhausted && busyCount > 0) {
      k2.choice = graceExpired ? 'now' : 'wait';
      k2.rule = 'exhausted-grace';
    }
    // --force-after: the person is asked before a working agent is cut, and a no holds for the whole switch. Sessions
    // that cannot be read cannot be named in a question, so they are waited for.
    let forced = null;
    if (busyCount > 0) {
      if (opts.force)
        forced = working.list.length
          ? await _forceafter.look(ctx, opts.force, forceSwitch(waitStart), working.list, now())
          : 'wait';
      else if (_forceafter.kept(ctx, rec)) forced = 'keep';
      if (forced) {
        k2.choice = forced === 'cut' ? 'now' : 'wait';
        k2.rule = 'force-after-' + forced;
      } else if (opts.onlyIdle) {
        k2.choice = 'wait'; // no time limit: this switch never cuts a session
        k2.rule = 'only-idle';
      }
    } else {
      if (opts.force) opts.force.asker.close();
      _forceafter.dropQuestion(ctx, rec.id);
    }
    if (k2.choice === 'wait') {
      const sayWait = k2.rule === 'only-idle' && !(rec.decisions && rec.decisions.idleNotice); // once per switch
      const waitReason =
        forced === 'keep'
          ? 'waiting until the ' +
            busyCount +
            ' busy session(s) are done, as you chose (to stop the switch: keyflip agent abort)'
          : forced === 'unasked'
            ? _forceafter.UNASKED
            : k2.rule === 'only-idle'
              ? 'waiting until ' + busyCount + ' working session(s) are done; none is cut'
              : exhausted && busyCount > 0
                ? 'exhausted busy-session grace (' + busyCount + ' busy session(s), ' + graceMinutes + ' min)'
                : 'waiting at turn edge (' + busyCount + ' busy session(s))';
      rec = _journal.advance(ctx, rec.id, 'turn_edge', {
        status: 'waiting',
        nextStep: 'turn_edge',
        nowMs: tNow,
        turnWaitStartedAt: waitStart,
        exhaustedGraceStartedAt: graceStartedAt,
        decisions: k2.rule === 'only-idle' ? { K2: k2, idleNotice: true } : { K2: k2 },
        reason: waitReason,
      });
      if (sayWait)
        await sendNotice(
          'Claude Desktop goes to ' + rec.target + ' when its ' + busyCount + ' working session(s) are done.',
        );
      return { result: 'deferred', step: 'turn_edge', target: rec.target, reason: waitReason, journal: rec };
    }
    // It may have waited for hours: is it still wanted?
    const need = typeof opts.stillWanted === 'function' ? await opts.stillWanted(rec) : null;
    if (need && need.wait) {
      rec = _journal.advance(ctx, rec.id, 'turn_edge', {
        status: 'waiting',
        nextStep: 'turn_edge',
        nowMs: tNow,
        turnWaitStartedAt: waitStart,
        exhaustedGraceStartedAt: graceStartedAt,
        reason: need.wait,
      });
      return { result: 'deferred', step: 'turn_edge', target: rec.target, reason: need.wait, journal: rec };
    }
    if (need)
      return closeFlow('not-needed', need.stop, 'Claude Desktop stays where it is, not switched: ' + need.stop, {
        ledger: false,
      });
    // Before the answer is written down: while the lock is busy the next pass looks at the sessions again. A turn that
    // began while this pass waited for the lock is seen by the guard of the quit.
    const out = await lockOut();
    if (out) return out;
    if (!stepDone(rec, 'turn_edge')) {
      rec = _journal.advance(ctx, rec.id, 'turn_edge', {
        status: 'done',
        nextStep: 'quit',
        nowMs: tNow,
        turnWaitStartedAt: waitStart,
        decisions: { K2: k2 },
        busySessions: working.ids,
        busySkipped: working.skipped,
      });
      await hook('turn_edge');
    }
  }

  // Steps 4 to 6 are one piece of work under the general lock: no other keyflip changes or saves a login while
  // Claude is closed for this one. A flow taken up after a crash takes the lock here.
  if (!stepDone(rec, 'open')) {
    const out = await lockedOrMoved();
    if (out) return out;
  }

  // 4. quit
  if (!stepDone(rec, 'quit')) {
    if (isRunning()) {
      let clear = function () {};
      // 4a. the switch gate: never quit Claude while one of its jobs is in a critical section.
      if (gate) {
        const meta = { tool: 'claude-desktop', surface: 'desktop', account: rec.target };
        const g = await gate.tick(ctx, meta, rec.gate || null, {
          nowMs: now(),
          limitSeconds: opts.criticalWaitSeconds,
          deps: opts.gateDeps,
        });
        if (g.state === 'wait') {
          rec = _journal.advance(ctx, rec.id, 'gate', {
            status: 'waiting',
            nextStep: 'gate',
            nowMs: now(),
            reason: g.reason,
            gate: g.gate,
          });
          return { result: 'deferred', step: 'gate', target: rec.target, reason: g.reason, journal: rec };
        }
        if (g.state === 'timeout') {
          rec = _journal.advance(ctx, rec.id, 'gate', {
            status: 'failed',
            nextStep: 'gate',
            nowMs: now(),
            reason: g.reason,
            gate: g.gate,
          });
          const cleanReason = _journal.sanitizeText(g.reason, ctx && ctx.home);
          await sendNotice('Desktop switch to ' + rec.target + ' failed: ' + g.reason);
          const closeOpts = { nowMs: now(), reason: cleanReason, ledger: false };
          rec = endFlow(ctx, rec, 'critical-timeout', closeOpts, isRunning);
          return {
            result: 'critical-timeout',
            step: 'gate',
            target: rec.target,
            reason: cleanReason,
            blocker: g.blocker,
            journal: rec,
          };
        }
        // The gate held the flow: sessions may have started a turn meanwhile, so the turn edge is checked
        // again before anything is quit (once; a new critical wait asks for another check).
        if (rec.gate && typeof rec.gate.startedAt === 'number' && !rec.gate.rechecked) {
          rec = _journal.advance(ctx, rec.id, 'gate', {
            status: 'done',
            nextStep: 'turn_edge',
            nowMs: now(),
            gate: Object.assign({}, g.gate, { blocking: [], rechecked: true }),
          });
          const why = 'the switch gate waited; checking the turn edge again before quitting';
          rec = _journal.advance(ctx, rec.id, 'turn_edge', {
            status: 'waiting',
            nextStep: 'turn_edge',
            nowMs: now(),
            turnWaitStartedAt: now(),
            reason: why,
          });
          return { result: 'deferred', step: 'turn_edge', target: rec.target, reason: why, journal: rec };
        }
        // Clear: record what the quit will cut, and remember whose jobs waited or are cut (woken after the resume).
        clear = function () {
          gate.recordQuit(ctx, meta, g.check ? g.check.atRisk : [], { nowMs: now() });
          const gateState = Object.assign({}, g.gate, {
            owners: gate.mergeOwners(g.gate.owners, gate.cutOwners(g.check)),
            blocking: [],
          });
          rec = _journal.advance(ctx, rec.id, 'gate', {
            status: 'done',
            nextStep: 'quit',
            nowMs: now(),
            gate: gateState,
          });
        };
      }
      const seen = { ids: rec.busySessions || [], skipped: rec.busySkipped || 0 };
      const shut = await guarded({ seen: seen }, async function (found) {
        // Some may have finished since the turn edge: only what is cut now is written down.
        if (found.working.ids.length !== seen.ids.length || found.working.skipped !== seen.skipped)
          rec = _journal.advance(ctx, rec.id, 'turn_edge', {
            status: 'done',
            nextStep: 'quit',
            nowMs: now(),
            busySessions: found.working.ids,
            busySkipped: found.working.skipped,
          });
        if (!(await cutAgents())) return NOT_ASKED;
        clear();
        pruneResume(ctx, { nowMs: now() });
        // Also when there is none: a close before this one may have noted some that went on since.
        rec = _journal.advance(ctx, rec.id, 'turn_edge', {
          status: 'done',
          nextStep: 'quit',
          nowMs: now(),
          limitSessions: stoppedAtLimit(ctx, { isIgnored: opts.isIgnoredSession, nowMs: now() }),
        });
        return await quit();
      });
      if (shut.answer !== 'go') return await heldBack(shut);
      if (shut.value === NOT_ASKED) return await heldBack(NOT_ASKED);
      const quitRes = shut.value;
      // quit() may be the real macOS quit (platform.js): it already waited, pressed Claude's own
      // confirmation and named why it failed. Only a plain quit (no result) needs the poll here.
      const quitSaid = quitRes && typeof quitRes === 'object' && typeof quitRes.result === 'string';
      let closed = quitSaid
        ? !isRunning()
        : await pollUntil(
            function () {
              return !isRunning();
            },
            waitMs,
            pollMs,
          );
      let dialogInspected = Boolean(
        quitRes &&
        typeof quitRes === 'object' &&
        (quitRes.dialogInspected === true || quitRes.result === 'foreign-dialog'),
      );
      let k4Decision =
        quitRes && typeof quitRes === 'object' && typeof quitRes.dialogDecision === 'string'
          ? quitRes.dialogDecision
          : null;
      let uiForeignApp = null;
      if (
        !closed &&
        !(quitSaid && quitRes.result === 'foreign-dialog') &&
        opts.ui &&
        typeof opts.ui.inspectDialog === 'function'
      ) {
        dialogInspected = true;
        let dialog = null;
        let inspectFailed = false;
        try {
          dialog = await opts.ui.inspectDialog(ctx);
        } catch {
          inspectFailed = true;
          k4Decision = 'inspect-error';
        }
        if (!inspectFailed && dialog) {
          if (typeof dialog.foreign === 'string' && dialog.foreign.trim()) {
            uiForeignApp = dialog.foreign.trim();
          } else if (typeof dialog.app === 'string' && dialog.app.trim()) {
            const appNorm = dialog.app.trim().toLowerCase();
            if (appNorm !== 'claude' && appNorm !== 'com.anthropic.claudefordesktop') {
              uiForeignApp = dialog.app.trim();
            }
          }
          if (uiForeignApp) {
            k4Decision = 'foreign-dialog';
          } else {
            const k4 = await decideFn('K4', Object.assign({ context: 'quit' }, dialog));
            k4Decision = k4 && k4.choice ? String(k4.choice) : 'unknown';
            rec = _journal.advance(ctx, rec.id, 'quit', {
              status: 'waiting',
              nextStep: 'quit',
              nowMs: now(),
              decisions: { K4_quit: k4 },
            });
            if (k4 && k4.choice === 'safe-confirm' && typeof opts.ui.clickButton === 'function') {
              await opts.ui.clickButton(ctx, dialog.safeButton || 'Quit');
              closed = await pollUntil(
                function () {
                  return !isRunning();
                },
                waitMs,
                pollMs,
              );
            }
          }
        } else if (!inspectFailed && !k4Decision) {
          k4Decision = 'no-dialog';
        }
      }
      if (!closed) {
        const busyAtQuit = await countBusyDesktopSessions(ctx, sessionsFn, opts);
        const quitDetail = buildQuitDetail(ctx, opts, quitRes, dialogInspected, k4Decision, busyAtQuit);
        const detailSuffix = formatQuitDetailFields(quitDetail);
        const baseReason = uiForeignApp
          ? 'geçiş yapılmadı, sebep: ' + uiForeignApp + ' penceresi'
          : quitSaid && quitRes.message
            ? 'Claude Desktop did not quit: ' + quitRes.message
            : 'Claude Desktop did not quit';
        const qReason = baseReason + ' [' + detailSuffix + ']';
        rec = _journal.advance(ctx, rec.id, 'quit', {
          status: 'failed',
          nextStep: 'quit',
          nowMs: now(),
          reason: qReason,
        });
        // Nothing was swapped. Close the flow: a retry must start from the notice and the turn edge again,
        // never resume here and press the confirmation while sessions have become busy in the meantime.
        const closedRec = endFlow(ctx, rec, 'quit-failed', { nowMs: now(), reason: rec.reason }, isRunning);
        rec = closedRec;
        return {
          result: 'quit-failed',
          step: 'quit',
          target: rec.target,
          reason: rec.reason || qReason,
          quitDetail: quitDetail,
          journal: rec,
        };
      }
    }
    rec = _journal.advance(ctx, rec.id, 'quit', {
      status: 'done',
      nextStep: 'swap',
      nowMs: now(),
    });
    await hook('quit');
  }

  // 5. swap (never apply while Desktop is running)
  if (!stepDone(rec, 'swap')) {
    if (isRunning()) {
      // Opened again after the quit: what works in it now was not there when the turn edge was decided.
      const again = await guarded({}, async function () {
        if (!(await cutAgents())) return NOT_ASKED;
        return await quit();
      });
      if (again.answer !== 'go') return await heldBack(again);
      if (again.value === NOT_ASKED) return await heldBack(NOT_ASKED);
      const retryQuitRes = again.value;
      const closedNow =
        retryQuitRes && typeof retryQuitRes === 'object' && typeof retryQuitRes.result === 'string'
          ? !isRunning()
          : await pollUntil(
              function () {
                return !isRunning();
              },
              waitMs,
              pollMs,
            );
      if (!closedNow) {
        const busyAtSwap = await countBusyDesktopSessions(ctx, sessionsFn, opts);
        const quitDetail = buildQuitDetail(ctx, opts, retryQuitRes, false, null, busyAtSwap);
        const qReason = 'Desktop running before swap [' + formatQuitDetailFields(quitDetail) + ']';
        return {
          result: 'quit-failed',
          step: 'quit',
          target: rec.target,
          reason: qReason,
          quitDetail: quitDetail,
          journal: rec,
        };
      }
    }
    const put = await guarded({ closed: true }, async function () {
      try {
        return await apply(ctx, rec.target);
      } catch (e) {
        return { ok: false, reason: (e && e.message) || String(e) };
      }
    });
    if (put.answer !== 'go') return await heldBack(put);
    const applyRes = put.value;
    if (applyRes && applyRes.aside) _journal.addAside(ctx, rec.id, applyRes.aside);
    if (applyRes && applyRes.ok === false) {
      await open();
      const failReason = applyRes.reason || 'apply failed';
      // The caller reports a login that could not be saved, once per target (desktoprestart.refuseUnsaved).
      const told = applyRes.outgoingUnsaved && opts.reportsUnsaved;
      const out = await closeFlow(
        'apply-failed',
        failReason,
        told ? null : 'Desktop switch to ' + rec.target + ' failed: ' + failReason,
        told ? { ledger: false } : null,
      );
      return applyRes.outgoingUnsaved ? Object.assign(out, { outgoingUnsaved: true }) : out;
    }
    // Claude is closed now: apply the session field merge (titles, sticky archive) that prepare had to
    // leave out while the app owned its records. Best effort.
    if (!isRunning()) {
      try {
        await mergeFields(ctx, { target: rec.target, fieldMerge: true });
      } catch {
        /* sharing sessions never fails a switch */
      }
    }
    rec = _journal.advance(ctx, rec.id, 'swap', {
      status: 'done',
      put: putNow(),
      nextStep: 'open',
      nowMs: now(),
    });
    await hook('swap');
  }

  // 6. open
  // A flow taken up after a crash: the app was opened when its record says so. The moment is written before the app
  // is opened: a refusal is looked for from there on, and it can come before the app is seen running.
  const opening = (rec.steps && rec.steps.open) || {};
  let openedAt = opening.startedAt || opening.at || Date.now() - 60000;
  if (!stepDone(rec, 'open')) {
    if (!opening.startedAt || !isRunning()) openedAt = Date.now();
    rec = _journal.advance(ctx, rec.id, 'open', { status: 'started', startedAt: openedAt, nowMs: now() });
    await open();
    const opened = await pollUntil(
      function () {
        return !!isRunning();
      },
      openWaitMs,
      pollMs,
    );
    if (!opened) {
      rec = _journal.advance(ctx, rec.id, 'open', {
        status: 'failed',
        startedAt: openedAt,
        nextStep: 'open',
        nowMs: now(),
        at: openedAt,
        reason: 'Claude Desktop did not reopen',
      });
      return closeFlow(
        'open-failed',
        'Claude Desktop did not reopen after swap',
        'Desktop switch to ' + rec.target + ' swapped login, but Claude Desktop did not reopen.',
      );
    }
    rec = _journal.advance(ctx, rec.id, 'open', {
      status: 'done',
      startedAt: openedAt,
      nextStep: 'verify',
      nowMs: now(),
      at: openedAt, // now() can be the start of this pass, long before the app was opened
    });
    await hook('open');
  }

  // 7. verify (and rollback on mismatch)
  if (!stepDone(rec, 'verify')) {
    // The files are in place, but claude.ai may refuse the saved sign-in: then the app shows its sign-in screen.
    if (typeof opts.signedIn === 'function') _journal.watching(ctx, rec.id, WATCH_HOLD_MS);
    // Looking at the open app takes most of a minute: other commands need not wait for that.
    hold.release();
    const accepted =
      typeof opts.signedIn === 'function' ? await opts.signedIn(ctx, { since: openedAt, target: rec.target }) : null;
    const ended = endedElsewhere();
    if (ended) return ended;
    const moved = movedByHand();
    if (moved) return closeFlow('stopped', moved);
    const instead = accepted === false ? await overtaken() : null;
    if (instead) return instead;
    if (accepted === false)
      return closeFlow(
        'sign-in-needed',
        'claude.ai refused the saved desktop sign-in of ' + rec.target,
        'Claude opened on its sign-in screen: the saved sign-in of ' +
          rec.target +
          ' is no longer accepted. Sign in once.',
      );
    if (typeof opts.signedIn === 'function') _journal.watching(ctx, rec.id, WATCH_HOLD_MS);
    let rawDet = null;
    try {
      rawDet = await detectRaw(ctx);
    } catch {
      rawDet = null;
    }
    const det = normalizeDetect(rawDet, ctx, opts.profileForOrg);
    const unknown = det.fallback || det.shared || (!det.org && !det.profile);
    // The lock was free all the time: what the app shows can be the work of another switch, which gives its own answer.
    const other = unknown || det.profile !== rec.target ? await overtaken() : endedElsewhere();
    if (other) return other;
    if (unknown) {
      return closeFlow(
        'unverified',
        det.fallback || det.shared
          ? det.exact || !det.fallback
            ? 'could not verify Desktop account after open (its login fits several saved accounts)'
            : 'could not verify Desktop account after open (only allowlist fallback available)'
          : 'could not verify Desktop account after open',
        'Desktop restarted for ' + rec.target + ', but active account could not be verified.',
      );
    }
    const staleOrg = !!(
      !det.exact &&
      rec.previousOrg &&
      rec.previous &&
      rec.previous !== rec.target &&
      det.org === rec.previousOrg
    );
    const verified = det.profile === rec.target && !staleOrg;

    if (!verified) {
      // Wrong org: roll back (quit -> apply previous while closed -> open), under the lock like the switch itself
      const out = await lockOut();
      if (out) return out;
      // Claude is open, maybe for many passes: who works in it now gets the same bounded wait as before the first quit.
      const waitStart = typeof rec.restoreWaitStartedAt === 'number' ? rec.restoreWaitStartedAt : now();
      const waitForTurns = function (why) {
        rec = _journal.advance(ctx, rec.id, 'verify', {
          status: 'waiting',
          nextStep: 'verify',
          nowMs: now(),
          restoreWaitStartedAt: waitStart,
          reason: why,
        });
        return { result: 'deferred', step: 'verify', target: rec.target, reason: why, journal: rec };
      };
      // With --force-after nobody was asked about these sessions: the way back does not cut them and does not wait.
      const working = isRunning() ? await _guard.turnsNow(ctx, turns) : null;
      if (working && working.count > 0 && rec.previous && !opts.force) {
        const k2 = await decideFn('K2', {
          busyCount: working.count,
          elapsedMs: Math.max(0, now() - waitStart),
          turnWaitMs: Math.max(0, turnWaitSeconds) * 1000,
          target: rec.previous,
        });
        if (k2.choice === 'wait' || opts.onlyIdle)
          return waitForTurns(
            'wrong account after open; the way back waits at the turn edge (' + working.count + ' busy session(s))',
          );
      }
      const rb = await rollbackToPrevious(ctx, rec, {
        seen: working,
        sessions: sessionsFn,
        isIgnoredSession: opts.isIgnoredSession,
        pidAlive: opts.pidAlive,
        isRunning: isRunning,
        quit: quit,
        open: open,
        apply: apply,
        detect: detectRaw,
        profileForOrg: opts.profileForOrg,
        waitMs: waitMs,
        openWaitMs: openWaitMs,
        pollMs: pollMs,
        force: opts.force,
        working: readWorking,
      });
      if (!rb.ok) {
        if (rb.code === 'stop') return closeFlow('stopped', rb.reason);
        if (rb.code === 'ask') return waitForTurns(rb.reason);
        if (rb.code === 'agents-working') {
          return closeFlow(
            'stopped',
            'wrong account after open; ' + rb.reason,
            'Desktop switch to ' + rec.target + ' landed on wrong account; ' + rb.reason + ' (stopped).',
          );
        }
        if (rb.code === 'no-previous') {
          return closeFlow(
            'stopped',
            'wrong account after open and no previous profile to restore',
            'Desktop switch to ' + rec.target + ' landed on wrong account; rollback impossible (stopped).',
          );
        }
        if (rb.code === 'quit-failed') {
          return closeFlow(
            'stopped',
            'rollback failed: Desktop did not quit',
            'Desktop switch to ' + rec.target + ' failed verification and rollback could not quit Desktop (stopped).',
          );
        }
        if (rb.code === 'apply-failed') {
          return closeFlow(
            'stopped',
            rb.reason,
            'Desktop switch to ' + rec.target + ' failed verification and rollback failed: ' + rb.reason + '.',
          );
        }
        return closeFlow(
          'stopped',
          'rollback verification failed',
          'Desktop switch to ' + rec.target + ' failed verification; rollback account unconfirmed (stopped).',
        );
      }
      return closeFlow(
        'rolled-back',
        'verified wrong account after open; rolled back to ' + rb.restored + (rb.reopened ? '' : '; ' + NOT_REOPENED),
        'Desktop switch to ' +
          rec.target +
          ' landed on wrong account; rolled back to ' +
          rb.restored +
          (rb.reopened ? '.' : ', but ' + NOT_REOPENED + '.'),
      );
    }

    if (opts.ui && typeof opts.ui.checkLoginScreen === 'function') {
      const loginState = await opts.ui.checkLoginScreen(ctx);
      if (loginState && (loginState.isLoginScreen || loginState.hasSecureField || loginState.isChallenge)) {
        const k4Login = await decideFn('K4', loginState);
        rec = _journal.advance(ctx, rec.id, 'verify', {
          status: 'waiting',
          nextStep: 'verify',
          nowMs: now(),
          decisions: { K4_verify: k4Login },
        });
        if (k4Login.choice === 'needs-person') {
          return closeFlow(
            'stopped',
            'login verification requires human action',
            'Desktop switch to ' + rec.target + ' paused at sign-in challenge (human needed).',
          );
        }
      }
    }

    rec = _journal.advance(ctx, rec.id, 'verify', {
      status: 'done',
      nextStep: 'resume',
      nowMs: now(),
    });
    await hook('verify');
  }

  // 8. resume
  if (!stepDone(rec, 'resume')) {
    let resumeRes = null;
    if (typeof opts.resume === 'function') {
      const res = await opts.resume(ctx, rec.sessions || []);
      resumeRes = res || null;
      if (res && Array.isArray(res.failed) && res.failed.length && !res.notified) {
        const msg =
          typeof res.noticeMessage === 'string' && res.noticeMessage
            ? res.noticeMessage
            : 'Desktop switched to ' +
              rec.target +
              '; failed to resume ' +
              res.failed.length +
              ' session(s): ' +
              res.failed
                .map(function (f) {
                  return (f && (f.title || f.sessionId)) || 'untitled';
                })
                .join(', ') +
              '.';
        await sendNotice(msg);
      }
      rec = _journal.advance(ctx, rec.id, 'resume', {
        status: 'done',
        nextStep: 'close',
        nowMs: now(),
      });
    } else {
      rec = _journal.advance(ctx, rec.id, 'resume', {
        status: 'skipped',
        nextStep: 'close',
        nowMs: now(),
      });
    }
    // Wake the owners: sessions through the resume path above, every owner that waited or was cut with
    // a notice. Each wake is one switch.verify event.
    if (gate) {
      try {
        gate.wake(
          ctx,
          { tool: 'claude-desktop', surface: 'desktop', account: rec.target },
          (rec.gate && rec.gate.owners) || [],
          { resumed: resumeRes || {}, nowMs: now() },
        );
      } catch {
        /* waking is best effort: the switch itself is done */
      }
    }
    await hook('resume');
  }

  // 9. close
  if (!stepDone(rec, 'close')) {
    rec = _journal.advance(ctx, rec.id, 'close', {
      status: 'done',
      nextStep: 'close',
      nowMs: now(),
    });
    await hook('close');
  }
  return closeFlow('completed', 'switched to ' + rec.target);
}

const NOT_REOPENED = 'Claude Desktop did not reopen';

// The way back cut these too: the end of the flow writes them down with the others.
function addCut(ctx, id, working) {
  const rec = _journal.read(ctx, id);
  if (!rec) return;
  const before = rec.busySessions || [];
  const more = working.ids.filter(function (s) {
    return before.indexOf(s) === -1;
  });
  _journal.advance(ctx, id, 'verify', {
    status: 'waiting',
    nextStep: 'verify',
    busySessions: before.concat(more),
    busySkipped: (rec.busySkipped || 0) + working.skipped,
  });
}

/**
 * Restore the previous Desktop login stored in a flow journal: quit if running,
 * apply previous profile while closed, reopen, and verify the restored login.
 * opts.seen / opts.cut: which sessions in a turn may be cut for it (desktopguard.look). When the guard does not say go,
 * nothing more is changed: code 'stop' (`chosen`: the account a person chose since the flow began) or 'ask'. The same for
 * a session that a person wants to keep, or that was not in the question of --force-after: code 'agents-working'.
 */
async function rollbackToPrevious(ctx, rec, opts) {
  opts = opts || {};
  const prev = rec && rec.previous;
  if (!prev) {
    return { ok: false, code: 'no-previous', reason: 'no previous profile to restore' };
  }
  const isRunning =
    typeof opts.isRunning === 'function'
      ? opts.isRunning
      : function () {
          return false;
        };
  const quit = typeof opts.quit === 'function' ? opts.quit : function () {};
  const open = typeof opts.open === 'function' ? opts.open : function () {};
  const apply = applyOf(opts);
  const detectRaw =
    typeof opts.detect === 'function'
      ? opts.detect
      : function (c) {
          return defaultDetect(c);
        };
  const waitMs = opts.waitMs !== undefined ? opts.waitMs : 20000;
  const openWaitMs = opts.openWaitMs !== undefined ? opts.openWaitMs : 15000;
  const pollMs = opts.pollMs !== undefined ? opts.pollMs : 500;

  const guarded = function (o, act) {
    // After the flow began, not in the same moment: the choice the flow was made for is no newer one.
    const base = { target: prev, since: rec.createdAt + 1, isRunning: isRunning };
    return _guard.guarded(ctx, Object.assign(base, o), act);
  };
  const heldBack = function (g) {
    return { ok: false, code: g.answer, reason: g.reason, chosen: g.chosen || null };
  };

  if (isRunning()) {
    const who = { sessions: opts.sessions, isIgnored: opts.isIgnoredSession, pidAlive: opts.pidAlive };
    // Claude was opened again: a session that works now was not in the question.
    const read = opts.working || (async () => _guard.readDefaultSessions(ctx).filter(_forceafter.inTurn));
    const shut = await guarded(Object.assign(who, { seen: opts.seen, cut: opts.cut === true }), async function () {
      const r = await _forceafter.cut(ctx, opts.force, rec, read);
      if (r.again) return 'agents-working';
      await quit();
      return 'quit';
    });
    if (shut.answer !== 'go') return heldBack(shut);
    if (shut.value === 'agents-working')
      return {
        ok: false,
        code: 'agents-working',
        reason: 'not rolled back to ' + prev + ', because a Claude session is working and may not be cut',
      };
    const rbClosed = await pollUntil(
      function () {
        return !isRunning();
      },
      waitMs,
      pollMs,
    );
    if (!rbClosed) {
      return { ok: false, code: 'quit-failed', reason: 'rollback failed: Desktop did not quit' };
    }
    if (shut.working.count) addCut(ctx, rec.id, shut.working);
  }

  const put = await guarded({ closed: true }, async function () {
    try {
      return await apply(ctx, prev, { rollback: true });
    } catch (e) {
      return { ok: false, reason: (e && e.message) || String(e) };
    }
  });
  if (put.answer !== 'go') return heldBack(put);
  const rbApply = put.value;
  const aside = (rbApply && rbApply.aside) || null; // every answer from here on names it: it may be the only copy
  if (aside && rec.id) _journal.addAside(ctx, rec.id, aside);
  await open();
  const reopened = await pollUntil(
    function () {
      return !!isRunning();
    },
    openWaitMs,
    pollMs,
  );
  if (rbApply && rbApply.ok === false) {
    return { ok: false, code: 'apply-failed', reason: rbApply.reason || 'rollback apply failed', aside: aside };
  }
  let rawRbDet = null;
  try {
    rawRbDet = await detectRaw(ctx);
  } catch {
    rawRbDet = null;
  }
  const rbDet = normalizeDetect(rawRbDet, ctx, opts.profileForOrg);
  const rbOk =
    !rbDet.fallback &&
    !rbDet.shared &&
    ((rbDet.profile && rbDet.profile === prev) ||
      (!rbDet.profile && !rbDet.exact && rec.previousOrg && rbDet.org === rec.previousOrg));
  if (!rbOk) {
    return { ok: false, code: 'verify-failed', reason: 'rollback verification failed', aside: aside };
  }
  return { ok: true, restored: prev, detected: rbDet, reopened: !!reopened, aside: aside };
}

/**
 * Abort any open desktop agent flow: if the credential swap has begun or finished,
 * restore the previous login via rollbackToPrevious before closing the journal as aborted.
 */
async function abortFlow(ctx, opts) {
  opts = opts || {};
  const hold = lockHolder(ctx, opts);
  const flow = _journal.listOpen(ctx)[0];
  if (flow && !(await hold.take()))
    return {
      ok: false,
      open: true,
      aborted: false,
      restored: null,
      journal: flow,
      reason: LOCK_BUSY + '; nothing was changed, try again in a moment',
    };
  try {
    // The flow that was meant may have ended while this waited for the lock; one that began since is not stopped for it.
    const now = _journal.listOpen(ctx)[0];
    if (flow && now && now.id !== flow.id)
      return {
        ok: false,
        open: true,
        aborted: false,
        restored: null,
        journal: now,
        reason:
          'the switch to ' + flow.target + ' ended while this waited; the one to ' + now.target + ' was left alone',
      };
    return await abortOpen(ctx, opts);
  } finally {
    hold.release();
  }
}

async function abortOpen(ctx, opts) {
  const isRunning =
    typeof opts.isRunning === 'function'
      ? opts.isRunning
      : function () {
          return true; // unknown: no session is said to be cut
        };
  const now =
    typeof opts.now === 'function'
      ? opts.now
      : function () {
          return Date.now();
        };
  const openList = _journal.listOpen(ctx);
  if (!openList.length) {
    return {
      ok: true,
      open: false,
      aborted: false,
      restored: null,
      journal: null,
      reason: 'no open desktop agent flow',
    };
  }
  const rec = openList[0];
  const postSwapSteps = ['open', 'verify', 'resume', 'close'];
  const swapped = stepDone(rec, 'swap') || postSwapSteps.indexOf(rec.step) !== -1;
  const atSwap = swapped || rec.step === 'swap';
  const needsRestore = Boolean(rec.previous && atSwap);
  let notReopened = false;
  const asides = () => _journal.asidesOf(ctx, _journal.read(ctx, rec.id));
  let kept = null; // the account a person chose since the flow began: it stays, only the flow ends
  if (needsRestore) {
    const rb = await rollbackToPrevious(ctx, rec, opts);
    notReopened = !!rb.ok && !rb.reopened;
    kept = rb.code === 'stop' ? rb.chosen : null;
    if (!rb.ok && !kept) {
      return {
        ok: false,
        open: true,
        aborted: false,
        restored: null,
        journal: _journal.read(ctx, rec.id) || rec,
        reason: rb.reason + _desktoprestart.keptNote(asides()),
        asides: asides(),
        inTurn: rb.code === 'ask',
      };
    }
  }
  let reason = 'aborted before swap';
  if (kept) reason = 'aborted; ' + kept + ' stays: a person chose it for the desktop meanwhile';
  else if (needsRestore) reason = 'aborted; restored ' + rec.previous + (notReopened ? '; ' + NOT_REOPENED : '');
  else if (atSwap)
    reason =
      'aborted ' +
      (swapped ? 'after' : 'at') +
      ' the swap; the account before it is not known, so nothing was put back';
  reason += _desktoprestart.keptNote(asides());
  const closed = endFlow(ctx, rec, 'aborted', { nowMs: now(), reason: reason }, isRunning);
  return {
    ok: true,
    open: true,
    aborted: true,
    restored: needsRestore && !kept ? rec.previous : null,
    kept: kept,
    notPutBack: atSwap && !needsRestore,
    asides: asides(),
    journal: closed,
    reason: reason,
  };
}

export { readDefaultSessions } from '../desktopguard.js';
export {
  STEPS,
  LOCK_USE,
  LOCK_BUSY,
  endFlow,
  QUIT_RETRY_MS,
  runTick,
  checkCooldown,
  defaultDetect,
  rollbackToPrevious,
  abortFlow,
  formatQuitDetailFields,
};
