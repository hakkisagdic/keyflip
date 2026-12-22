import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as backuprotate from '../src/backuprotate.js';
import * as config from '../src/config.js';
import { makeCtx } from './helpers.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW_MS = Date.parse('2026-12-10T12:00:00.000Z');

function seedEntry(dir, name, ageDays, content) {
  const p = path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(p, content || name);
  const mtime = new Date(NOW_MS - ageDays * DAY_MS);
  fs.utimesSync(p, mtime, mtime);
  return { path: p, mtimeMs: mtime.getTime() };
}

test('rotate keeps newest 3 of 5 old entries and moves 2 oldest to Trash (darwin)', function () {
  const ctx = makeCtx({ platform: 'darwin', nowMs: NOW_MS });
  const bdir = path.join(ctx.configDir, 'backups');
  const entries = [
    seedEntry(bdir, 'b-12d.json', 12),
    seedEntry(bdir, 'b-10d.json', 10),
    seedEntry(bdir, 'b-09d.json', 9),
    seedEntry(bdir, 'b-08d.json', 8),
    seedEntry(bdir, 'b-07d.json', 7.5),
  ];

  const res = backuprotate.rotate(ctx, entries);
  assert.strictEqual(res.kept.length, 3);
  assert.strictEqual(res.trashed.length, 2);
  assert.strictEqual(res.waiting.length, 0);

  assert.deepStrictEqual(
    res.kept.map((p) => path.basename(p)),
    ['b-07d.json', 'b-08d.json', 'b-09d.json'],
  );
  assert.deepStrictEqual(
    res.trashed.map((p) => path.basename(p)),
    ['b-10d.json', 'b-12d.json'],
  );

  assert.deepStrictEqual(fs.readdirSync(bdir).sort(), ['b-07d.json', 'b-08d.json', 'b-09d.json']);
  const trashDir = path.join(ctx.home, '.Trash');
  assert.deepStrictEqual(fs.readdirSync(trashDir).sort(), ['b-10d.json', 'b-12d.json']);
});

test('rotate leaves 2 extras waiting when younger than 7 days (2 days old)', function () {
  const ctx = makeCtx({ platform: 'darwin', nowMs: NOW_MS });
  const bdir = path.join(ctx.configDir, 'backups');
  const entries = [
    seedEntry(bdir, 'b-1.json', 2),
    seedEntry(bdir, 'b-2.json', 2),
    seedEntry(bdir, 'b-3.json', 1),
    seedEntry(bdir, 'b-4.json', 1),
    seedEntry(bdir, 'b-5.json', 0.5),
  ];

  const res = backuprotate.rotate(ctx, entries);
  assert.strictEqual(res.kept.length, 3);
  assert.strictEqual(res.trashed.length, 0);
  assert.strictEqual(res.waiting.length, 2);
  assert.strictEqual(fs.readdirSync(bdir).length, 5, 'young extras stay on disk until they age out');
  assert.strictEqual(fs.existsSync(path.join(ctx.home, '.Trash')), false);
});

test('rotate with keep Infinity keeps all entries even when old', function () {
  const ctx = makeCtx({ platform: 'darwin', nowMs: NOW_MS });
  const bdir = path.join(ctx.configDir, 'backups');
  const entries = [1, 2, 3, 4, 5].map((i) => seedEntry(bdir, 'snap-' + i + '.json', 20 + i));

  const res = backuprotate.rotate(ctx, entries, { keep: Infinity });
  assert.strictEqual(res.kept.length, 5);
  assert.strictEqual(res.trashed.length, 0);
  assert.strictEqual(res.waiting.length, 0);
  assert.strictEqual(fs.readdirSync(bdir).length, 5);
});

test('rotate reads backups.keep and backups.trashAfterDays from config', function () {
  const ctx = makeCtx({ platform: 'darwin', nowMs: NOW_MS });
  config.set(ctx, 'backups.keep', 2);
  config.set(ctx, 'backups.trashAfterDays', 0);
  const bdir = path.join(ctx.configDir, 'backups');
  const entries = [1, 2, 3, 4].map((i) => seedEntry(bdir, 'cfg-' + i + '.json', 0.1 * i));

  const res = backuprotate.rotate(ctx, entries);
  assert.strictEqual(res.kept.length, 2);
  assert.strictEqual(res.trashed.length, 2);
  assert.strictEqual(fs.readdirSync(bdir).length, 2);
  assert.strictEqual(fs.readdirSync(path.join(ctx.home, '.Trash')).length, 2);
});

test('toTrash on darwin resolves name collision with stamp suffix', function () {
  const ctx = makeCtx({ platform: 'darwin', nowMs: NOW_MS });
  const trashDir = path.join(ctx.home, '.Trash');
  fs.mkdirSync(trashDir, { recursive: true });
  const existing = path.join(trashDir, 'dup.json');
  fs.writeFileSync(existing, 'already-in-trash');

  const srcDir = path.join(ctx.configDir, 'backups');
  fs.mkdirSync(srcDir, { recursive: true });
  const src1 = path.join(srcDir, 'dup.json');
  fs.writeFileSync(src1, 'new-trash-1');

  const r1 = backuprotate.toTrash(ctx, src1);
  assert.strictEqual(r1.moved, true);
  assert.strictEqual(r1.error, null);
  assert.ok(r1.to && r1.to.startsWith(trashDir));
  assert.notStrictEqual(r1.to, existing);
  assert.match(path.basename(r1.to), /^dup\.json 20261210T120000$/);
  assert.strictEqual(fs.readFileSync(existing, 'utf8'), 'already-in-trash');
  assert.strictEqual(fs.readFileSync(r1.to, 'utf8'), 'new-trash-1');
  assert.strictEqual(fs.existsSync(src1), false);

  // Second collision in the same second gets -2 suffix.
  const src2 = path.join(srcDir, 'dup.json');
  fs.writeFileSync(src2, 'new-trash-2');
  const r2 = backuprotate.toTrash(ctx, src2);
  assert.strictEqual(r2.moved, true);
  assert.match(path.basename(r2.to), /^dup\.json 20261210T120000-2$/);
});

test('toTrash falls back on EXDEV for files and nested directories after size verification', function () {
  const ctx = makeCtx({ platform: 'darwin', nowMs: NOW_MS });
  const srcDir = path.join(ctx.configDir, 'backups');
  fs.mkdirSync(srcDir, { recursive: true });

  const exdevRename = function () {
    const e = new Error('cross-device link not permitted');
    /** @type {any} */ (e).code = 'EXDEV';
    throw e;
  };

  // File EXDEV fallback
  const f = path.join(srcDir, 'one.json');
  fs.writeFileSync(f, 'payload-12345');
  const rf = backuprotate.toTrash(ctx, f, { renameSync: exdevRename });
  assert.strictEqual(rf.moved, true);
  assert.strictEqual(fs.existsSync(f), false);
  assert.strictEqual(fs.readFileSync(rf.to, 'utf8'), 'payload-12345');

  // Nested directory EXDEV fallback
  const d = path.join(srcDir, 'tree-backup');
  fs.mkdirSync(path.join(d, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(d, 'a.txt'), 'hello');
  fs.writeFileSync(path.join(d, 'sub', 'b.txt'), 'world!');
  const rd = backuprotate.toTrash(ctx, d, { renameSync: exdevRename });
  assert.strictEqual(rd.moved, true);
  assert.strictEqual(fs.existsSync(d), false);
  assert.strictEqual(fs.readFileSync(path.join(rd.to, 'a.txt'), 'utf8'), 'hello');
  assert.strictEqual(fs.readFileSync(path.join(rd.to, 'sub', 'b.txt'), 'utf8'), 'world!');

  // Size mismatch aborts and leaves source intact
  const keepSrc = path.join(srcDir, 'keep-me.txt');
  fs.writeFileSync(keepSrc, 'full-contents-here');
  const badCopy = function (_s, dest) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, 'short');
  };
  const rBad = backuprotate.toTrash(ctx, keepSrc, { renameSync: exdevRename, copyEntry: badCopy });
  assert.strictEqual(rBad.moved, false);
  assert.match(rBad.error || '', /verification failed/);
  assert.strictEqual(fs.existsSync(keepSrc), true, 'source must NOT be removed when verification fails');
});

test('toTrash on linux moves to freedesktop Trash and writes .trashinfo', function () {
  const ctx = makeCtx({ platform: 'linux', nowMs: NOW_MS });
  const srcDir = path.join(ctx.configDir, 'backups');
  fs.mkdirSync(srcDir, { recursive: true });
  const target = path.join(srcDir, 'my backup.json');
  fs.writeFileSync(target, '{"ok":true}');

  const r = backuprotate.toTrash(ctx, target);
  assert.strictEqual(r.moved, true);
  assert.strictEqual(r.error, null);
  assert.strictEqual(fs.existsSync(target), false);

  const trashRoot = path.join(ctx.home, '.local', 'share', 'Trash');
  assert.strictEqual(r.to, path.join(trashRoot, 'files', 'my backup.json'));
  assert.strictEqual(fs.readFileSync(r.to, 'utf8'), '{"ok":true}');

  const infoPath = path.join(trashRoot, 'info', 'my backup.json.trashinfo');
  assert.ok(fs.existsSync(infoPath), '.trashinfo file written');
  const info = fs.readFileSync(infoPath, 'utf8');
  assert.match(info, /^\[Trash Info\]\n/);
  assert.match(info, /Path=.*my%20backup\.json\n/);
  assert.match(info, /DeletionDate=2026-12-10T12:00:00\n/);
});

test('toTrash on win32 removes via rmSync fallback', function () {
  const ctx = makeCtx({ platform: 'win32', nowMs: NOW_MS });
  const srcDir = path.join(ctx.configDir, 'backups');
  fs.mkdirSync(srcDir, { recursive: true });
  const target = path.join(srcDir, 'win-old.json');
  fs.writeFileSync(target, 'bye');

  const r = backuprotate.toTrash(ctx, target);
  assert.strictEqual(r.moved, true);
  assert.strictEqual(r.to, null);
  assert.strictEqual(r.error, null);
  assert.strictEqual(fs.existsSync(target), false);
});

test('files of the same moment are rotated in the order they were written, .10 after .9 and both after the plain name', () => {
  const ctx = makeCtx();
  const names = ['a-20260101T000000.json'].concat(
    Array.from({ length: 11 }, (_, i) => 'a-20260101T000000.' + (i + 1) + '.json'),
  );
  const folders = ['backup-20260101T000000', 'backup-20260101T000000.1', 'backup-20260101T000000.2'];
  for (const [list, newest] of [
    [names, ['a-20260101T000000.11.json', 'a-20260101T000000.10.json', 'a-20260101T000000.9.json']],
    [folders, ['backup-20260101T000000.2', 'backup-20260101T000000.1', 'backup-20260101T000000']],
  ]) {
    const entries = list.map((n) => ({ path: path.join(ctx.configDir, n), mtimeMs: 1000 }));
    const r = backuprotate.rotate(ctx, entries, { keep: 3, trashAfterDays: 1e6 });
    assert.deepStrictEqual(
      r.kept.map((p) => path.basename(p)),
      newest,
    );
  }
});
