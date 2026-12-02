// atomicWrite / atomicWriteChunks: when the rename AND the in-place fallback both fail, the temp file
// (the only complete copy) must survive and the error must name it without carrying the data.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { atomicWrite, atomicWriteChunks } from '../src/fsutil.js';
import { tmpdir } from './helpers.js';

const SECRET = 'sk-ant-oat01-NEW-SECRET-BYTES-0123456789';

// A target that is a non-empty directory: rename(file -> dir) and writeFileSync(dir) both throw.
function blockedTarget() {
  const dir = tmpdir();
  const target = path.join(dir, 'cred.json');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'keep'), 'x');
  return { dir: dir, target: target };
}

function tmps(dir) {
  return fs.readdirSync(dir).filter(function (f) {
    return f.indexOf('cred.json.tmp-') === 0;
  });
}

test('atomicWrite keeps the temp file and throws EATOMIC when rename and the in-place write both fail', function () {
  const b = blockedTarget();
  let err = null;
  try {
    atomicWrite(b.target, SECRET, 0o600);
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'must throw');
  assert.strictEqual(err.code, 'EATOMIC');
  const left = tmps(b.dir);
  assert.strictEqual(left.length, 1, 'the temp file is kept');
  const tmpPath = path.join(b.dir, left[0]);
  assert.ok(err.message.indexOf(tmpPath) !== -1, 'message names the temp path');
  assert.strictEqual(fs.readFileSync(tmpPath, 'utf8'), SECRET, 'temp holds the full new bytes');
  assert.ok(err.message.indexOf(SECRET) === -1, 'message never carries the data');
  assert.ok(err.message.indexOf('NEW-SECRET') === -1);
});

test('atomicWriteChunks keeps the temp file and throws EATOMIC when rename and the copy both fail', function () {
  const b = blockedTarget();
  let err = null;
  try {
    atomicWriteChunks(b.target, [SECRET.slice(0, 10), SECRET.slice(10)], 0o600);
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'must throw');
  assert.strictEqual(err.code, 'EATOMIC');
  const left = tmps(b.dir);
  assert.strictEqual(left.length, 1);
  const tmpPath = path.join(b.dir, left[0]);
  assert.ok(err.message.indexOf(tmpPath) !== -1);
  assert.strictEqual(fs.readFileSync(tmpPath, 'utf8'), SECRET);
  assert.ok(err.message.indexOf('NEW-SECRET') === -1);
});

test('atomicWrite success path leaves no temp file and the same bytes and mode', function (t) {
  const dir = tmpdir();
  const target = path.join(dir, 'cred.json');
  atomicWrite(target, SECRET, 0o600);
  assert.strictEqual(fs.readFileSync(target, 'utf8'), SECRET);
  assert.deepStrictEqual(tmps(dir), []);
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(target).mode & 0o777, 0o600);
  atomicWriteChunks(target, ['a', 'b'], 0o600);
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'ab');
  assert.deepStrictEqual(tmps(dir), []);
  void t;
});

test('atomicWrite fallback (rename fails, in-place write works) still succeeds and removes the temp file', function () {
  const dir = tmpdir();
  const target = path.join(dir, 'cred.json');
  fs.writeFileSync(target, 'OLD');
  const orig = fs.renameSync;
  fs.renameSync = function () {
    throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
  };
  try {
    atomicWrite(target, 'NEW', 0o600);
  } finally {
    fs.renameSync = orig;
  }
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'NEW');
  assert.deepStrictEqual(tmps(dir), []);
});
