import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { roomThere, makeCtx, assertPrivateMode } from './helpers.js';
import * as config from '../src/config.js';
import * as log from '../src/log.js';
import * as journal from '../src/kfagent/journal.js';
import * as rules from '../src/kfagent/rules.js';
import * as desktopflow from '../src/kfagent/desktopflow.js';

function withTempCtx(fn, overrides) {
  const ctx = makeCtx(overrides);
  return Promise.resolve()
    .then(function () {
      return fn(ctx);
    })
    .finally(function () {
      fs.rmSync(ctx.home, { recursive: true, force: true });
    });
}

function makeFakeApp(opts) {
  opts = opts || {};
  let running = opts.running !== false;
  let clock = opts.nowMs !== undefined ? opts.nowMs : 1800000000000;
  let currentOrg = opts.initialOrg !== undefined ? opts.initialOrg : 'org-alpha';
  let currentProfile = opts.initialProfile !== undefined ? opts.initialProfile : 'alpha';
  const calls = {
    consolidate: 0,
    notice: 0,
    quit: 0,
    apply: 0,
    open: 0,
    detect: 0,
    resume: 0,
  };
  const applyTargets = [];
  const notifications = [];
  const sessions = opts.sessions || [];

  const deps = {
    target: opts.target || 'beta',
    now: function () {
      return clock;
    },
    isRunning: function () {
      return running;
    },
    hasProfile: function (_ctx, target) {
      return opts.hasProfile ? opts.hasProfile(target) : target !== 'missing';
    },
    consolidate: function () {
      calls.consolidate++;
      return { ok: true, merged: 1 };
    },
    sessions: function () {
      return typeof sessions === 'function' ? sessions(clock) : sessions;
    },
    quit: function () {
      calls.quit++;
      if (opts.quitFn) {
        running = !!opts.quitFn(calls.quit, running);
      } else if (opts.quitWorks !== false) {
        running = false;
      }
    },
    open: function () {
      calls.open++;
      running = opts.openFn ? !!opts.openFn(calls.open) : true;
    },
    apply: function (_ctx, target) {
      calls.apply++;
      applyTargets.push(target + ':' + (running ? 'RUNNING' : 'closed'));
      if (opts.applyFn) {
        const r = opts.applyFn(target, running, calls.apply);
        if (r && r.ok !== false) {
          currentOrg = 'org-' + target;
          currentProfile = target;
        }
        return r;
      }
      currentOrg = 'org-' + target;
      currentProfile = target;
      return { ok: true };
    },
    detect: function () {
      calls.detect++;
      if (opts.detectFn) return opts.detectFn(calls.detect, currentOrg, currentProfile);
      return { org: currentOrg, profile: currentProfile };
    },
    notify: async function (_event, msg) {
      notifications.push(msg);
    },
    waitMs: 20,
    pollMs: 5,
    openWaitMs: 20,
  };

  if (opts.notice) {
    deps.notice = function (ctxArg, info) {
      calls.notice++;
      return opts.notice(ctxArg, info);
    };
  }
  if (opts.resume) {
    deps.resume = function (ctxArg, list) {
      calls.resume++;
      return opts.resume(ctxArg, list);
    };
  }
  if (opts.ui) {
    deps.ui = opts.ui;
  }

  return {
    deps: deps,
    calls: calls,
    applyTargets: applyTargets,
    notifications: notifications,
    setClock: function (ms) {
      clock = ms;
    },
    getRunning: function () {
      return running;
    },
  };
}

// ---- Journal tests ----------------------------------------------------------

test('journal: open, read, advance, close, listOpen/listAll, 0600 mode, and single-flow lock', async function () {
  await withTempCtx(async function (ctx) {
    const t0 = 1800000000000;
    const j1 = journal.open(ctx, { target: 'beta', nowMs: t0 });
    assert.ok(j1.id);
    assert.strictEqual(j1.status, 'open');
    assert.strictEqual(j1.step, 'prepare');
    assert.strictEqual(j1.target, 'beta');

    const fp = path.join(ctx.configDir, 'agent', 'desktop', j1.id + '.json');
    assert.ok(fs.existsSync(fp));
    assertPrivateMode(fp);

    assert.strictEqual(journal.listOpen(ctx).length, 1);
    assert.strictEqual(journal.read(ctx, j1.id).target, 'beta');

    assert.throws(function () {
      journal.open(ctx, { target: 'gamma', nowMs: t0 + 1000 });
    }, /already open/);

    const adv = journal.advance(ctx, j1.id, 'prepare', {
      status: 'done',
      nextStep: 'notice',
      nowMs: t0 + 2000,
      previous: 'alpha',
      previousOrg: 'org-alpha',
    });
    assert.strictEqual(adv.step, 'notice');
    assert.strictEqual(adv.steps.prepare.status, 'done');
    assert.strictEqual(adv.previous, 'alpha');

    const closed = journal.close(ctx, j1.id, 'completed', { nowMs: t0 + 5000 });
    assert.strictEqual(closed.status, 'closed');
    assert.strictEqual(closed.result, 'completed');
    assert.strictEqual(journal.listOpen(ctx).length, 0);
    assert.strictEqual(journal.listAll(ctx).length, 1);
  });
});

test('journal: a step that still waits leaves one log line in 10 minutes, or per reason (FAB-4800)', async function () {
  await withTempCtx(async function (ctx) {
    log.init(ctx.configDir, false);
    try {
      const t0 = 1800000000000;
      const j = journal.open(ctx, { target: 'beta', nowMs: t0 });
      const waits = (sec, reason) =>
        journal.advance(ctx, j.id, 'turn_edge', { status: 'waiting', nowMs: t0 + sec * 1000, reason: reason });
      const count = () =>
        fs
          .readFileSync(path.join(ctx.configDir, 'logs', 'keyflip.log'), 'utf8')
          .split('\n')
          .filter((l) => /turn_edge waiting/.test(l)).length;
      waits(0, 'one busy');
      for (let sec = 2; sec < 600; sec += 60) waits(sec, 'one busy');
      assert.strictEqual(count(), 1);
      waits(600, 'one busy');
      assert.strictEqual(count(), 2);
      waits(602, 'two busy');
      waits(604, 'two busy');
      assert.strictEqual(count(), 3);
      assert.strictEqual(journal.read(ctx, j.id).updatedAt, t0 + 604 * 1000, 'the record itself moves every time');
    } finally {
      log.init(null, false);
    }
  });
});

test('the journal holds the moment the app was opened, and a flow taken up later uses it (FAB-4800)', async function () {
  await withTempCtx(async function (ctx) {
    const app = makeFakeApp({ nowMs: Date.now() - 3600 * 1000 }); // this pass began long before the app is opened
    let before = null;
    let after = null;
    const open = app.deps.open;
    app.deps.open = function () {
      before = Date.now();
      open();
    };
    const crash = Object.assign({}, app.deps, {
      afterStep: function (step) {
        if (step !== 'open') return;
        after = Date.now();
        throw new Error('made-up crash');
      },
    });
    await assert.rejects(desktopflow.runTick(ctx, crash), /made-up crash/);
    const at = journal.listOpen(ctx)[0].steps.open.at;
    assert.ok(at <= before && before - at < 1000 && before <= after, 'written ' + (before - at) + ' ms before open()');

    // Another process finishes the flow: it looks at the app's log from that moment on.
    const since = [];
    const later = Object.assign({}, app.deps, {
      signedIn: async function (_c, o) {
        since.push(o.since);
        return true;
      },
    });
    assert.strictEqual((await desktopflow.runTick(ctx, later)).result, 'completed');
    assert.deepStrictEqual(since, [at]);
    assert.strictEqual(app.calls.open, 1, 'not opened again');
  });
});

// ---- Rules tests ------------------------------------------------------------

test('rules: K1-K4 rule answers, fallback when judge.js absent/throws, and shadow mode', async function () {
  await withTempCtx(async function (ctx) {
    // K1: soonest resetsAt among available, tie-break by headroom, unknown resetsAt last
    const k1 = rules.ruleFor('K1', {
      candidates: [
        { name: 'later', available: true, resetsAt: '2026-12-06T10:00:00Z', headroom: 80 },
        { name: 'sooner-low', available: true, resetsAt: '2026-12-04T10:00:00Z', headroom: 20 },
        { name: 'sooner-high', available: true, resetsAt: '2026-12-04T10:00:00Z', headroom: 50 },
        { name: 'unknown-reset', available: true, headroom: 99 },
        { name: 'exhausted', available: false, resetsAt: '2026-12-03T10:00:00Z', headroom: 100 },
      ],
    });
    assert.strictEqual(k1, 'sooner-high');

    // K2: wait while busy and under turnWaitMs, now when idle or elapsed >= turnWaitMs
    assert.strictEqual(rules.ruleFor('K2', { busyCount: 2, elapsedMs: 1000, turnWaitMs: 600000 }), 'wait');
    assert.strictEqual(rules.ruleFor('K2', { busyCount: 2, elapsedMs: 600000, turnWaitMs: 600000 }), 'now');
    assert.strictEqual(rules.ruleFor('K2', { busyCount: 0, elapsedMs: 0, turnWaitMs: 600000 }), 'now');

    // K3: anomaly detection
    assert.strictEqual(rules.ruleFor('K3', { pct: 105 }), 'anomaly');
    assert.strictEqual(rules.ruleFor('K3', { pct: 20, prevPct: 60, resetOccurred: false }), 'anomaly');
    assert.strictEqual(
      rules.ruleFor('K3', {
        pct: 40,
        prevPct: 35,
        prevResetsAt: '2026-12-04T10:00:00Z',
        resetsAt: '2026-12-04T12:00:00Z',
        resetOccurred: false,
      }),
      'anomaly',
    );
    assert.strictEqual(rules.ruleFor('K3', { pct: 45, prevPct: 40, resetOccurred: false }), 'normal');

    // K4: hard boundaries & safe quit confirm
    assert.strictEqual(rules.ruleFor('K4', { context: 'quit', buttons: ['Cancel', 'Quit Anyway'] }), 'safe-confirm');
    assert.strictEqual(rules.ruleFor('K4', { hasSecureField: true, buttons: ['Quit'] }), 'needs-person');
    assert.strictEqual(rules.ruleFor('K4', { title: 'Verify it’s you', isChallenge: true }), 'needs-person');
    assert.strictEqual(rules.ruleFor('K4', { isLoginScreen: true, hasSsoOption: true }), 'sso');

    // decide() with agent.decisionModel set and absent ./judge.js falls back cleanly to rule
    config.set(ctx, 'agent.decisionModel', 'qwen2.5:0.5b');
    const absentRes = await rules.decide('K2', { busyCount: 1, elapsedMs: 100, turnWaitMs: 600000 }, { ctx: ctx });
    assert.strictEqual(absentRes.choice, 'wait');
    assert.strictEqual(absentRes.rule, 'wait');
    assert.strictEqual(absentRes.source, 'rule');

    // decide() when loadJudge throws still returns rule answer
    const throwRes = await rules.decide(
      'K2',
      { busyCount: 1, elapsedMs: 100, turnWaitMs: 600000 },
      {
        ctx: ctx,
        loadJudge: async function () {
          throw new Error('gateway down');
        },
      },
    );
    assert.strictEqual(throwRes.choice, 'wait');
    assert.strictEqual(throwRes.source, 'rule');

    // shadow mode (default true): records model answer, never overrides rule decision
    const shadowRes = await rules.decide(
      'K2',
      { busyCount: 1, elapsedMs: 100, turnWaitMs: 600000 },
      {
        ctx: ctx,
        loadJudge: async function () {
          return {
            judge: async function () {
              return 'now';
            },
          };
        },
      },
    );
    assert.strictEqual(shadowRes.shadow, true);
    assert.strictEqual(shadowRes.model, 'now');
    assert.strictEqual(shadowRes.choice, 'wait');
    assert.strictEqual(shadowRes.source, 'rule');

    // non-shadow mode cannot override K4 hard boundary
    config.set(ctx, 'agent.shadow', false);
    const boundaryRes = await rules.decide(
      'K4',
      { hasSecureField: true, buttons: ['Quit'] },
      {
        ctx: ctx,
        loadJudge: async function () {
          return {
            judge: async function () {
              return 'safe-confirm';
            },
          };
        },
      },
    );
    assert.strictEqual(boundaryRes.choice, 'needs-person');
  });
});

// ---- K1: turn wait is bounded -----------------------------------------------

test('turn wait is bounded', async function () {
  await withTempCtx(async function (ctx) {
    config.set(ctx, 'desktop.turnWaitSeconds', 600);
    const t0 = 1800000000000;
    const fake = makeFakeApp({
      nowMs: t0,
      sessions: [{ sessionId: 's1', cliSessionId: 'c1', pid: 4242, entrypoint: 'claude-desktop', status: 'busy' }],
      notice: function () {},
      resume: function () {
        return { ok: true, resumed: ['s1'], failed: [] };
      },
    });

    const r1 = await desktopflow.runTick(ctx, fake.deps);
    assert.strictEqual(r1.result, 'deferred');
    assert.strictEqual(r1.step, 'turn_edge');
    assert.strictEqual(fake.calls.quit, 0);

    fake.setClock(t0 + 300 * 1000);
    const r2 = await desktopflow.runTick(ctx, fake.deps);
    assert.strictEqual(r2.result, 'deferred');
    assert.strictEqual(fake.calls.quit, 0);

    fake.setClock(t0 + 600 * 1000);
    const r3 = await desktopflow.runTick(ctx, fake.deps);
    assert.strictEqual(r3.result, 'completed');
    assert.strictEqual(fake.calls.quit, 1);
    assert.deepStrictEqual(fake.applyTargets, ['beta:closed']);
    assert.strictEqual(fake.calls.open, 1);
  });
});

// ---- K2: resume at each step ------------------------------------------------

test('resume at each step', async function () {
  const steps = desktopflow.STEPS;
  assert.deepStrictEqual(steps, [
    'prepare',
    'notice',
    'turn_edge',
    'quit',
    'swap',
    'open',
    'verify',
    'resume',
    'close',
  ]);

  for (let i = 0; i < steps.length; i++) {
    const killStep = steps[i];
    await withTempCtx(async function (ctx) {
      const fake = makeFakeApp({
        sessions: [{ sessionId: 's1', cliSessionId: 'c1', pid: 1111, entrypoint: 'claude-desktop', status: 'idle' }],
        notice: function () {},
        resume: function () {
          return { ok: true, resumed: ['s1'], failed: [] };
        },
      });

      let threw = false;
      try {
        await desktopflow.runTick(
          ctx,
          Object.assign({}, fake.deps, {
            afterStep: function (stepName) {
              if (stepName === killStep) {
                throw new Error('simulated crash after ' + stepName);
              }
            },
          }),
        );
      } catch (e) {
        threw = /simulated crash after/.test(e.message);
      }
      assert.strictEqual(threw, true, 'expected crash after ' + killStep);

      const allAfterCrash = journal.listAll(ctx);
      assert.strictEqual(allAfterCrash.length, 1);
      assert.strictEqual(
        allAfterCrash[0].steps[killStep].status,
        'done',
        'step ' + killStep + ' must be recorded done before crash',
      );

      // Next tick resumes cleanly without re-running completed steps
      const resumed = await desktopflow.runTick(ctx, fake.deps);
      assert.strictEqual(resumed.result, 'completed', 'resume after ' + killStep);
      assert.strictEqual(journal.listOpen(ctx).length, 0);

      assert.strictEqual(fake.calls.consolidate, 1, 'consolidate ran once for ' + killStep);
      assert.strictEqual(fake.calls.notice, 1, 'notice ran once for ' + killStep);
      assert.strictEqual(fake.calls.quit, 1, 'quit ran once for ' + killStep);
      assert.strictEqual(fake.calls.apply, 1, 'apply ran once for ' + killStep);
      assert.strictEqual(fake.calls.open, 1, 'open ran once for ' + killStep);
      assert.strictEqual(fake.calls.resume, 1, 'resume ran once for ' + killStep);
      assert.strictEqual(fake.calls.detect, 2, 'detect ran pre-swap + verify for ' + killStep);
    });
  }
});

// ---- K3: wrong org rolls back, failed rollback stops & cooldown blocks ------

test('wrong org rolls back', async function () {
  // Sub-case A: wrong org -> rollback succeeds, single notification
  await withTempCtx(async function (ctx) {
    let detectCount = 0;
    const fake = makeFakeApp({
      initialOrg: 'org-alpha',
      initialProfile: 'alpha',
      target: 'beta',
      detectFn: function () {
        detectCount++;
        if (detectCount === 1) return { org: 'org-alpha', profile: 'alpha' }; // prepare
        if (detectCount === 2) return { org: 'org-gamma', profile: 'gamma' }; // verify -> mismatch!
        return { org: 'org-alpha', profile: 'alpha' }; // post-rollback verify
      },
    });

    const r = await desktopflow.runTick(ctx, fake.deps);
    assert.strictEqual(r.result, 'rolled-back');
    assert.strictEqual(fake.notifications.length, 1, 'exactly one notification on rollback');
    assert.deepStrictEqual(fake.applyTargets, ['beta:closed', 'alpha:closed']);
    assert.strictEqual(fake.calls.quit, 2);
    assert.strictEqual(fake.calls.open, 2);
  });

  // Sub-case B: wrong org -> rollback apply fails -> stopped + minSwitchIntervalHours blocks retry
  await withTempCtx(async function (ctx) {
    config.set(ctx, 'desktop.minSwitchIntervalHours', 12);
    const t0 = 1800000000000;
    let detectCount = 0;
    const fake = makeFakeApp({
      nowMs: t0,
      initialOrg: 'org-alpha',
      initialProfile: 'alpha',
      target: 'beta',
      detectFn: function () {
        detectCount++;
        if (detectCount === 1) return { org: 'org-alpha', profile: 'alpha' };
        return { org: 'org-gamma', profile: 'gamma' };
      },
      applyFn: function (target) {
        if (target === 'alpha') return { ok: false, reason: 'corrupt backup' };
        return { ok: true };
      },
    });

    const r1 = await desktopflow.runTick(ctx, fake.deps);
    assert.strictEqual(r1.result, 'stopped');
    assert.strictEqual(fake.notifications.length, 1);
    assert.strictEqual(journal.listOpen(ctx).length, 0);

    // Retry same target 1 hour later -> blocked by cooldown
    fake.setClock(t0 + 1 * 3600 * 1000);
    const quitBefore = fake.calls.quit;
    const applyBefore = fake.calls.apply;
    const openBefore = fake.calls.open;
    const r2 = await desktopflow.runTick(ctx, fake.deps);
    assert.strictEqual(r2.result, 'deferred');
    assert.strictEqual(fake.calls.quit, quitBefore);
    assert.strictEqual(fake.calls.apply, applyBefore);
    assert.strictEqual(fake.calls.open, openBefore);

    // Retry after 12h cooldown expires -> allowed to proceed
    fake.setClock(t0 + 12 * 3600 * 1000 + 1000);
    detectCount = 0;
    const fakeOk = makeFakeApp({
      nowMs: t0 + 12 * 3600 * 1000 + 1000,
      initialOrg: 'org-alpha',
      initialProfile: 'alpha',
      target: 'beta',
    });
    const r3 = await desktopflow.runTick(ctx, fakeOk.deps);
    assert.strictEqual(r3.result, 'completed');
  });

  // Sub-case C: unreadable org after open -> unverified (never completed), single notification
  await withTempCtx(async function (ctx) {
    let detectCount = 0;
    const fake = makeFakeApp({
      initialOrg: 'org-alpha',
      initialProfile: 'alpha',
      target: 'beta',
      detectFn: function () {
        detectCount++;
        if (detectCount === 1) return { org: 'org-alpha', profile: 'alpha' };
        return null;
      },
    });

    const r = await desktopflow.runTick(ctx, fake.deps);
    assert.strictEqual(r.result, 'unverified');
    assert.strictEqual(fake.notifications.length, 1);
    assert.strictEqual(fake.calls.apply, 1, 'no rollback apply when unreadable');
  });
});

// ---- K4: without ui and resume, steps are marked skipped --------------------

test('without ui and resume steps are skipped', async function () {
  await withTempCtx(async function (ctx) {
    const fake = makeFakeApp();
    const r = await desktopflow.runTick(ctx, fake.deps);
    assert.strictEqual(r.result, 'completed');
    assert.strictEqual(r.journal.steps.notice.status, 'skipped');
    assert.strictEqual(r.journal.steps.resume.status, 'skipped');
    ['prepare', 'turn_edge', 'quit', 'swap', 'open', 'verify', 'close'].forEach(function (s) {
      assert.strictEqual(r.journal.steps[s].status, 'done', 'expected done for ' + s);
    });
  });
});

// ---- K7: no secrets, emails, or home paths leak -----------------------------

test('no secrets, emails, or home paths leak into journal or notifications', async function () {
  await withTempCtx(async function (ctx) {
    const fakeTok = 'sk-ant-' + 'oat01-FAKE_AGENT_TOK_999';
    const fakeEmail = 'fakeuser@' + 'example.test';
    const homeWorkPath = path.join(ctx.home, 'proj', 'work');

    let detectCount = 0;
    const fake = makeFakeApp({
      initialOrg: 'org-alpha',
      initialProfile: 'alpha',
      target: 'beta',
      sessions: [
        {
          sessionId: 'sess-1',
          cliSessionId: 'cli-1',
          pid: 5555,
          entrypoint: 'claude-desktop',
          status: 'idle',
          title: 'Debug ' + fakeEmail + ' with ' + fakeTok,
          cwd: homeWorkPath,
        },
      ],
      detectFn: function () {
        detectCount++;
        if (detectCount === 1) return { org: 'org-alpha', profile: 'alpha' };
        return { org: 'org-wrong', profile: 'wrong' };
      },
      applyFn: function (target) {
        if (target === 'alpha') {
          return { ok: false, reason: 'failed for ' + fakeEmail + ' at ' + homeWorkPath + ' key ' + fakeTok };
        }
        return { ok: true };
      },
    });

    const r = await desktopflow.runTick(ctx, fake.deps);
    assert.strictEqual(r.result, 'stopped');

    const jDir = path.join(ctx.configDir, 'agent', 'desktop');
    const files = fs.readdirSync(jDir).filter((f) => f.endsWith('.json'));
    assert.strictEqual(files.length, 1);
    const jText = fs.readFileSync(path.join(jDir, files[0]), 'utf8');
    const nText = fake.notifications.join('\n');

    [jText, nText].forEach(function (blob) {
      assert.strictEqual(blob.includes(fakeTok), false, 'token must not appear');
      assert.strictEqual(blob.includes(fakeEmail), false, 'email must not appear');
      assert.strictEqual(blob.includes(ctx.home), false, 'home path must not appear');
    });
  });
});

test('injectable decide seam is called for K2 during runTick', async function () {
  await withTempCtx(async function (ctx) {
    const seenPoints = [];
    const fake = makeFakeApp({
      sessions: [{ sessionId: 's1', cliSessionId: 'c1', pid: 7777, entrypoint: 'claude-desktop', status: 'busy' }],
    });
    const r = await desktopflow.runTick(
      ctx,
      Object.assign({}, fake.deps, {
        decide: async function (point, state) {
          seenPoints.push({ point: point, busyCount: state.busyCount });
          return { point: point, choice: 'now', rule: 'wait', model: 'now', shadow: false, source: 'injected' };
        },
      }),
    );
    assert.strictEqual(r.result, 'completed');
    assert.deepStrictEqual(seenPoints, [{ point: 'K2', busyCount: 1 }]);
  });
});

// ---- autoswitch-started flows: their own turn-edge bound -------------------------------------

test('an autoswitch desktop-quota flow waits for autoswitch.desktopTurnWaitSeconds, notice before quit', async function () {
  const dr = await import('../src/desktoprestart.js');
  await withTempCtx(async function (ctx) {
    config.set(ctx, 'desktop.agent', true);
    config.set(ctx, 'desktop.turnWaitSeconds', 600);
    config.set(ctx, 'autoswitch.desktopTurnWaitSeconds', 1200);
    const t0 = 1800000000000;
    const log = [];
    let running = true;
    const deps = function (nowMs) {
      return {
        nowMs: nowMs,
        currentCli: () => 'alpha',
        hasDesktopLogin: () => true,
        kinds: { account: () => ({ ok: true }) },
        isRunning: () => running,
        quit: () => {
          log.push('quit');
          running = false;
        },
        open: () => {
          log.push('open');
          running = true;
        },
        notify: async () => {},
        notice: (_c, info) => {
          log.push('notice:' + info.turnWaitSeconds);
          return { status: 'done' };
        },
        sessions: () => [{ sessionId: 's1', pid: 4242, entrypoint: 'claude-desktop', status: 'busy' }],
        usageFor: roomThere,
        waitMs: 20,
        pollMs: 5,
      };
    };
    dr.request(
      ctx,
      { kind: 'account', target: 'beta', email: null, reason: 'app quota', source: 'desktop-quota', from: 'alpha' },
      { nowMs: t0 },
    );
    const r1 = await dr.processPending(ctx, deps(t0));
    assert.strictEqual(r1.state, 'deferred');
    // past desktop.turnWaitSeconds (600 s) but inside the autoswitch bound (1200 s): still waiting
    const r2 = await dr.processPending(ctx, deps(t0 + 700 * 1000));
    assert.strictEqual(r2.state, 'deferred');
    assert.ok(!log.includes('quit'));
    const open = journal.listOpen(ctx)[0];
    assert.strictEqual(open.trigger, 'app quota');
    assert.strictEqual(open.turnWaitSeconds, 1200);
    // at the bound: quit through the fake seam
    const r3 = await dr.processPending(ctx, deps(t0 + 1200 * 1000));
    assert.strictEqual(r3.state, 'restarted');
    assert.deepStrictEqual(log.slice(0, 2), ['notice:1200', 'quit']);
    assert.strictEqual(log.filter((l) => l === 'quit').length, 1);
    assert.strictEqual(dr.readPending(ctx), null);
  });
});

test('a manual desktop switch still waits for desktop.turnWaitSeconds only', async function () {
  const dr = await import('../src/desktoprestart.js');
  await withTempCtx(async function (ctx) {
    config.set(ctx, 'desktop.agent', true);
    config.set(ctx, 'desktop.turnWaitSeconds', 600);
    config.set(ctx, 'autoswitch.desktopTurnWaitSeconds', 1200);
    const t0 = 1800000000000;
    let running = true;
    let quits = 0;
    const deps = function (nowMs) {
      return {
        nowMs: nowMs,
        currentCli: () => 'beta',
        hasDesktopLogin: () => true,
        kinds: { account: () => ({ ok: true }) },
        isRunning: () => running,
        quit: () => {
          quits++;
          running = false;
        },
        open: () => {
          running = true;
        },
        notify: async () => {},
        notice: () => ({ status: 'done' }),
        sessions: () => [{ sessionId: 's1', pid: 4242, entrypoint: 'claude-desktop', status: 'busy' }],
        waitMs: 20,
        pollMs: 5,
      };
    };
    dr.request(ctx, { kind: 'account', target: 'beta', reason: 'keyflip_switch' }, { nowMs: t0 });
    assert.strictEqual((await dr.processPending(ctx, deps(t0))).state, 'deferred');
    assert.strictEqual(journal.listOpen(ctx)[0].trigger, undefined);
    assert.strictEqual((await dr.processPending(ctx, deps(t0 + 600 * 1000))).state, 'restarted');
    assert.strictEqual(quits, 1);
  });
});

test('checkCooldown: skipInterval skips completed interval while keeping stopped and quit-failed guards (FAB-5033)', async function () {
  const T = 10 * 3600 * 1000;

  // Empty journal + completed at T-1h (A5, A6*, A7, safe-side non-boolean opts)
  await withTempCtx(async function (ctx) {
    assert.strictEqual(desktopflow.checkCooldown(ctx, 'a', T, 12), null);
    assert.strictEqual(desktopflow.checkCooldown(ctx, 'a', T, 12, { skipInterval: true }), null);

    const j = journal.open(ctx, { target: 'b', nowMs: T - 3600 * 1000 });
    journal.close(ctx, j.id, 'completed', { nowMs: T - 3600 * 1000 });

    assert.strictEqual(desktopflow.checkCooldown(ctx, 'a', T, 12), 'minimum switch interval active');
    assert.strictEqual(desktopflow.checkCooldown(ctx, 'a', T, 12, { skipInterval: true }), null);

    // Non-boolean / unknown opts values stay on the safe side (hold the interval)
    for (const badOpts of [{ skipInterval: 'false' }, { skipInterval: 'true' }, { skipInterval: 1 }, null]) {
      assert.strictEqual(desktopflow.checkCooldown(ctx, 'a', T, 12, badOpts), 'minimum switch interval active');
    }
  });

  // Stopped for 'a' behind a newer completed flow for 'b' (A7 minHours=0 as well)
  await withTempCtx(async function (ctx) {
    const j1 = journal.open(ctx, { target: 'a', nowMs: T - 2 * 3600 * 1000 });
    journal.close(ctx, j1.id, 'stopped', { nowMs: T - 2 * 3600 * 1000 });
    const j2 = journal.open(ctx, { target: 'b', nowMs: T - 3600 * 1000 });
    journal.close(ctx, j2.id, 'completed', { nowMs: T - 3600 * 1000 });

    assert.strictEqual(
      desktopflow.checkCooldown(ctx, 'a', T, 12, { skipInterval: true }),
      'cooldown active after stopped switch for a',
    );
    assert.strictEqual(desktopflow.checkCooldown(ctx, 'a', T, 0), null);
    assert.strictEqual(desktopflow.checkCooldown(ctx, 'a', T, 0, { skipInterval: true }), null);
  });

  // Quit-failed for 'a' behind a newer completed flow for 'b'
  await withTempCtx(async function (ctx) {
    const j1 = journal.open(ctx, { target: 'a', nowMs: T - 10 * 60 * 1000 });
    journal.close(ctx, j1.id, 'quit-failed', { nowMs: T - 10 * 60 * 1000 });
    const j2 = journal.open(ctx, { target: 'b', nowMs: T - 5 * 60 * 1000 });
    journal.close(ctx, j2.id, 'completed', { nowMs: T - 5 * 60 * 1000 });

    assert.strictEqual(
      desktopflow.checkCooldown(ctx, 'a', T, 12, { skipInterval: true }),
      'Claude Desktop did not quit last time; retrying later',
    );
  });
});

test('a rollback after which Claude Desktop did not open again says so, in the tick and in an abort', async function () {
  const wrongAccount = {
    initialOrg: 'org-alpha',
    initialProfile: 'alpha',
    target: 'beta',
    detectFn: (n) => (n === 2 ? { org: 'org-gamma', profile: 'gamma' } : { org: 'org-alpha', profile: 'alpha' }),
    openFn: (n) => n === 1,
  };
  await withTempCtx(async function (ctx) {
    const fake = makeFakeApp(wrongAccount);
    const r = await desktopflow.runTick(ctx, fake.deps);
    assert.strictEqual(r.result, 'rolled-back');
    assert.match(fake.notifications.join(' '), /rolled back to alpha, but Claude Desktop did not reopen/);
  });
  await withTempCtx(async function (ctx) {
    const fake = makeFakeApp({ initialOrg: 'org-beta', initialProfile: 'beta', openFn: () => false });
    const rec = { target: 'beta', previous: 'alpha', previousOrg: 'org-alpha', step: 'verify' };
    const r = await desktopflow.rollbackToPrevious(ctx, rec, fake.deps);
    assert.strictEqual(r.ok, true, 'the login itself is back');
    assert.strictEqual(r.reopened, false);
  });
});

test('a rollback is confirmed by the organization only when the login names no account', async function () {
  const rec = { target: 'beta', previous: 'alpha', previousOrg: 'org-team', step: 'verify' };
  const back = (det) =>
    withTempCtx((ctx) => desktopflow.rollbackToPrevious(ctx, rec, makeFakeApp({ detectFn: () => det }).deps));
  assert.strictEqual((await back({ org: 'org-team', profile: 'alpha' })).ok, true);
  assert.strictEqual((await back({ org: 'org-team', profile: 'gamma' })).code, 'verify-failed');
});

test('an organization that several saved accounts share confirms neither a rollback nor a switch', async function () {
  const save = (ctx, names) =>
    names.forEach((n) =>
      fs.writeFileSync(
        path.join(ctx.configDir, n + '.json'),
        JSON.stringify({ name: n, email: n + '@example.com', oauthAccount: { organizationUuid: 'org-team' } }),
      ),
    );
  const rec = { target: 'beta', previous: 'alpha', previousOrg: 'org-team', step: 'verify' };
  const onlyOrg = { detectFn: () => ({ org: 'org-team', profile: null }) };
  await withTempCtx(async function (ctx) {
    save(ctx, ['alpha', 'beta']);
    assert.strictEqual(
      (await desktopflow.rollbackToPrevious(ctx, rec, makeFakeApp(onlyOrg).deps)).code,
      'verify-failed',
    );
  });
  await withTempCtx(async function (ctx) {
    save(ctx, ['alpha']);
    assert.strictEqual((await desktopflow.rollbackToPrevious(ctx, rec, makeFakeApp(onlyOrg).deps)).ok, true);
  });
  await withTempCtx(async function (ctx) {
    save(ctx, ['beta', 'gamma']);
    const fake = makeFakeApp({
      initialOrg: 'org-alpha',
      initialProfile: 'alpha',
      target: 'beta',
      detectFn: (n) => (n === 1 ? { org: 'org-alpha', profile: 'alpha' } : { org: 'org-team', profile: null }),
    });
    const r = await desktopflow.runTick(ctx, fake.deps);
    assert.strictEqual(r.result, 'unverified');
    assert.match(r.reason, /several saved accounts/);
  });
});
