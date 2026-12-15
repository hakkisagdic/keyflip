// Guard: every secret-shaped test fixture in the Slice 1 test files must carry FAKE or EXAMPLE
// in the matched value itself (house rule, FAB-4764, FAB-4791).
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { SECRET_PATTERNS } from '../src/secretscan.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const MARKER_RE = /FAKE|EXAMPLE/;

const FILES = [
  'test/ledger.test.js',
  'test/pace.test.js',
  'test/agents.test.js',
  'test/convexport.test.js',
  'test/handoff.test.js',
  'test/projctx.test.js',
  'test/redact.test.js',
  'test/transfer.test.js',
];

function scanTextForUnmarked(text, fileLabel, patterns) {
  if (!Array.isArray(patterns)) {
    throw new Error('patterns must be an array');
  }
  const lines = String(text == null ? '' : text).split(/\r?\n/);
  let totalMatches = 0;
  const unmarked = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const p of patterns) {
      if (!p || !p.re || p.label === 'long-hex-secret') continue;
      const re = new RegExp(p.re.source, 'g');
      let m;
      while ((m = re.exec(line)) !== null) {
        if (m[0] === '') {
          re.lastIndex++;
          continue;
        }
        if (p.validate && !p.validate(m[0])) continue;
        totalMatches++;
        if (!MARKER_RE.test(m[0])) {
          unmarked.push({ file: fileLabel, line: i + 1, label: p.label || 'unnamed-secret' });
        }
      }
    }
  }
  return { totalMatches, unmarked };
}

function scanFilesForUnmarked(relFiles, patterns, rootDir = REPO_ROOT) {
  if (!Array.isArray(relFiles) || relFiles.length === 0) {
    throw new Error('no files provided to scan');
  }
  if (!Array.isArray(patterns)) {
    throw new Error('patterns must be an array');
  }
  let totalMatches = 0;
  const unmarked = [];
  for (const rel of relFiles) {
    const fullPath = path.resolve(rootDir, rel);
    if (!fs.existsSync(fullPath)) {
      throw new Error('missing fixture file: ' + rel);
    }
    const res = scanTextForUnmarked(fs.readFileSync(fullPath, 'utf8'), rel, patterns);
    totalMatches += res.totalMatches;
    for (const u of res.unmarked) unmarked.push(u);
  }
  if (totalMatches === 0) {
    throw new Error('zero matches across ' + relFiles.length + ' files');
  }
  return { totalMatches, unmarked };
}

test('every secret-shaped fixture carries FAKE or EXAMPLE', function () {
  const res = scanFilesForUnmarked(FILES, SECRET_PATTERNS);
  assert.ok(res.totalMatches > 0, 'expected at least one secret-shaped fixture match');
  const details = res.unmarked
    .map(function (u) {
      return u.file + ':' + u.line + ' [' + u.label + ']';
    })
    .join('\n');
  assert.strictEqual(res.unmarked.length, 0, 'unmarked secret-shaped fixtures found:\n' + details);
});

test('self-test: reports an unmarked runtime token and accepts the FAKE-marked version', function () {
  let suffix = '';
  do {
    suffix = crypto.randomBytes(24).toString('base64url');
  } while (/FAKE|EXAMPLE/i.test(suffix));
  const prefix = 'sk-ant-api03-';
  const unmarkedToken = prefix + suffix;
  const markedToken = prefix + 'FAKE' + suffix;

  const bad = scanTextForUnmarked(unmarkedToken, 'self-test', SECRET_PATTERNS);
  assert.ok(bad.totalMatches >= 1, 'unmarked runtime token must match SECRET_PATTERNS');
  assert.ok(
    bad.unmarked.some(function (u) {
      return u.label === 'anthropic-api-key';
    }),
    'unmarked runtime token must be reported as anthropic-api-key',
  );

  const good = scanTextForUnmarked(markedToken, 'self-test', SECRET_PATTERNS);
  assert.ok(good.totalMatches >= 1, 'marked runtime token must still match SECRET_PATTERNS');
  assert.strictEqual(good.unmarked.length, 0, 'FAKE-marked runtime token must pass');
});

test('fails closed on a missing file, empty file list, or empty/invalid pattern list', function () {
  assert.throws(function () {
    scanFilesForUnmarked(['test/does-not-exist-fixture.test.js'], SECRET_PATTERNS);
  }, /does-not-exist-fixture\.test\.js/);
  assert.throws(function () {
    scanFilesForUnmarked(FILES, []);
  }, /zero matches/);
  assert.throws(function () {
    scanFilesForUnmarked([], SECRET_PATTERNS);
  }, /no files/);
  assert.throws(function () {
    scanFilesForUnmarked(FILES, null);
  }, /patterns must be an array/);
});
