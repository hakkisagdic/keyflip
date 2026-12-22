// A kept login of nobody known always carries its mark, or it is not kept: without the mark `restore-capture` would
// offer it as the account's own. Made-up credentials only.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as capturekeep from '../src/capturekeep.js';
import { makeCtx } from './helpers.js';

const BLOB = JSON.stringify({ claudeAiOauth: { accessToken: 'FAKE-access', refreshToken: 'FAKE-refresh' } });

// Writes of files whose name ends in `name` fail half way, as on a full disk.
function failWrite(t, name) {
  const real = fs.writeFileSync;
  fs.writeFileSync = function (file, data, opts) {
    if (!String(file).endsWith(name)) return real(file, data, opts);
    real(file, String(data).slice(0, 5), opts);
    throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
  };
  const undo = () => (fs.writeFileSync = real);
  t.after(undo);
  return undo;
}

test('an unconfirmed login is kept with its mark, and is not the default to restore', function () {
  const ctx = makeCtx();
  const dir = capturekeep.backupCli(ctx, 'work', BLOB, { unconfirmed: true });
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['cli.json', 'unconfirmed.txt']);
  assert.strictEqual(capturekeep.restore(ctx, 'work', 'cli', {}).ok, false);
});

for (const file of ['unconfirmed.txt', 'cli.json'])
  test('nothing is left of an unconfirmed set whose ' + file + ' cannot be written', function (t) {
    const ctx = makeCtx();
    const undo = failWrite(t, file);
    assert.strictEqual(capturekeep.backupCli(ctx, 'work', BLOB, { unconfirmed: true }), null);
    undo();
    assert.deepStrictEqual(capturekeep.list(ctx, 'work', 'cli'), []);
  });

test('a login is never written after its mark could not be, also when the folder cannot be cleared', function (t) {
  const ctx = makeCtx();
  const undo = failWrite(t, 'unconfirmed.txt');
  const rm = fs.rmSync;
  const back = () => (fs.rmSync = rm);
  t.after(back);
  fs.rmSync = function () {
    throw Object.assign(new Error('no'), { code: 'EPERM' });
  };
  assert.strictEqual(capturekeep.backupCli(ctx, 'work', BLOB, { unconfirmed: true }), null);
  back();
  undo();
  const left = capturekeep.list(ctx, 'work', 'cli').flatMap((s) => s.files);
  assert.strictEqual(left.indexOf('cli.json'), -1);
});

test('a half-written file is not left in a set that keeps its other files', function (t) {
  const ctx = makeCtx();
  const app = path.join(ctx.configDir, 'app');
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, 'work.json'), '{"FAKE":1}');
  fs.writeFileSync(path.join(app, 'work.cookies'), 'FAKE-cookies');
  const real = fs.copyFileSync;
  fs.copyFileSync = function (from, to) {
    if (!String(to).endsWith('cookies')) return real(from, to);
    fs.writeFileSync(to, 'FA');
    throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
  };
  t.after(() => {
    fs.copyFileSync = real;
  });
  const dir = capturekeep.backupApp(ctx, 'work');
  assert.deepStrictEqual(fs.readdirSync(dir), ['app.json']);
});

test('an empty set, or one with the mark alone, is neither listed nor picked and takes no place from a real one', function () {
  const ctx = makeCtx();
  const real = capturekeep.backupCli(ctx, 'work', BLOB);
  const base = path.dirname(real);
  for (const [n, files] of [
    ['9998-empty', []],
    ['9999-mark', ['unconfirmed.txt']],
  ]) {
    fs.mkdirSync(path.join(base, n));
    files.forEach((f) => fs.writeFileSync(path.join(base, n, f), 'x'));
  }
  assert.deepStrictEqual(
    capturekeep.list(ctx, 'work', 'cli').map((b) => b.dir),
    [real],
  );
  assert.strictEqual(capturekeep.restore(ctx, 'work', 'cli', {}).ok, true);
  assert.strictEqual(capturekeep.restore(ctx, 'work', 'cli', { from: '9999-mark' }).ok, false);
  const kept = capturekeep.prune(ctx, 'work', 'cli', 5, { trashAfterDays: 1e6 }).kept;
  assert.ok(kept.includes(real) && !kept.some((d) => /999\d-/.test(d)));
});
