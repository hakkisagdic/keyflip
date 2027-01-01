// The conversation store has a backup of its own, and it can be put back (FAB-3638). All chats here are made up.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx } from './helpers.js';
import * as config from '../src/config.js';
import * as convindex from '../src/convindex.js';
import * as convbackup from '../src/convbackup.js';
import * as images from '../src/convimages.js';
import * as backup from '../src/backup.js';
import { missingLines } from '../src/convkeep.js';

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

test('a damaged backup is found, and a restore takes the file from where it is whole, or changes nothing', async (t) => {
  const ctx = await start(t);
  const made = convbackup.create(ctx);
  const file = path.join(made.path, path.relative(ctx.configDir, convindex.chunkPath(ctx, idOf(0))));
  const text = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, text.replace(/animal/, 'aminal'));
  assert.strictEqual(convbackup.check(ctx, { quick: true }).ok, true, 'the size is the same');
  const r = convbackup.check(ctx);
  assert.strictEqual(r.ok, false);
  assert.match(r.bad.join(), /chunks\/.*damaged/);
  // The store has the file whole.
  assert.deepStrictEqual(convbackup.restore(ctx, { confirm: true }).unreadable, []);
  assert.strictEqual(fs.readFileSync(convindex.chunkPath(ctx, idOf(0)), 'utf8'), text);
  // Nobody has it whole: the others come back, and it is said.
  fs.writeFileSync(convindex.chunkPath(ctx, idOf(0)), text.replace(/animal/, 'aminal'));
  assert.strictEqual(convbackup.restore(ctx, { confirm: true }).unreadable.length, 1);
  assert.strictEqual(await hits(ctx, 'narwhal'), 1);
  fs.writeFileSync(file, text.slice(0, 10));
  assert.match(convbackup.check(ctx, { quick: true }).bad.join(), /cut or changed/);
  // Without its list of conversations a backup is none.
  const meta = path.join(made.path, 'conv-index', 'meta.json');
  fs.writeFileSync(meta, fs.readFileSync(meta, 'utf8').replace(/walrus/g, 'wwlrus'));
  fs.writeFileSync(convindex.metaPath(ctx), '{}');
  assert.throws(() => convbackup.restore(ctx, { confirm: true }), /damaged, nothing was changed/);
  assert.strictEqual(fs.readFileSync(convindex.metaPath(ctx), 'utf8'), '{}');
  assert.deepStrictEqual(
    fs.readdirSync(ctx.configDir).filter((n) => /\.restore-/.test(n)),
    [],
  );
});

test('a file that is whole again here takes the place of the damaged copy', async (t) => {
  const ctx = await start(t);
  const file = convindex.chunkPath(ctx, idOf(0));
  const text = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, text.replace(/animal/, 'aminal'));
  convbackup.create(ctx); // nothing to compare with: the damage is copied
  fs.writeFileSync(file, text);
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  const r = convbackup.create(ctx);
  assert.deepStrictEqual(r.damagedHere, []);
  assert.strictEqual(fs.readFileSync(path.join(r.path, path.relative(ctx.configDir, file)), 'utf8'), text);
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

test('a copy that went bad on the backup disk is found and copied again, for the older backups too', async (t) => {
  const ctx = await start(t);
  const first = convbackup.create(ctx);
  const chunk = path.relative(ctx.configDir, convindex.chunkPath(ctx, idOf(0)));
  flip(path.join(first.path, chunk));
  assert.strictEqual(convbackup.check(ctx).bad.length, 1);
  const repaired = [];
  for (let i = 0; i < 7; i++) {
    ctx.later(25);
    repaired.push(...convbackup.create(ctx, { keep: 9 }).repaired);
  }
  assert.deepStrictEqual(repaired, [chunk], 'every shared copy was read once in seven backups');
  assert.strictEqual(convbackup.check(ctx).ok, true);
  assert.strictEqual(convbackup.check(ctx, { name: first.name }).ok, true, 'the first one shares the good copy now');
});

test('--fresh shares nothing with the backups before', async (t) => {
  const ctx = await start(t);
  flip(path.join(convbackup.create(ctx).path, path.relative(ctx.configDir, convindex.chunkPath(ctx, idOf(0)))));
  ctx.later(25);
  const fresh = convbackup.create(ctx, { fresh: true });
  assert.deepStrictEqual([fresh.linked, fresh.copied], [0, fresh.files]);
  assert.strictEqual(convbackup.check(ctx).ok, true);
});

test('a damaged or cut list of files: the check says it, nothing is put back, and the next backup is whole', async (t) => {
  const spoils = [(s) => s.slice(0, 40) + '#}"' + s.slice(43), () => '', (s) => s.split('\n').slice(2).join('\n')];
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
  assert.strictEqual(convbackup.afterIndex(ctx).ok, true);
  ctx.later(25);
  const lock = { pid: process.ppid, startedAt: new Date().toISOString(), token: 'other' };
  fs.writeFileSync(convindex.buildLockPath(ctx), JSON.stringify(lock) + '\n');
  assert.strictEqual(convbackup.afterIndex(ctx).busy, true);
  assert.deepStrictEqual([convbackup.status(ctx).late, convbackup.status(ctx).error], [false, null]);
  ctx.later(48);
  assert.strictEqual(convbackup.afterIndex(ctx).busy, true);
  assert.deepStrictEqual([convbackup.status(ctx).late, convbackup.status(ctx).busy], [true, true]);
  fs.rmSync(convindex.buildLockPath(ctx));
  assert.strictEqual(convbackup.afterIndex(ctx).ok, true);
  assert.strictEqual(convbackup.status(ctx).late, false);
});

// ---- a loss does not pass on ------------------------------------------------------------------------------------

const NAMES = (ctx) => convbackup.list(ctx).map((b) => b.name);
const sources = (ctx) => Object.keys(convindex.readMeta(ctx).sources).length;
const pictureOf = (ctx) => images.storeList(images.storeDir(ctx.configDir))[0].file;
const dropRow = (ctx, id) => {
  const meta = convindex.readMeta(ctx);
  delete meta.sources[id];
  fs.writeFileSync(convindex.metaPath(ctx), JSON.stringify(meta));
};
// The chats whose files are gone: what the index holds is the last copy.
async function onlyInIndex(ctx) {
  ANIMALS.forEach((_, i) => fs.rmSync(chatFile(ctx, i)));
  await index(ctx);
}

test('chats and a picture that vanish from the index: said, the backup that holds them stays, and restore takes it', async (t) => {
  const ctx = await start(t);
  await onlyInIndex(ctx);
  const whole = convbackup.create(ctx, { keep: 2 });
  assert.strictEqual(whole.lost, undefined);
  dropRow(ctx, idOf(1));
  const picture = path.relative(ctx.configDir, pictureOf(ctx));
  fs.rmSync(path.join(ctx.configDir, picture));
  for (let i = 0; i < 4; i++) {
    ctx.later(25);
    const r = convbackup.create(ctx, { keep: 2 });
    assert.deepStrictEqual(r.lost, { from: [whole.name], chats: 1, files: 1, some: [idOf(1), picture] });
    assert.ok(NAMES(ctx).includes(whole.name));
  }
  assert.strictEqual(NAMES(ctx).length, 3, 'the two newest and the one that is held');
  assert.strictEqual(convbackup.status(ctx).lost.chats, 1);
  const back = convbackup.restore(ctx, { confirm: true });
  assert.deepStrictEqual([back.name, back.newer.length], [whole.name, 2]);
  assert.deepStrictEqual([sources(ctx), fs.existsSync(path.join(ctx.configDir, picture))], [3, true]);
  ctx.later(25);
  const after = convbackup.create(ctx, { keep: 2 });
  assert.deepStrictEqual([after.lost, NAMES(ctx).includes(whole.name)], [undefined, false], 'all is back: it may go');
});

test('--accept-loss ends the watch; a chat that was forgotten needs none', async (t) => {
  const ctx = await start(t);
  await onlyInIndex(ctx);
  const first = convbackup.create(ctx, { keep: 1 });
  convindex.forget(ctx, idOf(0), { confirm: true }); // its picture goes with it
  assert.strictEqual(images.storeList(images.storeDir(ctx.configDir)).length, 0);
  ctx.later(25);
  const second = convbackup.create(ctx, { keep: 1 });
  assert.deepStrictEqual([second.lost, second.pruned], [undefined, [first.name]]);
  dropRow(ctx, idOf(1));
  ctx.later(25);
  assert.deepStrictEqual(convbackup.create(ctx, { keep: 1 }).lost.from, [second.name]);
  ctx.later(25);
  const accepted = convbackup.create(ctx, { keep: 1, acceptLoss: true });
  assert.deepStrictEqual([accepted.lost, NAMES(ctx)], [undefined, [accepted.name]]);
  ctx.later(25);
  assert.strictEqual(convbackup.create(ctx, { keep: 1 }).lost, undefined);
});

test('files that went bad in the store do not replace the good copies, and a restore mends them', async (t) => {
  const ctx = await start(t);
  await onlyInIndex(ctx);
  const text = ANIMALS.map((_, i) => convindex.loadFromIndex(ctx, idOf(i)).messages);
  convbackup.create(ctx);
  const main = convindex.chunkPath(ctx, idOf(0));
  const raw = convindex.chunkPath(convindex.rawCtx(ctx), idOf(1));
  const picture = pictureOf(ctx);
  const bytes = fs.readFileSync(picture);
  fs.writeFileSync(main, fs.readFileSync(main, 'utf8').slice(0, 60)); // cut
  fs.writeFileSync(raw, fs.readFileSync(raw, 'utf8').replace(/narwhal/g, 'nnnnnnn')); // other bytes, the same length
  fs.writeFileSync(picture, ''); // empty
  ctx.later(25);
  const r = convbackup.create(ctx);
  assert.deepStrictEqual(r.damagedHere.sort(), [main, raw, picture].map((f) => path.relative(ctx.configDir, f)).sort());
  assert.strictEqual(r.lost, undefined);
  assert.strictEqual(convbackup.check(ctx).ok, true);
  const back = convbackup.restore(ctx, { confirm: true });
  assert.strictEqual(back.damaged, 1);
  assert.deepStrictEqual(
    ANIMALS.map((_, i) => convindex.loadFromIndex(ctx, idOf(i)).messages),
    text,
  );
  assert.deepStrictEqual(fs.readFileSync(picture), bytes);
  for (const a of ANIMALS) assert.deepStrictEqual([await hits(ctx, a), await hits(ctx, a, true)], [1, 2], a);
});

test('a damaged meta.json: the backup takes the copy that the index reads then', async (t) => {
  const ctx = await start(t);
  await onlyInIndex(ctx);
  fs.writeFileSync(convindex.metaPath(ctx), '{"schemaVersion":');
  assert.strictEqual(convbackup.create(ctx).conversations, 3);
  assert.strictEqual(convbackup.check(ctx).ok, true);
});

test('a pulled chat or a packed session: what is newer here stays, what cannot be read comes back', async (t) => {
  const ctx = await start(t);
  const write = (name, body) => {
    const file = path.join(ctx.configDir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    return file;
  };
  const pulled = write('cloud-chats/warp/a.jsonl', '{"a":1}\n');
  const cut = write('cloud-chats/warp/b.jsonl', '{"b":1}\n{"b":2}\n');
  const packed = write('archive/p/s.jsonl.gz', zlib.gzipSync('{"c":1}\n'.repeat(500)));
  const whole = fs.readFileSync(packed);
  convbackup.create(ctx);
  ctx.later(1);
  fs.writeFileSync(pulled, '{"a":1}\n{"a":2}\n');
  fs.writeFileSync(cut, '{"b":1}\n{"b"');
  fs.writeFileSync(packed, whole.subarray(0, whole.length - 20));
  assert.strictEqual(convbackup.restore(ctx, { confirm: true }).damaged, 2);
  assert.strictEqual(fs.readFileSync(pulled, 'utf8'), '{"a":1}\n{"a":2}\n');
  assert.strictEqual(fs.readFileSync(cut, 'utf8'), '{"b":1}\n{"b":2}\n');
  assert.deepStrictEqual(fs.readFileSync(packed), whole);
});

test('a folder without a backup in it is late from the start', async (t) => {
  const ctx = await start(t);
  assert.strictEqual(convbackup.status(ctx).late, true);
  assert.strictEqual(convbackup.afterIndex(ctx).ok, true);
  assert.strictEqual(convbackup.status(ctx).late, false);
  // Another folder is set: what lies in the old one is not there.
  const other = path.join(ctx.disk, 'other');
  fs.mkdirSync(other);
  config.set(ctx, 'conv.backupDir', other);
  assert.strictEqual(convbackup.status(ctx).late, true);
  assert.strictEqual(convbackup.afterIndex(ctx).ok, true);
});

test('a restore that was cut off between its last steps is brought to its end', async (t) => {
  const ctx = await start(t);
  await onlyInIndex(ctx);
  convbackup.create(ctx);
  const picture = pictureOf(ctx);
  for (const cutAt of [1, 2, 3]) {
    fs.rmSync(picture, { force: true });
    dropRow(ctx, idOf(1));
    // The run dies at the rename `cutAt`: nothing after it is done, no clean-up either.
    const cutOff = `
      import fs from 'fs';
      const real = fs.renameSync;
      let n = 0;
      fs.renameSync = (a, b) => (/restore-/.test(a + b) && ++n > ${cutAt - 1} ? process.kill(process.pid, 'SIGKILL') : real(a, b));
      const { restore } = await import(${JSON.stringify(new URL('../src/convbackup.js', import.meta.url).href)});
      restore(${JSON.stringify({ home: ctx.home, configDir: ctx.configDir, env: {} })}, { confirm: true });
    `;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', cutOff], { encoding: 'utf8' });
    assert.strictEqual(r.signal, 'SIGKILL', r.stderr);
    const done = convbackup.recover(ctx);
    assert.deepStrictEqual([cutAt, !!done, sources(ctx)], [cutAt, cutAt > 1, cutAt > 1 ? 3 : 2]);
    assert.strictEqual(fs.existsSync(picture), cutAt > 1);
    assert.strictEqual((await index(ctx)).ok, true, 'no lock is left');
    assert.deepStrictEqual(
      fs.readdirSync(ctx.configDir).filter((n) => /\.restore-/.test(n)),
      [],
    );
    ctx.later(1);
  }
});

test('--no-vectors leaves out vectors, not a chat folder that is called so', async (t) => {
  const ctx = await start(t);
  const file = path.join('archive', 'x', 'spaces', 'c.jsonl.gz');
  fs.mkdirSync(path.dirname(path.join(ctx.configDir, file)), { recursive: true });
  fs.writeFileSync(path.join(ctx.configDir, file), 'packed');
  const r = convbackup.create(ctx, { vectors: false });
  assert.ok(fs.existsSync(path.join(r.path, file)));
  assert.deepStrictEqual(
    fs.readdirSync(path.join(r.path, 'conv-index')).filter((n) => /vectors|spaces/.test(n)),
    [],
  );
});

test('a line that is masked now is not lost, one that is gone is', () => {
  const was = ['User: the key is sk-abc123 here', 'a second line'];
  const now = ['User: the key is [REDACTED:secret] here', 'a second line'];
  assert.deepStrictEqual(missingLines(was, now), []);
  assert.deepStrictEqual(missingLines(now, was), []);
  for (const other of ['User: the key is sk-other here', 'User: […]', 'the key is […] there'])
    assert.deepStrictEqual(missingLines(was, ['a second line', other]), [was[0]], other);
});
