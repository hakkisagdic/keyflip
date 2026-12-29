// The conversation store has a backup of its own, and it can be put back (FAB-3638). All chats here are made up.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx } from './helpers.js';
import * as config from '../src/config.js';
import * as convindex from '../src/convindex.js';
import * as convbackup from '../src/convbackup.js';
import * as images from '../src/convimages.js';
import * as backup from '../src/backup.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const ANIMALS = ['walrus', 'narwhal', 'capybara'];
const idOf = (i) => 'claude:local:' + i + '1111111-2222-4333-8444-555555555555';
const chatFile = (ctx, i) => path.join(ctx.home, '.claude', 'projects', '-work', idOf(i).split(':')[2] + '.jsonl');

function writeChat(ctx, i, more) {
  const row = (type, content, n) =>
    JSON.stringify({ type, timestamp: '2026-10-01T10:0' + n + ':00Z', message: { role: type, content } });
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } };
  const use = { type: 'tool_use', id: 't', name: 'Bash', input: { command: 'cat ' + ANIMALS[i] + '.txt' } };
  const rows = [
    row('user', [{ type: 'text', text: 'Tell me about the ' + ANIMALS[i] }].concat(i ? [] : [image]), 0),
    row('assistant', [{ type: 'text', text: 'It is an animal.' }, use], 1),
    row('user', [{ type: 'tool_result', tool_use_id: 't', content: 'file of the ' + ANIMALS[i] }], 2),
  ];
  if (more) rows.push(row('user', more, 3));
  fs.mkdirSync(path.dirname(chatFile(ctx, i)), { recursive: true });
  fs.writeFileSync(chatFile(ctx, i), rows.join('\n') + '\n');
}

const embed = async (url, body) => ({ embeddings: body.input.map((t) => [t.length, 1, 0.5, 0.25]) });
const index = (ctx, opts) => convindex.build(ctx, Object.assign({ embed: true, post: embed }, opts));
const hits = async (ctx, q, raw) => (await convindex.search(ctx, q, { mode: 'lexical', raw: !!raw })).hits.length;

async function start(t) {
  const ctx = makeCtx();
  ctx.env = {};
  let at = Date.parse('2026-12-01T08:00:00Z');
  ctx.now = () => new Date(at).toISOString();
  ctx.later = (hours) => (at += hours * 3600000);
  ctx.disk = fs.mkdtempSync(path.join(path.dirname(ctx.home), 'kf-backup-disk-'));
  t.after(() => [ctx.home, ctx.disk].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  config.set(ctx, 'conv.backupDir', ctx.disk);
  ANIMALS.forEach((_, i) => writeChat(ctx, i));
  await index(ctx);
  return ctx;
}
const storeOf = (ctx) => path.join(ctx.configDir, 'conv-index');

test('a lost store comes back from the backup, with the chats whose own files are gone', async (t) => {
  const ctx = await start(t);
  fs.mkdirSync(path.join(ctx.configDir, 'archive', 'p'), { recursive: true });
  fs.writeFileSync(path.join(ctx.configDir, 'archive', 'p', 's.jsonl.gz'), 'packed');
  ANIMALS.forEach((_, i) => fs.rmSync(chatFile(ctx, i)));
  await index(ctx);
  const before = ANIMALS.map((_, i) => convindex.loadFromIndex(ctx, idOf(i)).messages);
  const vectors = convindex.status(ctx).vectorChunks;
  const made = convbackup.create(ctx);
  assert.strictEqual(made.ok, true, JSON.stringify(made));
  assert.strictEqual(made.conversations, 3);
  const tried = convbackup.check(ctx);
  assert.deepStrictEqual([tried.ok, tried.bad, tried.unreadable, tried.conversations], [true, [], [], 3]);

  for (const part of convbackup.PARTS) fs.rmSync(path.join(ctx.configDir, part), { recursive: true, force: true });
  assert.strictEqual(convindex.readMeta(ctx), null);
  const plan = convbackup.restore(ctx);
  assert.strictEqual(plan.confirmed, false);
  assert.strictEqual(fs.existsSync(storeOf(ctx)), false, 'the plan changes nothing');
  const back = convbackup.restore(ctx, { confirm: true });
  assert.deepStrictEqual([back.ok, back.confirmed, back.aside], [true, true, null]);

  assert.deepStrictEqual(
    ANIMALS.map((_, i) => convindex.loadFromIndex(ctx, idOf(i)).messages),
    before,
  );
  for (const a of ANIMALS) assert.deepStrictEqual([await hits(ctx, a), await hits(ctx, a, true)], [1, 2], a);
  assert.ok(vectors > 0);
  assert.strictEqual(convindex.status(ctx).vectorChunks, vectors);
  assert.strictEqual(images.storeList(images.storeDir(ctx.configDir)).length, 1);
  assert.strictEqual(fs.readFileSync(path.join(ctx.configDir, 'archive', 'p', 's.jsonl.gz'), 'utf8'), 'packed');
  const again = await index(ctx);
  assert.deepStrictEqual([again.ok, again.removed], [true, 0]);
  assert.strictEqual(convindex.status(ctx).stats.sources, 3);
  assert.deepStrictEqual(
    fs.readdirSync(ctx.configDir).filter((n) => /restore/.test(n)),
    [],
  );
});

test('a second backup costs what is new; old ones go, and an old one stays whole', async (t) => {
  const ctx = await start(t);
  const first = convbackup.create(ctx);
  assert.strictEqual(first.linked, 0);
  ctx.later(1);
  writeChat(ctx, 1, 'And one more question about the axolotl');
  await index(ctx);
  const second = convbackup.create(ctx);
  assert.ok(second.linked > 0 && second.copied > 0 && second.copied < first.copied, JSON.stringify(second));
  assert.strictEqual(convbackup.check(ctx, { name: first.name }).ok, true);
  assert.strictEqual(convbackup.check(ctx).ok, true);
  const there = Object.assign(Object.create(ctx), { configDir: first.path });
  assert.strictEqual(convindex.loadFromIndex(there, idOf(1)).messages.length, 2);
  ctx.later(1);
  assert.deepStrictEqual(convbackup.create(ctx, { keep: 2 }).pruned, [first.name]);
  assert.deepStrictEqual(
    convbackup
      .list(ctx)
      .map((b) => b.name)
      .includes(first.name),
    false,
  );
  assert.strictEqual(
    convbackup.check(ctx, { name: second.name }).ok,
    true,
    'a shared file outlives the backup it came with',
  );
});

test('a disk without hard links gets full copies, and two are kept', async (t) => {
  const ctx = await start(t);
  const link = () => {
    throw Object.assign(new Error('no links here'), { code: 'ENOTSUP' });
  };
  for (let i = 0; i < 4; i++) {
    const r = convbackup.create(ctx, { link });
    assert.deepStrictEqual([r.ok, r.linked, r.links], [true, 0, i === 0], JSON.stringify(r));
    ctx.later(1);
  }
  assert.strictEqual(convbackup.list(ctx).length, 2);
  assert.strictEqual(convbackup.check(ctx).ok, true);
});

test('an interrupted backup is no backup, and the next one goes on from it', async (t) => {
  const ctx = await start(t);
  const done = convbackup.create(ctx);
  const half = path.join(path.dirname(done.path), '20261201T070000.partial');
  fs.renameSync(done.path, half);
  fs.rmSync(path.join(half, 'backup.json'));
  fs.appendFileSync(path.join(half, 'files.jsonl'), '{"f":"conv-index/me');
  assert.deepStrictEqual(convbackup.list(ctx), []);
  assert.throws(() => convbackup.restore(ctx, { confirm: true }), /no finished backup/);
  const r = convbackup.create(ctx);
  assert.deepStrictEqual([r.copied, r.linked], [0, done.files]);
  assert.strictEqual(convbackup.check(ctx).ok, true);
  assert.strictEqual(fs.existsSync(half), false);
});

test('a damaged backup is found, and nothing is put back from it', async (t) => {
  const ctx = await start(t);
  const made = convbackup.create(ctx);
  const chunks = path.join(made.path, 'conv-index', 'chunks');
  const file = path.join(chunks, fs.readdirSync(chunks)[0]);
  const text = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, text.replace(/animal/, 'aminal'));
  assert.strictEqual(convbackup.check(ctx, { quick: true }).ok, true, 'the size is the same');
  const r = convbackup.check(ctx);
  assert.strictEqual(r.ok, false);
  assert.match(r.bad.join(), /chunks\/.*damaged/);
  const live = fs.readFileSync(convindex.metaPath(ctx));
  assert.throws(() => convbackup.restore(ctx, { confirm: true }), /damaged, nothing was changed/);
  assert.deepStrictEqual(fs.readFileSync(convindex.metaPath(ctx)), live);
  assert.deepStrictEqual(
    fs.readdirSync(ctx.configDir).filter((n) => /restore/.test(n)),
    [],
  );
  fs.writeFileSync(file, text.slice(0, 10));
  assert.match(convbackup.check(ctx, { quick: true }).bad.join(), /cut or changed/);
});

test('a restore keeps the index it replaces, and a chat that was forgotten since stays forgotten', async (t) => {
  const ctx = await start(t);
  convbackup.create(ctx);
  convindex.forget(ctx, idOf(2), { confirm: true });
  const back = convbackup.restore(ctx, { confirm: true });
  assert.ok(fs.existsSync(path.join(back.aside, 'meta.json')));
  assert.deepStrictEqual(
    fs.readdirSync(back.aside).filter((n) => /\.lock$/.test(n)),
    [],
  );
  assert.throws(() => convindex.loadFromIndex(ctx, idOf(2)), /no conversation/);
  assert.deepStrictEqual([await hits(ctx, 'capybara'), await hits(ctx, 'capybara', true)], [0, 0]);
  assert.strictEqual(await hits(ctx, 'walrus'), 1);
  assert.strictEqual((await index(ctx)).ok, true, 'the locks are free again');
  // The other backup and the change history leave the kept index out, like the index itself.
  assert.deepStrictEqual(
    fs.readdirSync(backup.create(ctx).path).filter((n) => /conv-index/.test(n)),
    [],
  );
});

test('index runs make the regular backup, and say when it cannot be made', async (t) => {
  const ctx = await start(t);
  assert.strictEqual(convbackup.afterIndex(ctx).ok, true);
  ctx.later(23);
  assert.strictEqual(convbackup.afterIndex(ctx), null);
  ctx.later(1);
  assert.strictEqual(convbackup.afterIndex(ctx).ok, true);
  assert.deepStrictEqual([convbackup.status(ctx).late, convbackup.status(ctx).error], [false, null]);
  // The disk is not connected: no folder is made in its place.
  fs.rmSync(ctx.disk, { recursive: true });
  const missing = path.join(ctx.disk, 'Volume');
  config.set(ctx, 'conv.backupDir', missing);
  ctx.later(48);
  assert.match(convbackup.afterIndex(ctx).reason, /is its disk connected/);
  assert.strictEqual(fs.existsSync(ctx.disk), false);
  assert.strictEqual(convbackup.status(ctx).late, false);
  ctx.later(48);
  assert.match(convbackup.afterIndex(ctx).reason, /is its disk connected/);
  assert.strictEqual(convbackup.status(ctx).late, true);
  config.set(ctx, 'conv.backupDir', path.join(ctx.configDir, 'images'));
  assert.match(convbackup.afterIndex(ctx).reason, /inside keyflip's own folder/);
  config.set(ctx, 'conv.backupDir', '');
  assert.strictEqual(convbackup.afterIndex(ctx), null);
});

test('no backup is made while an index run writes', async (t) => {
  const ctx = await start(t);
  const lock = { pid: process.ppid, startedAt: new Date().toISOString(), token: 'other' };
  fs.writeFileSync(convindex.buildLockPath(ctx), JSON.stringify(lock) + '\n');
  assert.strictEqual(convbackup.create(ctx).busy, true);
  assert.strictEqual(convbackup.afterIndex(ctx).busy, true);
  assert.strictEqual(convbackup.status(ctx).error, null, 'the next run tries again, that is no fault');
  assert.deepStrictEqual(convbackup.list(ctx), []);
});

test('the commands: index, backup --list and --check, restore', async (t) => {
  const ctx = await start(t);
  const kf = (...args) => {
    const env = { PATH: process.env.PATH, HOME: ctx.home, KEYFLIP_CONFIG_DIR: ctx.configDir, NO_COLOR: '1' };
    const r = spawnSync(process.execPath, [BIN, 'conv', ...args], { encoding: 'utf8', env });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  assert.match(kf('index', '--no-embed').out, /Backup \d{8}T\d{6}: 3 conversations/);
  assert.match(kf('backup', '--list').out, /3 conversations/);
  assert.match(kf('backup', '--check').out, /is whole: \d+ files, 3 conversations, 6 messages/);
  assert.match(kf('status').out, /backup: \d+s ago/);
  assert.match(kf('restore').out, /Nothing was changed/);
  assert.match(kf('restore', '--confirm').out, /is back\.\n.*before-restore/);
  const wrong = kf('restore', '20200101T000000', '--confirm');
  assert.strictEqual(wrong.status, 1);
  assert.match(wrong.out, /no backup named 20200101T000000/);
});

const flip = (file) => {
  const st = fs.statSync(file);
  const bytes = fs.readFileSync(file);
  bytes[bytes.length >> 1] ^= 1;
  fs.writeFileSync(file, bytes);
  fs.utimesSync(file, st.atime, st.mtime);
};

test('a copy that went bad on the backup disk is shared by the next backup, and --fresh ends that', async (t) => {
  const ctx = await start(t);
  const first = convbackup.create(ctx);
  flip(path.join(first.path, path.relative(ctx.configDir, convindex.chunkPath(ctx, idOf(0)))));
  assert.strictEqual(convbackup.check(ctx).bad.length, 1);
  ctx.later(25);
  convbackup.create(ctx);
  assert.strictEqual(convbackup.check(ctx).ok, false);
  ctx.later(25);
  const fresh = convbackup.create(ctx, { fresh: true });
  assert.deepStrictEqual([fresh.linked, fresh.copied], [0, fresh.files]);
  assert.strictEqual(convbackup.check(ctx).ok, true);
});

test('a damaged or cut list of files: the check says it, nothing is put back, and the next backup is whole', async (t) => {
  const spoils = [
    (s) => s.slice(0, 40) + '#}"' + s.slice(43),
    () => '',
    (s) => s.split('\n').slice(2).join('\n'),
  ];
  for (const spoil of spoils) {
    const ctx = await start(t);
    const list = path.join(convbackup.create(ctx).path, 'files.jsonl');
    fs.writeFileSync(list, spoil(fs.readFileSync(list, 'utf8')));
    const tried = convbackup.check(ctx);
    assert.deepStrictEqual([tried.ok, tried.bad.length], [false, 1]);
    assert.throws(() => convbackup.restore(ctx, { confirm: true }), convbackup.BackupError);
    assert.strictEqual(Object.keys(convindex.readMeta(ctx).sources).length, 3);
    ctx.later(25);
    assert.strictEqual(convbackup.create(ctx).ok, true);
    assert.strictEqual(convbackup.check(ctx).ok, true);
  }
});

test('a part of the store that is a link stops the backup instead of missing from it', async (t) => {
  const ctx = await start(t);
  const raw = path.join(storeOf(ctx), 'raw');
  fs.renameSync(raw, path.join(ctx.home, 'moved'));
  fs.symlinkSync(path.join(ctx.home, 'moved'), raw, 'junction');
  assert.throws(() => convbackup.create(ctx), /a link/);
});

test('while something writes the index for days no backup is made, and that is said', async (t) => {
  const ctx = await start(t);
  const lock = { pid: process.ppid, startedAt: new Date().toISOString(), token: 'other' };
  fs.writeFileSync(convindex.buildLockPath(ctx), JSON.stringify(lock) + '\n');
  assert.strictEqual(convbackup.afterIndex(ctx).busy, true);
  assert.deepStrictEqual([convbackup.status(ctx).late, convbackup.status(ctx).error], [false, null]);
  ctx.later(73);
  assert.strictEqual(convbackup.afterIndex(ctx).busy, true);
  assert.strictEqual(convbackup.status(ctx).late, true);
  fs.rmSync(convindex.buildLockPath(ctx));
  assert.strictEqual(convbackup.afterIndex(ctx).ok, true);
  assert.strictEqual(convbackup.status(ctx).late, false);
});
