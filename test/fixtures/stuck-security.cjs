// Loaded with `node --require` into a keyflip CLI run by test/keychain-stuck.test.js (FAB-5184).
//
// It stands in for a Keychain that does not answer: every `security` call "times out" at once and is logged,
// one JSON line per call, to the file named by FAKE_SECURITY_LOG: { op, item, timeoutMs } (timeoutMs is null when
// the caller gave no limit, i.e. the call would have waited forever). FAKE_SECURITY_MODE=notfound makes it a
// healthy Keychain that answers "not found" (exit 44) at once instead. Every other program is refused, and
// fetch rejects: the real `security` (or anything else) never runs.
'use strict';
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');

const LOG = process.env.FAKE_SECURITY_LOG;
const HEALTHY = process.env.FAKE_SECURITY_MODE === 'notfound';

function log(entry) {
  if (LOG) fs.appendFileSync(LOG, JSON.stringify(entry) + '\n');
}
function isSecurity(cmd) {
  return path.basename(String(cmd || '')) === 'security';
}
function itemOf(args) {
  const a = Array.isArray(args) ? args.map(String) : [];
  const i = a.indexOf('-s');
  return i !== -1 && i + 1 < a.length ? a[i + 1] : null;
}
function limitOf(opts) {
  return opts && typeof opts.timeout === 'number' && opts.timeout > 0 ? opts.timeout : null;
}
function timeoutError() {
  const e = new Error('spawnSync security ETIMEDOUT');
  e.code = 'ETIMEDOUT';
  return e;
}

cp.spawnSync = function (cmd, args, opts) {
  if (!isSecurity(cmd)) return { status: 1, stdout: '', stderr: 'fake: refused', error: null, pid: 0, output: [] };
  log({ op: (args && args[0]) || '', item: itemOf(args), timeoutMs: limitOf(opts) });
  if (HEALTHY)
    return {
      status: 44,
      stdout: '',
      stderr: 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n',
      error: null,
      pid: 0,
      output: [],
    };
  return { status: null, signal: 'SIGTERM', stdout: '', stderr: '', error: timeoutError(), pid: 0, output: [] };
};

const unended = new Set();
function fakeChild(cmd, args, closeCode) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.pid = 0;
  child.kill = function () {
    unended.delete(child);
    setImmediate(function () {
      child.emit('exit', null, 'SIGKILL');
      child.emit('close', null, 'SIGKILL');
    });
    return true;
  };
  if (closeCode === null) {
    child.entry = { op: (args && args[0]) || '', item: itemOf(args), async: true };
    unended.add(child);
  } else {
    setImmediate(function () {
      child.emit('exit', closeCode, null);
      child.emit('close', closeCode, null);
    });
  }
  return child;
}
cp.spawn = function (cmd, args) {
  if (!isSecurity(cmd)) return fakeChild(cmd, args, 1);
  log({ op: (args && args[0]) || '', item: itemOf(args), timeoutMs: null, async: true });
  return fakeChild(cmd, args, HEALTHY ? 44 : null);
};
cp.execFileSync = function () {
  const e = new Error('fake: refused');
  e.status = 1;
  throw e;
};
cp.execSync = cp.execFileSync;
cp.execFile = function () {
  const cb = arguments[arguments.length - 1];
  if (typeof cb === 'function') setImmediate(cb, Object.assign(new Error('fake: refused'), { code: 1 }), '', '');
  return fakeChild('', [], 1);
};
cp.exec = cp.execFile;
require('module').syncBuiltinESMExports();

globalThis.fetch = function () {
  return Promise.reject(new Error('fake: no network'));
};

process.on('exit', function () {
  unended.forEach(function (child) {
    log(Object.assign({ unended: true }, child.entry));
  });
});
