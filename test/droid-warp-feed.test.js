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
import { makeCtx } from './helpers.js';
import { SQLITE_SKIP } from './sqlite.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
const WARP_DIR = 'Library/Group Containers/2BBY89MBSN.dev.warp/Library/Application Support/dev.warp.Warp-Stable';
// `Task` messages written by Google's protobuf library from Warp's own task.proto: a root task (a prompt with its
// directory, reasoning, a shell call, an answer) and a child task of a sub-agent.
const ROOT_TASK =
  'CgZyb290LTESF1NsYWNrIGtheW5hxJ/EsW7EsSBla2xlKksKAm0xEjUKH1NsYWNrIGtheW5hxJ/EsW7EsSBkYSBla2xleWVsaW0SEgoQCg4vaG9tZS9kZXYvZGVtb1oGcm9vdC0xcgYI/LC02QYqIAoCbTJyBgj9sLTZBnoSChBnaXpsaSBkw7zFn8O8bmNlKhgKAm0zIgoKAmMxEgQKAmxzcgYI/rC02QYqJQoCbTQaFwoVRWtsZWRpbSwgdGVzdCBrYWxkxLEucgYIhbG02QY=';
const CHILD_TASK = 'CgdjaGlsZC0xEgdhbHQgacWfGggKBnJvb3QtMSoaCgJtNRIUChJhbHQgYWphbsSxbiBpc3RlbWk=';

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

function seedWarp(h) {
  const db = path.join(h, WARP_DIR, 'warp.sqlite');
  fs.mkdirSync(path.dirname(db), { recursive: true });
  const q = (o) => "'" + JSON.stringify(o).replace(/'/g, "''") + "'";
  const blob = (b64) => "X'" + Buffer.from(b64, 'base64').toString('hex') + "'";
  const at = "'2026-12-24 13:05:10.123456'";
  const sql = [
    'CREATE TABLE agent_conversations(id INTEGER PRIMARY KEY NOT NULL, conversation_id TEXT NOT NULL, conversation_data TEXT NOT NULL, last_modified_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP);',
    'CREATE TABLE agent_tasks(id INTEGER PRIMARY KEY NOT NULL, conversation_id TEXT NOT NULL, task_id TEXT NOT NULL, task BLOB NOT NULL, last_modified_at TIMESTAMP NOT NULL);',
    'CREATE TABLE ai_queries(id INTEGER PRIMARY KEY NOT NULL, exchange_id TEXT NOT NULL, conversation_id TEXT NOT NULL, start_ts DATETIME NOT NULL, input TEXT NOT NULL, working_directory TEXT, output_status TEXT NOT NULL);',
    'CREATE TABLE users(id INTEGER PRIMARY KEY, token TEXT);',
    `INSERT INTO agent_conversations VALUES(1,'c-full',${q({ server_conversation_token: 'srv-full' })},${at}),(2,'c-old',${q({ parent_conversation_id: null, server_conversation_token: 'srv-old' })},${at}),(3,'c-kid',${q({ parent_conversation_id: 'c-full' })},${at}),(4,'c-bad','{}',${at}),(5,'c-empty','{}',${at}),(6,'c-kids','{}',${at}),(7,'c-half','{}',${at});`,
    'ALTER TABLE agent_conversations ADD COLUMN summary TEXT;',
    `INSERT INTO agent_tasks VALUES(1,'c-full','root-1',${blob(ROOT_TASK)},${at}),(2,'c-full','child-1',${blob(CHILD_TASK)},${at}),(3,'c-bad','b',X'2AFF01',${at}),(4,'c-kids','b',X'2AFF01',${at}),(5,'c-kids','child-1',${blob(CHILD_TASK)},${at}),(6,'c-half','b',X'2AFF01',${at}),(7,'c-half','child-1',${blob(CHILD_TASK)},${at});`,
    `INSERT INTO ai_queries VALUES(1,'e2','c-old','2026-12-24 12:00:02',${q([{ Query: { text: "ikinci: it's fine", context: [] } }])},'/w',${q('Completed')}),(2,'e1','c-old','2026-12-24 12:00:01',${q([{ Query: { text: 'birinci' } }])},'/w','x'),(3,'e3','c-kid','2026-12-24 12:00:03',${q([{ Query: { text: 'çocuk' } }])},NULL,'x'),(4,'e4','c-bad','2026-12-24 12:00:04',${q([{ Query: { text: 'bozuk görev' } }])},NULL,'x'),(5,'e5','c-half','2026-12-24 12:00:05',${q([{ Query: { text: 'kök okunamadı' } }])},NULL,'x');`,
  ].join('\n');
  cp.execFileSync('sqlite3', [db], { input: sql });
  return db;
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

test('warp: decodes tasks, falls back to prompts, and leaves the database as it was', { skip: SQLITE_SKIP }, () => {
  const h = home();
  const db = seedWarp(h);
  const hash = () => crypto.createHash('sha256').update(fs.readFileSync(db)).digest('hex');
  const before = hash();
  const ctx = makeCtx({ home: h, configDir: path.join(h, 'cfg') });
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
});

test('warp: a database of another shape is reported, not hidden', { skip: SQLITE_SKIP }, () => {
  const h = home();
  const db = path.join(h, WARP_DIR, 'warp.sqlite');
  fs.mkdirSync(path.dirname(db), { recursive: true });
  cp.execFileSync('sqlite3', [db, 'CREATE TABLE agent_conversations(id INTEGER PRIMARY KEY, other TEXT);']);
  const srcs = conversations.discover(makeCtx({ home: h, configDir: path.join(h, 'cfg') }), { apps: ['warp'] });
  assert.equal(srcs.length, 0);
  assert.match(srcs.storeIssues[0].error, /unexpected Warp database layout/);
});

test('warp: a conversation is indexed and found by its own id', { skip: SQLITE_SKIP }, async () => {
  const h = home();
  seedWarp(h);
  const ctx = makeCtx({ home: h, configDir: path.join(h, 'cfg') });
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

test(
  'warp: a cloud copy is listed for the local chat only when it says all that is here',
  { skip: SQLITE_SKIP },
  () => {
    const h = home();
    const db = seedWarp(h);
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
    cp.execFileSync('sqlite3', [db], {
      input: "INSERT INTO agent_tasks VALUES(9,'c-full','child-9',X'2AFF01','2026-12-24 13:05:10');",
    });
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
  seedWarp(h);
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

test('conv feed: a forgotten conversation stays out', async () => {
  const h = home();
  seedDroid(h);
  const ctx = makeCtx({ home: h, configDir: path.join(h, 'cfg') });
  await convindex.build(ctx, { embed: false });
  convindex.forget(ctx, 'droid:d-main', { confirm: true });
  assert.deepEqual(runFeed(h, []).rows, []);
});
