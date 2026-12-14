// FAB-5058: `conv forget` must remove a conversation from the main layer *and* the raw layer, keep it
// out of later builds/searches/lists, and stay recoverable. Synthetic fixtures only; a temporary home.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { makeCtx } from './helpers.js';
import * as convindex from '../src/convindex.js';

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
  return [
    path.join(ctx.home, '.local', 'share', 'Trash', 'files'),
    path.join(ctx.home, '.Trash'),
  ].reduce((acc, d) => acc.concat(walk(d)), []);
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
  assert.ok(rawChunkLines(ctx).some((c) => c.ih === h), 'the shared output was stored');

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
  assert.ok(found.hits.some((hit) => hit.id === ID_B), 'the second owner keeps searching it');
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
      { name: 'build.lock', file: path.join(dirOf(ctx), 'build.lock'), body: { pid: holder.pid, startedAt: new Date().toISOString(), token: 'x' } },
      { name: 'raw/build.lock', file: path.join(dirOf(ctx), 'raw', 'build.lock'), body: { pid: holder.pid, startedAt: new Date().toISOString(), token: 'x' } },
      { name: 'meta.lock', file: path.join(dirOf(ctx), 'meta.lock'), body: { pid: holder.pid, updatedAt: Date.now(), token: 'x' } },
      { name: 'raw/meta.lock', file: path.join(dirOf(ctx), 'raw', 'meta.lock'), body: { pid: holder.pid, updatedAt: Date.now(), token: 'x' } },
    ];
    for (const c of cases) {
      writeLock(c.file, c.body);
      try {
        assert.throws(
          () => convindex.forget(ctx, id, { confirm: true }),
          (e) => {
            assert.match(e.message, new RegExp(c.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
            return true;
          },
        );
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
      assert.throws(
        () => convindex.forget(ctx, id, { confirm: true }),
        /Trash/,
      );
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
  assert.ok((await convindex.search(ctx2, 'sharedquokka', { mode: 'lexical', raw: true })).hits.some((x) => x.id === ID_B));
});

test('K8: --undo plus a build restores the conversation, and a broken file stops the build', async function () {
  const ctx = await built(ctxFor());
  seedPair(ctx);
  await convindex.build(ctx, {});
  convindex.forget(ctx, ID_A, { confirm: true });
  assert.strictEqual((await convindex.search(ctx, 'alpacaalpha', { mode: 'lexical' })).hits.length, 0);

  const undo = convindex.forget(ctx, ID_A, { undo: true });
  assert.strictEqual(undo.undone, true);
  assert.ok(!fs.existsSync(convindex.forgottenPath(ctx, dirOf)) || !fs.readFileSync(convindex.forgottenPath(ctx, dirOf), 'utf8').includes(convindex.keyOf(ID_A)));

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
