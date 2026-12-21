// src/spawnguard.js: a test run never reaches a real desktop tool or a real webhook.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { tmpdir, makeCtx } from './helpers.js';
import * as exec from '../src/exec.js';
import * as guard from '../src/spawnguard.js';
import * as notify from '../src/notify.js';

function withLog(fn) {
  const file = path.join(tmpdir(), 'spawns.log');
  const prev = process.env.KEYFLIP_SPAWN_LOG;
  process.env.KEYFLIP_SPAWN_LOG = file;
  return Promise.resolve(fn(file)).finally(function () {
    if (prev === undefined) delete process.env.KEYFLIP_SPAWN_LOG;
    else process.env.KEYFLIP_SPAWN_LOG = prev;
  });
}

test('the guard is armed under the test runner', function () {
  assert.equal(guard.active(), true);
});

test('exec.run refuses osascript, open, say and terminal-notifier and logs each', function () {
  return withLog(function (file) {
    for (const cmd of ['/usr/bin/osascript', 'open', 'say', 'terminal-notifier']) {
      const r = exec.run(cmd, ['-e', 'beep']);
      assert.equal(r.code, 1);
      assert.equal(r.refused, true);
      assert.ok(r.error && r.error.code === 'KEYFLIP_TEST_GUARD');
    }
    assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 4);
  });
});

test('exec.run still runs ordinary commands', function () {
  const r = exec.run(process.execPath, ['-e', 'process.stdout.write("ok")']);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, 'ok');
});

test('notify.send with desktop on and no injected runner spawns nothing real (refused and logged)', function () {
  return withLog(async function (file) {
    const before = guard.refusedCount();
    const ctx = makeCtx({ platform: 'darwin' });
    notify.setConfig(ctx, { desktop: true, events: ['switch'] });
    const r = await notify.send(ctx, 'switch', { to: 'a' });
    assert.equal(r.sent, false);
    assert.equal(r.channels[0].reason, 'test-refused');
    assert.equal(guard.refusedCount(), before + 1);
    assert.match(fs.readFileSync(file, 'utf8'), /^spawn Keyflip /);
  });
});

test('notify.sendDesktop without injected runner or app seam is refused and logged', function () {
  return withLog(async function (file) {
    const ctx = makeCtx({ platform: 'darwin' });
    const r = await notify.sendDesktop(ctx, { title: 'Alert', body: 'Body', group: 'g1' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 1);
    assert.equal(r.reason, 'test-refused');
    assert.match(fs.readFileSync(file, 'utf8'), /^spawn Keyflip /);
  });
});

test('notify.sendDesktop refuses an explicit executable or symlink resolving outside tmpdir', function () {
  return withLog(async function (file) {
    const ctx = makeCtx({ platform: 'darwin' });
    const rReal = await notify.sendDesktop(ctx, { title: 'T', body: 'B' }, { appPath: process.execPath });
    assert.equal(rReal.ok, false);
    assert.equal(rReal.code, 1);
    assert.equal(rReal.reason, 'test-refused');

    if (process.platform !== 'win32') {
      const linkPath = path.join(tmpdir(), 'Keyflip-link');
      fs.symlinkSync(process.execPath, linkPath);
      const rLink = await notify.sendDesktop(ctx, { title: 'T', body: 'B' }, { appPath: linkPath });
      assert.equal(rLink.ok, false);
      assert.equal(rLink.code, 1);
      assert.equal(rLink.reason, 'test-refused');
    }

    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    assert.ok(lines.length >= 1);
    lines.forEach((l) => assert.match(l, /^spawn /));
  });
});

test('notify.send with desktop on and an explicit temp stub runs it without writing to spawns.log', function () {
  if (process.platform === 'win32') return;
  return withLog(async function (file) {
    const ctx = makeCtx({ platform: 'darwin' });
    notify.setConfig(ctx, { desktop: true, events: ['switch'] });
    const stub = path.join(tmpdir(), 'Keyflip-stub');
    fs.writeFileSync(stub, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const r = await notify.send(ctx, 'switch', { to: 'a' }, { appPath: stub });
    assert.equal(r.sent, true);
    assert.equal(fs.existsSync(file), false);
  });
});

test('notify.send never fires a banner when the desktop setting is off, even with forceDesktop', function () {
  return withLog(async function (file) {
    const ctx = makeCtx({ platform: 'darwin' });
    notify.setConfig(ctx, { desktop: false, events: ['switch'] });
    const calls = [];
    const run = function () {
      calls.push(arguments);
      return { code: 0, stdout: '', stderr: '' };
    };
    await notify.send(ctx, 'switch', { to: 'a' }, { run: run });
    await notify.send(ctx, 'token-refresh', { to: 'a' }, { run: run, force: true, forceDesktop: true });
    assert.equal(calls.length, 0);
    assert.equal(fs.existsSync(file), false);
  });
});

test('an injected runner is used and the guard is not involved', function () {
  return withLog(async function (file) {
    const ctx = makeCtx({ platform: 'darwin' });
    notify.setConfig(ctx, { desktop: true, events: ['switch'] });
    let n = 0;
    const r = await notify.send(
      ctx,
      'switch',
      { to: 'a' },
      {
        run: function () {
          n++;
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    );
    assert.equal(n, 1);
    assert.equal(r.sent, true);
    assert.equal(fs.existsSync(file), false);
  });
});

test('a real webhook POST is refused unless a fetch was injected', function () {
  return withLog(async function (file) {
    const ctx = makeCtx({ platform: 'linux' });
    notify.setConfig(ctx, { webhook: 'https://example.invalid/hook', desktop: false, events: ['switch'] });
    const r = await notify.send(ctx, 'switch', { to: 'a' });
    assert.equal(r.sent, false);
    assert.equal(r.channels[0].reason, 'test-offline');
    assert.match(fs.readFileSync(file, 'utf8'), /^fetch /);
    let hit = 0;
    const r2 = await notify.send(
      ctx,
      'switch',
      { to: 'a' },
      {
        fetch: async function () {
          hit++;
          return { ok: true, status: 200 };
        },
      },
    );
    assert.equal(hit, 1);
    assert.equal(r2.sent, true);
  });
});

test('exec.run refuses every `claude auth ...` call of the real binary (logout, login, status)', function () {
  const before = guard.refusedCount();
  assert.equal(exec.run('claude', ['auth', 'logout']).refused, true);
  assert.equal(exec.run('claude', ['auth', 'login', '--claudeai']).refused, true);
  assert.equal(exec.run('claude', ['auth', 'status']).refused, true);
  assert.equal(guard.refusedCount(), before + 3);
});

test('a loopback webhook sink is allowed without an injected fetch', function () {
  assert.equal(guard.refuseFetch(false, 'http://127.0.0.1:5000/hook'), false);
  assert.equal(guard.refuseFetch(false, 'http://localhost:5000/hook'), false);
});

test('a stand-in claude under the temp dir may answer `auth status`', function () {
  if (process.platform === 'win32') return;
  const dir = tmpdir();
  const bin = path.join(dir, 'claude');
  fs.writeFileSync(bin, '#!/bin/sh\necho stub\n');
  fs.chmodSync(bin, 0o755);
  const r = exec.run(bin, ['auth', 'status']);
  assert.equal(r.refused, undefined);
  assert.equal(r.stdout.trim(), 'stub');
});

// Without KEYFLIP_KEYCHAIN_FILE (the suite sets it, and exec.run then redirects item calls to that throwaway
// file) a call that names no keychain is what the guard must refuse.
function withoutKeychainEnv(fn) {
  const prev = process.env.KEYFLIP_KEYCHAIN_FILE;
  delete process.env.KEYFLIP_KEYCHAIN_FILE;
  return Promise.resolve(fn()).finally(function () {
    if (prev !== undefined) process.env.KEYFLIP_KEYCHAIN_FILE = prev;
  });
}

// Keychain class: security (bare name and absolute path) and kfkc never run without an explicit temp keychain file.
test('exec.run refuses security and kfkc without an explicit temp keychain file and logs one line each', function () {
  return withoutKeychainEnv(() =>
    withLog(function (file) {
      const calls = [
        ['/usr/bin/security', ['find-generic-password', '-s', 'keyflip:kiro-apikey:SECRET-NAME']],
        ['security', ['add-generic-password', '-s', 'x', '-a', 'y', '-w', 'z']],
        ['/usr/bin/security', ['-i']],
        ['/tmp/some/kfkc', ['stat', 'svc']],
      ];
      for (const [cmd, args] of calls) {
        const r = exec.run(
          cmd,
          args,
          cmd.endsWith('security') && args[0] === '-i' ? 'delete-generic-password -s "x"\n' : undefined,
        );
        assert.equal(r.code, 1, cmd);
        assert.equal(r.refused, true);
      }
      const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
      assert.equal(lines.length, 4);
      lines.forEach((l) => assert.match(l, /^keychain /));
      assert.ok(!fs.readFileSync(file, 'utf8').includes('SECRET-NAME'), 'argv (service names) is never logged');
    }),
  );
});

test('the real kiro-cli is refused whatever it is asked (it reads its login from the Keychain itself); a stand-in under the temp dir runs', function () {
  return withLog(function (file) {
    const real = '/Applications/Kiro CLI.app/Contents/MacOS/kiro-cli';
    for (const cmd of ['kiro-cli', real]) {
      // asked of the guard first: if it did not refuse, the real program must not be started by this test
      assert.ok(guard.refuseCommand(cmd, ['user', 'whoami']), cmd);
      const r = exec.run(cmd, ['user', 'whoami']);
      assert.equal(r.refused, true);
    }
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    assert.deepEqual(new Set(lines), new Set(['keychain kiro-cli user']));
    const fake = path.join(tmpdir(), 'kiro-cli');
    fs.writeFileSync(fake, '#!/bin/sh\necho stand-in\n', { mode: 0o755 });
    assert.equal(guard.refuseCommand(fake, ['user', 'whoami']), null);
  });
});

test('a keychain file outside the temp dir does not unlock the guard; changing the search list is refused even for temp', function () {
  return withoutKeychainEnv(() =>
    withLog(function (file) {
      const tmpKc = path.join(tmpdir(), 'ok.keychain-db');
      assert.equal(guard.isTempKeychainFile(tmpKc), true);
      assert.equal(guard.isTempKeychainFile('/Users/someone/Library/Keychains/login.keychain-db'), false);
      assert.equal(guard.isTempKeychainFile('relative.keychain-db'), false);
      let r = exec.run('/usr/bin/security', [
        'find-generic-password',
        '-s',
        'x',
        '/Users/someone/Library/Keychains/login.keychain-db',
      ]);
      assert.equal(r.refused, true);
      r = exec.run('/usr/bin/security', ['list-keychains', '-d', 'user', '-s', tmpKc]);
      assert.equal(r.refused, true);
      r = exec.run('/usr/bin/security', ['default-keychain', '-s', tmpKc]);
      assert.equal(r.refused, true);
      r = exec.run('/usr/bin/security', ['-i'], 'find-generic-password -s "x" "/Users/someone/login.keychain-db"\n');
      assert.equal(r.refused, true);
      assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 4);
    }),
  );
});

test('a call that names a throwaway keychain file under the temp dir is let through (it cannot reach the login Keychain)', function () {
  return withLog(function (file) {
    const tmpKc = path.join(tmpdir(), 'nonexistent.keychain-db');
    const r = exec.run('/usr/bin/security', ['show-keychain-info', tmpKc]);
    assert.ok(!r.refused, 'allowed through the guard');
    const r2 = exec.run('/usr/bin/security', ['-i'], 'show-keychain-info "' + tmpKc + '"\n');
    assert.ok(!r2.refused);
    assert.ok(!fs.existsSync(file) || fs.readFileSync(file, 'utf8').trim() === '');
    assert.equal(guard.helperAllowed({ KFKC_KEYCHAIN: tmpKc }), true);
    assert.equal(guard.helperAllowed({}), false);
    assert.match(fs.readFileSync(file, 'utf8'), /^keychain kfkc helper/);
  });
});
