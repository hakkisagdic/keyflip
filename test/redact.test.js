import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { safeCause } from '../src/redact.js';
import { tmpdir } from './helpers.js';

test('safeCause strips JSON content excerpts from SyntaxError messages', function () {
  let caught;
  try {
    JSON.parse('{"accessToken":"FAKEzzplaceholderQQ1234","x":}');
  } catch (e) {
    caught = e;
  }
  const cause = safeCause(caught);
  assert.ok(cause instanceof Error);
  assert.match(cause.message, /^SyntaxError/);
  assert.strictEqual(cause.message.indexOf('QQ1234'), -1);
  assert.strictEqual(cause.message.indexOf('placeholder'), -1);
  assert.strictEqual(cause.message.indexOf('"'), -1);
  assert.strictEqual(cause.cause, undefined);
});

test('safeCause keeps only name and position or line/column when present', function () {
  const withPos = new SyntaxError('Unexpected token x in JSON at position 42');
  const posCause = safeCause(withPos);
  assert.ok(posCause instanceof Error);
  assert.strictEqual(posCause.message, 'SyntaxError: invalid JSON (position 42)');

  const withLineCol = new SyntaxError('JSON.parse: unexpected character at line 3 column 7 of the JSON data');
  const lcCause = safeCause(withLineCol);
  assert.ok(lcCause instanceof Error);
  assert.strictEqual(lcCause.message, 'SyntaxError: invalid JSON (line 3 column 7)');

  const plain = new SyntaxError('Unexpected end of JSON input');
  const plainCause = safeCause(plain);
  assert.ok(plainCause instanceof Error);
  assert.strictEqual(plainCause.message, 'SyntaxError: invalid JSON');
});

test('safeCause returns non-SyntaxError objects unchanged', function () {
  const missing = path.join(tmpdir(), 'does-not-exist.json');
  let enoent;
  try {
    fs.readFileSync(missing, 'utf8');
  } catch (e) {
    enoent = e;
  }
  assert.strictEqual(enoent.code, 'ENOENT');
  assert.strictEqual(safeCause(enoent), enoent);
  assert.strictEqual(safeCause(0), 0);
});
