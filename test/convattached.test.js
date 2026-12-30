// What people attach in the other apps stays with the conversation (FAB-3638): the label in its text, the bytes in the
// image store, read once more after the app deleted its own copy. Temp homes only.
import { test } from 'node:test';
import assert from 'node:assert';
import cp from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as config from '../src/config.js';
import * as conversations from '../src/conversations.js';
import * as convindex from '../src/convindex.js';
import * as convverify from '../src/convverify.js';
import * as images from '../src/convimages.js';

const png = (tail) =>
  Buffer.concat([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ', 'base64'), Buffer.from(tail)]);
const pdf = (tail) => Buffer.from('%PDF-1.4 ' + tail);
const dataUrl = (type, buf) => 'data:' + type + ';base64,' + buf.toString('base64');
const jsonl = (rows) => rows.map((r) => JSON.stringify(r) + '\n').join('');
const SQLITE_SKIP = cp.spawnSync('sqlite3', ['-version']).status === 0 ? false : 'sqlite3 CLI not installed';
const q = (v) => (v == null ? 'NULL' : "'" + String(v).replace(/'/g, "''") + "'");

function put(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function sqlite(file, statements) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  cp.execFileSync('sqlite3', [file], { input: statements.join('\n') + '\n', maxBuffer: 1 << 28 });
}

const only = (ctx, app) => conversations.discover(ctx, { apps: [app] }).filter((s) => s.app === app);
const stored = (ctx, buf) => images.storeFind(images.storeDir(ctx.configDir), images.sha256(buf));

// Index it, then ask for the bytes with the app's own files gone.
async function keeps(ctx, bufs) {
  const r = await convindex.build(ctx, { embed: false });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.errors, []);
  bufs.forEach((b) => assert.deepStrictEqual(fs.readFileSync(stored(ctx, b)), b));
  const again = await convindex.build(ctx, { embed: false });
  assert.strictEqual(again.changed, 0, 'a second run finds nothing new');
}

test('Droid: a pasted picture, alone and with words', async function () {
  const ctx = makeCtx();
  const a = png('droid-a');
  const b = png('droid-b');
  const image = (buf) => ({
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: buf.toString('base64') },
  });
  put(
    path.join(ctx.home, '.factory', 'sessions', '-work', 'd1.jsonl'),
    jsonl([
      { type: 'session_start', id: 'd1', title: 'Droid', cwd: '/work' },
      { type: 'message', id: 'm1', message: { role: 'user', content: [{ type: 'text', text: 'look' }, image(a)] } },
      { type: 'message', id: 'm2', message: { role: 'user', content: [image(b)] } },
    ]),
  );
  const c = conversations.load(ctx, only(ctx, 'droid')[0], {});
  assert.match(c.messages[0].text, /^look\n\[image: image\/png, 1x1, /);
  assert.match(c.messages[1].text, /^\[image: image\/png/);
  await keeps(ctx, [a, b]);
});

test('opencode: pasted files from the database, big and small', { skip: SQLITE_SKIP }, async function () {
  const ctx = makeCtx();
  ctx.env = {};
  const big = png(crypto.randomBytes(90000).toString('hex'));
  const doc = pdf('opencode');
  const part = (id, mid, data) =>
    `INSERT INTO part VALUES(${q(id)},${q(mid)},'s1',1761000000000,0,${q(JSON.stringify(data))});`;
  sqlite(path.join(ctx.home, '.local', 'share', 'opencode', 'opencode.db'), [
    'CREATE TABLE session(id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, slug TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);',
    'CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);',
    'CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);',
    "INSERT INTO session VALUES('s1','p',NULL,'s','/work','Files',1761000000000,1761000000000);",
    "INSERT INTO message VALUES('m1','s1',1761000000000,0,'{\"role\":\"user\"}');",
    "INSERT INTO message VALUES('m2','s1',1761000001000,0,'{\"role\":\"user\"}');",
    part('p1', 'm1', { type: 'text', text: 'compare with @src/a.ts' }),
    part('p2', 'm1', { type: 'file', mime: 'image/png', filename: 'shot.png', url: dataUrl('image/png', big) }),
    part('p3', 'm1', { type: 'file', mime: 'text/plain', filename: 'src/a.ts', url: 'file:///work/src/a.ts' }),
    part('p4', 'm1', { type: 'file', mime: 'application/x-directory', filename: 'src', url: 'file:///work/src' }),
    part('p5', 'm2', {
      type: 'file',
      mime: 'application/pdf',
      filename: 'offer.pdf',
      url: dataUrl('application/pdf', doc),
    }),
  ]);
  const c = conversations.load(ctx, only(ctx, 'opencode')[0], {});
  assert.strictEqual(c.messages.length, 2);
  assert.match(
    c.messages[0].text,
    /^compare with @src\/a\.ts\n\[image: image\/png, 1x1, 176 KB, shot\.png, #[0-9a-f]{16}\]$/,
  );
  assert.match(c.messages[1].text, /^\[file: application\/pdf, 17 B, offer\.pdf, #/);
  await keeps(ctx, [big, doc]);
});

test(
  'Cursor: bytes in the bubble, a copy in its own folder, never a file from elsewhere',
  { skip: SQLITE_SKIP },
  async function () {
    const ctx = makeCtx({ platform: 'linux' });
    ctx.env = {};
    const user = path.join(ctx.home, '.config', 'Cursor', 'User');
    const inline = png('cursor-inline');
    const copy = png('cursor-copy');
    const secret = png('not-cursors');
    const copyFile = put(path.join(user, 'workspaceStorage', 'w1', 'images', 'image-1.png'), copy);
    const elsewhere = put(path.join(ctx.home, 'private', 'elsewhere.png'), secret);
    const link = path.join(user, 'workspaceStorage', 'w1', 'images', 'link.png');
    fs.symlinkSync(elsewhere, link);
    const row = (k, o) => `INSERT INTO cursorDiskKV VALUES(${q(k)},${q(JSON.stringify(o))});`;
    sqlite(path.join(user, 'globalStorage', 'state.vscdb'), [
      'CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);',
      row('composerData:C1', {
        _v: 3,
        composerId: 'C1',
        fullConversationHeadersOnly: [
          { bubbleId: 'b1', type: 1 },
          { bubbleId: 'b2', type: 1 },
        ],
      }),
      row('bubbleId:C1:b1', {
        type: 1,
        text: 'see these',
        images: [{ data: Object.assign({}, [...inline]) }, { path: copyFile }],
      }),
      row('bubbleId:C1:b2', { type: 1, text: '', context: { selectedImages: [{ path: elsewhere }, { path: link }] } }),
    ]);
    const c = conversations.load(ctx, only(ctx, 'cursor')[0], {});
    assert.strictEqual((c.messages[0].text.match(/\[image: /g) || []).length, 2);
    assert.strictEqual(
      c.messages[1].text,
      '[image: image/png, elsewhere.png, not embedded]\n[image: image/png, link.png, not embedded]',
    );
    await keeps(ctx, [inline, copy]);
    assert.strictEqual(stored(ctx, secret), null);
  },
);

test('Copilot CLI: a pasted picture, one saved in the session folder, a named file', async function () {
  const ctx = makeCtx();
  const blob = png('copilot-blob');
  const saved = png('copilot-saved');
  const asset = png('copilot-asset');
  const dir = path.join(ctx.home, '.copilot', 'session-state', 'cp1');
  const file = put(path.join(dir, 'files', 'paste-1.png'), saved);
  put(
    path.join(dir, 'events.jsonl'),
    jsonl([
      { type: 'session.start', data: { sessionId: 'cp1', cwd: '/work' }, timestamp: '2026-12-01T10:00:00Z' },
      {
        type: 'user.message',
        timestamp: '2026-12-01T10:00:01Z',
        data: {
          content: 'what is wrong in notes.md',
          attachments: [
            { type: 'blob', data: blob.toString('base64'), mimeType: 'image/png', displayName: 'clip.png' },
            { type: 'file', path: file },
            { type: 'blob', assetId: 'sha256:1', mimeType: 'image/png' },
            { type: 'file', path: '/work/notes.md', displayName: 'notes.md' },
            { type: 'file', path: '/work/plan.pdf' },
            { type: 'directory', path: '/work' },
          ],
        },
      },
      {
        type: 'session.binary_asset',
        data: { assetId: 'sha256:1', type: 'image', mimeType: 'image/png', data: asset.toString('base64') },
      },
    ]),
  );
  const c = conversations.load(ctx, only(ctx, 'copilot')[0], {});
  const labels = c.messages[0].text.split('\n').slice(1);
  assert.strictEqual(labels.length, 4);
  assert.match(labels[0], /clip\.png, #/);
  assert.match(labels[1], /paste-1\.png, #/);
  assert.strictEqual(labels[3], '[file: application/pdf, plan.pdf, not embedded]');
  await keeps(ctx, [blob, saved, asset]);
});

test('VS Code chat: a pasted picture and an attached file, not the file that was only open', async function () {
  const ctx = makeCtx();
  ctx.env = {};
  const user = path.join(ctx.home, '.config', 'Code', 'User');
  ctx.vscodeUserDir = user;
  const shot = png('vscode');
  const old = png('vscode-old');
  const code = 'const pasted = 1;\n';
  put(
    path.join(user, 'workspaceStorage', 'w1', 'chatSessions', 'v1.jsonl'),
    JSON.stringify({
      sessionId: 'v1',
      creationDate: 1761000000000,
      requests: [
        {
          message: { text: 'explain' },
          timestamp: 1761000000000,
          variableData: {
            variables: [
              {
                kind: 'image',
                name: 'Pasted Image',
                mimeType: 'image/png',
                value: { $base64: shot.toString('base64') },
              },
              { kind: 'image', name: 'Old', mimeType: 'image/png', value: Object.assign({}, [...old]) },
              { kind: 'paste', name: 'snippet', fileName: 'a.ts', code: code },
              { kind: 'file', name: 'spec.pdf', value: { $mid: 1, scheme: 'file', path: '/work/spec.pdf' } },
              { kind: 'implicit', name: 'open.ts', value: { path: '/work/open.ts' } },
            ],
          },
          response: [{ value: 'It is a dot.' }],
        },
      ],
    }),
  );
  const src = only(ctx, 'vscode-chat')[0];
  const c = conversations.load(ctx, src, {});
  assert.match(
    c.messages[0].text,
    /^explain\n\[image: image\/png, 1x1, \d+ B, Pasted Image, #[0-9a-f]{16}\]\n\[image: .* Old, #.*\]\n\[file: application\/pdf, spec\.pdf, not embedded\]\n\[file: text\/plain, 18 B, a\.ts, #[0-9a-f]{16}\]$/,
  );
  await keeps(ctx, [shot, old, Buffer.from(code)]);
});

test('Slack day: a file that was exported beside the day is kept, one that was not is named', async function () {
  const ctx = makeCtx();
  const root = path.join(ctx.home, 'slack');
  const doc = pdf('slack');
  put(path.join(root, '__uploads', 'F1', 'offer.pdf'), doc);
  const ts = Date.parse('2026-12-15T12:00:00Z') / 1000;
  const files = [
    { id: 'F1', name: 'offer.pdf', mimetype: 'application/pdf', url_private: 'https://files.slack.test/F1' },
    { id: 'F2', name: '../../../private/x.png', mimetype: 'image/png' },
    { id: 'F3', mode: 'tombstone', name: 'gone.png' },
  ];
  put(path.join(ctx.home, 'private', 'x.png'), png('slack-outside'));
  put(
    path.join(root, 'general', '2026-12-15.json'),
    JSON.stringify([{ ts: String(ts), user: 'U1', subtype: 'file_share', text: '', files: files }]),
  );
  config.set(ctx, 'conv.slackDir', root);
  const c = conversations.load(ctx, only(ctx, 'slack')[0], {});
  assert.match(
    c.messages[0].text,
    /^U1: \[file: application\/pdf, 14 B, offer\.pdf, #[0-9a-f]{16}\]\n\[image: image\/png, x\.png, not embedded\]$/,
  );
  await keeps(ctx, [doc]);
  assert.strictEqual(stored(ctx, png('slack-outside')), null);
});

test('Codex: an archived session stays the same conversation, and a copy in both folders is one', async function () {
  const ctx = makeCtx();
  const id = '01999999-aaaa-7bbb-8ccc-0123456789ab';
  const name = 'rollout-2026-12-01T10-00-00-' + id + '.jsonl';
  const live = path.join(ctx.home, '.codex', 'sessions', '2026', '12', '01', name);
  const archived = path.join(ctx.home, '.codex', 'archived_sessions', name);
  put(
    live,
    jsonl([
      { type: 'session_meta', timestamp: '2026-12-01T10:00:00Z', payload: { id: id, cwd: '/work' } },
      {
        type: 'response_item',
        timestamp: '2026-12-01T10:00:01Z',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'a question before archiving' }],
        },
      },
    ]),
  );
  const first = await convindex.build(ctx, { embed: false });
  assert.strictEqual(first.changed, 1);
  fs.mkdirSync(path.dirname(archived), { recursive: true });
  fs.copyFileSync(live, archived);
  assert.strictEqual(only(ctx, 'codex').length, 1);
  assert.strictEqual(only(ctx, 'codex')[0].path, live);
  fs.rmSync(live);
  const second = await convindex.build(ctx, { embed: false });
  assert.strictEqual(second.duplicates, 0);
  assert.strictEqual(second.removed, 0);
  assert.strictEqual(second.stats.sources, 1);
  assert.strictEqual(only(ctx, 'codex')[0].path, archived);
  const hit = await convindex.search(ctx, 'question before archiving', {});
  assert.strictEqual(hit.hits.length, 1);
});

test('conv index --force-images reads an old row of these apps once more', async function () {
  const ctx = makeCtx();
  const blob = png('later');
  const file = path.join(ctx.home, '.copilot', 'session-state', 'cp2', 'events.jsonl');
  const at = { type: 'blob', data: blob.toString('base64'), mimeType: 'image/png', displayName: 'clip.png' };
  put(
    file,
    jsonl([
      { type: 'session.start', data: { sessionId: 'cp2' } },
      { type: 'user.message', data: { content: 'hello there', attachments: [at] } },
    ]),
  );
  await convindex.build(ctx, { embed: false });
  const metaFile = path.join(ctx.configDir, 'conv-index', 'meta.json');
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  Object.values(meta.sources).forEach((r) => (r.imageScheme = 3));
  fs.writeFileSync(metaFile, JSON.stringify(meta));
  fs.rmSync(images.storeDir(ctx.configDir), { recursive: true });
  await convindex.build(ctx, { embed: false });
  assert.strictEqual(stored(ctx, blob), null, 'an unchanged row keeps the fast path without the flag');
  await convindex.build(ctx, { embed: false, forceImages: true });
  assert.deepStrictEqual(fs.readFileSync(stored(ctx, blob)), blob);
});

// ---- what the reading of 30 December found ------------------------------------------------------------------------

function vscodeChat(ctx, where, variables, more) {
  const user = path.join(ctx.home, '.config', 'Code', 'User');
  ctx.env = {};
  ctx.vscodeUserDir = user;
  const request = { message: { text: 'explain' }, timestamp: 1761000000000, variableData: { variables: variables } };
  put(path.join(user, where), JSON.stringify(Object.assign({ sessionId: 'v2', requests: [request] }, more)));
  return user;
}

test('VS Code chat: a picture that lies beside the sessions, for a chat of a folder and one without a folder', async function () {
  for (const where of ['workspaceStorage/w1/chatSessions/v2.jsonl', 'globalStorage/emptyWindowChatSessions/v2.jsonl']) {
    const ctx = makeCtx();
    const shot = png('beside ' + where);
    const file = path.join(
      ctx.home,
      '.config',
      'Code',
      'User',
      'workspaceStorage',
      'vscode-chat-images',
      'image-1.png',
    );
    const outside = path.join(ctx.home, '.config', 'Code', 'secret.png');
    vscodeChat(ctx, where, [
      { kind: 'image', name: 'Pasted', mimeType: 'image/png', value: { $mid: 1, scheme: 'file', path: file } },
      { kind: 'image', name: 'Other', mimeType: 'image/png', value: { $mid: 1, scheme: 'file', path: outside } },
    ]);
    put(file, shot);
    put(outside, png('outside'));
    const c = conversations.load(ctx, only(ctx, 'vscode-chat')[0], {});
    assert.match(
      c.messages[0].text,
      /\[image: image\/png, 1x1, \d+ B, Pasted, #[0-9a-f]{16}\]\n\[image: .*Other, not embedded\]$/,
    );
    await keeps(ctx, [shot]);
    assert.strictEqual(stored(ctx, png('outside')), null, 'nothing from outside the two folders');
  }
});

test('VS Code chat: every other kind of attachment leaves its name or its text', async function () {
  const ctx = makeCtx();
  vscodeChat(ctx, 'workspaceStorage/w1/chatSessions/v2.jsonl', [
    { kind: 'directory', name: 'src', value: { path: '/work/src' } },
    { kind: 'symbol', name: 'parseLine', value: { uri: { path: '/work/a.ts' }, range: {} } },
    { kind: 'diagnostic', name: 'Unused variable', filterSeverity: 8 },
    { kind: 'terminalCommand', name: 'npm test', command: 'npm test', output: '3 failed' },
    { kind: 'tool', name: 'runTests' },
    { kind: 'implicit', name: 'open.ts', value: { path: '/work/open.ts' } },
  ]);
  const text = conversations.load(ctx, only(ctx, 'vscode-chat')[0], {}).messages[0].text;
  assert.deepStrictEqual(
    text.split('\n').map((l) => l.replace(/#[0-9a-f]{16}/, '#')),
    [
      'explain',
      '[file: application/octet-stream, src, not embedded]',
      '[file: application/octet-stream, parseLine, not embedded]',
      '[file: application/octet-stream, Unused variable, not embedded]',
      '[file: text/plain, 8 B, npm test, #]',
    ],
  );
  await keeps(ctx, [Buffer.from('3 failed')]);
});

test('Kiro IDE: a picture does not take the other attachments of its message with it', async function () {
  const shot = png('kiro');
  const doc = pdf('kiro '.repeat(20));
  const payload = {
    type: 'user',
    content: 'both of them',
    images: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: shot.toString('base64') } }],
    attachments: [
      { name: 'offer.pdf', data: doc.toString('base64') },
      { name: 'plan.docx', path: '/work/plan.docx' },
    ],
  };
  const ctx = makeCtx();
  const file = path.join(ctx.home, '.kiro', 'sessions', 'w1', 'sess_1', 'messages.jsonl');
  put(file, jsonl([{ payload: payload, timestamp: '2026-12-01T10:00:00Z' }]));
  const src = only(ctx, 'kiro')[0];
  assert.deepStrictEqual(
    conversations.load(ctx, src, {}).messages[0].images.map((d) => [d.mediaType, d.name, d.hash]),
    [
      ['image/png', undefined, images.sha256(shot)],
      ['application/pdf', 'offer.pdf', images.sha256(doc)],
      ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'plan.docx', undefined],
    ],
  );
  await keeps(ctx, [shot, doc]);
  assert.strictEqual(images.fileMayHaveImages(file), true);
});

test('bytes without a type: base64, plain text and a data address that is not base64', function () {
  const doc = pdf('x'.repeat(80));
  const of = (r) => images.attached([r]).map((d) => [d.mediaType, d.hash])[0];
  assert.deepStrictEqual(of({ data: doc.toString('base64') }), ['application/pdf', images.sha256(doc)]);
  assert.deepStrictEqual(of({ name: 'n.txt', data: 'a short note, with words' }), [
    'text/plain',
    images.sha256(Buffer.from('a short note, with words')),
  ]);
  assert.deepStrictEqual(of({ name: 'w.txt', data: 'word' }), ['text/plain', images.sha256(Buffer.from('word'))]);
  assert.deepStrictEqual(of({ url: 'data:text/csv,a%2Cb%0A\u011f%' }), [
    'text/csv',
    images.sha256(Buffer.from('a,b\n\u011f%')),
  ]);
});

test('--force-images sees pasted text, flags without a kind, and what stands only in the -wal file', function () {
  const dir = makeCtx().home;
  const seen = (name, text) => images.fileMayHaveImages(put(path.join(dir, name), text));
  assert.strictEqual(seen('a.jsonl', '{"kind":"paste","code":"x"}'), true);
  assert.strictEqual(seen('b.jsonl', '{"isImage": true,"value":{}}'), true);
  assert.strictEqual(seen('c.jsonl', '{"text":"no kind of attachment"}'), false);
  put(path.join(dir, 'd.db-wal'), 'x{"images":[{"path":"/a.png"}]}');
  const probe = images.makeImageProbe();
  assert.strictEqual(probe(put(path.join(dir, 'd.db'), 'SQLite format 3')), true);
  put(path.join(dir, 'e.db'), 'SQLite format 3');
  assert.strictEqual(probe(path.join(dir, 'e.db')), false);
  put(path.join(dir, 'e.db-wal'), '{"kind":"image"}');
  assert.strictEqual(probe(path.join(dir, 'e.db')), true, 'a new -wal is another version of the database');
});

test('a message over the length limit still names what was attached, and verify agrees', async function () {
  const ctx = makeCtx();
  const blob = png('long');
  const at = { type: 'blob', data: blob.toString('base64'), mimeType: 'image/png', displayName: 'clip.png' };
  put(
    path.join(ctx.home, '.copilot', 'session-state', 'cp3', 'events.jsonl'),
    jsonl([
      { type: 'session.start', data: { sessionId: 'cp3' } },
      { type: 'user.message', data: { content: 'words '.repeat(60000), attachments: [at] } },
    ]),
  );
  const text = conversations.load(ctx, only(ctx, 'copilot')[0], {}).messages[0].text;
  assert.match(text.slice(-90), /\n\[image: image\/png, 1x1, \d+ B, clip\.png, #[0-9a-f]{16}\]$/);
  await keeps(ctx, [blob]);
  const v = convverify.verify(ctx, { deep: true });
  assert.deepStrictEqual([v.ok, v.gaps], [true, []]);
});

test('Copilot CLI: the lines that were selected in a file are kept', async function () {
  const ctx = makeCtx();
  const picked = 'if (a) return;\n';
  put(
    path.join(ctx.home, '.copilot', 'session-state', 'cp4', 'events.jsonl'),
    jsonl([
      { type: 'session.start', data: { sessionId: 'cp4' } },
      {
        type: 'user.message',
        data: {
          content: 'why this',
          attachments: [{ type: 'selection', filePath: '/work/src/a.ts', displayName: 'a.ts', text: picked }],
        },
      },
    ]),
  );
  assert.match(
    conversations.load(ctx, only(ctx, 'copilot')[0], {}).messages[0].text,
    /^why this\n\[file: text\/plain, 15 B, a\.ts, #[0-9a-f]{16}\]$/,
  );
  await keeps(ctx, [Buffer.from(picked)]);
});

test('opencode: one damaged part does not take the conversation with it', { skip: SQLITE_SKIP }, async function () {
  const ctx = makeCtx();
  ctx.env = {};
  const db = path.join(ctx.home, '.local', 'share', 'opencode', 'opencode.db');
  const file = JSON.stringify({ type: 'file', mime: 'image/png', url: dataUrl('image/png', png('z'.repeat(9000))) });
  sqlite(db, [
    'CREATE TABLE session(id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, slug TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);',
    'CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);',
    'CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);',
    "INSERT INTO session VALUES('s1','p',NULL,'s','/work','Files',1761000000000,1761000000000);",
    "INSERT INTO message VALUES('m1','s1',1761000000000,0,'{\"role\":\"user\"}');",
    `INSERT INTO part VALUES('p1','m1','s1',1761000000000,0,${q(JSON.stringify({ type: 'text', text: 'the words stay' }))});`,
    `INSERT INTO part VALUES('p2','m1','s1',1761000000000,0,${q(file.slice(0, -5))});`,
  ]);
  assert.strictEqual(
    conversations.load(ctx, only(ctx, 'opencode')[0], {}).messages[0].text,
    'the words stay\n[file: application/octet-stream, unreadable, not embedded]',
  );
});
