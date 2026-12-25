// Loaded by test/setup.js into every test process: a write to a saved login that does not come from src/savedlogin.js, or
// from a module that the ledger still names as going around it, throws. The source check
// (test/saved-login-writes.test.js) sees only modules that name the place themselves; this one sees the path.
import fs from 'fs';
import path from 'path';
import { AROUND } from './savedloginledger.js';

const LOGIN = [
  // surfaces/<tool>/<account>, and the files in it that are a login
  /\/surfaces\/[^/]+\/[^/.][^/]*$/,
  /\/surfaces\/[^/]+\/[^/.][^/]*\/(?:(?:cli|ide)-(?:token|registration)[^/]*|token\.json|auth\.json|files(?:\/.*)?)$/,
  /\/browser-sessions\/[^/]+__[^/]+\.(?:sql|ext)(?:$|[./])/,
  /\/app\/[^/]+\.cookies$/,
  /\/kept-logins\//,
];
const NOT_YET = /\/surfaces\/[^/]+\/[^/]+\.json(?:\.tmp-[\d-]+)?$/; // surfaces/<tool>/active.json
export const isSavedLogin = (p) => {
  const s = String(p).split(path.sep).join('/');
  return !NOT_YET.test(s) && LOGIN.some((re) => re.test(s));
};

const CALLS = {
  writeFileSync: [0],
  appendFileSync: [0],
  renameSync: [0, 1],
  rmSync: [0],
  unlinkSync: [0],
  copyFileSync: [1],
  cpSync: [1],
};
export const violations = [];

// The module of src/ that asked for the write: the innermost one that is no helper.
function writer() {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 60;
  const stack = String(new Error().stack);
  Error.stackTraceLimit = limit;
  const m = stack
    .split('\n')
    .map((l) => /[/\\]src[/\\]((?:[\w-]+[/\\])*[\w-]+\.js):\d+/.exec(l))
    .filter(Boolean)
    .map((x) => x[1].split('\\').join('/'));
  return m.find((f) => f !== 'fsutil.js') || null;
}

for (const [name, at] of Object.entries(CALLS)) {
  const real = fs[name];
  fs[name] = function (...args) {
    if (at.some((i) => isSavedLogin(args[i]))) {
      const from = writer();
      if (from && from !== 'savedlogin.js' && !AROUND[from]) {
        const what = 'src/' + from + ' ' + name + ' ' + at.map((i) => args[i]).join(' -> ');
        violations.push(what);
        throw new Error('this write of a saved login goes around src/savedlogin.js: ' + what);
      }
    }
    return real.apply(this, args);
  };
}

// The code under test may swallow the error: the run fails all the same.
process.on('exit', function () {
  if (!violations.length) return;
  process.stderr.write('saved logins written around src/savedlogin.js:\n  ' + violations.join('\n  ') + '\n');
  process.exitCode = 1;
});
