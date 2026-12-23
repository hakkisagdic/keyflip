// FAB-5439: an endpoint key read from its owner's 0600 file at every call, never copied.
// src/keyfile.js is the one reader; these tests pin every check it makes on the opened descriptor
// (regular file, no symlink, owner, mode exactly 0600, 1..4096 bytes, one printable line) and that
// a refusal names the path and the reason only — never a byte of the content.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import * as keyfile from '../src/keyfile.js';

const FAKE = 'FAKE-EXAMPLE-KEY-0001';
const FAKE2 = 'FAKE-EXAMPLE-KEY-0002';
const posix = process.platform !== 'win32';

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-keyfile-'));
}

function keyFile(dir, content, mode) {
  const f = path.join(dir, 'endpoint.key');
  fs.writeFileSync(f, content);
  fs.chmodSync(f, mode === undefined ? 0o600 : mode);
  return f;
}

function refused(fn, reasonRe) {
  let err = null;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'expected a refusal');
  assert.ok(err instanceof keyfile.KeyFileError, 'a KeyFileError, got ' + (err && err.name));
  assert.match(err.reason, reasonRe);
  assert.ok(!String(err.message).includes('FAKE-EXAMPLE'), 'the refusal never carries the content');
  return err;
}

test('a 0600 file of the current user is read, trimmed of its newline', { skip: !posix }, function () {
  const f = keyFile(tmpdir(), FAKE + '\n');
  assert.deepStrictEqual(keyfile.check(f), { ok: true, path: f });
  assert.strictEqual(keyfile.read(f), FAKE);
});

test('the file is read at every call: a rotated key is picked up', { skip: !posix }, function () {
  const f = keyFile(tmpdir(), FAKE);
  assert.strictEqual(keyfile.read(f), FAKE);
  fs.writeFileSync(f, FAKE2);
  assert.strictEqual(keyfile.read(f), FAKE2);
  // A file that stops passing the checks after a good read is refused, not served from memory.
  fs.chmodSync(f, 0o644);
  refused(() => keyfile.read(f), /mode is 0644/);
});

test('any mode other than exactly 0600 is refused, with the path and the mode', { skip: !posix }, function () {
  const dir = tmpdir();
  [0o644, 0o640, 0o604, 0o400, 0o700, 0o660].forEach(function (m) {
    const f = keyFile(dir, FAKE, m);
    const e = refused(() => keyfile.read(f), /must be 0600/);
    assert.ok(e.message.includes(f), 'the path is named');
    assert.strictEqual(keyfile.check(f).ok, false);
    fs.chmodSync(f, 0o600);
    fs.rmSync(f);
  });
});

test('a symlink is refused, even one pointing at a valid key file', { skip: !posix }, function () {
  const dir = tmpdir();
  const real = keyFile(dir, FAKE);
  const link = path.join(dir, 'link.key');
  fs.symlinkSync(real, link);
  refused(() => keyfile.read(link), /symlink/);
  assert.strictEqual(keyfile.check(link).ok, false);
});

test('a file swapped for a symlink after a check is refused at the read', { skip: !posix }, function () {
  const dir = tmpdir();
  const f = keyFile(dir, FAKE);
  assert.ok(keyfile.check(f).ok);
  const other = path.join(dir, 'other.key');
  fs.writeFileSync(other, FAKE2);
  fs.chmodSync(other, 0o600);
  fs.rmSync(f);
  fs.symlinkSync(other, f);
  refused(() => keyfile.read(f), /symlink/);
});

test('a file of another owner is refused', { skip: !posix }, function () {
  const f = keyFile(tmpdir(), FAKE);
  const real = process.getuid;
  process.getuid = function () {
    return real.call(process) + 1;
  };
  try {
    refused(() => keyfile.read(f), /not owned by the current user/);
    assert.strictEqual(keyfile.check(f).ok, false);
  } finally {
    process.getuid = real;
  }
});

test('size: empty and over 4096 bytes are refused, exactly 4096 is read', { skip: !posix }, function () {
  const dir = tmpdir();
  refused(() => keyfile.read(keyFile(dir, '')), /is empty/);
  fs.rmSync(path.join(dir, 'endpoint.key'));
  refused(() => keyfile.read(keyFile(dir, 'x'.repeat(4097))), /larger than 4096/);
  fs.rmSync(path.join(dir, 'endpoint.key'));
  assert.strictEqual(keyfile.read(keyFile(dir, 'x'.repeat(4096))).length, 4096);
  fs.rmSync(path.join(dir, 'endpoint.key'));
  refused(() => keyfile.read(keyFile(dir, ' \n\t\n')), /holds no key/);
});

test('content that is not one printable token is refused', { skip: !posix }, function () {
  const dir = tmpdir();
  ['FAKE-EXAMPLE-KEY-0001\nsecond-line', 'FAKE-KEY EXAMPLE', 'FAKE-EXAMPLE-KEY\u0000x', 'FAKE-EXAMPLE-KEY-ç'].forEach(
    function (c) {
      const f = keyFile(dir, c);
      refused(() => keyfile.read(f), /single-line key/);
      fs.rmSync(f);
    },
  );
});

test('missing files, directories and FIFOs are refused without hanging', { skip: !posix }, function () {
  const dir = tmpdir();
  refused(() => keyfile.read(path.join(dir, 'nope.key')), /does not exist/);
  const sub = path.join(dir, 'sub');
  fs.mkdirSync(sub, { mode: 0o700 });
  fs.chmodSync(sub, 0o600);
  refused(() => keyfile.read(sub), /not a regular file|directory|cannot be opened/);
  fs.chmodSync(sub, 0o700);
  const fifo = path.join(dir, 'fifo.key');
  const mk = spawnSync('mkfifo', ['-m', '600', fifo]);
  if (mk.status === 0) refused(() => keyfile.read(fifo), /not a regular file/);
});

test('only an absolute or ~/ path is accepted; ~ is the home folder', { skip: !posix }, function () {
  ['relative/key', 'endpoint.key', './key', '', FAKE].forEach(function (p) {
    assert.strictEqual(keyfile.isPathShaped(p), false, JSON.stringify(p));
    const e = refused(() => keyfile.read(p), /absolute path|no path/);
    assert.ok(!e.message.includes(FAKE), 'a key pasted as the path is not echoed');
  });
  const home = tmpdir();
  const was = process.env.HOME;
  process.env.HOME = home;
  try {
    keyFile(home, FAKE);
    assert.strictEqual(keyfile.read('~/endpoint.key'), FAKE);
    assert.strictEqual(keyfile.check('~/endpoint.key').path, path.join(home, 'endpoint.key'));
  } finally {
    process.env.HOME = was;
  }
});

test('check() never reads the content', { skip: !posix }, function () {
  const f = keyFile(tmpdir(), FAKE);
  const realRead = fs.readSync;
  let reads = 0;
  fs.readSync = function () {
    reads++;
    return realRead.apply(fs, arguments);
  };
  try {
    assert.strictEqual(keyfile.check(f).ok, true);
  } finally {
    fs.readSync = realRead;
  }
  assert.strictEqual(reads, 0);
});

test('where owner and mode cannot be checked (Windows) every key file is refused', { skip: posix }, function () {
  const dir = tmpdir();
  const f = path.join(dir, 'endpoint.key');
  fs.writeFileSync(f, FAKE);
  refused(() => keyfile.read(f), /cannot be checked on this platform/);
  assert.strictEqual(keyfile.check(f).ok, false);
});
