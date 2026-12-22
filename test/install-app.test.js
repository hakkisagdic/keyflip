// install.sh, uninstall.sh and scripts/build-keyflip-app.sh share ~/Applications: the signed notification app
// (Keyflip.app) must outlive every install.sh run (FAB-5073). They run here for real, in a sandbox HOME, with
// stand-ins for the macOS tools first on PATH (uname, osacompile, swiftc, codesign).
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import _child_process from 'child_process';
import { fileURLToPath } from 'url';
import * as doctor from '../src/doctor.js';
import * as notify from '../src/notify.js';
import * as uninstall from '../src/uninstall.js';
import { makeCtx } from './helpers.js';

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const POSIX_ONLY = process.platform === 'win32' ? { skip: 'the shell installer is for macOS and Linux' } : {};

const STUBS = {
  uname: 'echo Darwin',
  // osacompile -o <App.app> <script>
  osacompile: 'mkdir -p "$2/Contents/MacOS" && cp "$3" "$2/Contents/MacOS/applet"',
  // the last argument is the output file
  swiftc: 'for out; do :; done; echo built > "$out"',
  codesign: 'exit 0',
  // never the machine's own global packages
  npm: 'exit 1',
};

function sandbox(stubs) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-install-'));
  const home = path.join(base, 'home');
  const bin = path.join(base, 'bin');
  const tmp = path.join(base, 'tmp');
  [home, bin, tmp].forEach(function (d) {
    fs.mkdirSync(d);
  });
  const all = Object.assign({}, STUBS, stubs);
  Object.keys(all).forEach(function (name) {
    fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n' + all[name] + '\n', { mode: 0o755 });
  });
  const apps = path.join(home, 'Applications');
  return { home: home, bin: bin, tmp: tmp, apps: apps, app: path.join(apps, 'Keyflip.app') };
}

function sh(sb, script, args) {
  const env = {
    HOME: sb.home,
    TMPDIR: sb.tmp,
    PATH: [sb.bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
  };
  const r = _child_process.spawnSync('bash', [path.join(REPO_ROOT, script)].concat(args || []), {
    encoding: 'utf8',
    env: env,
  });
  return r;
}

function putProgram(app, name, text) {
  const file = path.join(app, 'Contents', 'MacOS', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o755 });
  return file;
}

function has(sb, app, program) {
  return fs.existsSync(path.join(sb.apps, app, 'Contents', 'MacOS', program));
}

for (const args of [[], ['--link']]) {
  const how = ['install.sh'].concat(args).join(' ');

  test(how + ' leaves the signed notification app exactly as it is, on every run', POSIX_ONLY, function () {
    const sb = sandbox();
    const exe = putProgram(sb.app, 'Keyflip', 'signed app');
    const plist = path.join(sb.app, 'Contents', 'Info.plist');
    fs.writeFileSync(plist, 'dev.keyflip.notify');
    const before = [exe, plist, sb.app].map(function (p) {
      const st = fs.statSync(p);
      return [st.ino, st.mtimeMs];
    });
    for (let i = 0; i < 2; i++) {
      const r = sh(sb, 'install.sh', args);
      assert.strictEqual(r.status, 0, r.stderr);
      assert.ok(fs.existsSync(exe), 'the notification app is still there after run ' + (i + 1));
      assert.match(r.stdout, /Notification app -> kept/);
    }
    const after = [exe, plist, sb.app].map(function (p) {
      const st = fs.statSync(p);
      return [st.ino, st.mtimeMs];
    });
    assert.deepStrictEqual(after, before, 'not rebuilt, not touched');
    assert.strictEqual(has(sb, 'Keyflip.app', 'applet'), false, 'no launcher inside the notification app');
    // The launcher still exists and still opens the menu.
    const applet = fs.readFileSync(path.join(sb.apps, 'Keyflip Menu.app', 'Contents', 'MacOS', 'applet'), 'utf8');
    assert.match(applet, /do script "clear; '.*\/keyflip' menu"/);
  });

  test(how + ' moves an old launcher to its new name and names a build command that exists', POSIX_ONLY, function () {
    const sb = sandbox();
    putProgram(sb.app, 'applet', 'old launcher');
    const r = sh(sb, 'install.sh', args);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(fs.existsSync(sb.app), false, 'the old launcher is gone');
    assert.ok(has(sb, 'Keyflip Menu.app', 'applet'));
    const cmd = /bash "(.*build-keyflip-app\.sh)"/.exec(r.stdout);
    assert.ok(cmd, r.stdout);
    assert.ok(fs.existsSync(cmd[1]), 'the named script is part of the install');
    // and the installed keyflip names the same script itself
    assert.ok(fs.existsSync(path.join(sb.home, '.local', 'share', 'keyflip', 'scripts', 'build-keyflip-app.sh')));
  });
}

test('install.sh keeps the old launcher when the new one cannot be built', POSIX_ONLY, function () {
  const sb = sandbox({ osacompile: 'exit 1' });
  putProgram(sb.app, 'applet', 'old launcher');
  const r = sh(sb, 'install.sh');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(has(sb, 'Keyflip.app', 'applet'));
});

test('install.sh keeps a notification app that was built into an old launcher', POSIX_ONLY, function () {
  const sb = sandbox();
  putProgram(sb.app, 'applet', 'old launcher');
  putProgram(sb.app, 'Keyflip', 'signed app');
  const r = sh(sb, 'install.sh');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(has(sb, 'Keyflip.app', 'Keyflip'));
});

test('uninstall.sh and keyflip uninstall remove both apps', POSIX_ONLY, function () {
  const sb = sandbox();
  assert.strictEqual(sh(sb, 'install.sh').status, 0);
  putProgram(sb.app, 'Keyflip', 'signed app');
  assert.deepStrictEqual(fs.readdirSync(sb.apps).sort(), ['Keyflip Menu.app', 'Keyflip.app']);
  const planned = uninstall
    .installerArtifacts({ home: sb.home, platform: 'darwin', appDir: sb.apps })
    .map(function (f) {
      return f.path;
    });
  fs.readdirSync(sb.apps).forEach(function (name) {
    assert.ok(planned.includes(path.join(sb.apps, name)), 'keyflip uninstall removes ' + name);
  });
  const r = sh(sb, 'uninstall.sh');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(fs.readdirSync(sb.apps), []);
});

test('uninstall.sh removes the launcher of an older install', POSIX_ONLY, function () {
  const sb = sandbox();
  putProgram(sb.app, 'applet', 'old launcher');
  const r = sh(sb, 'uninstall.sh');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(fs.readdirSync(sb.apps), []);
});

test(
  'build-keyflip-app.sh takes an old launcher away, and install.sh then keeps what it built',
  POSIX_ONLY,
  function () {
    const sb = sandbox();
    putProgram(sb.app, 'applet', 'old launcher');
    const r = sh(sb, 'scripts/build-keyflip-app.sh');
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(fs.readdirSync(path.join(sb.app, 'Contents', 'MacOS')), ['Keyflip']);
    assert.deepStrictEqual(fs.readdirSync(sb.tmp), [], 'no build leftovers');
    assert.strictEqual(sh(sb, 'install.sh').status, 0);
    assert.ok(has(sb, 'Keyflip.app', 'Keyflip'));
  },
);

test('a build that fails leaves the installed app as it was', POSIX_ONLY, function () {
  const sb = sandbox({ swiftc: 'exit 1' });
  const exe = putProgram(sb.app, 'Keyflip', 'signed app');
  const r = sh(sb, 'scripts/build-keyflip-app.sh');
  assert.notStrictEqual(r.status, 0);
  assert.strictEqual(fs.readFileSync(exe, 'utf8'), 'signed app');
  assert.deepStrictEqual(fs.readdirSync(sb.app), ['Contents']);
  assert.deepStrictEqual(fs.readdirSync(path.join(sb.app, 'Contents')), ['MacOS']);
});

test(
  'doctor and notify send name the build command when the notification app is missing',
  POSIX_ONLY,
  async function () {
    const row = async function (ctx) {
      const r = await doctor.diagnose(ctx, { env: {} });
      return r.checks.filter(function (c) {
        return c.name === 'notification app';
      })[0];
    };
    const script = path.join(REPO_ROOT, 'scripts', 'build-keyflip-app.sh');
    const ctx = makeCtx({ platform: 'darwin' });
    assert.strictEqual(await row(ctx), undefined, 'nothing to say while banners are off and were never used');

    notify.setConfig(ctx, { desktop: true });
    const missing = await row(ctx);
    assert.strictEqual(missing.ok, 'warn');
    assert.ok(missing.fix.includes(script), missing.fix);

    // An old launcher at the same path is not the notification app.
    const app = path.join(ctx.home, 'Applications', 'Keyflip.app');
    putProgram(app, 'applet', 'old launcher');
    assert.strictEqual((await row(ctx)).ok, 'warn');
    const sent = await notify.sendDesktop(ctx, { title: 'T', body: 'B' }, { appPath: app });
    assert.strictEqual(sent.code, 3);
    assert.ok(sent.message.includes(script), sent.message);

    putProgram(app, 'Keyflip', 'signed app');
    assert.strictEqual((await row(ctx)).ok, true);

    // Used before (the app answered a send), banners off: a lost app is still reported.
    const used = makeCtx({ platform: 'darwin' });
    fs.writeFileSync(notify.notifyAppStatePath(used), '{}');
    assert.strictEqual((await row(used)).ok, 'warn');
    assert.strictEqual(await row(makeCtx({ platform: 'linux' })), undefined);
  },
);
