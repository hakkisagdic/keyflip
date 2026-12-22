// quitClaude on macOS: it sends the quit request, and when the app stays open it reads Claude's own
// dialogs through System Events and presses ONLY the quit confirmation of Claude's own window. Every
// osascript call goes through an injected runner and a fake process list; no real app is touched.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as appctl from '../src/platform.js';
import { slow } from './helpers.js';

const BUNDLE = 'com.anthropic.claudefordesktop';
const row = (proc, bundle, win, kind, fields, buttons, pid) =>
  [proc, bundle, String(pid || 4242), String(win), kind, String(fields), buttons.join('||')].join('\t') + '\n';
const osaScript = (args) => args.filter((_a, i) => args[i - 1] === '-e').join('\n');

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

test('a quit title with a Turkish dotted capital I or a combining dot is matched and returned as shown', function () {
  for (const title of ['QU\u0130T', 'Qui\u0307t Anyway', ' SAL\u0130R ']) {
    assert.strictEqual(appctl.matchQuitButton(['Cancel', title]), title);
  }
  assert.strictEqual(appctl.matchQuitButton(['\u0130ptal', 'QU\u0130T and discard', null]), null);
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

// ---- FAB-4822 second slice: a process check needs a limit and three answers ----------------------

function fakeOsascript(state) {
  state.quits = 0;
  state.run = function (cmd, args) {
    if (cmd === 'sh') return state.process();
    const script = osaScript(args);
    if (/to quit/.test(script)) {
      state.quits++;
      return { code: 0, stdout: '', stderr: '' };
    }
    if (/application processes whose background only/.test(script)) return { code: 0, stdout: '', stderr: '' };
    throw new Error('unexpected osascript call: ' + script.slice(0, 80));
  };
  return state;
}

test('K1: a clock that runs out between the press check and the press starts no press', async function () {
  let armed = false;
  let phase = 0;
  let presses = 0;
  const r = await appctl.quitClaude('darwin', {
    now: function () {
      if (!armed) return 0;
      phase++;
      return phase === 1 ? 900 : 1400;
    },
    waitMs: 1000,
    pollMs: 500,
    graceMs: 0,
    isRunning: () => true,
    sleep: async function () {},
    run: function (_cmd, args) {
      const script = osaScript(args);
      if (/to quit/.test(script)) return { code: 0, stdout: '', stderr: '' };
      if (/application processes whose background only/.test(script)) {
        armed = true;
        return { code: 0, stdout: row('Claude', BUNDLE, 1, 'sheet', 0, ['Cancel', 'Quit']), stderr: '' };
      }
      if (/on run argv/.test(script)) {
        presses++;
        return { code: 0, stdout: 'pressed', stderr: '' };
      }
      throw new Error('unexpected osascript call: ' + script.slice(0, 80));
    },
  });
  assert.strictEqual(r.result, 'timeout');
  assert.strictEqual(presses, 0, 'the press must not start when less than 200 ms are left');
});

test('K2: waitMs 0 still sends one quit request, with a 2000 ms limit', async function () {
  let quits = 0;
  let quitOptions = null;
  const r = await appctl.quitClaude('darwin', {
    waitMs: 0,
    isRunning: () => true,
    run: function (_cmd, args, _input, callOpts) {
      const script = osaScript(args);
      if (/to quit/.test(script)) {
        quits++;
        quitOptions = callOpts;
        return { code: 0, stdout: '', stderr: '' };
      }
      throw new Error('unexpected osascript call: ' + script.slice(0, 80));
    },
  });
  assert.strictEqual(quits, 1);
  assert.ok(quitOptions, 'the quit request carries options');
  assert.strictEqual(quitOptions.timeoutMs, 2000);
  assert.strictEqual(r.result, 'timeout');
});

test('K3: a timed-out or unreadable process check is unknown, so the result is timeout, never closed', async function () {
  const answers = [
    { code: 1, stdout: '', stderr: '', timedOut: true },
    { code: 0, stdout: '', stderr: '' },
  ];
  for (const answer of answers) {
    let t = 0;
    const fake = fakeOsascript({ process: () => answer });
    const r = await appctl.quitClaude('darwin', {
      now: () => t,
      waitMs: 300,
      pollMs: 20,
      graceMs: 0,
      sleep: async function (ms) {
        t += ms;
      },
      run: fake.run,
    });
    assert.strictEqual(r.result, 'timeout', JSON.stringify(answer));
    assert.strictEqual(fake.quits, 1, 'unknown at the first check still asks Claude to quit');
  }
});

test('K4: only a numeric zero means the app is gone; a later zero closes after the quit request', async function () {
  let t0 = 0;
  const zeroFake = fakeOsascript({ process: () => ({ code: 0, stdout: '0\n', stderr: '' }) });
  const zero = await appctl.quitClaude('darwin', {
    now: () => t0,
    waitMs: 100,
    pollMs: 20,
    graceMs: 0,
    sleep: async function (ms) {
      t0 += ms;
    },
    run: zeroFake.run,
  });
  assert.strictEqual(zero.result, 'closed');
  assert.strictEqual(zeroFake.quits, 0, 'a stopped app is never asked to quit');

  let t = 0;
  const counts = ['2\n', '0\n'];
  const fake = fakeOsascript({ process: () => ({ code: 0, stdout: counts.shift() || '0\n', stderr: '' }) });
  const r = await appctl.quitClaude('darwin', {
    now: () => t,
    waitMs: 500,
    pollMs: 20,
    graceMs: 0,
    sleep: async function (ms) {
      t += ms;
    },
    run: fake.run,
  });
  assert.strictEqual(r.result, 'closed');
  assert.strictEqual(fake.quits, 1, 'the quit request was sent before the app answered 0');
});

test('K5: a slow process check cannot stretch the call past one check after waitMs', async function () {
  let t = 0;
  let quits = 0;
  const checkStarts = [];
  const r = await appctl.quitClaude('darwin', {
    now: () => t,
    waitMs: 1200,
    pollMs: 500,
    graceMs: 0,
    sleep: async function (ms) {
      t += ms;
    },
    run: function (cmd, args) {
      if (cmd === 'sh') {
        checkStarts.push(t);
        t += 2000;
        return { code: 0, stdout: '2\n', stderr: '' };
      }
      const script = osaScript(args);
      if (/to quit/.test(script)) {
        quits++;
        return { code: 0, stdout: '', stderr: '' };
      }
      if (/application processes whose background only/.test(script)) return { code: 0, stdout: '', stderr: '' };
      throw new Error('unexpected osascript call: ' + script.slice(0, 80));
    },
  });
  assert.strictEqual(r.result, 'timeout');
  assert.strictEqual(quits, 0, 'the first check used the whole wait, so no osascript is started');
  assert.ok(checkStarts.filter((s) => s >= 1200).length <= 1, 'at most one process check may start after the limit');
  assert.ok(t <= 1200 + 2000, 'the call ends at most one check after the limit, t=' + t);
});

test('K6: a system clock jump back does not stretch the wait', async function () {
  const realNow = Date.now;
  let calls = 0;
  Date.now = function () {
    calls++;
    return realNow() - (calls > 1 ? 120000 : 0);
  };
  try {
    const waitMs = 400 * slow();
    let inspects = 0;
    const started = performance.now();
    const r = await appctl.quitClaude('darwin', {
      waitMs: waitMs,
      pollMs: 10,
      graceMs: 0,
      isRunning: () => true,
      run: function (_cmd, args) {
        const script = osaScript(args);
        if (/to quit/.test(script)) return { code: 0, stdout: '', stderr: '' };
        if (/application processes whose background only/.test(script)) {
          inspects++;
          return { code: 0, stdout: '', stderr: '' };
        }
        throw new Error('unexpected osascript call: ' + script.slice(0, 80));
      },
    });
    const took = performance.now() - started;
    assert.strictEqual(r.result, 'timeout');
    assert.ok(inspects > 0, 'the wait looked at the app at least once');
    assert.ok(took < waitMs + 2000, 'the wait ended near its limit, took ' + took);
  } finally {
    Date.now = realNow;
  }
});

// ---- FAB-4822 fix round: one clock reading, whole-millisecond limits, no call after the wait ----------

test('the first process check gets a whole-millisecond timeout', async function () {
  const limits = [];
  const r = await appctl.quitClaude('darwin', {
    now: () => 0,
    waitMs: 3000.5,
    run: function (cmd, _args, _input, callOpts) {
      if (cmd !== 'sh') throw new Error('unexpected command: ' + cmd);
      limits.push(callOpts && callOpts.timeoutMs);
      if (!Number.isInteger(callOpts && callOpts.timeoutMs)) throw new RangeError('non-integer timeoutMs');
      return { code: 0, stdout: '0\n', stderr: '' };
    },
  });
  assert.strictEqual(r.result, 'closed');
  assert.deepStrictEqual(limits, [3001]);
});

test('the press path reads the clock once: a second reading must not cancel a press the first allowed', async function () {
  let t = 0;
  let pressStage = false;
  let reads = 0;
  let presses = 0;
  const r = await appctl.quitClaude('darwin', {
    now: function () {
      if (!pressStage) return t;
      reads++;
      return reads === 1 ? 700 : 950;
    },
    waitMs: 1000,
    pollMs: 500,
    graceMs: 0,
    isRunning: () => true,
    sleep: async function (ms) {
      t += ms;
    },
    run: function (_cmd, args) {
      const script = osaScript(args);
      if (/to quit/.test(script)) return { code: 0, stdout: '', stderr: '' };
      if (/application processes whose background only/.test(script)) {
        pressStage = true;
        reads = 0;
        return { code: 0, stdout: row('Claude', BUNDLE, 1, 'sheet', 0, ['Cancel', 'Quit']), stderr: '' };
      }
      if (/on run argv/.test(script)) {
        presses++;
        pressStage = false;
        t = 1000;
        return { code: 0, stdout: 'pressed', stderr: '' };
      }
      throw new Error('unexpected osascript call: ' + script.slice(0, 80));
    },
  });
  assert.strictEqual(presses, 1, 'one clock reading: the press uses the time the first reading saw');
  assert.strictEqual(r.result, 'timeout');
});

test('the first check using the whole wait starts no quit request even when the app is running', async function () {
  let t = 0;
  let quits = 0;
  let quitTimeout = null;
  const r = await appctl.quitClaude('darwin', {
    now: () => t,
    waitMs: 1200,
    pollMs: 500,
    graceMs: 0,
    run: function (cmd, args, _input, callOpts) {
      if (cmd === 'sh') {
        t += 2000;
        return { code: 0, stdout: '2\n', stderr: '' };
      }
      const script = osaScript(args);
      if (/to quit/.test(script)) {
        quits++;
        quitTimeout = callOpts && callOpts.timeoutMs;
        return { code: 0, stdout: '', stderr: '' };
      }
      throw new Error('unexpected osascript call: ' + script.slice(0, 80));
    },
  });
  assert.strictEqual(r.result, 'timeout');
  assert.strictEqual(quits, 0, 'no request after the wait is spent');
  assert.strictEqual(quitTimeout, null);
});

test('an injected sleep without an injected clock still bounds the wait', async function () {
  let slept = 0;
  const steps = [];
  let quits = 0;
  const r = await appctl.quitClaude('darwin', {
    waitMs: 300,
    pollMs: 100,
    graceMs: 0,
    isRunning: () => true,
    sleep: async function (ms) {
      slept += ms;
      steps.push(ms);
    },
    run: function (_cmd, args) {
      const script = osaScript(args);
      if (/to quit/.test(script)) {
        quits++;
        return { code: 0, stdout: '', stderr: '' };
      }
      if (/application processes whose background only/.test(script)) return { code: 0, stdout: '', stderr: '' };
      throw new Error('unexpected osascript call: ' + script.slice(0, 80));
    },
  });
  assert.strictEqual(r.result, 'timeout');
  assert.strictEqual(quits, 1);
  assert.deepStrictEqual(steps, [100, 100]);
  assert.strictEqual(slept, 200);
});

test('a first process check that times out at the limit starts no quit request', async function () {
  let t = 0;
  const commands = [];
  const r = await appctl.quitClaude('darwin', {
    now: () => t,
    waitMs: 1200,
    pollMs: 500,
    graceMs: 0,
    run: function (cmd, _args, _input, callOpts) {
      commands.push([cmd, callOpts && callOpts.timeoutMs]);
      if (cmd !== 'sh') return { code: 0, stdout: '', stderr: '' };
      t += 1200;
      return { code: 1, stdout: '', stderr: '', timedOut: true };
    },
  });
  assert.strictEqual(r.result, 'timeout');
  assert.deepStrictEqual(
    commands.map((c) => c[0]),
    ['sh'],
    'the wait is spent, so no osascript may start (old code sent the quit request with 2000 ms)',
  );
});

test('less than NO_TIME_LEFT_MS left after the first check starts no quit request', async function () {
  let t = 0;
  const commands = [];
  const r = await appctl.quitClaude('darwin', {
    now: () => t,
    waitMs: 1000,
    pollMs: 500,
    graceMs: 0,
    run: function (cmd) {
      commands.push(cmd);
      if (cmd !== 'sh') return { code: 0, stdout: '', stderr: '' };
      t += 900;
      return { code: 0, stdout: '2\n', stderr: '' };
    },
  });
  assert.strictEqual(r.result, 'timeout');
  assert.deepStrictEqual(
    commands,
    ['sh'],
    'with 100 ms left the request would get a 100 ms limit and be killed unread; nothing starts',
  );
});

test('a sub-millisecond remainder neither sleeps nor runs another process check', async function () {
  let t = 0;
  let checks = 0;
  const order = [];
  const r = await appctl.quitClaude('darwin', {
    now: () => t,
    waitMs: 1000,
    pollMs: 10,
    graceMs: 1500,
    sleep: async function (ms) {
      order.push('sleep:' + ms);
      t += ms;
    },
    run: function (cmd) {
      if (cmd !== 'sh') {
        order.push(cmd);
        return { code: 0, stdout: '', stderr: '' };
      }
      checks++;
      if (checks === 1) {
        t = 999.5;
        return { code: 0, stdout: '2\n', stderr: '' };
      }
      return { code: 0, stdout: '2\n', stderr: '' };
    },
  });
  assert.strictEqual(r.result, 'timeout');
  assert.strictEqual(checks, 1, 'no process check may start after the wait is spent');
  assert.deepStrictEqual(order, [], 'nothing is started or slept once less than NO_TIME_LEFT_MS is left');
});

test('a look at the dialogs that failed is not taken for the last one: Cancel is pressed only on what is there now', async function () {
  let t = 0;
  let looks = 0;
  const presses = [];
  const r = await appctl.quitClaude('darwin', {
    now: () => t,
    waitMs: 5000,
    pollMs: 1000,
    graceMs: 0,
    isRunning: () => true,
    sleep: async (ms) => {
      t += ms;
    },
    run: (_cmd, args) => {
      const script = osaScript(args);
      if (/to quit/.test(script)) return { code: 0, stdout: '', stderr: '' };
      if (/application processes whose background only/.test(script)) {
        looks++;
        // Three presses and one more look at the same sheet, then a look that fails, then the sheet is gone.
        if (looks <= 4)
          return { code: 0, stdout: row('Claude', BUNDLE, 1, 'sheet', 0, ['Cancel', 'Quit']), stderr: '' };
        return looks === 5 ? { code: 1, stdout: '', stderr: 'busy' } : { code: 0, stdout: '', stderr: '' };
      }
      if (/on run argv/.test(script)) {
        presses.push(args[args.length - 2]);
        return { code: 0, stdout: 'pressed', stderr: '' };
      }
      throw new Error('unexpected osascript call: ' + script.slice(0, 80));
    },
  });
  assert.notStrictEqual(r.result, 'closed');
  assert.deepStrictEqual(presses, ['Quit', 'Quit', 'Quit'], 'no Cancel for a sheet that is no longer there');
});
