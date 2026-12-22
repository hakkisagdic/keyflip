// A stand-in for Keyflip.app in the quit tests. quitClaude starts the app with `open` and reads one JSON line from the file
// after --stdout (src/native/keyflip-app/claude-quit.swift writes it); viaApp turns such a call into { op, argv, pids } for a
// test's fake and writes the fake's answer the way the app does. No program is started.
import assert from 'node:assert';
import fs from 'fs';

const BUNDLE = 'com.anthropic.claudefordesktop';
const APP_BIN = '/Applications/Test/Keyflip.app/Contents/MacOS/Keyflip';

// One dialog on the screen, as a line of the fake's stdout. The bundle id decides whose it is, together with the pid.
function row(proc, bundle, window, kind, textFields, buttons, pid) {
  return JSON.stringify({ process: proc, bundle, window, kind, textFields, buttons, pid: pid || 4242 }) + '\n';
}

function valuesOf(args, flag) {
  return args.filter((_a, i) => args[i - 1] === flag);
}

function reportOf(call, r) {
  if (r.denied) return { code: 'needs-accessibility' };
  if (call.op === 'quit') return { code: r.code === 0 ? 'asked' : 'not-running', pids: call.pids };
  if (call.op === 'press')
    return r.code === 0
      ? { code: 'pressed', axError: 0, closed: r.closed === true }
      : { code: 'press-failed', axError: -25204, closed: false };
  if (r.code !== 0) return { code: 'unreadable', dialogs: [] };
  const dialogs = String(r.stdout || '')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .map((d) => {
      const own = d.bundle === BUNDLE && call.pids.includes(d.pid);
      const seen = { own, process: d.process, pid: d.pid, window: d.window, kind: d.kind };
      return own ? Object.assign(seen, { textFields: d.textFields, buttons: d.buttons }) : seen;
    });
  const code = dialogs.some((d) => d.own) ? 'dialog' : dialogs.length ? 'foreign-dialog' : 'no-dialog';
  return { code, dialogs };
}

// fake({ op, argv, pids, cmd }, runnerOptions) -> { code, stdout?, timedOut?, denied? }. op: quit, look, press, or sh for the
// process check; argv of a press: [window, kind, button, pid]. The list of processes (ps) is answered here.
function viaApp(fake, pids) {
  return function (cmd, args, _input, callOpts) {
    if (cmd === 'ps') {
      const lines = (pids || [4242]).map((pid) => '  ' + pid + ' /Applications/Claude.app/Contents/MacOS/Claude');
      return { code: 0, stdout: lines.join('\n') + '\n', stderr: '' };
    }
    if (cmd !== 'open') return fake({ op: cmd, cmd, argv: args, pids: [] }, callOpts);
    const file = valuesOf(args, '--stdout')[0];
    const own = args.slice(args.indexOf('--args') + 1);
    assert.ok(args.includes('/Applications/Test/Keyflip.app'), 'the bundle is opened');
    const call = {
      op: own[0].replace('--claude-', ''),
      cmd,
      pids: valuesOf(own, '--pid').map(Number),
      argv: ['--window', '--kind', '--button', '--pid'].flatMap((f) => valuesOf(own, f)),
    };
    const r = fake(call, callOpts);
    if (!r.timedOut) fs.writeFileSync(file, JSON.stringify(reportOf(call, r)) + '\n');
    return r.timedOut ? r : { code: 0, stdout: '', stderr: '' };
  };
}

export { APP_BIN, BUNDLE, row, viaApp };
