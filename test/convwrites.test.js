// Slices D2 and D3: search, list and recover what agents wrote to files, over the masked store
// slice D1 builds (src/writeindex.js). Every test runs with HOME and KEYFLIP_CONFIG_DIR in a temp
// dir; the real home is never read. Covers analysis checks K1, K6 and K10.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import _child_process from 'child_process';
import { fileURLToPath } from 'url';
import * as convwrites from '../src/convwrites.js';
import { makeCtx, slow } from './helpers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');
const REDACTED = '«keyflip_redacted»';

function mkhome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-convwrites-'));
}

function envFor(home) {
  return Object.assign({}, process.env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    KEYFLIP_CONFIG_DIR: path.join(home, '.config', 'keyflip'),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    CODEX_HOME: path.join(home, '.codex'),
    KEYFLIP_TEST_CLAUDE: 'stopped',
    KEYFLIP_VCS: 'off',
  });
}

function cli(home, args, opts) {
  return _child_process.spawnSync(process.execPath, [BIN].concat(args), {
    encoding: 'utf8',
    env: envFor(home),
    cwd: (opts && opts.cwd) || home,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function encodeProj(cwd) {
  return String(cwd).replace(/[^a-zA-Z0-9]/g, '-');
}

function session(home, projCwd, sessionId, lines, sub) {
  const dir = path.join(home, '.claude', 'projects', encodeProj(projCwd));
  const file = sub ? path.join(dir, sessionId, 'subagents', sub + '.jsonl') : path.join(dir, sessionId + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}

function tool(id, ts, name, input, cwd) {
  return {
    type: 'assistant',
    timestamp: ts,
    cwd: cwd,
    message: { role: 'assistant', content: [{ type: 'tool_use', id: id, name: name, input: input }] },
  };
}

function index(home) {
  const r = cli(home, ['conv', 'index', '--writes', '--no-embed']);
  assert.strictEqual(r.status, 0, r.stderr);
}

function json(r) {
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

const PROJ = '/work/proj';

test('K1: a heredoc of 20 lines is found by search and rebuilt in full by `conv file`', function () {
  const home = mkhome();
  const lines = Array.from({ length: 20 }, (_, i) => (i === 9 ? 'tenth MAVIKEDI-4711 line' : 'line-' + (i + 1)));
  const target = PROJ + '/notes.md';
  session(home, PROJ, 'sess-k1', [
    { type: 'user', cwd: PROJ, timestamp: '2026-02-01T10:00:00.000Z', message: { role: 'user', content: 'notes' } },
    tool(
      'b1',
      '2026-02-01T10:00:01.000Z',
      'Bash',
      { command: 'cat > ' + target + ' <<EOF\n' + lines.join('\n') + '\nEOF' },
      PROJ,
    ),
  ]);
  index(home);

  const found = json(cli(home, ['conv', 'writes', 'search', 'MAVIKEDI-4711', '--json']));
  assert.strictEqual(found.total, 1);
  assert.strictEqual(found.hits[0].path, target);
  assert.strictEqual(found.hits[0].session, 'sess-k1');
  assert.strictEqual(found.hits[0].tool, 'Bash');
  assert.strictEqual(found.hits[0].subagent, false);
  assert.ok(found.hits[0].excerpt.includes('MAVIKEDI-4711'));
  assert.ok(found.hits[0].excerpt.length <= 400);

  const file = json(cli(home, ['conv', 'file', target, '--json']));
  assert.strictEqual(file.confidence, 'full', JSON.stringify(file.reasons));
  assert.strictEqual(file.lines, 20);
  assert.strictEqual(file.content, lines.join('\n') + '\n');

  // Plain mode: the file text alone on stdout (pipeable), the verdict on stderr.
  const plain = cli(home, ['conv', 'file', target]);
  assert.strictEqual(plain.status, 0, plain.stderr);
  assert.strictEqual(plain.stdout, lines.join('\n') + '\n');
  assert.match(plain.stderr, /confidence full/);

  // A bare file name is enough when only one recorded path ends with it.
  const short = json(cli(home, ['conv', 'file', 'notes.md', '--json']));
  assert.strictEqual(short.path, target);
});

test('K6: Write + Edit + heredoc append: history in time order and --at replays up to a moment', function () {
  const home = mkhome();
  const target = PROJ + '/doc.txt';
  session(home, PROJ, 'sess-k6', [
    tool('w1', '2026-02-01T10:00:00.000Z', 'Write', { file_path: target, content: 'alpha\nbeta\ngamma\n' }, PROJ),
    tool('e1', '2026-02-01T10:05:00.000Z', 'Edit', { file_path: target, old_string: 'beta', new_string: 'BETA' }, PROJ),
    tool(
      'a1',
      '2026-02-01T10:10:00.000Z',
      'Bash',
      { command: 'cat >> ' + target + ' <<EOF\ndelta\nepsilon\nEOF' },
      PROJ,
    ),
  ]);
  index(home);

  const hist = json(cli(home, ['conv', 'file', target, '--history', '--json']));
  assert.deepStrictEqual(
    hist.events.map((e) => e.kind),
    ['write', 'edit', 'append'],
  );
  assert.deepStrictEqual(
    hist.events.map((e) => e.ts),
    ['2026-02-01T10:00:00.000Z', '2026-02-01T10:05:00.000Z', '2026-02-01T10:10:00.000Z'],
  );
  assert.strictEqual(hist.events[0].lines, 3);
  assert.strictEqual(hist.events[0].session, 'sess-k6');

  const human = cli(home, ['conv', 'file', target, '--history']);
  assert.strictEqual(human.status, 0, human.stderr);
  assert.ok(human.stdout.indexOf('write') < human.stdout.indexOf('edit'));
  assert.ok(human.stdout.indexOf('edit') < human.stdout.indexOf('append'));

  const mid = json(cli(home, ['conv', 'file', target, '--at', '2026-02-01T10:07:00Z', '--json']));
  assert.strictEqual(mid.content, 'alpha\nBETA\ngamma\n');
  assert.strictEqual(mid.lines, 3);
  assert.strictEqual(mid.confidence, 'full');

  const latest = json(cli(home, ['conv', 'file', target, '--json']));
  assert.strictEqual(latest.content, 'alpha\nBETA\ngamma\ndelta\nepsilon\n');
  assert.strictEqual(latest.confidence, 'full');

  const early = cli(home, ['conv', 'file', target, '--at', '2026-02-01T09:00:00Z']);
  assert.strictEqual(early.status, 1);
  assert.match(early.stderr, /no recorded write/);
});

test('an edit whose old text is not found leaves a reported gap; sed -i is listed as not replayable', function () {
  const home = mkhome();
  const target = PROJ + '/gap.txt';
  session(home, PROJ, 'sess-gap', [
    tool('w1', '2026-02-01T10:00:00.000Z', 'Write', { file_path: target, content: 'one\ntwo\n' }, PROJ),
    tool('e1', '2026-02-01T10:01:00.000Z', 'Edit', { file_path: target, old_string: 'nowhere', new_string: 'x' }, PROJ),
    tool('s1', '2026-02-01T10:02:00.000Z', 'Bash', { command: "sed -i 's/one/uno/' " + target }, PROJ),
  ]);
  index(home);
  const r = json(cli(home, ['conv', 'file', target, '--json']));
  assert.strictEqual(r.confidence, 'partial');
  assert.strictEqual(r.content, 'one\ntwo\n');
  assert.ok(
    r.reasons.some((x) => /gap/.test(x)),
    r.reasons.join('|'),
  );
  assert.strictEqual(r.notReplayable.length, 1);
  assert.strictEqual(r.notReplayable[0].kind, 'sed');
  assert.match(r.notReplayable[0].why, /not replayable/);
});

test('a chain that starts at an append is partial; a later Write makes it full again', function () {
  const home = mkhome();
  const target = PROJ + '/log.txt';
  session(home, PROJ, 'sess-app', [
    tool('a1', '2026-02-01T10:00:00.000Z', 'Bash', { command: 'cat >> ' + target + ' <<EOF\nonly-tail\nEOF' }, PROJ),
  ]);
  index(home);
  const r = json(cli(home, ['conv', 'file', target, '--json']));
  assert.strictEqual(r.confidence, 'partial');
  assert.strictEqual(r.content, 'only-tail\n');

  session(home, PROJ, 'sess-app2', [
    tool('w9', '2026-02-02T10:00:00.000Z', 'Write', { file_path: target, content: 'fresh\n' }, PROJ),
  ]);
  index(home);
  const r2 = json(cli(home, ['conv', 'file', target, '--json']));
  assert.strictEqual(r2.confidence, 'full', r2.reasons.join('|'));
  assert.strictEqual(r2.content, 'fresh\n');
});

test('MultiEdit replays every replacement in order', function () {
  const home = mkhome();
  const target = PROJ + '/m.txt';
  session(home, PROJ, 'sess-me', [
    tool('w1', '2026-02-01T10:00:00.000Z', 'Write', { file_path: target, content: 'a b c a\n' }, PROJ),
    tool(
      'm1',
      '2026-02-01T10:01:00.000Z',
      'MultiEdit',
      {
        file_path: target,
        edits: [
          { old_string: 'a', new_string: 'X', replace_all: true },
          { old_string: 'b', new_string: 'Y' },
        ],
      },
      PROJ,
    ),
  ]);
  index(home);
  const r = json(cli(home, ['conv', 'file', target, '--json']));
  assert.strictEqual(r.content, 'X Y c X\n');
  assert.strictEqual(r.confidence, 'full');
});

test('a secret never leaves the CLI: search, history, file (plain and json) show the marker instead', function () {
  const home = mkhome();
  const secret = 'sk-ant-' + 'abcdefghijklmnopqrstuvwxyzabcd'; // sk-ant- + 30 letters
  const target = PROJ + '/conf.txt';
  session(home, PROJ, 'sess-sec', [
    tool(
      'w1',
      '2026-02-01T10:00:00.000Z',
      'Write',
      { file_path: target, content: 'header NEEDLE-SEC line\nuse ' + secret + ' here\n' },
      PROJ,
    ),
  ]);
  index(home);

  const outs = [
    cli(home, ['conv', 'writes', 'search', 'NEEDLE-SEC']),
    cli(home, ['conv', 'writes', 'search', 'NEEDLE-SEC', '--json']),
    cli(home, ['conv', 'writes', 'search', 'here', '--json']),
    cli(home, ['conv', 'writes', 'paths']),
    cli(home, ['conv', 'file', target]),
    cli(home, ['conv', 'file', target, '--json']),
    cli(home, ['conv', 'file', target, '--history']),
    cli(home, ['conv', 'file', target, '--history', '--json']),
  ];
  for (const r of outs) {
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stdout.indexOf(secret) === -1 && r.stderr.indexOf(secret) === -1, 'secret leaked');
    assert.ok((r.stdout + r.stderr).indexOf('abcdefghijklmnopqrstuvwxyz') === -1, 'secret body leaked');
  }
  const file = json(cli(home, ['conv', 'file', target, '--json']));
  assert.ok(file.content.includes(REDACTED));
  assert.strictEqual(file.confidence, 'partial');
  assert.ok(file.reasons.some((x) => /masked/.test(x)));
  const hit = json(cli(home, ['conv', 'writes', 'search', 'use', '--json'])).hits[0];
  assert.ok(hit.excerpt.includes(REDACTED));

  // Even a blob that is NOT masked on disk (older or hand-edited store) is masked on the way out.
  const ctx = makeCtx({ home: home });
  const wi = fs.readdirSync(path.join(ctx.configDir, 'conv-index', 'writes', 'blobs'));
  assert.ok(wi.length > 0);
  const blobDir = path.join(ctx.configDir, 'conv-index', 'writes', 'blobs', wi[0]);
  const blobFile = path.join(blobDir, fs.readdirSync(blobDir)[0]);
  fs.writeFileSync(blobFile, 'leaky ' + secret + ' tail NEEDLE-RAW\n');
  const leaked = convwrites.search(ctx, 'NEEDLE-RAW');
  assert.strictEqual(leaked.total, 1);
  assert.ok(leaked.hits[0].excerpt.indexOf(secret) === -1);
  assert.ok(leaked.hits[0].excerpt.includes(REDACTED));
  assert.ok(convwrites.recover(ctx, target).content.indexOf(secret) === -1);
});

test('search filters: --path, --since, sub-agent mark, summary text; and read-only without a store', function () {
  const home = mkhome();
  const none = cli(home, ['conv', 'writes', 'search', 'x']);
  assert.strictEqual(none.status, 1);
  assert.match(none.stderr, /conv index --writes/);
  const noStatus = json(cli(home, ['conv', 'writes', 'status', '--json']));
  assert.strictEqual(noStatus.exists, false);
  assert.strictEqual(
    fs.existsSync(path.join(home, '.config', 'keyflip', 'conv-index', 'writes')),
    false,
    'search never builds',
  );

  session(home, PROJ, 'sess-f', [
    tool(
      'w1',
      '2026-01-01T10:00:00.000Z',
      'Write',
      { file_path: PROJ + '/old.txt', content: 'shared-word old\n' },
      PROJ,
    ),
    tool(
      'w2',
      '2026-03-01T10:00:00.000Z',
      'Write',
      { file_path: PROJ + '/src/new.txt', content: 'shared-word new\n' },
      PROJ,
    ),
  ]);
  session(
    home,
    PROJ,
    'sess-f',
    [
      tool(
        'w3',
        '2026-03-02T10:00:00.000Z',
        'Write',
        { file_path: PROJ + '/src/agent.txt', content: 'shared-word sub\n' },
        PROJ,
      ),
    ],
    'agent-abc123',
  );
  index(home);

  const all = json(cli(home, ['conv', 'writes', 'search', 'SHARED-WORD', '--json']));
  assert.strictEqual(all.total, 3);
  assert.deepStrictEqual(
    all.hits.map((h) => path.basename(h.path)),
    ['agent.txt', 'new.txt', 'old.txt'],
    'newest first',
  );
  const sub = all.hits[0];
  assert.strictEqual(sub.subagent, true);
  assert.ok(sub.agent);

  const byPath = json(cli(home, ['conv', 'writes', 'search', 'shared-word', '--path', '/src/', '--json']));
  assert.strictEqual(byPath.total, 2);
  const bySince = json(cli(home, ['conv', 'writes', 'search', 'shared-word', '--since', '2026-02-01', '--json']));
  assert.strictEqual(bySince.total, 2);
  const badSince = cli(home, ['conv', 'writes', 'search', 'x', '--since', 'soon']);
  assert.strictEqual(badSince.status, 1);

  const bySummary = json(cli(home, ['conv', 'writes', 'search', 'wrote 1 line to', '--json']));
  assert.strictEqual(bySummary.total, 3);
  assert.strictEqual(bySummary.hits[0].field, 'summary');

  const paths = json(cli(home, ['conv', 'writes', 'paths', '--json']));
  assert.strictEqual(paths.total, 3);
  assert.deepStrictEqual(
    paths.paths.map((p) => p.events),
    [1, 1, 1],
  );
  const st = cli(home, ['conv', 'writes', 'status']);
  assert.match(st.stdout, /paths:\s+3/);
  assert.match(st.stdout, /events:\s+3/);
  assert.strictEqual(json(cli(home, ['conv', 'writes', 'status', '--json'])).totalPaths, 3);

  const ambiguous = cli(home, ['conv', 'file', 'txt']);
  assert.strictEqual(ambiguous.status, 1);
  assert.match(ambiguous.stderr, /matches 3 recorded paths/);
  const missing = cli(home, ['conv', 'file', '/nope/none.txt']);
  assert.strictEqual(missing.status, 1);
  assert.match(missing.stderr, /no recorded write/);
});

test('excerpts stay within 400 characters, also around Turkish capitals and at the edges', function () {
  const filler = 'İıöşğüç '.repeat(200);
  const text = filler + 'HEDEF-KELİME' + filler;
  const m = /HEDEF-KELİME/i.exec(text);
  const ex = convwrites.excerptAround(text, m.index, m[0].length);
  assert.ok(ex.length <= 400, String(ex.length));
  assert.ok(ex.includes('HEDEF-KELİME'));
  const head = convwrites.excerptAround('needle' + 'x'.repeat(1000), 0, 6);
  assert.ok(head.length <= 400 && head.startsWith('needle'));
  const tail = convwrites.excerptAround('y'.repeat(1000) + 'needle', 1000, 6);
  assert.ok(tail.length <= 400 && tail.endsWith('needle'));
  assert.strictEqual(convwrites.excerptAround('short', 0, 5), 'short');
});

test('--out writes mode 0600, refuses to overwrite without --force', function () {
  const home = mkhome();
  const target = PROJ + '/out.txt';
  session(home, PROJ, 'sess-out', [
    tool('w1', '2026-02-01T10:00:00.000Z', 'Write', { file_path: target, content: 'first\n' }, PROJ),
  ]);
  index(home);
  const dest = path.join(home, 'recovered.txt');
  const r = cli(home, ['conv', 'file', target, '--out', dest]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.readFileSync(dest, 'utf8'), 'first\n');
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(dest).mode & 0o777, 0o600);
  assert.strictEqual(r.stdout.indexOf('first'), -1, 'content goes to the file, not stdout');

  fs.writeFileSync(dest, 'precious\n');
  const refused = cli(home, ['conv', 'file', target, '--out', dest]);
  assert.strictEqual(refused.status, 1);
  assert.match(refused.stderr, /--force/);
  assert.strictEqual(fs.readFileSync(dest, 'utf8'), 'precious\n');

  fs.chmodSync(dest, 0o644);
  const forced = cli(home, ['conv', 'file', target, '--out', dest, '--force']);
  assert.strictEqual(forced.status, 0, forced.stderr);
  assert.strictEqual(fs.readFileSync(dest, 'utf8'), 'first\n');
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(dest).mode & 0o777, 0o600);

  const asJson = json(cli(home, ['conv', 'file', target, '--out', path.join(home, 'j.txt'), '--json']));
  assert.strictEqual(asJson.content, undefined);
  assert.strictEqual(asJson.out, path.join(home, 'j.txt'));
});

test('review fixes: unquoted heredoc with $ is partial, control chars are stripped, bad --at and --out folder are refused', function () {
  const home = mkhome();
  const target = PROJ + '/expand.txt';
  session(home, PROJ, 'sess-exp', [
    tool(
      'x1',
      '2026-02-01T10:00:00.000Z',
      'Bash',
      { command: 'cat > ' + target + ' <<EOF\nhome is $HOME and ESCNEEDLE \u001b[31mred\nEOF' },
      PROJ,
    ),
  ]);
  index(home);

  const file = json(cli(home, ['conv', 'file', target, '--json']));
  assert.strictEqual(file.confidence, 'partial');
  assert.ok(
    file.reasons.some((r) => /unquoted heredoc may have been expanded/.test(r)),
    JSON.stringify(file.reasons),
  );

  // Control characters never reach the terminal through the excerpt.
  const found = cli(home, ['conv', 'writes', 'search', 'ESCNEEDLE']);
  assert.strictEqual(found.status, 0, found.stderr);
  assert.strictEqual(found.stdout.indexOf('\u001b'), -1, 'ESC reached the terminal');

  // --history --at nonsense fails like `conv file --at nonsense`.
  const badAt = cli(home, ['conv', 'file', target, '--history', '--at', 'nonsense']);
  assert.strictEqual(badAt.status, 1);
  assert.match(badAt.stderr, /unknown --at/);

  // --force does not create a missing folder.
  const dest = path.join(home, 'no-such-dir', 'out.txt');
  const forced = cli(home, ['conv', 'file', target, '--out', dest, '--force']);
  assert.strictEqual(forced.status, 1);
  assert.ok(!fs.existsSync(path.dirname(dest)), 'the missing folder was created');
});

test('a secret-file write has no stored body: nothing to rebuild, never an invented one', function () {
  const home = mkhome();
  const target = PROJ + '/.env';
  session(home, PROJ, 'sess-env', [
    tool('w1', '2026-02-01T10:00:00.000Z', 'Write', { file_path: target, content: 'TOKEN=hunter2hunter2\n' }, PROJ),
  ]);
  index(home);
  const r = cli(home, ['conv', 'file', target]);
  assert.strictEqual(r.status, 1);
  assert.ok((r.stdout + r.stderr).indexOf('hunter2') === -1);
  const hist = json(cli(home, ['conv', 'file', target, '--history', '--json']));
  assert.strictEqual(hist.events.length, 1);
  assert.strictEqual(hist.events[0].secretFile, true);
});

// ---- MCP -----------------------------------------------------------------------------------

function mcpSession(home, messages, expectIds) {
  return new Promise(function (resolve, reject) {
    const child = _child_process.spawn(process.execPath, [BIN, 'mcp'], { env: envFor(home) });
    const got = {};
    let buf = '';
    const timer = setTimeout(function () {
      child.kill();
      reject(new Error('mcp session timed out; got: ' + Object.keys(got)));
    }, 20000 * slow());
    child.stdout.on('data', function (d) {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && msg.id !== null) got[msg.id] = msg;
        if (expectIds.every((id) => got[id])) {
          clearTimeout(timer);
          child.kill();
          resolve(got);
        }
      }
    });
    child.on('error', function (e) {
      clearTimeout(timer);
      reject(e);
    });
    messages.forEach((m) => child.stdin.write(JSON.stringify(m) + '\n'));
  });
}

function call(id, name, args) {
  return { jsonrpc: '2.0', id: id, method: 'tools/call', params: { name: name, arguments: args } };
}

test('MCP keyflip_conv_writes: read-only, search and paths, never more than 400 chars of body (5 MB write)', async function () {
  const home = mkhome();
  const secret = 'sk-ant-' + 'qrstuvwxyzqrstuvwxyzqrstuvwxyz';
  const big = 'NEEDLE-HEAD ' + 'x'.repeat(5 * 1024 * 1024) + ' NEEDLE-TAIL ' + secret;
  session(home, PROJ, 'sess-mcp', [
    tool('w1', '2026-02-01T10:00:00.000Z', 'Write', { file_path: PROJ + '/big.txt', content: big }, PROJ),
    tool(
      'w2',
      '2026-02-01T10:01:00.000Z',
      'Write',
      { file_path: PROJ + '/small.txt', content: 'tiny ' + secret + '\n' },
      PROJ,
    ),
  ]);
  index(home);

  const init = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } },
  };
  const got = await mcpSession(
    home,
    [
      init,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      call(3, 'keyflip_conv_writes', { action: 'search', query: 'NEEDLE-HEAD' }),
      call(4, 'keyflip_conv_writes', { action: 'search', query: 'NEEDLE-TAIL' }),
      call(5, 'keyflip_conv_writes', { action: 'paths' }),
      call(6, 'keyflip_conv_writes', { action: 'search', query: 'tiny' }),
      call(7, 'keyflip_conv_writes', { action: 'search', query: '' }),
    ],
    [2, 3, 4, 5, 6, 7],
  );
  const t = got[2].result.tools.find((x) => x.name === 'keyflip_conv_writes');
  assert.ok(t, 'tool is listed');
  assert.strictEqual(t.annotations.readOnlyHint, true);
  assert.ok(!(t.inputSchema.required || []).includes('confirm'));

  for (const id of [3, 4, 6]) {
    const sc = got[id].result.structuredContent;
    assert.ok(sc && sc.hits.length >= 1, 'hit for call ' + id);
    for (const h of sc.hits) {
      assert.ok(h.excerpt.length <= 400, 'excerpt of ' + h.excerpt.length);
      assert.deepStrictEqual(Object.keys(h).sort(), ['agent', 'excerpt', 'path', 'session', 'subagent', 'tool', 'ts']);
    }
    assert.ok(JSON.stringify(got[id].result).length < 5000, 'a 5 MB body never travels');
    assert.ok(JSON.stringify(got[id].result).indexOf(secret) === -1);
  }
  assert.strictEqual(got[3].result.structuredContent.hits[0].path, PROJ + '/big.txt');
  assert.ok(got[6].result.structuredContent.hits[0].excerpt.includes(REDACTED));
  assert.strictEqual(got[5].result.structuredContent.total, 2);
  assert.strictEqual(got[7].result.isError, true);
});

test('MCP keyflip_conv_writes without a store says so instead of building one', async function () {
  const home = mkhome();
  const got = await mcpSession(
    home,
    [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } },
      },
      call(2, 'keyflip_conv_writes', { action: 'paths' }),
    ],
    [2],
  );
  assert.strictEqual(got[2].result.isError, true);
  assert.match(got[2].result.content[0].text, /conv index --writes/);
  assert.strictEqual(fs.existsSync(path.join(home, '.config', 'keyflip', 'conv-index', 'writes')), false);
});
