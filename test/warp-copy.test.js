// `conv pull --app warp`: keyflip's own copy of the chats in Warp's file in the macOS container (src/warpcopy.js).
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as conversations from '../src/conversations.js';
import * as convforget from '../src/convforget.js';
import * as convindex from '../src/convindex.js';
import * as warp from '../src/warp.js';
import * as warpcopy from '../src/warpcopy.js';
import { makeCtx } from './helpers.js';
import { SQLITE_SKIP } from './sqlite.js';
import { chatSql, seedWarp, sql } from './warpdb.js';

const SKIP = { skip: SQLITE_SKIP };
const FIVE = ['c-bad', 'c-full', 'c-half', 'c-kid', 'c-old'];
const DROP = (id) => warp.TABLES.map((t) => `DELETE FROM ${t} WHERE conversation_id='${id}';`).join('');

function setup() {
  const ctx = makeCtx();
  const db = seedWarp(ctx.home);
  return { ctx: ctx, db: db, dir: path.join(ctx.configDir, 'cloud-chats', 'warp-local') };
}

const sources = (ctx) => conversations.discover(ctx, { apps: ['warp'] });
const ids = (ctx) =>
  sources(ctx)
    .map((s) => s.sessionId)
    .sort();
function words(ctx, id) {
  const src = sources(ctx).find((s) => s.sessionId === id);
  return conversations.load(ctx, src).messages.map((m) => m.text);
}

// Every file below `dir`: { relative path: bytes }.
function tree(dir, skip) {
  const out = {};
  const walk = (d) =>
    fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
      const p = path.join(d, e.name);
      if (p === skip) return;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out[path.relative(dir, p)] = fs.readFileSync(p);
    });
  walk(dir);
  return out;
}

let tick = Date.now();
function touch(db) {
  tick += 5000;
  fs.utimesSync(db, new Date(tick), new Date(tick));
}
// Warp writes again: the content changes and so does the time.
function warpWrites(db, text) {
  sql(db, text);
  touch(db);
}

// A running Warp: what `text` writes is in the log only. The files are taken while the writer has them open.
function warpWritesToLog(ctx, db, text) {
  const side = path.join(ctx.home, 'side.sqlite');
  sql(
    db,
    `PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;\n${text}\n` +
      `.shell cp '${db}' '${side}'\n.shell cp '${db}-wal' '${side}-wal'\n`,
  );
  fs.renameSync(side, db);
  fs.renameSync(side + '-wal', db + '-wal');
}

// Ends the overflow chain of the one row that holds a long run of `letter` too early.
function tearRow(db, letter) {
  const buf = fs.readFileSync(db);
  const code = letter.charCodeAt(0);
  for (let at = 0; at < buf.length; at += 4096) {
    // Apple's SQLite leaves the last bytes of a page unused.
    if (!buf.readUInt32BE(at) || !buf.subarray(at + 4, at + 4000).every((b) => b === code)) continue;
    buf.writeUInt32BE(0, at);
    fs.writeFileSync(db, buf);
    touch(db);
    return;
  }
  assert.fail('no page full of ' + letter);
}

test('the copy is private, whole, and leaves Warp and its folder as they were', SKIP, async () => {
  const { ctx, db, dir } = setup();
  const before = fs.readFileSync(db);
  assert.deepStrictEqual(ids(ctx), [], 'no copy, no chats');
  const rows = await warpcopy.pull(ctx);
  const row = { store: 'stable', chats: 5, older: 0, partial: 2, leftOut: 1, unchanged: false };
  assert.deepStrictEqual(rows, [row]);
  assert.deepStrictEqual(ids(ctx), FIVE);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['stable', 'stable.json']);
  assert.strictEqual(fs.readdirSync(path.join(dir, 'stable')).length, 5);
  if (process.platform !== 'win32') {
    [dir, path.join(dir, 'stable')].forEach((d) => assert.strictEqual(fs.statSync(d).mode & 0o777, 0o700));
    Object.keys(tree(dir)).forEach((f) => assert.strictEqual(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600, f));
  }
  assert.ok(fs.readFileSync(db).equals(before));
  assert.deepStrictEqual(fs.readdirSync(path.dirname(db)), ['warp.sqlite']);
  assert.deepStrictEqual(await warpcopy.pull(ctx), [Object.assign({}, row, { unchanged: true })]);
});

test('nothing else of the database is ever written to disk', SKIP, async () => {
  const { ctx, db } = setup();
  // Protobuf by hand: length-delimited fields shorter than 128 bytes.
  const field = (n, v) => Buffer.concat([Buffer.from([n * 8 + 2, Buffer.byteLength(v)]), Buffer.from(v)]);
  const task = Buffer.concat([
    field(5, field(2, Buffer.concat([field(1, 'sorulan soru'), field(2, field(3, 'MARK-attached-block'))]))),
    field(5, field(4, field(2, field(1, 'MARK-command')))),
    field(5, field(5, field(1, 'MARK-tool-output'))),
    field(5, field(3, field(1, 'verilen cevap'))),
  ]).toString('hex');
  const at = "'2026-12-24 13:05:10'";
  const secrets = (n) =>
    `INSERT INTO users VALUES(${n},'MARK-sign-in-${n}'); INSERT INTO blocks VALUES(${n},'MARK-terminal-${n}');` +
    `INSERT INTO blocks VALUES(${n + 1},'MARK-long-${n}${'z'.repeat(20000)}');`;
  sql(
    db,
    'CREATE TABLE blocks(id INTEGER PRIMARY KEY, stylized_output TEXT);' +
      secrets(1) +
      `INSERT INTO agent_conversations VALUES(90,'c-mark','{"extra":"MARK-metadata"}',${at},'MARK-summary');` +
      `INSERT INTO agent_tasks VALUES(90,'c-mark','MARK-task-id',X'${task}',${at});` +
      `INSERT INTO ai_queries VALUES(90,'MARK-exchange','c-mark',${at},` +
      '\'[{"Query":{"text":"sorulan soru","context":["MARK-context"]}},{"ActionResult":"MARK-result"}]\',' +
      "'/w','MARK-status');",
  );
  warpWritesToLog(ctx, db, secrets(11));
  const container = path.join(ctx.home, 'Library', 'Group Containers');
  const live = Buffer.concat(Object.values(tree(container)));
  const marks = ['sign-in-1', 'sign-in-11', 'terminal-1', 'long-11', 'tool-output', 'attached-block', 'context'];
  marks.forEach((m) => assert.ok(live.includes('MARK-' + m), 'the fake database has MARK-' + m));

  // What goes to disk for a moment only counts too, so every write is kept and looked at.
  const written = [];
  const real = {};
  const watch = (name, data) => {
    real[name] = fs[name];
    fs[name] = function (...args) {
      written.push(data(args));
      return real[name].apply(fs, args);
    };
  };
  watch('writeSync', (a) => a[1]);
  watch('writeFileSync', (a) => a[1]);
  watch('appendFileSync', (a) => a[1]);
  watch('copyFileSync', (a) => fs.readFileSync(a[0]));
  try {
    assert.strictEqual((await warpcopy.pull(ctx))[0].chats, 6);
  } finally {
    Object.assign(fs, real);
  }
  assert.ok(written.length >= 7, 'the writes were seen');
  assert.deepStrictEqual(words(ctx, 'c-mark'), ['sorulan soru', '', 'verilen cevap']);
  await convindex.build(ctx, { embed: false });

  const own = tree(ctx.home, container);
  assert.ok(Object.keys(own).some((f) => f.includes('warp-local')));
  const all = Object.entries(own).concat(written.map((w, i) => ['write ' + i, Buffer.from(w)]));
  all.forEach(([name, bytes]) => {
    ['MARK-', 'gizli düşünce', 'zzzzzzzz', 'SQLite format 3'].forEach((word) => {
      // The index is a database of keyflip's own.
      if (word.startsWith('SQLite') && name.includes('conv-index')) return;
      assert.ok(!bytes.includes(word), word + ' in ' + name);
    });
  });
  // And nothing in another encoding: these fields and no others.
  const [head, ...said] = fs
    .readFileSync(warp.chatFile(warp.containerStores(ctx)[0].chats, 'c-mark'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  const fields = 'createdAt cwd parentId partial serverId sessionId size title updatedAt warpChat whole';
  assert.strictEqual(Object.keys(head).sort().join(' '), fields);
  said.forEach((m) => assert.deepStrictEqual(Object.keys(m).sort(), ['role', 'text', 'tools', 'ts']));
});

test('the committed pages of -wal are in the copy, a torn tail is not', SKIP, async () => {
  const { ctx, db } = setup();
  warpWritesToLog(ctx, db, chatSql('c-wal', 'yalnız günlükte ' + 'x'.repeat(20000)));
  fs.appendFileSync(db + '-wal', Buffer.alloc(3000, 7));
  const [row] = await warpcopy.pull(ctx);
  assert.deepStrictEqual([row.error, row.warning], [undefined, undefined]);
  assert.deepStrictEqual(ids(ctx), FIVE.concat('c-wal').sort());
  assert.match(words(ctx, 'c-wal')[0], /^yalnız günlükte x+$/);

  // A log that cannot be read is said, not passed over, also when nothing changed since.
  fs.writeFileSync(db + '-wal', Buffer.alloc(5000, 7));
  touch(db);
  assert.match((await warpcopy.pull(ctx))[0].warning, /-wal/);
  const again = (await warpcopy.pull(ctx))[0];
  assert.strictEqual(again.unchanged, true);
  assert.match(again.warning, /-wal/);
  assert.ok(ids(ctx).includes('c-wal'), 'and what the copy before had stays');
});

test('chats that Warp has deleted stay readable, as the same conversations', SKIP, async () => {
  const { ctx, db } = setup();
  await warpcopy.pull(ctx);
  await convindex.build(ctx, { embed: false });
  const key = (id) => conversations.sourceKey(sources(ctx).find((s) => s.sessionId === id));
  const before = { key: key('c-full'), words: words(ctx, 'c-full') };

  warpWrites(db, DROP('c-full') + chatSql('c-new', 'yeni konu'));
  const [row] = await warpcopy.pull(ctx);
  assert.deepStrictEqual([row.chats, row.older], [5, 1]);
  assert.deepStrictEqual(ids(ctx), FIVE.concat('c-new').sort());
  assert.deepStrictEqual({ key: key('c-full'), words: words(ctx, 'c-full') }, before);
  assert.strictEqual(sources(ctx).find((s) => s.sessionId === 'c-kid').surface, 'subagent');

  // Still there two copies later, also when Warp starts again with nothing.
  warpWrites(db, FIVE.concat('c-new', 'c-kids').map(DROP).join(''));
  const [empty] = await warpcopy.pull(ctx);
  assert.deepStrictEqual([empty.chats, empty.older, empty.leftOut], [0, 6, 0]);
  assert.deepStrictEqual(ids(ctx), FIVE.concat('c-new').sort());
  assert.deepStrictEqual(words(ctx, 'c-new'), ['yeni konu']);
  const report = await convindex.build(ctx, { embed: false });
  assert.strictEqual(report.removed, 0);
  assert.deepStrictEqual(report.errors, []);
  assert.strictEqual(convindex.catalog(ctx, {}).conversations.length, 6);
});

test('a chat that comes out in part only does not replace the whole one of before', SKIP, async () => {
  const { ctx, db } = setup();
  await warpcopy.pull(ctx);
  const before = words(ctx, 'c-full');
  warpWrites(
    db,
    "UPDATE agent_tasks SET task=X'2AFF01' WHERE conversation_id='c-full';" +
      "UPDATE ai_queries SET conversation_id='c-full' WHERE exchange_id='e2';",
  );
  const [row] = await warpcopy.pull(ctx);
  assert.deepStrictEqual([row.chats, row.older, row.partial], [5, 0, 2]);
  assert.deepStrictEqual(words(ctx, 'c-full'), before);
  assert.deepStrictEqual(ids(ctx), FIVE, 'and it is there once');
});

const PROMPT = (id, n, text) =>
  `INSERT INTO ai_queries(exchange_id, conversation_id, start_ts, input, output_status) VALUES('p-${n}','${id}',` +
  `'2026-12-24 12:5${n}:00','${JSON.stringify([{ Query: { text: text } }])}','x');`;

test('a chat that Warp rewound keeps the answers that only the copy has', SKIP, async () => {
  const { ctx, db } = setup();
  await warpcopy.pull(ctx);
  const before = words(ctx, 'c-full');
  assert.ok(before.length > 2);
  // Its tasks are gone, so nothing but the prompts comes out, and no row of it is damaged.
  warpWrites(db, "DELETE FROM agent_tasks WHERE conversation_id='c-full';" + PROMPT('c-full', 1, before[0]));
  const [row] = await warpcopy.pull(ctx);
  assert.strictEqual(row.error, undefined);
  assert.deepStrictEqual(words(ctx, 'c-full'), before);
  const chat = () => warp.loadChat({ chatFile: warp.chatFile(warp.containerStores(ctx)[0].chats, 'c-full') });
  assert.deepStrictEqual([chat().whole, chat().partial], [true, false]);

  // It goes on from there: the new prompt comes after what was there, once.
  warpWrites(db, PROMPT('c-full', 2, 'baştan alalım'));
  await warpcopy.pull(ctx);
  touch(db);
  await warpcopy.pull(ctx);
  assert.deepStrictEqual(words(ctx, 'c-full'), before.concat('baştan alalım'));
  assert.strictEqual(
    chat().size,
    chat().messages.reduce((n, m) => n + Buffer.byteLength(m.text), 0),
  );
});

test('a copy that may not be opened stops no other chat and is named', SKIP, async (t) => {
  const { ctx, db } = setup();
  await warpcopy.pull(ctx);
  const file = warp.chatFile(warp.containerStores(ctx)[0].chats, 'c-full');
  const before = fs.readFileSync(file, 'utf8');
  warpWrites(db, chatSql('c-new', 'yeni konu') + PROMPT('c-old', 1, 'üçüncü'));
  // Root opens every file, so the refusal is put in where the file is opened.
  const mocks = ['openSync', 'readFileSync'].map((name) => {
    const real = fs[name];
    return t.mock.method(fs, name, function (p, ...rest) {
      if (String(p) === file) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return real.call(fs, p, ...rest);
    });
  });
  const [row] = await warpcopy.pull(ctx);
  mocks.forEach((m) => m.mock.restore());
  assert.deepStrictEqual([row.error, row.chats, row.damaged], [undefined, 6, [file]]);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
  assert.deepStrictEqual(words(ctx, 'c-new'), ['yeni konu']);
  assert.ok(words(ctx, 'c-old').includes('üçüncü'));
  assert.strictEqual((await warpcopy.pull(ctx))[0].damaged, undefined);
});

test('a chat that comes out in part only does not replace a file that cannot be read either', SKIP, async () => {
  const { ctx, db } = setup();
  await warpcopy.pull(ctx);
  const file = warp.chatFile(warp.containerStores(ctx)[0].chats, 'c-full');
  const broken = 'x' + fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, broken);
  warpWrites(
    db,
    "UPDATE agent_tasks SET task=X'2AFF01' WHERE conversation_id='c-full';" +
      "UPDATE ai_queries SET conversation_id='c-full' WHERE exchange_id='e2';",
  );
  await warpcopy.pull(ctx);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), broken);
  assert.deepStrictEqual(
    sources(ctx).storeIssues.map((i) => i.path),
    [file],
  );
});

test('one conversation that cannot be read is left out and counted, the others are copied', SKIP, async () => {
  const { ctx, db } = setup();
  warpWrites(db, chatSql('c-torn', 'q'.repeat(20000)));
  const whole = fs.readFileSync(db);
  tearRow(db, 'q');
  const [row] = await warpcopy.pull(ctx);
  // c-kids of the seed has no task that can be read either.
  assert.deepStrictEqual([row.error, row.chats, row.leftOut], [undefined, 5, 2]);
  assert.deepStrictEqual(ids(ctx), FIVE);

  // The same with a copy from before: that one stays.
  fs.writeFileSync(db, whole);
  touch(db);
  assert.strictEqual((await warpcopy.pull(ctx))[0].chats, 6);
  tearRow(db, 'q');
  const [later] = await warpcopy.pull(ctx);
  assert.deepStrictEqual([later.chats, later.older, later.leftOut], [5, 1, 2]);
  assert.strictEqual(words(ctx, 'c-torn')[0].length, 20000);

  // The row with the metadata is torn: nobody knows whose chat it is, so it is left out too.
  fs.writeFileSync(db, whole);
  const data = JSON.stringify({ parent_conversation_id: 'c-full', more: 'w'.repeat(20000) });
  warpWrites(db, DROP('c-torn') + `UPDATE agent_conversations SET conversation_data='${data}' WHERE id=3;`);
  tearRow(db, 'w');
  const [meta] = await warpcopy.pull(ctx);
  assert.deepStrictEqual([meta.error, meta.chats, meta.leftOut], [undefined, 4, 2]);
  assert.strictEqual(sources(ctx).find((s) => s.sessionId === 'c-kid').surface, 'subagent');
});

test('a half file changes nothing in the copy', SKIP, async () => {
  const { ctx, db, dir } = setup();
  warpWrites(db, chatSql('c-long', 'y'.repeat(60000)));
  await warpcopy.pull(ctx);
  const good = tree(dir);
  const live = fs.readFileSync(db);
  // The first page of a table that is read; which one it is depends on how sqlite3 was built.
  const root = Number(sql(db, "SELECT rootpage FROM sqlite_master WHERE name='ai_queries';"));
  const pageSize = live.readUInt16BE(16);
  const zeroed = Buffer.from(live);
  zeroed.fill(0, (root - 1) * pageSize, root * pageSize);
  const halves = [live.subarray(0, live.length / 2), live.subarray(0, 50), zeroed, Buffer.from('no database at all')];
  for (const half of halves) {
    fs.writeFileSync(db, half);
    touch(db);
    const [row] = await warpcopy.pull(ctx);
    assert.ok(row.error, 'a file of ' + half.length + ' bytes');
    assert.deepStrictEqual(tree(dir), good);
  }
});

test('a pull that stops half way leaves whole chats and is not taken for done', SKIP, async () => {
  const { ctx, db, dir } = setup();
  await warpcopy.pull(ctx);
  warpWrites(db, chatSql('c-new', 'yeni konu'));
  const renameSync = fs.renameSync;
  fs.renameSync = function (from, to) {
    if (/stable\.json$/.test(to)) throw new Error('disk full');
    return renameSync.call(fs, from, to);
  };
  try {
    assert.match((await warpcopy.pull(ctx))[0].error, /disk full/);
  } finally {
    fs.renameSync = renameSync;
  }
  assert.strictEqual(warpcopy.status(ctx)[0].state, 'behind');
  assert.deepStrictEqual(words(ctx, 'c-full').length, 3);
  // A killed pull cannot tidy up; the next one does.
  fs.writeFileSync(path.join(dir, 'stable', 'x.jsonl.tmp-1'), 'half');
  assert.strictEqual((await warpcopy.pull(ctx))[0].chats, 6);
  assert.strictEqual(warpcopy.status(ctx)[0].state, 'current');
  assert.deepStrictEqual(
    Object.keys(tree(dir)).filter((f) => /tmp/.test(f)),
    [],
  );
});

test('a file that Warp writes to meanwhile is read again, and given up when it never rests', SKIP, async () => {
  const { ctx, db, dir } = setup();
  const readSync = fs.readSync;
  const live = fs.statSync(db).ino;
  let disturb = 1;
  fs.readSync = function (fd, ...rest) {
    const n = readSync.call(fs, fd, ...rest);
    if (disturb > 0 && fs.fstatSync(fd).ino === live) {
      disturb--;
      touch(db);
    }
    return n;
  };
  const waits = [];
  const opts = { sleep: async (ms) => waits.push(ms) };
  try {
    assert.strictEqual((await warpcopy.pull(ctx, opts))[0].chats, 5);
    assert.strictEqual(waits.length, 1);
    assert.strictEqual(warpcopy.status(ctx)[0].state, 'behind', 'what came during the copy is not claimed');
    const good = tree(dir);
    disturb = Infinity;
    assert.match((await warpcopy.pull(ctx, opts))[0].error, /keeps writing.*quit Warp once/);
    assert.deepStrictEqual(tree(dir), good);
  } finally {
    fs.readSync = readSync;
  }
});

test('a damaged file of the copy is made again, and said when Warp no longer has the chat', SKIP, async () => {
  const { ctx, db } = setup();
  await warpcopy.pull(ctx);
  const store = warp.containerStores(ctx)[0];
  const upTo = fs.statSync(store.list).mtime;
  fs.writeFileSync(warp.chatFile(store.chats, 'c-full'), 'damaged');
  assert.strictEqual((await warpcopy.pull(ctx))[0].unchanged, false);
  assert.deepStrictEqual(ids(ctx), FIVE);
  fs.writeFileSync(store.list, 'damaged');
  fs.utimesSync(store.list, upTo, upTo);
  assert.deepStrictEqual(ids(ctx), FIVE);
  assert.match(sources(ctx).storeWarnings[0].error, /conv pull --app warp/);
  assert.strictEqual((await warpcopy.pull(ctx))[0].unchanged, false);

  warpWrites(db, DROP('c-full'));
  fs.writeFileSync(warp.chatFile(store.chats, 'c-full'), 'damaged');
  await warpcopy.pull(ctx);
  const found = sources(ctx);
  assert.strictEqual(found.length, 4);
  assert.match(found.storeIssues[0].error, /unreadable copy/);
  assert.strictEqual(fs.readFileSync(warp.chatFile(store.chats, 'c-full'), 'utf8'), 'damaged');
});

test('a refusal by macOS is one plain sentence and leaves the copy alone', SKIP, async () => {
  const { ctx, db, dir } = setup();
  await warpcopy.pull(ctx);
  const good = tree(dir);
  warpWrites(db, chatSql('c-new', 'yeni'));
  const openSync = fs.openSync;
  fs.openSync = function (p, ...rest) {
    if (p === db) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    return openSync.call(fs, p, ...rest);
  };
  try {
    const [row] = await warpcopy.pull(ctx);
    assert.match(row.error, /^macOS did not let keyflip read Warp's file: [^.]*click Allow[^.]*Full Disk Access[^.]*$/);
  } finally {
    fs.openSync = openSync;
  }
  assert.deepStrictEqual(tree(dir), good);
  assert.deepStrictEqual(ids(ctx), FIVE);
});

test('a chat forgotten while the file was read in place stays forgotten in the copies', SKIP, async () => {
  const { ctx, db } = setup();
  await warpcopy.pull(ctx);
  const key = convindex.keyOf('warp:c-old');
  convforget.writeForgotten(ctx, null, new Map([[key, null]]));
  const core = {
    withMetaLock: (_ctx, _opts, fn) => fn(),
    dirOf: () => path.join(ctx.configDir, 'conv-index'),
    keyOf: convindex.keyOf,
  };
  convforget.nameForgotten(ctx, 'warp:c-old', { path: db, subId: 'c-old' }, core);
  assert.ok(convforget.readForgotten(ctx).get(key).source);
  const gone = () => {
    const known = convforget.forgottenSources(ctx, convforget.readForgotten(ctx));
    return sources(ctx)
      .filter((s) => known.is(s, 'warp:' + s.sessionId))
      .map((s) => s.sessionId);
  };
  assert.deepStrictEqual(gone(), ['c-old']);
  warpWrites(db, DROP('c-old') + chatSql('c-new', 'yeni'));
  await warpcopy.pull(ctx);
  assert.deepStrictEqual(gone(), ['c-old'], 'also after the next copy, when Warp no longer has it');
  assert.strictEqual(warp.liveOfCopy(ctx, db), null);
});
