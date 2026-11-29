import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as desktopflow from '../src/kfagent/desktopflow.js';
import * as guard from '../src/kfagent/guard.js';
import * as desktopresume from '../src/desktopresume.js';

function withTempCtx(fn, overrides) {
  const ctx = makeCtx(Object.assign({ appDataDir: true }, overrides));
  return Promise.resolve()
    .then(function () {
      return fn(ctx);
    })
    .finally(function () {
      fs.rmSync(ctx.home, { recursive: true, force: true });
    });
}

function seedAppSession(appDataDir, storeName, acct, org, name, obj) {
  const dir = path.join(appDataDir, storeName, acct, org);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), JSON.stringify(obj, null, 2));
}

function makeFakeResumeUi(opts) {
  opts = opts || {};
  const availableTitles = opts.titles || [];
  let selectedTitle = null;
  const clicks = [];
  const types = [];

  return {
    available: true,
    clicks: clicks,
    types: types,
    snapshot: async function () {
      const nodes = availableTitles.map(function (t, i) {
        return { ref: '@s' + (i + 1), role: 'AXStaticText', name: t, interactive: true };
      });
      if (selectedTitle) {
        nodes.push({
          ref: '@input1',
          role: 'AXTextArea',
          name: 'Prompt',
          secure: false,
          interactive: true,
        });
      }
      return {
        available: true,
        ok: true,
        tree: { app: 'Claude', title: selectedTitle || 'Claude', url: '', nodes: nodes, buttons: [], texts: [] },
      };
    },
    click: async function (ref, clickOpts) {
      clicks.push({ ref: ref, label: clickOpts && clickOpts.label });
      selectedTitle = clickOpts && clickOpts.label ? clickOpts.label : null;
      return { available: true, ok: true, ref: ref };
    },
    typeFixed: async function (ref, key) {
      types.push({ ref: ref, key: key });
      const resolved = guard.resolveFixedText(key);
      if (!resolved.ok) return { available: true, ok: false, denied: true };
      return { available: true, ok: true, ref: ref, key: key };
    },
  };
}

test('K4: snapshotSessions stores only sessionId, cliSessionId, title, cwd and strips transcripts/secrets', async function () {
  await withTempCtx(async function (ctx) {
    const acct = '11111111-1111-1111-1111-111111111111';
    const org = '22222222-2222-2222-2222-222222222222';
    const fakeTok = 'sk-ant-' + 'oat01-FAKE_RESUME_TOKEN_999';
    const fakeEmail = 'person@' + 'example.test';
    const workPath = path.join(ctx.home, 'work', 'repo');

    seedAppSession(ctx.appDataDir, 'claude-code-sessions', acct, org, 'local_one.json', {
      sessionId: 'sess-1',
      cliSessionId: 'cli-1',
      title: 'Fix auth ' + fakeEmail + ' ' + fakeTok,
      cwd: workPath,
      initialMessage: 'SECRET TRANSCRIPT CONTENT SHOULD NOT SURVIVE',
      messages: [{ role: 'user', content: 'private transcript body' }],
      transcript: 'full raw transcript',
      emailAddress: fakeEmail,
      model: 'claude-opus',
      lastActivityAt: 2000,
    });

    seedAppSession(ctx.appDataDir, 'local-agent-mode-sessions', acct, org, 'local_two.json', {
      sessionId: 'sess-2',
      cliSessionId: 'cli-2',
      title: 'Cowork build',
      cwd: '/tmp/cowork',
      initialMessage: 'Should be dropped',
      lastActivityAt: 3000,
    });

    // Archived session must be excluded
    seedAppSession(ctx.appDataDir, 'claude-code-sessions', acct, org, 'local_arch.json', {
      sessionId: 'sess-arch',
      cliSessionId: 'cli-arch',
      title: 'Archived chat',
      cwd: '/tmp/arch',
      isArchived: true,
      lastActivityAt: 5000,
    });

    const list = desktopresume.snapshotSessions(ctx);
    assert.strictEqual(list.length, 2);

    const allowed = new Set(['sessionId', 'cliSessionId', 'title', 'cwd']);
    list.forEach(function (item) {
      Object.keys(item).forEach(function (k) {
        assert.ok(allowed.has(k), 'unexpected key in snapshot: ' + k);
      });
    });

    const serialized = JSON.stringify(list);
    assert.strictEqual(serialized.includes('SECRET TRANSCRIPT'), false);
    assert.strictEqual(serialized.includes('private transcript body'), false);
    assert.strictEqual(serialized.includes(fakeTok), false);
    assert.strictEqual(serialized.includes(fakeEmail), false);
    assert.strictEqual(serialized.includes(ctx.home), false);
    assert.strictEqual(list[0].sessionId, 'sess-2'); // newest first
    assert.strictEqual(list[1].sessionId, 'sess-1');
  });
});

test('consolidateForTarget refuses while Desktop is running and runs when closed', async function () {
  await withTempCtx(async function (ctx) {
    let calls = 0;
    const refused = await desktopresume.consolidateForTarget(ctx, {
      target: 'beta',
      isRunning: () => true,
      consolidate: () => {
        calls++;
        return { ok: true, merged: 2 };
      },
    });
    assert.strictEqual(refused.ok, false);
    assert.strictEqual(refused.reason, 'desktop-running');
    assert.strictEqual(calls, 0);

    const ran = await desktopresume.consolidateForTarget(ctx, {
      target: 'beta',
      isRunning: () => false,
      consolidate: (_c, o) => {
        calls++;
        assert.strictEqual(o.target, 'beta');
        return { ok: true, merged: 2 };
      },
    });
    assert.strictEqual(ran.ok, true);
    assert.strictEqual(ran.merged, 2);
    assert.strictEqual(calls, 1);
  });
});

test('K3: resumes two saved sessions with fixed text and polls until busy', async function () {
  await withTempCtx(async function (ctx) {
    const fakeUi = makeFakeResumeUi({ titles: ['Alpha chat', 'Beta chat'] });
    const notifications = [];
    const pollCounts = Object.create(null);

    const sessions = [
      { sessionId: 's1', cliSessionId: 'cli-1', title: 'Alpha chat', cwd: '~/proj/a' },
      { sessionId: 's2', cliSessionId: 'cli-2', title: 'Beta chat', cwd: '~/proj/b' },
    ];

    const res = await desktopresume.resumeSessions(ctx, sessions, {
      ui: fakeUi,
      target: 'beta',
      notify: async function (ev, msg) {
        notifications.push({ ev: ev, msg: msg });
      },
      readSessionStatus: function (_c, s) {
        pollCounts[s.sessionId] = (pollCounts[s.sessionId] || 0) + 1;
        return pollCounts[s.sessionId] >= 2 ? 'busy' : 'idle';
      },
      sleep: async () => {},
      pollTimeoutMs: 50,
      pollIntervalMs: 5,
    });

    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.resumed.length, 2);
    assert.strictEqual(res.failed.length, 0);
    assert.strictEqual(notifications.length, 0);
    assert.strictEqual(fakeUi.types.length, 2);
    fakeUi.types.forEach(function (t) {
      assert.strictEqual(t.key, desktopresume.RESUME_TEXT_KEY);
    });
  });
});

test('K3: one unopenable session produces ONE notification naming it, plus headless fallback, deep-link off by default', async function () {
  await withTempCtx(async function (ctx) {
    const fakeUi = makeFakeResumeUi({ titles: ['Openable session'] });
    const notifications = [];
    let deepLinkCalls = 0;

    const sessions = [
      { sessionId: 's1', cliSessionId: 'cli-1', title: 'Openable session', cwd: '~/proj/a' },
      { sessionId: 's2', cliSessionId: 'cli-missing-2', title: 'Missing Sidebar Chat', cwd: '~/proj/b' },
    ];

    const res = await desktopresume.resumeSessions(ctx, sessions, {
      ui: fakeUi,
      target: 'beta',
      notify: async function (ev, msg) {
        notifications.push({ ev: ev, msg: msg });
      },
      openDeepLink: async function () {
        deepLinkCalls++;
        return { ok: true };
      },
      readSessionStatus: function () {
        return 'busy';
      },
      sleep: async () => {},
      pollTimeoutMs: 20,
      pollIntervalMs: 5,
    });

    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.resumed.length, 1);
    assert.strictEqual(res.failed.length, 1);
    assert.strictEqual(res.failed[0].title, 'Missing Sidebar Chat');
    assert.strictEqual(deepLinkCalls, 0, 'claude:// fallback must be off by default');
    assert.strictEqual(res.fallbacks.length, 1);
    assert.strictEqual(res.fallbacks[0].command, 'claude --resume cli-missing-2');
    assert.strictEqual(notifications.length, 1, 'must send exactly ONE notification');
    assert.ok(notifications[0].msg.includes('Missing Sidebar Chat'));
    assert.ok(notifications[0].msg.includes('claude --resume cli-missing-2'));

    // Absent busy field reports unverified rather than inventing busy
    const unverifiedRes = await desktopresume.resumeSessions(
      ctx,
      [{ sessionId: 's1', cliSessionId: 'cli-1', title: 'Openable session', cwd: '~/proj/a' }],
      {
        ui: makeFakeResumeUi({ titles: ['Openable session'] }),
        readSessionStatus: function () {
          return 'unknown';
        },
        sleep: async () => {},
        pollTimeoutMs: 10,
        pollIntervalMs: 5,
      },
    );
    assert.strictEqual(unverifiedRes.ok, true);
    assert.strictEqual(unverifiedRes.resumed.length, 0);
    assert.strictEqual(unverifiedRes.unverified.length, 1);

    // Explicit allowDeepLink=true exercises claude:// fallback when UI click fails
    let deepLinkUrl = null;
    const dlRes = await desktopresume.resumeSessions(
      ctx,
      [{ sessionId: 's2', cliSessionId: 'cli-2', title: 'Missing Sidebar Chat', cwd: '~/proj/b' }],
      {
        ui: makeFakeResumeUi({ titles: [] }),
        allowDeepLink: true,
        openDeepLink: async function (url) {
          deepLinkUrl = url;
          return { ok: true };
        },
        notify: async function () {},
      },
    );
    assert.strictEqual(deepLinkUrl, 'claude://session/s2');
    assert.strictEqual(dlRes.failed.length, 0);
    assert.strictEqual(dlRes.unverified.length, 1);
    assert.strictEqual(dlRes.unverified[0].via, 'deep-link');
  });
});

test('desktopflow resume seam sends at most one notification naming failed session', async function () {
  await withTempCtx(async function (ctx) {
    let running = true;
    let currentProfile = 'alpha';
    const notifications = [];
    const fakeUi = makeFakeResumeUi({ titles: ['First Chat'] });
    const notifyFn = async function (ev, msg) {
      notifications.push({ ev: ev, msg: msg });
    };

    const flowRes = await desktopflow.runTick(ctx, {
      target: 'beta',
      now: () => 1800000000000,
      isRunning: () => running,
      hasProfile: () => true,
      consolidate: () => ({ ok: true }),
      sessions: () => [
        {
          sessionId: 's1',
          cliSessionId: 'c1',
          pid: 1001,
          entrypoint: 'claude-desktop',
          status: 'idle',
          title: 'First Chat',
        },
        {
          sessionId: 's2',
          cliSessionId: 'c2',
          pid: 1002,
          entrypoint: 'claude-desktop',
          status: 'idle',
          title: 'Lost Chat',
        },
      ],
      quit: () => {
        running = false;
      },
      open: () => {
        running = true;
      },
      apply: (_c, t) => {
        currentProfile = t;
        return { ok: true };
      },
      detect: () => ({ org: 'org-' + currentProfile, profile: currentProfile }),
      notify: notifyFn,
      resume: desktopresume.createResumeSeam({
        ui: fakeUi,
        notify: notifyFn,
        target: 'beta',
        readSessionStatus: () => 'busy',
        sleep: async () => {},
        pollTimeoutMs: 10,
        pollIntervalMs: 5,
      }),
      waitMs: 10,
      pollMs: 5,
      openWaitMs: 10,
    });

    assert.strictEqual(flowRes.result, 'completed');
    assert.strictEqual(flowRes.journal.steps.resume.status, 'done');
    assert.strictEqual(notifications.length, 1, 'no duplicate notification across resume + desktopflow');
    assert.ok(notifications[0].msg.includes('Lost Chat'));
  });
});
