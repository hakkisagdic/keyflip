import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { sweepDeadRuns } from './tempsweep.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

test('a dead run’s folders go, a live run’s and everybody else’s stay', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-'));
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  const keep = [
    'keyflip-testrun-p' + process.pid + '-a',
    'keyflip-testrun-old',
    'keyflip-test-x',
    'other-p' + gone + '-a',
  ];
  for (const n of keep.concat('keyflip-testrun-p' + gone + '-a', 'keyflip-spawnguard-p' + gone + '-b')) {
    fs.mkdirSync(path.join(dir, n, 'sub'), { recursive: true });
  }
  assert.strictEqual(sweepDeadRuns(dir), 2);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), keep.sort());
});

test('a plain single-file run leaves nothing in the temp folder', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plain-'));
  const env = Object.assign({}, process.env, { TMPDIR: dir, TEMP: dir, TMP: dir });
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['--test', path.join(HERE, 'txn.test.js')], { env, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.deepStrictEqual(
    fs.readdirSync(dir).filter((n) => n !== 'node-compile-cache'),
    [],
  );
});

test('every test file gets the self-cleaning temp root, also without --import', () => {
  const missing = fs
    .readdirSync(HERE)
    .filter((f) => f.endsWith('.test.js'))
    .filter((f) => !/['"]\.\/(?:setup|helpers)\.js['"]/.test(fs.readFileSync(path.join(HERE, f), 'utf8')));
  assert.deepStrictEqual(missing, [], "add `import './setup.js';` as the first import");
});
