import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import { isValidModelId } from '../src/modelid.js';
import * as router from '../src/router.js';

test('isValidModelId accepts valid model ids and boundary lengths', function () {
  const valid = [
    'claude-opus-4-8',
    'us.anthropic.claude-x',
    'anthropic/x',
    'gpt-4o@2024',
    'a',
    'a'.repeat(200),
    'meta:llama_3',
  ];
  valid.forEach(function (id) {
    assert.strictEqual(isValidModelId(id), true, 'expected valid: ' + id);
  });
});

test('isValidModelId rejects invalid, oversized, reserved, and non-string values', function () {
  const invalid = [
    '',
    'a'.repeat(201),
    '-claude',
    '.claude',
    'claude opus',
    ' claude',
    'claude ',
    '__proto__',
    'prototype',
    'constructor',
    null,
    undefined,
    42,
    {},
    [],
    true,
  ];
  invalid.forEach(function (id) {
    assert.strictEqual(isValidModelId(id), false, 'expected invalid: ' + String(id));
  });
});

test('router.isValidModel remains an alias of isValidModelId', function () {
  assert.strictEqual(router.isValidModel, isValidModelId);
});
