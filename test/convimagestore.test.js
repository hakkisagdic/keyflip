// FAB-2914 D1: the image store. Every image a conversation holds is copied once, by the sha256 of
// its bytes, into `<configDir>/images/<sha256>.<ext>` while `conv index` reads the source; the
// label's `#…` (16 hash characters) resolves to that file; show/export, search hits and MCP read
// it from the store, so the images stay reachable when the source is gone. Kiro's byte-array
// screenshots are recognised. Sources are only read. Synthetic PNG/JPEG bytes and transcripts only.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';
import _child_process from 'child_process';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import * as images from '../src/convimages.js';
import * as conversations from '../src/conversations.js';
import * as secretpaths from '../src/secretpaths.js';
import { makeCtx } from './helpers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');
const SID = 'abcdef12-0000-4000-8000-0000000d1001';
const KIRO_A = 'a1a1a1a1-0000-4000-8000-0000000d1002';
const KIRO_B = 'b2b2b2b2-0000-4000-8000-0000000d1003';

function crc32(buf) {
  let c;
  let crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(w, h, rgb) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rows = [];
  for (let y = 0; y < h; y++) {
    rows.push(Buffer.from([0]));
    for (let x = 0; x < w; x++) rows.push(Buffer.from(rgb));
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
// A minimal JPEG header (SOI + SOF0 with 5x7) and filler: enough for the type and the size.
function jpeg(w, h, fill) {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, (h >> 8) & 0xff, h & 0xff, (w >> 8) & 0xff, w & 0xff, 0x03]);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]), sof, Buffer.alloc(40, fill)]);
}
const IMG1 = png(3, 2, [255, 0, 0]);
const IMG2 = png(4, 4, [0, 0, 255]);
const KIMG = jpeg(5, 7, 0x42);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const imgBlock = (buf) => ({
  type: 'image',
  source: { type: 'base64', media_type: 'image/png', data: buf.toString('base64') },
});
const lines = (turns) => turns.map((t) => JSON.stringify(t)).join('\n') + '\n';

function claudeTranscript() {
  return lines([
    {
      type: 'user',
      timestamp: '2026-02-01T10:00:00.000Z',
      cwd: '/work/shots',
      sessionId: SID,
      message: { role: 'user', content: [{ type: 'text', text: 'see this lighthouse dialog' }, imgBlock(IMG1)] },
    },
    {
      type: 'assistant',
      timestamp: '2026-02-01T10:00:01.000Z',
      sessionId: SID,
      message: { role: 'assistant', content: [{ type: 'text', text: 'The dialog says the port is taken.' }] },
    },
    {
      type: 'user',
      timestamp: '2026-02-01T10:00:02.000Z',
      sessionId: SID,
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'and the lighthouse after the restart' }, imgBlock(IMG2)],
      },
    },
    {
      type: 'assistant',
      timestamp: '2026-02-01T10:00:03.000Z',
      sessionId: SID,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Now it is clean.' }] },
    },
  ]);
}

// Kiro CLI: the screenshot a tool returned is a JSON byte array, once in `content` and once in `results`.
function kiroTranscript(word) {
  const bytes = Array.from(KIMG);
  const shot = { format: 'jpeg', source: { kind: 'bytes', data: bytes } };
  return lines([
    {
      version: 'v1',
      kind: 'Prompt',
      data: { message_id: 'm1', content: [{ kind: 'text', data: 'take a screenshot of the ' + word + ' page' }] },
    },
    {
      version: 'v1',
      kind: 'AssistantMessage',
      data: {
        message_id: 'm2',
        content: [
          { kind: 'text', data: 'Reading the screenshot now.' },
          { kind: 'toolUse', data: { toolUseId: 't1', name: 'fs_read', input: {} } },
        ],
      },
    },
    {
      version: 'v1',
      kind: 'ToolResults',
      data: {
        message_id: 'm3',
        content: [
          {
            kind: 'toolResult',
            data: { toolUseId: 't1', content: [{ kind: 'image', data: shot }], status: 'success' },
          },
        ],
        results: { t1: { tool: { kind: 'fs_read' }, result: { Success: { items: [{ Image: shot }] } } } },
      },
    },
    {
      version: 'v1',
      kind: 'AssistantMessage',
      data: { message_id: 'm4', content: [{ kind: 'text', data: 'The ' + word + ' page shows a login form.' }] },
    },
  ]);
}

function home(opts) {
  opts = opts || {};
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-imgstore-'));
  const dir = path.join(h, '.claude', 'projects', '-work-shots');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, SID + '.jsonl'), claudeTranscript());
  if (opts.kiro) {
    const k = path.join(h, '.kiro', 'sessions', 'cli');
    fs.mkdirSync(k, { recursive: true });
    fs.writeFileSync(path.join(k, KIRO_A + '.jsonl'), kiroTranscript('pricing'));
    fs.writeFileSync(path.join(k, KIRO_A + '.json'), JSON.stringify({ session_id: KIRO_A, title: 'pricing shot' }));
  }
  return h;
}
function addKiroB(h) {
  const k = path.join(h, '.kiro', 'sessions', 'cli');
  fs.mkdirSync(k, { recursive: true });
  fs.writeFileSync(path.join(k, KIRO_B + '.jsonl'), kiroTranscript('checkout'));
  fs.writeFileSync(path.join(k, KIRO_B + '.json'), JSON.stringify({ session_id: KIRO_B, title: 'checkout shot' }));
}
function env(h) {
  return Object.assign({}, process.env, {
    HOME: h,
    USERPROFILE: h,
    XDG_CONFIG_HOME: path.join(h, '.config'),
    KEYFLIP_CONFIG_DIR: path.join(h, '.config', 'keyflip'),
    APPDATA: path.join(h, 'AppData', 'Roaming'),
    CODEX_HOME: path.join(h, '.codex'),
    KEYFLIP_TEST_CLAUDE: 'stopped',
  });
}
function run(h, args) {
  return _child_process.spawnSync(process.execPath, [BIN].concat(args), { encoding: 'utf8', cwd: h, env: env(h) });
}
function json(r) {
  return JSON.parse(r.stdout.trim().split('\n').filter(Boolean).pop());
}
const storeOf = (h) => path.join(h, '.config', 'keyflip', 'images');
const storeNames = (h) => (fs.existsSync(storeOf(h)) ? fs.readdirSync(storeOf(h)).sort() : []);

function mcp(h, calls) {
  return new Promise(function (resolve, reject) {
    const child = spawn(process.execPath, [BIN, 'mcp'], { env: env(h) });
    const want = calls.map((c, i) => i + 1);
    const got = {};
    let buf = '';
    const timer = setTimeout(function () {
      child.kill();
      reject(new Error('mcp session timed out'));
    }, 180000);
    child.stdout.on('data', function (d) {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id != null) got[msg.id] = msg;
        if (want.every((id) => got[id])) {
          clearTimeout(timer);
          child.kill();
          resolve(got);
        }
      }
    });
    child.on('error', reject);
    calls.forEach(function (c, i) {
      child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: c[0], arguments: c[1] } }) +
          '\n',
      );
    });
  });
}

// ---- recognising and storing ---------------------------------------------------------------

test('Kiro byte-array screenshots are recognised in both shapes and counted once per message', function () {
  const bytes = Array.from(KIMG);
  const shot = { format: 'jpeg', source: { kind: 'bytes', data: bytes } };
  const both = images.fromContent([{ kind: 'image', data: shot }, { Image: shot }], { tool: true });
  assert.strictEqual(both.length, 1, 'the same screenshot twice in one message is one image');
  assert.strictEqual(both[0].hash, sha(KIMG));
  assert.strictEqual(both[0].mediaType, 'image/jpeg');
  assert.strictEqual(both[0].bytes, KIMG.length);
  assert.strictEqual(both[0].width, 5);
  assert.strictEqual(both[0].height, 7);
  assert.match(images.label(both[0]), new RegExp('#' + sha(KIMG).slice(0, 16) + '\\]$'));
  // Not every number array is an image.
  assert.strictEqual(images.fromContent([{ kind: 'image', data: { source: { data: [1, 2, 'x'] } } }]).length, 0);
});

test('openStore writes each image once, by its full hash, 0600 in a 0700 dir; withStore scopes it', function () {
  const ctx = makeCtx();
  const dir = images.storeDir(ctx.configDir);
  const store = images.openStore(dir);
  const block = [imgBlock(IMG1), imgBlock(IMG2), imgBlock(IMG1)];
  const outside = images.fromContent(block);
  assert.strictEqual(outside.length, 2);
  assert.ok(!fs.existsSync(dir), 'nothing is written without an open store');
  images.withStore(store, () => images.fromContent(block));
  images.withStore(store, () => images.fromContent([imgBlock(IMG1)]));
  const names = fs.readdirSync(dir).sort();
  assert.deepStrictEqual(names, [sha(IMG1) + '.png', sha(IMG2) + '.png'].sort());
  names.forEach((n) => {
    const f = path.join(dir, n);
    assert.strictEqual(sha(fs.readFileSync(f)) + '.png', n, 'the file name is the sha256 of its bytes');
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600);
  });
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700);
  const st = store.stats();
  assert.strictEqual(st.stored, 2);
  assert.strictEqual(st.existed, 2, 'a repeat (same message or a later one) is not written again');
  assert.strictEqual(st.bytes, IMG1.length + IMG2.length);
  // A second run never rewrites an existing file.
  const f1 = path.join(dir, sha(IMG1) + '.png');
  const old = new Date('2020-01-01T00:00:00Z');
  fs.utimesSync(f1, old, old);
  const again = images.openStore(dir);
  images.withStore(again, () => images.fromContent([imgBlock(IMG1)]));
  assert.strictEqual(again.stats().stored, 0);
  assert.strictEqual(fs.statSync(f1).mtimeMs, old.getTime());
  // A label's 16 characters find the file; so does the full hash.
  assert.strictEqual(images.storeFind(dir, sha(IMG2).slice(0, 16)), path.join(dir, sha(IMG2) + '.png'));
  assert.strictEqual(images.storeFind(dir, '#' + sha(IMG2)), path.join(dir, sha(IMG2) + '.png'));
  assert.strictEqual(images.storeFind(dir, 'zz'), null);
  assert.ok(secretpaths.SECRET_DIRS.indexOf('images') !== -1, 'never versioned or backed up');
});

test('the --force-images probe reads a file shared by many sources once per version', function () {
  const ctx = makeCtx();
  const shared = path.join(ctx.home, 'shared.db');
  fs.writeFileSync(shared, 'no image here\n'.repeat(1000));
  const probe = images.makeImageProbe();
  for (let i = 0; i < 50; i++) assert.strictEqual(probe(shared), false);
  assert.strictEqual(probe.reads, 1, 'fifty sessions in one database: one read');
  fs.writeFileSync(shared, JSON.stringify({ type: 'image' }) + '\n');
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(shared, later, later);
  assert.strictEqual(probe(shared), true, 'a changed file is read again');
  assert.strictEqual(probe.reads, 2);
  assert.strictEqual(probe(path.join(ctx.home, 'missing.db')), false);
});

test('collect reads a stored image when the source no longer holds it', function () {
  const ctx = makeCtx();
  const dir = images.storeDir(ctx.configDir);
  const want = images.withStore(images.openStore(dir), () => images.fromContent([imgBlock(IMG1)]));
  const res = images.collect(path.join(ctx.home, 'gone.jsonl'), want, { storeDir: dir });
  assert.strictEqual(res.images.size, 1);
  assert.strictEqual(sha(res.images.get(sha(IMG1)).data), sha(IMG1));
  assert.strictEqual(res.notCarried, 0);
  const none = images.collect(path.join(ctx.home, 'gone.jsonl'), want, {});
  assert.strictEqual(none.images.size, 0);
  assert.strictEqual(none.missing, 1);
});

// ---- K5: Kiro fixture, one file per image across conversations -----------------------------

test('K5: a Kiro byte-array screenshot is labelled, stored once, and a second conversation adds no file', function () {
  const h = home({ kiro: true });
  const srcFile = path.join(h, '.kiro', 'sessions', 'cli', KIRO_A + '.jsonl');
  const before = fs.readFileSync(srcFile);
  const r1 = run(h, ['conv', 'index', '--json']);
  assert.strictEqual(r1.status, 0, r1.stderr);
  const rep1 = json(r1);
  assert.strictEqual(rep1.images.stored, 3, 'two Claude images and one Kiro image');
  const names1 = storeNames(h);
  assert.ok(names1.indexOf(sha(KIMG) + '.jpg') !== -1, 'the Kiro screenshot is in the store');
  assert.strictEqual(names1.length, 3);
  assert.ok(fs.readFileSync(srcFile).equals(before), 'the source is only read');
  const ctx = makeCtx({ home: h });
  ctx.kiroDir = path.join(h, '.kiro');
  const conv = conversations.loadPath(ctx, srcFile);
  const tagged = conv.messages.filter((m) => m.images);
  assert.strictEqual(tagged.length, 1);
  assert.match(tagged[0].text, new RegExp('\\[image: image/jpeg, 5x7, .*tool result, #' + sha(KIMG).slice(0, 16)));
  const s = json(run(h, ['conv', 'search', 'pricing screenshot', '--has-image', '--lexical', '--json']));
  assert.ok(
    s.hits.some((hit) => hit.id.indexOf(KIRO_A) !== -1),
    'the Kiro conversation is an image hit',
  );
  addKiroB(h);
  const r2 = run(h, ['conv', 'index', '--json']);
  assert.strictEqual(r2.status, 0, r2.stderr);
  assert.strictEqual(json(r2).images.stored, 0);
  assert.ok(json(r2).images.existed >= 1);
  assert.deepStrictEqual(storeNames(h), names1, 'the same image in two conversations is one file');
});

// ---- K3: show from the store, also with the source moved away ------------------------------

test('K3: conv show --format html --out shows every image, also while the source is moved away', function () {
  const h = home();
  assert.strictEqual(run(h, ['conv', 'index']).status, 0);
  const imgCount = (file) =>
    (fs.readFileSync(file, 'utf8').match(/<img [^>]*src="data:image\/png;base64,/g) || []).length;
  const out1 = path.join(h, 'out1') + path.sep;
  const a = run(h, ['conv', 'show', SID.slice(0, 8), '--format', 'html', '--out', out1, '--json']);
  assert.strictEqual(a.status, 0, a.stderr);
  assert.strictEqual(imgCount(json(a).file), 2);
  // Move the source away: the conversation is shown from the index, its images from the store.
  const src = path.join(h, '.claude', 'projects', '-work-shots', SID + '.jsonl');
  const moved = path.join(h, 'moved.jsonl');
  fs.renameSync(src, moved);
  try {
    const out2 = path.join(h, 'out2') + path.sep;
    const b = run(h, ['conv', 'show', SID.slice(0, 8), '--format', 'html', '--out', out2, '--json']);
    assert.strictEqual(b.status, 0, b.stderr);
    const res = json(b);
    assert.strictEqual(imgCount(res.file), 2, '<img> count = image count without the source');
    assert.strictEqual(res.images.carried, 2);
    const shown = run(h, ['conv', 'images', SID.slice(0, 8), '--json']);
    assert.strictEqual(shown.status, 0, shown.stderr);
    const list = json(shown);
    assert.strictEqual(list.count, 2);
    assert.strictEqual(list.stored, 2);
  } finally {
    fs.renameSync(moved, src);
  }
});

// ---- K4: search names the stored file, the CLI and MCP read it by hash ---------------------

test('K4: search --has-image prints the stored file; conv image and MCP keyflip_conv_image return it', async function () {
  const h = home();
  assert.strictEqual(run(h, ['conv', 'index']).status, 0);
  const store = storeOf(h);
  const s = json(run(h, ['conv', 'search', 'lighthouse dialog', '--has-image', '--lexical', '--json']));
  assert.ok(s.hits.length >= 1);
  const files = s.hits[0].imageFiles;
  assert.ok(files && files.length >= 1, 'the hit names its images');
  files.forEach((im) => {
    assert.strictEqual(path.dirname(im.path), store);
    assert.strictEqual(path.basename(im.path), im.hash + '.png');
    assert.strictEqual(sha(fs.readFileSync(im.path)), im.hash);
    assert.strictEqual(im.mediaType, 'image/png');
  });
  const human = run(h, ['conv', 'search', 'lighthouse dialog', '--has-image', '--lexical']);
  assert.ok(human.stdout.indexOf(path.join(store, sha(IMG1) + '.png')) !== -1 || human.stdout.indexOf(store) !== -1);
  const one = run(h, ['conv', 'image', sha(IMG1).slice(0, 16), '--json']);
  assert.strictEqual(one.status, 0, one.stderr);
  const info = json(one);
  assert.strictEqual(info.hash, sha(IMG1));
  assert.strictEqual(info.width, 3);
  assert.strictEqual(info.height, 2);
  const copy = path.join(h, 'copy.png');
  assert.strictEqual(run(h, ['conv', 'image', '#' + sha(IMG1).slice(0, 16), '--out', copy]).status, 0);
  assert.ok(fs.readFileSync(copy).equals(IMG1));
  assert.notStrictEqual(run(h, ['conv', 'image', 'deadbeefdeadbeef']).status, 0);
  const all = json(run(h, ['conv', 'images', '--json']));
  assert.strictEqual(all.count, 2);
  assert.strictEqual(all.bytes, IMG1.length + IMG2.length);

  const got = await mcp(h, [
    ['keyflip_conv_image', { hash: sha(IMG2).slice(0, 16) }],
    ['keyflip_conv_search', { query: 'lighthouse restart', mode: 'lexical' }],
    ['keyflip_conv_context', { query: 'lighthouse restart', mode: 'lexical' }],
    ['keyflip_conv_image', { hash: 'nothex' }],
  ]);
  const img = got[1].result.structuredContent;
  assert.strictEqual(got[1].result.isError, false);
  assert.strictEqual(img.hash, sha(IMG2));
  assert.strictEqual(sha(Buffer.from(img.data, 'base64')), img.hash, 'sha256 of the bytes = the file name');
  assert.strictEqual(img.path, 'images/' + sha(IMG2) + '.png', 'state paths travel relative');
  const hit = got[2].result.structuredContent.hits.find((x) => x.images && x.images.length);
  assert.ok(hit, 'a search hit carries images[]');
  hit.images.forEach((im) => assert.match(im.path, /^images\/[0-9a-f]{64}\.png$/));
  const srcs = got[3].result.structuredContent.sources;
  assert.ok(srcs.some((x) => x.images && x.images.some((im) => im.path === 'images/' + sha(IMG2) + '.png')));
  assert.strictEqual(got[4].result.isError, true);
});

test('keyflip_conv_image does not return bytes over conv.imageMaxBytes', async function () {
  const h = home();
  assert.strictEqual(run(h, ['conv', 'index']).status, 0);
  assert.strictEqual(run(h, ['config', 'set', 'conv.imageMaxBytes', '10']).status, 0);
  const got = await mcp(h, [['keyflip_conv_image', { hash: sha(IMG1) }]]);
  const r = got[1].result.structuredContent;
  assert.strictEqual(r.data, null);
  assert.match(r.note, /imageMaxBytes/);
});

// ---- --force-images: one pass per source -----------------------------------------------------

test('conv index --force-images fills the store for rows indexed before it, once per source', function () {
  const h = home();
  assert.strictEqual(run(h, ['conv', 'index']).status, 0);
  // Make it look like an index written before the store: no files, rows without imageScheme.
  fs.rmSync(storeOf(h), { recursive: true, force: true });
  const metaFile = path.join(h, '.config', 'keyflip', 'conv-index', 'meta.json');
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  Object.keys(meta.sources).forEach((id) => {
    delete meta.sources[id].imageScheme;
    delete meta.sources[id].images;
  });
  fs.writeFileSync(metaFile, JSON.stringify(meta));
  const plain = json(run(h, ['conv', 'index', '--json']));
  assert.strictEqual(plain.indexed, 0, 'a plain pass keeps the unchanged rows');
  assert.deepStrictEqual(storeNames(h), []);
  const forced = json(run(h, ['conv', 'index', '--force-images', '--json']));
  assert.strictEqual(forced.images.stored, 2);
  assert.strictEqual(storeNames(h).length, 2);
  const after = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  const row = Object.values(after.sources).find((r) => r.id.indexOf(SID) !== -1);
  assert.strictEqual(row.images, 2);
  assert.ok(row.imageScheme >= 2);
  const chunks = fs
    .readFileSync(
      path.join(
        h,
        '.config',
        'keyflip',
        'conv-index',
        'chunks',
        fs.readdirSync(path.join(h, '.config', 'keyflip', 'conv-index', 'chunks'))[0],
      ),
      'utf8',
    )
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  const withImg = chunks.filter((c) => c.images);
  assert.ok(withImg.length >= 1, 'chunk lines name their images');
  assert.deepStrictEqual(Object.keys(withImg[0].images[0]).sort(), ['bytes', 'h', 'hash', 'mediaType', 'w']);
  const again = json(run(h, ['conv', 'index', '--force-images', '--json']));
  assert.strictEqual(again.indexed, 0, 'a row read under the store is not read again for it');
});
