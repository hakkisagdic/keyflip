// pidAlive: the one liveness probe. Numbers and decimal-integer strings are probed; everything else,
// including pid 0 and negative values (which process.kill would treat as process groups), is dead.
import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { pidAlive } from '../src/pid.js';

test('pidAlive: the running test process is alive, as a number and as a string', () => {
  assert.strictEqual(pidAlive(process.pid), true);
  assert.strictEqual(pidAlive(String(process.pid)), true);
});

test('pidAlive: pid 0, negative, fractional and non-numeric values are dead', () => {
  const bads = [0, -1, -process.pid, 1.5, NaN, Infinity, '0', '-1', '12abc', '', ' 1', null, undefined, {}, [], true];
  for (const bad of bads) {
    assert.strictEqual(pidAlive(bad), false, 'expected dead for ' + String(bad));
  }
});

test('pidAlive: a process that has exited is dead', () => {
  const r = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  const pid = Number(r.stdout);
  assert.ok(pid > 0);
  assert.strictEqual(pidAlive(pid), false);
});
