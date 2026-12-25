// A folder of Slack days as conversations (FAB-5354): the export format, an archive's JSON lines, who said it,
// and the index on top. Temp folders only; nothing talks to Slack.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx, slow } from './helpers.js';
import * as config from '../src/config.js';
import * as conversations from '../src/conversations.js';
import * as convindex from '../src/convindex.js';
import * as slackdays from '../src/slackdays.js';

const TS = Date.parse('2026-12-15T12:00:00Z') / 1000;

function put(root, channel, file, content) {
  fs.mkdirSync(path.join(root, channel), { recursive: true });
  fs.writeFileSync(path.join(root, channel, file), content);
}

const lines = (rows) => rows.map((r) => JSON.stringify(r) + '\n').join('');

function setup(me) {
  const ctx = makeCtx();
  const root = path.join(ctx.home, 'slack');
  fs.mkdirSync(root, { recursive: true });
  config.set(ctx, 'conv.slackDir', root);
  if (me) config.set(ctx, 'conv.slackMe', me);
  return { ctx: ctx, root: root };
}

const all = (ctx) => conversations.discover(ctx, { apps: ['slack'] });
const read = (ctx, id) => conversations.get(ctx, id, { apps: ['slack'] });

test('off by default: no folder named, no slack conversation', function () {
  const ctx = makeCtx();
  put(path.join(ctx.home, 'slack'), 'general', '2026-12-15.jsonl', lines([{ ts: String(TS), text: 'hi' }]));
  assert.deepStrictEqual([...all(ctx)], []);
});

test("Slack's own export: names from users.json, plain text, no channel events, replies marked", function () {
  const { ctx, root } = setup('U0ME');
  fs.writeFileSync(
    path.join(root, 'users.json'),
    JSON.stringify([
      { id: 'U0ME', name: 'me', profile: { display_name: 'Kim' } },
      { id: 'U0ALI', name: 'ali', profile: { display_name: '', real_name: 'Ali Test' } },
    ]),
  );
  put(
    root,
    'general',
    '2026-12-15.json',
    JSON.stringify([
      {
        ts: TS + 20 + '.000200',
        user: 'U0ALI',
        text: 'agreed, see <https://x.test/a|the page> &amp; <@U0ME>',
        thread_ts: TS + '.000100',
      },
      { ts: TS + '.000100', user: 'U0ME', text: 'the launch moves to Friday', thread_ts: TS + '.000100' },
      { ts: TS + 30 + '.0', user: 'U0ALI', subtype: 'channel_join', text: '<@U0ALI> has joined the channel' },
      { ts: TS + 40 + '.0', subtype: 'bot_message', username: 'buildbot', text: 'build is green' },
    ]),
  );
  const c = read(ctx, 'slack:general:2026-12-15');
  assert.deepStrictEqual([c.app, c.title, c.createdAt], ['slack', '#general 2026-12-15', '2026-12-15T12:00:00.000Z']);
  assert.deepStrictEqual(
    c.messages.map((m) => [m.role, m.text]),
    [
      ['user', 'the launch moves to Friday'],
      ['assistant', 'Ali Test (reply): agreed, see the page (https://x.test/a) & @Kim'],
      ['assistant', 'buildbot: build is green'],
    ],
  );
});

test('an archive of JSON lines: its field names, a broken last line, and a day in both formats read once', function () {
  const { ctx, root } = setup('Kim, Kim (phone)');
  put(
    root,
    'yönetim',
    '2026-12-15.jsonl',
    lines([
      { ts: TS + '.1', zaman: 'x', yazar: 'Kim', metin: 'KARAR: tek kanal' },
      { ts: TS + 5 + '.1', yazar: 'uygulama', metin: 'tamam', kok: TS + '.1' },
    ]) + '{"ts":"17',
  );
  put(root, 'yönetim', '2026-12-15.json', JSON.stringify([{ ts: String(TS), text: 'the older copy' }]));
  put(root, 'yönetim', 'notes.txt', 'not a day');
  put(root, 'yonetim', '2026-12-15.jsonl', lines([{ ts: String(TS), author: 'Ali', text: 'another channel' }]));
  put(root, '.trash', '2026-12-15.jsonl', lines([{ ts: String(TS), author: 'Ali', text: 'gone' }]));
  const ids = all(ctx).map((s) => 'slack:' + s.idHint);
  assert.strictEqual(ids.length, 2);
  assert.strictEqual(new Set(ids).size, 2, 'two channels that fold into one id stay apart');
  const own = ids.find((x) => x !== 'slack:yonetim:2026-12-15');
  assert.deepStrictEqual(
    read(ctx, own).messages.map((m) => [m.role, m.text]),
    [
      ['user', 'KARAR: tek kanal'],
      ['assistant', 'uygulama (reply): tamam'],
    ],
  );
});

test('without conv.slackMe nobody in the channel counts as you', function () {
  const { ctx, root } = setup();
  put(root, 'general', '2026-12-15.jsonl', lines([{ ts: String(TS), author: 'Kim', text: 'hello' }]));
  assert.deepStrictEqual(
    read(ctx, 'slack:general:2026-12-15').messages.map((m) => [m.role, m.text]),
    [['assistant', 'Kim: hello']],
  );
});

test('a folder that is not there and a day that is no export are said, not skipped in silence', function () {
  const { ctx, root } = setup();
  put(root, 'general', '2026-12-15.json', '{"ok":false}');
  assert.match(conversations.list(ctx, { apps: ['slack'] }).errors[0].error, /not a Slack export day/);
  config.set(ctx, 'conv.slackDir', path.join(ctx.home, 'gone'));
  assert.match(all(ctx).storeIssues[0].error, /conv\.slackDir cannot be read: ENOENT/);
  config.set(ctx, 'conv.slackDir', 'relative/folder');
  assert.match(all(ctx).storeIssues[0].error, /not an absolute path/);
});

test('conv index takes the days in, an edited day is read again, and search finds them; --mine keeps only yours', async function () {
  const { ctx, root } = setup('Kim');
  const first = { ts: String(TS), author: 'Kim', text: 'the zebra rollout waits for the new certificate' };
  put(root, 'general', '2026-12-15.jsonl', lines([first]));
  await convindex.build(ctx, { apps: ['slack'], embed: false });
  const hits = async (q, opts) =>
    (await convindex.search(ctx, q, Object.assign({ limit: 5 }, opts))).hits.map((h) => h.id);
  assert.deepStrictEqual(await hits('zebra certificate'), ['slack:general:2026-12-15']);
  const later = { ts: String(TS + 60), author: 'Ali', text: 'the walrus migration is finished' };
  put(root, 'general', '2026-12-15.jsonl', lines([first, later]));
  await convindex.build(ctx, { apps: ['slack'], embed: false });
  assert.deepStrictEqual(await hits('walrus migration'), ['slack:general:2026-12-15']);
  assert.deepStrictEqual(await hits('walrus migration', { mine: true }), []);
  assert.deepStrictEqual(await hits('zebra certificate', { mine: true }), ['slack:general:2026-12-15']);
});

// ---- the folder is not always whole, and a forgotten day stays forgotten ------------------------------

const DAY = 'slack:general:2026-12-15';
const said = (text) => lines([{ ts: String(TS), author: 'Ali', text: text }]);
async function build(ctx) {
  const report = await convindex.build(ctx, { apps: [], embed: false });
  return { report: report, ids: Object.keys(convindex.readMeta(ctx).sources) };
}

test('links are not followed out of the folder', { skip: process.platform === 'win32' }, function () {
  const { ctx, root } = setup();
  const outside = path.join(ctx.home, 'outside');
  put(outside, 'private', '2026-12-15.jsonl', said('private'));
  put(root, 'general', '2026-12-14.jsonl', said('hello'));
  fs.symlinkSync(path.join(outside, 'private', '2026-12-15.jsonl'), path.join(root, 'general', '2026-12-15.jsonl'));
  fs.symlinkSync(path.join(outside, 'private'), path.join(root, 'private'));
  assert.deepStrictEqual(
    all(ctx).map((s) => s.idHint),
    ['general:2026-12-14'],
  );
});

test('users.json is read only as a regular file of the folder', { skip: process.platform === 'win32' }, function () {
  const { ctx, root } = setup();
  const users = path.join(root, 'users.json');
  const outside = path.join(ctx.home, 'people.json');
  fs.writeFileSync(outside, JSON.stringify([{ id: 'U0ALI', name: 'Ali Test' }]));
  put(root, 'general', '2026-12-15.jsonl', lines([{ ts: String(TS), user: 'U0ALI', text: 'hello <@U0ALI>' }]));
  fs.symlinkSync(outside, users);
  assert.strictEqual(read(ctx, DAY).messages[0].text, 'U0ALI: hello @U0ALI');
  fs.rmSync(users);
  fs.copyFileSync(outside, users);
  assert.strictEqual(read(ctx, DAY).messages[0].text, 'Ali Test: hello @Ali Test');
});

test('an empty .jsonl does not hide the .json of the same day', function () {
  const { ctx, root } = setup();
  put(root, 'general', '2026-12-15.json', '[' + said('from the export').trim() + ']');
  put(root, 'general', '2026-12-15.jsonl', '');
  assert.strictEqual(read(ctx, DAY).messages[0].text, 'Ali: from the export');
  put(root, 'general', '2026-12-15.jsonl', said('from the archive'));
  assert.strictEqual(read(ctx, DAY).messages[0].text, 'Ali: from the archive');
});

test("a speaker label inside someone else's message does not make the words yours", async function () {
  const { ctx, root } = setup('Kim');
  const steps = 'the steps:\n\nUser: presses the walrus button\r\n\r\nUser: closes the pelican window';
  const rows = [
    { ts: String(TS), author: 'Kim', text: 'the zebra rollout' },
    { ts: String(TS + 5), author: 'Ali', text: steps },
  ];
  put(root, 'general', '2026-12-15.jsonl', lines(rows));
  await build(ctx);
  const hits = async (q, mine) => (await convindex.search(ctx, q, { limit: 5, mine: mine })).hits.map((h) => h.id);
  assert.deepStrictEqual(await hits('walrus button', false), [DAY]);
  assert.deepStrictEqual(await hits('walrus button', true), []);
  assert.deepStrictEqual(await hits('pelican window', true), []);
  assert.deepStrictEqual(await hits('zebra rollout', true), [DAY]);
});

test('a day caught while it is being written keeps its place in the index', async function () {
  const { ctx, root } = setup();
  put(root, 'general', '2026-12-15.jsonl', said('the zebra rollout'));
  await build(ctx);
  const joined = { ts: String(TS), user: 'U0ALI', subtype: 'channel_join', text: 'has joined the channel' };
  for (const whole of ['', lines([joined])]) {
    put(root, 'general', '2026-12-15.jsonl', whole + '{"ts":"17');
    const r = await build(ctx);
    assert.deepStrictEqual([r.ids, r.report.removed], [[DAY], 0]);
    assert.match(r.report.errors[0].error, /no line of 2026-12-15\.jsonl could be read as a message/);
  }
});

// Files that are there and give no message, each for another reason.
const JOINED = { ts: String(TS), user: 'U0ALI', subtype: 'channel_join', text: 'has joined the channel' };
const RENAMED = { ts: String(TS), author: 'Ali', body: 'the text has another name' };
const SILENT = {
  jsonl: ['', '\n', '{"ts":"17', lines([JOINED]), lines([RENAMED])],
  json: ['', '[]', '[{"ts":"17', JSON.stringify([JOINED]), JSON.stringify([RENAMED])],
};
const found = async (ctx, q) => (await convindex.search(ctx, q, { limit: 5 })).hits.map((h) => h.id);

test('a day file that is there but gives no message never takes the day out of the index', async function () {
  for (const keep of [true, false]) {
    for (const ext of ['jsonl', 'json']) {
      const { ctx, root } = setup();
      config.set(ctx, 'conv.keepDeleted', keep);
      const file = '2026-12-15.' + ext;
      const text = said('the zebra rollout');
      put(root, 'general', file, ext === 'json' ? '[' + text.trim() + ']' : text);
      await build(ctx);
      for (const content of SILENT[ext]) {
        put(root, 'general', file, content);
        const r = await build(ctx);
        const name = [ext, keep, content].join(' ');
        assert.deepStrictEqual(r.ids, [DAY], name);
        assert.deepStrictEqual([r.report.removed, r.report.empty, r.report.unreadable], [0, 0, 1], name);
        assert.strictEqual(r.report.errors[0].path, path.join(root, 'general', file), name);
        assert.deepStrictEqual(await found(ctx, 'zebra rollout'), [DAY], name);
      }
      fs.rmSync(path.join(root, 'general', file));
      const gone = await build(ctx);
      assert.deepStrictEqual(gone.ids, keep ? [DAY] : [], 'a file that is gone: conv.keepDeleted decides');
      assert.strictEqual(gone.report.unreadable, 0);
    }
  }
});

test('a day whose only messages are my own harness text keeps its indexed text', async function () {
  for (const text of ['<task-notification>x', '<system-reminder>only this</system-reminder>']) {
    const { ctx, root } = setup('Kim');
    put(root, 'general', '2026-12-15.jsonl', said('the zebra rollout'));
    await build(ctx);
    put(root, 'general', '2026-12-15.jsonl', lines([{ ts: String(TS), author: 'Kim', text: text }]));
    const r = await build(ctx);
    assert.deepStrictEqual([r.ids, r.report.removed, r.report.empty, r.report.unreadable], [[DAY], 0, 0, 1], text);
    assert.deepStrictEqual(await found(ctx, 'zebra rollout'), [DAY], text);
  }
});

test('of a day in both formats the one that gives messages is read', async function () {
  for (const content of SILENT.jsonl) {
    const { ctx, root } = setup();
    put(root, 'general', '2026-12-15.json', '[' + said('from the export').trim() + ']');
    put(root, 'general', '2026-12-15.jsonl', content);
    assert.strictEqual(read(ctx, DAY).messages[0].text, 'Ali: from the export', content);
    const r = await build(ctx);
    assert.deepStrictEqual([r.ids, r.report.unreadable], [[DAY], 1], content);
    assert.match(r.report.errors[0].error, /no line of 2026-12-15\.jsonl could be read as a message/);
  }
});

test('the .json of a day does not replace what was indexed from its .jsonl while that file is there', async function () {
  const { ctx, root } = setup();
  config.set(ctx, 'conv.keepDeleted', false);
  put(root, 'general', '2026-12-15.jsonl', said('the zebra rollout') + said('the walrus migration'));
  put(root, 'general', '2026-12-15.json', '[' + said('the zebra rollout').trim() + ']');
  await build(ctx);
  for (const content of SILENT.jsonl) {
    put(root, 'general', '2026-12-15.jsonl', content);
    const r = await build(ctx);
    assert.deepStrictEqual([r.ids, r.report.removed, r.report.unreadable], [[DAY], 0, 1], content);
    assert.deepStrictEqual(await found(ctx, 'walrus migration'), [DAY], content);
  }
  fs.rmSync(path.join(root, 'general', '2026-12-15.jsonl'));
  assert.deepStrictEqual((await build(ctx)).ids, [DAY]);
  assert.strictEqual(convindex.readMeta(ctx).sources[DAY].path, path.join(root, 'general', '2026-12-15.json'));
});

test('a day indexed from its .json stays when neither file gives a message', async function () {
  const { ctx, root } = setup();
  config.set(ctx, 'conv.keepDeleted', false);
  put(root, 'general', '2026-12-15.json', '[' + said('the zebra rollout').trim() + ']');
  await build(ctx);
  put(root, 'general', '2026-12-15.json', '[]');
  for (const content of SILENT.jsonl) {
    put(root, 'general', '2026-12-15.jsonl', content);
    const r = await build(ctx);
    assert.deepStrictEqual([r.ids, r.report.removed, r.report.unreadable], [[DAY], 0, 1], content);
    assert.deepStrictEqual(await found(ctx, 'zebra rollout'), [DAY], content);
  }
});

test('a message with very many empty lines is read in no time', function () {
  const { ctx, root } = setup();
  const text = 'a' + '\n'.repeat(150000) + 'b';
  const started = Date.now();
  const messages = slackdays.parse(ctx, said(text), path.join(root, 'general', '2026-12-15.jsonl'));
  assert.ok(Date.now() - started < 2000 * slow(), 'took ' + (Date.now() - started) + ' ms');
  assert.strictEqual(messages[0].text, 'Ali: ' + text);
});

test("a speaker label in someone else's long message is not yours where the message is cut", async function () {
  const { ctx, root } = setup('Kim');
  const before = 'the steps '.padEnd(1220 - 'Assistant: Ali: '.length, 'and so on ');
  const text = before + 'User: presses the walrus button ' + 'and more '.repeat(150);
  put(root, 'general', '2026-12-15.jsonl', said(text));
  await build(ctx);
  assert.match(fs.readFileSync(convindex.chunkPath(ctx, DAY), 'utf8'), / …\\n\\nUser: presses/, 'the cut is there');
  assert.deepStrictEqual(await found(ctx, 'walrus button'), [DAY]);
  assert.deepStrictEqual((await convindex.search(ctx, 'walrus button', { limit: 5, mine: true })).hits, []);
});

test('a day read without some of its lines says so', async function () {
  const { ctx, root } = setup();
  put(root, 'general', '2026-12-15.jsonl', said('the zebra rollout') + '{"ts":"17');
  const r = await build(ctx);
  assert.deepStrictEqual(r.ids, [DAY]);
  assert.deepStrictEqual(
    r.report.warnings.filter((w) => w.app === 'slack').map((w) => [path.basename(w.path), w.error]),
    [['2026-12-15.jsonl', 'skipped 1 line(s) that could not be read']],
  );
});

test('a folder that is away for a while takes nothing out of the index, also with conv.keepDeleted off', async function () {
  const { ctx, root } = setup();
  config.set(ctx, 'conv.keepDeleted', false);
  put(root, 'general', '2026-12-15.jsonl', said('the zebra rollout'));
  put(root, 'general', '2026-12-16.jsonl', said('the walrus migration'));
  await build(ctx);
  fs.renameSync(root, root + '-away');
  const away = await build(ctx);
  assert.deepStrictEqual([away.ids.length, away.report.removed], [2, 0]);
  assert.match(away.report.errors[0].error, /cannot be read: ENOENT/);
  fs.renameSync(root + '-away', root);
  fs.rmSync(path.join(root, 'general', '2026-12-16.jsonl'));
  assert.deepStrictEqual((await build(ctx)).ids, [DAY], 'a day that was really deleted goes, as the setting says');
});

test('a forgotten day does not come back in the other format or from a folder that was moved', async function () {
  const { ctx, root } = setup();
  const text = said('the zebra rollout');
  put(root, 'general', '2026-12-15.json', '[' + text.trim() + ']');
  await build(ctx);
  convindex.forget(ctx, DAY, { confirm: true });
  put(root, 'general', '2026-12-15.jsonl', text);
  assert.deepStrictEqual((await build(ctx)).ids, []);
  fs.cpSync(root, root + '-new', { recursive: true });
  config.set(ctx, 'conv.slackDir', root + '-new');
  assert.deepStrictEqual((await build(ctx)).ids, []);
  put(root + '-new', 'general', '2026-12-16.jsonl', text);
  assert.deepStrictEqual((await build(ctx)).ids, ['slack:general:2026-12-16'], 'another day is not meant');
});

test('a channel name has one id, however the file system spells its letters', function () {
  const ids = ['NFC', 'NFD'].map(function (form) {
    const { ctx, root } = setup();
    put(root, 'yönetim'.normalize(form), '2026-12-15.jsonl', said('hello'));
    return all(ctx)[0].idHint;
  });
  assert.strictEqual(ids[0], ids[1]);
});
