// FAB-5058: `conv forget` must remove a conversation from the main layer *and* the raw layer, keep it
// out of later builds/searches/lists, and stay recoverable. Synthetic fixtures only; a temporary home.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import zlib from 'zlib';
import crypto from 'crypto';
import { spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx } from './helpers.js';
import * as convindex from '../src/convindex.js';
import * as imagevec from '../src/convimagevec.js';
import * as config from '../src/config.js';
import * as convforget from '../src/convforget.js';
import * as convwrites from '../src/convwrites.js';
import * as writeindex from '../src/writeindex.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_KEYFLIP = path.join(__dirname, '..', 'bin', 'keyflip.js');
const SID_C = 'cccccccc-0000-4000-8000-00000000f003';
const ID_C = 'claude:local:' + SID_C;
const MAIN_C = 'capybaragamma main text';
const SHARED_AC = 'sharedwombat listing for second target';

const SID_A = 'aaaaaaaa-0000-4000-8000-00000000f001';
const SID_B = 'bbbbbbbb-0000-4000-8000-00000000f002';
const ID_A = 'claude:local:' + SID_A;
const ID_B = 'claude:local:' + SID_B;
const SHARED = 'sharedquokka listing for the same tool call';
const ONLY_A = 'forgetonlybadger raw text';
const MAIN_A = 'alpacaalpha main text';
const MAIN_B = 'betabeta main text';
const NO_READONLY = process.platform === 'win32' || (process.getuid && process.getuid() === 0);

const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const lines = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

function ctxFor() {
  const ctx = makeCtx();
  ctx.env = {};
  return ctx;
}

function dirOf(ctx) {
  return path.join(ctx.configDir, 'conv-index');
}

function projDir(ctx) {
  return path.join(ctx.home, '.claude', 'projects', '-work-forget');
}

function transcriptRows(sid, mainText, opts) {
  opts = opts || {};
  const t = 't_' + sid.slice(0, 2);
  const extra = opts.thinking ? [{ type: 'thinking', thinking: ONLY_A, signature: 'sig' }] : [];
  return [
    {
      type: 'user',
      timestamp: '2026-04-01T10:00:00.000Z',
      cwd: '/work/forget',
      sessionId: sid,
      message: { role: 'user', content: mainText },
    },
    {
      type: 'assistant',
      timestamp: '2026-04-01T10:00:01.000Z',
      sessionId: sid,
      message: {
        role: 'assistant',
        content: extra.concat([{ type: 'tool_use', id: t, name: 'Bash', input: { command: 'cat sharedquokka' } }]),
      },
    },
    {
      type: 'user',
      timestamp: '2026-04-01T10:00:02.000Z',
      sessionId: sid,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: t, content: SHARED }] },
    },
    {
      type: 'assistant',
      timestamp: '2026-04-01T10:00:03.000Z',
      sessionId: sid,
      message: { role: 'assistant', content: [{ type: 'text', text: 'done ' + sid.slice(0, 2) }] },
    },
  ];
}

function seedPair(ctx) {
  const dir = projDir(ctx);
  fs.mkdirSync(dir, { recursive: true });
  const a = path.join(dir, SID_A + '.jsonl');
  const b = path.join(dir, SID_B + '.jsonl');
  fs.writeFileSync(a, lines(transcriptRows(SID_A, MAIN_A, { thinking: true })));
  fs.writeFileSync(b, lines(transcriptRows(SID_B, MAIN_B)));
  return { a: a, b: b };
}

async function built(ctx) {
  await convindex.build(ctx, {});
  return ctx;
}

function walk(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

function snapshot(ctx) {
  return walk(dirOf(ctx)).map((f) => {
    const rel = path.relative(dirOf(ctx), f);
    const h = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
    return rel + ':' + h;
  });
}

function rawDir(ctx) {
  return convindex.rawCtx(ctx) && path.dirname(convindex.metaPath(convindex.rawCtx(ctx)));
}

function rawRefs(ctx, id) {
  const buf = fs.readFileSync(convindex.rawRefsPath(convindex.rawCtx(ctx), id), 'utf8');
  return buf
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function rawChunkLines(ctx) {
  const out = [];
  for (const f of walk(path.join(rawDir(ctx), 'chunks'))) {
    for (const l of fs.readFileSync(f, 'utf8').split('\n')) if (l.trim()) out.push(JSON.parse(l));
  }
  return out;
}

function trashFiles(ctx) {
  return [path.join(ctx.home, '.local', 'share', 'Trash', 'files'), path.join(ctx.home, '.Trash')].reduce(
    (acc, d) => acc.concat(walk(d)),
    [],
  );
}

function writeLock(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(body) + '\n', { mode: 0o600 });
}

test('K1: a confirmed forget leaves no id, title or own text anywhere under conv-index/', async function () {
  const ctx = await built(ctxFor());
  const files = seedPair(ctx);
  await convindex.build(ctx, {});
  const h = sha(SHARED);
  assert.ok(
    rawChunkLines(ctx).some((c) => c.ih === h),
    'the shared output was stored',
  );

  const plan = convindex.forget(ctx, ID_A, {});
  assert.strictEqual(plan.removed, false);
  assert.ok(plan.layers.includes('main') && plan.layers.includes('raw'));

  const done = convindex.forget(ctx, ID_A, { confirm: true });
  assert.strictEqual(done.removed, true);
  assert.ok(fs.existsSync(files.a), 'the source transcript is not touched');

  for (const f of walk(dirOf(ctx))) {
    const buf = fs.readFileSync(f);
    assert.ok(!buf.includes(ID_A), path.relative(dirOf(ctx), f) + ' still names the id');
    assert.ok(!buf.includes(MAIN_A), path.relative(dirOf(ctx), f) + ' still holds the title/text');
    assert.ok(!buf.includes(ONLY_A), path.relative(dirOf(ctx), f) + ' still holds the raw-only text');
    assert.ok(!buf.includes(SID_A), path.relative(dirOf(ctx), f) + ' still holds the session id');
  }
  const forgotten = JSON.parse(fs.readFileSync(convindex.forgottenPath(ctx, dirOf), 'utf8'));
  assert.ok(forgotten.keys[convindex.keyOf(ID_A)], 'the key is remembered');
  assert.ok(!JSON.stringify(forgotten).includes(ID_A), 'only keyOf(id) is stored');

  assert.throws(() => convindex.loadFromIndex(ctx, ID_A), /no conversation/);
  const ids = convindex.catalog(ctx).conversations.map((r) => r.id);
  assert.ok(!ids.includes(ID_A));
});

test('K2: a rebuild and a growing transcript cannot bring the conversation back', async function () {
  const ctx = ctxFor();
  const files = seedPair(ctx);
  await convindex.build(ctx, {});
  convindex.forget(ctx, ID_A, { confirm: true });

  fs.appendFileSync(
    files.a,
    lines([
      {
        type: 'user',
        timestamp: '2026-04-01T10:00:09.000Z',
        sessionId: SID_A,
        message: { role: 'user', content: MAIN_A + ' growth after forget' },
      },
    ]),
  );
  await convindex.build(ctx, {});

  assert.strictEqual((await convindex.search(ctx, 'alpacaalpha', { mode: 'lexical' })).hits.length, 0);
  assert.strictEqual((await convindex.search(ctx, 'forgetonlybadger', { mode: 'lexical', raw: true })).hits.length, 0);
  const ids = convindex.catalog(ctx).conversations.map((r) => r.id);
  assert.ok(!ids.includes(ID_A), 'conv list/show no longer resolves it');
  assert.ok(ids.includes(ID_B), 'the other conversation is still listed');
  const main = JSON.parse(fs.readFileSync(convindex.metaPath(ctx), 'utf8'));
  assert.strictEqual(main.sources[ID_A], undefined);
});

test('K3: index files move to the temporary home Trash and nothing is deleted in place', async function () {
  const ctx = ctxFor();
  seedPair(ctx);
  await convindex.build(ctx, {});
  const chunkA = convindex.chunkPath(ctx, ID_A);
  assert.ok(fs.existsSync(chunkA));

  convindex.forget(ctx, ID_A, { confirm: true });
  assert.strictEqual(fs.existsSync(chunkA), false);
  const landed = trashFiles(ctx).filter((f) => fs.readFileSync(f).includes(MAIN_A));
  assert.ok(landed.length >= 1, 'the chunk file is in the home Trash, not removed');
  assert.ok(trashFiles(ctx).some((f) => path.basename(f).length > 0));
});

test('K4: a shared raw item stays under the second owner and remains searchable', async function () {
  const ctx = ctxFor();
  seedPair(ctx);
  await convindex.build(ctx, {});
  const h = sha(SHARED);
  const before = rawChunkLines(ctx).filter((c) => c.ih === h);
  assert.strictEqual(before.length, 1, 'stored once before the forget');

  convindex.forget(ctx, ID_A, { confirm: true });

  const after = rawChunkLines(ctx).filter((c) => c.ih === h);
  assert.strictEqual(after.length, 1, 'still stored once, now under the second owner');
  const refB = rawRefs(ctx, ID_B).find((r) => r.h === h);
  assert.ok(refB, 'the second conversation still references it');
  assert.strictEqual(refB.o, 1, 'the second conversation now owns it');
  const found = await convindex.search(ctx, 'sharedquokka', { mode: 'lexical', raw: true });
  assert.ok(
    found.hits.some((hit) => hit.id === ID_B),
    'the second owner keeps searching it',
  );
  assert.ok(!found.hits.some((hit) => hit.id === ID_A));
  assert.ok(fs.existsSync(convindex.chunkPath(convindex.rawCtx(ctx), ID_B)));
});

test('K5: a conversation that only the raw layer still names can be forgotten by id', async function () {
  const ctx = ctxFor();
  seedPair(ctx);
  await convindex.build(ctx, {});
  const mainFile = convindex.metaPath(ctx);
  const main = JSON.parse(fs.readFileSync(mainFile, 'utf8'));
  delete main.sources[ID_A];
  fs.writeFileSync(mainFile, JSON.stringify(main));
  assert.strictEqual((await convindex.search(ctx, 'alpacaalpha', { mode: 'lexical' })).hits.length, 0);
  assert.strictEqual((await convindex.search(ctx, 'forgetonlybadger', { mode: 'lexical', raw: true })).hits.length, 1);

  const r = convindex.forget(ctx, ID_A, { confirm: true });
  assert.strictEqual(r.removed, true);
  assert.deepStrictEqual(r.layers, ['raw']);
  const raw = JSON.parse(fs.readFileSync(convindex.metaPath(convindex.rawCtx(ctx)), 'utf8'));
  assert.strictEqual(raw.sources[ID_A], undefined);
  assert.strictEqual((await convindex.search(ctx, 'forgetonlybadger', { mode: 'lexical', raw: true })).hits.length, 0);
});

test('K6: each busy lock and an unusable Trash change nothing, exit non-zero, and name the reason', async function () {
  const ctx = await built(ctxFor());
  seedPair(ctx);
  await convindex.build(ctx, {});
  const id = ID_A;
  const before = snapshot(ctx);

  const holder = spawn(process.execPath, ['-e', 'setTimeout(function () {}, 60000)'], { stdio: 'ignore' });
  try {
    const cases = [
      {
        name: 'build.lock',
        file: path.join(dirOf(ctx), 'build.lock'),
        body: { pid: holder.pid, startedAt: new Date().toISOString(), token: String(process.pid) },
      },
      {
        name: 'raw/build.lock',
        file: path.join(dirOf(ctx), 'raw', 'build.lock'),
        body: { pid: holder.pid, startedAt: new Date().toISOString(), token: String(process.pid) },
      },
      {
        name: 'meta.lock',
        file: path.join(dirOf(ctx), 'meta.lock'),
        body: { pid: holder.pid, updatedAt: Date.now(), token: String(process.pid) },
      },
      {
        name: 'raw/meta.lock',
        file: path.join(dirOf(ctx), 'raw', 'meta.lock'),
        body: { pid: holder.pid, updatedAt: Date.now(), token: String(process.pid) },
      },
    ];
    for (const c of cases) {
      writeLock(c.file, c.body);
      try {
        let vt = 100000;
        const vtStart = vt;
        assert.throws(
          () =>
            convindex.forget(ctx, id, {
              confirm: true,
              clock: () => vt,
              sleepSync: (ms) => {
                vt += ms;
              },
            }),
          (e) => {
            assert.match(e.message, new RegExp(c.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
            return true;
          },
        );
        assert.ok(vt - vtStart >= 10000, c.name + ' waited 10s before giving up');
        assert.ok(!fs.existsSync(convindex.forgottenPath(ctx, dirOf)), 'nothing was remembered either');
      } finally {
        fs.rmSync(c.file, { force: true });
      }
      assert.deepStrictEqual(snapshot(ctx), before, c.name + ' changed the index');
    }
  } finally {
    holder.kill('SIGKILL');
  }

  if (!NO_READONLY) {
    const trash = path.join(ctx.home, '.local', 'share', 'Trash', 'files');
    fs.mkdirSync(trash, { recursive: true });
    fs.chmodSync(trash, 0o500);
    try {
      assert.throws(() => convindex.forget(ctx, id, { confirm: true }), /Trash/);
      assert.ok(!fs.existsSync(convindex.forgottenPath(ctx, dirOf)));
      assert.deepStrictEqual(snapshot(ctx), before, 'an unusable Trash changed the index');
    } finally {
      fs.chmodSync(trash, 0o755);
    }
  }
});

test('K7: a second forget converges, and a pre-written key is the same as crashing right after it', async function () {
  const ctx = await built(ctxFor());
  seedPair(ctx);
  await convindex.build(ctx, {});
  const h = sha(SHARED);
  convindex.forget(ctx, ID_A, { confirm: true });
  const first = rawChunkLines(ctx).filter((c) => c.ih === h);
  assert.strictEqual(first.length, 1);

  assert.throws(() => convindex.forget(ctx, ID_A, { confirm: true }), /no conversation/);
  assert.strictEqual(rawChunkLines(ctx).filter((c) => c.ih === h).length, 1, 'no duplicate chunk');
  assert.strictEqual(rawRefs(ctx, ID_B).filter((r) => r.h === h).length, 1, 'no duplicate reference');

  const ctx2 = ctxFor();
  seedPair(ctx2);
  await convindex.build(ctx2, {});
  const keys = { keys: {} };
  keys.keys[convindex.keyOf(ID_A)] = '2026-04-01T00:00:00.000Z';
  fs.mkdirSync(path.dirname(convindex.forgottenPath(ctx2, dirOf)), { recursive: true });
  fs.writeFileSync(convindex.forgottenPath(ctx2, dirOf), JSON.stringify(keys));
  const r = convindex.forget(ctx2, ID_A, { confirm: true });
  assert.strictEqual(r.removed, true);
  assert.strictEqual(rawChunkLines(ctx2).filter((c) => c.ih === h).length, 1, 'no duplicate chunk');
  assert.ok(
    (await convindex.search(ctx2, 'sharedquokka', { mode: 'lexical', raw: true })).hits.some((x) => x.id === ID_B),
  );
});

test('K8: --undo plus a build restores the conversation, and a broken file stops the build', async function () {
  const ctx = await built(ctxFor());
  seedPair(ctx);
  await convindex.build(ctx, {});
  convindex.forget(ctx, ID_A, { confirm: true });
  assert.strictEqual((await convindex.search(ctx, 'alpacaalpha', { mode: 'lexical' })).hits.length, 0);

  const undo = convindex.forget(ctx, ID_A, { undo: true });
  assert.strictEqual(undo.undone, true);
  assert.ok(
    !fs.existsSync(convindex.forgottenPath(ctx, dirOf)) ||
      !fs.readFileSync(convindex.forgottenPath(ctx, dirOf), 'utf8').includes(convindex.keyOf(ID_A)),
  );

  await convindex.build(ctx, {});
  const hits = (await convindex.search(ctx, 'alpacaalpha', { mode: 'lexical' })).hits;
  assert.ok(hits.length >= 1);
  assert.strictEqual(hits[0].id, ID_A);
  assert.ok(convindex.catalog(ctx).conversations.some((r) => r.id === ID_A));

  fs.writeFileSync(convindex.forgottenPath(ctx, dirOf), '{not json');
  await assert.rejects(() => convindex.build(ctx, {}), /unreadable/);
  assert.throws(() => convindex.forget(ctx, ID_B, { confirm: true }), /unreadable/);
});

test('K9: without --confirm nothing on disk changes', async function () {
  const ctx = await built(ctxFor());
  seedPair(ctx);
  await convindex.build(ctx, {});
  const before = snapshot(ctx);
  const plan = convindex.forget(ctx, ID_A, { undo: false });
  assert.strictEqual(plan.removed, false);
  assert.deepStrictEqual(snapshot(ctx), before);
  assert.strictEqual(fs.existsSync(convindex.forgottenPath(ctx, dirOf)), false);
});

// ---- FAB-5058 Round 2 helpers ---------------------------------------------------------------
function png(w, h) {
  const b = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}

function imgVecOf(hash) {
  const n = parseInt(hash.slice(0, 2), 16) % 3;
  const v = [0, 0, 0, 0];
  v[n] = 1;
  return v;
}

function snapshotDir(root) {
  // A search summary (FAB-4937) is made again from meta.json whenever it is missing or old, so a stop may leave the
  // tree without one. What it must never do is name a forgotten conversation: summariesNaming().
  return walk(root)
    .filter((f) => path.basename(f) !== 'search-summary.json')
    .sort()
    .map((f) => {
      const rel = path.relative(root, f);
      const h = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
      return rel + ':' + h;
    });
}

function summariesNaming(root, id) {
  return walk(root).filter((f) => f.includes('search-summary.json') && fs.readFileSync(f).includes(id));
}

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) copyTree(s, d);
    else {
      fs.copyFileSync(s, d);
      fs.chmodSync(d, fs.statSync(s).mode & 0o777);
    }
  }
}

function runCli(ctx, args, extraEnv) {
  const env = Object.assign(
    {},
    process.env,
    {
      HOME: ctx.home,
      USERPROFILE: ctx.home,
      XDG_CONFIG_HOME: path.join(ctx.home, '.config'),
      KEYFLIP_CONFIG_DIR: ctx.configDir,
      APPDATA: path.join(ctx.home, 'AppData', 'Roaming'),
      CODEX_HOME: path.join(ctx.home, '.codex'),
      KEYFLIP_TEST_CLAUDE: 'stopped',
      KEYFLIP_TEST_OFFLINE: '1',
    },
    extraEnv || {},
  );
  return new Promise(function (resolve) {
    const child = spawn(process.execPath, [BIN_KEYFLIP].concat(args), {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('exit', (code) => resolve({ code, out, err }));
  });
}

function fakeEmbedHttpServer(queryVec) {
  return new Promise(function (resolve) {
    const srv = http.createServer(function (req, res) {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', function () {
        const parsed = JSON.parse(body || '{}');
        const first = parsed.input && parsed.input[0];
        let vec = queryVec || [1, 0, 0, 0];
        if (first && typeof first === 'object' && first.image) {
          vec = imgVecOf(sha(Buffer.from(first.image, 'base64')));
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ embeddings: [vec] }));
      });
    });
    srv.listen(0, '127.0.0.1', function () {
      const addr = srv.address();
      resolve({
        url: 'http://127.0.0.1:' + addr.port + '/api/embed',
        close: () => new Promise((r) => srv.close(r)),
      });
    });
  });
}

function imageBlock(buf) {
  return {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: buf.toString('base64') },
  };
}

async function seedPairWithImages(ctx) {
  const dir = projDir(ctx);
  fs.mkdirSync(dir, { recursive: true });
  const imgOnlyA = png(111, 222);
  const imgShared = png(333, 444);
  const hashOnlyA = sha(imgOnlyA);
  const hashShared = sha(imgShared);

  const rowsA = transcriptRows(SID_A, MAIN_A, { thinking: true });
  rowsA[0].message.content = [{ type: 'text', text: MAIN_A }, imageBlock(imgOnlyA), imageBlock(imgShared)];
  const rowsB = transcriptRows(SID_B, MAIN_B);
  rowsB[0].message.content = [{ type: 'text', text: MAIN_B }, imageBlock(imgShared)];

  const a = path.join(dir, SID_A + '.jsonl');
  const b = path.join(dir, SID_B + '.jsonl');
  fs.writeFileSync(a, lines(rowsA));
  fs.writeFileSync(b, lines(rowsB));
  await convindex.build(ctx, {});

  const post = async function (_url, body) {
    const first = body.input && body.input[0];
    if (typeof first === 'string') return { embeddings: [imgVecOf(hashShared)] };
    const buf = Buffer.from(first.image, 'base64');
    return { embeddings: [imgVecOf(sha(buf))] };
  };
  await imagevec.run(ctx, { post, duty: 100, sleep: async () => {}, embedModel: 'test/img-space-1' });
  await imagevec.run(ctx, { post, duty: 100, sleep: async () => {}, embedModel: 'test/img-space-2' });
  return { a, b, imgOnlyA, imgShared, hashOnlyA, hashShared, post };
}

function seedTripleTwoTargets(ctx) {
  const dir = projDir(ctx);
  fs.mkdirSync(dir, { recursive: true });
  const rowsA = [
    {
      type: 'user',
      timestamp: '2026-04-01T10:00:00.000Z',
      cwd: '/work/forget',
      sessionId: SID_A,
      message: { role: 'user', content: MAIN_A },
    },
    {
      type: 'assistant',
      timestamp: '2026-04-01T10:00:01.000Z',
      sessionId: SID_A,
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 't_a1', name: 'Bash', input: { command: 'echo 1' } },
          { type: 'tool_use', id: 't_a2', name: 'Bash', input: { command: 'echo 2' } },
        ],
      },
    },
    {
      type: 'user',
      timestamp: '2026-04-01T10:00:02.000Z',
      sessionId: SID_A,
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 't_a1', content: SHARED },
          { type: 'tool_result', tool_use_id: 't_a2', content: SHARED_AC },
        ],
      },
    },
  ];
  const rowsB = transcriptRows(SID_B, MAIN_B);
  const rowsC = [
    {
      type: 'user',
      timestamp: '2026-04-01T10:00:00.000Z',
      cwd: '/work/forget',
      sessionId: SID_C,
      message: { role: 'user', content: MAIN_C },
    },
    {
      type: 'assistant',
      timestamp: '2026-04-01T10:00:01.000Z',
      sessionId: SID_C,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 't_c1', name: 'Bash', input: { command: 'echo 2' } }],
      },
    },
    {
      type: 'user',
      timestamp: '2026-04-01T10:00:02.000Z',
      sessionId: SID_C,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't_c1', content: SHARED_AC }] },
    },
  ];
  fs.writeFileSync(path.join(dir, SID_A + '.jsonl'), lines(rowsA));
  fs.writeFileSync(path.join(dir, SID_B + '.jsonl'), lines(rowsB));
  fs.writeFileSync(path.join(dir, SID_C + '.jsonl'), lines(rowsC));
}

// ---- FAB-5058 Round 2 tests (K1-K8, D6, D7) ------------------------------------------------
test('FAB-5058 R2-K1: exclusive image moves to Trash and leaves image-vectors; shared image stays under B only; search omits forgotten A', async function () {
  const ctx = ctxFor();
  const s = await seedPairWithImages(ctx);
  config.set(ctx, 'conv.imageEmbedModel', 'test/img-space-1');

  // Seed refused.jsonl (space + global) and quarantine.json referencing hashOnlyA.
  const spaces = imagevec.listSpaces(ctx);
  assert.strictEqual(spaces.length, 2, 'two image spaces seeded');
  for (const sp of spaces) {
    fs.writeFileSync(
      path.join(sp.dir, 'refused.jsonl'),
      JSON.stringify({ hash: s.hashOnlyA, reason: 'test-refused', at: '2026-04-01T00:00:00.000Z' }) + '\n',
      { mode: 0o600 },
    );
  }
  fs.writeFileSync(
    path.join(imagevec.rootDir(ctx), 'refused.jsonl'),
    JSON.stringify({ hash: s.hashOnlyA, reason: 'test-global', at: '2026-04-01T00:00:00.000Z' }) + '\n',
    { mode: 0o600 },
  );
  fs.writeFileSync(
    imagevec.quarantinePath(ctx),
    JSON.stringify({
      version: 1,
      strikes: { [s.hashOnlyA]: { runs: 1, attempts: 1, reason: 'http-500', at: '2026-04-01T00:00:00.000Z' } },
      quarantined: {},
    }),
    { mode: 0o600 },
  );

  // Plan without --confirm reports imageCount === 1.
  const plan = convindex.forget(ctx, ID_A, {});
  assert.strictEqual(plan.imageCount, 1, 'plan must report 1 image would go');
  const cliPlan = await runCli(ctx, ['conv', 'forget', ID_A]);
  assert.strictEqual(cliPlan.code, 0, cliPlan.err);
  assert.match(cliPlan.out, /1 image/);

  // Direct imagevec.search omits a forgotten conversation while its row still exists in meta.json.
  const cloneHome = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-forget-r2k1-clone-'));
  copyTree(ctx.home, cloneHome);
  const cloneCtx = makeCtx({ home: cloneHome });
  cloneCtx.env = {};
  const fMap = new Map([[convindex.keyOf(ID_A), '2026-04-01T00:00:00.000Z']]);
  convforget.writeForgotten(cloneCtx, () => dirOf(cloneCtx), fMap);
  const directSearch = await imagevec.search(cloneCtx, 'diagram', {
    post: s.post,
    embedModel: 'test/img-space-1',
    limit: 10,
  });
  assert.strictEqual(directSearch.ok, true);
  for (const hit of directSearch.hits) {
    assert.ok(!hit.conversations.some((c) => c.id === ID_A), 'imagevec.search must omit forgotten A while row exists');
  }
  const sharedHit = directSearch.hits.find((h) => h.hash === s.hashShared);
  assert.ok(sharedHit && sharedHit.conversations.some((c) => c.id === ID_B), 'shared image stays under B');

  // Unreadable rowless chunk file keeps the image and names the file.
  if (!NO_READONLY) {
    const uHome = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-forget-r2k1-unread-'));
    copyTree(ctx.home, uHome);
    const uCtx = makeCtx({ home: uHome });
    uCtx.env = {};
    const orphanChunk = path.join(dirOf(uCtx), 'chunks', 'deadbeef00000001.jsonl');
    fs.writeFileSync(
      orphanChunk,
      JSON.stringify({ text: 'orphan [image: image/png, #' + s.hashOnlyA.slice(0, 16) + ']' }) + '\n',
    );
    fs.chmodSync(orphanChunk, 0o000);
    try {
      const uRes = convindex.forget(uCtx, ID_A, { confirm: true });
      assert.strictEqual(
        fs.existsSync(path.join(uCtx.configDir, 'images', s.hashOnlyA + '.png')),
        true,
        'unreadable chunk keeps image',
      );
      assert.ok(
        Array.isArray(uRes.unreadableChunkFiles) && uRes.unreadableChunkFiles.includes(orphanChunk),
        'unreadable chunk file is named',
      );
      assert.ok(
        Array.isArray(uRes.leftOnDisk) && uRes.leftOnDisk.some((l) => l.file === orphanChunk),
        'leftOnDisk names unreadable chunk file',
      );
    } finally {
      fs.chmodSync(orphanChunk, 0o600);
    }
  }

  // Readable rowless chunk file referencing imgOnlyA also keeps the image cleanly.
  const rHome = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-forget-r2k1-rowless-'));
  copyTree(ctx.home, rHome);
  const rCtx = makeCtx({ home: rHome });
  rCtx.env = {};
  const rowlessChunk = path.join(dirOf(rCtx), 'chunks', 'deadbeef00000002.jsonl');
  fs.writeFileSync(rowlessChunk, JSON.stringify({ text: 'rowless', images: [{ hash: s.hashOnlyA }] }) + '\n');
  const rRes = convindex.forget(rCtx, ID_A, { confirm: true });
  assert.strictEqual(rRes.removed, true);
  assert.strictEqual(
    fs.existsSync(path.join(rCtx.configDir, 'images', s.hashOnlyA + '.png')),
    true,
    'rowless readable chunk keeps image',
  );

  // Now perform the clean confirmed forget of A on ctx.
  const done = convindex.forget(ctx, ID_A, { confirm: true });
  assert.strictEqual(done.removed, true);

  // Exclusive image file is in ONE keyflip-forget-* folder in Trash and in NO file under configDir.
  const trashedBundles = trashFiles(ctx).filter((f) => path.relative(ctx.home, f).includes('keyflip-forget-'));
  assert.ok(
    trashedBundles.some((f) => path.basename(f) === s.hashOnlyA + '.png'),
    'exclusive image landed in Trash bundle',
  );
  for (const f of walk(ctx.configDir)) {
    const buf = fs.readFileSync(f);
    assert.ok(
      !buf.includes(s.hashOnlyA),
      path.relative(ctx.configDir, f) + ' still holds full hash of exclusive image',
    );
    assert.ok(
      !buf.includes(s.hashOnlyA.slice(0, 16)),
      path.relative(ctx.configDir, f) + ' still holds short hash of exclusive image',
    );
  }
  // Every image-vectors space has only the shared image left.
  for (const sp of imagevec.listSpaces(ctx)) {
    assert.strictEqual(sp.rows, 1, 'space ' + sp.model + ' keeps only 1 row');
    assert.strictEqual(fs.statSync(path.join(sp.dir, 'vectors.f32')).size, sp.dims * 4);
  }
  // Shared image file and B's reference stay.
  assert.strictEqual(fs.existsSync(path.join(ctx.configDir, 'images', s.hashShared + '.png')), true);
  const refs = JSON.parse(fs.readFileSync(imagevec.refsPath(ctx), 'utf8'));
  assert.strictEqual(refs.bySource[ID_A], undefined);
  assert.ok(refs.byImage[s.hashShared] && refs.byImage[s.hashShared].every((r) => r.id === ID_B));
  assert.strictEqual(refs.byImage[s.hashOnlyA], undefined);

  // CLI `conv search --images` finds the shared image under B only.
  const srv = await fakeEmbedHttpServer(imgVecOf(s.hashShared));
  config.set(ctx, 'conv.imageEmbedUrl', srv.url);
  try {
    const sr = await runCli(ctx, ['conv', 'search', 'screenshot', '--images', '--json']);
    assert.strictEqual(sr.code, 0, sr.err);
    const parsed = JSON.parse(sr.out);
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.hits.length, 1);
    assert.strictEqual(parsed.hits[0].hash, s.hashShared);
    assert.ok(parsed.hits[0].conversations.every((c) => c.id === ID_B));
  } finally {
    await srv.close();
  }
});

test('FAB-5058 R2-K2: running image embedding (run.lock) exits 1 and changes nothing on disk', async function () {
  const ctx = ctxFor();
  await seedPairWithImages(ctx);
  const lockFile = path.join(imagevec.rootDir(ctx), 'run.lock');
  const holder = spawn(process.execPath, ['-e', 'setTimeout(function () {}, 60000)'], { stdio: 'ignore' });
  try {
    writeLock(lockFile, { pid: holder.pid, token: String(process.pid), at: new Date().toISOString() });
    const beforeIndex = snapshotDir(dirOf(ctx));
    const beforeImages = snapshotDir(path.join(ctx.configDir, 'images'));
    const res = await runCli(ctx, ['conv', 'forget', ID_A, '--confirm']);
    assert.strictEqual(res.code, 1, 'must exit 1 when run.lock is held');
    assert.match(res.out + res.err, /run\.lock/);
    assert.deepStrictEqual(snapshotDir(dirOf(ctx)), beforeIndex, 'conv-index unchanged on disk');
    assert.deepStrictEqual(snapshotDir(path.join(ctx.configDir, 'images')), beforeImages, 'images unchanged on disk');
  } finally {
    holder.kill('SIGKILL');
  }
});

test('FAB-5058 R2-K3: stopping after every write and rename of forget hides A immediately and second forget converges to exact undisturbed tree', async function () {
  const fixedNow = '2026-04-01T12:00:00.000Z';
  const baseHome = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-forget-r2k3-base-'));
  const baseCtx = makeCtx({ home: baseHome, now: () => fixedNow });
  baseCtx.env = {};
  const s = await seedPairWithImages(baseCtx);

  // Undisturbed reference run.
  const refHome = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-forget-r2k3-ref-'));
  copyTree(baseHome, refHome);
  const refCtx = makeCtx({ home: refHome, now: () => fixedNow });
  refCtx.env = {};
  const refRes = convindex.forget(refCtx, ID_A, { confirm: true });
  assert.strictEqual(refRes.removed, true);
  const refSnap = snapshotDir(refCtx.configDir);

  // Helper runner script spawned per stop index so crashes are genuine hard exits (no catch/finally).
  const helperScript = [
    "import fs from 'fs';",
    "import path from 'path';",
    'import * as convindex from ' + JSON.stringify(path.join(__dirname, '..', 'src', 'convindex.js')) + ';',
    'const [home, id, targetStr, mode] = process.argv.slice(2);',
    'const target = Number(targetStr);',
    'const fixedNow = ' + JSON.stringify(fixedNow) + ';',
    'const ops = [];',
    'let count = 0;',
    'const ignore = (p) => { const s = String(p || ""); return /(?:^|\\/)[^/]*\\.lock(?:\\.|$)/.test(s) || s.includes(".keyflip-forget-probe-"); };',
    'function record(kind, p) {',
    '  if (ignore(p)) return;',
    '  count++;',
    '  ops.push({ n: count, kind, p: String(p) });',
    '  if (mode === "crash" && count === target) { process.stdout.write(JSON.stringify(ops)); process.exit(99); }',
    '}',
    'const origW = fs.writeFileSync.bind(fs);',
    'const origA = fs.appendFileSync.bind(fs);',
    'const origR = fs.renameSync.bind(fs);',
    'const origT = fs.truncateSync.bind(fs);',
    'fs.writeFileSync = (p, ...rest) => { const r = origW(p, ...rest); record("write", p); return r; };',
    'fs.appendFileSync = (p, ...rest) => { const r = origA(p, ...rest); record("append", p); return r; };',
    'fs.renameSync = (from, to) => { const r = origR(from, to); record("rename", to); return r; };',
    'fs.truncateSync = (p, ...rest) => { const r = origT(p, ...rest); record("truncate", p); return r; };',
    'const ctx = { home, platform: "linux", env: {}, configDir: path.join(home, ".config", "keyflip"), claudeDir: path.join(home, ".claude"), now: () => fixedNow };',
    'convindex.forget(ctx, id, { confirm: true });',
    'if (mode === "count") process.stdout.write(JSON.stringify(ops));',
  ].join('\n');
  const scriptFile = path.join(os.tmpdir(), 'keyflip-forget-r2k3-driver-' + process.pid + '.mjs');
  fs.writeFileSync(scriptFile, helperScript);

  const runDriver = (home, target, mode) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [scriptFile, home, ID_A, String(target), mode], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('exit', (code) => resolve({ code, out, err }));
    });

  // Count all writes/renames.
  const countHome = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-forget-r2k3-cnt-'));
  copyTree(baseHome, countHome);
  const countRes = await runDriver(countHome, 0, 'count');
  assert.strictEqual(countRes.code, 0, countRes.err);
  const ops = JSON.parse(countRes.out);
  assert.ok(ops.length >= 10, 'expected >= 10 write/rename ops, got ' + ops.length);
  const forgottenOpIdx = ops.findIndex((o) => o.kind === 'rename' && o.p.endsWith('forgotten.json'));
  assert.ok(forgottenOpIdx >= 0, 'forgotten.json rename op must exist');
  // The last rename of a meta.json ends the forget; only the search summary made from it comes after.
  const lastMetaStep = ops.findLastIndex((o) => o.kind === 'rename' && path.basename(o.p) === 'meta.json') + 1;
  assert.ok(ops.slice(lastMetaStep).every((o) => o.p.includes('search-summary.json')));

  for (let k = 1; k <= ops.length; k++) {
    const kHome = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-forget-r2k3-s' + k + '-'));
    copyTree(baseHome, kHome);
    const crash = await runDriver(kHome, k, 'crash');
    assert.strictEqual(crash.code, 99, 'step ' + k + ' (' + ops[k - 1].kind + ' ' + ops[k - 1].p + '): ' + crash.err);

    const kCtx = makeCtx({ home: kHome, now: () => fixedNow });
    kCtx.env = {};

    if (k >= forgottenOpIdx + 1) {
      const probeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-forget-r2k3-p' + k + '-'));
      copyTree(kHome, probeHome);
      const probeCtx = makeCtx({ home: probeHome, now: () => fixedNow });
      probeCtx.env = {};
      assert.strictEqual(
        (await convindex.search(probeCtx, 'alpacaalpha', { mode: 'lexical' })).hits.length,
        0,
        'step ' + k + ' main search leaked A',
      );
      assert.strictEqual(
        (await convindex.search(probeCtx, 'forgetonlybadger', { mode: 'lexical', raw: true })).hits.length,
        0,
        'step ' + k + ' raw search leaked A',
      );
      const midImg = await imagevec.search(probeCtx, 'diagram', {
        post: s.post,
        embedModel: 'test/img-space-1',
        limit: 10,
      });
      assert.ok(
        midImg.hits.every((h) => h.conversations.every((c) => c.id !== ID_A)),
        'step ' + k + ' image search leaked A',
      );
    }

    if (k < lastMetaStep) {
      const r2 = convindex.forget(kCtx, ID_A, { confirm: true });
      assert.strictEqual(r2.removed, true, 'second forget after step ' + k + ' must converge');
      assert.deepStrictEqual(
        snapshotDir(kCtx.configDir),
        refSnap,
        'step ' +
          k +
          ' (' +
          ops[k - 1].kind +
          ' ' +
          path.basename(ops[k - 1].p) +
          ') did not converge to undisturbed tree',
      );
    } else {
      // After the final meta.json rename, the forget already completed cleanly;
      // only the dead process's lock files remain (taken over on the next lock claim).
      assert.throws(
        () => convindex.forget(kCtx, ID_A, { confirm: true }),
        (e) => e && e.code === 'CONV_NOT_FOUND',
        'second forget after final step ' + k + ' sees conversation already gone',
      );
      const noLocks = (snap) => snap.filter((entry) => !/\.lock:|search-summary\.json\.tmp-/.test(entry));
      assert.deepStrictEqual(
        noLocks(snapshotDir(kCtx.configDir)),
        noLocks(refSnap),
        'step ' +
          k +
          ' (' +
          ops[k - 1].kind +
          ' ' +
          path.basename(ops[k - 1].p) +
          ') did not converge to undisturbed tree',
      );
    }
    assert.deepStrictEqual(summariesNaming(kCtx.configDir, ID_A), [], 'step ' + k + ' left A in a search summary');
    assert.ok(
      (await convindex.search(kCtx, 'sharedquokka', { mode: 'lexical', raw: true })).hits.some((h) => h.id === ID_B),
      'step ' + k + ' lost shared raw text for B',
    );
    const endImg = await imagevec.search(kCtx, 'diagram', { post: s.post, embedModel: 'test/img-space-1', limit: 10 });
    assert.ok(
      endImg.hits.some((h) => h.hash === s.hashShared && h.conversations.some((c) => c.id === ID_B)),
      'step ' + k + ' lost shared image for B',
    );
  }
});

test('FAB-5058 R2-K4: applyReassign failure at second target restores both targets byte-for-byte and changes nothing else', async function () {
  const ctx = ctxFor();
  seedTripleTwoTargets(ctx);
  await convindex.build(ctx, {});
  const before = snapshotDir(ctx.configDir);

  let targetWrites = 0;
  const origWriteFileSync = fs.writeFileSync;
  const rdir = rawDir(ctx);
  const bKey = convindex.keyOf(ID_B);
  const cKey = convindex.keyOf(ID_C);
  const origAppend = fs.appendFileSync;
  fs.appendFileSync = function (file, ...rest) {
    const f = String(file);
    if (f.startsWith(rdir) && (f.includes(bKey) || f.includes(cKey)) && f.endsWith('.jsonl')) {
      targetWrites++;
      if (targetWrites === 2) {
        throw new Error('simulated failure on second target');
      }
    }
    return origAppend.call(this, file, ...rest);
  };
  try {
    assert.throws(() => convindex.forget(ctx, ID_A, { confirm: true }), /simulated failure on second target/);
  } finally {
    fs.appendFileSync = origAppend;
    fs.writeFileSync = origWriteFileSync;
  }

  assert.deepStrictEqual(
    snapshotDir(ctx.configDir),
    before,
    'both targets and entire configDir must be byte-for-byte unchanged',
  );
  assert.strictEqual(fs.existsSync(convindex.forgottenPath(ctx, dirOf)), false);
  assert.strictEqual(trashFiles(ctx).length, 0);
});

test('FAB-5058 R2-K5: concurrent forget A and undo B 20 times loses no key', async function () {
  const ctx = ctxFor();
  seedTripleTwoTargets(ctx);
  await convindex.build(ctx, {});

  // Seed C as permanently forgotten so forgotten.json always holds C.
  const baseKeys = new Map([[convindex.keyOf(ID_C), '2026-04-01T00:00:00.000Z']]);
  convforget.writeForgotten(ctx, () => dirOf(ctx), baseKeys);

  // Save clean index snapshot of A's rows/files so each iteration resets quickly.
  const savedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-forget-r2k5-seed-'));
  copyTree(ctx.home, savedHome);

  const workerScript = [
    "import path from 'path';",
    'import * as convindex from ' + JSON.stringify(path.join(__dirname, '..', 'src', 'convindex.js')) + ';',
    'const [home, action, id] = process.argv.slice(2);',
    'const ctx = { home, platform: "linux", env: {}, configDir: path.join(home, ".config", "keyflip"), claudeDir: path.join(home, ".claude"), now: () => "2026-04-01T12:00:00.000Z" };',
    'convindex.forget(ctx, id, action === "undo" ? { undo: true } : { confirm: true });',
  ].join('\n');
  const scriptFile = path.join(os.tmpdir(), 'keyflip-forget-r2k5-worker-' + process.pid + '.mjs');
  fs.writeFileSync(scriptFile, workerScript);

  const runOne = (home, action, id) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [scriptFile, home, action, id], { stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      child.stderr.on('data', (d) => (err += d));
      child.on('exit', (code) => resolve({ code, err }));
    });

  for (let i = 0; i < 20; i++) {
    const iterHome = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-forget-r2k5-i' + i + '-'));
    copyTree(savedHome, iterHome);
    const iterCtx = ctxFor();
    iterCtx.home = iterHome;
    iterCtx.configDir = path.join(iterHome, '.config', 'keyflip');
    convforget.writeForgotten(
      iterCtx,
      () => dirOf(iterCtx),
      new Map([
        [convindex.keyOf(ID_B), '2026-04-01T00:00:00.000Z'],
        [convindex.keyOf(ID_C), '2026-04-01T00:00:00.000Z'],
      ]),
    );
    const [resA, resB] = await Promise.all([runOne(iterHome, 'forget', ID_A), runOne(iterHome, 'undo', ID_B)]);
    assert.strictEqual(resA.code, 0, 'iter ' + i + ' forget A failed: ' + resA.err);
    assert.strictEqual(resB.code, 0, 'iter ' + i + ' undo B failed: ' + resB.err);
    const after = convforget.readForgotten(iterCtx, () => dirOf(iterCtx));
    assert.strictEqual(after.has(convindex.keyOf(ID_A)), true, 'iter ' + i + ' lost key A');
    assert.strictEqual(after.has(convindex.keyOf(ID_C)), true, 'iter ' + i + ' lost key C');
    assert.strictEqual(after.has(convindex.keyOf(ID_B)), false, 'iter ' + i + ' failed to remove key B');
  }
});

test('FAB-5058 R2-K6: Trash move failure puts every file back in place, exits 1, and success uses one folder inside conv-index not tmpdir', async function () {
  const ctx = ctxFor();
  const s = await seedPairWithImages(ctx);
  const before = snapshotDir(ctx.configDir);

  // 1) Injected Trash move failure restores everything byte-for-byte.
  assert.throws(
    () =>
      convindex.forget(ctx, ID_A, {
        confirm: true,
        toTrash: () => ({ moved: false, to: null, error: 'simulated trash failure' }),
      }),
    /Trash/,
  );
  assert.deepStrictEqual(snapshotDir(ctx.configDir), before, 'Trash move failure must restore every file in place');
  const stageLeft = fs.readdirSync(dirOf(ctx)).filter((n) => n.startsWith('keyflip-forget-'));
  assert.deepStrictEqual(stageLeft, [], 'no staging folder left in conv-index/');
  assert.strictEqual(fs.existsSync(path.join(ctx.configDir, 'images', s.hashOnlyA + '.png')), true);

  // 2) On success: ONE keyflip-forget-* folder in Trash containing rows.json and moved files, nothing in os.tmpdir().
  const tmpBefore = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('keyflip-forget-')));
  const done = convindex.forget(ctx, ID_A, { confirm: true });
  assert.strictEqual(done.removed, true);
  const tmpAfter = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('keyflip-forget-') && !tmpBefore.has(n));
  assert.deepStrictEqual(tmpAfter, [], 'must not build Trash bundle in os.tmpdir()');
  const trashRoot = path.join(ctx.home, '.local', 'share', 'Trash', 'files');
  const bundles = fs.readdirSync(trashRoot).filter((n) => n.startsWith('keyflip-forget-'));
  assert.strictEqual(bundles.length, 1, 'expected exactly one Trash folder per forget run');
  const bundleFiles = walk(path.join(trashRoot, bundles[0])).map((f) => path.basename(f));
  assert.ok(bundleFiles.includes('rows.json'), 'Trash folder holds rows.json');
  assert.ok(bundleFiles.includes(s.hashOnlyA + '.png'), 'Trash folder holds exclusive image');
});

test('FAB-5058 R2-K7: busy lock waits up to 10s (succeeds if freed at 2s, fails at ~10s with injected clock)', async function () {
  const ctx = ctxFor();
  await seedPairWithImages(ctx);
  const holder = spawn(process.execPath, ['-e', 'setTimeout(function () {}, 60000)'], { stdio: 'ignore' });
  try {
    // 1) build.lock freed after 2s -> succeeds.
    const buildLock = path.join(dirOf(ctx), 'build.lock');
    writeLock(buildLock, { pid: holder.pid, startedAt: new Date().toISOString(), token: String(process.pid) });
    let t1 = 100000;
    const start1 = t1;
    const r1 = convindex.forget(ctx, ID_A, {
      confirm: true,
      clock: () => t1,
      sleepSync: (ms) => {
        t1 += ms;
        if (t1 - start1 >= 2000 && fs.existsSync(buildLock)) fs.rmSync(buildLock, { force: true });
      },
    });
    assert.strictEqual(r1.removed, true);
    assert.ok(t1 - start1 >= 2000 && t1 - start1 <= 2200, 'expected ~2s wait, got ' + (t1 - start1) + 'ms');

    // 2) run.lock stays busy -> fails at ~10s with nothing changed.
    const runLock = path.join(imagevec.rootDir(ctx), 'run.lock');
    writeLock(runLock, { pid: holder.pid, at: new Date().toISOString(), token: String(process.pid) });
    const before = snapshotDir(ctx.configDir);
    let t2 = 200000;
    const start2 = t2;
    assert.throws(
      () =>
        convindex.forget(ctx, ID_B, {
          confirm: true,
          clock: () => t2,
          sleepSync: (ms) => {
            t2 += ms;
          },
        }),
      (e) => e.code === 'CONV_FORGET_BUSY' && /run\.lock/.test(e.message),
    );
    assert.ok(t2 - start2 >= 10000 && t2 - start2 <= 10500, 'expected ~10s wait, got ' + (t2 - start2) + 'ms');
    assert.deepStrictEqual(snapshotDir(ctx.configDir), before, 'nothing changed after lock timeout');
  } finally {
    holder.kill('SIGKILL');
  }
});

test('FAB-5058 R2-D6/D7: --undo requires full id, checks build.lock and prints Trash note; conv status and plan report orphan raw rows', async function () {
  const ctx = ctxFor();
  const files = seedPair(ctx);
  await convindex.build(ctx, {});
  convindex.forget(ctx, ID_A, { confirm: true });

  // D6: partial id refused by undo; full id succeeds and includes Trash note.
  assert.throws(() => convindex.forget(ctx, SID_A, { undo: true }), /no forgotten conversation/);
  const partialCli = await runCli(ctx, ['conv', 'forget', SID_A, '--undo']);
  assert.strictEqual(partialCli.code, 1);

  const holder = spawn(process.execPath, ['-e', 'setTimeout(function () {}, 60000)'], { stdio: 'ignore' });
  try {
    const buildLock = path.join(dirOf(ctx), 'build.lock');
    writeLock(buildLock, { pid: holder.pid, startedAt: new Date().toISOString(), token: String(process.pid) });
    let t = 500000;
    assert.throws(
      () =>
        convindex.forget(ctx, ID_A, {
          undo: true,
          clock: () => t,
          sleepSync: (ms) => {
            t += ms;
          },
        }),
      (e) => e.code === 'CONV_FORGET_BUSY' && /build\.lock/.test(e.message),
    );
    fs.rmSync(buildLock, { force: true });
  } finally {
    holder.kill('SIGKILL');
  }

  const undoCli = await runCli(ctx, ['conv', 'forget', ID_A, '--undo']);
  assert.strictEqual(undoCli.code, 0, undoCli.err);
  assert.match(undoCli.out, /Trash/i);
  assert.match(undoCli.out, /not put back/i);

  // D7: orphan raw row (no main row, no source file) is reported by plan and conv status, never removed.
  const mainFile = convindex.metaPath(ctx);
  const mainMeta = JSON.parse(fs.readFileSync(mainFile, 'utf8'));
  const rawFile = convindex.metaPath(convindex.rawCtx(ctx));
  const rawMeta = JSON.parse(fs.readFileSync(rawFile, 'utf8'));
  rawMeta.sources[ID_C] = {
    id: ID_C,
    key: convindex.keyOf(ID_C),
    path: path.join(projDir(ctx), SID_C + '.jsonl'),
    title: MAIN_C,
  };
  fs.writeFileSync(rawFile, JSON.stringify(rawMeta));
  delete mainMeta.sources[ID_C];
  fs.writeFileSync(mainFile, JSON.stringify(mainMeta));
  assert.strictEqual(fs.existsSync(files.b), true);

  const plan = convindex.forget(ctx, ID_B, {});
  assert.strictEqual(plan.orphanRawRows, 1);
  const planCli = await runCli(ctx, ['conv', 'forget', ID_B]);
  assert.strictEqual(planCli.code, 0, planCli.err);
  assert.match(planCli.out, /1 raw row/);

  const statusJson = await runCli(ctx, ['conv', 'status', '--json']);
  assert.strictEqual(statusJson.code, 0, statusJson.err);
  const st = JSON.parse(statusJson.out);
  assert.strictEqual(st.orphanRawRows, 1);
  assert.strictEqual(st.raw.orphanRows, 1);

  const statusText = await runCli(ctx, ['conv', 'status']);
  assert.strictEqual(statusText.code, 0, statusText.err);
  assert.match(statusText.out, /1 raw row/);

  const rawAfter = JSON.parse(fs.readFileSync(rawFile, 'utf8'));
  assert.ok(rawAfter.sources[ID_C], 'orphan raw row must not be removed');
});

// ---- FAB-5058 round 3: what the independent reading found ----------------------------------

const CODEX_ID = '0199aaaa-0000-7000-8000-00000000f004';

function seedCodexWithImage(ctx, buf) {
  const dir = path.join(ctx.home, '.codex', 'sessions', '2026', '04', '01');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rollout-2026-04-01T10-00-00-' + CODEX_ID + '.jsonl');
  const ts = '2026-04-01T10:00:00.000Z';
  fs.writeFileSync(
    file,
    lines([
      { timestamp: ts, type: 'session_meta', payload: { id: CODEX_ID, timestamp: ts, cwd: '/work/forget' } },
      {
        timestamp: ts,
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'codexcapybara question' },
            { type: 'input_image', image_url: 'data:image/png;base64,' + buf.toString('base64') },
          ],
        },
      },
    ]),
  );
  return file;
}

test('FAB-5058 R3-1: a build does not store the images of a forgotten conversation again while its source file exists', async function () {
  const ctx = ctxFor();
  const codexImg = png(555, 666);
  const codexFile = seedCodexWithImage(ctx, codexImg);
  const s = await seedPairWithImages(ctx);
  const stored = (h) => fs.existsSync(path.join(ctx.configDir, 'images', h + '.png'));
  const codexHash = sha(codexImg);
  const codexRow = convindex.catalog(ctx).conversations.find((r) => r.app === 'codex');
  assert.ok(codexRow && stored(codexHash) && stored(s.hashOnlyA), 'both images were stored by the first build');

  for (const id of [ID_A, codexRow.id]) convindex.forget(ctx, id, { confirm: true });
  assert.ok(!stored(codexHash) && !stored(s.hashOnlyA), 'forget took the images away');

  // A new conversation (its id is only known once it is read) still gets its row and its image.
  const newImg = png(777, 888);
  const text = fs.readFileSync(codexFile, 'utf8');
  fs.writeFileSync(
    codexFile.replace('f004', 'f005'),
    text.replaceAll('f004', 'f005').replace(codexImg.toString('base64'), newImg.toString('base64')),
  );
  for (const pass of [1, 2]) {
    const r = await convindex.build(ctx, {});
    assert.ok(fs.existsSync(s.a) && fs.existsSync(codexFile), 'the source files are still there');
    assert.strictEqual(r.skipped, 2, 'pass ' + pass + ' skips both');
    assert.ok(!stored(s.hashOnlyA), 'pass ' + pass + ' brought the Claude image back');
    assert.ok(!stored(codexHash), 'pass ' + pass + ' brought the Codex image back');
    assert.ok(stored(s.hashShared), 'the image another conversation shows stays');
    assert.ok(stored(sha(newImg)), 'a conversation that was not forgotten keeps its image');
  }
  assert.strictEqual(convindex.catalog(ctx).conversations.filter((r) => r.app === 'codex').length, 1);
});

test('FAB-5058 R3-1: tool output a forgotten source holds too is stored for the new conversation that has it', async function () {
  const ctx = ctxFor();
  const files = seedPair(ctx);
  fs.rmSync(files.b);
  await convindex.build(ctx, {});
  convindex.forget(ctx, ID_A, { confirm: true });
  // B is newer, so the forgotten source is met first.
  fs.writeFileSync(files.b, lines(transcriptRows(SID_B, MAIN_B)));
  fs.utimesSync(files.a, new Date('2026-04-01T10:00:00Z'), new Date('2026-04-01T10:00:00Z'));
  await convindex.build(ctx, {});
  const found = await convindex.search(ctx, 'sharedquokka', { mode: 'lexical', raw: true });
  assert.deepStrictEqual(Array.from(new Set(found.hits.map((x) => x.id))), [ID_B]);
  assert.strictEqual(rawChunkLines(ctx).filter((c) => c.ih === sha(SHARED)).length, 1);
});

test('FAB-5058 R3-3: a failed write before the files are in the Trash takes every earlier step back', async function () {
  const steps = [
    { name: 'raw/meta.json', fn: 'openSync', at: (a) => /raw[\\/]meta\.json\.tmp-/.test(String(a)) },
    { name: 'raw/items.idx', fn: 'writeFileSync', at: (a) => /items\.idx\.tmp-/.test(String(a)) },
    {
      name: 'the staging folder',
      fn: 'mkdirSync',
      at: (a) => /conv-index[\\/]keyflip-forget-[^\\/]*$/.test(String(a)),
    },
    { name: 'rows.json', fn: 'writeFileSync', at: (a) => /rows\.json$/.test(String(a)) },
    { name: 'a moved file', fn: 'renameSync', at: (a, b) => /keyflip-forget-.*refs/.test(String(b)) },
  ];
  for (const step of steps) {
    const ctx = ctxFor();
    seedPair(ctx);
    await convindex.build(ctx, {});
    const before = snapshotDir(ctx.configDir);
    const orig = fs[step.fn];
    let hits = 0;
    fs[step.fn] = function (...args) {
      if (!hits && step.at(...args)) {
        hits++;
        throw Object.assign(new Error('simulated: no space left'), { code: 'ENOSPC' });
      }
      return orig.apply(fs, args);
    };
    try {
      assert.throws(
        () => convindex.forget(ctx, ID_A, { confirm: true }),
        (e) => /nothing was changed/.test(e.message) && /no space left/.test(e.message),
        step.name,
      );
    } finally {
      fs[step.fn] = orig;
    }
    assert.strictEqual(hits, 1, step.name + ' was reached');
    assert.deepStrictEqual(snapshotDir(ctx.configDir), before, step.name + ': the index is as it was');
    assert.strictEqual(trashFiles(ctx).length, 0);
    assert.strictEqual(
      convindex.forget(ctx, ID_A, { confirm: true }).removed,
      true,
      step.name + ': the next try works',
    );
  }
});

// Runs a confirmed forget in a process that dies right after the first rename whose target matches `re`.
function crashForgetAfter(ctx, re, id = ID_A) {
  const script = [
    "import fs from 'fs';",
    "import path from 'path';",
    'const convindex = await import(' + JSON.stringify(path.join(__dirname, '..', 'src', 'convindex.js')) + ');',
    'const [home, configDir, id, re] = process.argv.slice(1);',
    'const orig = fs.renameSync.bind(fs);',
    'fs.renameSync = (a, b) => { orig(a, b); if (new RegExp(re).test(String(b))) process.exit(99); };',
    'const ctx = { home, platform: "linux", env: {}, configDir, claudeDir: path.join(home, ".claude") };',
    'convindex.forget(ctx, id, { confirm: true });',
  ].join('\n');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script, ctx.home, ctx.configDir, id, re.source], {
    encoding: 'utf8',
  });
  assert.strictEqual(r.status, 99, 'the forget died at ' + re + ': ' + r.stderr);
}

function filesHolding(ctx, text) {
  return walk(ctx.configDir)
    .filter((f) => fs.readFileSync(f).includes(text))
    .map((f) => path.relative(ctx.configDir, f));
}

test('FAB-5058 R3-2: a build after an interrupted forget finishes it and keeps the text another conversation shares', async function () {
  for (const re of [
    /conv-index\/forgotten\.json$/, // nothing moved over yet
    /conv-index\/raw\/meta\.json$/, // the shared text is with B
    /keyflip-forget-[^/]*\/main\/chunks\//, // half of the files are in the staging folder
    /Trash\/files\/keyflip-forget-/, // the files are gone, the rows are not
  ]) {
    const ctx = ctxFor();
    seedPair(ctx);
    await convindex.build(ctx, {});
    crashForgetAfter(ctx, re);
    const r = await convindex.build(ctx, {});
    const shared = await convindex.search(ctx, 'sharedquokka', { mode: 'lexical', raw: true });
    assert.deepStrictEqual(Array.from(new Set(shared.hits.map((h) => h.id))), [ID_B], re + ' hid the text of B');
    assert.deepStrictEqual(
      r.forgets.finished.map((f) => f.id),
      [ID_A],
      String(re),
    );
    for (const text of [ID_A, MAIN_A, ONLY_A])
      assert.deepStrictEqual(filesHolding(ctx, text), [], re + ' left ' + text);
    assert.ok(
      trashFiles(ctx).some((f) => fs.readFileSync(f).includes(ONLY_A)),
      'the raw text is in the Trash',
    );
    assert.strictEqual((await convindex.build(ctx, {})).forgets, undefined, 'the next build has nothing to finish');
  }
});

test('FAB-5058 R3-2: a forget the build cannot finish is reported, loses nothing, and is finished by a later build', async function () {
  const ctx = ctxFor();
  const files = seedPair(ctx);
  await convindex.build(ctx, {});
  crashForgetAfter(ctx, /conv-index\/forgotten\.json$/);
  fs.appendFileSync(files.a, lines(transcriptRows(SID_A, 'lateraccoon growth')));
  const toTrash = () => ({ moved: false, to: null, error: 'simulated' });
  let posted = '';
  const post = async (url, body) => {
    posted += JSON.stringify(body);
    return { embeddings: body.input.map(() => [1, 0, 0, 0]) };
  };
  for (const pass of [1, 2]) {
    const r = await convindex.build(ctx, { toTrash: toTrash, embed: true, post: post });
    assert.deepStrictEqual(
      r.forgets.pending.map((p) => p.id),
      [ID_A],
      'pass ' + pass,
    );
    assert.ok(r.warnings.some((w) => /interrupted `conv forget` is not finished: .*Trash/.test(w.error)));
    assert.strictEqual(
      rawChunkLines(ctx).filter((c) => c.ih === sha(SHARED)).length,
      1,
      'the only copy is still there',
    );
    assert.deepStrictEqual(filesHolding(ctx, 'lateraccoon'), [], 'nothing new of it is read');
    assert.strictEqual(
      (await convindex.search(ctx, 'alpacaalpha', { mode: 'lexical' })).hits.length,
      0,
      'still hidden',
    );
  }
  assert.ok(
    posted.includes(MAIN_B) && !posted.includes(MAIN_A),
    'a forgotten text is not sent to the embedding endpoint',
  );

  const r = await convindex.build(ctx, {});
  assert.deepStrictEqual(
    r.forgets.finished.map((f) => f.id),
    [ID_A],
  );
  const shared = await convindex.search(ctx, 'sharedquokka', { mode: 'lexical', raw: true });
  assert.ok(shared.hits.length && shared.hits.every((h) => h.id === ID_B));
  assert.deepStrictEqual(filesHolding(ctx, ONLY_A), []);
});

// ---- the recorded file writes (`conv writes`) -----------------------------------------------

const OWN_BODY = 'ownwallaby body that only A wrote';
const COMMON_BODY = 'commonwombat body that A and B wrote';

function writeRow(sid, n, file, body) {
  return {
    type: 'assistant',
    timestamp: '2026-04-01T11:00:0' + n + '.000Z',
    cwd: '/work/forget',
    sessionId: sid,
    message: {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'w_' + sid.slice(0, 2) + n, name: 'Write', input: { file_path: file, content: body } },
      ],
    },
  };
}

// A wrote a file of its own, a file both wrote, and a body B wrote elsewhere; a second transcript has A's name.
async function seedWrites(ctx) {
  const files = seedPair(ctx);
  fs.appendFileSync(
    files.a,
    lines([
      writeRow(SID_A, 1, '/work/forget/own.txt', OWN_BODY),
      writeRow(SID_A, 2, '/work/forget/both.txt', OWN_BODY + ' again'),
      writeRow(SID_A, 3, '/work/forget/copy-a.txt', COMMON_BODY),
    ]),
  );
  fs.appendFileSync(
    files.b,
    lines([
      writeRow(SID_B, 4, '/work/forget/both.txt', 'bodyof B'),
      writeRow(SID_B, 5, '/work/forget/copy-b.txt', COMMON_BODY),
    ]),
  );
  files.twin = path.join(path.dirname(projDir(ctx)), '-work-twin', SID_A + '.jsonl');
  fs.mkdirSync(path.dirname(files.twin), { recursive: true });
  fs.writeFileSync(
    files.twin,
    lines(
      transcriptRows('dddddddd-0000-4000-8000-00000000f009', 'twinotter text').concat([
        writeRow(SID_A, 6, '/work/twin/twin.txt', 'twinotter body'),
      ]),
    ),
  );
  await convindex.build(ctx, { writes: true });
  const rows = JSON.parse(fs.readFileSync(convindex.metaPath(ctx), 'utf8')).sources;
  files.idA = Object.keys(rows).find((id) => rows[id].path === files.a);
  return files;
}

const writtenPaths = (ctx) => writeindex.listPaths(ctx).map((r) => path.basename(r.path) + ':' + r.events);

test('FAB-5058 R3-4: conv forget counts and removes the file writes recorded for the conversation, and a build does not record them again', async function () {
  const ctx = ctxFor();
  const files = await seedWrites(ctx);
  assert.deepStrictEqual(writtenPaths(ctx), ['both.txt:2', 'copy-a.txt:1', 'copy-b.txt:1', 'own.txt:1', 'twin.txt:1']);

  const before = snapshotDir(dirOf(ctx));
  const cli = await runCli(ctx, ['conv', 'forget', files.idA]);
  assert.match(cli.out, /Would move 3 recorded file write\(s\) \(`conv writes`\), to 3 file\(s\), to the Trash/);
  assert.deepStrictEqual(snapshotDir(dirOf(ctx)), before, 'the plan changes nothing');

  const failing = () => ({ moved: false, to: null, error: 'simulated' });
  assert.throws(() => convindex.forget(ctx, files.idA, { confirm: true, toTrash: failing }), /Trash/);
  assert.deepStrictEqual(snapshotDir(dirOf(ctx)), before, 'a forget that is taken back leaves the store as it was');

  const done = convindex.forget(ctx, files.idA, { confirm: true });
  assert.strictEqual(done.recordedWrites, 3);
  const left = ['both.txt:1', 'copy-b.txt:1', 'twin.txt:1'];
  assert.deepStrictEqual(writtenPaths(ctx), left);
  assert.deepStrictEqual(filesHolding(ctx, 'ownwallaby'), []);
  assert.deepStrictEqual(filesHolding(ctx, files.a), [], 'no file names the transcript');
  assert.strictEqual(convwrites.search(ctx, 'commonwombat').total, 1, 'a body B wrote too stays');
  assert.ok(
    trashFiles(ctx).some((f) => fs.readFileSync(f).includes(OWN_BODY)),
    'the bodies are in the Trash',
  );

  for (const force of [false, true]) {
    await convindex.build(ctx, { writes: true, force: force });
    assert.deepStrictEqual(writtenPaths(ctx), left, 'the source file is still there, its writes stay out');
    assert.deepStrictEqual(filesHolding(ctx, 'ownwallaby'), []);
  }
  convindex.forget(ctx, files.idA, { undo: true });
  await convindex.build(ctx, { writes: true });
  assert.strictEqual(convwrites.search(ctx, 'ownwallaby').total, 2, '--undo and a build record them again');
});

test('FAB-5058 R3-4: a busy writes.lock changes nothing, and a stop while the store is cleaned is finished by the next build', async function () {
  const ctx = ctxFor();
  const files = await seedWrites(ctx);
  const before = snapshotDir(ctx.configDir);
  const holder = spawn(process.execPath, ['-e', 'setTimeout(function () {}, 60000)'], { stdio: 'ignore' });
  const lock = writeindex.lockPath(ctx);
  try {
    writeLock(lock, { pid: holder.pid, at: Date.now(), updatedAt: Date.now(), token: 'other' });
    assert.throws(() => convindex.forget(ctx, files.idA, { confirm: true, lockWaitMs: 0 }), /writes\.lock/);
  } finally {
    holder.kill('SIGKILL');
    fs.rmSync(lock, { force: true });
  }
  assert.deepStrictEqual(snapshotDir(ctx.configDir), before);

  for (const re of [/writes\/paths\.json$/, /writes\/state\.json$/, /writes\/events\/[^/]*$/]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-forget-r3-4-'));
    copyTree(ctx.home, home);
    const c = makeCtx({ home });
    c.env = {};
    crashForgetAfter(c, re, files.idA);
    // The copied home has its transcripts at new paths; the forgotten ones keep the paths the index knows.
    const r = await convindex.build(c, { discover: () => [] });
    assert.strictEqual(r.forgets.finished.length, 1, String(re));
    assert.deepStrictEqual(writtenPaths(c), ['both.txt:1', 'copy-b.txt:1', 'twin.txt:1'], String(re));
    assert.deepStrictEqual(filesHolding(c, 'ownwallaby'), [], String(re));
  }
});

// ---- two transcripts with one session id -----------------------------------------------------

const TWIN_TEXT = 'narwhaltwin text of the other conversation';
const projectFile = (ctx, project, sid) =>
  path.join(ctx.home, '.claude', 'projects', project, (sid || SID_A) + '.jsonl');

function putTranscript(file, text, writes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines(transcriptRows(SID_A, text).concat(writes || [])));
  return file;
}

// A and its twin: one session id in two project folders, each with a file it wrote.
const putA = (ctx) => putTranscript(projectFile(ctx, '-work-one'), MAIN_A, [writeRow(SID_A, 1, '/w/a.txt', OWN_BODY)]);
const putTwin = (ctx) =>
  putTranscript(projectFile(ctx, '-work-two'), TWIN_TEXT, [writeRow(SID_A, 2, '/w/twin.txt', 'body of the twin')]);
const mainRows = (ctx) => JSON.parse(fs.readFileSync(convindex.metaPath(ctx), 'utf8')).sources;
const idAt = (ctx, file) => Object.keys(mainRows(ctx)).find((id) => mainRows(ctx)[id].path === file);
const indexedFiles = (ctx) =>
  Object.values(mainRows(ctx))
    .map((r) => r.path)
    .sort();
const buildAll = (ctx, opts) => convindex.build(ctx, Object.assign({ writes: true }, opts));
const hitsOf = async (ctx, q) => (await convindex.search(ctx, q, { mode: 'lexical' })).hits.length;
const readEntries = (ctx) => JSON.parse(fs.readFileSync(convindex.forgottenPath(ctx), 'utf8')).keys;
function writeOldEntry(ctx, id) {
  const keys = { [convindex.keyOf(id)]: '2026-04-01T00:00:00.000Z' };
  fs.mkdirSync(dirOf(ctx), { recursive: true });
  fs.writeFileSync(convindex.forgottenPath(ctx), JSON.stringify({ keys: keys }));
}
// The index made again from nothing, with only what was forgotten kept.
function dropIndex(ctx) {
  const keep = fs.readFileSync(convindex.forgottenPath(ctx));
  fs.rmSync(dirOf(ctx), { recursive: true });
  fs.mkdirSync(dirOf(ctx));
  fs.writeFileSync(convindex.forgottenPath(ctx), keep);
}

test('one id, two transcripts: forgetting one leaves the other in the index and its writes recorded, whatever happens to the files', async function () {
  for (const gone of [true, false]) {
    for (const which of ['a', 'twin']) {
      const ctx = ctxFor();
      const files = { a: putA(ctx), twin: putTwin(ctx) };
      await buildAll(ctx);
      const other = which === 'a' ? 'twin' : 'a';
      const label = which + ' forgotten, its file ' + (gone ? 'deleted' : 'kept');
      convindex.forget(ctx, idAt(ctx, files[which]), { confirm: true });
      if (gone) fs.rmSync(files[which]);

      fs.appendFileSync(
        files[other],
        lines(transcriptRows(SID_A, 'pangolingrew later').concat([writeRow(SID_A, 5, '/w/later.txt', 'later body')])),
      );
      await buildAll(ctx);
      const left = other === 'a' ? ['a.txt:1', 'later.txt:1'] : ['later.txt:1', 'twin.txt:1'];
      for (const again of ['grew', 'forced', 'made again']) {
        if (again === 'made again') dropIndex(ctx);
        if (again !== 'grew') await buildAll(ctx, { force: again === 'forced' });
        assert.deepStrictEqual(indexedFiles(ctx), [files[other]], label + ', ' + again);
        assert.deepStrictEqual(writtenPaths(ctx), left, label + ', ' + again);
      }
      assert.ok((await hitsOf(ctx, 'pangolingrew')) > 0, label);
      assert.strictEqual(await hitsOf(ctx, which === 'a' ? 'alpacaalpha' : 'narwhaltwin'), 0, label);
    }
  }
});

test('one id, two transcripts: the one the index does not have yet keeps its writes and is indexed by the next build', async function () {
  const ctx = ctxFor();
  const a = putA(ctx);
  await buildAll(ctx);
  const twin = putTwin(ctx);
  writeindex.build(ctx, { writes: true });
  assert.deepStrictEqual(writtenPaths(ctx), ['a.txt:1', 'twin.txt:1']);

  assert.strictEqual(convindex.forget(ctx, ID_A, {}).recordedWrites, 1, 'the plan counts the writes of A alone');
  convindex.forget(ctx, ID_A, { confirm: true });
  assert.deepStrictEqual(writtenPaths(ctx), ['twin.txt:1']);
  writeindex.build(ctx, { writes: true });
  assert.deepStrictEqual(writtenPaths(ctx), ['twin.txt:1'], 'before the index has a row for either');
  await buildAll(ctx);
  assert.deepStrictEqual(indexedFiles(ctx), [twin]);
  assert.deepStrictEqual(writtenPaths(ctx), ['twin.txt:1']);

  const entry = readEntries(ctx)[convindex.keyOf(ID_A)];
  assert.match(entry.source, /^[0-9a-f]{32}$/);
  assert.ok(!JSON.stringify(readEntries(ctx)).includes('-work-one'), 'no path is stored');

  convindex.forget(ctx, ID_A, { undo: true });
  await buildAll(ctx);
  assert.deepStrictEqual(indexedFiles(ctx), [a, twin].sort(), '--undo brings A back beside the other');
  assert.deepStrictEqual(writtenPaths(ctx), ['a.txt:1', 'twin.txt:1']);
});

test('one id, two transcripts: a forget that is run again does not take the other one', async function () {
  const ctx = ctxFor();
  const a = putA(ctx);
  const twin = putTwin(ctx);
  await buildAll(ctx);
  const id = idAt(ctx, a);
  const twinId = idAt(ctx, twin);
  const plain = id === ID_A;
  convindex.forget(ctx, id, { confirm: true });
  // Which of the two has the plain id depends on their times; the plain one is what a short id finds.
  if (!plain) convindex.forget(ctx, twinId, { confirm: true });
  const third = plain ? twin : putTranscript(projectFile(ctx, '-work-three'), 'third text');
  await buildAll(ctx);
  for (const ref of [ID_A, SID_A, SID_A.slice(0, 12)]) {
    assert.throws(
      () => convindex.forget(ctx, ref, { confirm: true }),
      (e) => /no conversation matching/.test(e.message) && e.candidates[0].path === third,
      ref,
    );
  }
  assert.deepStrictEqual(indexedFiles(ctx), [third]);
  convindex.forget(ctx, idAt(ctx, third), { confirm: true });
  await buildAll(ctx);
  assert.deepStrictEqual(indexedFiles(ctx), [], 'its own id still forgets it');
});

test('a forgotten transcript that is moved or archived stays forgotten; a copy of it is another conversation', async function (t) {
  const ctx = ctxFor();
  const a = putA(ctx);
  await buildAll(ctx);
  convindex.forget(ctx, ID_A, { confirm: true });

  const archived = path.join(ctx.configDir, 'archive', '-work-one', SID_A + '.jsonl.gz');
  fs.mkdirSync(path.dirname(archived), { recursive: true });
  fs.writeFileSync(archived, zlib.gzipSync(fs.readFileSync(a)));
  const aside = path.join(ctx.home, 'aside.jsonl');
  fs.renameSync(a, aside);
  await buildAll(ctx);
  assert.deepStrictEqual(indexedFiles(ctx), [], '`sessions archive` does not bring it back');
  fs.rmSync(archived);
  fs.renameSync(aside, a);

  if (fs.statSync(a, { bigint: true }).birthtimeNs > 0n) {
    const moved = projectFile(ctx, '-work-moved');
    fs.mkdirSync(path.dirname(moved), { recursive: true });
    fs.renameSync(a, moved);
    fs.appendFileSync(moved, lines([writeRow(SID_A, 7, '/w/moved.txt', 'body after the move')]));
    await buildAll(ctx);
    assert.deepStrictEqual(indexedFiles(ctx), [], 'the same file in another folder');
    assert.deepStrictEqual(writtenPaths(ctx), []);
    fs.renameSync(moved, a);
  } else t.diagnostic('this file system does not tell when a file was made');

  const copy = projectFile(ctx, '-work-copy');
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.copyFileSync(a, copy);
  fs.rmSync(a);
  await buildAll(ctx);
  assert.deepStrictEqual(indexedFiles(ctx), [copy]);
});

test('an entry that holds only the id means the one source with it, and never hides a second', async function () {
  // The only one: hidden as before, and the build notes which source it was, so a later twin is not mistaken for it.
  const ctx = ctxFor();
  const a = putA(ctx);
  writeOldEntry(ctx, ID_A);
  await buildAll(ctx, { apps: ['claude'] });
  assert.strictEqual(typeof readEntries(ctx)[convindex.keyOf(ID_A)], 'string', 'a filtered build cannot tell');
  await buildAll(ctx);
  assert.deepStrictEqual(indexedFiles(ctx), []);
  assert.deepStrictEqual(writtenPaths(ctx), []);
  assert.strictEqual(readEntries(ctx)[convindex.keyOf(ID_A)].at, '2026-04-01T00:00:00.000Z');
  const twin = putTwin(ctx);
  await buildAll(ctx);
  assert.deepStrictEqual(indexedFiles(ctx), [twin]);
  assert.deepStrictEqual(writtenPaths(ctx), ['twin.txt:1']);

  // The other one has a row: it is not the one that was forgotten, also when it is the only file left.
  // An old entry with the plain id means the transcript that had the plain id. In a first build that is the newer one,
  // so the times are set here: how finely a file system keeps them must not choose which of the two is forgotten.
  for (const [named, other] of [
    ['a', 'twin'],
    ['twin', 'a'],
  ]) {
    for (const gone of [false, true]) {
      const label = named + ' forgotten, its file gone: ' + gone;
      const c = ctxFor();
      const files = { a: putA(c), twin: putTwin(c) };
      const nowSec = Math.floor(Date.now() / 1000);
      fs.utimesSync(files[named], nowSec - 60, nowSec - 60);
      fs.utimesSync(files[other], nowSec - 3600, nowSec - 3600);
      await buildAll(c);
      assert.strictEqual(idAt(c, files[named]), ID_A, label + ': the newer one has the plain id');
      convindex.forget(c, ID_A, { confirm: true });
      writeOldEntry(c, ID_A);
      if (gone) fs.rmSync(files[named]);
      fs.appendFileSync(files[other], lines([writeRow(SID_A, 6, '/w/more.txt', 'more')]));
      await buildAll(c);
      assert.deepStrictEqual(indexedFiles(c), [files[other]], label);
      assert.deepStrictEqual(
        writtenPaths(c),
        other === 'a' ? ['a.txt:1', 'more.txt:1'] : ['more.txt:1', 'twin.txt:1'],
        label,
      );
    }
  }

  // Nothing tells the two apart: neither is hidden.
  const both = ctxFor();
  const pair = [putA(both), putTwin(both)].sort();
  writeOldEntry(both, ID_A);
  await buildAll(both);
  assert.deepStrictEqual(indexedFiles(both), pair);
  assert.deepStrictEqual(writtenPaths(both), ['a.txt:1', 'twin.txt:1']);
  assert.strictEqual(fs.existsSync(a), true);
});

test('one id, two transcripts: a build that finishes an interrupted forget indexes the other one in the same run', async function () {
  const ctx = ctxFor();
  putA(ctx);
  await buildAll(ctx);
  const twin = putTwin(ctx);
  writeOldEntry(ctx, ID_A); // as a stop right after the first write left it before entries named their source
  const r = await buildAll(ctx);
  assert.strictEqual(r.forgets.finished.length, 1);
  assert.deepStrictEqual(indexedFiles(ctx), [twin]);
  assert.deepStrictEqual(writtenPaths(ctx), ['twin.txt:1']);
});

test('conv forget takes the writes recorded at the place a transcript was moved from, not those of a deleted twin', async function () {
  const ctx = ctxFor();
  const before = putA(ctx);
  const twin = putTwin(ctx);
  writeindex.build(ctx, { writes: true });
  const after = projectFile(ctx, '-work-later');
  fs.mkdirSync(path.dirname(after), { recursive: true });
  fs.renameSync(before, after);
  fs.rmSync(twin);
  await buildAll(ctx);
  assert.deepStrictEqual(writtenPaths(ctx), ['a.txt:2', 'twin.txt:1']);
  convindex.forget(ctx, ID_A, { confirm: true });
  assert.deepStrictEqual(writtenPaths(ctx), ['twin.txt:1']);
  assert.deepStrictEqual(filesHolding(ctx, before), []);
});

test('one id, two transcripts: the list made without an index leaves out only the forgotten one', async function () {
  const ctx = ctxFor();
  const a = putA(ctx);
  await buildAll(ctx);
  convindex.forget(ctx, ID_A, { confirm: true });
  const twin = putTwin(ctx);
  dropIndex(ctx);
  const rows = convindex.catalog(ctx, {}).conversations;
  assert.deepStrictEqual(
    rows.map((r) => r.path),
    [twin],
  );
  assert.notStrictEqual(rows[0].id, ID_A, 'the forgotten id is not given to it');
  assert.ok(fs.existsSync(a));
});

test('forget says when the index holds the only copy, and how to take it back when it does not', async function () {
  const ctx = ctxFor();
  const files = seedPair(ctx);
  await built(ctx);
  assert.strictEqual(convindex.forget(ctx, SID_A).onlyCopy, false);
  fs.unlinkSync(files.b); // as Claude Code does after 30 days
  await built(ctx);
  assert.strictEqual(convindex.forget(ctx, SID_B).onlyCopy, true);

  const forget = (...args) => runCli(ctx, ['conv', 'forget'].concat(args));
  const plan = await forget(SID_B);
  assert.match(plan.out, /this is the only copy: --undo cannot bring it back/);
  assert.doesNotMatch(plan.out, /source file is never touched/);
  assert.match((await forget(SID_A)).out, /source file is never touched/);

  const done = await forget(SID_A, '--confirm');
  const how = /take it back: keyflip conv forget (\S+) --undo/.exec(done.out);
  assert.ok(how, done.out + done.err);
  assert.match((await forget(SID_A, '--undo')).err, /it takes the full id/);
  assert.strictEqual((await forget(how[1], '--undo')).code, 0);
  await built(ctx);
  assert.ok(JSON.parse(fs.readFileSync(path.join(dirOf(ctx), 'meta.json'), 'utf8')).sources[ID_A]);
});

test('an index that cannot be written is an error, not "another run is in progress"', async function () {
  const ctx = ctxFor();
  seedPair(ctx);
  fs.mkdirSync(ctx.configDir, { recursive: true });
  fs.writeFileSync(path.join(ctx.configDir, 'conv-index'), 'a file where the folder belongs');
  await assert.rejects(convindex.build(ctx, {}), /could not be written, nothing was indexed/);
});
