// FAB-665: images inside conversations. (1) search finds a conversation by its images: the index
// keeps a short label per image, never the payload; (2) moving a conversation keeps the images:
// handoff bundle, thread mirror, consolidate and the exports carry them byte-identical, and what a
// cap stops is reported, never dropped silently. Synthetic PNGs and transcripts only.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';
import _child_process from 'child_process';
import { fileURLToPath } from 'url';
import * as transcript from '../src/transcript.js';
import * as images from '../src/convimages.js';
import * as conversations from '../src/conversations.js';
import * as threads from '../src/threads.js';
import * as config from '../src/config.js';
import { consolidate } from '../src/appsessions.js';
import { makeCtx, tmpdir } from './helpers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');
const SID = 'abcdef12-0000-4000-8000-00000000f665';
const SID_PLAIN = '5ca1ab1e-0000-4000-8000-00000000aaaa';

// A real, minimal PNG of w x h solid pixels in one colour (so two images differ by bytes).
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
function chunk(type, data) {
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
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
const IMG1 = png(3, 2, [255, 0, 0]);
const IMG2 = png(4, 4, [0, 0, 255]);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const imgBlock = (buf) => ({
  type: 'image',
  source: { type: 'base64', media_type: 'image/png', data: buf.toString('base64') },
});

function lines(turns) {
  return turns.map((t) => JSON.stringify(t)).join('\n') + '\n';
}
function imageTranscript() {
  return lines([
    {
      type: 'user',
      timestamp: '2026-02-01T10:00:00.000Z',
      cwd: '/work/shots',
      sessionId: SID,
      message: { role: 'user', content: [{ type: 'text', text: 'see this error dialog' }, imgBlock(IMG1)] },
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
      message: { role: 'user', content: [{ type: 'text', text: 'and after the restart' }, imgBlock(IMG2)] },
    },
    {
      type: 'assistant',
      timestamp: '2026-02-01T10:00:03.000Z',
      sessionId: SID,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Now it is clean.' }] },
    },
  ]);
}
function plainTranscript() {
  return lines([
    {
      type: 'user',
      timestamp: '2026-01-01T10:00:00.000Z',
      cwd: '/work/plain',
      sessionId: SID_PLAIN,
      message: { role: 'user', content: 'Check the database migration plan.' },
    },
    {
      type: 'assistant',
      timestamp: '2026-01-01T10:00:01.000Z',
      sessionId: SID_PLAIN,
      message: { role: 'assistant', content: 'Run it in dry-run mode first.' },
    },
  ]);
}

function home() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-img-'));
  const dir = path.join(h, '.claude', 'projects', '-work-shots');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, SID + '.jsonl'), imageTranscript());
  fs.writeFileSync(path.join(dir, SID_PLAIN + '.jsonl'), plainTranscript());
  return h;
}
function run(h, args, extraEnv, cwd) {
  return _child_process.spawnSync(process.execPath, [BIN].concat(args), {
    encoding: 'utf8',
    cwd: cwd || h,
    env: Object.assign(
      {},
      process.env,
      {
        HOME: h,
        USERPROFILE: h,
        XDG_CONFIG_HOME: path.join(h, '.config'),
        KEYFLIP_CONFIG_DIR: path.join(h, '.config', 'keyflip'),
        APPDATA: path.join(h, 'AppData', 'Roaming'),
        CODEX_HOME: path.join(h, '.codex'),
        KEYFLIP_TEST_CLAUDE: 'stopped',
      },
      extraEnv || {},
    ),
  });
}
function json(r) {
  return JSON.parse(r.stdout.trim().split('\n').filter(Boolean).pop());
}
function grepCount(dir, needle) {
  let n = 0;
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) n += fs.readFileSync(p, 'latin1').split(needle).length - 1;
    }
  })(dir);
  return n;
}
function payloadsIn(buf) {
  // Count base64 copies of either image anywhere in a file.
  const s = buf.toString('latin1');
  return [IMG1, IMG2].filter((b) => s.includes(b.toString('base64'))).length;
}

// ---- 1. parsing and labels ----------------------------------------------------------------

test('parse labels an image block and never copies its payload into the message', function () {
  const p = transcript.parse(imageTranscript());
  const u = p.messages[0];
  assert.strictEqual(u.images.length, 1);
  assert.strictEqual(u.images[0].hash, sha(IMG1));
  assert.strictEqual(u.images[0].bytes, IMG1.length);
  assert.strictEqual(u.images[0].width, 3);
  assert.strictEqual(u.images[0].height, 2);
  assert.match(u.text, /^see this error dialog\n\[image: image\/png, 3x2, \d+ B, #[0-9a-f]{16}\]$/);
  assert.ok(u.text.endsWith('#' + sha(IMG1).slice(0, 16) + ']'), 'the label carries the first 16 hash characters');
  assert.ok(!JSON.stringify(p).includes(IMG1.toString('base64')), 'no payload in the parsed transcript');
  assert.ok(images.label(u.images[0]).length < 200, 'labels stay short');
  assert.strictEqual(p.messages[1].images, undefined, 'a message without images has no images key');
});

test('an image inside a tool result is labelled as a tool result; Codex, Gemini and Kiro shapes too', function () {
  const p = transcript.parse(
    lines([
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [imgBlock(IMG1)] }] },
      },
    ]),
  );
  assert.strictEqual(p.messages.length, 1);
  assert.match(p.messages[0].text, /tool result/);
  const codex = images.fromContent([
    { type: 'input_text', text: 'x' },
    { type: 'input_image', image_url: 'data:image/png;base64,' + IMG2.toString('base64') },
  ]);
  assert.strictEqual(codex[0].hash, sha(IMG2));
  const gem = images.fromContent([{ inlineData: { mimeType: 'image/png', data: IMG1.toString('base64') } }]);
  assert.strictEqual(gem[0].hash, sha(IMG1));
  const kiro = images.fromContent([{ kind: 'image', data: { format: 'png', base64: IMG1.toString('base64') } }]);
  assert.strictEqual(kiro[0].mediaType, 'image/png');
  const ref = images.fromContent([
    { type: 'image', source: { type: 'url', url: 'https://example.invalid/a/shot.png' } },
  ]);
  assert.match(images.label(ref[0]), /shot\.png, not embedded/);
});

test('the canonical conversation keeps image metadata and a text-only one keeps its old shape', function () {
  const ctx = makeCtx();
  const dir = path.join(ctx.home, '.claude', 'projects', '-work-shots');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, SID + '.jsonl');
  fs.writeFileSync(f, imageTranscript());
  const p2 = path.join(dir, SID_PLAIN + '.jsonl');
  fs.writeFileSync(p2, plainTranscript());
  const conv = conversations.loadPath(ctx, f);
  const withImg = conv.messages.filter((m) => m.images);
  assert.strictEqual(withImg.length, 2);
  assert.deepStrictEqual(
    withImg.map((m) => m.images[0].hash),
    [sha(IMG1), sha(IMG2)],
  );
  const plain = conversations.loadPath(ctx, p2);
  plain.messages.forEach((m) => assert.deepStrictEqual(Object.keys(m).sort(), ['role', 'text', 'tools', 'ts']));
});

// ---- 1. index, search, show ---------------------------------------------------------------

test('conv search --has-image finds the conversation by its image; the index holds no payload', function () {
  const h = home();
  const idx = run(h, ['conv', 'index', '--json']);
  assert.strictEqual(idx.status, 0, idx.stderr);
  const s = run(h, ['conv', 'search', 'error screenshot dialog', '--has-image', '--lexical', '--json']);
  assert.strictEqual(s.status, 0, s.stderr);
  const r = json(s);
  assert.ok(r.hits.length >= 1, 'the image conversation is found');
  r.hits.forEach((hit) => {
    assert.match(hit.id, new RegExp(SID));
    assert.ok(hit.images.length >= 1);
    assert.match(hit.images[0], /^\[image: image\/png, /);
  });
  const human = run(h, ['conv', 'search', 'error dialog', '--has-image', '--lexical']);
  assert.match(human.stdout, /\[image: image\/png/);
  // The plain conversation is not an image hit, even for its own words.
  const none = json(run(h, ['conv', 'search', 'database migration', '--has-image', '--lexical', '--json']));
  assert.strictEqual(none.hits.length, 0);
  const indexDir = path.join(h, '.config', 'keyflip', 'conv-index');
  assert.strictEqual(grepCount(indexDir, 'base64'), 0, 'no base64 anywhere in the index');
  assert.strictEqual(grepCount(indexDir, IMG1.toString('base64').slice(0, 40)), 0);
});

test('conv show prints the image labels; a conversation without images prints as before', function () {
  const h = home();
  run(h, ['conv', 'index']);
  const shown = run(h, ['conv', 'show', SID.slice(0, 8)]);
  assert.strictEqual(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /see this error dialog\n\[image: image\/png, 3x2/);
  assert.match(shown.stdout, /\[image: image\/png, 4x4/);
  const plain = run(h, ['conv', 'show', SID_PLAIN.slice(0, 8)]);
  assert.strictEqual(plain.status, 0, plain.stderr);
  assert.ok(!/image/i.test(plain.stdout), 'no image line for a text-only conversation');
  assert.match(plain.stdout, /\nYou[^\n]*\nCheck the database migration plan\.\n/);
});

test('conv index --force-images re-reads a row indexed before images were labelled', function () {
  const h = home();
  run(h, ['conv', 'index']);
  // Make the image row look like one written before FAB-665: chunk text without labels, and a
  // meta row whose fingerprints match that text, so the normal incremental pass reuses it.
  const base = path.join(h, '.config', 'keyflip', 'conv-index');
  const metaFile = path.join(base, 'meta.json');
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  const id = Object.keys(meta.sources).filter((k) => k.indexOf(SID) !== -1)[0];
  const key = crypto.createHash('sha1').update(id).digest('hex').slice(0, 16);
  const chunkFile = path.join(base, 'chunks', key + '.jsonl');
  const stale =
    fs
      .readFileSync(chunkFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => {
        const c = JSON.parse(l);
        c.text = c.text.replace(/\n\[image: [^\]]*\]/g, '');
        c.h = 'stale-' + c.n;
        return JSON.stringify(c);
      })
      .join('\n') + '\n';
  fs.writeFileSync(chunkFile, stale);
  meta.sources[id].chunkBytes = Buffer.byteLength(stale);
  meta.sources[id].hash = 'stale';
  delete meta.sources[id].chunkHashes;
  // A row from before the image store (FAB-2914 D1) has no imageScheme.
  delete meta.sources[id].imageScheme;
  delete meta.sources[id].images;
  fs.writeFileSync(metaFile, JSON.stringify(meta));
  run(h, ['conv', 'index']);
  const before = json(run(h, ['conv', 'search', 'error dialog', '--has-image', '--lexical', '--json']));
  assert.strictEqual(before.hits.length, 0, 'a plain pass keeps the old row (fast path)');
  const again = run(h, ['conv', 'index', '--force-images', '--json']);
  assert.strictEqual(again.status, 0, again.stderr);
  const after = json(run(h, ['conv', 'search', 'error dialog', '--has-image', '--lexical', '--json']));
  assert.ok(after.hits.length >= 1, 'the image row was re-read');
});

// ---- 2. carrying images -------------------------------------------------------------------

test('conv transfer (handoff) carries both images byte-identical, in turn order', function () {
  const h = home();
  run(h, ['conv', 'index']);
  const out = path.join(h, 'bundle');
  const r = run(h, ['conv', 'transfer', SID.slice(0, 8), '--to', 'claude', '--out', out, '--json']);
  assert.strictEqual(r.status, 0, r.stderr);
  const res = json(r);
  assert.strictEqual(res.images.carried, 2);
  const files = fs.readdirSync(path.join(out, 'images')).sort();
  assert.strictEqual(files.length, 2);
  const hashes = files.map((f) => sha(fs.readFileSync(path.join(out, 'images', f))));
  assert.deepStrictEqual(hashes.sort(), [sha(IMG1), sha(IMG2)].sort());
  const cont = fs.readFileSync(path.join(out, 'CONTINUE.md'), 'utf8');
  const i1 = cont.indexOf('images/' + images.fileName(sha(IMG1), 'image/png'));
  const i2 = cont.indexOf('images/' + images.fileName(sha(IMG2), 'image/png'));
  assert.ok(i1 > 0 && i2 > i1, 'both linked, first image first');
  const cj = JSON.parse(fs.readFileSync(path.join(out, 'conversation.json'), 'utf8'));
  const named = cj.conversation.messages.filter((m) => m.images).map((m) => m.images[0].file);
  assert.deepStrictEqual(named, [
    'images/' + images.fileName(sha(IMG1), 'image/png'),
    'images/' + images.fileName(sha(IMG2), 'image/png'),
  ]);
});

test('conv show --out md writes <name>.images/ with links; json/html embed; the cap is reported', function () {
  const h = home();
  run(h, ['conv', 'index']);
  const md = path.join(h, 'out', 'shots.md');
  fs.mkdirSync(path.dirname(md));
  const r = run(h, ['conv', 'show', SID.slice(0, 8), '--format', 'md', '--out', md, '--no-redact']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /2 image\(s\) carried/);
  const side = path.join(h, 'out', 'shots.images');
  assert.strictEqual(fs.readdirSync(side).length, 2);
  const body = fs.readFileSync(md, 'utf8');
  assert.strictEqual((body.match(/!\[[^\]]*\]\(shots\.images\/[0-9a-f]{16}\.png\)/g) || []).length, 2);
  const js = run(h, ['conv', 'show', SID.slice(0, 8), '--format', 'json', '--no-redact']);
  const doc = JSON.parse(js.stdout);
  const datas = doc.conversation.messages
    .filter((m) => m.images)
    .map((m) => sha(Buffer.from(m.images[0].data, 'base64')));
  assert.deepStrictEqual(datas, [sha(IMG1), sha(IMG2)]);
  const html = run(h, ['conv', 'show', SID.slice(0, 8), '--format', 'html']);
  assert.strictEqual((html.stdout.match(/<img [^>]*src="data:image\/png;base64,/g) || []).length, 2);
  run(h, ['config', 'set', 'conv.imageMaxBytes', '1']);
  const capped = run(h, ['conv', 'show', SID.slice(0, 8), '--format', 'md', '--out', path.join(h, 'out', 'c.md')]);
  assert.match(capped.stdout, /2 images not carried \(cap\)/);
  assert.match(fs.readFileSync(path.join(h, 'out', 'c.md'), 'utf8'), /2 images not carried \(cap\)/);
});

test('sessions export: jsonl keeps both images in place, md gets a sidecar, json embeds, cap is said', function () {
  const h = home();
  const jl = run(h, ['sessions', 'export', SID.slice(0, 8), '--format', 'jsonl', '--out', 'x.jsonl']);
  assert.strictEqual(jl.status, 0, jl.stderr);
  const jlBody = fs.readFileSync(path.join(h, 'x.jsonl'));
  assert.strictEqual(payloadsIn(jlBody), 2);
  const recs = jlBody
    .toString('utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  const order = recs
    .flatMap((r) => (Array.isArray(r.message.content) ? r.message.content : []))
    .filter((b) => b.type === 'image')
    .map((b) => sha(Buffer.from(b.source.data, 'base64')));
  assert.deepStrictEqual(order, [sha(IMG1), sha(IMG2)]);

  const md = run(h, ['sessions', 'export', SID.slice(0, 8), '--format', 'md', '--out', 's.md']);
  assert.strictEqual(md.status, 0, md.stderr);
  const side = fs.readdirSync(path.join(h, 's.images')).sort();
  assert.strictEqual(side.length, 2);
  assert.deepStrictEqual(
    side.map((f) => sha(fs.readFileSync(path.join(h, 's.images', f)))).sort(),
    [sha(IMG1), sha(IMG2)].sort(),
  );
  const mdBody = fs.readFileSync(path.join(h, 's.md'), 'utf8');
  assert.strictEqual((mdBody.match(/\]\(s\.images\/[0-9a-f]{16}\.png\)/g) || []).length, 2);

  const js = run(h, ['sessions', 'export', SID.slice(0, 8), '--format', 'json', '--out', 's.json']);
  assert.strictEqual(js.status, 0, js.stderr);
  assert.strictEqual(payloadsIn(fs.readFileSync(path.join(h, 's.json'))), 2);

  run(h, ['config', 'set', 'conv.imageMaxBytes', '1']);
  const capped = run(h, ['sessions', 'export', SID.slice(0, 8), '--format', 'md', '--out', 'c.md']);
  assert.strictEqual(capped.status, 0, capped.stderr);
  assert.match(capped.stdout, /2 images not carried \(cap\)/);
  assert.ok(!fs.existsSync(path.join(h, 'c.images')), 'nothing written over the cap');

  const plain = run(h, ['sessions', 'export', SID_PLAIN.slice(0, 8), '--format', 'md', '--out', 'p.md']);
  assert.strictEqual(plain.status, 0, plain.stderr);
  assert.ok(!/image/i.test(plain.stdout));
  assert.ok(!fs.existsSync(path.join(h, 'p.images')));
});

test('thread mirror carries both images beside the mirror; unmirror takes them away too', function () {
  const ctx = makeCtx();
  const dir = path.join(ctx.home, '.claude', 'projects', '-work-shots');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, SID + '.jsonl'), imageTranscript(), { mode: 0o600 });
  const t = threads.create(ctx, { slug: 'shots', member: { kind: 'session', id: SID } });
  config.set(ctx, 'threads.mirror', true);
  const r = threads.mirror(ctx, t);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.images.carried, 2);
  const side = r.path.replace(/\.md$/, '.images');
  const files = fs.readdirSync(side);
  assert.deepStrictEqual(
    files.map((f) => sha(fs.readFileSync(path.join(side, f)))).sort(),
    [sha(IMG1), sha(IMG2)].sort(),
  );
  const md = fs.readFileSync(r.path, 'utf8');
  assert.strictEqual((md.match(/\]\(shots\.images\/[0-9a-f]{16}\.png\)/g) || []).length, 2);
  config.set(ctx, 'conv.imageMaxBytes', 1);
  const capped = threads.mirror(ctx, t);
  assert.match(capped.images.note, /2 images not carried \(cap\)/);
  threads.unmirror(ctx, t);
  assert.ok(!fs.existsSync(side), 'the images go with the mirror');
});

test('consolidate copies a session record with an embedded image byte-identical; transcripts untouched', function () {
  const h = tmpdir();
  const appDataDir = path.join(h, 'Library', 'Application Support', 'Claude');
  const store = path.join(appDataDir, 'claude-code-sessions');
  const A = 'aaaaaaaa-0000-4000-8000-000000000001',
    OA = 'aaaaaaaa-0000-4000-8000-0000000000a1',
    B = 'bbbbbbbb-0000-4000-8000-000000000002',
    OB = 'bbbbbbbb-0000-4000-8000-0000000000b2';
  fs.mkdirSync(path.join(store, A, OA), { recursive: true });
  fs.mkdirSync(path.join(store, B, OB), { recursive: true });
  const rec = JSON.stringify({
    sessionId: 'local_img',
    cliSessionId: 'cs-img',
    title: 'shots',
    preview: [imgBlock(IMG1), imgBlock(IMG2)],
  });
  fs.writeFileSync(path.join(store, A, OA, 'local_img.json'), rec);
  fs.writeFileSync(
    path.join(store, B, OB, 'local_2.json'),
    JSON.stringify({ sessionId: 'local_2', cliSessionId: 'cs2' }),
  );
  const tdir = path.join(h, '.claude', 'projects', '-work-shots');
  fs.mkdirSync(tdir, { recursive: true });
  const tfile = path.join(tdir, SID + '.jsonl');
  fs.writeFileSync(tfile, imageTranscript());
  const before = sha(fs.readFileSync(tfile));
  const ctx = {
    home: h,
    platform: 'darwin',
    appDataDir: appDataDir,
    configDir: path.join(h, '.config', 'keyflip'),
    now: () => '2026-01-01T00:00:00.000Z',
  };
  const r = consolidate(ctx);
  assert.strictEqual(r.ok, true);
  const copied = path.join(store, B, OB, 'local_img.json');
  assert.ok(fs.existsSync(copied));
  const got = JSON.parse(fs.readFileSync(copied, 'utf8'));
  assert.deepStrictEqual(
    got.preview.map((b) => sha(Buffer.from(b.source.data, 'base64'))),
    [sha(IMG1), sha(IMG2)],
  );
  assert.strictEqual(sha(fs.readFileSync(tfile)), before, 'the shared transcript is never rewritten');
});

test('collect stops at the cap and counts what it did not carry', function () {
  const dir = tmpdir();
  const f = path.join(dir, 't.jsonl');
  fs.writeFileSync(f, imageTranscript());
  const p = transcript.parse(imageTranscript());
  const want = images.wanted(p.messages);
  const all = images.collect(f, want, {});
  assert.strictEqual(all.images.size, 2);
  assert.strictEqual(all.notCarried, 0);
  const one = images.collect(f, want, { maxBytes: IMG1.length });
  assert.strictEqual(one.images.size, 1);
  assert.strictEqual(images.notCarriedLine(one), '1 image not carried (cap)');
  const gone = images.collect(path.join(dir, 'missing.jsonl'), want, {});
  assert.strictEqual(gone.notCarried, 2);
});
