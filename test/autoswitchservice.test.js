// The unattended autoswitch service (launchd StartInterval / cron */N). Runner + home are
// injected so NO test ever touches the real launchctl/crontab or writes into ~/Library.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import * as svc from '../src/autoswitchservice.js';
import * as selfbin from '../src/selfbin.js';

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kf-autosvc-'));
}
// What `which keyflip` answers on an npm/fnm install: a real `#!/usr/bin/env node` script on disk.
let SCRIPT = null;
function installedScript() {
  if (SCRIPT) return SCRIPT;
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kf-bin-')));
  SCRIPT = path.join(dir, 'keyflip');
  fs.writeFileSync(SCRIPT, '#!/usr/bin/env node\nconsole.log("keyflip");\n', { mode: 0o755 });
  return SCRIPT;
}
// A fake command runner that records calls and returns success for launchctl/crontab.
function fakeRunner(state) {
  state = state || {};
  return function (cmd, args, stdin) {
    state.calls = state.calls || [];
    state.calls.push({ cmd: cmd, args: args, stdin: stdin });
    if (cmd === 'which') return { code: 0, stdout: (state.which || installedScript()) + '\n' };
    if (cmd === 'launchctl' && args && args[0] === 'list') return { code: 0, stdout: state.launchctl || '' };
    if (cmd === 'crontab' && args && args[0] === '-l') return { code: 0, stdout: state.cron || '' };
    if (cmd === 'crontab' && args && args[0] === '-') {
      state.cron = stdin;
      return { code: 0, stdout: '' };
    }
    return { code: 0, stdout: '' };
  };
}

test('buildPlist embeds the label, a --once -y command, and a StartInterval', function () {
  const plist = svc.buildPlist({ interval: 300, threshold: 80, strategy: 'best', run: fakeRunner() });
  assert.ok(plist.indexOf(svc.LABEL) !== -1);
  assert.ok(/autoswitch/.test(plist) && /--once/.test(plist) && /-y/.test(plist), 'runs a one-shot tick');
  assert.ok(/--threshold/.test(plist) && />80</.test(plist), 'threshold flows in');
  assert.ok(/StartInterval<\/key><integer>300</.test(plist), 'interval in seconds');
  assert.ok(/RunAtLoad<\/key><true\/>/.test(plist), 'runs at load');
});

test('interval is clamped to a sane band (>=60s, <=6h)', function () {
  assert.strictEqual(svc.intervalSec({ interval: 5 }), 60, 'floor 60s');
  assert.strictEqual(svc.intervalSec({ interval: 999999 }), 21600, 'cap 6h');
  assert.strictEqual(svc.intervalSec({ interval: 'garbage' }), 300, 'default 300');
});

test('autoswitchCommand whitelists strategy/group + clamps threshold (no shell metachars)', function () {
  const c = svc.autoswitchCommand({ threshold: 999, strategy: 'evil; rm -rf /', group: 'work; rm', run: fakeRunner() });
  const line = [c.exec].concat(c.args).join(' ');
  assert.ok(/--threshold 100/.test(line), 'threshold clamped to <=100');
  assert.ok(line.indexOf('rm -rf') === -1, 'a hostile strategy is dropped, not passed');
  assert.ok(line.indexOf('work; rm') === -1, 'a hostile group is dropped');
  const soon = svc.autoswitchCommand({ strategy: 'soonest-reset', run: fakeRunner() });
  assert.deepStrictEqual(soon.args.slice(-2), ['--strategy', 'soonest-reset'], 'soonest-reset is whitelisted');
});

test('K5: the plist runs a stable node link, not the versioned fnm node that may be removed', function () {
  // Fake fs: the real fs, except which node binaries exist. The versioned fnm node is gone; Homebrew's
  // link exists. The job must carry the link (unresolved), and status must not call it broken.
  const versioned = '/home/tester/.local/share/fnm/node-versions/v24.1.0/installation/bin/node';
  const fake = Object.assign({}, fs, {
    accessSync: function (p, mode) {
      if (/\/bin\/node$/.test(p)) {
        if (p === '/opt/homebrew/bin/node') return;
        throw Object.assign(new Error('ENOENT: ' + p), { code: 'ENOENT' });
      }
      return fs.accessSync(p, mode);
    },
  });
  const home = tmpHome();
  const plist = svc.buildPlist({ home: home, run: fakeRunner(), fs: fake, execPath: versioned });
  const argv = svc.plistArgs(plist);
  assert.strictEqual(argv[0], '/opt/homebrew/bin/node');
  assert.strictEqual(argv[1], installedScript());
  assert.ok(plist.indexOf(versioned) === -1, 'the versioned directory is nowhere in the job');
  assert.deepStrictEqual(selfbin.problems({ exec: argv[0], args: argv.slice(1) }, { fs: fake }), []);
  const m = /<key>PATH<\/key><string>([^<]*)<\/string>/.exec(plist);
  assert.strictEqual(m[1].split(':')[0], '/opt/homebrew/bin');
});

test('cronLine uses */N minutes and carries the managed marker', function () {
  const line = svc.cronLine({ interval: 300, run: fakeRunner() }); // 300s -> every 5 min
  assert.ok(line.indexOf(svc.CRON_MARK) !== -1);
  assert.ok(/^\*\/5 \* \* \* \*/.test(line), 'every 5 minutes: ' + line);
});

test('launchd install writes a plist under the injected home and load-cycles it', function () {
  const home = tmpHome();
  const state = {};
  const r = svc.install({ platform: 'darwin' }, { home: home, interval: 300, run: fakeRunner(state) });
  assert.strictEqual(r.ok, true);
  assert.ok(fs.existsSync(svc.plistPath(home)), 'plist written');
  const cmds = state.calls.map(function (c) {
    return c.cmd + ' ' + (c.args || [])[0];
  });
  assert.ok(cmds.indexOf('launchctl unload') !== -1 && cmds.indexOf('launchctl load') !== -1, 'idempotent load');
  // uninstall removes it
  const u = svc.uninstall({ platform: 'darwin' }, { home: home, run: fakeRunner() });
  assert.strictEqual(u.existed, true);
  assert.strictEqual(fs.existsSync(svc.plistPath(home)), false, 'plist removed');
});

test('cron install adds exactly one managed line, uninstall removes it, other jobs kept', function () {
  const state = { cron: '0 0 * * * other-job\n' };
  const runner = fakeRunner(state);
  svc.install({ platform: 'linux' }, { interval: 300, run: runner });
  assert.ok(state.cron.indexOf(svc.CRON_MARK) !== -1, 'managed line added');
  assert.ok(state.cron.indexOf('other-job') !== -1, 'unrelated job preserved');
  // idempotent: a second install does not duplicate
  svc.install({ platform: 'linux' }, { interval: 300, run: runner });
  // literal count (CRON_MARK contains regex-special parens, so split — not RegExp — to count)
  assert.strictEqual(state.cron.split(svc.CRON_MARK).length - 1, 1, 'no duplicate');
  const u = svc.uninstall({ platform: 'linux' }, { run: runner });
  assert.strictEqual(u.existed, true);
  assert.ok(state.cron.indexOf(svc.CRON_MARK) === -1 && state.cron.indexOf('other-job') !== -1, 'only ours removed');
});

test('status reflects install state (launchd)', function () {
  const home = tmpHome();
  assert.strictEqual(svc.status({ platform: 'darwin' }, { home: home, run: fakeRunner() }).installed, false);
  svc.install({ platform: 'darwin' }, { home: home, interval: 300, run: fakeRunner() });
  assert.strictEqual(svc.status({ platform: 'darwin' }, { home: home, run: fakeRunner() }).installed, true);
});

// ---- P0: the live job exited 127 on every run (an fnm shim exec'd without node) ----
function plistArgv(plist) {
  return svc.plistArgs(plist);
}
function fnmShim() {
  // ~/.local/state/fnm_multishells/<pid>_<ts>/bin/keyflip -> …/lib/node_modules/keyflip/bin/keyflip.js
  const root = fs.realpathSync(tmpHome());
  const real = path.join(root, 'node-versions', 'v24', 'lib', 'node_modules', 'keyflip', 'bin', 'keyflip.js');
  fs.mkdirSync(path.dirname(real), { recursive: true });
  fs.writeFileSync(real, '#!/usr/bin/env node\n', { mode: 0o755 });
  const shimDir = path.join(root, 'fnm_multishells', '65408_1794173843337', 'bin');
  fs.mkdirSync(shimDir, { recursive: true });
  const shim = path.join(shimDir, 'keyflip');
  fs.symlinkSync(real, shim);
  return { shim: shim, real: real, root: root };
}

test('P0: an fnm per-shell shim is never the program — the job is <absolute node> <real script>', function () {
  const f = fnmShim();
  const c = svc.autoswitchCommand({ run: fakeRunner({ which: f.shim }), threshold: 95 });
  assert.ok(path.isAbsolute(c.exec), 'absolute program');
  assert.strictEqual(path.basename(c.exec), path.basename(process.execPath), 'node runs the job');
  assert.strictEqual(c.args[0], f.real, 'the resolved script, not the shim');
  assert.ok(c.args.join(' ').indexOf('fnm_multishells') === -1, 'no per-shell path anywhere in the argv');
  assert.deepStrictEqual(c.args.slice(1, 4), ['autoswitch', '--once', '-y']);
});

test("P0: a non-.js `#!/usr/bin/env node` file on PATH is run by node, not exec'd bare", function () {
  const script = installedScript();
  const c = svc.autoswitchCommand({ run: fakeRunner({ which: script }) });
  assert.strictEqual(c.exec, selfbin.nodePath(), 'run by node (a stable link when one exists)');
  assert.strictEqual(c.args[0], script);
});

test('P0: the plist carries a PATH with node first and logs stdout+stderr', function () {
  const home = tmpHome();
  const plist = svc.buildPlist({ home: home, run: fakeRunner() });
  const m = /<key>PATH<\/key><string>([^<]*)<\/string>/.exec(plist);
  assert.ok(m, 'EnvironmentVariables PATH present');
  assert.strictEqual(m[1].split(':')[0], path.dirname(selfbin.nodePath()), 'node dir first');
  assert.ok(m[1].split(':').indexOf('/usr/bin') !== -1);
  assert.ok(plist.indexOf('<key>StandardErrorPath</key><string>' + svc.logPath(home) + '</string>') !== -1);
  assert.ok(plist.indexOf('<key>StandardOutPath</key>') !== -1);
  const argv = plistArgv(plist);
  assert.ok(path.isAbsolute(argv[0]) && path.isAbsolute(argv[1]), 'node + script, both absolute');
});

test('P0: install refuses a command that cannot run instead of scheduling a 127', function () {
  const home = tmpHome();
  const state = { which: path.join(tmpHome(), 'gone', 'keyflip.js') }; // a script that does not exist
  const r = svc.install({ platform: 'darwin' }, { home: home, run: fakeRunner(state) });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'unrunnable');
  assert.ok(/script does not exist/.test(r.detail), r.detail);
  assert.strictEqual(fs.existsSync(svc.plistPath(home)), false, 'nothing written');
  assert.ok(
    !(state.calls || []).some(function (c) {
      return c.cmd === 'launchctl' && c.args[0] === 'load';
    }),
    'nothing loaded',
  );
});

test('P0: status reads launchd\'s last exit — a 127 is BROKEN, not "installed"', function () {
  const home = tmpHome();
  svc.install({ platform: 'darwin' }, { home: home, run: fakeRunner() });
  const broken = svc.status(
    { platform: 'darwin' },
    {
      home: home,
      run: fakeRunner({ launchctl: 'PID\tStatus\tLabel\n-\t127\tcom.keyflip.autoswitch\n-\t0\tcom.other\n' }),
    },
  );
  assert.strictEqual(broken.installed, true);
  assert.strictEqual(broken.healthy, false);
  assert.strictEqual(broken.lastExit, 127);
  assert.ok(/command not found/.test(broken.lastExitMeaning));
  assert.ok(broken.fix && /autoswitch install/.test(broken.fix));
  const ok = svc.status(
    { platform: 'darwin' },
    { home: home, run: fakeRunner({ launchctl: '-\t0\tcom.keyflip.autoswitch\n' }) },
  );
  assert.strictEqual(ok.healthy, true);
  assert.strictEqual(ok.lastExit, 0);
  const notLoaded = svc.status({ platform: 'darwin' }, { home: home, run: fakeRunner({ launchctl: '-\t0\tcom.x\n' }) });
  assert.strictEqual(notLoaded.loaded, false);
  assert.strictEqual(notLoaded.healthy, false);
});

test('P0: status flags an OLD plist whose program is an fnm shim even before it fails', function () {
  const home = tmpHome();
  const f = fnmShim();
  fs.mkdirSync(path.dirname(svc.plistPath(home)), { recursive: true });
  // What was really on disk: the shim exec'd directly.
  fs.writeFileSync(
    svc.plistPath(home),
    svc.buildPlist({
      home: home,
      command: { exec: f.shim, args: ['autoswitch', '--once', '-y', '--threshold', '100'] },
    }),
  );
  const st = svc.status(
    { platform: 'darwin' },
    { home: home, run: fakeRunner({ launchctl: '-\t0\tcom.keyflip.autoswitch\n' }) },
  );
  assert.strictEqual(st.healthy, false);
  assert.ok(
    st.problems.some(function (p) {
      return /per-shell path/.test(p);
    }),
    st.problems.join(' | '),
  );
  assert.strictEqual(st.threshold, 100);
});

test('P0: the cron line is absolute node + script and appends to a log', function () {
  const line = svc.cronLine({ interval: 300, run: fakeRunner(), home: '/home/u' });
  const node = selfbin.nodePath();
  assert.ok(line.indexOf(node + ' ' + installedScript() + ' autoswitch --once -y') !== -1, line);
  assert.ok(/>>\/home\/u\/\.cache\/keyflip\/autoswitch\.log 2>&1/.test(line), line);
});

test('unsupported platform is handled, not crashed', function () {
  const r = svc.install({ platform: 'win32' }, { interval: 300, run: fakeRunner() });
  assert.strictEqual(r.kind, 'unsupported');
  assert.strictEqual(r.ok, false);
});

test('REGRESSION: a PATH keyflip that is ANOTHER (older) keyflip package is not what the job runs', function () {
  // The live machine: `which keyflip` -> a global npm copy (same version string, none of the fixes),
  // while the install ran from the fixed checkout. The job must run the code that installed it.
  const root = fs.realpathSync(tmpHome());
  const pkg = path.join(root, 'lib', 'node_modules', 'keyflip');
  fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'keyflip', version: '1.6.1' }));
  const stale = path.join(pkg, 'bin', 'keyflip.js');
  fs.writeFileSync(stale, '#!/usr/bin/env node\n', { mode: 0o755 });
  const c = svc.autoswitchCommand({ run: fakeRunner({ which: stale }), threshold: 95 });
  const self = fs.realpathSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'keyflip.js'));
  assert.strictEqual(c.args[0], self, 'the running checkout, not the PATH copy');
  assert.strictEqual(c.pathCopy.root, pkg);
  assert.strictEqual(c.pathCopy.version, '1.6.1');
  // a PATH hit that is the SAME package (or not a keyflip package at all) is used as before
  const same = svc.autoswitchCommand({ run: fakeRunner({ which: self }) });
  assert.strictEqual(same.args[0], self);
  assert.strictEqual(same.pathCopy, undefined);
});

function gitIn(dir, args) {
  const r = spawnSync('git', ['-C', dir].concat(args), { encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error('git ' + args.join(' ') + ' failed: ' + r.stderr);
  }
  return String(r.stdout || '').trim();
}

function makeTempGitPair(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kf-svc-git-')));
  t.after(function () {
    fs.rmSync(base, { recursive: true, force: true });
  });
  const remote = path.join(base, 'remote.git');
  const repo = path.join(base, 'repo');
  const copyDir = path.join(base, 'service-copy');
  const home = path.join(base, 'home');
  fs.mkdirSync(remote, { recursive: true });
  gitIn(remote, ['init', '--bare']);
  const clone = spawnSync('git', ['clone', remote, repo], { encoding: 'utf8' });
  assert.strictEqual(clone.status, 0, clone.stderr);
  fs.mkdirSync(path.join(repo, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'keyflip', version: '1.7.3' }) + '\n');
  fs.writeFileSync(path.join(repo, 'bin', 'keyflip.js'), '#!/usr/bin/env node\nconsole.log("v1");\n', {
    mode: 0o755,
  });
  gitIn(repo, ['add', '.']);
  gitIn(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'init']);
  gitIn(repo, ['branch', '-M', 'main']);
  gitIn(repo, ['push', '-u', 'origin', 'main']);
  const c1 = gitIn(repo, ['rev-parse', 'origin/main']);
  return { base, remote, repo, copyDir, home, c1 };
}

function realGitFakeLaunchdRunner(calls) {
  return function (cmd, args, stdin, opts) {
    calls.push({ cmd: cmd, args: args });
    if (cmd === 'git' || cmd === 'tar') {
      const r = spawnSync(cmd, args || [], {
        input: stdin,
        cwd: opts && opts.cwd,
        encoding: 'utf8',
      });
      return { code: r.status === null ? 1 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
    }
    if (cmd === 'launchctl' && args && args[0] === 'list') {
      return { code: 0, stdout: '-\t0\tcom.keyflip.autoswitch\n', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
}

test('fixed service copy: install --copy-dir, status origin/main comparison, and guarded refresh', function (t) {
  const { repo, copyDir, home, c1 } = makeTempGitPair(t);
  const calls = [];
  const runner = realGitFakeLaunchdRunner(calls);
  const plists = [];

  const inst = svc.install(
    { platform: 'darwin' },
    {
      home: home,
      repoDir: repo,
      copyDir: copyDir,
      interval: 300,
      run: runner,
      writePlist: function (p, content) {
        plists.push({ path: p, content: content });
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content);
      },
    },
  );
  assert.strictEqual(inst.ok, true, inst.detail);
  assert.strictEqual(inst.copyDir, copyDir);
  assert.strictEqual(inst.commit, c1);
  assert.strictEqual(svc.readCopyCommit(copyDir), c1);
  assert.strictEqual(plists.length, 1);
  const argv = svc.plistArgs(plists[0].content);
  assert.strictEqual(argv[1], path.join(copyDir, 'bin', 'keyflip.js'), 'plist runs from fixed copy');

  const st1 = svc.status({ platform: 'darwin' }, { home: home, run: runner });
  assert.strictEqual(st1.installed, true);
  assert.strictEqual(st1.copyDir, copyDir);
  assert.strictEqual(st1.copyCommit, c1);
  assert.strictEqual(st1.originMainCommit, c1);
  assert.strictEqual(st1.matchesOriginMain, true);

  // Advance origin/main by 1 commit without refreshing -> status detects mismatch
  fs.writeFileSync(path.join(repo, 'bin', 'keyflip.js'), '#!/usr/bin/env node\nconsole.log("v2");\n', {
    mode: 0o755,
  });
  gitIn(repo, ['add', 'bin/keyflip.js']);
  gitIn(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'v2']);
  gitIn(repo, ['push', 'origin', 'main']);
  const c2 = gitIn(repo, ['rev-parse', 'origin/main']);
  assert.notStrictEqual(c2, c1);

  const stBehind = svc.status({ platform: 'darwin' }, { home: home, run: runner });
  assert.strictEqual(stBehind.copyCommit, c1);
  assert.strictEqual(stBehind.originMainCommit, c2);
  assert.strictEqual(stBehind.matchesOriginMain, false);
  assert.match(stBehind.copyWarning, /service refresh/);

  // Refuses refresh when ref is NOT the tip of origin/main
  const badRef = svc.refresh({ platform: 'darwin' }, { home: home, repoDir: repo, copyDir: copyDir, ref: c1, run: runner });
  assert.strictEqual(badRef.ok, false);
  assert.strictEqual(badRef.reason, 'not-origin-main');
  assert.strictEqual(svc.readCopyCommit(copyDir), c1, 'commit unchanged on refused refresh');

  // Refuses refresh when working tree is dirty
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'dirty\n');
  const dirty = svc.refresh({ platform: 'darwin' }, { home: home, repoDir: repo, copyDir: copyDir, run: runner });
  assert.strictEqual(dirty.ok, false);
  assert.strictEqual(dirty.reason, 'dirty-tree');
  assert.strictEqual(svc.readCopyCommit(copyDir), c1);
  fs.rmSync(path.join(repo, 'untracked.txt'));

  // Clean refresh from origin/main updates copy and .commit
  const okRef = svc.refresh({ platform: 'darwin' }, { home: home, repoDir: repo, copyDir: copyDir, run: runner });
  assert.strictEqual(okRef.ok, true, okRef.detail);
  assert.strictEqual(okRef.commit, c2);
  assert.strictEqual(svc.readCopyCommit(copyDir), c2);
  assert.match(fs.readFileSync(path.join(copyDir, 'bin', 'keyflip.js'), 'utf8'), /v2/);

  const st2 = svc.status({ platform: 'darwin' }, { home: home, run: runner });
  assert.strictEqual(st2.matchesOriginMain, true);

  // Unknown origin/main (git fails) -> matchesOriginMain stays null (not true)
  const failingRunner = (cmd, args) =>
    cmd === 'git' ? { code: 128, stdout: '', stderr: 'git failed' } : runner(cmd, args);
  const stUnknown = svc.status({ platform: 'darwin' }, { home: home, run: failingRunner });
  assert.strictEqual(stUnknown.matchesOriginMain, null);
  const failRef = svc.refresh({ platform: 'darwin' }, { home: home, repoDir: repo, copyDir: copyDir, run: failingRunner });
  assert.strictEqual(failRef.ok, false);
  assert.strictEqual(failRef.reason, 'git-error');
});

test('fixed service copy runs npm ci --omit=dev in stageDir (never repoDir/cwd) and aborts cleanly on npm failure', function (t) {
  const { repo, copyDir, home, c1 } = makeTempGitPair(t);
  // Add a dependency in package.json so the npm ci --omit=dev branch runs
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify({ name: 'keyflip', version: '1.7.3', dependencies: { 'example-dep': '1.0.0' } }) + '\n',
  );
  gitIn(repo, ['add', 'package.json']);
  gitIn(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'add dep']);
  gitIn(repo, ['push', 'origin', 'main']);
  const cDep = gitIn(repo, ['rev-parse', 'origin/main']);

  const npmCalls = [];
  let failNpm = false;
  const runner = (cmd, args, stdin, opts) => {
    if (cmd === 'npm') {
      const cwd = opts && opts.cwd;
      npmCalls.push({
        args: args,
        cwd: cwd,
        hasPkgAtRun: !!(cwd && fs.existsSync(path.join(cwd, 'package.json'))),
      });
      if (failNpm) return { code: 1, stdout: '', stderr: 'npm ERR! offline' };
      return { code: 0, stdout: 'added 1 package', stderr: '' };
    }
    if (cmd === 'git' || cmd === 'tar') {
      const r = spawnSync(cmd, args || [], { input: stdin, cwd: opts && opts.cwd, encoding: 'utf8' });
      return { code: r.status === null ? 1 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };

  const okRes = svc.install(
    { platform: 'darwin' },
    {
      home: home,
      repoDir: repo,
      copyDir: copyDir,
      run: runner,
      writePlist: (p, content) => {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content);
      },
    },
  );
  assert.strictEqual(okRes.ok, true, okRes.detail);
  assert.strictEqual(okRes.commit, cDep);
  assert.strictEqual(npmCalls.length, 1);
  assert.deepStrictEqual(npmCalls[0].args, ['ci', '--omit=dev']);
  assert.strictEqual(path.dirname(npmCalls[0].cwd), path.dirname(copyDir), 'npm ci cwd must be sibling staging dir');
  assert.match(path.basename(npmCalls[0].cwd), /^\.service-copy\.stage\./);
  assert.notStrictEqual(path.resolve(npmCalls[0].cwd), path.resolve(repo));
  assert.notStrictEqual(path.resolve(npmCalls[0].cwd), path.resolve(process.cwd()));
  assert.strictEqual(npmCalls[0].hasPkgAtRun, true);

  // Failing npm ci -> refresh fails cleanly, existing copy & .commit stay intact, staging dir removed
  fs.writeFileSync(path.join(repo, 'bin', 'keyflip.js'), '#!/usr/bin/env node\nconsole.log("v3");\n', {
    mode: 0o755,
  });
  gitIn(repo, ['add', 'bin/keyflip.js']);
  gitIn(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'v3']);
  gitIn(repo, ['push', 'origin', 'main']);

  failNpm = true;
  const failRes = svc.refresh({ platform: 'darwin' }, { home: home, repoDir: repo, copyDir: copyDir, run: runner });
  assert.strictEqual(failRes.ok, false);
  assert.strictEqual(failRes.reason, 'npm-ci-failed');
  assert.strictEqual(svc.readCopyCommit(copyDir), cDep, 'existing commit must not change on npm ci failure');
  assert.notStrictEqual(cDep, c1);
  const leftovers = fs.readdirSync(path.dirname(copyDir)).filter((n) => n.indexOf('.stage.') !== -1);
  assert.strictEqual(leftovers.length, 0, 'staging dir must be cleaned up after npm ci failure');
});
