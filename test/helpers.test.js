// slow(): the multiplier for short fixed test deadlines on a loaded machine.
import { test } from 'node:test';
import assert from 'node:assert';
import { slow } from './helpers.js';

function withEnv(own, scale, fn) {
  const saved = [process.env.KEYFLIP_TEST_SLOW, process.env.FAB_TIMEOUT_SCALE];
  const set = (k, v) => (v === undefined ? delete process.env[k] : (process.env[k] = v));
  set('KEYFLIP_TEST_SLOW', own);
  set('FAB_TIMEOUT_SCALE', scale);
  try {
    return fn();
  } finally {
    set('KEYFLIP_TEST_SLOW', saved[0]);
    set('FAB_TIMEOUT_SCALE', saved[1]);
  }
}

test('slow(): KEYFLIP_TEST_SLOW wins over FAB_TIMEOUT_SCALE', () => {
  assert.strictEqual(withEnv('3', '5', slow), 3);
});

test('slow(): empty KEYFLIP_TEST_SLOW falls to FAB_TIMEOUT_SCALE, rounded up', () => {
  assert.strictEqual(withEnv('', '2.4', slow), 3);
});

test('slow(): garbage values fall through to the load-based value', () => {
  for (const [own, scale] of [
    ['abc', 'xyz'],
    ['0', '0.5'],
    ['1.5', 'NaN'],
    ['-2', 'Infinity'],
  ]) {
    const n = withEnv(own, scale, slow);
    assert.ok(Number.isInteger(n) && n >= 1 && n <= 8, own + '/' + scale + ' -> ' + n);
  }
  assert.strictEqual(withEnv('abc', '4', slow), 4);
});

test('slow(): never above 8', () => {
  assert.strictEqual(withEnv('99', undefined, slow), 8);
  assert.strictEqual(withEnv(undefined, '50', slow), 8);
});
