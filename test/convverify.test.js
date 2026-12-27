// FAB-2914 D4: the completeness check (`keyflip conv verify`) and archives that stay readable. Before any vendor
// store is cleaned, the index must provably hold each source: its messages, its images (hash-set fingerprint +
// image store) and its raw items. `sessions archive` removes a session's live files only when that check is green
// and the gz reads back identical; the archived `.jsonl.gz` (with its sub-agents and tool-results) stays a source
// for show, search and images. Synthetic transcripts and images only; a fixture HOME per test.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';
import _child_process from 'child_process';
import { fileURLToPath } from 'url';
import * as conversations from '../src/conversations.js';
import * as gzlines from '../src/gzlines.js';
import * as archive from '../src/archive.js';
import * as convverify from '../src/convverify.js';
import * as config from '../src/config.js';
import { makeCtx } from './helpers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');
const PROJECT = '-work-verify';
const SID = 'abcdef12-0000-4000-8000-0000000d4001';
const SID2 = 'fedcba98-0000-4000-8000-0000000d4002';
const AGENT = 'a1b2c3d4e5f6';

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
const IMG1 = png(3, 2, [255, 0, 0]);
const IMG2 = png(4, 4, [0, 0, 255]);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const imgBlock = (buf) => ({
  type: 'image',
  source: { type: 'base64', media_type: 'image/png', data: buf.toString('base64') },
});
const lines = (turns) => turns.map((t) => JSON.stringify(t)).join('\n') + '\n';
const T = (i) => '2026-03-01T10:00:' + String(i).padStart(2, '0') + '.000Z';
const user = (i, sid, content) => ({
  type: 'user',
  timestamp: T(i),
  cwd: '/work/verify',
  sessionId: sid,
  message: { role: 'user', content: content },
});
const assistant = (i, sid, content) => ({
  type: 'assistant',
  timestamp: T(i),
  sessionId: sid,
  message: { role: 'assistant', content: content },
});

// A session with two images, a tool call whose output only the raw layer keeps, and a sub-agent.
function mainTranscript() {
  return lines([
    user(0, SID, [{ type: 'text', text: 'the lighthouse panel looks wrong' }, imgBlock(IMG1)]),
    assistant(1, SID, [
      { type: 'text', text: 'Let me list the beacon files.' },
      { type: 'tool_use', id: 'toolu_v1', name: 'Bash', input: { command: 'ls beacons' } },
    ]),
    user(2, SID, [{ type: 'tool_result', tool_use_id: 'toolu_v1', content: 'zephyrquokka.cfg\nharbor.cfg' }]),
    assistant(3, SID, [{ type: 'text', text: 'Two beacon files are there.' }]),
    user(4, SID, [{ type: 'text', text: 'and the lighthouse after the fix' }, imgBlock(IMG2)]),
    assistant(5, SID, [{ type: 'text', text: 'The panel is clean now.' }]),
  ]);
}
// The session is over: its file was last written some hours ago.
function rest(file, hours) {
  const at = new Date(Date.now() - (hours || 1) * 3600000);
  fs.utimesSync(file, at, at);
}
function agentTranscript() {
  return lines([
    user(0, SID, [{ type: 'text', text: 'check the marmalade relay settings' }]),
    assistant(1, SID, [{ type: 'text', text: 'The marmalade relay is set to port 9000.' }]),
  ]);
}
function otherTranscript() {
  return lines([
    user(0, SID2, [{ type: 'text', text: 'a separate pelican question' }]),
    assistant(1, SID2, [{ type: 'text', text: 'A separate pelican answer.' }]),
  ]);
}

function projDir(h) {
  return path.join(h, '.claude', 'projects', PROJECT);
}
function mainPath(h) {
  return path.join(projDir(h), SID + '.jsonl');
}
function home() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-verify-'));
  const dir = projDir(h);
  fs.mkdirSync(path.join(dir, SID, 'subagents'), { recursive: true });
  fs.mkdirSync(path.join(dir, SID, 'tool-results'), { recursive: true });
  fs.writeFileSync(mainPath(h), mainTranscript());
  fs.writeFileSync(path.join(dir, SID, 'subagents', 'agent-' + AGENT + '.jsonl'), agentTranscript());
  fs.writeFileSync(path.join(dir, SID, 'tool-results', 'toolu_v1.txt'), 'saved output: nebulawombat line\n');
  rest(mainPath(h), 2);
  rest(path.join(dir, SID, 'subagents', 'agent-' + AGENT + '.jsonl'), 2);
  return h;
}
function env(h) {
  return Object.assign({}, process.env, {
    HOME: h,
    USERPROFILE: h,
    XDG_CONFIG_HOME: path.join(h, '.config'),
    KEYFLIP_CONFIG_DIR: path.join(h, '.config', 'keyflip'),
    APPDATA: path.join(h, 'AppData', 'Roaming'),
    CODEX_HOME: path.join(h, '.codex'),
    // It wins over HOME: a run started inside a keyflip session would read that session's real transcripts.
    CLAUDE_CONFIG_DIR: path.join(h, '.claude'),
    KEYFLIP_TEST_CLAUDE: 'stopped',
  });
}
function run(h, args) {
  return _child_process.spawnSync(process.execPath, [BIN].concat(args), { encoding: 'utf8', cwd: h, env: env(h) });
}
function json(r) {
  return JSON.parse(r.stdout.trim().split('\n').filter(Boolean).pop());
}
function index(h, extra) {
  const r = run(h, ['conv', 'index', '--no-embed'].concat(extra || []));
  assert.strictEqual(r.status, 0, r.stderr + r.stdout);
  return r;
}
function verify(h, extra) {
  return run(h, ['conv', 'verify', '--json'].concat(extra || []));
}
// Every file under a dir, relative, with its bytes.
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = fs.readFileSync(p).toString('base64');
    }
  };
  walk(dir);
  return out;
}
const archiveDir = (h) => path.join(h, '.config', 'keyflip', 'archive', PROJECT);

// ---- reading gz ----------------------------------------------------------------------------

test('gz lines: in memory and through a temp file give the lines a plain read gives', function () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-gzlines-'));
  const body = Array.from({ length: 3000 }, (_, i) => JSON.stringify({ n: i, t: 'çağrı ' + 'x'.repeat(i % 97) })).join(
    '\n',
  );
  const plain = path.join(dir, 's.jsonl');
  fs.writeFileSync(plain, body + '\n');
  fs.writeFileSync(plain + '.gz', zlib.gzipSync(Buffer.from(body + '\n')));
  const read = (file, opts) => {
    const got = [];
    conversations.forEachLine(file, (l) => got.push(l), opts);
    return got;
  };
  const want = read(plain);
  assert.strictEqual(want.length, 3000);
  assert.deepStrictEqual(read(plain + '.gz'), want, 'in memory');
  assert.deepStrictEqual(read(plain + '.gz', { gzMemoryBytes: 4096 }), want, 'through a temp file');
  // The temp dir is gone afterwards.
  const tmps = () => fs.readdirSync(os.tmpdir()).filter((n) => n.indexOf('keyflip-gz-') === 0).length;
  const n0 = tmps();
  read(plain + '.gz', { gzMemoryBytes: 4096 });
  assert.strictEqual(tmps(), n0);
  // A line over the cap is skipped and counted, as for a plain file.
  let over = 0;
  gzlines.eachBufferLine(Buffer.from('short\n' + 'y'.repeat(50) + '\nlast'), () => {}, {
    maxLineChars: 10,
    onOversizedLine: () => over++,
  });
  assert.strictEqual(over, 1);
  fs.writeFileSync(path.join(dir, 'bad.jsonl.gz'), 'not gzip');
  assert.throws(() => read(path.join(dir, 'bad.jsonl.gz')), /could not decompress/);
});

test('gzlines.isGz and gzlines.gunzipSmall handle extensions, limits, ENOENT, and corrupt input', function () {
  assert.strictEqual(gzlines.isGz('session.jsonl.gz'), true);
  assert.strictEqual(gzlines.isGz('/archive/SESSION.JSONL.GZ'), true);
  assert.strictEqual(gzlines.isGz('session.jsonl'), false);
  assert.strictEqual(gzlines.isGz('session.jsonl.gz.bak'), false);
  assert.strictEqual(gzlines.isGz(''), false);
  assert.strictEqual(gzlines.isGz(null), false);
  assert.strictEqual(gzlines.isGz(undefined), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-gzsmall-'));
  try {
    const payload = Buffer.from('a'.repeat(256) + '\n');
    const validPath = path.join(dir, 'valid.jsonl.gz');
    fs.writeFileSync(validPath, zlib.gzipSync(payload));

    assert.deepStrictEqual(gzlines.gunzipSmall(validPath, 512), payload);
    assert.strictEqual(gzlines.gunzipSmall(validPath, 32), null);

    assert.strictEqual(gzlines.MEMORY_BYTES, 64 * 1024 * 1024);
    assert.deepStrictEqual(gzlines.gunzipSmall(validPath, 0), payload);
    assert.deepStrictEqual(gzlines.gunzipSmall(validPath, -1), payload);
    assert.deepStrictEqual(gzlines.gunzipSmall(validPath), payload);

    assert.throws(() => gzlines.gunzipSmall(path.join(dir, 'missing.jsonl.gz')), { code: 'ENOENT' });

    const corruptPath = path.join(dir, 'corrupt.jsonl.gz');
    fs.writeFileSync(corruptPath, 'not a gzip stream');
    assert.throws(
      () => gzlines.gunzipSmall(corruptPath),
      (err) => {
        assert.match(err.message, /could not decompress corrupt\.jsonl\.gz:/);
        assert.ok(err.cause instanceof Error);
        return true;
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gzlines.withGunzippedFile throws on child error and cleans temp dir', function () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-withgz-'));
  const gzTmps = () =>
    fs
      .readdirSync(os.tmpdir())
      .filter((n) => n.startsWith('keyflip-gz-'))
      .sort();
  const before = gzTmps();
  try {
    const badPath = path.join(dir, 'bad-child.jsonl.gz');
    fs.writeFileSync(badPath, 'not gzip');
    let called = false;
    assert.throws(
      () =>
        gzlines.withGunzippedFile(badPath, () => {
          called = true;
        }),
      /could not decompress bad-child\.jsonl\.gz:/,
    );
    assert.strictEqual(called, false);
    assert.deepStrictEqual(gzTmps(), before);

    const missingPath = path.join(dir, 'missing-child.jsonl.gz');
    let calledMissing = false;
    assert.throws(
      () =>
        gzlines.withGunzippedFile(missingPath, () => {
          calledMissing = true;
        }),
      /could not decompress missing-child\.jsonl\.gz:/,
    );
    assert.strictEqual(calledMissing, false);
    assert.deepStrictEqual(gzTmps(), before);

    const okPath = path.join(dir, 'ok.jsonl.gz');
    fs.writeFileSync(okPath, zlib.gzipSync(Buffer.from('line1\nline2\n')));
    const sentinel = new Error('callback exploded');
    let createdDir = '';
    assert.throws(
      () =>
        gzlines.withGunzippedFile(okPath, (out) => {
          createdDir = path.dirname(out);
          assert.strictEqual(fs.existsSync(out), true);
          throw sentinel;
        }),
      (err) => err === sentinel,
    );
    assert.ok(createdDir && path.basename(createdDir).startsWith('keyflip-gz-'));
    assert.strictEqual(fs.existsSync(createdDir), false);
    assert.deepStrictEqual(gzTmps(), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gzlines.eachBufferLine covers UTF-16 cap, omitted callback, early stop, and edges', function () {
  const gotWithCap = [];
  let over = 0;
  gzlines.eachBufferLine(
    Buffer.from('ok\n' + 'a'.repeat(10) + '\n' + 'b'.repeat(15) + '\n' + '😀'.repeat(6) + '\nend\n'),
    (line) => {
      gotWithCap.push(line);
    },
    {
      maxLineChars: 10,
      onOversizedLine: () => {
        over++;
      },
    },
  );
  assert.deepStrictEqual(gotWithCap, ['ok', 'a'.repeat(10), 'end']);
  assert.strictEqual(over, 2);

  const gotWithoutCb = [];
  gzlines.eachBufferLine(
    Buffer.from('first\n' + 'c'.repeat(15) + '\n' + 'd'.repeat(40) + '\nlast\n'),
    (line) => {
      gotWithoutCb.push(line);
    },
    { maxLineChars: 10 },
  );
  assert.deepStrictEqual(gotWithoutCb, ['first', 'last']);

  const gotEarlyStop = [];
  gzlines.eachBufferLine(Buffer.from('one\ntwo\nthree\nfour\n'), (line) => {
    gotEarlyStop.push(line);
    if (line === 'one') return '';
    if (line === 'two') return false;
  });
  assert.deepStrictEqual(gotEarlyStop, ['one', 'two']);

  const gotEmpty = [];
  gzlines.eachBufferLine(Buffer.alloc(0), (line) => {
    gotEmpty.push(line);
  });
  assert.deepStrictEqual(gotEmpty, []);

  const gotNoTrail = [];
  gzlines.eachBufferLine(Buffer.from('alpha\nbeta\ngamma'), (line) => {
    gotNoTrail.push(line);
  });
  assert.deepStrictEqual(gotNoTrail, ['alpha', 'beta', 'gamma']);

  const gotSolo = [];
  gzlines.eachBufferLine(Buffer.from('solo'), (line) => {
    gotSolo.push(line);
  });
  assert.deepStrictEqual(gotSolo, ['solo']);
});

test('an archived session is a claude-archive source with the live ids; the live file wins while it exists', function () {
  const h = home();
  const ctx = makeCtx({ home: h });
  const live = conversations.discover(ctx, { apps: ['claude'] });
  const liveMain = live.find((s) => s.kind === 'claude-local');
  const liveConv = conversations.load(ctx, liveMain);
  // Archived but the live file is still there: not listed twice.
  const gzDir = path.join(ctx.configDir, 'archive', PROJECT);
  fs.mkdirSync(path.join(gzDir, SID, 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(gzDir, SID + '.jsonl.gz'), zlib.gzipSync(fs.readFileSync(mainPath(h))));
  fs.writeFileSync(
    path.join(gzDir, SID, 'subagents', 'agent-' + AGENT + '.jsonl.gz'),
    zlib.gzipSync(Buffer.from(agentTranscript())),
  );
  assert.strictEqual(
    conversations.discover(ctx, { apps: ['claude'] }).filter((s) => s.kind === 'claude-archive').length,
    0,
  );
  fs.rmSync(mainPath(h));
  fs.rmSync(path.join(projDir(h), SID), { recursive: true });
  const srcs = conversations.discover(ctx, { apps: ['claude'] });
  const arch = srcs.filter((s) => s.kind === 'claude-archive');
  assert.strictEqual(arch.length, 2, 'the transcript and its sub-agent');
  const main = arch.find((s) => s.surface === 'cli');
  assert.strictEqual(path.resolve(main.aliasPath), path.resolve(mainPath(h)));
  const conv = conversations.load(ctx, main);
  assert.strictEqual(conv.id, 'claude:local:' + SID);
  assert.deepStrictEqual(conv.messages, liveConv.messages, 'the same messages, images included');
  assert.strictEqual(conv.hash, liveConv.hash);
  const agent = conversations.load(
    ctx,
    arch.find((s) => s.surface === 'subagent'),
  );
  assert.strictEqual(agent.id, 'claude:subagent:' + SID + ':' + AGENT);
  // loadPath answers for the live path the archive stands for.
  assert.strictEqual(conversations.loadPath(ctx, mainPath(h)).id, conv.id);
  // --no-subagents leaves the archived sub-agent out.
  assert.strictEqual(
    conversations.discover(ctx, { apps: ['claude'], excludeSubagents: true }).filter((s) => s.kind === 'claude-archive')
      .length,
    1,
  );
});

// ---- K9: conv verify ----------------------------------------------------------------------

test('K9: conv verify is green on a fully indexed home and names a conversation with an added message', function () {
  const h = home();
  // Nothing indexed yet: red, every conversation not-indexed.
  const before = verify(h);
  assert.strictEqual(before.status, 1);
  const b = json(before).verify;
  assert.strictEqual(b.ok, false);
  assert.ok(b.gaps.some((g) => g.id === 'claude:local:' + SID && g.kinds.includes('not-indexed')));
  index(h);
  const clean = verify(h);
  assert.strictEqual(clean.status, 0, clean.stdout + clean.stderr);
  const v = json(clean).verify;
  assert.strictEqual(v.ok, true);
  assert.strictEqual(v.totals.gaps, 0);
  assert.strictEqual(v.apps.claude.discovered, 1);
  assert.strictEqual(v.apps.claude.inIndex, 1);
  assert.strictEqual(v.apps.claude.inRaw, 1);
  assert.strictEqual(v.apps['claude (subagent)'].inIndex, 1);
  assert.strictEqual(v.raw, 'on');
  // --deep reads every source again and agrees.
  const deep = verify(h, ['--deep']);
  assert.strictEqual(deep.status, 0, deep.stdout);
  assert.strictEqual(json(deep).verify.totals.read, 2);
  // Human output: a table and a green line.
  const human = run(h, ['conv', 'verify']);
  assert.strictEqual(human.status, 0);
  assert.match(human.stdout, /every discovered source is in the index/);
  // A message the index has not seen: exit 1, and the conversation is named (never its text).
  fs.appendFileSync(
    mainPath(h),
    lines([
      user(6, SID, [{ type: 'text', text: 'one more question about the quasarfennel' }]),
      assistant(7, SID, [{ type: 'text', text: 'Answered.' }]),
    ]),
  );
  rest(mainPath(h));
  const red = verify(h);
  assert.strictEqual(red.status, 1);
  const r = json(red).verify;
  const gap = r.gaps.find((g) => g.id === 'claude:local:' + SID);
  assert.ok(gap, JSON.stringify(r.gaps));
  assert.ok(gap.kinds.includes('messages'));
  assert.deepStrictEqual(gap.messages, { source: 7, index: 5 });
  assert.ok(!red.stdout.includes('quasarfennel'), 'no content in the report');
  const redHuman = run(h, ['conv', 'verify']);
  assert.strictEqual(redHuman.status, 1);
  assert.match(redHuman.stdout, new RegExp('claude:local:' + SID));
  assert.ok(!redHuman.stdout.includes('quasarfennel'));
  // Indexed again: green again.
  index(h);
  assert.strictEqual(verify(h).status, 0);
  // --app filters: another app has nothing discovered, so nothing is missing.
  const kiro = json(verify(h, ['--app', 'kiro'])).verify;
  assert.strictEqual(kiro.ok, true);
  assert.strictEqual(kiro.totals.discovered, 0);
});

test('conv verify is red and names the store when one could not be read, whole or in part', function () {
  const h = home();
  index(h);
  assert.strictEqual(verify(h).status, 0);
  // opencode's database is damaged, and Codex' folder is there but cannot be opened (a link to itself: no permission
  // bits, so that it also holds for root).
  const db = path.join(h, '.local', 'share', 'opencode', 'opencode.db');
  fs.mkdirSync(path.dirname(db), { recursive: true });
  fs.writeFileSync(db, 'not a sqlite database at all');
  const codex = path.join(h, '.codex', 'sessions');
  fs.mkdirSync(path.dirname(codex), { recursive: true });
  fs.symlinkSync(codex, codex);
  const red = verify(h);
  assert.strictEqual(red.status, 1, red.stdout);
  const v = json(red).verify;
  assert.strictEqual(v.ok, false);
  assert.strictEqual(v.totals.gaps, 0, 'no conversation is blamed');
  assert.deepStrictEqual(
    v.stores.map((s) => [s.app, s.path]),
    [
      ['codex', codex],
      ['opencode', db],
    ],
  );
  assert.match(v.stores[0].error, /could not be read \(ELOOP\)/);
  const human = run(h, ['conv', 'verify']);
  assert.strictEqual(human.status, 1);
  assert.ok(human.stdout.includes(codex) && human.stdout.includes(db), human.stdout);
  assert.doesNotMatch(human.stdout, /source is in the index/);
  // Another app's store is no matter of `--app claude`.
  const claude = verify(h, ['--app', 'claude']);
  assert.strictEqual(claude.status, 0, claude.stdout);
  assert.deepStrictEqual(json(claude).verify.stores, []);
  // To SQLite an empty file is a database without tables: nothing is hidden in it.
  const empty = path.join(h, '.local', 'state', 'warp-terminal', 'warp.sqlite');
  fs.mkdirSync(path.dirname(empty), { recursive: true });
  fs.writeFileSync(empty, '');
  fs.rmSync(db);
  fs.rmSync(codex);
  const green = verify(h);
  assert.strictEqual(green.status, 0, green.stdout);
  // A store read in part (here: a copy of Warp's chats without its newest writes) is not whole either.
  const copy = path.join(h, '.config', 'keyflip', 'cloud-chats', 'warp-local');
  fs.mkdirSync(copy, { recursive: true });
  fs.writeFileSync(path.join(copy, 'stable.json'), JSON.stringify({ warpCopy: 1, chats: [], logUnread: true }));
  const part = verify(h);
  assert.strictEqual(part.status, 1, part.stdout);
  const stores = json(part).verify.stores;
  assert.deepStrictEqual(
    stores.map((s) => [s.app, s.part]),
    [['warp', true]],
  );
});

test('conv verify names a chat folder of VS Code that could not be read', function () {
  const h = home();
  index(h);
  const chats = path.join(h, '.config', 'Code', 'User', 'workspaceStorage', 'ws1', 'chatSessions');
  fs.mkdirSync(path.dirname(chats), { recursive: true });
  assert.strictEqual(verify(h).status, 0, 'a workspace without chats is no fault');
  fs.symlinkSync(chats, chats); // a link to itself cannot be opened, also not by root
  const red = verify(h);
  assert.strictEqual(red.status, 1, red.stdout);
  const v = json(red).verify;
  assert.strictEqual(v.totals.gaps, 0);
  assert.deepStrictEqual(
    v.stores.map((s) => [s.app, s.path]),
    [['vscode-chat', chats]],
  );
  assert.strictEqual(verify(h, ['--app', 'claude']).status, 0);
});

test('conv verify names a project folder of Claude Code that could not be read', function (t) {
  if (process.platform === 'win32' || process.getuid() === 0) return t.skip('needs a folder this user cannot open');
  const h = home();
  index(h);
  const locked = path.join(h, '.claude', 'projects', '-work-locked');
  fs.mkdirSync(locked);
  assert.strictEqual(verify(h).status, 0);
  fs.chmodSync(locked, 0);
  try {
    const red = verify(h);
    assert.strictEqual(red.status, 1, red.stdout);
    assert.deepStrictEqual(
      json(red).verify.stores.map((s) => [s.app, s.path]),
      [['claude', locked]],
    );
    assert.strictEqual(verify(h, ['--app', 'codex']).status, 0);
  } finally {
    fs.chmodSync(locked, 0o700);
  }
});

test('K9: verify finds a missing stored image, a missing raw item and a missing chunk file', function () {
  const h = home();
  index(h);
  assert.strictEqual(verify(h).status, 0);
  const cfg = path.join(h, '.config', 'keyflip');
  const img = path.join(cfg, 'images', sha(IMG2) + '.png');
  const kept = fs.readFileSync(img);
  fs.rmSync(img);
  let r = json(verify(h)).verify;
  let gap = r.gaps.find((g) => g.id === 'claude:local:' + SID);
  assert.ok(gap && gap.kinds.includes('image-store'), JSON.stringify(r.gaps));
  assert.strictEqual(gap.imagesNotStored, 1);
  // The same through a full read of the source.
  r = json(verify(h, ['--deep'])).verify;
  gap = r.gaps.find((g) => g.id === 'claude:local:' + SID);
  assert.ok(gap && gap.kinds.includes('image-store'));
  fs.writeFileSync(img, kept, { mode: 0o600 });
  assert.strictEqual(verify(h).status, 0);
  // The raw layer loses its refs for the conversation.
  const refsDir = path.join(cfg, 'conv-index', 'raw', 'refs');
  const refs = fs.readdirSync(refsDir).map((n) => path.join(refsDir, n));
  const saved = refs.map((f) => [f, fs.readFileSync(f)]);
  refs.forEach((f) => fs.writeFileSync(f, ''));
  r = json(verify(h)).verify;
  assert.ok(
    r.gaps.some((g) => g.kinds.includes('raw')),
    JSON.stringify(r.gaps),
  );
  saved.forEach(([f, b]) => fs.writeFileSync(f, b));
  assert.strictEqual(verify(h).status, 0);
  // A chunk file goes.
  const chunks = path.join(cfg, 'conv-index', 'chunks');
  const files = fs.readdirSync(chunks).map((n) => path.join(chunks, n));
  files.forEach((f) => fs.renameSync(f, f + '.away'));
  r = json(verify(h)).verify;
  assert.ok(
    r.gaps.some((g) => g.kinds.includes('chunks')),
    JSON.stringify(r.gaps),
  );
  files.forEach((f) => fs.renameSync(f + '.away', f));
});

test('K9: a live transcript verifies against its indexed prefix, reports behindBytes, and catches prefix edits without deferring', function () {
  // 1. Live source whose indexed prefix matches after new lines were appended -> clean, live = 1, behindBytes > 0
  const h = home();
  index(h);
  const ctx = makeCtx({ home: h, configDir: path.join(h, '.config', 'keyflip') });
  const beforeSize = fs.statSync(mainPath(h)).size;
  const appended = lines([
    user(6, SID, [{ type: 'text', text: 'appended live turn after index' }]),
    assistant(7, SID, [{ type: 'text', text: 'Appended live answer.' }]),
  ]);
  fs.appendFileSync(mainPath(h), appended);
  const afterSize = fs.statSync(mainPath(h)).size;
  const verifyOpts = {
    apps: ['claude'],
    excludeSubagents: true,
    liveSkipMb: 0.0001,
    liveSkipMinutes: 60,
    nowMs: Date.now(),
  };
  const r = convverify.verify(ctx, verifyOpts);
  assert.strictEqual(r.ok, true, JSON.stringify(r.gaps));
  assert.strictEqual(r.gaps.length, 0);
  assert.strictEqual(r.totals.live, 1);
  assert.strictEqual(r.apps.claude.live, 1);
  assert.strictEqual(r.totals.deferred, 0);

  const src = conversations.discover(ctx, { apps: ['claude'], excludeSubagents: true })[0];
  const checked = convverify.checkSource(ctx, convverify.openIndex(ctx, {}), src, verifyOpts);
  assert.strictEqual(checked.gap, null);
  assert.strictEqual(checked.counted.live, true);
  assert.strictEqual(checked.counted.behindBytes, afterSize - beforeSize);

  // 2. Live source whose indexed prefix was modified afterwards -> content gap, not deferred
  const edited = fs.readFileSync(mainPath(h), 'utf8').replace('lighthouse', 'lighthousz');
  fs.writeFileSync(mainPath(h), edited);
  const rEdited = convverify.verify(ctx, verifyOpts);
  assert.strictEqual(rEdited.ok, false);
  const editedGap = rEdited.gaps.find((g) => g.id === 'claude:local:' + SID);
  assert.ok(editedGap && editedGap.kinds.includes('content'), JSON.stringify(editedGap));
  assert.ok(!editedGap.kinds.includes('deferred'));

  // 3. Live source that shrank (row.size > src.size) -> normal path, live = 0, gap reported
  fs.writeFileSync(mainPath(h), lines([user(0, SID, [{ type: 'text', text: 'shrunk live file' }])]));
  const rShrank = convverify.verify(ctx, verifyOpts);
  assert.strictEqual(rShrank.ok, false);
  assert.strictEqual(rShrank.totals.live, 0);
  const shrankGap = rShrank.gaps.find((g) => g.id === 'claude:local:' + SID);
  assert.ok(shrankGap && shrankGap.kinds.includes('messages'), JSON.stringify(shrankGap));

  // 4. Unindexed live source -> not-indexed without deferred
  const h2 = home();
  const ctx2 = makeCtx({ home: h2, configDir: path.join(h2, '.config', 'keyflip') });
  const rUnindexed = convverify.verify(ctx2, verifyOpts);
  assert.strictEqual(rUnindexed.ok, false);
  const missingGap = rUnindexed.gaps.find((g) => g.id === 'claude:local:' + SID);
  assert.ok(missingGap && missingGap.kinds.includes('not-indexed'), JSON.stringify(missingGap));
  assert.ok(!missingGap.kinds.includes('deferred'));
  assert.strictEqual(missingGap.deferred, undefined);
});

test('conv verify lists a session that is being written, and is red for the same one when it rests or is damaged', function () {
  const h = home();
  index(h);
  fs.appendFileSync(mainPath(h), lines([assistant(8, SID, [{ type: 'text', text: 'Still typing.' }])]));
  const fresh = path.join(path.dirname(mainPath(h)), SID2 + '.jsonl');
  fs.writeFileSync(fresh, otherTranscript()); // a session that began after the index run
  const open = verify(h);
  assert.strictEqual(open.status, 0, open.stdout);
  const v = json(open).verify;
  assert.deepStrictEqual([v.ok, v.gaps.length, v.totals.gaps, v.totals.leftOut], [true, 0, 0, 2]);
  assert.deepStrictEqual(
    v.leftOut.map((g) => [g.reason, g.id, g.kinds.includes('not-indexed')]).sort(),
    [SID, SID2].map((id) => ['writing', 'claude:local:' + id, id === SID2]).sort(),
  );
  const human = run(h, ['conv', 'verify']);
  assert.strictEqual(human.status, 0);
  assert.match(human.stdout, new RegExp('claude:local:' + SID + ' {2}written in the last minutes'));
  assert.match(human.stdout, /every other discovered source is in the index/);
  // The check before a session's live files are removed leaves nothing out.
  const ctx = makeCtx({ home: h, configDir: path.join(h, '.config', 'keyflip') });
  const strict = archive.archiveSession(ctx, PROJECT, SID, { verify: true });
  assert.deepStrictEqual([strict.ok, strict.reason], [false, 'verify-red']);
  assert.ok(fs.existsSync(mainPath(h)));
  // A chunk file that is gone is no matter of minutes, whoever writes the session.
  const chunks = path.join(h, '.config', 'keyflip', 'conv-index', 'chunks');
  const files = fs.readdirSync(chunks).map((n) => path.join(chunks, n));
  files.forEach((f) => fs.renameSync(f, f + '.away'));
  assert.strictEqual(verify(h).status, 1);
  files.forEach((f) => fs.renameSync(f + '.away', f));
  // Nobody writes it any more: the index is behind.
  rest(mainPath(h));
  const behind = verify(h);
  assert.strictEqual(behind.status, 1);
  assert.deepStrictEqual(
    json(behind).verify.gaps.map((g) => g.id),
    ['claude:local:' + SID],
  );
});

// Lines the conversation does not keep, a little over 1 MB of them.
const filler = () => (JSON.stringify({ type: 'progress', data: 'x'.repeat(1000) }) + '\n').repeat(1100);

test('a session that grew past the size limit is a gap named with the time it is indexed up to, until the limit is raised', function () {
  const h = home();
  const ctx = makeCtx({ home: h, configDir: path.join(h, '.config', 'keyflip') });
  const id = 'claude:local:' + SID;
  const said =
    /claude:local:abcdef12\S* · indexed up to 2026-03-01 10:00 UTC, nothing later \(.*larger than 1 MB \(conv\.maxSourceMb\)/;
  index(h);
  config.set(ctx, 'conv.maxSourceMb', '1');
  fs.appendFileSync(
    mainPath(h),
    filler() + lines([Object.assign(user(6, SID, 'the walrus dial moved'), { timestamp: '2026-03-04T09:30:00.000Z' })]),
  );
  rest(mainPath(h));
  // Every place the owner reads says so, and what was indexed before stays searchable.
  assert.match(index(h).stdout, said);
  assert.match(run(h, ['conv', 'status']).stdout, said);
  assert.strictEqual(json(run(h, ['conv', 'status', '--json'])).scan.tooLarge[0].id, id);
  assert.ok(json(run(h, ['conv', 'search', 'lighthouse', '--lexical', '--json'])).hits.some((x) => x.id === id));
  const r = verify(h);
  assert.strictEqual(r.status, 1, r.stdout);
  const v = json(r).verify;
  assert.deepStrictEqual([v.leftOut.length, v.gaps.map((g) => g.id)], [0, [id]]);
  assert.deepStrictEqual([v.gaps[0].tooLarge, v.gaps[0].indexedTo], [true, T(5)]);
  assert.match(run(h, ['conv', 'verify']).stdout, /larger than 1 MB.*indexed up to 2026-03-01 10:00 UTC/);
  assert.strictEqual(archive.archiveSession(ctx, PROJECT, SID, { verify: true }).reason, 'verify-red');
  // Being written right now is no excuse here: the next run does not pick it up either.
  fs.utimesSync(mainPath(h), new Date(), new Date());
  assert.strictEqual(verify(h).status, 1);
  rest(mainPath(h));

  config.set(ctx, 'conv.maxSourceMb', '2');
  assert.doesNotMatch(index(h).stdout, /too large/);
  assert.doesNotMatch(run(h, ['conv', 'status']).stdout, /too large/);
  assert.ok(json(run(h, ['conv', 'search', 'walrus dial', '--lexical', '--json'])).hits.some((x) => x.id === id));
  assert.strictEqual(verify(h).status, 0);

  // Over the limit but unchanged since it was indexed: nothing is missing, it only cannot be read again.
  config.set(ctx, 'conv.maxSourceMb', '1');
  const deep = verify(h, ['--deep']);
  assert.strictEqual(deep.status, 0, deep.stdout);
  assert.deepStrictEqual(
    json(deep).verify.leftOut.map((g) => [g.reason, g.id]),
    [['too-large', id]],
  );
  assert.strictEqual(archive.archiveSession(ctx, PROJECT, SID, { verify: true }).reason, 'verify-red');
  assert.ok(fs.existsSync(mainPath(h)));
});

test('an unchanged session over the size limit is a gap when its images or raw items are incomplete', function () {
  const h = home();
  const ctx = makeCtx({ home: h, configDir: path.join(h, '.config', 'keyflip') });
  fs.appendFileSync(mainPath(h), filler());
  rest(mainPath(h));
  index(h);
  config.set(ctx, 'conv.maxSourceMb', '1');
  const id = 'claude:local:' + SID;
  const check = () => convverify.verify(ctx, { apps: ['claude'], excludeSubagents: true, deep: true });
  const covered = () => {
    const v = check();
    assert.deepStrictEqual([v.ok, v.leftOut.map((g) => [g.reason, g.id])], [true, [['too-large', id]]]);
  };
  const gapOf = (kind) => {
    const v = check();
    assert.deepStrictEqual([v.ok, v.leftOut.length], [false, 0]);
    assert.deepStrictEqual(
      v.gaps.map((g) => [g.id, g.tooLarge, g.kinds]),
      [[id, true, ['unreadable', kind]]],
    );
  };
  covered();
  const img = path.join(ctx.configDir, 'images', sha(IMG2) + '.png');
  fs.renameSync(img, img + '.away');
  gapOf('image-store');
  fs.renameSync(img + '.away', img);
  const refsDir = path.join(ctx.configDir, 'conv-index', 'raw', 'refs');
  const saved = fs.readdirSync(refsDir).map((n) => [path.join(refsDir, n), fs.readFileSync(path.join(refsDir, n))]);
  saved.forEach(([f]) => fs.writeFileSync(f, ''));
  gapOf('raw');
  saved.forEach(([f, b]) => fs.writeFileSync(f, b));
  covered();
});

test('a session over the size limit that was never indexed is a gap, also while it is being written', function () {
  const h = home();
  index(h);
  const ctx = makeCtx({ home: h, configDir: path.join(h, '.config', 'keyflip') });
  config.set(ctx, 'conv.maxSourceMb', '1');
  config.set(ctx, 'conv.liveSkipMb', '1');
  fs.writeFileSync(path.join(projDir(h), SID2 + '.jsonl'), otherTranscript() + filler());
  const r = verify(h);
  assert.strictEqual(r.status, 1, r.stdout);
  const v = json(r).verify;
  assert.deepStrictEqual([v.leftOut.length, v.gaps[0].id, v.gaps[0].tooLarge], [0, 'claude:local:' + SID2, true]);
  assert.match(index(h).stdout, /too large to read: claude:local:fedcba98\S* · nothing of it is indexed/);
});

test(
  'a session file above 2 GB is not archived and stays in place',
  { skip: process.platform === 'win32' },
  function () {
    const h = home();
    const ctx = makeCtx({ home: h });
    fs.truncateSync(mainPath(h), 2 ** 31 + 1); // sparse, and refused by its size before a byte is read
    const r = archive.archiveSession(ctx, PROJECT, SID, { verify: () => ({ ok: true }) });
    assert.deepStrictEqual([r.ok, r.reason], [false, 'too-large']);
    assert.strictEqual(fs.statSync(mainPath(h)).size, 2 ** 31 + 1);
  },
);

test('a sub-agent transcript with nothing but tool calls is empty for conv verify too; an archive of its session stops', function () {
  const h = home();
  // The tail of a resumed agent: tool results, thinking, tool calls, and copies of what was sent to the model.
  const blob = (role, text) => ({ type: 'api-request-blob', sessionId: SID, message: { role: role, content: text } });
  const file = path.join(projDir(h), SID, 'subagents', 'agent-b7b7b7.jsonl');
  fs.writeFileSync(
    file,
    lines([
      user(0, SID, [{ type: 'tool_result', tool_use_id: 'toolu_x0', content: 'Exit code 9', is_error: true }]),
      { type: 'attachment', timestamp: T(1), attachment: { type: 'total_tokens_reminder', content: 'reminder' } },
      { type: 'api-request-shape', sessionId: SID, system: [{ type: 'text', text: 'be brief' }], tools: [] },
      blob('user', [{ type: 'text', text: 'count the acorns' }]),
      blob('assistant', [{ type: 'text', text: 'Counting the acorns.' }]),
      assistant(2, SID, [{ type: 'thinking', thinking: 'the acorn list comes first' }]),
      assistant(3, SID, [{ type: 'tool_use', id: 'toolu_x1', name: 'Bash', input: { command: 'ls acorns' } }]),
      user(4, SID, [{ type: 'tool_result', tool_use_id: 'toolu_x1', content: 'one.txt' }]),
    ]),
  );
  rest(file);
  assert.match(index(h).stdout, /1 empty/);
  for (const extra of [[], ['--deep']]) {
    const r = verify(h, extra);
    assert.strictEqual(r.status, 0, r.stdout);
    const v = json(r).verify;
    assert.deepStrictEqual([v.ok, v.totals.empty, v.totals.gaps, v.totals.leftOut], [true, 1, 0, 0]);
  }
  // Its tool output is in no layer of the index, so its session keeps the live files.
  const ctx = makeCtx({ home: h, configDir: path.join(h, '.config', 'keyflip') });
  const a = archive.archiveSession(ctx, PROJECT, SID, { verify: true });
  assert.deepStrictEqual([a.reason, a.verify.gaps.map((g) => g.kinds)], ['verify-red', [['not-indexed']]]);
  assert.ok(fs.existsSync(file) && fs.existsSync(mainPath(h)));
});

test('K9: conv verify --deep catches same-size content edits with restored mtime', function () {
  const h = home();
  fs.appendFileSync(
    mainPath(h),
    lines([
      user(6, SID, [{ type: 'text', text: 'check the quasarfennel reading' }]),
      assistant(7, SID, [{ type: 'text', text: 'Reading noted.' }]),
    ]),
  );
  const pinned = new Date('2026-03-01T10:00:00.000Z');
  fs.utimesSync(mainPath(h), pinned, pinned);
  index(h);
  assert.strictEqual(verify(h).status, 0);
  assert.strictEqual(verify(h, ['--deep']).status, 0);

  const st = fs.statSync(mainPath(h));
  const orig = fs.readFileSync(mainPath(h), 'utf8');
  const edited = orig.replace('quasarfennel', 'quasarfennez');
  assert.strictEqual(Buffer.byteLength(edited, 'utf8'), Buffer.byteLength(orig, 'utf8'));
  fs.writeFileSync(mainPath(h), edited);
  fs.utimesSync(mainPath(h), st.atime, st.mtime);

  const stAfter = fs.statSync(mainPath(h));
  assert.strictEqual(stAfter.size, st.size);
  assert.strictEqual(stAfter.mtimeMs, st.mtimeMs);

  // Fast path (no --deep) stays unchanged.
  const fast = verify(h);
  assert.strictEqual(fast.status, 0);
  assert.strictEqual(json(fast).verify.ok, true);

  // --deep detects the content hash mismatch without leaking message text.
  const deep = verify(h, ['--deep']);
  assert.strictEqual(deep.status, 1, deep.stdout + deep.stderr);
  const r = json(deep).verify;
  assert.strictEqual(r.ok, false);
  const gap = r.gaps.find((g) => g.id === 'claude:local:' + SID);
  assert.ok(gap, JSON.stringify(r.gaps));
  assert.ok(gap.kinds.includes('content'), JSON.stringify(gap));
  assert.ok(gap.content && typeof gap.content.source === 'string' && gap.content.source.length === 12);
  assert.ok(typeof gap.content.index === 'string' && gap.content.index.length === 12);
  assert.notStrictEqual(gap.content.source, gap.content.index);
  assert.ok(!deep.stdout.includes('quasarfennel') && !deep.stdout.includes('quasarfennez'));

  const human = run(h, ['conv', 'verify', '--deep']);
  assert.strictEqual(human.status, 1);
  assert.ok(human.stdout.includes('content'));
  assert.ok(!human.stdout.includes('quasarfennel') && !human.stdout.includes('quasarfennez'));

  // Re-indexing with --force clears the content gap.
  index(h, ['--force']);
  const afterForce = verify(h, ['--deep']);
  assert.strictEqual(afterForce.status, 0, afterForce.stdout + afterForce.stderr);
  assert.strictEqual(json(afterForce).verify.ok, true);
});

test('K9: conv verify --deep skips content check for legacy rows without a string hash', function () {
  const h = home();
  const pinned = new Date('2026-03-01T10:00:00.000Z');
  fs.utimesSync(mainPath(h), pinned, pinned);
  index(h);

  const metaPath = path.join(h, '.config', 'keyflip', 'conv-index', 'meta.json');
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  delete meta.sources['claude:local:' + SID].hash;
  meta.sources['claude:subagent:' + SID + ':' + AGENT].hash = null;
  fs.writeFileSync(metaPath, JSON.stringify(meta));

  const st = fs.statSync(mainPath(h));
  const orig = fs.readFileSync(mainPath(h), 'utf8');
  const edited = orig.replace('lighthouse', 'lighthousz');
  assert.strictEqual(Buffer.byteLength(edited, 'utf8'), Buffer.byteLength(orig, 'utf8'));
  fs.writeFileSync(mainPath(h), edited);
  fs.utimesSync(mainPath(h), st.atime, st.mtime);

  const deep = verify(h, ['--deep']);
  assert.strictEqual(deep.status, 0, deep.stdout + deep.stderr);
  const v = json(deep).verify;
  assert.strictEqual(v.ok, true);
  assert.strictEqual(v.gaps.length, 0);
  assert.strictEqual(v.totals.read, 2);
});

// ---- K10: archive that stays readable, and only when verify is green -------------------------

test('K10: sessions archive -> show, search and images from the archive; unarchive restores it all', function () {
  const h = home();
  index(h);
  const liveBefore = snapshot(projDir(h));
  const shown = json(run(h, ['conv', 'show', SID.slice(0, 8), '--json'])).conversation;
  assert.strictEqual(shown.counts.messages, 5);
  const a = run(h, ['sessions', 'archive', SID, '-y']);
  assert.strictEqual(a.status, 0, a.stdout + a.stderr);
  assert.ok(!fs.existsSync(mainPath(h)), 'live transcript removed');
  assert.ok(!fs.existsSync(path.join(projDir(h), SID)), 'subagents/ and tool-results/ went with it');
  const ad = archiveDir(h);
  assert.ok(fs.existsSync(path.join(ad, SID + '.jsonl.gz')));
  assert.ok(fs.existsSync(path.join(ad, SID, 'subagents', 'agent-' + AGENT + '.jsonl.gz')));
  assert.ok(fs.existsSync(path.join(ad, SID, 'tool-results', 'toolu_v1.txt.gz')));
  assert.strictEqual(
    zlib.gunzipSync(fs.readFileSync(path.join(ad, SID, 'tool-results', 'toolu_v1.txt.gz'))).toString(),
    'saved output: nebulawombat line\n',
  );
  const checkAll = (label) => {
    const s = run(h, ['conv', 'show', SID.slice(0, 8), '--json']);
    assert.strictEqual(s.status, 0, label + ': ' + s.stderr);
    const got = json(s).conversation;
    assert.strictEqual(got.counts.messages, shown.counts.messages, label);
    assert.strictEqual(got.fromIndex, undefined, label + ': read from the source (live or archived), not the index');
    assert.deepStrictEqual(got.messages, shown.messages, label);
    const out = path.join(h, 'out-' + label) + path.sep;
    const html = run(h, ['conv', 'show', SID.slice(0, 8), '--format', 'html', '--out', out, '--json']);
    assert.strictEqual(html.status, 0, label + ': ' + html.stderr);
    const imgs = (fs.readFileSync(json(html).file, 'utf8').match(/<img [^>]*src="data:image\/png;base64,/g) || [])
      .length;
    assert.strictEqual(imgs, 2, label + ': both images open');
    const hit = json(run(h, ['conv', 'search', 'lighthouse panel', '--lexical', '--json']));
    assert.ok(
      hit.hits.some((x) => x.id === 'claude:local:' + SID),
      label + ': search finds it',
    );
    const raw = json(run(h, ['conv', 'search', 'zephyrquokka', '--lexical', '--raw', '--json']));
    assert.ok(
      raw.hits.some((x) => x.id === 'claude:local:' + SID && x.layer === 'raw'),
      label + ': raw search finds the tool output',
    );
    const saved = json(run(h, ['conv', 'search', 'nebulawombat', '--lexical', '--raw', '--json']));
    assert.ok(saved.hits.length > 0, label + ': raw search finds the saved tool-results file');
    const sub = json(run(h, ['conv', 'search', 'marmalade relay', '--lexical', '--json']));
    assert.ok(sub.hits.length > 0, label + ': the sub-agent is searchable');
    const v = verify(h);
    assert.strictEqual(v.status, 0, label + ': verify ' + v.stdout);
  };
  checkAll('archived');
  // The index reads the archive: the row moves to it, nothing is lost (raw layer included).
  index(h);
  checkAll('archived+reindexed');
  // Unarchive: the live files are back byte for byte, the archive is empty again.
  const u = run(h, ['sessions', 'unarchive', SID]);
  assert.strictEqual(u.status, 0, u.stdout + u.stderr);
  assert.deepStrictEqual(snapshot(projDir(h)), liveBefore);
  assert.ok(!fs.existsSync(path.join(ad, SID + '.jsonl.gz')));
  assert.ok(!fs.existsSync(path.join(ad, SID)));
  checkAll('unarchived');
  index(h);
  checkAll('unarchived+reindexed');
});

test('K10: while verify is red, sessions archive keeps the source and says why', function () {
  const h = home();
  index(h);
  // A session the index has never read.
  fs.writeFileSync(path.join(projDir(h), SID2 + '.jsonl'), otherTranscript());
  const live = fs.readFileSync(path.join(projDir(h), SID2 + '.jsonl'));
  const r = run(h, ['sessions', 'archive', SID2, '-y']);
  assert.strictEqual(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /conv verify is red/);
  assert.match(r.stdout + r.stderr, new RegExp('claude:local:' + SID2 + ' not-indexed'));
  assert.ok(fs.readFileSync(path.join(projDir(h), SID2 + '.jsonl')).equals(live), 'source untouched');
  assert.ok(!fs.existsSync(path.join(archiveDir(h), SID2 + '.jsonl.gz')), 'no archive written');
  // A grown transcript (a message the index lacks) is kept the same way.
  fs.appendFileSync(mainPath(h), lines([user(6, SID, [{ type: 'text', text: 'late addition' }])]));
  const grown = run(h, ['sessions', 'archive', SID, '-y']);
  assert.strictEqual(grown.status, 1);
  assert.match(grown.stdout, /messages/);
  assert.ok(fs.existsSync(mainPath(h)));
  assert.ok(fs.existsSync(path.join(projDir(h), SID, 'subagents', 'agent-' + AGENT + '.jsonl')));
  // Indexed: now it archives.
  index(h);
  const ok = run(h, ['sessions', 'archive', SID2, '-y', '--json']);
  assert.strictEqual(ok.status, 0, ok.stdout + ok.stderr);
  assert.strictEqual(json(ok).archived.count, 1);
});

test('archiveSession: a red check writes nothing; every gz is read back before a live file goes', function () {
  const h = home();
  const ctx = makeCtx({ home: h });
  const before = snapshot(projDir(h));
  const red = archive.archiveSession(ctx, PROJECT, SID, { verify: () => ({ ok: false, gaps: [] }) });
  assert.strictEqual(red.ok, false);
  assert.strictEqual(red.reason, 'verify-red');
  assert.deepStrictEqual(snapshot(projDir(h)), before);
  assert.ok(!fs.existsSync(path.join(ctx.configDir, 'archive')));
  // Built-in check on an unindexed home: red too.
  const builtIn = archive.archiveSession(ctx, PROJECT, SID, { verify: true });
  assert.strictEqual(builtIn.reason, 'verify-red');
  assert.ok(builtIn.verify.gaps.length >= 2, 'the session and its sub-agent');
  // Green: the gz files hold exactly the originals.
  const ok = archive.archiveSession(ctx, PROJECT, SID, { verify: () => ({ ok: true }) });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.files, 3);
  const gzRoot = path.join(ctx.configDir, 'archive', PROJECT);
  for (const rel of Object.keys(before)) {
    const back = zlib.gunzipSync(fs.readFileSync(path.join(gzRoot, rel + '.gz')));
    assert.strictEqual(back.toString('base64'), before[rel], rel);
  }
  // Unarchive refuses to overwrite a different live file that appeared meanwhile.
  fs.writeFileSync(mainPath(h), 'other bytes\n');
  const u = archive.unarchiveSession(ctx, PROJECT, SID);
  assert.strictEqual(u.ok, false);
  assert.strictEqual(u.reason, 'live-exists');
  assert.ok(fs.existsSync(path.join(gzRoot, SID + '.jsonl.gz')), 'the archive stays');
});
