import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx, assertPrivateMode, slow } from './helpers.js';
import * as config from '../src/config.js';
import * as journal from '../src/kfagent/journal.js';
import * as desktopflow from '../src/kfagent/desktopflow.js';
import * as desktopnotice from '../src/desktopnotice.js';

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

test('K1: emitNotice does nothing fast when no journal is open, and emits once per session when open', async function () {
  await withTempCtx(async function (ctx) {
    // No open flow: returns immediately without creating notice markers, fast under CI bound
    const tStart = performance.now();
    const idle = desktopnotice.emitNotice(ctx, { sessionId: 'sess-a' });
    const elapsedMs = performance.now() - tStart;
    assert.strictEqual(idle.emitted, false);
    assert.strictEqual(idle.output, null);
    assert.ok(elapsedMs < 200 * slow(), 'expected fast no-op, got ' + elapsedMs + 'ms');
    assert.strictEqual(fs.existsSync(desktopnotice.noticeDir(ctx)), false);

    // Open one flow with turnWaitSeconds = 600 (10 min)
    config.set(ctx, 'desktop.turnWaitSeconds', 600);
    const t0 = 1800000000000;
    const rec = journal.open(ctx, { target: 'beta', nowMs: t0 });

    const first = desktopnotice.emitNotice(ctx, {
      sessionId: 'sess-a',
      eventName: 'PostToolUse',
      nowMs: t0 + 1000,
    });
    assert.strictEqual(first.emitted, true);
    assert.strictEqual(first.minutes, 10);
    assert.strictEqual(
      first.output.additionalContext,
      'Desktop will restart in 10 min; commit and push your work branch.',
    );
    assert.strictEqual(first.output.hookSpecificOutput.additionalContext, first.output.additionalContext);
    assert.strictEqual(first.output.hookSpecificOutput.hookEventName, 'PostToolUse');

    const markerFiles = fs.readdirSync(desktopnotice.noticeDir(ctx));
    assert.strictEqual(markerFiles.length, 1);
    assertPrivateMode(path.join(desktopnotice.noticeDir(ctx), markerFiles[0]));

    // Second call for same session + same open journal emits nothing
    const second = desktopnotice.emitNotice(ctx, { sessionId: 'sess-a', nowMs: t0 + 5000 });
    assert.strictEqual(second.emitted, false);
    assert.strictEqual(second.output, null);

    // Different session id still gets its own single warning
    const otherSess = desktopnotice.emitNotice(ctx, { sessionId: 'sess-b', nowMs: t0 + 6000 });
    assert.strictEqual(otherSess.emitted, true);
    assert.strictEqual(
      otherSess.output.additionalContext,
      'Desktop will restart in 10 min; commit and push your work branch.',
    );

    // Elapsed turnWaitStartedAt reduces remaining minutes (125s elapsed out of 600s -> 475s -> 8 min)
    journal.advance(ctx, rec.id, 'turn_edge', {
      status: 'waiting',
      nextStep: 'turn_edge',
      nowMs: t0 + 125000,
      turnWaitStartedAt: t0,
    });
    const thirdSess = desktopnotice.emitNotice(ctx, { sessionId: 'sess-c', nowMs: t0 + 125000 });
    assert.strictEqual(thirdSess.emitted, true);
    assert.strictEqual(thirdSess.minutes, 8);
    assert.strictEqual(
      thirdSess.output.additionalContext,
      'Desktop will restart in 8 min; commit and push your work branch.',
    );

    // Closing the journal and opening a new one lets sess-a receive the notice for the new flow
    journal.close(ctx, rec.id, 'completed', { nowMs: t0 + 200000 });
    journal.open(ctx, { target: 'gamma', nowMs: t0 + 300000 });
    const nextFlow = desktopnotice.emitNotice(ctx, { sessionId: 'sess-a', nowMs: t0 + 301000 });
    assert.strictEqual(nextFlow.emitted, true);
  });
});

test('K2: install adds only desktop-notice entries with backup, uninstall restores original meaning', async function () {
  await withTempCtx(async function (ctx) {
    fs.mkdirSync(path.dirname(ctx.claudeSettingsPath), { recursive: true });
    const original = {
      model: 'opus',
      env: { FOO: 'bar' },
      hooks: {
        PostToolUse: [
          {
            matcher: 'Bash',
            hooks: [{ type: 'command', command: 'echo user-hook' }],
          },
        ],
      },
    };
    fs.writeFileSync(ctx.claudeSettingsPath, JSON.stringify(original, null, 2) + '\n', { mode: 0o600 });

    const inst1 = desktopnotice.installHook(ctx, {
      command: '/opt/node/bin/node /opt/keyflip/bin/keyflip.js hook desktop-notice --marker keyflip-desktop-notice',
    });
    assert.strictEqual(inst1.ok, true);
    assert.strictEqual(inst1.installed, true);
    assert.ok(inst1.backup && fs.existsSync(inst1.backup));
    assert.strictEqual(desktopnotice.isHookInstalled(ctx), true);

    // Idempotent second install does not duplicate our entries
    desktopnotice.installHook(ctx, {
      command: '/opt/node/bin/node /opt/keyflip/bin/keyflip.js hook desktop-notice --marker keyflip-desktop-notice',
    });

    const afterInstall = JSON.parse(fs.readFileSync(ctx.claudeSettingsPath, 'utf8'));
    assert.strictEqual(afterInstall.model, 'opus');
    assert.deepStrictEqual(afterInstall.env, { FOO: 'bar' });
    assert.strictEqual(afterInstall.hooks.PostToolUse.length, 2);
    assert.strictEqual(afterInstall.hooks.PostToolUse[0].hooks[0].command, 'echo user-hook');
    assert.ok(afterInstall.hooks.PostToolUse[1].hooks[0].command.includes(desktopnotice.HOOK_MARKER));
    assert.strictEqual(afterInstall.hooks.UserPromptSubmit.length, 1);
    assert.ok(afterInstall.hooks.UserPromptSubmit[0].hooks[0].command.includes(desktopnotice.HOOK_MARKER));

    const uninst = desktopnotice.uninstallHook(ctx);
    assert.strictEqual(uninst.ok, true);
    assert.strictEqual(uninst.installed, false);
    assert.ok(uninst.removed >= 2);
    assert.strictEqual(desktopnotice.isHookInstalled(ctx), false);

    const afterUninstall = JSON.parse(fs.readFileSync(ctx.claudeSettingsPath, 'utf8'));
    assert.deepStrictEqual(afterUninstall, original);
  });

  // Case B: settings.json had no `hooks` key initially -> uninstall removes empty `hooks` object too
  await withTempCtx(async function (ctx) {
    fs.mkdirSync(path.dirname(ctx.claudeSettingsPath), { recursive: true });
    const original = { theme: 'dark' };
    fs.writeFileSync(ctx.claudeSettingsPath, JSON.stringify(original, null, 2) + '\n', { mode: 0o600 });

    desktopnotice.installHook(ctx, { command: 'keyflip hook desktop-notice --marker keyflip-desktop-notice' });
    desktopnotice.uninstallHook(ctx);

    const afterUninstall = JSON.parse(fs.readFileSync(ctx.claudeSettingsPath, 'utf8'));
    assert.deepStrictEqual(afterUninstall, original);
  });
});

test('K2: corrupt settings.json is refused untouched by both install and uninstall', async function () {
  await withTempCtx(async function (ctx) {
    fs.mkdirSync(path.dirname(ctx.claudeSettingsPath), { recursive: true });
    const corrupt = '{ "model": "opus", broken json';
    fs.writeFileSync(ctx.claudeSettingsPath, corrupt, { mode: 0o600 });

    assert.throws(function () {
      desktopnotice.installHook(ctx, { command: 'keyflip hook desktop-notice --marker keyflip-desktop-notice' });
    }, /valid JSON|corrupt/i);
    assert.strictEqual(fs.readFileSync(ctx.claudeSettingsPath, 'utf8'), corrupt);

    assert.throws(function () {
      desktopnotice.uninstallHook(ctx);
    }, /valid JSON|corrupt/i);
    assert.strictEqual(fs.readFileSync(ctx.claudeSettingsPath, 'utf8'), corrupt);

    const backupsDir = path.join(ctx.configDir, 'backups');
    assert.strictEqual(fs.existsSync(backupsDir), false);
  });
});

test('desktopflow notice seam records skipped when hook is absent and done when installed', async function () {
  await withTempCtx(async function (ctx) {
    let running = true;
    let currentProfile = 'alpha';
    const makeFakeDeps = function (nowMs) {
      return {
        target: 'beta',
        now: () => nowMs || 1800000000000,
        isRunning: () => running,
        hasProfile: () => true,
        consolidate: () => ({ ok: true }),
        sessions: () => [],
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
        notice: desktopnotice.createNoticeSeam(),
        waitMs: 10,
        pollMs: 5,
        openWaitMs: 10,
      };
    };

    const r1 = await desktopflow.runTick(ctx, makeFakeDeps());
    assert.strictEqual(r1.result, 'completed');
    assert.strictEqual(r1.journal.steps.notice.status, 'skipped');
    assert.strictEqual(r1.journal.steps.notice.detail, 'skipped: hook not installed');

    // Reset state and install hook
    currentProfile = 'alpha';
    running = true;
    desktopnotice.installHook(ctx, { command: 'keyflip hook desktop-notice --marker keyflip-desktop-notice' });
    const r2 = await desktopflow.runTick(ctx, makeFakeDeps(1800000000000 + 13 * 3600 * 1000));
    assert.strictEqual(r2.result, 'completed');
    assert.strictEqual(r2.journal.steps.notice.status, 'done');
  });
});

test('a flow autoswitch started names the from/to profiles, the reason and its own turn-edge bound', async function () {
  await withTempCtx(async function (ctx) {
    config.set(ctx, 'desktop.turnWaitSeconds', 600);
    const t0 = 1800000000000;
    const rec = journal.open(ctx, { target: 'beta', nowMs: t0, trigger: 'app quota', turnWaitSeconds: 1200 });
    journal.advance(ctx, rec.id, 'prepare', { status: 'done', nextStep: 'notice', nowMs: t0, previous: 'alpha' });
    const e = desktopnotice.emitNotice(ctx, { sessionId: 'sess-q', nowMs: t0 + 1000 });
    assert.strictEqual(e.minutes, 20, 'the 1200 s bound of the flow, not desktop.turnWaitSeconds');
    assert.strictEqual(
      e.output.additionalContext,
      'Desktop will restart in 20 min to switch from alpha to beta (app quota); commit and push your work branch.',
    );
  });
});

test('the switch labels never carry an e-mail address', async function () {
  await withTempCtx(async function (ctx) {
    const t0 = 1800000000000;
    const rec = journal.open(ctx, { target: 'beta', nowMs: t0, trigger: 'app quota', turnWaitSeconds: 600 });
    journal.advance(ctx, rec.id, 'prepare', {
      status: 'done',
      nextStep: 'notice',
      nowMs: t0,
      previous: 'someone@' + 'example.test',
    });
    const e = desktopnotice.emitNotice(ctx, { sessionId: 'sess-m', nowMs: t0 });
    assert.ok(!/@/.test(e.message), e.message);
    assert.match(e.message, /from \[EMAIL\] to beta \(app quota\)/);
  });
});

test('installHook rotates old settings backups to Trash (keeps 3) and lets young extras wait', async function () {
  await withTempCtx(async function (ctx) {
    ctx.platform = 'darwin';
    const bdir = path.join(ctx.configDir, 'backups');
    fs.mkdirSync(bdir, { recursive: true });
    fs.mkdirSync(path.dirname(ctx.claudeSettingsPath), { recursive: true });
    fs.writeFileSync(ctx.claudeSettingsPath, JSON.stringify({ model: 'opus' }), { mode: 0o600 });

    const DAY = 24 * 60 * 60 * 1000;
    const nowMs = Date.now();
    for (let i = 1; i <= 5; i++) {
      const p = path.join(bdir, 'claude-settings-2026-01-0' + i + 'T00-00-00-000Z.json');
      fs.writeFileSync(p, '{}');
      const mt = new Date(nowMs - (15 - i) * DAY);
      fs.utimesSync(p, mt, mt);
    }

    desktopnotice.installHook(ctx, { command: 'keyflip hook desktop-notice --marker keyflip-desktop-notice' });
    assert.strictEqual(fs.readdirSync(bdir).length, 3);
    assert.strictEqual(fs.readdirSync(path.join(ctx.home, '.Trash')).length, 3);

    // When all 3 kept backups are young (<7d), a 4th fresh backup waits alongside them.
    fs.readdirSync(bdir).forEach(function (n) {
      const mt = new Date(nowMs - 2 * DAY);
      fs.utimesSync(path.join(bdir, n), mt, mt);
    });
    desktopnotice.installHook(ctx, { command: 'keyflip hook desktop-notice --marker keyflip-desktop-notice' });
    assert.strictEqual(fs.readdirSync(bdir).length, 4);
  });
});

test('installHook with a frozen clock writes two distinct settings backups without overwriting', async function () {
  await withTempCtx(
    async function (ctx) {
      fs.mkdirSync(path.dirname(ctx.claudeSettingsPath), { recursive: true });
      const firstRaw = JSON.stringify({ model: 'opus', rev: 1 }, null, 2) + '\n';
      fs.writeFileSync(ctx.claudeSettingsPath, firstRaw, { mode: 0o600 });

      const r1 = desktopnotice.installHook(ctx, {
        command: 'keyflip hook desktop-notice --marker keyflip-desktop-notice',
      });
      assert.strictEqual(r1.ok, true);
      assert.ok(r1.backup && fs.existsSync(r1.backup));

      const secondRaw = JSON.stringify({ model: 'sonnet', rev: 2 }, null, 2) + '\n';
      fs.writeFileSync(ctx.claudeSettingsPath, secondRaw, { mode: 0o600 });

      const r2 = desktopnotice.installHook(ctx, {
        command: 'keyflip hook desktop-notice --marker keyflip-desktop-notice',
      });
      assert.strictEqual(r2.ok, true);
      assert.ok(r2.backup && fs.existsSync(r2.backup));
      assert.notStrictEqual(r2.backup, r1.backup, 'second settings backup must not overwrite the first');

      const bdir = path.join(ctx.configDir, 'backups');
      const backups = fs
        .readdirSync(bdir)
        .filter(function (n) {
          return n.indexOf('claude-settings-2026-01-01T00-00-00-000Z') === 0 && n.endsWith('.json');
        })
        .sort();
      assert.strictEqual(backups.length, 2);
      assert.strictEqual(fs.readFileSync(r1.backup, 'utf8'), firstRaw, 'first settings backup stays intact');
      assert.strictEqual(fs.readFileSync(r2.backup, 'utf8'), secondRaw, 'second settings backup recorded');
    },
    {
      now: function () {
        return '2026-01-01T00:00:00.000Z';
      },
    },
  );
});
