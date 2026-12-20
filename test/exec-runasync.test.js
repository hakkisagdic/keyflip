import test from 'node:test';
import assert from 'node:assert';
import os from 'os';
import path from 'path';
import { runAsync } from '../src/exec.js';
import { slow } from './helpers.js';

test('runAsync writes stdin and captures stdout', async function () {
  const res = await runAsync(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], 'hello', {
    timeoutMs: 5000,
  });
  assert.strictEqual(res.code, 0);
  assert.strictEqual(res.stdout, 'hello');
  assert.strictEqual(res.stderr, '');
  assert.strictEqual(res.error, null);
  assert.strictEqual(res.timedOut, false);
});

test('runAsync returns non-zero exit code', async function () {
  const res = await runAsync(process.execPath, ['-e', 'process.exit(3)'], undefined, { timeoutMs: 5000 });
  assert.strictEqual(res.code, 3);
  assert.strictEqual(res.error, null);
  assert.strictEqual(res.timedOut, false);
});

test('runAsync enforces timeoutMs without blocking the event loop', async function () {
  let ticks = 0;
  const iv = setInterval(function () {
    ticks += 1;
  }, 20);
  const start = Date.now();
  let res;
  try {
    res = await runAsync(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], undefined, { timeoutMs: 200 });
  } finally {
    clearInterval(iv);
  }
  const elapsed = Date.now() - start;
  assert.strictEqual(res.timedOut, true);
  assert.strictEqual(res.code, 1);
  assert.ok(elapsed < 2000 * slow(), 'timed out child must resolve well under 2 s * slow() (took ' + elapsed + ' ms)');
  assert.ok(ticks >= 3, 'event loop stayed free (ticks=' + ticks + ')');
});

test('runAsync resolves with error and code 1 when binary is missing', async function () {
  const missing = path.join(os.tmpdir(), 'keyflip-missing-binary-' + process.pid + '-' + Date.now());
  const res = await runAsync(missing, [], undefined, { timeoutMs: 5000 });
  assert.strictEqual(res.code, 1);
  assert.strictEqual(res.stdout, '');
  assert.strictEqual(res.stderr, '');
  assert.strictEqual(res.timedOut, false);
  assert.ok(res.error instanceof Error, 'error object is returned');
});

test('runAsync resolves at timeoutMs even when a grandchild holds stdout/stderr open', async function () {
  const script =
    "const { spawn } = require('child_process');" +
    "const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: 'inherit', detached: true });" +
    'gc.unref();' +
    'setTimeout(() => {}, 10000);';
  const start = Date.now();
  const res = await runAsync(process.execPath, ['-e', script], undefined, { timeoutMs: 300 });
  const elapsed = Date.now() - start;
  assert.strictEqual(res.timedOut, true);
  assert.strictEqual(res.code, 1);
  assert.strictEqual(res.error, null);
  assert.ok(elapsed < 1500 * slow(), 'timed out child must resolve under 1.5 s * slow() (took ' + elapsed + ' ms)');
});

test('runAsync resolves shortly after child exit even when a grandchild holds stdout/stderr open', async function () {
  const script =
    "const { spawn } = require('child_process');" +
    "const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: 'inherit', detached: true });" +
    'gc.unref();' +
    'process.exit(0);';
  const start = Date.now();
  const res = await runAsync(process.execPath, ['-e', script], undefined, { timeoutMs: 5000 });
  const elapsed = Date.now() - start;
  assert.strictEqual(res.code, 0);
  assert.strictEqual(res.timedOut, false);
  assert.strictEqual(res.error, null);
  assert.ok(elapsed < 1500 * slow(), 'exited child must resolve under 1.5 s * slow() (took ' + elapsed + ' ms)');
});
