import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx, assertPrivateMode } from './helpers.js';
import * as journal from '../src/kfagent/journal.js';
import * as desktopflow from '../src/kfagent/desktopflow.js';
import * as rehearse from '../src/kfagent/rehearse.js';
import * as desktopnotice from '../src/desktopnotice.js';
import * as desktoprestart from '../src/desktoprestart.js';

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

function cliEnv(ctx, extra) {
  return Object.assign(
    {},
    process.env,
    {
      HOME: ctx.home,
      KEYFLIP_CONFIG_DIR: ctx.configDir,
      CLAUDE_CONFIG_DIR: ctx.claudeDir,
      KEYFLIP_VCS: 'off',
      KEYFLIP_TEST_OFFLINE: '1',
    },
    extra || {},
  );
}

function runCli(ctx, args, opts) {
  opts = opts || {};
  return spawnSync(process.execPath, [CLI_BIN].concat(args), {
    cwd: ROOT,
    env: cliEnv(ctx, opts.env),
    encoding: 'utf8',
    input: opts.input !== undefined ? opts.input : undefined,
    timeout: 120000, // a kill cap only: a loaded machine must not turn a slow start into a null exit status
  });
}

// Like runCli, but the child's stdin stays open and `write` decides what arrives when. A load spike can deliver
// Claude Code's session id late, or not at all, and this is how a real hook sees that.
function runCliWithOpenStdin(ctx, args, write, env) {
  return new Promise(function (resolve) {
    const child = spawn(process.execPath, [CLI_BIN].concat(args), { cwd: ROOT, env: cliEnv(ctx, env) });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', function (chunk) {
      stdout += chunk;
    });
    child.stderr.on('data', function (chunk) {
      stderr += chunk;
    });
    child.stdin.on('error', function () {
      /* the old 50 ms read closes the pipe before a late writer arrives */
    });
    child.on('close', function (code) {
      resolve({ status: code, stdout: stdout, stderr: stderr });
    });
    write(child.stdin);
  });
}

function runCliDelayedInput(ctx, args, input, delayMs, env) {
  return runCliWithOpenStdin(
    ctx,
    args,
    function (stdin) {
      setTimeout(function () {
        stdin.end(input);
      }, delayMs);
    },
    env,
  );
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

test('agent abort keeps the sessions a killed quit had cut, and a request for another account (FAB-4800)', async function () {
  await withTempCtx(async function (ctx) {
    const rec = journal.open(ctx, { target: 'beta' });
    journal.advance(ctx, rec.id, 'turn_edge', { status: 'done', nextStep: 'quit', busySessions: ['made-up'] });
    desktoprestart.request(ctx, { kind: 'account', target: 'gamma', reason: 'keyflip_switch' }, { nowMs: 1000 });
    let opened = 0;
    const out = await rehearse.abort(ctx, { isRunning: () => false, open: () => !!++opened });
    assert.strictEqual(out.aborted, true);
    assert.strictEqual(opened, 1, 'the app that the flow had closed is opened again');
    assert.strictEqual(out.stillPending, 'gamma');
    assert.strictEqual(desktoprestart.readPending(ctx).actions[0].target, 'gamma');
    assert.deepStrictEqual(desktoprestart.readResume(ctx).record.sessions, ['made-up']);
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

test('K2: a session id that arrives 400 ms late is waited for, so the same id is warned only once', async function () {
  await withTempCtx(async function (ctx) {
    journal.open(ctx, { target: 'beta', nowMs: Date.now() - 5000 });
    const delayed = await runCliDelayedInput(
      ctx,
      ['hook', 'desktop-notice'],
      JSON.stringify({ session_id: 'cli-late', hook_event_name: 'PostToolUse' }),
      400,
    );
    assert.strictEqual(delayed.status, 0, delayed.stderr);
    const first = JSON.parse(delayed.stdout);
    assert.ok(first.additionalContext.includes('commit and push your work branch.'));

    const second = runCli(ctx, ['hook', 'desktop-notice'], {
      input: JSON.stringify({ session_id: 'cli-late', hook_event_name: 'PostToolUse' }),
    });
    assert.strictEqual(second.status, 0, second.stderr);
    assert.strictEqual(second.stdout, '');
  });
});

test('K3: no session id warns every time and leaves no marker, then a named session warns once', async function () {
  await withTempCtx(async function (ctx) {
    journal.open(ctx, { target: 'beta', nowMs: Date.now() - 5000 });
    const noIdEnv = { CLAUDE_SESSION_ID: '' };

    const emptyStdin = runCli(ctx, ['hook', 'desktop-notice'], { input: '', env: noIdEnv });
    assert.strictEqual(emptyStdin.status, 0, emptyStdin.stderr);
    const brokenJson = runCli(ctx, ['hook', 'desktop-notice'], { input: '{not json', env: noIdEnv });
    assert.strictEqual(brokenJson.status, 0, brokenJson.stderr);
    const timedOut = await runCliWithOpenStdin(ctx, ['hook', 'desktop-notice'], function () {}, noIdEnv);
    assert.strictEqual(timedOut.status, 0, timedOut.stderr);
    for (const res of [emptyStdin, brokenJson, timedOut]) {
      assert.ok(JSON.parse(res.stdout).additionalContext.includes('commit and push your work branch.'));
    }

    const noticeFiles = function () {
      return fs.existsSync(desktopnotice.noticeDir(ctx)) ? fs.readdirSync(desktopnotice.noticeDir(ctx)) : [];
    };
    assert.deepStrictEqual(noticeFiles(), [], 'no session id must not leave a default marker');

    const s2 = runCli(ctx, ['hook', 'desktop-notice'], {
      input: JSON.stringify({ session_id: 's2', hook_event_name: 'PostToolUse' }),
      env: noIdEnv,
    });
    assert.strictEqual(s2.status, 0, s2.stderr);
    assert.ok(JSON.parse(s2.stdout).additionalContext.includes('commit and push your work branch.'));
    assert.strictEqual(noticeFiles().length, 1);

    const s2Again = runCli(ctx, ['hook', 'desktop-notice'], {
      input: JSON.stringify({ session_id: 's2', hook_event_name: 'PostToolUse' }),
      env: noIdEnv,
    });
    assert.strictEqual(s2Again.status, 0, s2Again.stderr);
    assert.strictEqual(s2Again.stdout, '');

    for (const id of ['own-a', 'own-b']) {
      const first = runCli(ctx, ['hook', 'desktop-notice'], {
        input: JSON.stringify({ session_id: id, hook_event_name: 'PostToolUse' }),
        env: noIdEnv,
      });
      assert.strictEqual(first.status, 0, first.stderr);
      assert.ok(JSON.parse(first.stdout).additionalContext.includes('commit and push your work branch.'));
      const again = runCli(ctx, ['hook', 'desktop-notice'], {
        input: JSON.stringify({ session_id: id, hook_event_name: 'PostToolUse' }),
        env: noIdEnv,
      });
      assert.strictEqual(again.status, 0, again.stderr);
      assert.strictEqual(again.stdout, '');
    }

    // --session-id and CLAUDE_SESSION_ID keep their own marker, as before.
    const flagFirst = runCli(ctx, ['hook', 'desktop-notice', '--session-id', 'flag-id'], {
      input: '',
      env: noIdEnv,
    });
    assert.strictEqual(flagFirst.status, 0, flagFirst.stderr);
    assert.ok(JSON.parse(flagFirst.stdout).additionalContext.includes('commit and push your work branch.'));
    const flagAgain = runCli(ctx, ['hook', 'desktop-notice', '--session-id', 'flag-id'], {
      input: '',
      env: noIdEnv,
    });
    assert.strictEqual(flagAgain.status, 0, flagAgain.stderr);
    assert.strictEqual(flagAgain.stdout, '');

    const envFirst = runCli(ctx, ['hook', 'desktop-notice'], {
      input: '',
      env: { CLAUDE_SESSION_ID: 'env-id' },
    });
    assert.strictEqual(envFirst.status, 0, envFirst.stderr);
    assert.ok(JSON.parse(envFirst.stdout).additionalContext.includes('commit and push your work branch.'));
    const envAgain = runCli(ctx, ['hook', 'desktop-notice'], {
      input: '',
      env: { CLAUDE_SESSION_ID: 'env-id' },
    });
    assert.strictEqual(envAgain.status, 0, envAgain.stderr);
    assert.strictEqual(envAgain.stdout, '');
  });
});

test('K2: a 400 KB tool output keeps the session id, so the first call warns and the second is silent', async function () {
  await withTempCtx(async function (ctx) {
    journal.open(ctx, { target: 'beta', nowMs: Date.now() - 5000 });
    const noIdEnv = { CLAUDE_SESSION_ID: '' };
    const payload = JSON.stringify({
      session_id: 'large-400k',
      hook_event_name: 'PostToolUse',
      tool_response: { output: 'x'.repeat(400 * 1024) },
    });

    const first = runCli(ctx, ['hook', 'desktop-notice'], { input: payload, env: noIdEnv });
    assert.strictEqual(first.status, 0, first.stderr);
    assert.ok(JSON.parse(first.stdout).additionalContext.includes('commit and push your work branch.'));
    assert.ok(fs.existsSync(desktopnotice.markerPath(ctx, 'large-400k')));

    const again = runCli(ctx, ['hook', 'desktop-notice'], { input: payload, env: noIdEnv });
    assert.strictEqual(again.status, 0, again.stderr);
    assert.strictEqual(again.stdout, '');
  });
});

test('K3: a 2 MB tool output is drained whole: no broken pipe, exit 0, and the second call is silent', async function () {
  await withTempCtx(async function (ctx) {
    journal.open(ctx, { target: 'beta', nowMs: Date.now() - 5000 });
    const noIdEnv = { CLAUDE_SESSION_ID: '' };
    const payload = JSON.stringify({
      session_id: 'large-2mb',
      hook_event_name: 'PostToolUse',
      tool_response: { output: 'y'.repeat(2 * 1024 * 1024) },
    });

    const results = ['warn', 'silent'].map(function (expected) {
      const res = runCli(ctx, ['hook', 'desktop-notice'], { input: payload, env: noIdEnv });
      assert.strictEqual(res.error, undefined, res.error && res.error.message);
      assert.strictEqual(res.status, 0, res.stderr);
      if (expected === 'warn') {
        assert.ok(JSON.parse(res.stdout).additionalContext.includes('commit and push your work branch.'));
      } else {
        assert.strictEqual(res.stdout, '');
      }
      return res;
    });
    assert.strictEqual(results.length, 2);
  });
});

test('K4: a cut input ignores ids inside tool data; the outer id owns the marker', async function () {
  await withTempCtx(async function (ctx) {
    journal.open(ctx, { target: 'beta', nowMs: Date.now() - 5000 });
    const noIdEnv = { CLAUDE_SESSION_ID: '' };

    const onlyInner = JSON.stringify({
      hook_event_name: 'PostToolUse',
      tool_input: { session_id: 'inner-only', text: 'z'.repeat(200 * 1024) },
    });
    const warned = runCli(ctx, ['hook', 'desktop-notice'], { input: onlyInner, env: noIdEnv });
    assert.strictEqual(warned.status, 0, warned.stderr);
    assert.ok(JSON.parse(warned.stdout).additionalContext.includes('commit and push your work branch.'));
    assert.strictEqual(
      fs.existsSync(desktopnotice.noticeDir(ctx)),
      false,
      'a session id inside tool input must not create a marker',
    );

    const nested = JSON.stringify({
      session_id: 'outer-id',
      hook_event_name: 'PostToolUse',
      tool_response: { session_id: 'inner-id', output: 'q'.repeat(200 * 1024) },
    });
    const first = runCli(ctx, ['hook', 'desktop-notice'], { input: nested, env: noIdEnv });
    assert.strictEqual(first.status, 0, first.stderr);
    assert.ok(JSON.parse(first.stdout).additionalContext.includes('commit and push your work branch.'));
    assert.ok(fs.existsSync(desktopnotice.markerPath(ctx, 'outer-id')));
    assert.strictEqual(fs.existsSync(desktopnotice.markerPath(ctx, 'inner-id')), false);

    const again = runCli(ctx, ['hook', 'desktop-notice'], { input: nested, env: noIdEnv });
    assert.strictEqual(again.status, 0, again.stderr);
    assert.strictEqual(again.stdout, '');
  });
});
