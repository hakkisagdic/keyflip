// The scan must never hang on one transcript and must not hide what it left out (FAB-2914 D0 / FAB-3389): a big
// transcript still being written is indexed up to its stable prefix and counted as `live` (never deferred),
// never-indexed sources go first (oldest first), progress survives a stopped or killed run, a slow conversation is
// put off with its finished part kept, a huge transcript is read as a stream, Antigravity's ACP / IDE / root
// transcripts are discovered, and `conv status` shows the gap. Synthetic transcripts only.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import cp from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx } from './helpers.js';
import * as config from '../src/config.js';
import * as convindex from '../src/convindex.js';
import * as conversations from '../src/conversations.js';
import * as foreign from '../src/foreign.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');
const MB = 1048576;

function ctxFor() {
  const ctx = makeCtx();
  ctx.env = {};
  return ctx;
}

function projDir(ctx) {
  const dir = path.join(ctx.home, '.claude', 'projects', '-work-proj');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeClaude(ctx, id, turns, mtime) {
  const file = path.join(projDir(ctx), id + '.jsonl');
  const lines = turns.map((text, i) => ({
    type: i % 2 ? 'assistant' : 'user',
    timestamp: '2026-10-01T10:' + String(i % 60).padStart(2, '0') + ':00Z',
    message: { role: i % 2 ? 'assistant' : 'user', content: text },
  }));
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  if (mtime) fs.utimesSync(file, mtime, mtime);
  return file;
}

// n small transcripts, the i-th one i minutes after `base`.
function seed(ctx, prefix, n, base) {
  const files = [];
  for (let i = 0; i < n; i++) {
    const id = prefix + String(i).padStart(3, '0');
    files.push(
      writeClaude(
        ctx,
        id,
        ['Question ' + i + ' about ' + id, 'Answer ' + i + ' for ' + id],
        new Date(base + i * 60000),
      ),
    );
  }
  return files;
}

// A transcript of `mb` MB that takes no disk (sparse) and was written just now.
function liveGiant(ctx, name, mb) {
  const file = path.join(projDir(ctx), name + '.jsonl');
  const fd = fs.openSync(file, 'w');
  fs.ftruncateSync(fd, mb * MB);
  fs.closeSync(fd);
  return file;
}

function readManifest(ctx) {
  return JSON.parse(fs.readFileSync(convindex.metaPath(ctx), 'utf8'));
}

function deadPid() {
  return cp.spawnSync(process.execPath, ['-e', '']).pid;
}

function runCli(ctx, args) {
  return cp.spawnSync(process.execPath, [BIN].concat(args), {
    encoding: 'utf8',
    timeout: 120000,
    env: Object.assign({}, process.env, {
      HOME: ctx.home,
      USERPROFILE: ctx.home,
      XDG_CONFIG_HOME: path.join(ctx.home, '.config'),
      KEYFLIP_CONFIG_DIR: ctx.configDir,
      APPDATA: path.join(ctx.home, 'AppData', 'Roaming'),
      CODEX_HOME: path.join(ctx.home, '.codex'),
      CLAUDE_CONFIG_DIR: path.join(ctx.home, '.claude'), // it wins over HOME
      KEYFLIP_TEST_CLAUDE: 'stopped',
    }),
  });
}

test('K1: 200 never-indexed sources and a live transcript are all indexed (live counted, never deferred, legacy ledger cleared)', async function () {
  const ctx = ctxFor();
  seed(ctx, 'old-', 200, Date.now() - 30 * 86400000);
  const liveFile = writeClaude(ctx, 'live-active', ['Live question one', 'Live answer one']);
  // Seed a legacy 'live' ledger entry from an older scan-state.json to verify it still reads and gets cleared.
  fs.mkdirSync(convindex.dirOf(ctx), { recursive: true });
  fs.writeFileSync(
    convindex.scanStatePath(ctx),
    JSON.stringify({
      version: 1,
      deferred: {
        [path.resolve(liveFile)]: { reason: 'live', size: fs.statSync(liveFile).size, mtimeMs: Date.now() },
      },
      current: null,
      lastRun: null,
    }),
  );
  assert.strictEqual(convindex.readScanState(ctx).deferred[path.resolve(liveFile)].reason, 'live');

  const r = await convindex.build(ctx, { liveSkipMb: 0.00001, liveSkipMinutes: 60 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.stopped, undefined);
  assert.strictEqual(r.indexed, 201, 'all sources including the live one went in');
  assert.strictEqual(r.deferred, 0);
  assert.deepStrictEqual(r.deferredReasons, {});
  assert.strictEqual(r.live, 1);
  assert.strictEqual(r.coverage.inIndex, 201);
  assert.strictEqual(r.coverage.missing, 0);
  assert.strictEqual(Object.keys(readManifest(ctx).sources).length, 201);

  const state = convindex.readScanState(ctx);
  assert.strictEqual(state.deferred[path.resolve(liveFile)], undefined, 'legacy live ledger entry was cleared');
  assert.strictEqual(state.lastRun.live, 1);
  const st = convindex.status(ctx);
  assert.strictEqual(st.scan.discovered, 201);
  assert.strictEqual(st.scan.inIndex, 201);
  assert.strictEqual(st.scan.live, 1);
  assert.strictEqual(st.scan.missing, 0);
});

test('K1 (CLI): `conv index --no-embed` indexes a live >1 MB transcript and reports `1 live` without deferring', function () {
  const ctx = ctxFor();
  seed(ctx, 'cli-', 5, Date.now() - 86400000);
  const bigTurns = [];
  const pad = 'z'.repeat(12000);
  for (let i = 0; i < 100; i++) bigTurns.push('Live CLI turn ' + i + ' ' + pad);
  const liveFile = writeClaude(ctx, 'live-cli', bigTurns);
  assert.ok(fs.statSync(liveFile).size > MB);
  config.set(ctx, 'conv.liveSkipMb', '1');
  const idx = runCli(ctx, ['conv', 'index', '--no-embed']);
  assert.strictEqual(idx.status, 0, idx.stderr);
  assert.match(idx.stdout, /1 live/);
  assert.doesNotMatch(idx.stdout, /Deferred to a later run/);
  const st = runCli(ctx, ['conv', 'status']);
  assert.strictEqual(st.status, 0, st.stderr);
  assert.match(st.stdout, /6 discovered · 6 in the index · 0 not · 1 live/);
  const js = runCli(ctx, ['conv', 'status', '--json']);
  assert.strictEqual(js.status, 0, js.stderr);
  const doc = JSON.parse(js.stdout);
  assert.strictEqual(doc.scan.live, 1);
  assert.strictEqual(doc.scan.inIndex, 6);
  assert.strictEqual(doc.scan.missing, 0);
});

test('live transcript growth: appends whole lines, ignores torn half-line, and keeps prior chunkHashes as a prefix', async function () {
  const ctx = ctxFor();
  const q1 = 'Initial live question ' + 'a'.repeat(800);
  const a1 = 'Initial live answer ' + 'b'.repeat(800);
  const file = writeClaude(ctx, 'grows', [q1, a1]);
  const r1 = await convindex.build(ctx, { liveSkipMb: 0.0001, liveSkipMinutes: 60 });
  assert.strictEqual(r1.deferred, 0);
  assert.strictEqual(r1.live, 1);
  assert.strictEqual(r1.indexed, 1);
  const row1 = readManifest(ctx).sources['claude:local:grows'];
  assert.ok(row1);
  assert.strictEqual(row1.counts.messages, 2);
  const oldHashes = row1.chunkHashes.slice();
  assert.ok(oldHashes.length >= 1);

  // Append two complete JSONL message lines plus a torn half line without trailing newline.
  const q2 = 'Appended live question ' + 'c'.repeat(800);
  const a2 = 'Appended live answer ' + 'd'.repeat(800);
  fs.appendFileSync(
    file,
    JSON.stringify({ type: 'user', message: { role: 'user', content: q2 } }) +
      '\n' +
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: a2 } }) +
      '\n' +
      '{"type":"user","message":{"role":"user","content":"tornhalfmarker',
  );
  const r2 = await convindex.build(ctx, { liveSkipMb: 0.0001, liveSkipMinutes: 60 });
  assert.strictEqual(r2.deferred, 0);
  assert.strictEqual(r2.live, 1);
  assert.strictEqual(r2.indexed, 1);
  const row2 = readManifest(ctx).sources['claude:local:grows'];
  assert.strictEqual(row2.counts.messages, 4);
  assert.deepStrictEqual(row2.chunkHashes.slice(0, oldHashes.length), oldHashes);
  const chunkText = fs.readFileSync(convindex.chunkPath(ctx, 'claude:local:grows'), 'utf8');
  assert.ok(chunkText.includes('Appended live answer'));
  assert.ok(!chunkText.includes('tornhalfmarker'));

  // liveSkipMb: 0 disables the live counter while keeping the transcript indexed.
  const r3 = await convindex.build(ctx, { liveSkipMb: 0 });
  assert.strictEqual(r3.deferred, 0);
  assert.strictEqual(r3.live, 0);
  assert.strictEqual(r3.reused, 1);
});

test('a capped conversation records capped: true in manifest and adds a warning to the index report', async function () {
  const ctx = ctxFor();
  const file = writeClaude(
    ctx,
    'capped-src',
    [
      'First turn over fifty bytes of message text content here.',
      'Second turn over fifty bytes of message text content here.',
      'Third turn dropped by the text cap here.',
    ],
    new Date(Date.now() - 86400000),
  );
  const r = await convindex.build(ctx, { maxTextBytes: 120 });
  assert.strictEqual(r.indexed, 1);
  const row = readManifest(ctx).sources['claude:local:capped-src'];
  assert.strictEqual(row.capped, true);
  assert.ok(
    r.warnings.some(
      (w) =>
        w.path === file &&
        w.app === 'claude' &&
        w.error === 'kept the first ' + row.counts.messages + ' messages; the rest are only in the raw layer',
    ),
    JSON.stringify(r.warnings),
  );
});

test('K2 order: never-indexed sources are scanned first, oldest first; unchanged ones last', async function () {
  const ctx = ctxFor();
  const base = Date.now() - 10 * 86400000;
  seed(ctx, 'known-', 4, base + 3600000 * 24);
  await convindex.build(ctx, {});
  // new ones, some older and some newer than the indexed ones, written in a shuffled order
  const fresh = [];
  [3, 0, 4, 1, 2].forEach((i) => {
    fresh[i] = writeClaude(
      ctx,
      'new-' + i,
      ['New question ' + i, 'New answer ' + i],
      new Date(base + i * 7200000 * 24),
    );
  });
  const order = [];
  const r = await convindex.build(ctx, {
    onProgress: (p) => {
      if (p.phase === 'scan') order.push(p.id);
    },
  });
  assert.strictEqual(r.indexed, 5);
  assert.strictEqual(r.reused, 4);
  assert.deepStrictEqual(order.slice(0, 5), fresh, 'never indexed, oldest first');
  assert.ok(
    order.slice(5).every((p) => /known-/.test(p)),
    'the unchanged ones come after',
  );
});

test('K2 resume: a run stopped half way leaves its progress, the next run carries on from there', async function () {
  const ctx = ctxFor();
  const files = seed(ctx, 'bk-', 30, Date.now() - 20 * 86400000);
  let calls = 0;
  const r1 = await convindex.build(ctx, {
    maxRssMb: 200,
    rssProbe: () => (++calls > 12 ? 300 * MB : 50 * MB),
  });
  assert.strictEqual(r1.stopped.reason, 'memory');
  const rows1 = Object.values(readManifest(ctx).sources).map((r) => r.path);
  assert.ok(rows1.length >= 5 && rows1.length < 30, 'part of the backlog went in: ' + rows1.length);
  assert.deepStrictEqual(rows1.slice().sort(), files.slice(0, rows1.length), 'the oldest ones went first');
  assert.strictEqual(convindex.readScanState(ctx).lastRun.stopped, 'memory');
  assert.strictEqual(convindex.status(ctx).scan.notReached, 30 - rows1.length);

  const r2 = await convindex.build(ctx, {});
  assert.strictEqual(r2.stopped, undefined);
  assert.strictEqual(r2.reused, rows1.length, 'what was done is not parsed again');
  assert.strictEqual(r2.indexed, 30 - rows1.length);
  assert.strictEqual(r2.coverage.missing, 0);
});

test('a SIGTERM-like signal stops the scan cleanly and keeps what was scanned', async function () {
  const ctx = ctxFor();
  seed(ctx, 'sig-', 10, Date.now() - 86400000);
  let n = 0;
  let sig = null;
  const r = await convindex.build(ctx, {
    signalled: () => sig,
    onProgress: (p) => {
      if (p.phase === 'scan' && ++n === 4) sig = 'SIGTERM';
    },
  });
  assert.strictEqual(r.stopped.reason, 'signal');
  assert.match(r.stopped.message, /SIGTERM/);
  const rows = Object.keys(readManifest(ctx).sources).length;
  assert.ok(rows >= 3 && rows < 10, 'scanned rows were committed: ' + rows);
});

test('a real SIGTERM stops a scan of unchanged rows, which never awaits on its own', async function () {
  const ctx = ctxFor();
  seed(ctx, 'real-sig-', 6, Date.now() - 86400000);
  await convindex.build(ctx, {});
  let n = 0;
  const r = await convindex.build(ctx, {
    stopOnSignal: true,
    onProgress: (p) => {
      if (p.phase !== 'scan' || ++n !== 2) return;
      process.kill(process.pid, 'SIGTERM');
      // Busy for a second: the loop must hand the event loop a turn before the next source.
      const until = Date.now() + 1100;
      while (Date.now() < until) {
        /* busy */
      }
    },
  });
  assert.ok(r.stopped, 'the run stopped on the signal');
  assert.match(r.stopped.message, /SIGTERM/);
});

test('a source a dead run had in hand goes to the back; after three deaths on the same file it is left out', async function () {
  const ctx = ctxFor();
  const base = Date.now() - 5 * 86400000;
  const victim = writeClaude(ctx, 'victim', ['Victim question', 'Victim answer'], new Date(base));
  seed(ctx, 'other-', 3, base + 3600000);
  const st = fs.statSync(victim);
  const key = path.resolve(victim);
  fs.mkdirSync(convindex.dirOf(ctx), { recursive: true });
  const writeState = (state) => fs.writeFileSync(convindex.scanStatePath(ctx), JSON.stringify(state));

  // one death: it is still parsed, but after the others (it is the oldest, so it would have been first)
  writeState({
    deferred: {},
    current: { key: key, pid: deadPid(), size: st.size, mtimeMs: st.mtimeMs, startedAt: new Date().toISOString() },
  });
  const order = [];
  const r1 = await convindex.build(ctx, {
    onProgress: (p) => {
      if (p.phase === 'scan') order.push(p.id);
    },
  });
  assert.strictEqual(r1.indexed, 4);
  assert.strictEqual(order[order.length - 1], victim, 'the source a run died on is taken last');
  assert.strictEqual(Object.keys(convindex.readScanState(ctx).deferred).length, 0, 'parsed fine: forgotten');

  // a live run's note is not a death
  writeState({ deferred: {}, current: { key: key, pid: process.pid, size: st.size, mtimeMs: st.mtimeMs } });
  await convindex.build(ctx, {});
  assert.strictEqual(convindex.readScanState(ctx).deferred[key], undefined);

  // the third death on the same unchanged file: left out (its row stays), until the file changes
  fs.appendFileSync(victim, JSON.stringify({ type: 'user', message: { role: 'user', content: 'again' } }) + '\n');
  const st2 = fs.statSync(victim);
  writeState({
    deferred: { [key]: { reason: 'killed', size: st2.size, mtimeMs: st2.mtimeMs, attempts: 2 } },
    current: { key: key, pid: deadPid(), size: st2.size, mtimeMs: st2.mtimeMs },
  });
  const r3 = await convindex.build(ctx, {});
  assert.strictEqual(r3.deferred, 1);
  assert.deepStrictEqual(r3.deferredReasons, { killed: 1 });
  assert.ok(readManifest(ctx).sources['claude:local:victim'], 'the older copy stays');
  assert.strictEqual(convindex.readScanState(ctx).deferred[key].attempts, 3);
  fs.appendFileSync(victim, JSON.stringify({ type: 'user', message: { role: 'user', content: 'changed' } }) + '\n');
  const r4 = await convindex.build(ctx, {});
  assert.strictEqual(r4.deferred, 0, 'a changed file is tried again');
  assert.strictEqual(r4.indexed, 1);
});

test('the heavy source in hand is written down while it is parsed, and cleared after', async function () {
  const ctx = ctxFor();
  config.set(ctx, 'conv.profanityModel', 'Horizon-Labs/multilingual-toxicity-small');
  // a 9 MB transcript (over the 8 MB "heavy" line): one long tool output and a few real turns
  const file = path.join(projDir(ctx), 'heavy.jsonl');
  const filler = 'x'.repeat(9 * MB);
  fs.writeFileSync(
    file,
    [
      { type: 'user', message: { role: 'user', content: 'Heavy question about the parser' } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: filler }] } },
      { type: 'assistant', message: { role: 'assistant', content: 'Heavy answer about the parser' } },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
  );
  fs.utimesSync(file, new Date(Date.now() - 86400000), new Date(Date.now() - 86400000));
  let seen = null;
  const r = await convindex.build(ctx, {
    profanityClassifier: async (texts) => {
      seen = convindex.readScanState(ctx).current;
      return texts.map(() => ({ score: 0 }));
    },
  });
  assert.strictEqual(r.indexed, 1);
  assert.ok(seen, 'the classifier ran while the source was written down');
  assert.strictEqual(seen.key, path.resolve(file));
  assert.strictEqual(seen.pid, process.pid);
  assert.strictEqual(convindex.readScanState(ctx).current, null);
});

test('a conversation over its time budget is put off; the next run classifies only what is left', async function () {
  const ctx = ctxFor();
  config.set(ctx, 'conv.profanityModel', 'Horizon-Labs/multilingual-toxicity-small');
  const turns = [];
  for (let i = 0; i < 300; i++) turns.push('Sentence number ' + i + ' talks about item ' + i + '.');
  const file = writeClaude(ctx, 'slowpoke', turns, new Date(Date.now() - 86400000));
  let now = 1000000;
  const seen = [];
  const slow = async (texts) => {
    now += 600; // each batch takes 0.6 s of the fake clock
    texts.forEach((t) => seen.push(t));
    return texts.map(() => ({ score: 0.01 }));
  };
  const r1 = await convindex.build(ctx, { profanityClassifier: slow, clock: () => now, maxSourceMs: 1000 });
  assert.strictEqual(r1.deferred, 1);
  assert.deepStrictEqual(r1.deferredReasons, { slow: 1 });
  assert.strictEqual(r1.indexed, 0);
  assert.strictEqual(r1.coverage.missingDeferred, 1);
  const firstRun = seen.length;
  assert.ok(firstRun >= 64 && firstRun < 300, 'part was classified: ' + firstRun);
  const cacheFile = convindex.classifyCachePath(ctx, path.resolve(file));
  assert.ok(fs.existsSync(cacheFile), 'the finished part is kept on disk');
  const kept = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.strictEqual(Object.keys(kept.scores).length, firstRun);
  assert.ok(!fs.readFileSync(cacheFile, 'utf8').includes('Sentence number'), 'no sentence text is stored');
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(cacheFile).mode & 0o777, 0o600);
  assert.strictEqual(convindex.readScanState(ctx).deferred[path.resolve(file)].reason, 'slow');

  seen.length = 0;
  const r2 = await convindex.build(ctx, { profanityClassifier: slow, clock: () => now, maxSourceMs: 0 });
  assert.strictEqual(r2.deferred, 0);
  assert.strictEqual(r2.indexed, 1);
  assert.strictEqual(seen.length, 300 - firstRun, 'only the sentences not classified before were sent');
  assert.strictEqual(Object.keys(convindex.readScanState(ctx).deferred).length, 0);
});

test('a long conversation is classified a window of messages at a time and every window is masked', async function () {
  const ctx = ctxFor();
  config.set(ctx, 'conv.profanityModel', 'Horizon-Labs/multilingual-toxicity-small');
  const turns = [];
  for (let i = 0; i < 900; i++) turns.push(i % 97 === 0 ? 'Sen tam bir beceriksizsin ' + i : 'Plain turn ' + i + '.');
  writeClaude(ctx, 'win', turns, new Date(Date.now() - 86400000));
  const sizes = [];
  const r = await convindex.build(ctx, {
    profanityClassifier: async (texts) => {
      sizes.push(texts.length);
      return texts.map((t) => ({ score: t.includes('beceriksizsin') ? 0.95 : 0.01 }));
    },
  });
  const text = fs.readFileSync(convindex.chunkPath(ctx, 'claude:local:win'), 'utf8');
  assert.strictEqual(r.indexed, 1);
  // 900 messages > the 400-message window: the classifier never sees the whole conversation at once
  assert.ok(Math.max.apply(null, sizes) <= 64, 'batches of at most 64 sentences');
  assert.ok(r.profanityModelMasked > 0, 'the model masked something');
  assert.ok(!text.includes('beceriksizsin'), 'every flagged sentence is masked, in every window');
  assert.ok(text.includes('Plain turn 899.'), 'the rest is kept');
});

test('K3: a transcript bigger than the whole-file cap is streamed, never read whole into memory', function () {
  const ctx = ctxFor();
  const file = path.join(projDir(ctx), 'huge.jsonl');
  const fd = fs.openSync(file, 'w');
  const pad = 'y'.repeat(MB - 200);
  let n = 0;
  // 180 MB: over the 160 MB cap a whole-file read refuses, mostly tool output (as in real transcripts)
  for (let i = 0; i < 180; i++) {
    fs.writeSync(
      fd,
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: pad }] } }) +
        '\n',
    );
    fs.writeSync(
      fd,
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'Streaming question ' + i } }) +
        '\n' +
        JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'Streaming answer ' + i } }) +
        '\n',
    );
    n += 2;
  }
  fs.closeSync(fd);
  const size = fs.statSync(file).size;
  assert.ok(size > 160 * MB);
  fs.utimesSync(file, new Date(Date.now() - 86400000), new Date(Date.now() - 86400000));
  // The child runs with a small V8 heap, so garbage is collected as it goes and the resident peak shows what the
  // indexer really holds. A whole-file read would add the file's size on top of the baseline by itself.
  const script =
    'const ci = await import(' +
    JSON.stringify(new URL('../src/convindex.js', import.meta.url).href) +
    ');' +
    'const ctx = JSON.parse(process.argv[1]);' +
    'const base = process.memoryUsage.rss();' +
    'const r = await ci.build(ctx, {});' +
    'process.stdout.write(JSON.stringify({ indexed: r.indexed, errors: r.errors.length, base: base, ' +
    'peak: process.resourceUsage().maxRSS * 1024 }));';
  const res = cp.spawnSync(
    process.execPath,
    [
      '--max-old-space-size=32',
      '--input-type=module',
      '-e',
      script,
      JSON.stringify({ home: ctx.home, configDir: ctx.configDir, env: {} }),
    ],
    { encoding: 'utf8', timeout: 180000, env: Object.assign({}, process.env, { KEYFLIP_TEST_OFFLINE: '1' }) },
  );
  try {
    fs.rmSync(file, { force: true });
  } catch {
    /* tmp */
  }
  assert.strictEqual(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.strictEqual(out.errors, 0);
  assert.strictEqual(out.indexed, 1, 'the huge transcript was indexed');
  const m = readManifest(ctx);
  assert.strictEqual(m.sources['claude:local:huge'].counts.messages, n);
  const grew = out.peak - out.base;
  assert.ok(
    grew < size / 2,
    'memory grew ' + Math.round(grew / MB) + ' MB while indexing a ' + Math.round(size / MB) + ' MB transcript',
  );
});

test('K4: Antigravity transcripts in the ACP, IDE and root folders are discovered; the backup copy is not', function () {
  const ctx = ctxFor();
  const brain = (folder, id) => {
    const d = path.join(ctx.home, '.gemini', folder, 'brain', id, '.system_generated', 'logs');
    fs.mkdirSync(d, { recursive: true });
    const f = path.join(d, 'transcript.jsonl');
    fs.writeFileSync(
      f,
      [
        { type: 'USER_INPUT', content: 'Question from ' + folder, created_at: '2026-12-01T10:00:00Z' },
        { type: 'PLANNER_RESPONSE', content: 'Answer from ' + folder, created_at: '2026-12-01T10:00:05Z' },
      ]
        .map((l) => JSON.stringify(l))
        .join('\n') + '\n',
    );
    fs.writeFileSync(path.join(d, 'transcript_full.jsonl'), '');
    return f;
  };
  const cli = brain('antigravity-cli', 'cli-1');
  const acp = brain('antigravity-acp', 'acp0123456789abcdef');
  const ide = brain('antigravity-ide', 'ide-1');
  const app = brain('antigravity', 'app-1');
  brain('antigravity-backup', 'app-1');
  const found = foreign.discover({ home: ctx.home }).filter((f) => f.tool === 'gemini');
  assert.deepStrictEqual(found.map((f) => f.path).sort(), [cli, acp, ide, app].sort());
  const bySurface = {};
  found.forEach((f) => {
    bySurface[f.surface] = f.path;
  });
  assert.deepStrictEqual(bySurface, { cli: cli, acp: acp, ide: ide, app: app });
  const srcs = conversations.discover(ctx, { apps: ['gemini'] });
  assert.strictEqual(srcs.length, 4);
  const conv = conversations.load(
    ctx,
    srcs.find((s) => s.path === acp),
  );
  assert.strictEqual(conv.id, 'gemini:acp0123456789abcdef');
  assert.strictEqual(conv.surface, 'acp');
  assert.strictEqual(conv.counts.messages, 2);
});

test('K2 (CLI): an ACP transcript shows in `conv list --app gemini --json`', function () {
  const ctx = ctxFor();
  const d = path.join(ctx.home, '.gemini', 'antigravity-acp', 'brain', 'acpcafe', '.system_generated', 'logs');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(
    path.join(d, 'transcript.jsonl'),
    JSON.stringify({ type: 'USER_INPUT', content: 'Hello from the ACP server', created_at: '2026-12-01T10:00:00Z' }) +
      '\n',
  );
  const res = runCli(ctx, ['conv', 'list', '--app', 'gemini', '--json']);
  assert.strictEqual(res.status, 0, res.stderr);
  const rows = JSON.parse(res.stdout);
  const list = Array.isArray(rows) ? rows : rows.conversations || rows.rows || [];
  assert.ok(
    list.some((r) => r.id === 'gemini:acpcafe'),
    'the ACP conversation is listed: ' + res.stdout.slice(0, 300),
  );
});

test('config: the scan keys have sane defaults and validate', function () {
  const ctx = ctxFor();
  assert.strictEqual(config.get(ctx, 'conv.liveSkipMb'), 100);
  assert.strictEqual(config.get(ctx, 'conv.liveSkipMinutes'), 10);
  assert.strictEqual(config.get(ctx, 'conv.maxSourceMinutes'), 10);
  assert.strictEqual(config.get(ctx, 'conv.maxSourceMb') * MB, conversations.MAX_STREAM_BYTES);
  assert.throws(() => config.set(ctx, 'conv.liveSkipMb', '-1'));
  assert.throws(() => config.set(ctx, 'conv.maxSourceMinutes', 'soon'));
});
