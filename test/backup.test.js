// Tests for metadata backups (src/backup.js) — the same secret set as vcs.js must be skipped.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as backup from '../src/backup.js';
import * as desktophold from '../src/desktophold.js';
import * as fleet from '../src/fleet.js';
import * as profiles from '../src/profiles.js';
import { makeCtx } from './helpers.js';

function walk(dir, base) {
  base = base || dir;
  let out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out = out.concat(walk(p, base));
    else out.push(path.relative(base, p));
  }
  return out;
}

test('a backup carries metadata but NEVER a secret dir or an auth.json', function () {
  const ctx = makeCtx();
  fs.writeFileSync(path.join(ctx.configDir, 'accounts.json'), '[]');
  fs.mkdirSync(path.join(ctx.configDir, 'surfaces', 'codex', 'me'), { recursive: true });
  fs.writeFileSync(
    path.join(ctx.configDir, 'surfaces', 'codex', 'me', 'auth.json'),
    '{"tokens":{"refresh_token":"SECRET"}}',
  );
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  fs.writeFileSync(path.join(ctx.configDir, 'app', 'me.cookies'), 'sessionKey=SECRET');
  fs.writeFileSync(path.join(ctx.configDir, 'auth.json'), '{"tokens":{"access_token":"SECRET"}}');
  for (const n of ['agent/desktop/open.json', 'daemon/state.json']) {
    fs.mkdirSync(path.dirname(path.join(ctx.configDir, n)), { recursive: true });
    fs.writeFileSync(path.join(ctx.configDir, n), '{}');
  }
  fs.writeFileSync(path.join(ctx.configDir, 'fleet-key.json'), 'FAKE KEY');

  const snap = backup.create(ctx, {});
  const files = walk(snap.path);
  assert.ok(files.indexOf('accounts.json') !== -1, 'metadata is backed up');
  assert.strictEqual(files.indexOf('surfaces/codex/me/auth.json'), -1, 'surface captures are NEVER copied');
  assert.strictEqual(files.indexOf('app/me.cookies'), -1, 'app cookies are NEVER copied');
  assert.strictEqual(files.indexOf('auth.json'), -1, 'a loose auth.json is NEVER copied');
  assert.deepStrictEqual(
    files.filter((f) => /^(agent|daemon)\/|fleet-key/.test(f)),
    [],
    "the service's own files and the signing key stay here",
  );
});

test('a copy of a private folder under another name is in no backup, a folder that only sounds like one is', function () {
  const ctx = makeCtx();
  const put = function (rel) {
    fs.mkdirSync(path.dirname(path.join(ctx.configDir, rel)), { recursive: true });
    fs.writeFileSync(path.join(ctx.configDir, rel), 'x');
  };
  const copies = ['conv-index.kopya-20261223/chunks-0001.jsonl', 'app-old/me.json', 'Conv-Index copy/s.jsonl'];
  copies.push('images 2/a.png', 'archive_old/2026/chat.gz', 'conv-index2/x');
  const kept = ['agent-skills/a/x.md', 'agent-summaries/a.json', 'apps/a.json', 'skills/a/app.old/x.md', 'config.json'];
  copies.concat(kept).forEach(put);
  assert.deepStrictEqual(walk(backup.create(ctx).path).sort(), kept.map((p) => path.normalize(p)).sort());
  copies.forEach((rel) => assert.ok(fs.existsSync(path.join(ctx.configDir, rel)), rel + ' itself stays where it is'));
});

test("a backup holds a skill's own folder named like one of keyflip's, and only its owner may read it", function () {
  const ctx = makeCtx();
  const put = function (rel) {
    fs.mkdirSync(path.dirname(path.join(ctx.configDir, rel)), { recursive: true });
    fs.writeFileSync(path.join(ctx.configDir, rel), 'x');
  };
  ['skills/a/agent/x.md', 'skills/a/yarn.lock', 'agent/j.json', 'desktop-resume.json', 'q.json.lock'].forEach(put);
  const b = backup.create(ctx);
  const has = (rel) => fs.existsSync(path.join(b.path, rel));
  assert.ok(has('skills/a/agent/x.md') && has('skills/a/yarn.lock'));
  assert.ok(!has('agent') && !has('desktop-resume.json') && !has('q.json.lock'));
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(b.path).mode & 0o777, 0o700);
});

test('backup.prune keeps newest 3 old backups, moves older ones to Trash, and lets young extras wait', function () {
  const DAY = 24 * 60 * 60 * 1000;
  const nowMs = Date.parse('2026-12-10T12:00:00.000Z');
  const ctx = makeCtx({ platform: 'darwin', nowMs: nowMs });
  fs.writeFileSync(path.join(ctx.configDir, 'accounts.json'), '[]');

  let n = 0;
  ctx.now = function () {
    return '2026-07-02T09:00:0' + n++ + '.000Z';
  };
  for (let i = 0; i < 5; i++) {
    const snap = backup.create(ctx, { keep: Infinity });
    const mt = new Date(nowMs - (15 - i) * DAY);
    fs.utimesSync(snap.path, mt, mt);
  }
  const trashed = backup.prune(ctx);
  assert.strictEqual(trashed, 2);
  assert.strictEqual(backup.list(ctx).length, 3);
  assert.strictEqual(fs.readdirSync(path.join(ctx.home, '.Trash')).length, 2);

  // Three recent kept backups plus two fresh extras (< 7d) stay waiting.
  backup.list(ctx).forEach(function (b) {
    const mt = new Date(nowMs - 2 * DAY);
    fs.utimesSync(b.path, mt, mt);
  });
  backup.create(ctx, { keep: Infinity });
  backup.create(ctx, { keep: Infinity });
  assert.strictEqual(backup.prune(ctx), 0);
  assert.strictEqual(backup.list(ctx).length, 5);
});

// FAB-4800: a restore moves no login and calls no fleet command back.
test('restore keeps the fleet commands carried out since, brings back older ones, and leaves the chosen account', function () {
  const ctx = makeCtx();
  const list = path.join(ctx.configDir, 'fleet-applied.json');
  const known = (ids) => assert.deepStrictEqual(JSON.parse(fs.readFileSync(list, 'utf8')).ids, ids);
  profiles.write(ctx.configDir, { name: 'work', email: 'work@example.test' });
  fleet.markApplied(ctx, 'before');
  desktophold.recordManual(ctx, 'old-choice');
  const snap = backup.create(ctx, { keep: Infinity });
  assert.strictEqual(fs.existsSync(path.join(snap.path, 'desktop-manual.json')), false);

  fleet.markApplied(ctx, 'since');
  desktophold.recordManual(ctx, 'new-choice');
  // A backup of an older keyflip has the record of the choice.
  fs.writeFileSync(path.join(snap.path, 'desktop-manual.json'), JSON.stringify({ target: 'old-choice', at: 1 }));
  profiles.remove(ctx.configDir, 'work');
  assert.strictEqual(backup.restore(ctx, snap.name).files, 2);
  assert.strictEqual(profiles.exists(ctx.configDir, 'work'), true);
  known(['before', 'since']);
  assert.strictEqual(desktophold.readManual(ctx).target, 'new-choice');

  // The list is gone here (a reset, a new machine): what the backup knows was carried out does not run again.
  fs.rmSync(list);
  backup.restore(ctx, snap.name);
  known(['before']);

  // The list holds the last 1000: the ones of the backup go first.
  const many = Array.from({ length: 1000 }, (_, i) => 'n' + i);
  fs.writeFileSync(list, JSON.stringify({ ids: many }));
  backup.restore(ctx, snap.name);
  known(many);
});
