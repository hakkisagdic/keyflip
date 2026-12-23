// Tests for src/memdir.js and `keyflip memory check-dir` (strictly read-only audit of a memory dir).
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as memdir from '../src/memdir.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');

const createdDirs = [];

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'kf-memdir-'));
  createdDirs.push(dir);
  return dir;
}

test.after(function () {
  while (createdDirs.length) {
    const d = createdDirs.pop();
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* best effort cleanup */
    }
  }
});

function runCli(home, args) {
  return spawnSync(process.execPath, [BIN].concat(args), {
    encoding: 'utf8',
    env: Object.assign({}, process.env, {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      KEYFLIP_CONFIG_DIR: path.join(home, '.config', 'keyflip'),
      KEYFLIP_VCS: 'off',
    }),
  });
}

function snapshotDir(dir) {
  const out = [];
  function walk(cur, relBase) {
    const entries = fs.readdirSync(cur, { withFileTypes: true }).sort(function (a, b) {
      return a.name.localeCompare(b.name);
    });
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      const rel = relBase ? relBase + '/' + ent.name : ent.name;
      if (ent.isDirectory()) {
        walk(full, rel);
      } else if (ent.isFile()) {
        const buf = fs.readFileSync(full);
        const st = fs.statSync(full);
        out.push({
          rel: rel,
          sha256: crypto.createHash('sha256').update(buf).digest('hex'),
          mtimeMs: st.mtimeMs,
          size: st.size,
        });
      }
    }
  }
  walk(dir, '');
  return out;
}

function writeTopic(dir, rel, opts) {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const lines = [];
  if (opts.frontmatter !== false) {
    lines.push('---');
    if (opts.name) lines.push('name: ' + opts.name);
    if (opts.description) lines.push('description: ' + opts.description);
    if (opts.type) lines.push('type: ' + opts.type);
    lines.push('---');
    lines.push('');
  }
  lines.push(opts.body || '');
  fs.writeFileSync(full, lines.join('\n'), 'utf8');
}

test('K1: detects missing index files, unindexed files, broken wikilinks, and missing backticked paths with exit 3', function () {
  const home = mkTmp('kf-memdir-home-');
  const memDir = path.join(home, '.claude', 'memory');
  fs.mkdirSync(memDir, { recursive: true });

  const existingTarget = path.join(home, 'existing-note.txt');
  fs.writeFileSync(existingTarget, 'synthetic existing file\n', 'utf8');

  fs.writeFileSync(
    path.join(memDir, 'MEMORY.md'),
    ['# Index', '', '- [Alpha](alpha.md) — valid link', '- [Ghost](ghost.md) — missing target'].join('\n') + '\n',
    'utf8',
  );

  writeTopic(memDir, 'alpha.md', {
    name: 'alpha',
    description: 'Synthetic alpha topic description',
    type: 'project',
    body: [
      'Links to [[orphan]] and broken [[nonexistent-note]].',
      'Existing path: `' + existingTarget + '` and `~/existing-note.txt`.',
      'Missing paths: `/nonexistent-kf-fixture-a/missing.txt` and `~/nonexistent-kf-fixture-b/doc.md`.',
      'Skipped wildcards: `/nonexistent-kf-fixture-*/*.md` and `~/nonexistent-kf-?-dir/{a,b}.md`.',
      'Skipped slash command: `/compact`.',
    ].join('\n'),
  });

  writeTopic(memDir, 'orphan.md', {
    name: 'orphan',
    description: 'Synthetic orphan topic description',
    type: 'feedback',
    body: 'This note is intentionally not listed in MEMORY.md.\n',
  });

  const res = runCli(home, ['memory', 'check-dir', memDir, '--json']);
  assert.strictEqual(res.status, 3, 'findings must exit with code 3; stderr=' + res.stderr);

  const report = JSON.parse(res.stdout);
  assert.strictEqual(report.dir, '~/.claude/memory');
  assert.strictEqual(report.files, 3);
  assert.ok(report.bytes > 0);
  assert.ok(report.index.bytes > 0);
  assert.strictEqual(report.index.lines, 4);
  assert.deepStrictEqual(report.index.missing_files, ['ghost.md']);
  assert.deepStrictEqual(report.index.unindexed, ['orphan.md']);
  assert.deepStrictEqual(report.broken_links, [{ file: 'alpha.md', target: 'nonexistent-note' }]);
  assert.deepStrictEqual(report.missing_paths, [
    { file: 'alpha.md', path: '/nonexistent-kf-fixture-a/missing.txt' },
    { file: 'alpha.md', path: '~/nonexistent-kf-fixture-b/doc.md' },
  ]);
  assert.deepStrictEqual(report.types, { feedback: 1, project: 1 });
  assert.deepStrictEqual(report.missing_description, []);
});

test('K2: detects exact duplicates and ~60% near duplicates while ignoring ~10% overlap and honoring --near', function () {
  const home = mkTmp('kf-memdir-dups-home-');
  const memDir = path.join(home, 'mem');
  fs.mkdirSync(memDir, { recursive: true });

  const shared = Array.from({ length: 19 }, function (_, i) {
    return 'sharedword' + i;
  });
  const nearOnlyA = ['alphaone', 'alphatwo', 'alphathree', 'alphafour', 'alphafive'];
  const nearOnlyB = ['betaone', 'betatwo', 'betathree', 'betafour', 'betafive'];

  const farShared = ['common0', 'common1', 'common2', 'common3', 'common4'];
  const farOnlyA = Array.from({ length: 17 }, function (_, i) {
    return 'farleft' + i;
  });
  const farOnlyB = Array.from({ length: 17 }, function (_, i) {
    return 'farright' + i;
  });

  const exactBody = 'exact duplicate body words repeated identically across two synthetic files.\n';

  fs.writeFileSync(
    path.join(memDir, 'MEMORY.md'),
    [
      '- [dup1](dup1.md)',
      '- [dup2](dup2.md)',
      '- [near1](near1.md)',
      '- [near2](near2.md)',
      '- [far1](far1.md)',
      '- [far2](far2.md)',
    ].join('\n') + '\n',
    'utf8',
  );

  writeTopic(memDir, 'dup1.md', { name: 'dup', description: 'dup desc', type: 'reference', body: exactBody });
  writeTopic(memDir, 'dup2.md', { name: 'dup', description: 'dup desc', type: 'reference', body: exactBody });
  writeTopic(memDir, 'near1.md', {
    name: 'near1',
    description: 'near desc 1',
    type: 'project',
    body: shared.concat(nearOnlyA).join(' ') + '\n',
  });
  writeTopic(memDir, 'near2.md', {
    name: 'near2',
    description: 'near desc 2',
    type: 'project',
    body: shared.concat(nearOnlyB).join(' ') + '\n',
  });
  writeTopic(memDir, 'far1.md', {
    name: 'far1',
    description: 'far desc 1',
    type: 'user',
    body: farShared.concat(farOnlyA).join(' ') + '\n',
  });
  writeTopic(memDir, 'far2.md', {
    name: 'far2',
    description: 'far desc 2',
    type: 'user',
    body: farShared.concat(farOnlyB).join(' ') + '\n',
  });

  const defaultRes = runCli(home, ['memory', 'check-dir', memDir, '--json']);
  assert.strictEqual(defaultRes.status, 3);
  const report = JSON.parse(defaultRes.stdout);

  assert.strictEqual(report.exact_dups.length, 1);
  assert.deepStrictEqual(report.exact_dups[0].files, ['dup1.md', 'dup2.md']);

  assert.strictEqual(report.near_dups.length, 1);
  assert.strictEqual(report.near_dups[0].a, 'near1.md');
  assert.strictEqual(report.near_dups[0].b, 'near2.md');
  assert.ok(report.near_dups[0].similarity >= 0.55 && report.near_dups[0].similarity <= 0.7);

  // Exact dups must not also be reported as near_dups, and ~8% overlap must not appear.
  const pairs = report.near_dups.map(function (p) {
    return p.a + ':' + p.b;
  });
  assert.ok(!pairs.includes('dup1.md:dup2.md'));
  assert.ok(!pairs.includes('far1.md:far2.md'));

  // Raising threshold to 0.8 excludes the ~63% pair.
  const strictReport = memdir.checkDir(memDir, { near: 0.8, home: home });
  assert.strictEqual(strictReport.near_dups.length, 0);
});

test('K3: read-only guarantee preserves exact file hashes and mtimes across JSON and human runs', function () {
  const home = mkTmp('kf-memdir-ro-home-');
  const memDir = path.join(home, 'mem');
  fs.mkdirSync(memDir, { recursive: true });

  fs.writeFileSync(path.join(memDir, 'MEMORY.md'), '- [One](one.md)\n', 'utf8');
  writeTopic(memDir, 'one.md', {
    name: 'one',
    description: 'Topic one',
    type: 'project',
    body: 'Synthetic content with [[missing-link]] and `/nonexistent-ro/file.md`.\n',
  });

  const before = snapshotDir(memDir);
  const jsonRes = runCli(home, ['memory', 'check-dir', memDir, '--json']);
  assert.strictEqual(jsonRes.status, 3);
  const humanRes = runCli(home, ['memory', 'check-dir', memDir]);
  assert.strictEqual(humanRes.status, 3);
  const after = snapshotDir(memDir);

  assert.deepStrictEqual(after, before);
});

test('K4: never includes file body or frontmatter description prose in JSON or human output', function () {
  const home = mkTmp('kf-memdir-noleak-home-');
  const memDir = path.join(home, 'mem');
  fs.mkdirSync(memDir, { recursive: true });

  const SENTINEL_INDEX = 'SENTINEL_INDEX_SECRET_PROSE_771122';
  const SENTINEL_DESC = 'SENTINEL_FRONTMATTER_DESC_883344';
  const SENTINEL_BODY = 'SENTINEL_TOPIC_BODY_TEXT_995566';

  fs.writeFileSync(
    path.join(memDir, 'MEMORY.md'),
    '# Index ' + SENTINEL_INDEX + '\n- [Secret](topic.md)\n- [Ghost](ghost.md)\n',
    'utf8',
  );
  writeTopic(memDir, 'topic.md', {
    name: 'topic',
    description: SENTINEL_DESC,
    type: 'feedback',
    body: SENTINEL_BODY + ' with [[broken-ref]] and `/nonexistent-noleak/path.txt`.\n',
  });

  for (const args of [
    ['memory', 'check-dir', memDir, '--json'],
    ['memory', 'check-dir', memDir],
  ]) {
    const res = runCli(home, args);
    assert.strictEqual(res.status, 3);
    const combined = res.stdout + '\n' + res.stderr;
    assert.strictEqual(combined.indexOf(SENTINEL_INDEX), -1, 'index prose leaked');
    assert.strictEqual(combined.indexOf(SENTINEL_DESC), -1, 'frontmatter description leaked');
    assert.strictEqual(combined.indexOf(SENTINEL_BODY), -1, 'body prose leaked');
  }
});

test('missing backticked paths under HOME shorten to ~ and never leak an absolute home path', function () {
  const home = mkTmp('kf-memdir-shorten-home-');
  const memDir = path.join(home, 'mem');
  fs.mkdirSync(memDir, { recursive: true });

  const absMissing = path.join(home, 'synthetic-missing-dir', 'note.md');
  fs.writeFileSync(path.join(memDir, 'MEMORY.md'), '- [One](one.md)\n', 'utf8');
  writeTopic(memDir, 'one.md', {
    name: 'one',
    description: 'Synthetic shortening topic',
    type: 'project',
    body: 'Missing absolute path: `' + absMissing + '`.\n',
  });

  const res = runCli(home, ['memory', 'check-dir', memDir, '--json']);
  assert.strictEqual(res.status, 3, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.deepStrictEqual(report.missing_paths, [{ file: 'one.md', path: '~/synthetic-missing-dir/note.md' }]);
  assert.strictEqual(res.stdout.indexOf(home), -1, 'absolute home path leaked into JSON');
});

test('frontmatter missing_description, untyped tally, top 10 largest files, and home path shortening', function () {
  const home = mkTmp('kf-memdir-meta-home-');
  const memDir = path.join(home, '.claude', 'projects', 'demo', 'memory');
  fs.mkdirSync(memDir, { recursive: true });

  const idxLinks = [];
  for (let i = 1; i <= 12; i++) {
    const name = 'note-' + String(i).padStart(2, '0') + '.md';
    idxLinks.push('- [' + name + '](' + name + ')');
    const pad = ('word' + i + ' ').repeat(i * 5);
    if (i === 1) {
      writeTopic(memDir, name, { frontmatter: false, body: 'no frontmatter ' + pad + '\n' });
    } else if (i === 2) {
      writeTopic(memDir, name, { name: 'n2', type: 'project', body: 'missing desc ' + pad + '\n' });
    } else {
      writeTopic(memDir, name, {
        name: 'n' + i,
        description: 'Synthetic description ' + i,
        type: i % 2 === 0 ? 'project' : 'reference',
        body: 'body ' + pad + '\n',
      });
    }
  }
  fs.writeFileSync(path.join(memDir, 'MEMORY.md'), idxLinks.join('\n') + '\n', 'utf8');

  const report = memdir.checkDir(memDir, { home: home });
  assert.strictEqual(report.dir, '~/.claude/projects/demo/memory');
  assert.strictEqual(report.dir.indexOf(home), -1);
  assert.strictEqual(report.dir.indexOf(os.homedir()), -1);
  assert.strictEqual(report.largest.length, 10);
  for (let i = 1; i < report.largest.length; i++) {
    assert.ok(report.largest[i - 1].bytes >= report.largest[i].bytes, 'largest sorted descending by bytes');
  }
  assert.deepStrictEqual(report.missing_description, ['note-01.md', 'note-02.md']);
  assert.strictEqual(report.types.untyped, 1);
  assert.strictEqual(report.types.project, 6);
  assert.strictEqual(report.types.reference, 5);
});

test('exit codes: 0 on clean or empty dir, 2 on usage errors, and existing memory commands unchanged', function () {
  const home = mkTmp('kf-memdir-exit-home-');
  const cleanDir = path.join(home, 'clean');
  const emptyDir = path.join(home, 'empty');
  const filePath = path.join(home, 'not-a-dir.md');
  fs.mkdirSync(cleanDir, { recursive: true });
  fs.mkdirSync(emptyDir, { recursive: true });
  fs.writeFileSync(filePath, 'plain file\n', 'utf8');

  fs.writeFileSync(path.join(cleanDir, 'MEMORY.md'), '- [Clean](clean-topic.md)\n', 'utf8');
  writeTopic(cleanDir, 'clean-topic.md', {
    name: 'clean-topic',
    description: 'Clean synthetic note',
    type: 'project',
    body: 'Everything here is clean.\n',
  });

  const cleanRes = runCli(home, ['memory', 'check-dir', cleanDir, '--json']);
  assert.strictEqual(cleanRes.status, 0, cleanRes.stderr);
  const cleanJson = JSON.parse(cleanRes.stdout);
  assert.deepStrictEqual(cleanJson.index.missing_files, []);
  assert.deepStrictEqual(cleanJson.index.unindexed, []);
  assert.deepStrictEqual(cleanJson.broken_links, []);
  assert.deepStrictEqual(cleanJson.missing_paths, []);
  assert.deepStrictEqual(cleanJson.exact_dups, []);
  assert.deepStrictEqual(cleanJson.near_dups, []);
  assert.deepStrictEqual(cleanJson.missing_description, []);

  const emptyRes = runCli(home, ['memory', 'check-dir', emptyDir, '--json']);
  assert.strictEqual(emptyRes.status, 0, emptyRes.stderr);
  const emptyJson = JSON.parse(emptyRes.stdout);
  assert.strictEqual(emptyJson.files, 0);
  assert.strictEqual(emptyJson.bytes, 0);
  assert.deepStrictEqual(emptyJson.index, { bytes: 0, lines: 0, missing_files: [], unindexed: [] });
  assert.deepStrictEqual(emptyJson.types, {});

  for (const badArgs of [
    ['memory', 'check-dir'],
    ['memory', 'check-dir', path.join(home, 'does-not-exist')],
    ['memory', 'check-dir', filePath],
    ['memory', 'check-dir', cleanDir, '--near', '-0.1'],
    ['memory', 'check-dir', cleanDir, '--near', '1.5'],
    ['memory', 'check-dir', cleanDir, '--near', 'abc'],
    ['memory', 'check-dir', cleanDir, '--near'],
    ['memory', 'check-dir', cleanDir, '--unknown-flag'],
  ]) {
    const r = runCli(home, badArgs);
    assert.strictEqual(r.status, 2, 'expected exit 2 for ' + badArgs.join(' ') + ', got ' + r.status);
  }

  // Existing memory and memory audit commands remain unchanged and exit 0.
  const listRes = runCli(home, ['memory', '--json']);
  assert.strictEqual(listRes.status, 0);
  const auditRes = runCli(home, ['memory', 'audit', '--json']);
  assert.strictEqual(auditRes.status, 0);
});
