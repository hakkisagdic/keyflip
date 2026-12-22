// FAB-5248: the lock around one job record. It was a folder that anyone removed once it was ten seconds old, so a
// slow owner lost it while at work, and two processes that judged it old together both went on: a change to the
// record (its start, its end, a stop request) was then overwritten.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { pathToFileURL } from 'url';
import * as lockfile from '../src/lockfile.js';
import * as runner from '../src/runner.js';
import { tmpdir, slow } from './helpers.js';
import { raceForLock, deadPid } from './helpers-lockrace.js';

const ID = 'j-20261220-120000-abcdef';
const LONG_AGO = new Date(Date.now() - 60 * 1000);

function recordFile(configDir) {
  return path.join(runner.runnerDir({ configDir: configDir }), 'jobs', ID + '.json');
}
function plantRecord(configDir) {
  fs.mkdirSync(path.dirname(recordFile(configDir)), { recursive: true });
  fs.writeFileSync(recordFile(configDir), JSON.stringify({ id: ID, state: 'running', n: 0 }));
}
const countUp = (r) => {
  r.n++;
  return r;
};

// Every rival adds one to the record, slowly; the answers are the counts each one wrote.
const ADD =
  'm._updateJob(ctx, "' + ID + '", (r) => { for (const t = Date.now() + 1; Date.now() <= t; ) {} r.n++; return r; }).n';
// The same with the lock of the version before: a folder, broken by age.
const ADD_OLD = `await (async () => {
  const fs = (await import('fs')).default;
  const file = path.join(ctx.configDir, 'runner', 'jobs', '${ID}.json');
  for (;;) {
    try { fs.mkdirSync(file + '.lock'); break; } catch {
      try { if (Date.now() - fs.statSync(file + '.lock').mtimeMs > 10000) fs.rmdirSync(file + '.lock'); } catch {}
      await new Promise((go) => setTimeout(go, 1));
    }
  }
  const r = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const t = Date.now() + 1; Date.now() <= t; ) {}
  r.n++;
  fs.writeFileSync(file + '.tmp-' + process.pid, JSON.stringify(r));
  fs.renameSync(file + '.tmp-' + process.pid, file);
  fs.rmdirSync(file + '.lock');
  return r.n;
})()`;

function lostRounds(seen) {
  return seen.map((n, r) => [r, n.sort().join(' ')]).filter((x) => x[1] !== '1 2 3 4 5 6');
}

test('FAB-5248: no change to a job record is lost when many processes meet a lock folder left by a crash', async function () {
  const seen = await raceForLock(tmpdir(), {
    module: 'runner.js',
    take: '(m, ctx) => ' + ADD,
    plant: function (configDir) {
      plantRecord(configDir);
      fs.mkdirSync(recordFile(configDir) + '.lock');
      fs.utimesSync(recordFile(configDir) + '.lock', LONG_AGO, LONG_AGO);
    },
  });
  assert.deepStrictEqual(lostRounds(seen), []);
});

test('FAB-5248: no change to a job record is lost when many processes meet the lock of a dead one', async function () {
  const pid = deadPid();
  const seen = await raceForLock(tmpdir(), {
    module: 'runner.js',
    take: '(m, ctx) => ' + ADD,
    plant: function (configDir) {
      plantRecord(configDir);
      fs.writeFileSync(recordFile(configDir) + '.lock', JSON.stringify({ pid: pid, at: Date.now(), token: 'dead' }));
    },
  });
  assert.deepStrictEqual(lostRounds(seen), []);
});

test('FAB-5248: an owner that is late (a busy or slept machine) keeps its lock', function () {
  const ctx = { configDir: tmpdir() };
  plantRecord(ctx.configDir);
  const lock = recordFile(ctx.configDir) + '.lock';
  const rival = path.join(ctx.configDir, 'rival.mjs');
  fs.writeFileSync(
    rival,
    'const m = await import(' +
      JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, '..', 'src', 'runner.js')).href) +
      '); m._updateJob(' +
      JSON.stringify(ctx) +
      ', "' +
      ID +
      '", (r) => { r.stopRequested = true; return r; });',
  );
  runner._updateJob(ctx, ID, function (r) {
    fs.utimesSync(lock, LONG_AGO, LONG_AGO);
    const during = spawnSync(process.execPath, [rival], { timeout: 3000 });
    assert.notStrictEqual(during.status, 0, 'the rival changed the record while its owner was still at work');
    return countUp(r);
  });
  assert.strictEqual(spawnSync(process.execPath, [rival]).status, 0, 'it gets its turn afterwards');
  const rec = JSON.parse(fs.readFileSync(recordFile(ctx.configDir), 'utf8'));
  assert.deepStrictEqual([rec.n, rec.stopRequested], [1, true]);
});

test('FAB-5248: a lock written long ago stays with its owner while that process runs', function () {
  const ctx = { configDir: tmpdir() };
  plantRecord(ctx.configDir);
  const lock = recordFile(ctx.configDir) + '.lock';
  // Process 1 runs since the boot, so it is older than its lock: nobody else got its number.
  const text = JSON.stringify({ pid: 1, at: Date.now() - 11 * 1000, token: 'late' });
  fs.writeFileSync(lock, text);
  const rival = path.join(ctx.configDir, 'rival.mjs');
  const src = pathToFileURL(path.resolve(import.meta.dirname, '..', 'src', 'runner.js')).href;
  fs.writeFileSync(
    rival,
    `const m = await import(${JSON.stringify(src)});
console.log('ready');
m._updateJob(${JSON.stringify(ctx)}, '${ID}', (r) => { r.n++; return r; });`,
  );
  const r = spawnSync(process.execPath, [rival], { timeout: 4000, encoding: 'utf8' });
  assert.strictEqual(r.stdout.trim(), 'ready', 'the rival got as far as the lock: ' + r.stderr);
  assert.strictEqual(r.error && r.error.code, 'ETIMEDOUT', 'it waits: ' + r.stderr);
  assert.strictEqual(fs.readFileSync(lock, 'utf8'), text);
  assert.strictEqual(JSON.parse(fs.readFileSync(recordFile(ctx.configDir), 'utf8')).n, 0);
});

test('FAB-5248: a lock that cannot be created says why, and at once', function () {
  const ctx = { configDir: tmpdir() };
  fs.mkdirSync(runner.runnerDir(ctx), { recursive: true });
  fs.writeFileSync(path.join(runner.runnerDir(ctx), 'jobs'), ''); // a file where the folder of the records belongs
  const from = Date.now();
  assert.throws(() => runner._updateJob(ctx, ID, countUp), { code: 'ENOTDIR' });
  assert.ok(Date.now() - from < 6000 * slow(), 'it did not wait for a lock nobody holds');
});

test('FAB-5248: one poll of a lock that stays empty makes few tries', function () {
  const file = path.join(tmpdir(), 'x.lock');
  fs.writeFileSync(file, '');
  const link = fs.linkSync;
  let tries = 0;
  fs.linkSync = function (from, to) {
    if (to === file) tries++;
    return link(from, to);
  };
  try {
    assert.deepStrictEqual(
      lockfile.claimLockFile(file, '{}', () => true, 2),
      { acquired: false, holder: null },
    );
  } finally {
    fs.linkSync = link;
  }
  assert.strictEqual(tries, 2);
});

test('FAB-5248: runners before and after this change exclude each other', async function () {
  const seen = await raceForLock(tmpdir(), {
    module: 'runner.js',
    take: 'async (m, ctx, rival) => rival % 2 ? ' + ADD + ' : ' + ADD_OLD,
    plant: plantRecord,
  });
  assert.deepStrictEqual(lostRounds(seen), []);
  // The older one breaks what looks old to it with rmdir, which cannot remove this version's lock.
  const ctx = { configDir: tmpdir() };
  plantRecord(ctx.configDir);
  runner._updateJob(ctx, ID, function (r) {
    assert.throws(() => fs.rmdirSync(recordFile(ctx.configDir) + '.lock'));
    assert.throws(() => fs.mkdirSync(recordFile(ctx.configDir) + '.lock'), { code: 'EEXIST' });
    return r;
  });
});

test('FAB-5248: a lock whose process number went to a newer process does not block the record', function () {
  const ctx = { configDir: tmpdir() };
  plantRecord(ctx.configDir);
  const lock = recordFile(ctx.configDir) + '.lock';
  // This test process is alive but started long after the lock was written.
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() - 3600 * 1000, token: 'old' }));
  assert.strictEqual(runner._updateJob(ctx, ID, countUp).n, 1);
  assert.strictEqual(fs.existsSync(lock), false);
});
