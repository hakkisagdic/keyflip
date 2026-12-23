// FAB-1904: one member of a JSONC document changes, comments and trailing commas stay.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import * as jsonc from '../src/jsoncedit.js';

const DOC = [
  '{',
  '  // which model',
  '  "model": "x", // the good one',
  '  "mcp": {',
  '    /* files */',
  '    "files": { "type": "local", "command": ["node", "f.js"] }, // mine',
  '    "url": "https://not-a-comment.example/x",',
  '  },',
  '  "theme": "a//b"',
  '}',
  '',
].join('\n');

test('adding a member and removing it again gives the original bytes, with and without trailing commas', function () {
  [DOC, DOC.replace('example/x",', 'example/x"'), DOC.replace(/\n/g, '\r\n')].forEach(function (doc) {
    const out = jsonc.setMember(doc, 'mcp', 'new', { type: 'local', command: ['a'] });
    assert.notStrictEqual(out, doc);
    assert.deepStrictEqual(jsonc.read(out).mcp.new, { type: 'local', command: ['a'] });
    assert.strictEqual(jsonc.removeMember(out, 'mcp', 'new'), doc);
    assert.strictEqual(/[^\r]\n/.test(out), !/\r/.test(doc), 'line endings follow the file');
  });
});

test('the new member goes under the last one, in the indentation of the file; a line comment stays on its line', function () {
  const doc = '{\n\t"mcp": {\n\t\t"a": 1 // one\n\t}\n}\n';
  assert.strictEqual(
    jsonc.setMember(doc, 'mcp', 'b', { c: true }),
    '{\n\t"mcp": {\n\t\t"a": 1, // one\n\t\t"b": {\n\t\t\t"c": true\n\t\t}\n\t}\n}\n',
  );
});

test('changing a member touches its value only; the same value changes nothing', function () {
  const out = jsonc.setMember(DOC, 'mcp', 'files', { type: 'local', command: ['bun'] });
  assert.strictEqual(jsonc.read(out).mcp.files.command[0], 'bun');
  ['// which model', '// the good one', '/* files */', '// mine', '"theme": "a//b"'].forEach((c) =>
    assert.ok(out.includes(c), c),
  );
  assert.strictEqual(jsonc.setMember(DOC, 'mcp', 'files', { command: ['node', 'f.js'], type: 'local' }), DOC);
});

test('a missing bucket, an empty object, an empty file and a one-line file', function () {
  assert.strictEqual(
    jsonc.setMember('{\n  "a": 1\n}\n', 'mcp', 'x', 2),
    '{\n  "a": 1,\n  "mcp": {\n    "x": 2\n  }\n}\n',
  );
  assert.deepStrictEqual(jsonc.read(jsonc.setMember('', 'mcp', 'x', 2)), { mcp: { x: 2 } });
  assert.strictEqual(jsonc.setMember('{"mcp": {"a": 1}}', 'mcp', 'x', 2), '{"mcp": {"a": 1, "x": 2}}');
  const only = jsonc.setMember('{\n  "mcp": {\n    // nothing yet\n  }\n}\n', 'mcp', 'x', 2);
  assert.ok(only.includes('// nothing yet'));
  assert.deepStrictEqual(jsonc.read(only), { mcp: { x: 2 } });
  assert.strictEqual(jsonc.removeMember('{\n  "mcp": {\n    "x": 2\n  }\n}\n', 'mcp', 'x'), '{\n  "mcp": {}\n}\n');
  assert.strictEqual(jsonc.removeMember(DOC, 'mcp', 'nobody'), DOC);
});

test('removing the first, middle and last member leaves a valid document and the other comments', function () {
  const doc = '{\n  "mcp": {\n    "a": 1, // A\n    "b": 2,\n    // C\n    "c": 3\n  }\n}\n';
  assert.deepStrictEqual(jsonc.read(jsonc.removeMember(doc, 'mcp', 'a')).mcp, { b: 2, c: 3 });
  assert.strictEqual(jsonc.removeMember(doc, 'mcp', 'b'), doc.replace('\n    "b": 2,', ''));
  assert.deepStrictEqual(jsonc.read(jsonc.removeMember(doc, 'mcp', 'c')).mcp, { a: 1, b: 2 });
  assert.ok(jsonc.removeMember(doc, 'mcp', 'c').includes('// C'));
});

test('broken documents are refused, never replaced', function () {
  ['{ "a": }', '{ "a": 1', '[1, 2', '{ "a": 1 } x', '{ /* open }', '{ a: 1 }'].forEach(function (bad) {
    assert.throws(() => jsonc.setMember(bad, 'mcp', 'x', 1), /not valid JSON/, bad);
  });
  assert.throws(() => jsonc.setMember('[]', 'mcp', 'x', 1), /JSON object/);
  assert.throws(() => jsonc.setMember('{"mcp": 3}', 'mcp', 'x', 1), /not a JSON object/);
});
