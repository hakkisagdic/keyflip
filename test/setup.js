// Preloaded into every test process (`node --import ./test/setup.js --test`, see package.json), and imported by every
// test file (test/helpers.js does it for most), so a plain `node --test test/one.test.js` gets the same temp root.
//
// The suite creates a fresh temp home per test — ~14k directories per run across ~50 call sites —
// and nothing removed them, so they piled up in the OS temp dir run after run. Rather than add a
// cleanup to every call site, give each test process a private temp root and remove it on exit:
// os.tmpdir() reads these variables on every call, so every mkdtemp in the tests, in the code
// under test and in the children they spawn lands inside it.
import fs from 'fs';
import { spawnSync } from 'child_process';
import os from 'os';
import path from 'path';
import { ownedPrefix } from './tempsweep.js';
import './savedloginguard.js'; // no saved login is written around src/savedlogin.js

// realpath: on macOS os.tmpdir() is a symlinked path (/var → /private/var); code that resolves
// paths would otherwise disagree with the temp home it was handed.
// Same name in test/final-no-real-spawns.js.
const NO_KEYCHAIN_MARKER = 'no-throwaway-keychain';
// The owner's pid is in the name: a run that was killed outright leaves its root, and the next `npm test` removes it
// (test/tempsweep.js).
const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), ownedPrefix('keyflip-testrun-')));
process.env.TMPDIR = root; // POSIX
process.env.TEMP = root; // Windows
process.env.TMP = root;
// Fixture tokens must never reach Anthropic: the profile endpoint (identity.js) stays offline unless
// a test injects its own fetch. Inherited by every CLI a test spawns.
process.env.KEYFLIP_TEST_OFFLINE = '1';
// git calls have a 20 s cap in production; a loaded test machine must not trip it.
process.env.KEYFLIP_VCS_GIT_TIMEOUT_MS = '300000';
// the custom-router hook has a 1.5 s cap in production; a loaded test machine must not trip it.
process.env.KEYFLIP_HOOK_TIMEOUT_MS = '120000';
// context.js prefers CLAUDE_CONFIG_DIR over HOME: a gate started inside a keyflip session must never point a test at
// the real Claude config dir.
delete process.env.CLAUDE_CONFIG_DIR;
// The same flag arms src/spawnguard.js: a real osascript/open/say/terminal-notifier call or webhook POST is
// refused (and logged to KEYFLIP_SPAWN_LOG when `npm test` set one), so no test can notify, quit or open
// anything on the developer's machine, whether or not that test remembered to inject a fake.
// The failover reads keysmith's config (its alias and caps): never the machine's real one. A test
// that needs one passes its own file (opts.keysmithConfig / KEYSMITH_CONFIG for a spawned CLI).
process.env.KEYSMITH_CONFIG = path.join(root, 'no-keysmith', 'config.json');

// Hermetic git: never read the developer's ~/.gitconfig or ~/.config/git/ignore (both are unreadable in the
// kit gate sandbox and cause git to exit 128 or emit Operation not permitted warnings). An empty file in this
// private temp root works identically on POSIX and Windows.
const emptyGitIgnore = path.join(root, 'gitignore');
const emptyGitConfig = path.join(root, 'gitconfig');
fs.writeFileSync(emptyGitIgnore, '');
fs.writeFileSync(emptyGitConfig, '[core]\n\texcludesFile = ' + emptyGitIgnore.replace(/\\/g, '/') + '\n');
process.env.GIT_CONFIG_GLOBAL = emptyGitConfig;
process.env.GIT_CONFIG_NOSYSTEM = '1';

// Every `security` call a test (or a CLI a test spawns) makes goes to a THROWAWAY keychain file in this
// private temp root, never the login Keychain (src/exec.js adds the file; src/spawnguard.js refuses anything
// else). A test that needs its own passes its own KEYFLIP_KEYCHAIN_FILE.
if (process.platform === 'darwin' && !process.env.KEYFLIP_KEYCHAIN_FILE) {
  const kc = path.join(root, 'suite.keychain-db');
  const made = spawnSync('/usr/bin/security', ['create-keychain', '-p', 'keyflip-test', kc], { stdio: 'ignore' });
  if (made.status === 0) process.env.KEYFLIP_KEYCHAIN_FILE = kc;
  else if (process.env.KEYFLIP_SPAWN_LOG) {
    // `security` cannot create a keychain here (the kit gate sandbox does not let it run at all), so no call can be
    // confined to a throwaway file and every `security` call a test makes is refused by src/spawnguard.js, which
    // logs it. Leave a marker next to that log so test/final-no-real-spawns.js can tell these refusals (the guard
    // doing its job, nothing real reached) from the same lines in a run that HAD a throwaway keychain (a test that
    // forgot to confine itself). A run with a keychain, which is every normal run, gets no marker and stays strict.
    try {
      fs.writeFileSync(path.join(path.dirname(process.env.KEYFLIP_SPAWN_LOG), NO_KEYCHAIN_MARKER), '');
    } catch {
      /* no marker: the final check stays strict */
    }
  }
}

function removeRoot() {
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 2 });
  } catch {
    /* best effort — a file still held open on Windows is not worth failing the run for */
  }
}
process.on('exit', removeRoot);
// 'exit' does not run when a signal ends the process (a stopped run, a file past its time limit). Only when nobody else
// listens: code under test installs its own handlers and goes on.
['SIGTERM', 'SIGINT', 'SIGHUP'].forEach(function (sig) {
  process.on(sig, function onSignal() {
    if (process.listenerCount(sig) > 1) return;
    removeRoot();
    process.removeListener(sig, onSignal);
    process.kill(process.pid, sig);
  });
});
