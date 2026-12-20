// Source guard: a test file that runs the real /usr/bin/security itself (child_process, not a faked runner)
// must work on a throwaway keychain file it creates (`create-keychain`). Such a call without one would reach
// the login Keychain and could make macOS ask for the owner's password during `npm test` (the runtime guard in
// src/spawnguard.js cannot see a test's own execFileSync). This test turns red at the first offender.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const SELF = new Set(['guard-source.test.js', 'spawnguard.test.js']);
const WALL_CLOCK_ALLOW = new Set([
  'desktopnotice.test.js', // open, FAB-5729 follow-up
  'convimagevec.test.js', // open, FAB-5729 follow-up
  'conv-shard-wait.test.js', // open, FAB-5729 follow-up
  'autoswitch.test.js', // open, FAB-5729 follow-up
  'pick-lock.test.js', // open, FAB-5729 follow-up
]);
const EXPECTED_WALL_CLOCK_ALLOW = [
  'autoswitch.test.js',
  'conv-shard-wait.test.js',
  'convimagevec.test.js',
  'desktopnotice.test.js',
  'pick-lock.test.js',
];

// A direct child_process call whose command is the security tool (a constant, a literal or a shell string).
const RUNS_SECURITY =
  /\b(?:execFileSync|execFile|spawnSync|spawn|execSync|exec)\(\s*(?:\bSEC\b|\bSECURITY\b|['"`](?:\/usr\/bin\/)?security\b|['"`][^'"`\n]*\/usr\/bin\/security)/;

function codeOnly(text) {
  return text
    .split('\n')
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join('\n');
}

function stripCommentLines(text) {
  return text
    .split('\n')
    .map((l) => (/^\s*(\/\/|\*|\/\*)/.test(l) ? '' : l))
    .join('\n');
}

// Extracts the first argument of an assert(...) or assert.ok(...) call starting at `openParenIdx`.
function firstCallArg(text, openParenIdx) {
  let depth = 1;
  let quote = null;
  for (let i = openParenIdx + 1; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) return text.slice(openParenIdx + 1, i);
    } else if (ch === ',' && depth === 1) {
      return text.slice(openParenIdx + 1, i);
    }
  }
  return '';
}

function findUnscaledWallClockBounds(text) {
  const code = stripCommentLines(text);
  const elapsedVars = new Set();
  const varRe =
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\(?\s*(?:Date\.now|performance\.now)\(\)\s*-\s*[A-Za-z_$][\w$]*/g;
  for (let m; (m = varRe.exec(code)) !== null;) elapsedVars.add(m[1]);

  const inline = '(?:Date\\.now|performance\\.now)\\(\\)\\s*-\\s*[A-Za-z_$][\\w$]*';
  const core = elapsedVars.size ? '(?:' + inline + '|(?<![.\\w$])(?:' + [...elapsedVars].join('|') + ')\\b)' : inline;
  const elapsed = '(?:\\(\\s*)?' + core + '(?:\\s*\\))?';
  const num = '\\d[\\d_]*(?:\\.\\d+)?(?:e\\d+)?';
  const fixed = num + '(?:\\s*[*+\\-/]\\s*' + num + ')*';
  const upperRe = new RegExp(elapsed + '\\s*<=?\\s*' + fixed + '\\s*(?=$|[)&|])');
  const revRe = new RegExp('(?:^|[(&|!])\\s*' + fixed + '\\s*>=?\\s*' + elapsed + '\\s*(?=$|[)&|])');

  const hits = [];
  const callRe = /\bassert(?:\.ok)?\s*\(/g;
  for (let m; (m = callRe.exec(code)) !== null;) {
    const arg = firstCallArg(code, m.index + m[0].length - 1).trim();
    if (upperRe.test(arg) || revRe.test(arg)) {
      const line = code.slice(0, m.index).split('\n').length;
      hits.push({ line, expr: arg.replace(/\s+/g, ' ') });
    }
  }
  return hits;
}

test('no test file runs the real security tool without creating its own throwaway keychain', function () {
  const offenders = [];
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.js') && !SELF.has(n))) {
    const code = codeOnly(fs.readFileSync(path.join(dir, f), 'utf8'));
    if (RUNS_SECURITY.test(code) && !/create-keychain/.test(code)) offenders.push(f);
  }
  assert.deepEqual(offenders, [], 'these tests may reach the login Keychain: ' + offenders.join(', '));
});

test('the source guard recognises an offender', function () {
  const bad = "import cp from 'child_process';\ncp.execFileSync('/usr/bin/security', ['find-generic-password']);";
  const code = codeOnly(bad);
  assert.ok(RUNS_SECURITY.test(code) && !/create-keychain/.test(code));
  assert.ok(!RUNS_SECURITY.test("const cfg = '{exec:/usr/bin/security find-generic-password}';"));
});

test('no test file asserts an unscaled wall-clock upper bound', function () {
  const offenders = [];
  for (const f of fs
    .readdirSync(dir)
    .filter((n) => n.endsWith('.js') && n !== 'guard-source.test.js' && !WALL_CLOCK_ALLOW.has(n))) {
    const hits = findUnscaledWallClockBounds(fs.readFileSync(path.join(dir, f), 'utf8'));
    for (const h of hits) offenders.push(f + ':' + h.line + ' (' + h.expr + ')');
  }
  assert.deepEqual(
    offenders,
    [],
    'these tests assert an unscaled wall-clock upper bound (use slow(), a fake clock, or a property check): ' +
      offenders.join(', '),
  );
});

test('WALL_CLOCK_ALLOW holds only the agreed follow-up files and each exists with at least one hit', function () {
  assert.deepEqual([...WALL_CLOCK_ALLOW].sort(), EXPECTED_WALL_CLOCK_ALLOW);
  const missing = [];
  const stale = [];
  for (const f of WALL_CLOCK_ALLOW) {
    const p = path.join(dir, f);
    if (!fs.existsSync(p)) {
      missing.push(f);
      continue;
    }
    if (findUnscaledWallClockBounds(fs.readFileSync(p, 'utf8')).length === 0) stale.push(f);
  }
  assert.deepEqual(missing, [], 'allow-listed files that do not exist: ' + missing.join(', '));
  assert.deepEqual(stale, [], 'allow-listed files with no remaining wall-clock hit: ' + stale.join(', '));
});

test('the wall-clock guard recognises unscaled bounds and allows slow()-scaled ones', function () {
  assert.strictEqual(findUnscaledWallClockBounds('assert.ok(Date.now() - t0 < 2000);').length, 1);
  assert.strictEqual(findUnscaledWallClockBounds('assert.ok((Date.now() - t0) < 2000);').length, 1);
  assert.strictEqual(
    findUnscaledWallClockBounds('const elapsed = Date.now() - start;\nassert.ok(elapsed < 1500, "too slow");').length,
    1,
  );
  assert.strictEqual(
    findUnscaledWallClockBounds('const elapsed = (Date.now() - start);\nassert.ok(elapsed < 1500);').length,
    1,
  );
  assert.strictEqual(
    findUnscaledWallClockBounds('const took = performance.now() - t0;\nassert.ok(took <= 500);').length,
    1,
  );
  assert.strictEqual(findUnscaledWallClockBounds('assert.ok(2000 > Date.now() - t0);').length, 1);
  assert.strictEqual(findUnscaledWallClockBounds('assert.ok(2000 > (Date.now() - t0));').length, 1);
  assert.strictEqual(findUnscaledWallClockBounds('assert.ok(Date.now() - t0 < 2000 * slow());').length, 0);
  assert.strictEqual(findUnscaledWallClockBounds('assert.ok((Date.now() - t0) < 2000 * slow());').length, 0);
  assert.strictEqual(
    findUnscaledWallClockBounds('const elapsed = Date.now() - start;\nassert.ok(elapsed < 1500 * slow());').length,
    0,
  );
  assert.strictEqual(findUnscaledWallClockBounds('assert.ok(Date.now() - t0 >= 500);').length, 0);
});
