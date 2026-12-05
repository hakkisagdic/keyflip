import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx, assertPrivateMode } from './helpers.js';
import * as journal from '../src/kfagent/journal.js';
import * as desktopflow from '../src/kfagent/desktopflow.js';
import * as rehearse from '../src/kfagent/rehearse.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_BIN = path.join(ROOT, 'bin', 'keyflip.js');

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

function runCli(ctx, args, opts) {
  opts = opts || {};
  const env = Object.assign({}, process.env, {
    HOME: ctx.home,
    KEYFLIP_CONFIG_DIR: ctx.configDir,
    CLAUDE_CONFIG_DIR: ctx.claudeDir,
    KEYFLIP_VCS: 'off',
    KEYFLIP_TEST_OFFLINE: '1',
  });
  return spawnSync(process.execPath, [CLI_BIN].concat(args), {
    cwd: ROOT,
    env: env,
    encoding: 'utf8',
    input: opts.input !== undefined ? opts.input : undefined,
    timeout: 120000, // a kill cap only: a loaded machine must not turn a slow start into a null exit status
  });
}

test('K5: rehearse --dry-run prints plan with zero writes, zero app calls, zero keychain/network calls', async function () {
  await withTempCtx(async function (ctx) {
    const counts = {
      writeFile: 0,
      runFlow: 0,
      apply: 0,
      quit: 0,
      open: 0,
      detect: 0,
      readCliIdentity: 0,
      wait: 0,
    };

    const res = await rehearse.rehearse(ctx, {
      target: 'beta',
      dryRun: true,
      writeFile: function () {
        counts.writeFile++;
      },
      runFlow: async function () {
        counts.runFlow++;
        return { result: 'completed' };
      },
      apply: function () {
        counts.apply++;
        return { ok: true };
      },
      quit: function () {
        counts.quit++;
      },
      open: function () {
        counts.open++;
      },
      detect: function () {
        counts.detect++;
        return { org: 'org-beta', profile: 'beta' };
      },
      readCliIdentity: function () {
        counts.readCliIdentity++;
        return { profile: 'alpha', source: 'fingerprint' };
      },
      wait: async function () {
        counts.wait++;
      },
    });

    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.dryRun, true);
    assert.strictEqual(res.written, false);
    assert.strictEqual(res.reportPath, null);
    Object.keys(counts).forEach(function (k) {
      assert.strictEqual(counts[k], 0, 'dry-run must not call ' + k);
    });
    assert.ok(res.text.includes('beta'));
    assert.ok(res.text.includes('prepare -> notice -> turn_edge'));
    assert.ok(res.text.includes('+5 min'));
    assert.ok(res.text.includes('+30 min'));
    assert.strictEqual(fs.existsSync(path.join(ctx.configDir, 'agent')), false);
  });
});

test('rehearse measures step durations, checks CLI identity at +5 and +30 min, and writes 0600 report', async function () {
  await withTempCtx(async function (ctx) {
    let clock = 1800000000000;
    const waits = [];
    const cliProfiles = ['alpha', 'alpha', 'alpha'];
    let running = true;
    let currentProfile = 'alpha';

    const res = await rehearse.rehearse(ctx, {
      target: 'beta',
      now: function () {
        return clock;
      },
      wait: async function (ms) {
        waits.push(ms);
        clock += ms;
      },
      readCliIdentity: function () {
        const p = cliProfiles.shift() || 'alpha';
        return { profile: p, source: 'fingerprint', mismatch: false };
      },
      isRunning: function () {
        return running;
      },
      hasProfile: function () {
        return true;
      },
      consolidate: function () {
        return { ok: true };
      },
      sessions: function () {
        return [];
      },
      quit: function () {
        clock += 1500;
        running = false;
      },
      open: function () {
        clock += 2500;
        running = true;
      },
      apply: function (_c, t) {
        clock += 500;
        currentProfile = t;
        return { ok: true };
      },
      detect: function () {
        return { org: 'org-' + currentProfile, profile: currentProfile };
      },
      notify: async function () {},
      waitMs: 20,
      pollMs: 5,
      openWaitMs: 20,
    });

    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.dryRun, false);
    assert.strictEqual(res.written, true);
    assert.ok(res.reportPath && fs.existsSync(res.reportPath));
    assertPrivateMode(res.reportPath);
    assert.ok(path.basename(res.reportPath).startsWith('rehearsal-'));
    assert.deepStrictEqual(waits, [5 * 60 * 1000, 25 * 60 * 1000]);
    assert.strictEqual(res.identityChecks.length, 2);
    assert.strictEqual(res.identityChecks[0].offsetMin, 5);
    assert.strictEqual(res.identityChecks[0].unchanged, true);
    assert.strictEqual(res.identityChecks[1].offsetMin, 30);
    assert.strictEqual(res.identityChecks[1].unchanged, true);
    assert.strictEqual(res.stepDurations.length, desktopflow.STEPS.length);

    const disk = JSON.parse(fs.readFileSync(res.reportPath, 'utf8'));
    assert.strictEqual(disk.target, 'beta');
    assert.strictEqual(disk.flowResult, 'completed');
    assert.strictEqual(disk.hypothesis2.cliUnchanged, true);
    assert.strictEqual(JSON.stringify(disk).includes(ctx.home), false);
  });
});

test('K6: agent abort on half-done journal at step swap restores previous login and closes journal', async function () {
  await withTempCtx(async function (ctx) {
    const t0 = 1800000000000;
    const rec = journal.open(ctx, { target: 'beta', nowMs: t0 });
    journal.advance(ctx, rec.id, 'prepare', {
      status: 'done',
      nextStep: 'quit',
      nowMs: t0 + 100,
      previous: 'alpha',
      previousOrg: 'org-alpha',
    });
    journal.advance(ctx, rec.id, 'quit', {
      status: 'done',
      nextStep: 'swap',
      nowMs: t0 + 200,
    });

    let running = false;
    let activeProfile = 'beta'; // mid-swap: credentials moved to beta
    const events = [];

    const out = await rehearse.abort(ctx, {
      now: () => t0 + 500,
      isRunning: () => running,
      quit: () => {
        events.push('quit');
        running = false;
      },
      apply: (_c, target) => {
        events.push('apply:' + target + ':' + (running ? 'RUNNING' : 'closed'));
        activeProfile = target;
        return { ok: true };
      },
      open: () => {
        events.push('open');
        running = true;
      },
      detect: () => ({ org: 'org-' + activeProfile, profile: activeProfile }),
      waitMs: 10,
      pollMs: 5,
      openWaitMs: 10,
    });

    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.open, true);
    assert.strictEqual(out.aborted, true);
    assert.strictEqual(out.restored, 'alpha');
    assert.deepStrictEqual(events, ['apply:alpha:closed', 'open']);
    assert.strictEqual(journal.listOpen(ctx).length, 0);
    const closed = journal.read(ctx, rec.id);
    assert.strictEqual(closed.status, 'closed');
    assert.strictEqual(closed.result, 'aborted');

    // Idle abort returns cleanly
    const idleOut = await rehearse.abort(ctx);
    assert.strictEqual(idleOut.ok, true);
    assert.strictEqual(idleOut.open, false);
    assert.strictEqual(idleOut.aborted, false);
  });
});

test('K7 & CLI dispatch: agent status --json, dry-run, hook desktop-notice, and unknown-arg handling', async function () {
  await withTempCtx(async function (ctx) {
    // Idle status --json
    const idle = runCli(ctx, ['agent', 'status', '--json']);
    assert.strictEqual(idle.status, 0, idle.stderr);
    const idleJson = JSON.parse(idle.stdout);
    assert.strictEqual(idleJson.open, false);
    assert.strictEqual(idleJson.status, 'idle');

    // Dry-run via CLI writes nothing
    const dry = runCli(ctx, ['agent', 'rehearse', '--to', 'beta', '--dry-run']);
    assert.strictEqual(dry.status, 0, dry.stderr);
    assert.ok(dry.stdout.includes('beta'));
    assert.strictEqual(fs.existsSync(path.join(ctx.configDir, 'agent')), false);

    // hook desktop-notice when idle prints nothing and exits 0
    const hookIdle = runCli(ctx, ['hook', 'desktop-notice'], {
      input: JSON.stringify({ session_id: 'cli-s1', hook_event_name: 'PostToolUse' }),
    });
    assert.strictEqual(hookIdle.status, 0, hookIdle.stderr);
    assert.strictEqual(hookIdle.stdout, '');

    // Open journal -> status --json shows open:true, and hook desktop-notice prints once
    const rec = journal.open(ctx, { target: 'beta', nowMs: Date.now() - 5000 });
    const openSt = runCli(ctx, ['agent', 'status', '--json']);
    assert.strictEqual(openSt.status, 0, openSt.stderr);
    const openJson = JSON.parse(openSt.stdout);
    assert.strictEqual(openJson.open, true);
    assert.strictEqual(openJson.target, 'beta');
    assert.strictEqual(openJson.step, 'prepare');
    assert.ok(typeof openJson.ageSeconds === 'number' && openJson.ageSeconds >= 0);

    const hookFirst = runCli(ctx, ['hook', 'desktop-notice'], {
      input: JSON.stringify({ session_id: 'cli-s1', hook_event_name: 'PostToolUse' }),
    });
    assert.strictEqual(hookFirst.status, 0, hookFirst.stderr);
    const parsedHook = JSON.parse(hookFirst.stdout);
    assert.ok(parsedHook.additionalContext.includes('commit and push your work branch.'));

    const hookSecond = runCli(ctx, ['hook', 'desktop-notice'], {
      input: JSON.stringify({ session_id: 'cli-s1', hook_event_name: 'PostToolUse' }),
    });
    assert.strictEqual(hookSecond.status, 0, hookSecond.stderr);
    assert.strictEqual(hookSecond.stdout, '');

    journal.close(ctx, rec.id, 'completed');

    // Unknown subcommands / missing flags fail cleanly with usage
    const badAgent = runCli(ctx, ['agent', 'unknown-sub']);
    assert.notStrictEqual(badAgent.status, 0);
    assert.ok(/usage:/i.test(badAgent.stderr));

    const badHook = runCli(ctx, ['hook', 'unknown-sub']);
    assert.notStrictEqual(badHook.status, 0);
    assert.ok(/usage:/i.test(badHook.stderr));

    const badHookInstall = runCli(ctx, ['hook', 'install']);
    assert.notStrictEqual(badHookInstall.status, 0);
    assert.ok(/--desktop-notice/.test(badHookInstall.stderr));
  });
});
