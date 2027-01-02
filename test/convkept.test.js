// What stays when the app's own files are deleted (FAB-3638): every word of the person, attached files, and a raw layer
// that survives a lost meta.json. All chats here are made up.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as convindex from '../src/convindex.js';
import * as convverify from '../src/convverify.js';
import * as conversations from '../src/conversations.js';
import * as _images from '../src/convimages.js';
import { lostChunks, withLost } from '../src/convkeep.js';
import * as transcript from '../src/transcript.js';

const SID = '11111111-2222-4333-8444-555555555555';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const PDF = Buffer.from('%PDF-1.4 made up offer').toString('base64');
let clock = 0;
const ts = () => new Date(Date.UTC(2026, 9, 1, 10, clock++)).toISOString();
const user = (content, extra) => ({ type: 'user', timestamp: ts(), message: { role: 'user', content }, ...extra });
const agent = (content) => ({ type: 'assistant', timestamp: ts(), message: { role: 'assistant', content } });
const attached = (attachment) => ({ type: 'attachment', timestamp: ts(), attachment });
const pdfBlock = {
  type: 'document',
  title: 'offer.pdf',
  source: { type: 'base64', media_type: 'application/pdf', data: PDF },
};

function start(t) {
  const ctx = makeCtx();
  ctx.env = {};
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  return ctx;
}
const chatFile = (ctx) => path.join(ctx.home, '.claude', 'projects', '-work-proj', SID + '.jsonl');
function write(ctx, rows) {
  fs.mkdirSync(path.dirname(chatFile(ctx)), { recursive: true });
  fs.writeFileSync(chatFile(ctx), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}
const index = (ctx, opts) => convindex.build(ctx, Object.assign({ embed: false }, opts));
const hits = async (ctx, query, raw) => (await convindex.search(ctx, query, { mode: 'lexical', raw: !!raw })).hits;
const verify = (ctx) => convverify.verify(ctx, { deep: true });

const plain = () => [
  user('How do zebras sleep?'),
  agent([
    { type: 'text', text: 'Standing up.' },
    { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'cat leopard.txt' } },
  ]),
  user([{ type: 'tool_result', tool_use_id: 't1', content: 'the panda file' }]),
];

test('words behind a slash command and words sent while the agent works are messages of the person', async (t) => {
  const ctx = start(t);
  const slash = (name, args) =>
    user(
      '<command-message>' +
        name +
        '</command-message>\n<command-name>/' +
        name +
        '</command-name>\n' +
        (args == null ? '' : '<command-args>' + args + '</command-args>'),
    );
  write(ctx, [
    slash('review', 'the walrus module, only $1 and $&'),
    agent('Done.'),
    slash('compact', ''),
    slash('clear'),
    attached({ type: 'queued_command', prompt: 'and the narwhal one too', commandMode: 'prompt' }),
    attached({
      type: 'queued_command',
      prompt: '<task-notification>ibex</task-notification>',
      commandMode: 'task-notification',
    }),
    attached({ type: 'todo_reminder', content: 'ocelot' }),
    agent('Both done.'),
  ]);
  await index(ctx);
  fs.rmSync(chatFile(ctx));
  await index(ctx);
  const kept = convindex.loadFromIndex(ctx, 'claude:local:' + SID).messages;
  assert.deepStrictEqual(
    kept.map((m) => [m.role, m.text]),
    [
      ['user', '/review the walrus module, only $1 and $&'],
      ['assistant', 'Done.'],
      ['user', 'and the narwhal one too'],
      ['assistant', 'Both done.'],
    ],
  );
  for (const word of ['ibex', 'ocelot']) assert.strictEqual((await hits(ctx, word)).length, 0, word);
});

test('attached files: the bytes are stored, the label is searchable, and they outlive the chat file', async (t) => {
  const ctx = start(t);
  const secret = 'sk-ant-' + 'api03-' + 'A1b2'.repeat(24);
  write(ctx, [
    user([
      { type: 'text', text: 'Check these.' },
      pdfBlock,
      {
        type: 'document',
        title: 'notes.txt',
        source: { type: 'text', media_type: 'text/plain', data: 'a capybara note' },
      },
      { type: 'document', title: 'far.pdf', source: { type: 'url', url: 'https://example.com/far.pdf' } },
    ]),
    attached({
      type: 'file',
      filename: '/work/env.txt',
      content: { type: 'text', file: { filePath: '/work/env.txt', content: 'axolotl\nKEY=' + secret } },
    }),
    attached({ type: 'file', filename: '/work/scan.pdf', content: { type: 'pdf', file: { base64: PDF } } }),
    agent('Looks good.'),
  ]);
  const r = await index(ctx);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(verify(ctx).ok, true);
  fs.rmSync(chatFile(ctx));
  await index(ctx);

  const dir = _images.storeDir(ctx.configDir);
  assert.deepStrictEqual(
    _images
      .storeList(dir)
      .map((f) => f.ext)
      .sort(),
    ['pdf', 'txt'],
  );
  assert.deepStrictEqual(_images.storeList(dir, true), [], 'no picture among them, so nothing for the image vectors');
  const [q, a] = convindex.loadFromIndex(ctx, 'claude:local:' + SID).messages;
  assert.match(
    q.text,
    /^Check these\.\n\[file: application\/pdf, 22 B, offer\.pdf, #[0-9a-f]{16}\]\n\[file: text\/plain, /,
  );
  assert.match(q.text, /\[file: application\/pdf, far\.pdf, not embedded\]$/);
  assert.match(a.text, /\[file: [a-z/]+, env\.txt, not embedded\]/);
  const pdf = _images.storeFind(dir, _images.labelHashes(q.text)[0]);
  assert.strictEqual(fs.readFileSync(pdf).toString('base64'), PDF);
  assert.strictEqual((await hits(ctx, 'offer.pdf')).length, 1);
  assert.strictEqual((await hits(ctx, 'capybara', true)).length, 1);
  const file = (await hits(ctx, 'axolotl', true))[0];
  assert.ok(file && !JSON.stringify(file).includes(secret));
  const onDisk = fs.readdirSync(dir).map((n) => fs.readFileSync(path.join(dir, n), 'latin1'));
  assert.ok(
    onDisk.every((b) => !b.includes(secret)),
    'a file named with @ is only kept masked',
  );
});

test('an export links an attached file and shows a picture', () => {
  const images = _images.fromContent([
    pdfBlock,
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
  ]);
  const m = { images };
  const links = new Map(images.map((im) => [im.hash, 'x/' + im.hash.slice(0, 4)]));
  const [file, picture] = transcript.mdImages(m, links);
  assert.match(file, /^\[offer\.pdf\]\(/);
  assert.match(picture, /^!\[/);
  const html = transcript.htmlImages(m, links);
  assert.match(html, /<a [^>]*download="offer\.pdf"/);
  assert.strictEqual(html.split('<img').length, 2);
});

test('Codex: an attached file, a picture that a tool returned and the end of a very long message are kept', () => {
  const ctx = makeCtx();
  const file = path.join(ctx.home, 'rollout-2026-10-01T10-00-00-' + SID + '.jsonl');
  const item = (payload) => JSON.stringify({ timestamp: ts(), type: 'response_item', payload });
  const image = { type: 'input_image', image_url: 'data:image/png;base64,' + PNG };
  fs.writeFileSync(
    file,
    [
      item({
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'See the file.' },
          { type: 'input_file', filename: 'offer.pdf', file_data: 'data:application/pdf;base64,' + PDF },
        ],
      }),
      item({ type: 'function_call_output', call_id: 'c', output: [{ type: 'input_text', text: 'shot' }, image] }),
      item({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'x'.repeat(200000) + ' THE END' }],
      }),
    ].join('\n') + '\n',
  );
  const raw = [];
  const src = {
    kind: 'codex-rollout',
    app: 'codex',
    surface: 'cli',
    path: file,
    idHint: SID,
    mtimeMs: 1,
    size: fs.statSync(file).size,
  };
  const conv = conversations.load(ctx, src, { rawSink: (it) => raw.push(it) });
  fs.rmSync(ctx.home, { recursive: true, force: true });
  assert.match(conv.messages[0].text, /\[file: application\/pdf, 22 B, offer\.pdf, #/);
  assert.match(conv.messages[1].text, /^\[image: image\/png, 1x1, .*tool result, #/);
  assert.strictEqual(conv.messages[1].role, 'assistant');
  assert.match(raw.find((it) => it.kind === 'overflow').text, /THE END$/);
});

test('a chat indexed by an older version is read once more with --force-images, and only then', async (t) => {
  const ctx = start(t);
  write(ctx, [...plain(), user([{ type: 'text', text: 'And this?' }, pdfBlock])]);
  await index(ctx);
  // As the older version left it: no file label, no stored file, an older scheme in the row.
  const metaFile = path.join(convindex.dirOf(ctx), 'meta.json');
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  meta.sources['claude:local:' + SID].imageScheme = 2;
  fs.writeFileSync(metaFile, JSON.stringify(meta));
  fs.rmSync(_images.storeDir(ctx.configDir), { recursive: true });
  const storedFiles = () => _images.storeList(_images.storeDir(ctx.configDir)).length;
  await index(ctx);
  assert.strictEqual(storedFiles(), 0, 'a plain run keeps the fast path');
  await index(ctx, { forceImages: true });
  assert.strictEqual(storedFiles(), 1);
  assert.strictEqual(verify(ctx).ok, true);
  fs.rmSync(_images.storeDir(ctx.configDir), { recursive: true });
  await index(ctx, { forceImages: true });
  assert.strictEqual(storedFiles(), 0, 'read once, not in every run');
});

for (const gone of [false, true]) {
  for (const layer of ['raw', '']) {
    const what = (layer ? 'raw/' : '') + 'meta.json';
    test(what + ' is cut: nothing is lost, the chat file is ' + (gone ? 'deleted' : 'there'), async (t) => {
      const ctx = start(t);
      write(ctx, plain());
      await index(ctx);
      if (gone) fs.rmSync(chatFile(ctx));
      await index(ctx);
      const file = path.join(convindex.dirOf(ctx), layer, 'meta.json');
      fs.writeFileSync(file, fs.readFileSync(file).subarray(0, 40));
      await index(ctx);
      assert.strictEqual((await hits(ctx, 'zebras')).length, 1);
      assert.strictEqual((await hits(ctx, 'panda', true)).length, 1);
      assert.strictEqual(verify(ctx).ok, true);
      JSON.parse(fs.readFileSync(file, 'utf8'));
    });
  }
}

test('a lost file of the raw layer: verify says so, and the next run writes it again', async (t) => {
  const ctx = start(t);
  write(ctx, plain());
  await index(ctx);
  const dir = path.join(convindex.dirOf(ctx), 'raw', 'chunks');
  fs.readdirSync(dir).forEach((f) => fs.rmSync(path.join(dir, f)));
  assert.strictEqual(verify(ctx).ok, false);
  await index(ctx);
  assert.strictEqual((await hits(ctx, 'panda', true)).length, 1);
  assert.strictEqual(verify(ctx).ok, true);
});

for (const [how, damage] of [
  ['gone', (f) => fs.rmSync(f)],
  ['empty', (f) => fs.writeFileSync(f, '')],
  ['an empty object', (f) => fs.writeFileSync(f, '{}')],
]) {
  test('meta.json is ' + how + ': a chat whose file is deleted stays, also after the next runs', async (t) => {
    const ctx = start(t);
    write(ctx, plain());
    await index(ctx);
    fs.rmSync(chatFile(ctx));
    await index(ctx);
    damage(path.join(convindex.dirOf(ctx), 'meta.json'));
    for (let run = 0; run < 2; run++) {
      await index(ctx);
      assert.strictEqual((await hits(ctx, 'zebras')).length, 1);
    }
  });
}

test('meta.json of another keyflip version is made anew, not read from the older copy', async (t) => {
  const ctx = start(t);
  write(ctx, plain());
  await index(ctx);
  await index(ctx);
  fs.writeFileSync(path.join(convindex.dirOf(ctx), 'meta.json'), JSON.stringify({ schemaVersion: 99, sources: {} }));
  assert.strictEqual(convindex.readMeta(ctx), null);
});

test('raw/meta.json and the end of a raw file are cut: the whole chat is written again, or what is left stays', async (t) => {
  for (const gone of [false, true]) {
    const ctx = start(t);
    const rows = plain();
    rows[2].message.content[0].content = 'the first panda ' + 'and so on '.repeat(800) + ' the last gibbon';
    write(ctx, rows);
    await index(ctx);
    const dir = path.join(convindex.dirOf(ctx), 'raw');
    const file = path.join(dir, 'chunks', fs.readdirSync(path.join(dir, 'chunks'))[0]);
    const whole = fs.readFileSync(file);
    fs.writeFileSync(file, whole.subarray(0, whole.length - 700));
    fs.truncateSync(path.join(dir, 'meta.json'), 40);
    if (gone) fs.rmSync(chatFile(ctx));
    await index(ctx);
    if (gone) assert.strictEqual((await hits(ctx, 'leopard', true)).length, 1);
    else {
      assert.strictEqual(fs.readFileSync(file, 'utf8').split('\n').length, whole.toString().split('\n').length);
      for (const word of ['leopard', 'gibbon']) assert.strictEqual((await hits(ctx, word, true)).length, 1, word);
      assert.strictEqual(verify(ctx).ok, true);
    }
  }
});

test('raw/meta.json is cut and a raw file ends early between two lines: the lost items are written again', async (t) => {
  const ctx = start(t);
  write(ctx, plain());
  await index(ctx);
  const dir = path.join(convindex.dirOf(ctx), 'raw');
  const file = path.join(dir, 'chunks', fs.readdirSync(path.join(dir, 'chunks'))[0]);
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  assert.ok(lines.length > 1);
  fs.writeFileSync(file, lines.slice(0, -1).join('\n') + '\n');
  fs.truncateSync(path.join(dir, 'meta.json'), 40);
  await index(ctx);
  assert.strictEqual(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length, lines.length);
  assert.strictEqual(verify(ctx).ok, true);
});

test('raw/meta.json is cut and a raw file ends inside a long item: its last part is written again', async (t) => {
  const ctx = start(t);
  const words = Array.from({ length: 3000 }, (_, i) => 'k' + i).join(' ');
  const long = [{ type: 'tool_result', tool_use_id: 't2', content: words + ' aardvark' }];
  write(ctx, plain().concat(user(long)));
  await index(ctx);
  const dir = path.join(convindex.dirOf(ctx), 'raw');
  const file = path.join(dir, 'chunks', fs.readdirSync(path.join(dir, 'chunks'))[0]);
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  assert.strictEqual(JSON.parse(lines.at(-1)).ih, JSON.parse(lines.at(-2)).ih);
  fs.writeFileSync(file, lines.slice(0, -1).join('\n') + '\n');
  fs.truncateSync(path.join(dir, 'meta.json'), 40);
  await index(ctx);
  assert.strictEqual((await hits(ctx, 'aardvark', true)).length, 1);
});

test('the raw layer of a chat that is gone from a database that is still there keeps what is left', async (t) => {
  const ctx = start(t);
  write(ctx, plain());
  await index(ctx);
  // The chat's row as one of a store of many chats: the file exists, this chat is not in it any more.
  const other = path.join(ctx.home, 'store.db');
  fs.renameSync(chatFile(ctx), other);
  await index(ctx);
  const metaFile = path.join(convindex.dirOf(ctx), 'meta.json');
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  Object.values(meta.sources).forEach((r) => Object.assign(r, { path: other, subId: 's1' }));
  fs.writeFileSync(metaFile, JSON.stringify(meta));
  const raw = path.join(convindex.dirOf(ctx), 'raw');
  const file = path.join(raw, 'chunks', fs.readdirSync(path.join(raw, 'chunks'))[0]);
  fs.truncateSync(file, fs.statSync(file).size - 5);
  fs.truncateSync(path.join(raw, 'meta.json'), 40);
  await index(ctx);
  assert.strictEqual((await hits(ctx, 'leopard', true)).length, 1);
});

test('the raw file and the list of what it held are lost: the next run writes the items again', async (t) => {
  const ctx = start(t);
  write(ctx, plain());
  await index(ctx);
  for (const sub of ['chunks', 'refs']) {
    const dir = path.join(convindex.dirOf(ctx), 'raw', sub);
    fs.readdirSync(dir).forEach((f) => fs.rmSync(path.join(dir, f)));
  }
  assert.strictEqual(verify(ctx).ok, false);
  await index(ctx);
  assert.strictEqual((await hits(ctx, 'panda', true)).length, 1);
  assert.strictEqual(verify(ctx).ok, true);
});

test("queued words of the app are not the person's, and every attached file leaves its text or a label", () => {
  const raw = [];
  const queued = (prompt, extra) => attached({ type: 'queued_command', prompt, commandMode: 'prompt', ...extra });
  const { messages } = transcript.parse(
    [
      queued('from the person', { origin: { kind: 'human' } }),
      queued('from the app', { isMeta: true }),
      queued('from another agent', { origin: { kind: 'coordinator' } }),
      attached({ type: 'pdf_reference', filename: '/work/long.pdf', pageCount: 40 }),
      attached({
        type: 'file',
        filename: '/work/a.ipynb',
        content: {
          type: 'notebook',
          file: {
            cells: [
              {
                cellType: 'code',
                source: 'a dugong cell',
                outputs: [{ image: { image_data: 'aGk=', media_type: 'image/png' } }],
              },
            ],
          },
        },
      }),
      user([{ type: 'document', source: { type: 'content', content: [{ type: 'text', text: 'a tapir page' }] } }]),
    ]
      .map((r) => JSON.stringify(r))
      .join('\n'),
    { raw: (it) => raw.push(it) },
  );
  assert.deepStrictEqual(
    messages.slice(0, 3).map((m) => m.fromTool === true),
    [false, true, true],
  );
  assert.strictEqual(messages[3].text, '[file: application/pdf, long.pdf, not embedded]');
  assert.match(messages[4].text, /a\.ipynb, not embedded\]$/);
  const kept = raw.filter((it) => it.kind === 'attachment').map((it) => it.text);
  assert.match(kept[0], /a dugong cell/);
  assert.doesNotMatch(kept[0], /aGk=/);
  assert.strictEqual(kept[1], 'a tapir page');
});

test('the copy of meta.json does not outlive a forgotten chat', async (t) => {
  const ctx = start(t);
  write(ctx, plain());
  await index(ctx);
  await index(ctx);
  const prev = path.join(convindex.dirOf(ctx), 'meta.json.prev');
  assert.ok(fs.readFileSync(prev, 'utf8').includes('zebras'));

  assert.strictEqual(convindex.forget(ctx, 'claude:local:' + SID, { confirm: true }).removed, true);
  assert.strictEqual(fs.existsSync(prev), false);
});

test('a chat that its app empties or cuts short keeps what the index had, also when something new is written in it', async (t) => {
  for (const left of [0, 1, 2]) {
    const ctx = start(t);
    const rows = plain().concat(agent('Zebras also rest near a quokka.'));
    write(ctx, rows);
    await index(ctx);
    const file = chatFile(ctx);
    fs.writeFileSync(
      file,
      left
        ? rows
            .slice(0, left)
            .map((r) => JSON.stringify(r) + '\n')
            .join('')
        : '{"type":"file-history-snapshot"}\n',
    );
    assert.strictEqual((await index(ctx)).held, 1, String(left));
    for (let run = 0; run < 2; run++) {
      assert.strictEqual((await hits(ctx, 'quokka')).length, 1, left + ' ' + run);
      assert.strictEqual((await hits(ctx, 'panda', true)).length, 1, left + ' ' + run);
      const v = verify(ctx);
      assert.deepStrictEqual([v.ok, v.gaps], [true, []]);
      await index(ctx);
    }
    // A lost chunk file is still told.
    const chunks = convindex.chunkPath(ctx, Object.keys(convindex.readMeta(ctx).sources)[0]);
    const body = fs.readFileSync(chunks);
    fs.writeFileSync(chunks, '');
    assert.strictEqual(verify(ctx).ok, false);
    fs.writeFileSync(chunks, body);
    if (left === 2) {
      fs.appendFileSync(file, JSON.stringify(user('And a wombat?')) + '\n');
      await index(ctx);
      assert.strictEqual((await hits(ctx, 'wombat')).length, 1);
      assert.strictEqual((await hits(ctx, 'quokka')).length, 1);
      const v = verify(ctx);
      assert.deepStrictEqual([v.ok, v.gaps], [true, []]);
    } else {
      fs.rmSync(file);
      await index(ctx);
      assert.strictEqual((await hits(ctx, 'quokka')).length, 1, String(left));
    }
  }
  // Only a tool call is left: no word of it goes into the index, and the old ones stay.
  const tool = start(t);
  write(tool, plain());
  await index(tool);
  const call = { type: 'tool_use', id: 't', name: 'Bash', input: { command: 'ls' } };
  write(tool, [{ ...plain()[1], message: { role: 'assistant', content: [call] } }]);
  assert.strictEqual((await index(tool)).held, 1);
  assert.strictEqual((await hits(tool, 'zebras')).length, 1);
  const off = start(t);
  write(off, plain());
  await index(off);
  fs.writeFileSync(chatFile(off), '');
  await index(off, { keepDeleted: false });
  assert.strictEqual((await hits(off, 'zebras')).length, 0);
});

test('conv verify looks at the files of a chat whose source is gone: its chunks, its images and its raw file', async (t) => {
  const ctx = start(t);
  const picture = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } };
  write(ctx, plain().concat(user([{ type: 'text', text: 'Look.' }, picture])));
  await index(ctx);
  fs.rmSync(chatFile(ctx));
  await index(ctx);
  assert.deepStrictEqual([verify(ctx).ok, verify(ctx).indexOnly], [true, 1]);
  const id = Object.keys(convindex.readMeta(ctx).sources)[0];
  const store = _images.storeDir(ctx.configDir);
  const image = fs
    .readdirSync(store, { recursive: true })
    .map((f) => path.join(store, String(f)))
    .find((f) => fs.statSync(f).isFile());
  const files = {
    chunks: convindex.chunkPath(ctx, id),
    'image-store': String(image),
    raw: convindex.chunkPath(convindex.rawCtx(ctx), id),
  };
  for (const [kind, file] of Object.entries(files)) {
    const body = fs.readFileSync(file);
    fs.rmSync(file);
    const v = verify(ctx);
    assert.strictEqual(v.ok, false, kind);
    assert.ok(v.gaps[0].gone && v.gaps[0].kinds.includes(kind), kind + ': ' + v.gaps[0].kinds);
    fs.writeFileSync(file, body);
    assert.strictEqual(verify(ctx).ok, true, kind);
  }
});

// Every word below occurs once, so a word that is missing is a word that was lost.
function madeUpChat(seed) {
  let x = seed * 7919 + 1;
  const next = (n) => (x = (x * 48271) % 2147483647) % n;
  let count = 0;
  const words = (n) => Array.from({ length: n }, () => 'w' + seed + 'x' + count++).join(' ');
  const lines = (n) => Array.from({ length: 1 + next(3) }, () => words(1 + next(n))).join('\n');
  const rows = [];
  for (let i = 0; i < 4 + next(14); i++) {
    // Short words, a paragraph, and now and then one that is longer than a chunk.
    const size = [6, 40, 200, 900][next(10) < 5 ? 0 : next(4)];
    rows.push(next(2) || !i ? user(lines(size)) : agent([{ type: 'text', text: lines(size) }]));
  }
  return { rows, next, words };
}
const wordsOf = (rows) => JSON.stringify(rows.map((r) => r.message.content)).match(/w\d+x\d+/g) || [];

test('300 made-up chats that are cut, or cut and gone on with: no word is lost, in the index and in verify', async (t) => {
  const ctx = start(t);
  const dir = path.dirname(chatFile(ctx));
  const fileOf = (n) => path.join(dir, String(n).padStart(8, '0') + '-2222-4333-8444-555555555555.jsonl');
  const put = (n, rows) => fs.writeFileSync(fileOf(n), rows.map((r) => JSON.stringify(r) + '\n').join(''));
  fs.mkdirSync(dir, { recursive: true });
  const chats = Array.from({ length: 300 }, (_, n) => madeUpChat(n + 1));
  chats.forEach((c, n) => put(n, c.rows));
  await index(ctx);
  const want = new Map();
  chats.forEach((c, n) => {
    const cut = c.next(c.rows.length + 1);
    const left = c.rows.slice(0, cut);
    // Half of them go on from there, some inside the message that was cut.
    if (cut && c.next(3) === 0) {
      const last = structuredClone(left[cut - 1]);
      const part = (text) => text.slice(0, 1 + c.next(text.length));
      if (typeof last.message.content === 'string') last.message.content = part(last.message.content);
      else last.message.content[0].text = part(last.message.content[0].text);
      left[cut - 1] = last;
    }
    if (c.next(2)) left.push(user(c.words(5)), agent([{ type: 'text', text: c.words(30) }]));
    put(n, left);
    want.set(n, new Set(wordsOf(c.rows).concat(wordsOf(left.slice(cut)))));
  });
  const missing = () => {
    const rows = convindex.readMeta(ctx).sources;
    let lost = 0;
    for (const [n, words] of want) {
      const id = 'claude:local:' + path.basename(fileOf(n), '.jsonl');
      const text = convindex.readChunks(convindex.chunkPath(ctx, id)).map((c) => c.text);
      const have = new Set(text.join('\n').match(/w\d+x\d+/g));
      assert.ok(rows[id], id);
      for (const w of words) if (!have.has(w)) lost++;
    }
    return lost;
  };
  const first = await index(ctx);
  assert.ok(first.held > 100, String(first.held));
  assert.strictEqual(missing(), 0);
  const v = verify(ctx);
  assert.deepStrictEqual([v.ok, v.gaps.slice(0, 2)], [true, []]);
  // A chat that was kept is not read again until its file changes.
  const second = await index(ctx);
  assert.deepStrictEqual([second.indexed, second.empty, second.held], [0, 0, undefined]);
  // Going on with it a second time loses nothing either, and the kept words do not pile up.
  const before = Object.values(convindex.readMeta(ctx).sources).reduce((n, r) => n + r.chunks, 0);
  for (let n = 0; n < 300; n++) {
    const more = user('one more w0x' + n);
    fs.appendFileSync(fileOf(n), JSON.stringify(more) + '\n');
    want.get(n).add('w0x' + n);
  }
  await index(ctx);
  assert.strictEqual(missing(), 0);
  const after = Object.values(convindex.readMeta(ctx).sources).reduce((n, r) => n + r.chunks, 0);
  assert.ok(after - before <= 330, before + ' -> ' + after);
});

test('what tools write in a chat after it was cut is found', async (t) => {
  const ctx = start(t);
  write(ctx, plain().concat(agent('Zebras also rest near a quokka.')));
  await index(ctx);
  const call = agent([{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'cat ocelot.txt' } }]);
  const out = user([{ type: 'tool_result', tool_use_id: 't2', content: 'the lemur file' }]);
  write(ctx, plain().slice(0, 2).concat(call, out));
  assert.strictEqual((await index(ctx)).held, 1);
  assert.deepStrictEqual(
    [
      (await hits(ctx, 'quokka')).length,
      (await hits(ctx, 'lemur', true)).length,
      (await hits(ctx, 'panda', true)).length,
    ],
    [1, 1, 1],
  );
  assert.deepStrictEqual(verify(ctx).gaps, []);
});

test('a chat that was kept stays whole when another filter or another cut of the chunks reads it again', async (t) => {
  for (const change of [
    (row) => (row.profanitySig = 'another list'),
    (row) => (row.chunkScheme = -1),
    (row) => (row.scheme = -1),
  ]) {
    const ctx = start(t);
    write(ctx, plain().concat(agent('Zebras also rest near a quokka.')));
    await index(ctx);
    write(ctx, plain().slice(0, 1));
    await index(ctx);
    const meta = convindex.readMeta(ctx);
    Object.values(meta.sources).forEach(change);
    fs.writeFileSync(convindex.metaPath(ctx), JSON.stringify(meta));
    await index(ctx);
    assert.strictEqual((await hits(ctx, 'quokka')).length, 1, String(change));
    assert.deepStrictEqual([(await index(ctx)).indexed, verify(ctx).gaps], [0, []]);
  }
});

test('a new line that differs from an old one in a word is new, and the old one is lost', () => {
  const chunk = (text) => ({ h: text, text: text });
  const old = [chunk('User: run number one of the long test')];
  const now = [chunk('User: run number two of the long test')];
  assert.deepStrictEqual(lostChunks(old, now, 180), old);
  assert.deepStrictEqual(
    withLost(old, now, 180).chunks.map((c) => c.text),
    [old[0].text, now[0].text],
  );
  assert.strictEqual(withLost(old, [chunk(old[0].text + '\nAssistant: done')], 180).kept, 0, 'it only grew');
});

test('conv verify --deep finds a file of the right size with other bytes in it, and a lost list of conversations', async (t) => {
  const picture = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } };
  for (const gone of [false, true]) {
    const ctx = start(t);
    write(ctx, plain().concat(user([{ type: 'text', text: 'Look.' }, picture])));
    await index(ctx);
    if (gone) fs.rmSync(chatFile(ctx));
    await index(ctx);
    assert.deepStrictEqual(verify(ctx).gaps, []);
    const id = Object.keys(convindex.readMeta(ctx).sources)[0];
    const image = _images.storeList(_images.storeDir(ctx.configDir))[0].file;
    const files = [
      ['chunks', convindex.chunkPath(ctx, id), (b) => Buffer.from(b.toString().replace('zebras', 'zzbras'))],
      [
        'raw',
        convindex.chunkPath(convindex.rawCtx(ctx), id),
        (b) => Buffer.from(b.toString().replace('panda', 'pxnda')),
      ],
      ['image-store', image, (b) => b.subarray(0, b.length - 9)],
    ];
    for (const [kind, file, spoil] of files) {
      const body = fs.readFileSync(file);
      fs.writeFileSync(file, spoil(body));
      const v = verify(ctx);
      assert.deepStrictEqual([v.ok, v.gaps.length, v.gaps[0].damaged], [false, 1, true], kind + gone);
      assert.ok(v.gaps[0].kinds.includes(kind), kind + ': ' + v.gaps[0].kinds);
      fs.writeFileSync(file, body);
    }
    for (const lctx of [ctx, convindex.rawCtx(ctx)]) {
      const file = convindex.metaPath(lctx);
      const body = fs.readFileSync(file);
      for (const spoil of [() => fs.rmSync(file), () => fs.writeFileSync(file, body.subarray(0, 50))]) {
        spoil();
        assert.deepStrictEqual([verify(ctx).ok, verify(ctx).damagedMeta], [false, [file]]);
      }
      fs.writeFileSync(file, body);
    }
    assert.strictEqual(verify(ctx).ok, true);
    // A picture that was cut is written again when its chat is read again.
    if (!gone) {
      const body = fs.readFileSync(image);
      fs.writeFileSync(image, body.subarray(0, 20));
      await index(ctx, { force: true });
      assert.deepStrictEqual(fs.readFileSync(image), body);
    }
  }
});

test('a secret that an older keyflip did not mask yet is no lost word: it does not stay in clear beside the masked line', async (t) => {
  const ctx = start(t);
  const secret = 'sk-ant-' + 'api03-' + 'C3d4'.repeat(24);
  const chat = [user('Zebra key:\n' + secret), agent('Noted.'), user('And the okapi?'), agent('Later.')];
  write(ctx, chat);
  await index(ctx);
  // As the older version left it: the secret in clear, and everything else of the row in order.
  const id = Object.keys(convindex.readMeta(ctx).sources)[0];
  const file = convindex.chunkPath(ctx, id);
  const old = convindex.readChunks(file).map((c) => {
    const text = c.text.replace(/(Zebra key:\n)[^\n]+/, '$1' + secret);
    return Object.assign(c, { text: text, h: convindex.hashText(text) });
  });
  assert.ok(old[0].text.includes(secret));
  const bytes = convindex._writeChunkFiles(ctx, id, old);
  const meta = convindex.readMeta(ctx);
  Object.assign(meta.sources[id], { chunkBytes: bytes, chunkHashes: old.map((c) => c.h) });
  convindex._writeMetaFile(ctx, meta, false);
  // The chat loses one message and goes on.
  write(ctx, [chat[0], chat[1], user('What of the tapir?'), agent('Soon.')]);
  await index(ctx);
  const now = fs.readFileSync(file, 'utf8');
  assert.ok(!now.includes(secret));
  for (const word of ['Zebra', 'okapi', 'tapir']) assert.ok(now.includes(word), word);
});
