// The unattended autoswitch service (launchd StartInterval / cron */N). Runner + home are
// injected so NO test ever touches the real launchctl/crontab or writes into ~/Library.
import './setup.js';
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

test('launchd install backs up an existing plist before overwriting and avoids same-millisecond collisions', function (t) {
  const home = tmpHome();
  t.after(function () {
    fs.rmSync(home, { recursive: true, force: true });
  });
  const plistFile = svc.plistPath(home);
  const agentsDir = path.dirname(plistFile);
  const ts = 1700000000000;

  // 1. Empty LaunchAgents dir -> writes plist, creates no backup
  const r1 = svc.install({ platform: 'darwin' }, { home: home, interval: 300, nowMs: ts, run: fakeRunner() });
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r1.backupPath, undefined);
  assert.strictEqual(fs.existsSync(plistFile), true);
  const afterFirst = fs.readdirSync(agentsDir).filter(function (n) {
    return n.indexOf('.bak.') !== -1;
  });
  assert.deepStrictEqual(afterFirst, [], 'no backup when no plist existed');
  const v1 = fs.readFileSync(plistFile, 'utf8');
  assert.ok(/StartInterval<\/key><integer>300</.test(v1));

  // 2. Re-install over existing plist -> copies to <plist>.bak.<ts> BEFORE writing new plist
  const expectedBak1 = plistFile + '.bak.' + ts;
  let sawBackupBeforeWrite = false;
  let backupMatchedPrior = false;
  let plistStillPriorAtWrite = false;
  const r2 = svc.install(
    { platform: 'darwin' },
    {
      home: home,
      interval: 600,
      nowMs: ts,
      run: fakeRunner(),
      writePlist: function (p, content) {
        sawBackupBeforeWrite = fs.existsSync(expectedBak1);
        if (sawBackupBeforeWrite) {
          backupMatchedPrior = fs.readFileSync(expectedBak1, 'utf8') === v1;
        }
        plistStillPriorAtWrite = fs.readFileSync(p, 'utf8') === v1;
        fs.writeFileSync(p, content);
      },
    },
  );
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.backupPath, expectedBak1);
  assert.strictEqual(sawBackupBeforeWrite, true, 'backup must exist before new plist is written');
  assert.strictEqual(backupMatchedPrior, true, 'backup must contain the prior plist');
  assert.strictEqual(plistStillPriorAtWrite, true, 'old plist stays intact until writePlist runs');
  const v2 = fs.readFileSync(plistFile, 'utf8');
  assert.notStrictEqual(v2, v1);
  assert.ok(/StartInterval<\/key><integer>600</.test(v2));
  assert.strictEqual(fs.readFileSync(expectedBak1, 'utf8'), v1);

  // 3. Second re-install in the exact same millisecond -> next free name, first backup untouched
  const expectedBak2 = plistFile + '.bak.' + ts + '.1';
  const r3 = svc.install({ platform: 'darwin' }, { home: home, interval: 900, nowMs: ts, run: fakeRunner() });
  assert.strictEqual(r3.ok, true);
  assert.strictEqual(r3.backupPath, expectedBak2);
  assert.strictEqual(fs.readFileSync(expectedBak1, 'utf8'), v1, 'first backup must not be overwritten');
  assert.strictEqual(fs.readFileSync(expectedBak2, 'utf8'), v2, 'second backup must hold the second plist');
  const v3 = fs.readFileSync(plistFile, 'utf8');
  assert.ok(/StartInterval<\/key><integer>900</.test(v3));

  // 4. Unrunnable install over an existing plist -> refuses without creating a backup or modifying plist
  const filesBeforeRefusal = fs.readdirSync(agentsDir).sort();
  const rBad = svc.install(
    { platform: 'darwin' },
    {
      home: home,
      interval: 1200,
      nowMs: ts,
      run: fakeRunner({ which: path.join(home, 'missing', 'keyflip.js') }),
    },
  );
  assert.strictEqual(rBad.ok, false);
  assert.strictEqual(rBad.reason, 'unrunnable');
  assert.strictEqual(rBad.backupPath, undefined);
  assert.deepStrictEqual(fs.readdirSync(agentsDir).sort(), filesBeforeRefusal);
  assert.strictEqual(fs.readFileSync(plistFile, 'utf8'), v3);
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
  assert.strictEqual(argv[1], path.join(copyDir, 'current', 'bin', 'keyflip.js'), 'plist runs from fixed copy');

  const st1 = svc.status({ platform: 'darwin' }, { home: home, run: runner });
  assert.strictEqual(st1.installed, true);
  assert.strictEqual(st1.copyDir, copyDir);
  assert.strictEqual(st1.copyCommit, c1);
  assert.strictEqual(st1.originMainCommit, c1);
  assert.strictEqual(st1.matchesOriginMain, true);
  assert.strictEqual(st1.originMainRefSource, 'local-tracking');
  assert.match(st1.originMainNote, /local remote-tracking ref.*git fetch/i);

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
  assert.match(stBehind.copyWarning, /local origin\/main/);
  assert.match(stBehind.copyWarning, /git fetch/);
  assert.match(stBehind.copyWarning, /service refresh/);

  // Refuses refresh when ref is NOT the tip of origin/main
  const badRef = svc.refresh(
    { platform: 'darwin' },
    { home: home, repoDir: repo, copyDir: copyDir, ref: c1, run: runner },
  );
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
  assert.strictEqual(okRef.fetched, false);
  assert.strictEqual(okRef.originMainRefSource, 'local-tracking');
  assert.strictEqual(svc.readCopyCommit(copyDir), c2);
  assert.match(fs.readFileSync(path.join(copyDir, 'current', 'bin', 'keyflip.js'), 'utf8'), /v2/);

  const st2 = svc.status({ platform: 'darwin' }, { home: home, run: runner });
  assert.strictEqual(st2.matchesOriginMain, true);

  // Unknown origin/main (git fails) -> matchesOriginMain stays null (not true)
  const failingRunner = (cmd, args) =>
    cmd === 'git' ? { code: 128, stdout: '', stderr: 'git failed' } : runner(cmd, args);
  const stUnknown = svc.status({ platform: 'darwin' }, { home: home, run: failingRunner });
  assert.strictEqual(stUnknown.matchesOriginMain, null);
  const failRef = svc.refresh(
    { platform: 'darwin' },
    { home: home, repoDir: repo, copyDir: copyDir, run: failingRunner },
  );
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

test('fixed service copy refuses unmanaged directories, symlinks, files, and checkout parents/subdirectories', function (t) {
  const { base, repo, copyDir, home, c1 } = makeTempGitPair(t);
  const runner = realGitFakeLaunchdRunner([]);
  const writePlist = (p, content) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };

  // 1. Non-empty unknown directory -> refused, contents untouched
  const unknownDir = path.join(base, 'unknown-dir');
  fs.mkdirSync(unknownDir, { recursive: true });
  fs.writeFileSync(path.join(unknownDir, 'keep.txt'), 'important\n');
  const rUnknownInst = svc.install(
    { platform: 'darwin' },
    { home: home, repoDir: repo, copyDir: unknownDir, run: runner, writePlist: writePlist },
  );
  assert.strictEqual(rUnknownInst.ok, false);
  assert.strictEqual(rUnknownInst.reason, 'unmanaged-copy-dir');
  assert.strictEqual(fs.readFileSync(path.join(unknownDir, 'keep.txt'), 'utf8'), 'important\n');

  const rUnknownRef = svc.refresh(
    { platform: 'darwin' },
    { home: home, repoDir: repo, copyDir: unknownDir, run: runner },
  );
  assert.strictEqual(rUnknownRef.ok, false);
  assert.strictEqual(rUnknownRef.reason, 'unmanaged-copy-dir');

  // 2. Directory with only .commit (no .service-meta.json) -> refused
  const onlyCommitDir = path.join(base, 'only-commit');
  fs.mkdirSync(onlyCommitDir, { recursive: true });
  fs.writeFileSync(path.join(onlyCommitDir, '.commit'), c1 + '\n');
  const rOnlyCommit = svc.install(
    { platform: 'darwin' },
    { home: home, repoDir: repo, copyDir: onlyCommitDir, run: runner, writePlist: writePlist },
  );
  assert.strictEqual(rOnlyCommit.ok, false);
  assert.strictEqual(rOnlyCommit.reason, 'unmanaged-copy-dir');
  assert.strictEqual(fs.existsSync(path.join(onlyCommitDir, '.commit')), true);

  // 3. Directory with only .service-meta.json or corrupt meta -> refused
  const corruptMetaDir = path.join(base, 'corrupt-meta');
  fs.mkdirSync(corruptMetaDir, { recursive: true });
  fs.writeFileSync(path.join(corruptMetaDir, '.commit'), c1 + '\n');
  fs.writeFileSync(path.join(corruptMetaDir, '.service-meta.json'), '{not-json');
  const rCorruptMeta = svc.refresh(
    { platform: 'darwin' },
    { home: home, repoDir: repo, copyDir: corruptMetaDir, run: runner },
  );
  assert.strictEqual(rCorruptMeta.ok, false);
  assert.strictEqual(rCorruptMeta.reason, 'unmanaged-copy-dir');

  // 4. Symlink copy-dir (to empty dir or managed dir) -> refused
  const emptyTarget = path.join(base, 'empty-target');
  fs.mkdirSync(emptyTarget, { recursive: true });
  const symlinkCopy = path.join(base, 'symlink-copy');
  fs.symlinkSync(emptyTarget, symlinkCopy);
  const rSymlink = svc.install(
    { platform: 'darwin' },
    { home: home, repoDir: repo, copyDir: symlinkCopy, run: runner, writePlist: writePlist },
  );
  assert.strictEqual(rSymlink.ok, false);
  assert.strictEqual(rSymlink.reason, 'copy-dir-symlink');
  assert.strictEqual(fs.lstatSync(symlinkCopy).isSymbolicLink(), true);

  // 5. Regular file at copy-dir -> refused
  const regularFile = path.join(base, 'plain-file');
  fs.writeFileSync(regularFile, 'hello\n');
  const rFile = svc.install(
    { platform: 'darwin' },
    { home: home, repoDir: repo, copyDir: regularFile, run: runner, writePlist: writePlist },
  );
  assert.strictEqual(rFile.ok, false);
  assert.strictEqual(rFile.reason, 'copy-dir-not-directory');
  assert.strictEqual(fs.readFileSync(regularFile, 'utf8'), 'hello\n');

  // 6. Parent directory of repoDir -> refused, repo untouched
  const rParent = svc.install(
    { platform: 'darwin' },
    { home: home, repoDir: repo, copyDir: path.dirname(repo), run: runner, writePlist: writePlist },
  );
  assert.strictEqual(rParent.ok, false);
  assert.strictEqual(rParent.reason, 'copy-dir-parent-of-repo');
  assert.strictEqual(fs.existsSync(path.join(repo, 'bin', 'keyflip.js')), true);

  // 7. Subdirectory inside repoDir -> refused
  const insideRepo = path.join(repo, 'nested-copy');
  const rInside = svc.install(
    { platform: 'darwin' },
    { home: home, repoDir: repo, copyDir: insideRepo, run: runner, writePlist: writePlist },
  );
  assert.strictEqual(rInside.ok, false);
  assert.strictEqual(rInside.reason, 'copy-dir-inside-repo');

  // 8. Symlinked parent resolving inside repoDir -> refused
  const repoSymlink = path.join(base, 'repo-link');
  fs.symlinkSync(repo, repoSymlink);
  const rSymlinkInside = svc.install(
    { platform: 'darwin' },
    { home: home, repoDir: repo, copyDir: path.join(repoSymlink, 'nested'), run: runner, writePlist: writePlist },
  );
  assert.strictEqual(rSymlinkInside.ok, false);
  assert.strictEqual(rSymlinkInside.reason, 'copy-dir-inside-repo');

  // 9. Pre-existing empty directory -> allowed
  fs.mkdirSync(copyDir, { recursive: true });
  const rEmpty = svc.install(
    { platform: 'darwin' },
    { home: home, repoDir: repo, copyDir: copyDir, run: runner, writePlist: writePlist },
  );
  assert.strictEqual(rEmpty.ok, true, rEmpty.detail);
  assert.strictEqual(svc.isManagedServiceCopyDir(copyDir), true);
});

test('fixed service copy swaps current symlink atomically with zero gap and keeps previous release', function (t) {
  const { repo, copyDir, home } = makeTempGitPair(t);
  const runner = realGitFakeLaunchdRunner([]);
  const writePlist = (p, content) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };

  const inst = svc.install(
    { platform: 'darwin' },
    { home: home, repoDir: repo, copyDir: copyDir, nowMs: 1000, run: runner, writePlist: writePlist },
  );
  assert.strictEqual(inst.ok, true, inst.detail);
  const copyDirInode = fs.statSync(copyDir).ino;
  const rel1Dir = fs.realpathSync(path.join(copyDir, 'current'));
  const rel1Name = path.basename(rel1Dir);
  assert.strictEqual(inst.args[0], path.join(copyDir, 'current', 'bin', 'keyflip.js'));
  assert.match(fs.readFileSync(inst.args[0], 'utf8'), /v1/);

  // Advance to v2
  fs.writeFileSync(path.join(repo, 'bin', 'keyflip.js'), '#!/usr/bin/env node\nconsole.log("v2");\n', { mode: 0o755 });
  gitIn(repo, ['add', 'bin/keyflip.js']);
  gitIn(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'v2']);
  gitIn(repo, ['push', 'origin', 'main']);

  let sawScriptBeforeSwap = false;
  let scriptWasV1BeforeSwap = false;
  const ref2 = svc.refresh(
    { platform: 'darwin' },
    {
      home: home,
      repoDir: repo,
      copyDir: copyDir,
      nowMs: 2000,
      run: runner,
      onBeforeSwap: function (info) {
        sawScriptBeforeSwap = fs.existsSync(info.script);
        scriptWasV1BeforeSwap = /v1/.test(fs.readFileSync(info.script, 'utf8'));
      },
    },
  );
  assert.strictEqual(ref2.ok, true, ref2.detail);
  assert.strictEqual(sawScriptBeforeSwap, true, 'current script remains reachable right before swap');
  assert.strictEqual(scriptWasV1BeforeSwap, true, 'current script still serves v1 until atomic symlink rename');
  assert.strictEqual(fs.statSync(copyDir).ino, copyDirInode, 'copyDir itself is never moved or deleted');
  assert.match(fs.readFileSync(ref2.script, 'utf8'), /v2/);
  assert.strictEqual(fs.existsSync(rel1Dir), true, 'previous release directory stays intact for in-flight ticks');

  const rel2Dir = fs.realpathSync(path.join(copyDir, 'current'));
  const rel2Name = path.basename(rel2Dir);
  assert.notStrictEqual(rel2Name, rel1Name);

  // Advance to v3 -> v1 pruned, v2 retained, v3 active
  fs.writeFileSync(path.join(repo, 'bin', 'keyflip.js'), '#!/usr/bin/env node\nconsole.log("v3");\n', { mode: 0o755 });
  gitIn(repo, ['add', 'bin/keyflip.js']);
  gitIn(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'v3']);
  gitIn(repo, ['push', 'origin', 'main']);

  const ref3 = svc.refresh(
    { platform: 'darwin' },
    { home: home, repoDir: repo, copyDir: copyDir, nowMs: 3000, run: runner },
  );
  assert.strictEqual(ref3.ok, true, ref3.detail);
  assert.match(fs.readFileSync(ref3.script, 'utf8'), /v3/);
  assert.strictEqual(fs.existsSync(rel2Dir), true, 'v2 release kept for in-flight ticks');
  assert.strictEqual(fs.existsSync(rel1Dir), false, 'v1 release pruned once superseded by two generations');

  // Tamper check: non-symlink current refuses refresh
  fs.rmSync(path.join(copyDir, 'current'));
  fs.mkdirSync(path.join(copyDir, 'current'), { recursive: true });
  const rTamper = svc.refresh({ platform: 'darwin' }, { home: home, repoDir: repo, copyDir: copyDir, run: runner });
  assert.strictEqual(rTamper.ok, false);
  assert.strictEqual(rTamper.reason, 'corrupt-copy-dir');
});

test('fixed service copy: status marks local tracking ref and refresh --fetch fetches remote origin/main', function (t) {
  const { base, remote, repo, copyDir, home, c1 } = makeTempGitPair(t);
  const runner = realGitFakeLaunchdRunner([]);
  const writePlist = (p, content) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };

  const inst = svc.install(
    { platform: 'darwin' },
    { home: home, repoDir: repo, copyDir: copyDir, run: runner, writePlist: writePlist },
  );
  assert.strictEqual(inst.ok, true, inst.detail);

  // Another clone pushes to remote so repo's local origin/main is stale
  const otherClone = path.join(base, 'other');
  const cl = spawnSync('git', ['clone', '-b', 'main', remote, otherClone], { encoding: 'utf8' });
  assert.strictEqual(cl.status, 0, cl.stderr);
  fs.writeFileSync(path.join(otherClone, 'bin', 'keyflip.js'), '#!/usr/bin/env node\nconsole.log("vRemote");\n', {
    mode: 0o755,
  });
  gitIn(otherClone, ['add', 'bin/keyflip.js']);
  gitIn(otherClone, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'remote-v2']);
  gitIn(otherClone, ['push', 'origin', 'main']);
  const cRemote = gitIn(otherClone, ['rev-parse', 'HEAD']);
  assert.notStrictEqual(cRemote, c1);

  // Without fetch: status clearly reports comparison is against local tracking ref
  const stLocal = svc.status({ platform: 'darwin' }, { home: home, run: runner });
  assert.strictEqual(stLocal.matchesOriginMain, true);
  assert.strictEqual(stLocal.originMainRefSource, 'local-tracking');
  assert.match(stLocal.originMainNote, /local remote-tracking ref/);

  // Fetch failure aborts cleanly without changing copy
  const failFetchRunner = (cmd, args, stdin, opts) => {
    if (cmd === 'git' && args && args.indexOf('fetch') !== -1) {
      return { code: 128, stdout: '', stderr: 'fatal: could not read from remote' };
    }
    return runner(cmd, args, stdin, opts);
  };
  const failFetch = svc.refresh(
    { platform: 'darwin' },
    { home: home, repoDir: repo, copyDir: copyDir, fetch: true, run: failFetchRunner },
  );
  assert.strictEqual(failFetch.ok, false);
  assert.strictEqual(failFetch.reason, 'fetch-failed');
  assert.strictEqual(svc.readCopyCommit(copyDir), c1);

  // refresh with fetch: true fetches remote origin/main and deploys cRemote
  const okFetch = svc.refresh(
    { platform: 'darwin' },
    { home: home, repoDir: repo, copyDir: copyDir, fetch: true, run: runner },
  );
  assert.strictEqual(okFetch.ok, true, okFetch.detail);
  assert.strictEqual(okFetch.fetched, true);
  assert.strictEqual(okFetch.originMainRefSource, 'fetched');
  assert.strictEqual(okFetch.commit, cRemote);
  assert.strictEqual(svc.readCopyCommit(copyDir), cRemote);
  assert.match(fs.readFileSync(path.join(copyDir, 'current', 'bin', 'keyflip.js'), 'utf8'), /vRemote/);
});
