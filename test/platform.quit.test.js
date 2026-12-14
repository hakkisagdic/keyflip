// quitClaude on macOS: it sends the quit request, and when the app stays open it reads Claude's own
// dialogs through System Events and presses ONLY the quit confirmation of Claude's own window. Every
// osascript call goes through an injected runner and a fake process list; no real app is touched.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as appctl from '../src/platform.js';

const BUNDLE = 'com.anthropic.claudefordesktop';
const row = (proc, bundle, win, kind, fields, buttons, pid) =>
  [proc, bundle, String(pid || 4242), String(win), kind, String(fields), buttons.join('||')].join('\t') + '\n';

// A fake macOS: `up` is whether Claude runs; `dialogs` is what System Events lists; a press makes the
// app quit. `denied` makes System Events answer with the accessibility error.
function fakeMac(opts) {
  opts = opts || {};
  const calls = [];
  const state = { up: opts.up !== false, presses: [], inspects: 0, quits: 0 };
  const run = function (cmd, args) {
    calls.push([cmd].concat(args));
    assert.strictEqual(cmd, 'osascript', 'only osascript is ever run');
    const script = args.filter((a, i) => args[i - 1] === '-e').join('\n');
    if (/to quit/.test(script)) {
      state.quits++;
      if (opts.quitClosesAlone) state.up = false;
      return { code: 0, stdout: '', stderr: '' };
    }
    if (/application processes whose background only/.test(script)) {
      state.inspects++;
      if (opts.denied) {
        return {
          code: 1,
          stdout: '',
          stderr: 'execution error: osascript is not allowed assistive access. (-25211)',
        };
      }
      return { code: 0, stdout: opts.dialogs || '', stderr: '' };
    }
    if (/on run argv/.test(script)) {
      const argv = args.slice(args.lastIndexOf('-e') + 2);
      state.presses.push(argv);
      state.up = false;
      return { code: 0, stdout: 'pressed', stderr: '' };
    }
    throw new Error('unexpected osascript call: ' + script.slice(0, 80));
  };
  let slept = 0;
  return {
    state: state,
    calls: calls,
    slept: () => slept,
    opts: {
      run: run,
      isRunning: () => state.up,
      sleep: async (ms) => {
        slept += ms;
      },
      waitMs: 5000,
      pollMs: 500,
      graceMs: 500,
    },
  };
}

test('Claude closes by itself: no dialog is read, so no Accessibility permission is needed', async function () {
  const m = fakeMac({ quitClosesAlone: true });
  const r = await appctl.quitClaude('darwin', m.opts);
  assert.strictEqual(r.result, 'closed');
  assert.strictEqual(m.state.inspects, 0);
  assert.strictEqual(m.state.presses.length, 0);
});

test("Claude's own quit confirmation sheet gets the Quit button pressed and the app closes", async function () {
  const m = fakeMac({ dialogs: row('Claude', BUNDLE, 1, 'sheet', 0, ['Cancel', 'Quit']) });
  const r = await appctl.quitClaude('darwin', m.opts);
  assert.strictEqual(r.result, 'closed');
  assert.strictEqual(r.pressed, 'Quit');
  assert.deepStrictEqual(m.state.presses, [['1', 'sheet', 'Quit', '4242']]);
});

test('the real "Claude is still working" sheet: Quit anyway is pressed, never Wait for Claude or Cancel', async function () {
  // The sheet Claude raised on its main window on 1 Dec 2026 while Code sessions ran.
  const m = fakeMac({
    dialogs: row('Claude', BUNDLE, 1, 'sheet', 0, ['Quit anyway', 'Wait for Claude', 'Cancel']),
  });
  const r = await appctl.quitClaude('darwin', m.opts);
  assert.strictEqual(r.result, 'closed');
  assert.strictEqual(r.pressed, 'Quit anyway');
  assert.deepStrictEqual(m.state.presses, [['1', 'sheet', 'Quit anyway', '4242']]);
  assert.strictEqual(appctl.matchQuitButton(['Wait for Claude', 'Cancel']), null);
});

test('the quit request never waits for the reply, so a confirmation sheet cannot block the runner', async function () {
  const m = fakeMac({ dialogs: row('Claude', BUNDLE, 1, 'sheet', 0, ['Quit anyway']) });
  await appctl.quitClaude('darwin', m.opts);
  const byName = m.calls.find((c) => c.join(' ').includes('to quit')).join('\n');
  assert.match(byName, /ignoring application responses/);
  const p = fakeMac({ dialogs: row('Claude', BUNDLE, 1, 'sheet', 0, ['Quit anyway']) });
  await appctl.quitClaude('darwin', Object.assign({}, p.opts, { appPath: '/Apps/Claude.app' }));
  const byPath = p.calls.find((c) => c.join(' ').includes('to quit')).join('\n');
  assert.match(byPath, /ignoring application responses/);
});

test('the localized quit titles are matched (Turkish Çık, German Beenden), whole-title only', async function () {
  for (const title of ['Çık', 'Beenden', 'Yine de Çık']) {
    const m = fakeMac({ dialogs: row('Claude', BUNDLE, 2, 'dialog', 0, ['İptal', title]) });
    const r = await appctl.quitClaude('darwin', m.opts);
    assert.strictEqual(r.result, 'closed', title);
    assert.deepStrictEqual(m.state.presses, [['2', 'dialog', title, '4242']], title);
  }
  assert.strictEqual(appctl.matchQuitButton(['Cancel', 'Quit and delete everything']), null);
  assert.strictEqual(appctl.matchQuitButton(['quit']), 'quit');
  assert.ok(appctl.QUIT_BUTTON_TITLES.includes('Çık') && appctl.QUIT_BUTTON_TITLES.includes('Kapat'));
});

test("a dialog of ANOTHER process is never pressed: foreign-dialog, with the other app's name", async function () {
  const m = fakeMac({
    dialogs: row('Safari', 'com.apple.Safari', 1, 'dialog', 0, ['Quit', 'Cancel']),
  });
  const r = await appctl.quitClaude('darwin', m.opts);
  assert.strictEqual(r.result, 'foreign-dialog');
  assert.match(r.message, /Safari/);
  assert.match(r.message, /Nothing was changed/);
  assert.strictEqual(m.state.presses.length, 0, 'no button of another app is pressed');
});

test('a process that only calls itself Claude (another bundle id) is foreign too', async function () {
  const m = fakeMac({ dialogs: row('Claude', 'org.example.imposter', 1, 'dialog', 0, ['Quit']) });
  const r = await appctl.quitClaude('darwin', m.opts);
  assert.strictEqual(r.result, 'foreign-dialog');
  assert.strictEqual(m.state.presses.length, 0);
});

test("Claude's own dialog with a text field, or with no quit button, is not pressed", async function () {
  const withField = fakeMac({ dialogs: row('Claude', BUNDLE, 1, 'dialog', 1, ['Quit', 'Cancel']) });
  const a = await appctl.quitClaude('darwin', withField.opts);
  assert.strictEqual(a.result, 'timeout');
  assert.strictEqual(withField.state.presses.length, 0);

  const unknown = fakeMac({ dialogs: row('Claude', BUNDLE, 1, 'sheet', 0, ['Cancel', 'Delete all chats']) });
  const b = await appctl.quitClaude('darwin', unknown.opts);
  assert.strictEqual(b.result, 'timeout');
  assert.match(b.message, /does not treat as a quit confirmation/);
  assert.strictEqual(unknown.state.presses.length, 0);
});

test('missing Accessibility permission: the exact settings path, result needs-accessibility, nothing written', async function () {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'keyflip-quit-'));
  try {
    fs.writeFileSync(path.join(home, 'login.json'), '{"keep":"me"}');
    const snap = () => fs.readdirSync(home).sort().join(',') + fs.readFileSync(path.join(home, 'login.json'), 'utf8');
    const before = snap();
    const m = fakeMac({ denied: true });
    const r = await appctl.quitClaude('darwin', m.opts);
    assert.strictEqual(r.result, 'needs-accessibility');
    assert.match(r.message, /System Settings > Privacy & Security > Accessibility/);
    assert.strictEqual(m.state.presses.length, 0);
    assert.strictEqual(m.state.up, true, 'it never pretends the app closed');
    assert.strictEqual(snap(), before);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('an app that never closes: a bounded wait, a clear timeout, no press', async function () {
  const m = fakeMac({ dialogs: '' });
  const r = await appctl.quitClaude('darwin', m.opts);
  assert.strictEqual(r.result, 'timeout');
  assert.match(r.message, /did not close within 5 s, so nothing was changed/);
  assert.ok(m.slept() <= 5500, 'the wait is bounded by waitMs, slept ' + m.slept());
  assert.strictEqual(m.state.presses.length, 0);
});

test('Linux and Windows keep their behaviour, now as a structured result', async function () {
  const none = () => ({ code: 0, stdout: '', stderr: '' });
  const linux = await appctl.quitClaude('linux', { run: none });
  assert.strictEqual(linux.result, 'unsupported');
  const win = await appctl.quitClaude('win32', { run: none });
  assert.strictEqual(win.result, 'closed');
});

test('parseDialogRows reads the inspect script output and flags only Claude itself as own', function () {
  const rows = appctl.parseDialogRows(
    row('Claude', BUNDLE, 1, 'sheet', 0, ['Cancel', 'Quit']) +
      row('Finder', 'com.apple.finder', 3, 'dialog', 2, ['OK']),
  );
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(rows[0].own, true);
  assert.deepStrictEqual(rows[0].buttons, ['Cancel', 'Quit']);
  assert.strictEqual(rows[1].own, false);
  assert.strictEqual(rows[1].textFields, 2);
});

test('with several Claude processes (handover) only the named pids are Claude, and the quit names the bundle by path', async function () {
  const clone = fakeMac({ dialogs: row('Claude', BUNDLE, 1, 'sheet', 0, ['Quit'], 200) });
  const a = await appctl.quitClaude(
    'darwin',
    Object.assign({}, clone.opts, { pids: [100], appPath: '/Apps/Claude.app' }),
  );
  assert.strictEqual(a.result, 'foreign-dialog', "a dialog of the other instance's pid is not pressed");
  assert.strictEqual(clone.state.presses.length, 0);
  const quitCall = clone.calls.find((c) => c.join(' ').includes('to quit'));
  assert.ok(quitCall.includes('/Apps/Claude.app'), 'the quit addresses the bundle by path');
  assert.ok(!quitCall.join(' ').includes('application "Claude"'));

  const main = fakeMac({ dialogs: row('Claude', BUNDLE, 1, 'sheet', 0, ['Quit'], 100) });
  const b = await appctl.quitClaude('darwin', Object.assign({}, main.opts, { pids: [100] }));
  assert.strictEqual(b.result, 'closed');
  assert.deepStrictEqual(main.state.presses, [['1', 'sheet', 'Quit', '100']]);
});

test('wall clock bounds the quit wait when osascript inspect calls are slow', async function () {
  let t = 0;
  let slept = 0;
  const sleepSteps = [];
  let inspects = 0;
  let quitTimeout = null;
  const inspectTimeouts = [];
  const r = await appctl.quitClaude('darwin', {
    now: () => t,
    waitMs: 5000,
    pollMs: 500,
    graceMs: 500,
    isRunning: () => true,
    sleep: async (ms) => {
      slept += ms;
      sleepSteps.push(ms);
      t += ms;
    },
    run: (_cmd, args, _input, callOpts) => {
      const script = args.filter((_a, i) => args[i - 1] === '-e').join('\n');
      if (/to quit/.test(script)) {
        quitTimeout = callOpts && callOpts.timeoutMs;
        return { code: 0, stdout: '', stderr: '' };
      }
      if (/application processes whose background only/.test(script)) {
        inspects++;
        inspectTimeouts.push(callOpts && callOpts.timeoutMs);
        t += 2000;
        return { code: 0, stdout: '', stderr: '' };
      }
      throw new Error('unexpected osascript call: ' + script.slice(0, 80));
    },
  });
  assert.strictEqual(r.result, 'timeout');
  assert.strictEqual(inspects, 2);
  assert.strictEqual(t, 5000);
  assert.strictEqual(slept, 1000);
  assert.deepStrictEqual(sleepSteps, [500, 500]);
  assert.strictEqual(quitTimeout, 5000);
  assert.deepStrictEqual(inspectTimeouts, [4500, 2000]);
});

test('slow quit request and isRunning count against waitMs, and the last sleep is clamped to remaining time', async function () {
  let t = 0;
  let slept = 0;
  let inspects = 0;
  const r = await appctl.quitClaude('darwin', {
    now: () => t,
    waitMs: 1200,
    pollMs: 500,
    graceMs: 500,
    isRunning: () => {
      t += 200;
      return true;
    },
    sleep: async (ms) => {
      slept += ms;
      t += ms;
    },
    run: (_cmd, args) => {
      const script = args.filter((_a, i) => args[i - 1] === '-e').join('\n');
      if (/to quit/.test(script)) {
        t += 300;
        return { code: 0, stdout: '', stderr: '' };
      }
      if (/application processes whose background only/.test(script)) {
        inspects++;
        t += 100;
        return { code: 0, stdout: '', stderr: '' };
      }
      throw new Error('unexpected osascript call: ' + script.slice(0, 80));
    },
  });
  assert.strictEqual(r.result, 'timeout');
  assert.strictEqual(inspects, 1);
  assert.strictEqual(slept, 500);

  let t2 = 0;
  const steps = [];
  const r2 = await appctl.quitClaude('darwin', {
    now: () => t2,
    waitMs: 1200,
    pollMs: 500,
    graceMs: 500,
    isRunning: () => true,
    sleep: async (ms) => {
      steps.push(ms);
      t2 += ms;
    },
    run: () => ({ code: 0, stdout: '', stderr: '' }),
  });
  assert.strictEqual(r2.result, 'timeout');
  assert.deepStrictEqual(steps, [500, 500, 200]);
  assert.strictEqual(t2, 1200);
});

test('a timed-out or failed inspect does not erase a previously observed foreign dialog', async function () {
  let t = 0;
  let inspects = 0;
  const r = await appctl.quitClaude('darwin', {
    now: () => t,
    waitMs: 2000,
    pollMs: 500,
    graceMs: 500,
    isRunning: () => true,
    sleep: async (ms) => {
      t += ms;
    },
    run: (_cmd, args) => {
      const script = args.filter((_a, i) => args[i - 1] === '-e').join('\n');
      if (/to quit/.test(script)) return { code: 0, stdout: '', stderr: '' };
      if (/application processes whose background only/.test(script)) {
        inspects++;
        if (inspects === 1) {
          return { code: 0, stdout: row('Safari', 'com.apple.Safari', 1, 'dialog', 0, ['Quit', 'Cancel']), stderr: '' };
        }
        t += 1500;
        return { code: 1, stdout: '', stderr: '', timedOut: true };
      }
      throw new Error('unexpected osascript call: ' + script.slice(0, 80));
    },
  });
  assert.strictEqual(r.result, 'foreign-dialog');
  assert.match(r.message, /Safari/);
});

test('a press is skipped once inspect exhausts the deadline, and a timed-out press does not report pressed', async function () {
  let tA = 0;
  let pressesA = 0;
  const rA = await appctl.quitClaude('darwin', {
    now: () => tA,
    waitMs: 1000,
    pollMs: 500,
    graceMs: 500,
    isRunning: () => true,
    sleep: async (ms) => {
      tA += ms;
    },
    run: (_cmd, args) => {
      const script = args.filter((_a, i) => args[i - 1] === '-e').join('\n');
      if (/to quit/.test(script)) return { code: 0, stdout: '', stderr: '' };
      if (/application processes whose background only/.test(script)) {
        tA += 600;
        return { code: 0, stdout: row('Claude', BUNDLE, 1, 'sheet', 0, ['Cancel', 'Quit']), stderr: '' };
      }
      if (/on run argv/.test(script)) {
        pressesA++;
        return { code: 0, stdout: 'pressed', stderr: '' };
      }
      throw new Error('unexpected osascript call: ' + script.slice(0, 80));
    },
  });
  assert.strictEqual(rA.result, 'timeout');
  assert.strictEqual(pressesA, 0);

  let tB = 0;
  let pressesB = 0;
  const rB = await appctl.quitClaude('darwin', {
    now: () => tB,
    waitMs: 2000,
    pollMs: 500,
    graceMs: 500,
    isRunning: () => true,
    sleep: async (ms) => {
      tB += ms;
    },
    run: (_cmd, args) => {
      const script = args.filter((_a, i) => args[i - 1] === '-e').join('\n');
      if (/to quit/.test(script)) return { code: 0, stdout: '', stderr: '' };
      if (/application processes whose background only/.test(script)) {
        return { code: 0, stdout: row('Claude', BUNDLE, 1, 'sheet', 0, ['Cancel', 'Quit']), stderr: '' };
      }
      if (/on run argv/.test(script)) {
        pressesB++;
        tB += 1500;
        return { code: 1, stdout: '', stderr: '', timedOut: true };
      }
      throw new Error('unexpected osascript call: ' + script.slice(0, 80));
    },
  });
  assert.strictEqual(rB.result, 'timeout');
  assert.strictEqual(pressesB, 1);
  assert.strictEqual(rB.pressed, undefined);
});

test('default real wall clock bounds wait without injected now or sleep', async function () {
  let inspects = 0;
  const r = await appctl.quitClaude('darwin', {
    waitMs: 100,
    pollMs: 20,
    graceMs: 0,
    isRunning: () => true,
    run: (_cmd, args) => {
      const script = args.filter((_a, i) => args[i - 1] === '-e').join('\n');
      if (/to quit/.test(script)) return { code: 0, stdout: '', stderr: '' };
      if (/application processes whose background only/.test(script)) {
        inspects++;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 70);
        return { code: 0, stdout: '', stderr: '' };
      }
      throw new Error('unexpected osascript call: ' + script.slice(0, 80));
    },
  });
  assert.strictEqual(r.result, 'timeout');
  assert.ok(inspects <= 2, 'expected inspects <= 2, got ' + inspects);
});
