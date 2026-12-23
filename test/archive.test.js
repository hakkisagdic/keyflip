// Tests for B1/B2: archive + gzip Claude Code transcripts (src/archive.js). Archiving
// moves a transcript out of ~/.claude/projects into keyflip's gzipped archive store;
// unarchive restores it. Round-trip must be byte-exact.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import * as archive from '../src/archive.js';
import { makeCtx, assertPrivateMode } from './helpers.js';

function ctxWithClaude() {
  const ctx = makeCtx();
  ctx.claudeDir = path.join(ctx.home, '.claude');
  fs.mkdirSync(path.join(ctx.claudeDir, 'projects'), { recursive: true });
  return ctx;
}
function seed(ctx, project, id, content) {
  const dir = path.join(ctx.claudeDir, 'projects', project);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, id + '.jsonl'), content);
  return path.join(dir, id + '.jsonl');
}

test('archiveSession gzips into the store and removes the live copy', function () {
  const ctx = ctxWithClaude();
  const body = '{"type":"user","text":"hello"}\n'.repeat(50);
  const live = seed(ctx, '-p', 'sess-1', body);
  const r = archive.archiveSession(ctx, '-p', 'sess-1');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(fs.existsSync(live), false, 'live transcript removed');
  const gz = path.join(archive.store(ctx), '-p', 'sess-1.jsonl.gz');
  assert.ok(fs.existsSync(gz), 'gzipped copy stored');
  assert.ok(r.gzBytes < r.bytes, 'compressed smaller than raw');
  assert.strictEqual(zlib.gunzipSync(fs.readFileSync(gz)).toString('utf8'), body, 'content preserved');
});

test('unarchiveSession restores byte-exact and removes the archived copy', function () {
  const ctx = ctxWithClaude();
  const body = '{"a":1}\n{"b":2}\n';
  seed(ctx, '-proj', 'xyz', body);
  archive.archiveSession(ctx, '-proj', 'xyz');
  const r = archive.unarchiveSession(ctx, '-proj', 'xyz');
  assert.strictEqual(r.ok, true);
  const back = path.join(ctx.claudeDir, 'projects', '-proj', 'xyz.jsonl');
  assert.strictEqual(fs.readFileSync(back, 'utf8'), body);
  assert.strictEqual(
    fs.existsSync(path.join(archive.store(ctx), '-proj', 'xyz.jsonl.gz')),
    false,
    'archived copy removed',
  );
});

test('listArchived + findArchived enumerate and resolve by prefix', function () {
  const ctx = ctxWithClaude();
  seed(ctx, '-a', 'aaaa1111', 'x\n');
  seed(ctx, '-b', 'bbbb2222', 'y\n');
  archive.archiveSession(ctx, '-a', 'aaaa1111');
  archive.archiveSession(ctx, '-b', 'bbbb2222');
  const all = archive.listArchived(ctx);
  assert.strictEqual(all.length, 2);
  assert.strictEqual(archive.findArchived(ctx, 'aaaa').sessionId, 'aaaa1111');
  assert.strictEqual(archive.findArchived(ctx, 'nomatch'), null);
});

test('archiveSession reports not-found for a missing transcript', function () {
  const ctx = ctxWithClaude();
  assert.strictEqual(archive.archiveSession(ctx, '-p', 'ghost').reason, 'not-found');
  assert.strictEqual(archive.unarchiveSession(ctx, '-p', 'ghost').reason, 'not-archived');
});

// SECURITY / robustness (review #18): the corrupt-archive branch and the 0600 mode must be
// exercised, else a regression (uncaught gunzip throw, or a world-readable archive) ships silently.
test('archiveSession stores the gz mode 0600; unarchiveSession reports corrupt on a bad archive', function () {
  const ctx = ctxWithClaude();
  seed(ctx, '-p', 'sc1', 'HELLO\n');
  const a = archive.archiveSession(ctx, '-p', 'sc1');
  assert.ok(a.ok);
  const gz = path.join(archive.store(ctx), '-p', 'sc1.jsonl.gz');
  assertPrivateMode(gz, 'archived gz is not world/group readable');
  // corrupt it (non-gzip bytes) and confirm unarchive returns a clean {ok:false,reason:'corrupt'}
  fs.writeFileSync(gz, 'not-a-gzip-stream');
  const u = archive.unarchiveSession(ctx, '-p', 'sc1');
  assert.strictEqual(u.ok, false);
  assert.strictEqual(u.reason, 'corrupt');
});

// Only a missing live file may be written over: one that cannot be read is not missing.
test('unarchiveSession stops without a change when a live file cannot be read', function () {
  const ctx = ctxWithClaude();
  const live = seed(ctx, '-p', 'ur1', 'OLD\n');
  const meta = path.join(path.dirname(live), 'ur1.meta.json');
  fs.writeFileSync(meta, '{"title":"t"}');
  assert.ok(archive.archiveSession(ctx, '-p', 'ur1').ok);
  const stopped = function (file, code) {
    const r = archive.unarchiveSession(ctx, '-p', 'ur1');
    assert.deepStrictEqual(r, { ok: false, reason: 'live-unreadable', detail: code, file: file });
    const left = fs.readdirSync(path.join(archive.store(ctx), '-p')).sort();
    assert.deepStrictEqual(left, ['ur1.jsonl.gz', 'ur1.meta.json.gz']);
  };
  // A newer live transcript above Node's limit for one read.
  fs.writeFileSync(live, 'OLD\nNEWER\n');
  const real = fs.readFileSync;
  fs.readFileSync = function (p) {
    if (p === live) throw Object.assign(new Error('greater than 2 GiB'), { code: 'ERR_FS_FILE_TOO_LARGE' });
    return real.apply(fs, arguments);
  };
  try {
    stopped('ur1.jsonl', 'ERR_FS_FILE_TOO_LARGE');
  } finally {
    fs.readFileSync = real;
  }
  assert.strictEqual(fs.readFileSync(live, 'utf8'), 'OLD\nNEWER\n');
  assert.strictEqual(fs.existsSync(meta), false);
  // The second file is the unreadable one (a directory): the first is not restored either.
  fs.rmSync(live);
  fs.mkdirSync(meta);
  stopped('ur1.meta.json', 'EISDIR');
  assert.strictEqual(fs.existsSync(live), false);
});

test('unarchiveSession never writes over a live file that appears while it works', function () {
  const ctx = ctxWithClaude();
  const live = seed(ctx, '-p', 'rc1', 'OLD\n');
  assert.ok(archive.archiveSession(ctx, '-p', 'rc1').ok);
  const real = { write: fs.writeFileSync, link: fs.linkSync };
  const noLinks = function () {
    throw Object.assign(new Error('no hard links here'), { code: 'ENOTSUP' });
  };
  for (const link of [real.link, noLinks]) {
    // The new session starts after every look at the live file, while the restored copy is being written beside it.
    fs.writeFileSync = function (p) {
      real.write.apply(fs, arguments);
      if (String(p).startsWith(live + '.tmp-')) real.write(live, 'NEW SESSION\n');
    };
    fs.linkSync = link;
    try {
      const r = archive.unarchiveSession(ctx, '-p', 'rc1');
      assert.deepStrictEqual(r, { ok: false, reason: 'live-exists', file: 'rc1.jsonl' });
    } finally {
      fs.writeFileSync = real.write;
      fs.linkSync = real.link;
    }
    assert.strictEqual(fs.readFileSync(live, 'utf8'), 'NEW SESSION\n');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(live)), ['rc1.jsonl'], 'no temp file is left');
    fs.rmSync(live);
  }
  fs.linkSync = noLinks;
  try {
    assert.ok(archive.unarchiveSession(ctx, '-p', 'rc1').ok);
  } finally {
    fs.linkSync = real.link;
  }
  assert.strictEqual(fs.readFileSync(live, 'utf8'), 'OLD\n');
});

test('archiveSession that fails a check puts back the older archived copy it replaced', function () {
  const ctx = ctxWithClaude();
  const live = seed(ctx, '-p', 'pv1', 'FIRST\n');
  assert.ok(archive.archiveSession(ctx, '-p', 'pv1').ok);
  const gz = path.join(archive.store(ctx), '-p', 'pv1.jsonl.gz');
  const older = fs.readFileSync(gz);
  seed(ctx, '-p', 'pv1', 'SECOND\n');
  const real = fs.readFileSync;
  fs.readFileSync = function (p) {
    return p === gz ? zlib.gzipSync('damaged') : real.apply(fs, arguments);
  };
  let r;
  try {
    r = archive.archiveSession(ctx, '-p', 'pv1');
  } finally {
    fs.readFileSync = real;
  }
  assert.strictEqual(r.reason, 'hash-mismatch');
  assert.strictEqual(fs.readFileSync(live, 'utf8'), 'SECOND\n');
  assert.deepStrictEqual(fs.readFileSync(gz), older);
  // One that passes replaces it and leaves nothing beside it.
  assert.ok(archive.archiveSession(ctx, '-p', 'pv1').ok);
  assert.strictEqual(zlib.gunzipSync(fs.readFileSync(gz)).toString(), 'SECOND\n');
  assert.deepStrictEqual(fs.readdirSync(path.dirname(gz)), ['pv1.jsonl.gz']);
});
