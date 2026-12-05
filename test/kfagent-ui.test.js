import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeCtx } from './helpers.js';
import * as config from '../src/config.js';
import * as profiles from '../src/profiles.js';
import * as rules from '../src/kfagent/rules.js';
import * as guard from '../src/kfagent/guard.js';
import * as ui from '../src/kfagent/ui.js';
import * as desktopflow from '../src/kfagent/desktopflow.js';
import * as desktoprestart from '../src/desktoprestart.js';
import * as log from '../src/log.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'ax');

function loadFixture(name) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8'));
}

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

function collectFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.forEach(function (e) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push.apply(out, collectFiles(p));
    else out.push(p);
  });
  return out;
}

// ---- K1: hard boundary refuses password fields, challenge URLs, and account creation ----

test('K1: hard boundary refuses password field, Google challenge, and Create account fixtures', async function () {
  await withTempCtx(async function (ctx) {
    const calls = [];
    const fixtures = {
      password: loadFixture('password-field.json'),
      challenge: loadFixture('google-challenge.json'),
      create: loadFixture('create-account.json'),
      chooser: loadFixture('google-account-chooser.json'),
    };
    let activeFixture = fixtures.password;

    const fakeRun = function (cmd, args) {
      calls.push({ cmd: cmd, args: args });
      if (args[0] === 'snapshot') {
        return { code: 0, stdout: JSON.stringify(activeFixture), stderr: '' };
      }
      throw new Error('click/type must never be called when guard rejects: ' + args.join(' '));
    };

    const driver = ui.createDriver({
      which: () => '/fake/bin/agent-desktop',
      run: fakeRun,
    });
    const desktopUi = ui.createDesktopUi(ctx, {
      which: () => '/fake/bin/agent-desktop',
      run: fakeRun,
      decide: async () => ({
        point: 'K4',
        choice: 'safe-confirm',
        rule: 'needs-person',
        model: 'safe-confirm',
        shadow: false,
      }),
    });

    // 1. Password field (AXSecureTextField)
    activeFixture = fixtures.password;
    const pwRes = await desktopUi.handleScreen(ctx, 'Google Chrome');
    assert.strictEqual(pwRes.outcome, 'needs-person');
    assert.strictEqual(pwRes.denied, true);
    const pwClick = await driver.click('@e3', { app: 'Google Chrome', tree: ui.normalizeTree(fixtures.password) });
    assert.strictEqual(pwClick.outcome, 'needs-person');
    assert.strictEqual(pwClick.denied, true);

    // 2. Google challenge URL + Verify it's you / 2-Step text
    activeFixture = fixtures.challenge;
    const chRes = await desktopUi.handleScreen(ctx, 'Google Chrome');
    assert.strictEqual(chRes.outcome, 'needs-person');
    assert.strictEqual(chRes.denied, true);
    assert.strictEqual(guard.isChallengeUrl(fixtures.challenge.data.url), true);
    assert.strictEqual(guard.isChallengeUrl(fixtures.chooser.data.url), false);

    // 3. Create account / Sign up / Hesap oluştur buttons
    activeFixture = fixtures.create;
    const caRes = await desktopUi.handleScreen(ctx, 'Claude');
    assert.strictEqual(caRes.outcome, 'needs-person');
    assert.strictEqual(caRes.denied, true);
    const trClick = await driver.click('@e1', {
      app: 'Claude',
      label: 'Hesap oluştur',
      tree: ui.normalizeTree({
        data: { app: 'Claude', tree: [{ ref: '@e1', role: 'AXButton', name: 'Hesap oluştur' }] },
      }),
    });
    assert.strictEqual(trClick.outcome, 'needs-person');
    assert.strictEqual(trClick.denied, true);

    // Only snapshot calls ever ran; zero click/type calls
    assert.ok(calls.every((c) => c.args[0] === 'snapshot'));

    // Even if a model tries to return 'safe-confirm' on K4, rules.decide refuses to override hard boundary
    const ruleGuard = await rules.decide(
      'K4',
      { hasSecureField: true, buttons: ['Quit'] },
      {
        decisionModel: 'fake-model',
        shadow: false,
        loadJudge: async () => ({ judge: async () => 'safe-confirm' }),
      },
    );
    assert.strictEqual(ruleGuard.choice, 'needs-person');
  });
});

// ---- K2: quit confirm, SSO, Google account chooser, and single-retry on STALE_REF / AMBIGUOUS_TARGET ----

test('K2: quit confirmation, desktop SSO, and Google account chooser click expected refs', async function () {
  await withTempCtx(async function (ctx) {
    profiles.write(ctx.configDir, { name: 'alpha', email: 'user@example.test' });

    const fixtures = {
      quit: loadFixture('quit-confirm.json'),
      login: loadFixture('desktop-login.json'),
      chooser: loadFixture('google-account-chooser.json'),
    };
    let current = fixtures.quit;
    const clicked = [];

    const fakeRun = function (_cmd, args) {
      if (args[0] === 'snapshot') {
        return { code: 0, stdout: JSON.stringify(current), stderr: '' };
      }
      if (args[0] === 'click') {
        clicked.push(args[1]);
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };

    const desktopUi = ui.createDesktopUi(ctx, {
      which: () => '/fake/bin/agent-desktop',
      run: fakeRun,
    });

    // Quit confirm -> @e2
    const dlg = await desktopUi.inspectDialog(ctx);
    assert.strictEqual(dlg.safeButton, 'Quit');
    const qClick = await desktopUi.clickButton(ctx, dlg.safeButton);
    assert.strictEqual(qClick.ok, true);
    assert.strictEqual(clicked[0], '@e2');

    // Desktop login -> clicks Continue with Google (@e2), refuses Create account (@e4)
    current = fixtures.login;
    const ssoRes = await desktopUi.clickSso(ctx);
    assert.strictEqual(ssoRes.ok, true);
    assert.strictEqual(clicked[1], '@e2');
    const forbiddenClick = await desktopUi.click('@e4', {
      app: 'Claude',
      tree: ui.normalizeTree(fixtures.login),
    });
    assert.strictEqual(forbiddenClick.denied, true);
    assert.strictEqual(forbiddenClick.outcome, 'needs-person');
    assert.strictEqual(clicked.length, 2);

    // Google account chooser -> clicks user@example.test (@e2), stops on missing email
    current = fixtures.chooser;
    const pickRes = await desktopUi.pickGoogleAccount(ctx, 'alpha');
    assert.strictEqual(pickRes.ok, true);
    assert.strictEqual(pickRes.outcome, 'picked');
    assert.strictEqual(clicked[2], '@e2');

    const missRes = await desktopUi.pickGoogleAccount(ctx, { email: 'missing@example.test' });
    assert.strictEqual(missRes.ok, false);
    assert.strictEqual(missRes.outcome, 'needs-person');
    assert.strictEqual(clicked.length, 3);
  });
});

test('K2: STALE_REF and AMBIGUOUS_TARGET refresh snapshot once, re-run guard, and never loop', async function () {
  // 1. STALE_REF -> refresh -> new ref succeeds (1 retry)
  let snapCount = 0;
  const clickRefs = [];
  const driver1 = ui.createDriver({
    which: () => '/fake/bin/agent-desktop',
    run: function (_cmd, args) {
      if (args[0] === 'snapshot') {
        snapCount++;
        const ref = snapCount === 1 ? '@e2' : '@e9';
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { app: 'Claude', window: 'Quit Claude?', tree: [{ ref: ref, role: 'AXButton', name: 'Quit' }] },
          }),
        };
      }
      if (args[0] === 'click') {
        clickRefs.push(args[1]);
        if (args[1] === '@e2') {
          return { code: 1, stdout: JSON.stringify({ ok: false, code: 'STALE_REF' }) };
        }
        return { code: 0, stdout: JSON.stringify({ ok: true }) };
      }
      return { code: 1, stdout: '' };
    },
  });

  await driver1.snapshot('Claude');
  const r1 = await driver1.click('@e2', { app: 'Claude', label: 'Quit' });
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r1.retried, true);
  assert.deepStrictEqual(clickRefs, ['@e2', '@e9']);
  assert.strictEqual(snapCount, 2);

  // 2. AMBIGUOUS_TARGET -> refreshed tree is now a password screen -> guard denies retry
  const clickRefs2 = [];
  const driver2 = ui.createDriver({
    which: () => '/fake/bin/agent-desktop',
    run: function (_cmd, args) {
      if (args[0] === 'snapshot') {
        return { code: 0, stdout: JSON.stringify(loadFixture('password-field.json')) };
      }
      if (args[0] === 'click') {
        clickRefs2.push(args[1]);
        return { code: 1, stdout: JSON.stringify({ ok: false, code: 'AMBIGUOUS_TARGET' }) };
      }
      return { code: 1, stdout: '' };
    },
  });
  const r2 = await driver2.click('@e3', {
    app: 'Google Chrome',
    label: 'Next',
    tree: ui.normalizeTree(loadFixture('google-account-chooser.json')),
  });
  assert.strictEqual(r2.ok, false);
  assert.strictEqual(r2.denied, true);
  assert.strictEqual(r2.outcome, 'needs-person');
  assert.strictEqual(clickRefs2.length, 1);

  // 3. Persistent STALE_REF stops after 1 retry
  let clickAttempts = 0;
  const driver3 = ui.createDriver({
    which: () => '/fake/bin/agent-desktop',
    run: function (_cmd, args) {
      if (args[0] === 'snapshot') {
        return { code: 0, stdout: JSON.stringify(loadFixture('quit-confirm.json')) };
      }
      clickAttempts++;
      return { code: 1, stdout: JSON.stringify({ ok: false, code: 'STALE_REF' }) };
    },
  });
  await driver3.snapshot('Claude');
  const r3 = await driver3.click('@e2', { app: 'Claude', label: 'Quit' });
  assert.strictEqual(r3.ok, false);
  assert.strictEqual(r3.retried, true);
  assert.strictEqual(clickAttempts, 2);
});

// ---- K3: typeFixed only accepts fixed table keys and passes via stdin ----

test('K3: typeFixed passes fixed-table text via --stdin and rejects arbitrary/prototype/secure inputs', async function () {
  const seen = [];
  const driver = ui.createDriver({
    which: () => '/fake/bin/agent-desktop',
    run: function (_cmd, args, input) {
      seen.push({ args: args, input: input });
      return { code: 0, stdout: JSON.stringify({ ok: true }) };
    },
  });

  const okRes = await driver.typeFixed('@e1', 'claude_url', {
    app: 'Google Chrome',
    tree: ui.normalizeTree({
      data: { app: 'Google Chrome', tree: [{ ref: '@e1', role: 'AXTextField', name: 'Address' }] },
    }),
  });
  assert.strictEqual(okRes.ok, true);
  assert.deepStrictEqual(seen[0].args, ['type', '@e1', '--stdin']);
  assert.strictEqual(seen[0].input, 'https://claude.ai');
  assert.strictEqual(seen[0].args.includes('https://claude.ai'), false);

  for (const badKey of ['arbitrary text', 'user@example.test', '__proto__', 'toString', 'constructor', '']) {
    const r = await driver.typeFixed('@e1', badKey);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.denied, true);
    assert.strictEqual(r.outcome, 'needs-person');
  }

  // Valid key targeting AXSecureTextField must still be refused
  const pwRes = await driver.typeFixed('@e2', 'confirm_quit', {
    app: 'Google Chrome',
    tree: ui.normalizeTree(loadFixture('password-field.json')),
  });
  assert.strictEqual(pwRes.ok, false);
  assert.strictEqual(pwRes.denied, true);
  assert.strictEqual(pwRes.outcome, 'needs-person');
  assert.strictEqual(seen.length, 1);
});

// ---- K4: missing agent-desktop degrades to available:false and flow marks steps skipped ----

test('K4: without agent-desktop module returns available:false and desktopflow skips UI steps cleanly', async function () {
  await withTempCtx(async function (ctx) {
    const drv = ui.createDriver({ which: () => null });
    assert.strictEqual(drv.available, false);
    const snap = await drv.snapshot('Claude');
    assert.strictEqual(snap.available, false);
    assert.strictEqual(snap.ok, false);

    const dui = ui.createDesktopUi(ctx, { which: () => null });
    assert.strictEqual(dui.available, false);

    // Without ui, desktopflow marks notice and resume skipped and completes cleanly
    config.set(ctx, 'desktop.agent', true);
    let running = true;
    const r = await desktoprestart.processPending(ctx, {
      which: () => null,
      isRunning: () => running,
      quit: () => {
        running = false;
      },
      open: () => {
        running = true;
      },
      hasDesktopLogin: () => true,
      desktopAccount: () => 'alpha',
      kinds: { account: () => ({ ok: true }) },
      waitMs: 20,
      pollMs: 5,
    });
    assert.strictEqual(r.state, 'none');

    // Run a real flow via desktopflow.runTick when ui is unavailable (omitted)
    let detectCalls = 0;
    let flowRunning = false;
    const tickRes = await desktopflow.runTick(ctx, {
      target: 'beta',
      isRunning: () => flowRunning,
      open: () => {
        flowRunning = true;
      },
      hasProfile: () => true,
      apply: () => ({ ok: true }),
      detect: () => {
        detectCalls++;
        return detectCalls === 1 ? { org: 'org-alpha', profile: 'alpha' } : { org: 'org-beta', profile: 'beta' };
      },
      consolidate: () => ({ ok: true }),
      sessions: () => [],
      notify: async () => {},
      waitMs: 20,
      openWaitMs: 20,
      pollMs: 5,
    });
    assert.strictEqual(tickRes.result, 'completed');
    assert.strictEqual(tickRes.journal.steps.notice.status, 'skipped');
    assert.strictEqual(tickRes.journal.steps.resume.status, 'skipped');
  });
});

// ---- Unknown screen invokes decide('K4', ...) ----

test('unknown screen calls decide K4 and returns its decision', async function () {
  await withTempCtx(async function (ctx) {
    const seen = [];
    const desktopUi = ui.createDesktopUi(ctx, {
      which: () => '/fake/bin/agent-desktop',
      run: () => ({ code: 0, stdout: JSON.stringify(loadFixture('unknown-dialog.json')) }),
      decide: async function (point, state) {
        seen.push({ point: point, buttons: state.buttons });
        return { point: point, choice: 'unknown', rule: 'unknown', model: null, shadow: true, source: 'rule' };
      },
    });
    const res = await desktopUi.handleScreen(ctx, 'Claude');
    assert.strictEqual(res.kind, 'unknown');
    assert.strictEqual(res.outcome, 'unknown');
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].point, 'K4');
    assert.deepStrictEqual(seen[0].buttons, ['Remind Me Later', 'Install Update']);
  });
});

// ---- OCR: platform/swiftc checks, injected runner, temp PNG cleanup even on throw ----

test('OCR: returns available:false on non-darwin or missing swiftc, parses lines, and deletes temp PNG on throw', async function () {
  const nonDarwin = await ui.ocrImage('/tmp/none.png', { platform: 'linux', swiftc: '/usr/bin/swiftc' });
  assert.strictEqual(nonDarwin.available, false);

  const noSwiftc = await ui.ocrImage('/tmp/none.png', { platform: 'darwin', which: () => null });
  assert.strictEqual(noSwiftc.available, false);

  const ran = [];
  let createdPngDir = null;
  const okOcr = await ui.readScreenshotText({
    platform: 'darwin',
    which: (n) => (n === 'swiftc' ? '/usr/bin/swiftc' : null),
    capture: function (pngPath) {
      createdPngDir = path.dirname(pngPath);
      fs.writeFileSync(pngPath, Buffer.from('PNG'));
    },
    run: function (cmd, args) {
      ran.push({ cmd: cmd, args: args });
      if (cmd === '/usr/bin/swiftc') return { code: 0, stdout: '', stderr: '' };
      return { code: 0, stdout: JSON.stringify({ lines: ['Line 1', 'Line 2'] }), stderr: '' };
    },
  });
  assert.strictEqual(okOcr.available, true);
  assert.strictEqual(okOcr.ok, true);
  assert.deepStrictEqual(okOcr.lines, ['Line 1', 'Line 2']);
  assert.ok(ran[0].args[0].endsWith(path.join('src', 'kfagent', 'ocr.swift')));
  assert.strictEqual(fs.existsSync(createdPngDir), false, 'temp PNG dir removed after read');

  // Even when runner throws, temp PNG dir must be removed in finally
  let thrownPngDir = null;
  await assert.rejects(async function () {
    await ui.readScreenshotText({
      platform: 'darwin',
      which: (n) => (n === 'swiftc' ? '/usr/bin/swiftc' : null),
      capture: function (pngPath) {
        thrownPngDir = path.dirname(pngPath);
        fs.writeFileSync(pngPath, Buffer.from('PNG'));
      },
      run: function () {
        throw new Error('boom-ocr');
      },
    });
  }, /boom-ocr/);
  assert.ok(thrownPngDir);
  assert.strictEqual(fs.existsSync(thrownPngDir), false, 'temp PNG dir removed even when runner throws');
});

test(
  'OCR smoke (darwin local, skipped by default unless KEYFLIP_RUN_SWIFT_SMOKE=1)',
  {
    skip:
      process.platform !== 'darwin'
        ? 'macOS-only: Vision OCR smoke'
        : process.env.KEYFLIP_RUN_SWIFT_SMOKE !== '1'
          ? 'opt-in: set KEYFLIP_RUN_SWIFT_SMOKE=1 to run'
          : false,
  },
  async function () {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-ocr-smoke-'));
    try {
      // Minimal 1x1 transparent PNG
      const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
      const pngPath = path.join(tmpDir, 'dot.png');
      fs.writeFileSync(pngPath, Buffer.from(pngB64, 'base64'));
      const r = await ui.ocrImage(pngPath, { platform: 'darwin', swiftc: '/usr/bin/swiftc' });
      assert.strictEqual(r.ok, true);
      assert.ok(Array.isArray(r.lines));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  },
);

// ---- Privacy & K6: no AX tree/text/email leaks + desktoprestart default UI wiring ----

test('K6 & privacy: desktoprestart auto-wires createDesktopUi when ui is omitted and never writes AX tree or sentinel text', async function () {
  await withTempCtx(async function (ctx) {
    config.set(ctx, 'desktop.agent', true);
    log.init(ctx.configDir, false);
    const sentinel = 'SENTINEL_AX_TREE_PRIVATE_84729';
    const quitFixtureWithSentinel = {
      ok: true,
      data: {
        app: 'Claude',
        window: 'Quit Claude? ' + sentinel,
        tree: [
          { ref: '@e1', role: 'AXStaticText', name: 'Chat draft: ' + sentinel + ' for user@example.test' },
          { ref: '@e2', role: 'AXButton', name: 'Quit' },
          { ref: '@e3', role: 'AXButton', name: 'Cancel' },
        ],
      },
    };

    let running = true;
    let currentOrg = 'org-alpha';
    let currentProfile = 'alpha';
    const uiCalls = [];

    desktoprestart.request(ctx, { kind: 'account', target: 'beta', email: 'user@example.test' });

    const r = await desktoprestart.processPending(ctx, {
      which: (name) => (name === 'agent-desktop' ? '/fake/bin/agent-desktop' : null),
      uiRun: function (_cmd, args) {
        uiCalls.push(args);
        if (args[0] === 'snapshot') {
          return { code: 0, stdout: JSON.stringify(quitFixtureWithSentinel), stderr: '' };
        }
        if (args[0] === 'click' && args[1] === '@e2') {
          running = false;
          return { code: 0, stdout: JSON.stringify({ ok: true }) };
        }
        return { code: 1, stdout: '' };
      },
      isRunning: () => running,
      quit: () => {
        // Initial graceful quit ignored until dialog Quit button (@e2) is clicked
      },
      open: () => {
        running = true;
      },
      hasDesktopLogin: () => true,
      detect: () => ({ org: currentOrg, profile: currentProfile }),
      kinds: {
        account: (_c, target) => {
          currentOrg = 'org-' + target;
          currentProfile = target;
          return { ok: true };
        },
      },
      notify: async () => {},
      waitMs: 10,
      pollMs: 5,
    });

    assert.strictEqual(r.state, 'restarted');
    assert.ok(uiCalls.some((a) => a[0] === 'click' && a[1] === '@e2'));

    // Reset log state so future tests don't append to this temp configDir
    log.init(null, false);

    // Confirm real log output was written and scanned alongside journal/config files
    const logPath = path.join(ctx.configDir, 'logs', 'keyflip.log');
    assert.strictEqual(fs.existsSync(logPath), true, 'expected keyflip.log to be written');

    // Sentinel and email must never appear in any file written under ctx.configDir
    const files = collectFiles(ctx.configDir);
    assert.ok(files.length > 0);
    files.forEach(function (fp) {
      const content = fs.readFileSync(fp, 'utf8');
      assert.strictEqual(content.includes(sentinel), false, 'sentinel leaked into ' + fp);
      assert.strictEqual(content.includes('user@example.test'), false, 'email leaked into ' + fp);
    });
  });
});

test('driver.readText returns AX lines/text and injected log receives only step/label/result', async function () {
  const sentinel = 'SENTINEL_READTEXT_PRIVATE_91234';
  const logs = [];
  const driver = ui.createDriver({
    which: () => '/fake/bin/agent-desktop',
    log: (msg) => logs.push(msg),
    run: function (_cmd, args) {
      assert.deepStrictEqual(args, ['snapshot', '--app', 'Claude', '-i', '--compact']);
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          data: {
            app: 'Claude',
            window: 'Claude ' + sentinel,
            tree: [
              { ref: '@e1', role: 'AXStaticText', name: 'Draft for user@example.test' },
              { ref: '@e2', role: 'AXButton', name: 'Quit' },
            ],
          },
        }),
        stderr: '',
      };
    },
  });

  const res = await driver.readText('Claude');
  assert.strictEqual(res.available, true);
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.source, 'ax');
  assert.ok(res.lines.some((l) => l.includes(sentinel)));
  assert.ok(res.text.includes('Draft for user@example.test'));
  assert.strictEqual(logs.length, 1);
  assert.strictEqual(logs[0], 'ui: snapshot Claude -> ok');
  assert.strictEqual(logs[0].includes(sentinel), false);
  assert.strictEqual(logs[0].includes('user@example.test'), false);
});
