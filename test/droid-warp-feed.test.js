// Droid and Warp as conversation sources, and `conv feed`, the JSON-lines view other programs read (FAB-5841).
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import cp from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import * as conversations from '../src/conversations.js';
import * as convindex from '../src/convindex.js';
import * as droid from '../src/droid.js';
import * as warp from '../src/warp.js';
import * as warpcopy from '../src/warpcopy.js';
import { makeCtx } from './helpers.js';
import { SQLITE_SKIP } from './sqlite.js';
import { LINUX_DIR, seedWarp, sql } from './warpdb.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');

const home = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kf-dwf-')));
const lines = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const say = (role, text, extra) => ({
  type: 'message',
  id: 'x',
  timestamp: '2026-12-24T10:00:00.000Z',
  message: Object.assign({ role: role, content: [{ type: 'text', text: text }] }, extra || {}),
});

function write(h, rel, text) {
  const p = path.join(h, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
}

function seedDroid(h) {
  write(
    h,
    '.factory/sessions/-home-dev-demo/d-main.jsonl',
    lines([
      { type: 'session_start', id: 'd-main', title: 'Fatura ekranı', cwd: '/home/dev/demo' },
      say('user', '<system-reminder>ctx</system-reminder>', { visibility: 'llm_only' }),
      say('user', 'Fatura ekranına süzgeç ekle'),
      say('user', 'MCP server connected', { visibility: 'user_only' }),
      {
        type: 'message',
        timestamp: '2026-12-24T10:00:05.000Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'gizli' },
            { type: 'text', text: 'Ekliyorum.' },
            { type: 'tool_use', id: 't', name: 'Edit', input: {} },
          ],
        },
      },
      { type: 'message', message: { role: 'user', content: [{ type: 'tool_result', content: 'çıktı' }] } },
      { type: 'todo_state', todos: 'x' },
    ]) + '{"type":"message","mess',
  );
  write(
    h,
    '.factory/sessions/-home-dev-demo/d-worker.jsonl',
    lines([
      { type: 'session_start', id: 'd-worker', title: 'worker', callingSessionId: 'd-main' },
      say('user', 'alt iş'),
    ]),
  );
  write(h, '.factory/sessions/-home-dev-demo/d-main.settings.json', '{"model":"x"}');
  write(h, '.factory/auth.json', '{"access_token":"never"}');
}

test('droid: reads the two sides, drops injected context and notices, ties a worker to its caller', () => {
  const h = home();
  seedDroid(h);
  const ctx = makeCtx({ home: h, configDir: path.join(h, 'cfg') });
  const srcs = conversations.discover(ctx, { apps: ['droid'] });
  assert.deepEqual(srcs.map((s) => path.basename(s.path)).sort(), ['d-main.jsonl', 'd-worker.jsonl']);
  const conv = conversations.load(
    ctx,
    srcs.find((s) => s.idHint === 'd-main'),
  );
  assert.equal(conv.id, 'droid:d-main');
  assert.equal(conv.title, 'Fatura ekranı');
  assert.equal(conv.cwd, '/home/dev/demo');
  assert.deepEqual(
    conv.messages.map((m) => [m.role, m.text, m.tools]),
    [
      ['user', 'Fatura ekranına süzgeç ekle', []],
      ['assistant', 'Ekliyorum.', ['Edit']],
    ],
  );
  const worker = conversations.load(
    ctx,
    srcs.find((s) => s.idHint === 'd-worker'),
  );
  assert.equal(worker.surface, 'subagent');
  assert.equal(worker.parentId, 'droid:d-main');
  assert.equal(conversations.discover(ctx, { apps: ['droid'], excludeSubagents: true }).length, 1);
});

test('droid: no install yields nothing; a file without a header still reads', () => {
  const h = home();
  assert.deepEqual(droid.discover({ home: h }), []);
  write(h, '.factory/sessions/s/a.jsonl', lines([say('user', 'başlıksız')]));
  assert.equal(droid.discover({ home: h })[0].title, null);
  assert.equal(droid.parse(lines([say('user', 'başlıksız')])).messages[0].text, 'başlıksız');
});

test(
  'warp: decodes tasks, falls back to prompts, and leaves the database as it was',
  { skip: SQLITE_SKIP },
  async () => {
    const h = home();
    const db = seedWarp(h);
    const hash = () => crypto.createHash('sha256').update(fs.readFileSync(db)).digest('hex');
    const before = hash();
    const ctx = makeCtx({ home: h, configDir: path.join(h, 'cfg') });
    await warpcopy.pull(ctx);
    const srcs = conversations.discover(ctx, { apps: ['warp'] });
    assert.deepEqual(srcs.map((s) => s.idHint).sort(), ['c-bad', 'c-full', 'c-half', 'c-kid', 'c-old']);
    assert.deepEqual(srcs.storeIssues, []);
    const load = (id) =>
      conversations.load(
        ctx,
        srcs.find((s) => s.idHint === id),
      );
    const full = load('c-full');
    assert.equal(full.id, 'warp:c-full');
    assert.equal(full.title, 'Slack kaynağını ekle');
    assert.equal(full.cwd, '/home/dev/demo');
    assert.equal(full.updatedAt, '2026-12-24T13:05:10.123Z');
    assert.equal(full.messages[0].ts, '2026-12-24T13:05:00.000Z');
    // No reasoning, and nothing of the child task.
    assert.deepEqual(
      full.messages.map((m) => [m.role, m.text, m.tools]),
      [
        ['user', 'Slack kaynağını da ekleyelim', []],
        ['assistant', '', ['run_shell_command']],
        ['assistant', 'Ekledim, test kaldı.', []],
      ],
    );
    assert.deepEqual(
      load('c-old').messages.map((m) => m.text),
      ['birinci', "ikinci: it's fine"],
    );
    assert.equal(load('c-old').surface, 'desktop');
    assert.equal(load('c-kid').parentId, 'warp:c-full');
    assert.equal(load('c-bad').messages[0].text, 'bozuk görev');
    // The root task is damaged: the sub-agent's words do not take its place, and a chat with nothing else is reported.
    assert.deepEqual(
      load('c-half').messages.map((m) => m.text),
      ['kök okunamadı'],
    );
    assert.match(srcs.storeWarnings[0].error, /^1 Warp conversation/);
    assert.equal(hash(), before);
    assert.deepEqual(fs.readdirSync(path.dirname(db)), ['warp.sqlite']);
  },
);

test('warp: a database of another shape is reported, not hidden', { skip: SQLITE_SKIP }, () => {
  const h = home();
  const db = path.join(h, LINUX_DIR, 'warp.sqlite');
  fs.mkdirSync(path.dirname(db), { recursive: true });
  sql(db, 'CREATE TABLE agent_conversations(id INTEGER PRIMARY KEY, other TEXT);');
  const srcs = conversations.discover(makeCtx({ home: h, configDir: path.join(h, 'cfg') }), { apps: ['warp'] });
  assert.equal(srcs.length, 0);
  assert.match(srcs.storeIssues[0].error, /unexpected Warp database layout/);
});

test('warp: a conversation is indexed and found by its own id', { skip: SQLITE_SKIP }, async () => {
  const h = home();
  seedWarp(h);
  const ctx = makeCtx({ home: h, configDir: path.join(h, 'cfg') });
  await warpcopy.pull(ctx);
  await convindex.build(ctx, { embed: false });
  const ids = convindex.catalog(ctx, {}).conversations.map((c) => c.id);
  assert.deepEqual(ids.sort(), ['warp:c-bad', 'warp:c-full', 'warp:c-half', 'warp:c-kid', 'warp:c-old']);
});

function runFeed(h, args) {
  const r = cp.spawnSync(process.execPath, [BIN, 'conv', 'feed'].concat(args), {
    encoding: 'utf8',
    env: Object.assign({}, process.env, {
      HOME: h,
      USERPROFILE: h,
      XDG_CONFIG_HOME: path.join(h, '.config'),
      XDG_DATA_HOME: path.join(h, '.local', 'share'),
      KEYFLIP_CONFIG_DIR: path.join(h, 'cfg'),
      APPDATA: path.join(h, 'AppData', 'Roaming'),
      CODEX_HOME: path.join(h, '.codex'),
      KEYFLIP_TEST_CLAUDE: 'stopped',
    }),
  });
  assert.equal(r.status, 0, r.stderr);
  return {
    rows: r.stdout.split('\n').filter(Boolean).map(JSON.parse),
    left: JSON.parse(r.stderr.trim().split('\n').pop()).feed,
  };
}

test('conv feed: typed prompts and the last answer, masked, without program runs, sub-agents and old chats', () => {
  const h = home();
  seedDroid(h);
  const claude = (id, entry, turns) =>
    write(
      h,
      '.claude/projects/-p/' + id + '.jsonl',
      lines(
        turns.map(([role, text]) => ({
          type: role,
          sessionId: id,
          entrypoint: entry,
          cwd: '/p',
          timestamp: '2026-12-24T09:00:00.000Z',
          message: { role: role, content: text },
        })),
      ),
    );
  const token = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
  claude('person', 'cli', [
    ['user', 'Slack kaynağını ekleyelim, anahtar ' + token],
    ['assistant', 'Yaptım.'],
    ['user', '<task-notification>bitti</task-notification>'],
    ['user', 'Testini sonraya bırakalım'],
    ['assistant', 'Tamam, test kaldı.'],
  ]);
  claude('robot', 'sdk-cli', [['user', 'otomatik iş']]);
  const old = claude('old', 'cli', [['user', 'eski konu']]);
  const past = new Date(Date.now() - 90 * 86400000);
  fs.utimesSync(old, past, past);

  const all = runFeed(h, []);
  assert.deepEqual(all.rows.map((r) => r.id).sort(), ['claude:local:person', 'droid:d-main']);
  assert.deepEqual(all.left, { rows: 2, scripted: 1, short: 0, unreadable: 0, left: 0 });
  const person = all.rows.find((r) => r.id === 'claude:local:person');
  assert.equal(person.userTurns, 2);
  assert.equal(person.prompts[1].text, 'Testini sonraya bırakalım');
  assert.equal(person.last.text, 'Tamam, test kaldı.');
  assert.equal(person.cwd, '/p');
  assert.ok(!JSON.stringify(all.rows).includes(token));

  const long = runFeed(h, ['--min-turns', '2']);
  assert.deepEqual(
    long.rows.map((r) => r.id),
    ['claude:local:person'],
  );
  assert.equal(long.left.short, 1);
  assert.equal(runFeed(h, ['--limit', '1']).left.left > 0, true);
  assert.equal(runFeed(h, ['--subagents', '--scripted', '--since', '365d']).rows.length, 5);
});

test('conv feed --whole: no prompt is cut and none is missing, and what is secret stays masked', () => {
  const h = home();
  const token = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
  const long = 'Bir günlük: ' + 'satır '.repeat(900) + token + ' ve en sonda menüyü düzelt';
  const texts = [long].concat(Array.from({ length: 250 }, (_, i) => 'istek ' + i));
  write(
    h,
    '.claude/projects/-p/uzun.jsonl',
    lines(
      texts.map((text) => ({
        type: 'user',
        sessionId: 'uzun',
        entrypoint: 'cli',
        cwd: '/p',
        timestamp: '2026-12-24T09:00:00.000Z',
        message: { role: 'user', content: text },
      })),
    ),
  );
  const since = ['--since', '365d'];
  const cut = runFeed(h, since).rows[0];
  assert.deepEqual([cut.whole, cut.prompts.length, cut.userTurns], [false, 200, 251]);
  assert.ok(cut.prompts[0].text.length < 2100);
  const all = runFeed(h, since.concat('--whole')).rows[0];
  assert.deepEqual([all.whole, all.prompts.length, all.userTurns], [true, 251, 251]);
  assert.ok(all.prompts[0].text.endsWith('ve en sonda menüyü düzelt'));
  assert.equal(all.prompts[51].text, 'istek 50');
  assert.ok(!JSON.stringify(all).includes(token));
});

test('conv feed --whole: every conversation that is not given is counted, by reason', async () => {
  const h = home();
  seedDroid(h);
  const claude = (id, entry, texts) =>
    write(
      h,
      '.claude/projects/-p/' + id + '.jsonl',
      lines(
        texts.map((text) => ({
          type: 'user',
          sessionId: id,
          entrypoint: entry,
          cwd: '/p',
          timestamp: '2026-12-24T09:00:00.000Z',
          message: { role: 'user', content: text },
        })),
      ),
    );
  claude('tek', 'cli', ['menüyü düzelt']);
  claude('iki', 'cli', ['menüyü düzelt', 'aramayı da ekle']);
  claude('robot', 'sdk-cli', ['otomatik iş', 'devamı']);
  claude('makine', 'cli', ['<task-notification>bitti</task-notification>']);
  claude('dev', 'cli', ['x'.repeat(200001) + ' en sonda menüyü düzelt', 'kısa istek']);
  const old = claude('eski', 'cli', ['eski konu']);
  const past = new Date(Date.now() - 90 * 86400000);
  fs.utimesSync(old, past, past);
  // A file with the name of a chat, and nothing in it that can be opened.
  fs.mkdirSync(path.join(h, '.codex/sessions/2026/12/24'), { recursive: true });
  const bad = write(h, '.codex/sessions/2026/12/24/rollout-2026-12-24T09-00-00-bozuk.jsonl.zst', 'bozuk');
  assert.ok(fs.existsSync(bad));

  const gone = claude('silinen', 'cli', ['dosyası silinen sohbet']);
  claude('unutulan', 'cli', ['unutulması istenen sohbet']);
  const ctx = makeCtx({ home: h, configDir: path.join(h, 'cfg') });
  await convindex.build(ctx, { embed: false });
  convindex.forget(ctx, 'claude:local:unutulan', { confirm: true });
  fs.rmSync(gone);

  const r = runFeed(h, ['--whole', '--min-turns', '2']);
  const { feed } = r.rows.pop();
  assert.deepEqual(feed, r.left);
  assert.deepEqual(r.rows.map((x) => [x.id, x.whole]).sort(), [
    ['claude:local:dev', false],
    ['claude:local:iki', true],
  ]);
  assert.equal(feed.rows, 2);
  // Every one but `iki` and `dev`: `tek` and the chat of Droid are short.
  assert.deepEqual([feed.short, feed.empty, feed.scripted, feed.older, feed.forgotten, feed.gone], [2, 1, 1, 1, 1, 1]);
  assert.equal(feed.unreadable, 1);
  assert.ok(feed.subagents > 0);
  const one = runFeed(h, ['--whole', '--cwd', '/baska']);
  // `tek`, `iki`, `dev`, `makine` and the chat of Droid.
  assert.equal(one.rows.pop().feed.elsewhere, 5);
  assert.deepEqual(one.rows, []);
});

test('conv feed --whole: a damaged line is counted, and its conversation is not called whole', async () => {
  const h = home();
  const ts = '2026-12-24T09:00:00.000Z';
  const said = (id, text) =>
    JSON.stringify({ type: 'user', sessionId: id, cwd: '/p', timestamp: ts, message: { role: 'user', content: text } });
  const chat = (id, ls) => write(h, '.claude/projects/-p/' + id + '.jsonl', ls.join('\n') + '\n');
  chat('tam', [said('tam', 'menüyü düzelt'), '', said('tam', 'aramayı ekle')]);
  chat('orta', [
    said('orta', 'menüyü düzelt'),
    said('orta', 'kaybolan istek').slice(0, -9),
    said('orta', 'grafik ekle'),
  ]);
  chat('yalniz', [said('yalniz', 'yarım kalan istek').slice(0, 60)]);
  write(
    h,
    '.gemini/antigravity-cli/brain/agy1/.system_generated/logs/transcript.jsonl',
    [
      JSON.stringify({ type: 'USER_INPUT', content: 'tabloyu düzelt', created_at: ts }),
      '{"type":"USER_INPUT","content":"yarım',
    ].join('\n'),
  );
  const check = (when) => {
    const { rows } = runFeed(h, ['--whole']);
    const { feed } = rows.pop();
    assert.deepEqual(
      rows.map((r) => [r.app, r.prompts.length, r.torn, r.whole]).sort(),
      [
        ['claude', 2, 0, true],
        ['claude', 2, 1, false],
        ['gemini', 1, 1, false],
      ],
      when,
    );
    assert.deepEqual([feed.rows, feed.empty, feed.torn], [3, 1, 3], when);
  };
  check('without an index');
  await convindex.build(makeCtx({ home: h, configDir: path.join(h, 'cfg') }), { embed: false });
  check('with an index');
  // Of a chat that the index says is too short, too.
  assert.equal(runFeed(h, ['--whole', '--min-turns', '2']).rows.pop().feed.torn, 3);
  const plain = runFeed(h, []);
  assert.deepEqual(plain.left, { rows: 3, scripted: 0, short: 1, unreadable: 0, left: 0 });
  assert.ok(plain.rows.every((r) => !('torn' in r)));
});

test(
  'warp: a cloud copy is listed for the local chat only when it says all that is here',
  { skip: SQLITE_SKIP },
  () => {
    const h = home();
    const db = seedWarp(h, LINUX_DIR);
    sql(
      db,
      'UPDATE agent_conversations SET conversation_data=\'{"server_conversation_token":"srv-full"}\' WHERE conversation_id=\'c-full\';',
    );
    const ctx = makeCtx({ home: h, configDir: path.join(h, 'cfg') });
    const user = (t) => ({ role: 'user', text: t });
    const answer = { role: 'assistant', text: 'cevap' };
    const copy = (id, messages, partial) =>
      write(
        h,
        'cfg/cloud-chats/warp/' + id + '.jsonl',
        lines([{ cloudChat: 1, app: 'warp', id: id, partial: !!partial }, ...messages]),
      );
    const shown = () =>
      conversations
        .discover(ctx, { apps: ['warp'] })
        .map((s) => s.sessionId)
        .sort();
    const others = ['c-bad', 'c-full', 'c-half', 'c-kid'];
    copy('srv-full', [user('başka'), answer]);
    copy('srv-only', [user('yalnız bulutta')]);
    const old = [user('birinci'), answer, user("ikinci:  it's fine"), answer];
    copy('srv-old', old);
    // c-full has both sides here; c-old has the prompts only, and its copy the answers too.
    assert.deepEqual(shown(), others.concat('srv-old', 'srv-only'));
    copy('srv-old', old, true);
    assert.deepEqual(shown(), others.concat('c-old', 'srv-only'));
    // A prompt was typed here after the copy was made; the same words said once do not stand for twice.
    copy('srv-old', old.slice(0, 2));
    assert.deepEqual(shown(), others.concat('c-old', 'srv-only'));
    copy('srv-old', [old[2], old[0]]);
    assert.deepEqual(shown(), others.concat('c-old', 'srv-only'));

    // A sub-agent's task that cannot be read does not make the older copy the better one.
    sql(db, "INSERT INTO agent_tasks VALUES(9,'c-full','child-9',X'2AFF01','2026-12-24 13:05:10');");
    assert.deepEqual(shown(), others.concat('c-old', 'srv-only'));
    const words = conversations.load(ctx, {
      kind: 'warp-chat',
      path: db,
      subId: 'c-full',
      sessionId: 'c-full',
    }).messages;
    copy('srv-full', words.slice(0, 1));
    assert.deepEqual(shown(), others.concat('c-old', 'srv-only'));
    copy(
      'srv-full',
      words.concat(answer).map((m) => ({ role: m.role, text: m.text })),
    );
    assert.deepEqual(shown(), ['c-bad', 'c-half', 'c-kid', 'c-old', 'srv-full', 'srv-only']);
  },
);

test('warp: a forgotten chat does not come back as its cloud copy', { skip: SQLITE_SKIP }, async () => {
  const h = home();
  seedWarp(h, LINUX_DIR);
  const ctx = makeCtx({ home: h, configDir: path.join(h, 'cfg') });
  await convindex.build(ctx, { embed: false });
  convindex.forget(ctx, 'warp:c-old', { confirm: true });
  write(
    h,
    'cfg/cloud-chats/warp/srv-old.jsonl',
    lines([
      { cloudChat: 1, app: 'warp', id: 'srv-old', partial: false },
      { role: 'user', text: 'birinci' },
      { role: 'user', text: "ikinci: it's fine" },
      { role: 'assistant', text: 'cevap' },
    ]),
  );
  assert.ok(conversations.discover(ctx, { apps: ['warp'] }).some((s) => s.sessionId === 'srv-old'));
  const gone = (ids) => assert.ok(ids.length && !ids.some((id) => /old/.test(id)), ids.join());
  gone(runFeed(h, ['--app', 'warp']).rows.map((r) => r.id));
  gone(convindex.catalog(ctx, { apps: ['warp'], refresh: true }).conversations.map((c) => c.id));
  await convindex.build(ctx, { embed: false });
  gone(convindex.catalog(ctx, { apps: ['warp'] }).conversations.map((c) => c.id));
});

test('warp: a chat forgotten as its cloud copy does not come back as the one here', { skip: SQLITE_SKIP }, async () => {
  const h = home();
  const db = seedWarp(h, LINUX_DIR);
  const ctx = makeCtx({ home: h, configDir: path.join(h, 'cfg') });
  write(
    h,
    'cfg/cloud-chats/warp/srv-old.jsonl',
    lines([
      { cloudChat: 1, app: 'warp', id: 'srv-old', partial: false },
      { role: 'user', text: 'birinci' },
      { role: 'user', text: "ikinci: it's fine" },
      { role: 'assistant', text: 'cevap' },
    ]),
  );
  await convindex.build(ctx, { embed: false });
  convindex.forget(ctx, 'warp:srv-old', { confirm: true });
  // A new prompt here, which the copy does not hold, so the chat here is the one that is listed again.
  sql(db, "UPDATE ai_queries SET input=replace(input,'birinci','bambaşka') WHERE conversation_id='c-old';");
  assert.ok(conversations.discover(ctx, { apps: ['warp'] }).some((s) => s.sessionId === 'c-old'));
  await convindex.build(ctx, { embed: false });
  const ids = convindex.catalog(ctx, { apps: ['warp'] }).conversations.map((c) => c.id);
  assert.ok(ids.includes('warp:c-full') && !ids.some((id) => /old/.test(id)), ids.join());
  assert.ok(!runFeed(h, ['--app', 'warp']).rows.some((r) => /old/.test(r.id)));
});

test('droid: a forgotten session does not come back from the other place', async () => {
  const copy = (h) =>
    write(
      h,
      'cfg/cloud-chats/droid/d-main.jsonl',
      lines([
        { cloudChat: 1, app: 'droid', id: 'd-main', partial: false },
        { role: 'user', text: 'Fatura ekranına süzgeç ekle' },
      ]),
    );
  const forgetThen = async (first, then) => {
    const h = home();
    const ctx = makeCtx({ home: h, configDir: path.join(h, 'cfg') });
    first(h);
    await convindex.build(ctx, { embed: false });
    convindex.forget(ctx, 'droid:d-main', { confirm: true });
    then(h);
    assert.ok(conversations.discover(ctx, { apps: ['droid'] }).some((s) => s.sessionId === 'd-main'));
    await convindex.build(ctx, { embed: false });
    const ids = convindex.catalog(ctx, { apps: ['droid'] }).conversations.map((c) => c.id);
    assert.ok(!ids.some((id) => /d-main/.test(id)), ids.join());
    assert.deepEqual(runFeed(h, ['--app', 'droid']).rows, []);
  };
  await forgetThen(copy, seedDroid);
  await forgetThen(seedDroid, (h) => {
    fs.rmSync(path.join(h, '.factory'), { recursive: true });
    copy(h);
  });
});

test('warp: a chat here that cannot be read hides no cloud copy of another', { skip: SQLITE_SKIP }, async () => {
  const h = home();
  seedWarp(h);
  const ctx = makeCtx({ home: h, configDir: path.join(h, 'cfg') });
  await warpcopy.pull(ctx);
  ['srv-old', 'srv-only'].forEach((id) =>
    write(
      h,
      'cfg/cloud-chats/warp/' + id + '.jsonl',
      lines([
        { cloudChat: 1, app: 'warp', id: id, partial: false },
        { role: 'user', text: 'birinci' },
        { role: 'user', text: "ikinci: it's fine" },
      ]),
    ),
  );
  const ids = () => conversations.discover(ctx, { apps: ['warp'] }).map((s) => s.sessionId);
  assert.ok(ids().includes('srv-old') && ids().includes('srv-only'));
  const file = warp.chatFile(warp.containerStores(ctx)[0].chats, 'c-old');
  fs.appendFileSync(file, '{"role":');
  // Nobody knows what the one here says, so the copy does not take its place.
  assert.ok(ids().includes('c-old') && !ids().includes('srv-old'), ids().join());
  assert.ok(ids().includes('srv-only'), ids().join());
});

test('warp: the index follows a chat to its copy and holds it once', { skip: SQLITE_SKIP }, async () => {
  const h = home();
  const ctx = makeCtx({ home: h, configDir: path.join(h, 'cfg') });
  const rows = () =>
    convindex
      .catalog(ctx, { apps: ['warp'] })
      .conversations.map((c) => c.id)
      .sort();
  seedWarp(h, LINUX_DIR);
  await convindex.build(ctx, { embed: false });
  assert.ok(rows().includes('warp:c-old'));
  // The cloud copy stands in for the prompts here, so the old row goes with them.
  const copy = path.join(h, 'cfg/cloud-chats/warp/srv-old.jsonl');
  write(
    h,
    'cfg/cloud-chats/warp/srv-old.jsonl',
    lines([
      { cloudChat: 1, app: 'warp', id: 'srv-old', partial: false },
      { role: 'user', text: 'birinci' },
      { role: 'user', text: "ikinci: it's fine" },
      { role: 'assistant', text: 'cevap' },
    ]),
  );
  await convindex.build(ctx, { embed: false });
  assert.deepEqual(
    rows().filter((id) => /old/.test(id)),
    ['warp:srv-old'],
  );
  assert.ok(fs.existsSync(copy));

  // The same chat, unchanged, is now read from keyflip's copy of the Mac's file.
  fs.rmSync(copy);
  fs.rmSync(path.join(h, LINUX_DIR), { recursive: true });
  seedWarp(h);
  await warpcopy.pull(ctx);
  const report = await convindex.build(ctx, { embed: false });
  const row = convindex.catalog(ctx, { apps: ['warp'] }).conversations.find((c) => c.id === 'warp:c-full');
  assert.match(row.path, /warp-local/);
  assert.equal(report.coverage ? report.coverage.notReached : 0, 0);
});

test('conv feed: a forgotten conversation stays out', async () => {
  const h = home();
  seedDroid(h);
  const ctx = makeCtx({ home: h, configDir: path.join(h, 'cfg') });
  await convindex.build(ctx, { embed: false });
  convindex.forget(ctx, 'droid:d-main', { confirm: true });
  assert.deepEqual(runFeed(h, []).rows, []);
});
