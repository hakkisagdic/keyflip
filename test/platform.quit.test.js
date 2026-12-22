// quitClaude on macOS: it sends the quit request, and when the app stays open it has Keyflip.app read Claude's own
// dialogs and press ONLY the quit confirmation of Claude's own window. Every call goes through an injected
// runner, a stand-in Keyflip.app (claude-app-stub.js) and a fake process list; no real app is touched.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as appctl from '../src/platform.js';
import { slow } from './helpers.js';
import { APP_BIN, BUNDLE, row, viaApp } from './claude-app-stub.js';

const quit = (opts) => appctl.quitClaude('darwin', Object.assign({ appBin: APP_BIN }, opts));

// A fake macOS: `up` is whether Claude runs; `dialogs` is what is on the screen; a press makes the
// app quit. `denied`: Keyflip.app has no Accessibility permission.
function fakeMac(opts) {
  opts = opts || {};
  const calls = [];
  const state = { up: opts.up !== false, presses: [], inspects: 0, quits: 0 };
  const run = viaApp(function (call) {
    calls.push(call);
    assert.strictEqual(call.cmd, 'open', 'only Keyflip.app is ever started');
    if (call.op === 'quit') {
      state.quits++;
      if (opts.quitClosesAlone) state.up = false;
      return { code: 0, stdout: '', stderr: '' };
    }
    if (call.op === 'look') {
      state.inspects++;
      if (opts.denied) {
        return { code: 0, denied: true };
      }
      return { code: 0, stdout: opts.dialogs || '', stderr: '' };
    }
    if (call.op === 'press') {
      state.presses.push(call.argv);
      state.up = false;
      return { code: 0, stdout: 'pressed', stderr: '' };
    }
    throw new Error('unexpected call: ' + call.op);
  });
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
  const r = await quit(m.opts);
  assert.strictEqual(r.result, 'closed');
  assert.strictEqual(m.state.inspects, 0);
  assert.strictEqual(m.state.presses.length, 0);
});

test("Claude's own quit confirmation sheet gets the Quit button pressed and the app closes", async function () {
  const m = fakeMac({ dialogs: row('Claude', BUNDLE, 1, 'sheet', 0, ['Cancel', 'Quit']) });
  const r = await quit(m.opts);
  assert.strictEqual(r.result, 'closed');
  assert.strictEqual(r.pressed, 'Quit');
  assert.deepStrictEqual(m.state.presses, [['1', 'sheet', 'Quit', '4242']]);
});

test('the real "Claude is still working" sheet: Quit anyway is pressed, never Wait for Claude or Cancel', async function () {
  // The sheet Claude raised on its main window on 1 Dec 2026 while Code sessions ran.
  const m = fakeMac({
    dialogs: row('Claude', BUNDLE, 1, 'sheet', 0, ['Quit anyway', 'Wait for Claude', 'Cancel']),
  });
  const r = await quit(m.opts);
  assert.strictEqual(r.result, 'closed');
  assert.strictEqual(r.pressed, 'Quit anyway');
  assert.deepStrictEqual(m.state.presses, [['1', 'sheet', 'Quit anyway', '4242']]);
  assert.strictEqual(appctl.matchQuitButton(['Wait for Claude', 'Cancel']), null);
});

test('without Keyflip.app the quit is only asked for: no dialog is read or pressed, and the message says how to build it', async function () {
  for (const appPath of [undefined, '/Apps/Claude.app']) {
    const seen = [];
    let up = true;
    const opts = {
      appBin: null,
      appPath: appPath,
      isRunning: () => up,
      waitMs: 3000,
      sleep: async () => {},
      run: (cmd, args) => {
        seen.push([cmd].concat(args));
        return { code: 0, stdout: '', stderr: '' };
      },
    };
    const r = await quit(opts);
    assert.strictEqual(r.result, 'needs-accessibility');
    assert.strictEqual(r.permission, 'no-app');
    assert.match(r.message, /build-keyflip-app\.sh/);
    assert.match(r.message, /Nothing was changed/);
    assert.strictEqual(seen.length, 1, 'one request, nothing else is started');
    const text = seen[0].join('\n');
    assert.strictEqual(seen[0][0], 'osascript');
    // Not waiting for the reply: Claude answers a quit only once its confirmation was answered.
    assert.match(text, /ignoring application responses[^]* to quit/);
    assert.ok(!/System Events|click|button/.test(text));
    assert.strictEqual(text.includes('/Apps/Claude.app'), !!appPath);
    // It closes by itself, or the person answers the question: closed.
    up = false;
    assert.strictEqual((await quit(Object.assign({}, opts, { isRunning: () => false }))).result, 'closed');
  }
  const refused = await quit({
    appBin: null,
    isRunning: () => true,
    sleep: async () => assert.fail('nothing to wait for'),
    run: () => ({ code: 1, stdout: '', stderr: 'Not authorized to send Apple events to Claude. (-1743)' }),
  });
  assert.strictEqual(refused.dialogDecision, 'permission:automation');
});

test('without the permission an app that is only slow to close is still seen closing; one that stays ends in 5 s', async function () {
  const slowly = fakeMac({ denied: true });
  let polls = 0;
  const r = await quit(Object.assign({}, slowly.opts, { waitMs: 20000, isRunning: () => ++polls < 6 }));
  assert.strictEqual(r.result, 'closed');
  const stays = fakeMac({ denied: true });
  const n = await quit(Object.assign({}, stays.opts, { waitMs: 20000 }));
  assert.strictEqual(n.result, 'needs-accessibility');
  assert.strictEqual(n.permission, 'accessibility');
  assert.strictEqual(stays.state.inspects, 1, 'the app is not started again and again');
  assert.ok(stays.slept() >= 5000 && stays.slept() <= 6500, 'slept ' + stays.slept());
});

test('an answer of Keyflip.app that is missing, late or torn is a failed look: nothing is pressed', async function () {
  for (const text of [null, '{"code":"dialog"', 'not json\n', '{"dialogs":[]}\n']) {
    let looks = 0;
    const r = await quit({
      isRunning: () => true,
      waitMs: 700,
      pollMs: 100,
      graceMs: 0,
      run: (cmd, args) => {
        if (cmd === 'ps')
          return { code: 0, stdout: '4242 /Applications/Claude.app/Contents/MacOS/Claude\n', stderr: '' };
        if (args.includes('--claude-look')) looks++;
        assert.ok(!args.includes('--claude-press'));
        if (text !== null) fs.writeFileSync(args[args.indexOf('--stdout') + 1], text);
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    assert.strictEqual(r.result, 'timeout', String(text));
    assert.ok(looks >= (text && text.endsWith('\n') ? 1 : 0));
  }
});

test('the button lists of Keyflip.app are the ones of keyflip', function () {
  const swift = fs.readFileSync(new URL('../src/native/keyflip-app/claude-quit.swift', import.meta.url), 'utf8');
  const list = (name) => {
    const body = new RegExp('let ' + name + ': \\[String\\] = \\[([^\\]]*)\\]').exec(swift)[1];
    return body
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => /^"(.*)",$/.exec(l)[1]);
  };
  assert.deepStrictEqual(list('quitButtonTitles'), Array.from(appctl.QUIT_BUTTON_TITLES));
  assert.deepStrictEqual(list('cancelButtonTitles'), Array.from(appctl.CANCEL_BUTTON_TITLES));
});

test('nothing in keyflip reads or presses a dialog through System Events any more', function () {
  const src = fs.readFileSync(new URL('../src/platform.js', import.meta.url), 'utf8');
  assert.ok(!/tell application "System Events"/.test(src));
});

test('every press is reported with its window, button and AXError', async function () {
  const m = fakeMac({ dialogs: row('Claude', BUNDLE, 1, 'sheet', 0, ['Quit anyway', 'Cancel']) });
  const r = await quit(m.opts);
  assert.deepStrictEqual(r.attempts, [
    { window: 1, kind: 'sheet', button: 'Quit anyway', result: 'pressed', axError: 0, closed: false },
  ]);
  assert.match(r.message, /pressed "Quit anyway"/);
  assert.strictEqual((await quit(fakeMac({ quitClosesAlone: true }).opts)).attempts, undefined);
});

test('the localized quit titles are matched (Turkish Çık, German Beenden), whole-title only', async function () {
  for (const title of ['Çık', 'Beenden', 'Yine de Çık']) {
    const m = fakeMac({ dialogs: row('Claude', BUNDLE, 2, 'dialog', 0, ['İptal', title]) });
    const r = await quit(m.opts);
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
  const r = await quit(m.opts);
  assert.strictEqual(r.result, 'foreign-dialog');
  assert.match(r.message, /Safari/);
  assert.match(r.message, /Nothing was changed/);
  assert.strictEqual(m.state.presses.length, 0, 'no button of another app is pressed');
});

test('a process that only calls itself Claude (another bundle id) is foreign too', async function () {
  const m = fakeMac({ dialogs: row('Claude', 'org.example.imposter', 1, 'dialog', 0, ['Quit']) });
  const r = await quit(m.opts);
  assert.strictEqual(r.result, 'foreign-dialog');
  assert.strictEqual(m.state.presses.length, 0);
});

test("Claude's own dialog with a text field, or with no quit button, is not pressed", async function () {
  const withField = fakeMac({ dialogs: row('Claude', BUNDLE, 1, 'dialog', 1, ['Quit', 'Cancel']) });
  const a = await quit(withField.opts);
  assert.strictEqual(a.result, 'timeout');
  assert.strictEqual(withField.state.presses.length, 0);

  const unknown = fakeMac({ dialogs: row('Claude', BUNDLE, 1, 'sheet', 0, ['Cancel', 'Delete all chats']) });
  const b = await quit(unknown.opts);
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
    const r = await quit(m.opts);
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
  const r = await quit(m.opts);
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

test('dialogRows takes only what the answer really says', function () {
  const rows = appctl.dialogRows({
    dialogs: [
      { own: true, process: 'Claude', pid: 1, window: 1, kind: 'sheet', textFields: 0, buttons: ['Quit'] },
      { own: 'yes', process: 'Finder', pid: 2, window: 3, kind: 'dialog' },
      null,
    ],
  });
  assert.strictEqual(rows.length, 2);
  assert.deepStrictEqual([rows[0].own, rows[0].buttons, rows[0].textFields], [true, ['Quit'], 0]);
  assert.strictEqual(rows[1].own, false);
  assert.strictEqual(rows[1].textFields, 1, 'an unknown number of fields is not "none"');
  assert.deepStrictEqual(appctl.dialogRows({}), []);
});

test('only the main app is asked: a keyflip clone next to it, or the pids a caller names', async function () {
  const clone = '/Users/x/.keyflip-instances/claude/work/Claude.app/Contents/MacOS/Claude --user-data-dir=/x';
  const ps = '100 /Applications/Claude.app/Contents/MacOS/Claude\n 200 ' + clone + '\n';
  assert.deepStrictEqual(
    appctl.desktopPids(() => ({ code: 0, stdout: ps })),
    { main: [100], instances: [200] },
  );
  assert.strictEqual(
    appctl.desktopPids(() => ({ code: 1, stdout: '' })),
    null,
  );
  const dialogs =
    row('Claude', BUNDLE, 1, 'sheet', 0, ['Quit'], 200) + row('Claude', BUNDLE, 1, 'sheet', 0, ['Quit'], 100);
  const m = fakeMac({ dialogs: dialogs });
  const base = m.opts.run;
  m.opts.run = (cmd, ...rest) => (cmd === 'ps' ? { code: 0, stdout: ps, stderr: '' } : base(cmd, ...rest));
  assert.strictEqual((await quit(m.opts)).result, 'closed');
  assert.deepStrictEqual(m.state.presses, [['1', 'sheet', 'Quit', '100']]);
  assert.ok(m.calls.every((c) => c.pids.join() === '100'));

  const named = fakeMac({ dialogs: row('Claude', BUNDLE, 1, 'sheet', 0, ['Quit'], 200) });
  const r = await quit(Object.assign({}, named.opts, { pids: [100] }));
  assert.strictEqual(r.result, 'foreign-dialog', "a dialog of the other instance's pid is not pressed");
  assert.strictEqual(named.state.presses.length, 0);
});

test('wall clock bounds the quit wait when the looks at the dialogs are slow', async function () {
  let t = 0;
  let slept = 0;
  const sleepSteps = [];
  let inspects = 0;
  let quitTimeout = null;
  const inspectTimeouts = [];
  const r = await quit({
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
    run: viaApp((call, callOpts) => {
      if (call.op === 'quit') {
        quitTimeout = callOpts && callOpts.timeoutMs;
        return { code: 0, stdout: '', stderr: '' };
      }
      if (call.op === 'look') {
        inspects++;
        inspectTimeouts.push(callOpts && callOpts.timeoutMs);
        t += 2000;
        return { code: 0, stdout: '', stderr: '' };
      }
      throw new Error('unexpected call: ' + call.op);
    }),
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
  const r = await quit({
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
    run: viaApp((call) => {
      if (call.op === 'quit') {
        t += 300;
        return { code: 0, stdout: '', stderr: '' };
      }
      if (call.op === 'look') {
        inspects++;
        t += 100;
        return { code: 0, stdout: '', stderr: '' };
      }
      throw new Error('unexpected call: ' + call.op);
    }),
  });
  assert.strictEqual(r.result, 'timeout');
  assert.strictEqual(inspects, 1);
  assert.strictEqual(slept, 500);

  let t2 = 0;
  const steps = [];
  const r2 = await quit({
    now: () => t2,
    waitMs: 1200,
    pollMs: 500,
    graceMs: 500,
    isRunning: () => true,
    sleep: async (ms) => {
      steps.push(ms);
      t2 += ms;
    },
    run: viaApp(() => ({ code: 0, stdout: '', stderr: '' })),
  });
  assert.strictEqual(r2.result, 'timeout');
  assert.deepStrictEqual(steps, [500, 500, 200]);
  assert.strictEqual(t2, 1200);
});

test('a timed-out or failed inspect does not erase a previously observed foreign dialog', async function () {
  let t = 0;
  let inspects = 0;
  const r = await quit({
    now: () => t,
    waitMs: 2000,
    pollMs: 500,
    graceMs: 500,
    isRunning: () => true,
    sleep: async (ms) => {
      t += ms;
    },
    run: viaApp((call) => {
      if (call.op === 'quit') return { code: 0, stdout: '', stderr: '' };
      if (call.op === 'look') {
        inspects++;
        if (inspects === 1) {
          return { code: 0, stdout: row('Safari', 'com.apple.Safari', 1, 'dialog', 0, ['Quit', 'Cancel']), stderr: '' };
        }
        t += 1500;
        return { code: 1, stdout: '', stderr: '', timedOut: true };
      }
      throw new Error('unexpected call: ' + call.op);
    }),
  });
  assert.strictEqual(r.result, 'foreign-dialog');
  assert.match(r.message, /Safari/);
});

test('a press is skipped once inspect exhausts the deadline, and a timed-out press does not report pressed', async function () {
  let tA = 0;
  let pressesA = 0;
  const rA = await quit({
    now: () => tA,
    waitMs: 1000,
    pollMs: 500,
    graceMs: 500,
    isRunning: () => true,
    sleep: async (ms) => {
      tA += ms;
    },
    run: viaApp((call) => {
      if (call.op === 'quit') return { code: 0, stdout: '', stderr: '' };
      if (call.op === 'look') {
        tA += 600;
        return { code: 0, stdout: row('Claude', BUNDLE, 1, 'sheet', 0, ['Cancel', 'Quit']), stderr: '' };
      }
      if (call.op === 'press') {
        pressesA++;
        return { code: 0, stdout: 'pressed', stderr: '' };
      }
      throw new Error('unexpected call: ' + call.op);
    }),
  });
  assert.strictEqual(rA.result, 'timeout');
  assert.strictEqual(pressesA, 0);

  let tB = 0;
  let pressesB = 0;
  const rB = await quit({
    now: () => tB,
    waitMs: 2000,
    pollMs: 500,
    graceMs: 500,
    isRunning: () => true,
    sleep: async (ms) => {
      tB += ms;
    },
    run: viaApp((call) => {
      if (call.op === 'quit') return { code: 0, stdout: '', stderr: '' };
      if (call.op === 'look') {
        return { code: 0, stdout: row('Claude', BUNDLE, 1, 'sheet', 0, ['Cancel', 'Quit']), stderr: '' };
      }
      if (call.op === 'press') {
        pressesB++;
        tB += 1500;
        return { code: 1, stdout: '', stderr: '', timedOut: true };
      }
      throw new Error('unexpected call: ' + call.op);
    }),
  });
  assert.strictEqual(rB.result, 'timeout');
  assert.strictEqual(pressesB, 1);
  assert.strictEqual(rB.pressed, undefined);
});

test('default real wall clock bounds wait without injected now or sleep', async function () {
  let inspects = 0;
  const r = await quit({
    waitMs: 100,
    pollMs: 20,
    graceMs: 0,
    isRunning: () => true,
    run: viaApp((call) => {
      if (call.op === 'quit') return { code: 0, stdout: '', stderr: '' };
      if (call.op === 'look') {
        inspects++;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 70);
        return { code: 0, stdout: '', stderr: '' };
      }
      throw new Error('unexpected call: ' + call.op);
    }),
  });
  assert.strictEqual(r.result, 'timeout');
  assert.ok(inspects <= 2, 'expected inspects <= 2, got ' + inspects);
});

// ---- FAB-4822 second slice: a process check needs a limit and three answers ----------------------

function fakeClaude(state) {
  state.quits = 0;
  state.run = viaApp((call) => {
    if (call.op === 'sh') return state.process();
    if (call.op === 'quit') {
      state.quits++;
      return { code: 0, stdout: '', stderr: '' };
    }
    if (call.op === 'look') return { code: 0, stdout: '', stderr: '' };
    throw new Error('unexpected call: ' + call.op);
  });
  return state;
}

test('K1: a clock that runs out between the press check and the press starts no press', async function () {
  let armed = false;
  let phase = 0;
  let presses = 0;
  const r = await quit({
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
    run: viaApp((call) => {
      if (call.op === 'quit') return { code: 0, stdout: '', stderr: '' };
      if (call.op === 'look') {
        armed = true;
        return { code: 0, stdout: row('Claude', BUNDLE, 1, 'sheet', 0, ['Cancel', 'Quit']), stderr: '' };
      }
      if (call.op === 'press') {
        presses++;
        return { code: 0, stdout: 'pressed', stderr: '' };
      }
      throw new Error('unexpected call: ' + call.op);
    }),
  });
  assert.strictEqual(r.result, 'timeout');
  assert.strictEqual(presses, 0, 'the press must not start when less than 200 ms are left');
});

test('K2: waitMs 0 still sends one quit request, with a 2000 ms limit', async function () {
  let quits = 0;
  let quitOptions = null;
  const r = await quit({
    waitMs: 0,
    isRunning: () => true,
    run: viaApp((call, callOpts) => {
      if (call.op === 'quit') {
        quits++;
        quitOptions = callOpts;
        return { code: 0, stdout: '', stderr: '' };
      }
      throw new Error('unexpected call: ' + call.op);
    }),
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
    const fake = fakeClaude({ process: () => answer });
    const r = await quit({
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
  const zeroFake = fakeClaude({ process: () => ({ code: 0, stdout: '0\n', stderr: '' }) });
  const zero = await quit({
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
  const fake = fakeClaude({ process: () => ({ code: 0, stdout: counts.shift() || '0\n', stderr: '' }) });
  const r = await quit({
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
  const r = await quit({
    now: () => t,
    waitMs: 1200,
    pollMs: 500,
    graceMs: 0,
    sleep: async function (ms) {
      t += ms;
    },
    run: viaApp((call) => {
      if (call.op === 'sh') {
        checkStarts.push(t);
        t += 2000;
        return { code: 0, stdout: '2\n', stderr: '' };
      }
      if (call.op === 'quit') {
        quits++;
        return { code: 0, stdout: '', stderr: '' };
      }
      if (call.op === 'look') return { code: 0, stdout: '', stderr: '' };
      throw new Error('unexpected call: ' + call.op);
    }),
  });
  assert.strictEqual(r.result, 'timeout');
  assert.strictEqual(quits, 0, 'the first check used the whole wait, so no request is started');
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
    const r = await quit({
      waitMs: waitMs,
      pollMs: 10,
      graceMs: 0,
      isRunning: () => true,
      run: viaApp((call) => {
        if (call.op === 'quit') return { code: 0, stdout: '', stderr: '' };
        if (call.op === 'look') {
          inspects++;
          return { code: 0, stdout: '', stderr: '' };
        }
        throw new Error('unexpected call: ' + call.op);
      }),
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
  const r = await quit({
    now: () => 0,
    waitMs: 3000.5,
    run: viaApp((call, callOpts) => {
      if (call.op !== 'sh') throw new Error('unexpected command: ' + call.op);
      limits.push(callOpts && callOpts.timeoutMs);
      if (!Number.isInteger(callOpts && callOpts.timeoutMs)) throw new RangeError('non-integer timeoutMs');
      return { code: 0, stdout: '0\n', stderr: '' };
    }),
  });
  assert.strictEqual(r.result, 'closed');
  assert.deepStrictEqual(limits, [3001]);
});

test('the press path reads the clock once: a second reading must not cancel a press the first allowed', async function () {
  let t = 0;
  let pressStage = false;
  let reads = 0;
  let presses = 0;
  const r = await quit({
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
    run: viaApp((call) => {
      if (call.op === 'quit') return { code: 0, stdout: '', stderr: '' };
      if (call.op === 'look') {
        pressStage = true;
        reads = 0;
        return { code: 0, stdout: row('Claude', BUNDLE, 1, 'sheet', 0, ['Cancel', 'Quit']), stderr: '' };
      }
      if (call.op === 'press') {
        presses++;
        pressStage = false;
        t = 1000;
        return { code: 0, stdout: 'pressed', stderr: '' };
      }
      throw new Error('unexpected call: ' + call.op);
    }),
  });
  assert.strictEqual(presses, 1, 'one clock reading: the press uses the time the first reading saw');
  assert.strictEqual(r.result, 'timeout');
});

test('the first check using the whole wait starts no quit request even when the app is running', async function () {
  let t = 0;
  let quits = 0;
  let quitTimeout = null;
  const r = await quit({
    now: () => t,
    waitMs: 1200,
    pollMs: 500,
    graceMs: 0,
    run: viaApp((call, callOpts) => {
      if (call.op === 'sh') {
        t += 2000;
        return { code: 0, stdout: '2\n', stderr: '' };
      }
      if (call.op === 'quit') {
        quits++;
        quitTimeout = callOpts && callOpts.timeoutMs;
        return { code: 0, stdout: '', stderr: '' };
      }
      throw new Error('unexpected call: ' + call.op);
    }),
  });
  assert.strictEqual(r.result, 'timeout');
  assert.strictEqual(quits, 0, 'no request after the wait is spent');
  assert.strictEqual(quitTimeout, null);
});

test('an injected sleep without an injected clock still bounds the wait', async function () {
  let slept = 0;
  const steps = [];
  let quits = 0;
  const r = await quit({
    waitMs: 300,
    pollMs: 100,
    graceMs: 0,
    isRunning: () => true,
    sleep: async function (ms) {
      slept += ms;
      steps.push(ms);
    },
    run: viaApp((call) => {
      if (call.op === 'quit') {
        quits++;
        return { code: 0, stdout: '', stderr: '' };
      }
      if (call.op === 'look') return { code: 0, stdout: '', stderr: '' };
      throw new Error('unexpected call: ' + call.op);
    }),
  });
  assert.strictEqual(r.result, 'timeout');
  assert.strictEqual(quits, 1);
  assert.deepStrictEqual(steps, [100, 100]);
  assert.strictEqual(slept, 200);
});

test('a first process check that times out at the limit starts no quit request', async function () {
  let t = 0;
  const commands = [];
  const r = await quit({
    now: () => t,
    waitMs: 1200,
    pollMs: 500,
    graceMs: 0,
    run: viaApp((call, callOpts) => {
      commands.push([call.op, callOpts && callOpts.timeoutMs]);
      if (call.op !== 'sh') return { code: 0, stdout: '', stderr: '' };
      t += 1200;
      return { code: 1, stdout: '', stderr: '', timedOut: true };
    }),
  });
  assert.strictEqual(r.result, 'timeout');
  assert.deepStrictEqual(
    commands.map((c) => c[0]),
    ['sh'],
    'the wait is spent, so nothing may start (old code sent the quit request with 2000 ms)',
  );
});

test('less than NO_TIME_LEFT_MS left after the first check starts no quit request', async function () {
  let t = 0;
  const commands = [];
  const r = await quit({
    now: () => t,
    waitMs: 1000,
    pollMs: 500,
    graceMs: 0,
    run: viaApp((call) => {
      commands.push(call.op);
      if (call.op !== 'sh') return { code: 0, stdout: '', stderr: '' };
      t += 900;
      return { code: 0, stdout: '2\n', stderr: '' };
    }),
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
  const r = await quit({
    now: () => t,
    waitMs: 1000,
    pollMs: 10,
    graceMs: 1500,
    sleep: async function (ms) {
      order.push('sleep:' + ms);
      t += ms;
    },
    run: viaApp((call) => {
      if (call.op !== 'sh') {
        order.push(call.op);
        return { code: 0, stdout: '', stderr: '' };
      }
      checks++;
      if (checks === 1) {
        t = 999.5;
        return { code: 0, stdout: '2\n', stderr: '' };
      }
      return { code: 0, stdout: '2\n', stderr: '' };
    }),
  });
  assert.strictEqual(r.result, 'timeout');
  assert.strictEqual(checks, 1, 'no process check may start after the wait is spent');
  assert.deepStrictEqual(order, [], 'nothing is started or slept once less than NO_TIME_LEFT_MS is left');
});

test('a look at the dialogs that failed is not taken for the last one: Cancel is pressed only on what is there now', async function () {
  let t = 0;
  let looks = 0;
  const presses = [];
  const r = await quit({
    now: () => t,
    waitMs: 5000,
    pollMs: 1000,
    graceMs: 0,
    isRunning: () => true,
    sleep: async (ms) => {
      t += ms;
    },
    run: viaApp((call) => {
      if (call.op === 'quit') return { code: 0, stdout: '', stderr: '' };
      if (call.op === 'look') {
        looks++;
        // Three presses and one more look at the same sheet, then a look that fails, then the sheet is gone.
        if (looks <= 4)
          return { code: 0, stdout: row('Claude', BUNDLE, 1, 'sheet', 0, ['Cancel', 'Quit']), stderr: '' };
        return looks === 5 ? { code: 1, stdout: '', stderr: 'busy' } : { code: 0, stdout: '', stderr: '' };
      }
      if (call.op === 'press') {
        presses.push(call.argv[2]);
        return { code: 0, stdout: 'pressed', stderr: '' };
      }
      throw new Error('unexpected call: ' + call.op);
    }),
  });
  assert.notStrictEqual(r.result, 'closed');
  assert.deepStrictEqual(presses, ['Quit', 'Quit', 'Quit'], 'no Cancel for a sheet that is no longer there');
});

test('a Keyflip.app from before it could answer a quit is not asked: the plain request goes out instead', async function () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-old-app-'));
  const contents = path.join(dir, 'Keyflip.app', 'Contents');
  fs.mkdirSync(path.join(contents, 'MacOS'), { recursive: true });
  fs.writeFileSync(path.join(contents, 'MacOS', 'Keyflip'), '#!/bin/sh\n', { mode: 0o755 });
  const now = fs.readFileSync(new URL('../src/native/keyflip-app/Info.plist', import.meta.url), 'utf8');
  const old = now.replace(/\s*<key>KeyflipAnswersQuit<\/key>\s*<true\/>/, '');
  assert.notStrictEqual(old, now);
  const had = process.env.KEYFLIP_NOTIFY_APP;
  process.env.KEYFLIP_NOTIFY_APP = path.join(dir, 'Keyflip.app');
  try {
    for (const [plist, first] of [
      [old, 'osascript'],
      [now, 'open'],
    ]) {
      fs.writeFileSync(path.join(contents, 'Info.plist'), plist);
      const seen = [];
      await appctl.quitClaude('darwin', {
        pids: [4242],
        waitMs: 300,
        isRunning: () => seen.length === 0,
        run: (cmd) => {
          seen.push(cmd);
          return { code: cmd === 'open' ? 1 : 0, stdout: '', stderr: '' };
        },
      });
      assert.strictEqual(seen[0], first);
    }
  } finally {
    if (had === undefined) delete process.env.KEYFLIP_NOTIFY_APP;
    else process.env.KEYFLIP_NOTIFY_APP = had;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
