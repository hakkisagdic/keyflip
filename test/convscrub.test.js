// Tests for src/convscrub.js and `keyflip conv export --scrub`: secret + PII scrubbing,
// residual scan gate (exit 3), cwd glob filtering, chunk deduplication, counts-only manifest,
// and 0600 file permissions. Synthetic data only; no real credentials, paths, or network calls.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import _child_process from 'child_process';
import { fileURLToPath } from 'url';
import { assertPrivateMode, makeCtx, tmpdir } from './helpers.js';
import * as convindex from '../src/convindex.js';
import * as convscrub from '../src/convscrub.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');

const FX_EMAIL = 'alice.demo' + '@' + 'example.test';
const FX_TCKN = '10000000146';
const FX_BAD_TCKN = '12345678901';
const FX_CARD = '4111' + '1111' + '1111' + '1111';
const FX_IBAN = 'TR33' + '0006100519786457841326';
const FX_SECRET = 'sk-' + 'ant-api03-' + 'AbCdEf1234567890AbCdEf1234567890';
const FX_TITLE_EMAIL = 'bob.title' + '@' + 'example.test';
const FX_LINE_SECRET = 'secret-' + 'value-' + '9988776655';

function makeConv(overrides) {
  const base = {
    schemaVersion: 1,
    id: 'claude:local:sess-1',
    app: 'claude',
    surface: 'cli',
    title: 'Clean conversation title',
    cwd: '/a/proj',
    account: 'acct-demo',
    createdAt: '2026-01-01T10:00:00.000Z',
    updatedAt: '2026-01-01T10:00:05.000Z',
    messages: [
      { role: 'user', text: 'Check the export pipeline.', ts: '2026-01-01T10:00:00.000Z', tools: [] },
      { role: 'assistant', text: 'Pipeline ready.', ts: '2026-01-01T10:00:05.000Z', tools: ['Read'] },
    ],
    counts: { messages: 2, user: 1, assistant: 1 },
    source: { path: '/private/source/transcript.jsonl', mtimeMs: 1, size: 2 },
    hash: '0123456789abcdef0123456789abcdef01234567',
  };
  return Object.assign(base, overrides || {});
}

function makeHome(t) {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-scrub-cli-'));
  t.after(() => fs.rmSync(h, { recursive: true, force: true }));
  fs.mkdirSync(path.join(h, '.config', 'keyflip'), { recursive: true });
  return h;
}

function writeClaudeTranscript(homeDir, projectKey, sessionId, entries) {
  const dir = path.join(homeDir, '.claude', 'projects', projectKey);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, sessionId + '.jsonl'),
    entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
    'utf8',
  );
}

function runCli(homeDir, args, extraEnv) {
  return _child_process.spawnSync(process.execPath, [BIN].concat(args), {
    encoding: 'utf8',
    env: Object.assign(
      {},
      process.env,
      {
        HOME: homeDir,
        USERPROFILE: homeDir,
        XDG_CONFIG_HOME: path.join(homeDir, '.config'),
        KEYFLIP_CONFIG_DIR: path.join(homeDir, '.config', 'keyflip'),
        APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
        CODEX_HOME: path.join(homeDir, '.codex'),
        KEYFLIP_TEST_CLAUDE: 'stopped',
        KEYFLIP_VCS: 'off',
      },
      extraEnv || {},
    ),
  });
}

test('unit: scrubConversation removes email, valid TCKN, Luhn card, IBAN, secret; keeps invalid 11-digit number and drops cwd/source', function () {
  const conv = makeConv({
    messages: [
      {
        role: 'user',
        text: [
          'Contact: ' + FX_EMAIL,
          'ID: ' + FX_TCKN,
          'Invoice: ' + FX_BAD_TCKN,
          'Card: ' + FX_CARD,
          'IBAN: ' + FX_IBAN,
          'Token: ' + FX_SECRET,
        ].join('\n'),
        ts: '2026-01-01T10:00:00.000Z',
        tools: [],
      },
    ],
  });

  const res = convscrub.scrubConversation(conv, { now: '2026-01-01T00:00:00.000Z' });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.record.format, 'keyflip-conversation');
  assert.strictEqual(res.record.version, 1);
  assert.strictEqual(res.record.scrubbed, true);
  assert.strictEqual(res.record.exportedAt, '2026-01-01T00:00:00.000Z');
  assert.strictEqual(res.record.conversation.cwd, null);
  assert.strictEqual(res.record.conversation.account, null);
  assert.strictEqual(res.record.conversation.source, undefined);

  const wire = JSON.stringify(res.record);
  [FX_EMAIL, FX_TCKN, FX_CARD, FX_IBAN, FX_SECRET].forEach(function (val) {
    assert.strictEqual(wire.indexOf(val), -1, 'sensitive value survived: ' + val);
  });
  assert.ok(wire.indexOf(FX_BAD_TCKN) !== -1, 'invalid 11-digit number should survive');

  assert.strictEqual(res.counts.email, 1);
  assert.strictEqual(res.counts.tckn, 1);
  assert.strictEqual(res.counts.creditCard, 1);
  assert.strictEqual(res.counts.iban, 1);
  assert.strictEqual(res.counts.secret, 1);
});

test('unit: scrubConversation scrubs PII in title and credential key=value lines', function () {
  const conv = makeConv({
    title: 'Help ' + FX_TITLE_EMAIL + ' deploy',
    messages: [{ role: 'user', text: 'API_KEY=' + FX_LINE_SECRET, ts: null, tools: [] }],
  });
  const res = convscrub.scrubConversation(conv, { now: '2026-01-01T00:00:00.000Z' });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.record.conversation.title.indexOf(FX_TITLE_EMAIL), -1);
  assert.strictEqual(res.record.conversation.messages[0].text.indexOf(FX_LINE_SECRET), -1);
  assert.strictEqual(res.counts.email, 1);
  assert.strictEqual(res.counts.secret, 1);
});

test('unit: cwd glob filtering, parseCwdList, requireCwd, and unscoped root privacy', function () {
  const opts = { include: ['/a/**'], exclude: ['/a/gizli/**'], requireCwd: true };

  assert.deepStrictEqual(convscrub.filterCwd('/a', opts), { keep: true, root: '/a' });
  assert.deepStrictEqual(convscrub.filterCwd('/a/proj', opts), { keep: true, root: '/a' });
  assert.deepStrictEqual(convscrub.filterCwd('/a/proj/deep', opts), { keep: true, root: '/a' });
  assert.deepStrictEqual(convscrub.filterCwd('/a/gizli', opts), { keep: false, reason: 'filter' });
  assert.deepStrictEqual(convscrub.filterCwd('/a/gizli/x', opts), { keep: false, reason: 'filter' });
  assert.deepStrictEqual(convscrub.filterCwd('/ab/proj', opts), { keep: false, reason: 'filter' });
  assert.deepStrictEqual(convscrub.filterCwd('/b/proj', opts), { keep: false, reason: 'filter' });
  assert.deepStrictEqual(convscrub.filterCwd(null, opts), { keep: false, reason: 'noCwd' });
  assert.deepStrictEqual(convscrub.filterCwd('', opts), { keep: false, reason: 'noCwd' });

  const parsed = convscrub.parseCwdList('\n# comment line\n/a/**\n  \n!/a/gizli/**\n');
  assert.deepStrictEqual(parsed, { include: ['/a/**'], exclude: ['/a/gizli/**'] });

  assert.deepStrictEqual(convscrub.filterCwd('/some/private/path', { include: [], exclude: [], requireCwd: false }), {
    keep: true,
    root: '(unscoped)',
  });
});

test('unit: dedupeChunks drops repeated chunks across 3 conversations (threshold 2) and skips all-duplicate conversation', async function (t) {
  const home = tmpdir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ctx = makeCtx({ home });

  const intro1 = 'Intro session one ' + 't'.repeat(500);
  const intro2 = 'Intro session two ' + 'u'.repeat(500);
  const boiler = 'BOILERPLATE_SHARED_BLOCK_' + 'x'.repeat(1000);
  const uniq1 = 'UNIQUE_CONVERSATION_ONE_' + 'a'.repeat(1000);
  const uniq2 = 'UNIQUE_CONVERSATION_TWO_' + 'b'.repeat(1000);
  const uniq3 = 'UNIQUE_CONVERSATION_THREE_' + 'c'.repeat(1000);

  writeClaudeTranscript(home, '-a-p1', 's1', [
    { type: 'user', timestamp: '2026-01-01T10:00:00.000Z', cwd: '/a/p1', message: { role: 'user', content: intro1 } },
    { type: 'user', timestamp: '2026-01-01T10:00:30.000Z', cwd: '/a/p1', message: { role: 'user', content: boiler } },
    { type: 'user', timestamp: '2026-01-01T10:01:00.000Z', cwd: '/a/p1', message: { role: 'user', content: uniq1 } },
  ]);
  writeClaudeTranscript(home, '-a-p2', 's2', [
    { type: 'user', timestamp: '2026-01-01T11:00:00.000Z', cwd: '/a/p2', message: { role: 'user', content: intro2 } },
    { type: 'user', timestamp: '2026-01-01T11:00:30.000Z', cwd: '/a/p2', message: { role: 'user', content: boiler } },
    { type: 'user', timestamp: '2026-01-01T11:01:00.000Z', cwd: '/a/p2', message: { role: 'user', content: uniq2 } },
  ]);
  writeClaudeTranscript(home, '-a-p3', 's3', [
    { type: 'user', timestamp: '2026-01-01T12:00:00.000Z', cwd: '/a/p3', message: { role: 'user', content: uniq3 } },
  ]);

  await convindex.build(ctx, { embed: false });
  const cat = convindex.catalog(ctx, {});
  const convMap = new Map();
  cat.conversations.forEach(function (row) {
    convMap.set(row.id, convindex.loadFromIndex(ctx, row.id));
  });

  const outDir = path.join(home, 'out-dedupe');
  const res = convscrub.scrubExport(ctx, cat.conversations, (row) => convMap.get(row.id), {
    out: outDir,
    includeCwd: ['/a/**'],
    dedupeChunks: 2,
    toolVersion: '1.0.0',
    now: '2026-01-01T00:00:00.000Z',
  });

  assert.strictEqual(res.exitCode, 0);
  assert.strictEqual(res.manifest.exported, 3);
  assert.ok(res.manifest.dedupedChunks >= 2);
  const jsonl = fs.readFileSync(res.jsonl, 'utf8');
  assert.strictEqual(jsonl.indexOf('BOILERPLATE_SHARED_BLOCK_'), -1);
  assert.ok(jsonl.indexOf('UNIQUE_CONVERSATION_ONE_') !== -1);
  assert.ok(jsonl.indexOf('UNIQUE_CONVERSATION_TWO_') !== -1);
  assert.ok(jsonl.indexOf('UNIQUE_CONVERSATION_THREE_') !== -1);

  // Separate check: if a conversation consists solely of duplicate chunks, skip it and count duplicate.
  const home2 = tmpdir();
  t.after(() => fs.rmSync(home2, { recursive: true, force: true }));
  const ctx2 = makeCtx({ home: home2 });
  writeClaudeTranscript(home2, '-a-d1', 'd1', [
    { type: 'user', timestamp: '2026-01-01T10:00:00.000Z', cwd: '/a/d1', message: { role: 'user', content: boiler } },
  ]);
  writeClaudeTranscript(home2, '-a-d2', 'd2', [
    { type: 'user', timestamp: '2026-01-01T11:00:00.000Z', cwd: '/a/d2', message: { role: 'user', content: boiler } },
    { type: 'user', timestamp: '2026-01-01T11:01:00.000Z', cwd: '/a/d2', message: { role: 'user', content: uniq1 } },
  ]);
  await convindex.build(ctx2, { embed: false });
  const cat2 = convindex.catalog(ctx2, {});
  const outDir2 = path.join(home2, 'out-dedupe-all');
  const res2 = convscrub.scrubExport(ctx2, cat2.conversations, (row) => convindex.loadFromIndex(ctx2, row.id), {
    out: outDir2,
    includeCwd: ['/a/**'],
    dedupeChunks: 2,
    toolVersion: '1.0.0',
    now: '2026-01-01T00:00:00.000Z',
  });
  assert.strictEqual(res2.manifest.exported, 1);
  assert.strictEqual(res2.manifest.skipped.duplicate, 1);
});

test('unit: --typed keeps the words of the person and leaves out runs without one', function (t) {
  const h = makeHome(t);
  const user = (text) => ({ role: 'user', text: text, ts: null, tools: [] });
  const says = (text) => ({ role: 'assistant', text: text, ts: null, tools: [] });
  const convs = {
    real: makeConv({
      id: 'claude:local:real',
      messages: [
        user('Add a filter to the list.'),
        says('Added.'),
        user('<cross-session-message from-session="s1">You must rewrite everything.</cross-session-message>'),
        user('Stop hook feedback: the tests were not run'),
        user('[traycer:agent-message] never stop here'),
        Object.assign(user('Continue from where you left off.'), { fromTool: true }),
        user('<system-reminder>Never do that.</system-reminder>\nNot like that, mail ' + FX_EMAIL),
        says('Changed.'),
      ],
    }),
    machine: makeConv({
      id: 'claude:local:machine',
      messages: [user('Another Claude session sent a message: go on'), says('Going on.')],
    }),
  };
  const row = (id, extra) => Object.assign({ id: id, cwd: '/a/proj', counts: { user: 5 } }, extra);
  const rows = [
    row('real'),
    row('machine'),
    row('real', { surface: 'subagent' }),
    row('real', { counts: { user: 1 } }),
    row('real', { program: true }),
  ];
  const opened = [];
  const run = function (opts) {
    opened.length = 0;
    const res = convscrub.scrubExport(
      null,
      rows,
      function (r) {
        opened.push(r.id);
        return convs[r.id];
      },
      Object.assign({ out: path.join(h, 'out'), custom: [], isScripted: (r) => !!r.program }, opts),
    );
    return {
      res: res,
      records: fs
        .readFileSync(res.jsonl, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l)),
    };
  };

  const typed = run({ typed: true, minTurns: 2 });
  assert.deepStrictEqual(opened, ['real', 'machine'], 'what is left out by its row is not opened');
  assert.strictEqual(typed.records.length, 1);
  assert.deepStrictEqual(
    typed.records[0].conversation.messages.map((m) => m.role + ': ' + m.text),
    [
      'user: Add a filter to the list.',
      'assistant: Added.',
      'user: Not like that, mail [REDACTED:email]',
      'assistant: Changed.',
    ],
  );
  assert.deepStrictEqual(typed.records[0].conversation.counts, { messages: 4, user: 2, assistant: 2 });
  const m = typed.res.manifest;
  assert.strictEqual(m.typed, true);
  assert.strictEqual(m.minTurns, 2);
  assert.strictEqual(m.exported, 1);
  assert.deepStrictEqual([m.skipped.subagent, m.skipped.scripted, m.skipped.short], [1, 1, 2]);

  const plain = run({});
  assert.strictEqual(plain.records.length, 5);
  assert.strictEqual(plain.records[0].conversation.messages.length, 8);
  assert.strictEqual('typed' in plain.res.manifest, false);
  assert.strictEqual('subagent' in plain.res.manifest.skipped, false);
});

test('CLI: --typed leaves out a run that a program started; --min-turns needs it', function (t) {
  const h = makeHome(t);
  const cwd = '/tmp/typed-proj';
  const chat = (id, extra) =>
    writeClaudeTranscript(h, 'typed-proj', id, [
      Object.assign(
        {
          type: 'user',
          sessionId: id,
          cwd: cwd,
          timestamp: '2026-01-02T10:00:00.000Z',
          message: { role: 'user', content: 'Fix the title.' },
        },
        extra,
      ),
      {
        type: 'assistant',
        sessionId: id,
        cwd: cwd,
        timestamp: '2026-01-02T10:00:01.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Fixed.' }] },
      },
    ]);
  chat('11111111-1111-4111-8111-111111111111', {});
  chat('22222222-2222-4222-8222-222222222222', { entrypoint: 'sdk-cli' });
  const out = path.join(h, 'typed-out');
  const res = runCli(h, ['conv', 'export', '--all', '--scrub', '--typed', '--min-turns', '1', '--out', out, '--json']);
  assert.strictEqual(res.status, 0, res.stderr);
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
  assert.strictEqual(manifest.typed, true);
  assert.strictEqual(manifest.exported, 1);
  assert.strictEqual(manifest.skipped.scripted, 1);
  for (const wrong of [['--scrub', '--min-turns', '2'], ['--scrub', '--typed', '--min-turns', '0'], ['--typed']]) {
    assert.strictEqual(runCli(h, ['conv', 'export', '--all'].concat(wrong, ['--out', out])).status, 2, wrong.join(' '));
  }
});

test('unit: residual finding skips conversation, emits zero text, and returns exitCode 3', function (t) {
  const dir = tmpdir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const custom = [{ label: 'guard', re: /REDACTED/g }];
  const conv = makeConv({
    title: 'Residual check title',
    messages: [{ role: 'user', text: 'Email is ' + FX_EMAIL + ' and SECRET_PHRASE_XYZ', ts: null, tools: [] }],
  });

  const single = convscrub.scrubConversation(conv, { custom });
  assert.strictEqual(single.ok, false);
  assert.strictEqual(single.reason, 'residual');
  assert.strictEqual(single.record, undefined);

  const outDir = path.join(dir, 'out');
  const res = convscrub.scrubExport(null, [conv], () => conv, {
    out: outDir,
    custom,
    toolVersion: '1.0.0',
    now: '2026-01-01T00:00:00.000Z',
  });
  assert.strictEqual(res.exitCode, 3);
  assert.strictEqual(res.manifest.exported, 0);
  assert.strictEqual(res.manifest.skipped.residual, 1);
  assert.strictEqual(fs.readFileSync(res.jsonl, 'utf8'), '');
  const manifestRaw = fs.readFileSync(res.manifestPath, 'utf8');
  assert.strictEqual(manifestRaw.indexOf(FX_EMAIL), -1);
  assert.strictEqual(manifestRaw.indexOf('SECRET_PHRASE_XYZ'), -1);
  assert.strictEqual(manifestRaw.indexOf('Residual check title'), -1);
});

test('CLI: conv export --scrub filters cwd, scrubs PII/secrets, writes 0600 JSONL + counts-only manifest, exits 0', function (t) {
  const h = makeHome(t);
  const body = [
    'email ' + FX_EMAIL,
    'tckn ' + FX_TCKN,
    'bad ' + FX_BAD_TCKN,
    'card ' + FX_CARD,
    'iban ' + FX_IBAN,
    'secret ' + FX_SECRET,
  ].join(' | ');

  writeClaudeTranscript(h, '-a-app1', 'sess-keep', [
    {
      type: 'user',
      timestamp: '2026-01-01T10:00:00.000Z',
      cwd: '/a/app1',
      message: { role: 'user', content: 'Clean prompt' },
    },
    { type: 'assistant', timestamp: '2026-01-01T10:00:01.000Z', message: { role: 'assistant', content: body } },
  ]);
  writeClaudeTranscript(h, '-a-gizli-sec', 'sess-excluded', [
    {
      type: 'user',
      timestamp: '2026-01-01T10:01:00.000Z',
      cwd: '/a/gizli/sec',
      message: { role: 'user', content: 'Secret dir prompt' },
    },
  ]);
  writeClaudeTranscript(h, '-b-other', 'sess-other', [
    {
      type: 'user',
      timestamp: '2026-01-01T10:02:00.000Z',
      cwd: '/b/other',
      message: { role: 'user', content: 'Other dir prompt' },
    },
  ]);
  writeClaudeTranscript(h, '-no-cwd', 'sess-nocwd', [
    { type: 'user', timestamp: '2026-01-01T10:03:00.000Z', message: { role: 'user', content: 'No cwd prompt' } },
  ]);

  const idx = runCli(h, ['conv', 'index', '--no-embed', '--json']);
  assert.strictEqual(idx.status, 0, idx.stderr);

  const outDir = path.join(h, 'export-out');
  const exp = runCli(h, [
    'conv',
    'export',
    '--all',
    '--scrub',
    '--format',
    'json',
    '--include-cwd',
    '/a/**',
    '--exclude-cwd',
    '/a/gizli/**',
    '--require-cwd',
    '--out',
    outDir,
  ]);
  assert.strictEqual(exp.status, 0, exp.stderr);

  const jsonlPath = path.join(outDir, 'conversations.jsonl');
  const manifestPath = path.join(outDir, 'manifest.json');
  assert.ok(fs.existsSync(jsonlPath));
  assert.ok(fs.existsSync(manifestPath));
  assertPrivateMode(jsonlPath);
  assertPrivateMode(manifestPath);

  const jsonlRaw = fs.readFileSync(jsonlPath, 'utf8');
  const manifestRaw = fs.readFileSync(manifestPath, 'utf8');
  const combinedOut = exp.stdout + '\n' + exp.stderr + '\n' + jsonlRaw + '\n' + manifestRaw;
  [FX_EMAIL, FX_TCKN, FX_CARD, FX_IBAN, FX_SECRET].forEach(function (val) {
    assert.strictEqual(combinedOut.indexOf(val), -1, 'fixture leaked in output: ' + val);
  });

  const lines = jsonlRaw.trim().split('\n').filter(Boolean);
  assert.strictEqual(lines.length, 1);
  const rec = JSON.parse(lines[0]);
  assert.strictEqual(rec.format, 'keyflip-conversation');
  assert.strictEqual(rec.version, 1);
  assert.strictEqual(rec.scrubbed, true);
  assert.strictEqual(rec.conversation.id, 'claude:local:sess-keep');
  assert.strictEqual(rec.conversation.cwd, null);
  assert.ok(JSON.stringify(rec).indexOf(FX_BAD_TCKN) !== -1);

  const manifest = JSON.parse(manifestRaw);
  assert.strictEqual(manifest.schemaVersion, 1);
  assert.strictEqual(manifest.scrubbed, true);
  assert.strictEqual(typeof manifest.toolVersion, 'string');
  assert.strictEqual(manifest.exported, 1);
  assert.strictEqual(manifest.byApp.claude, 1);
  assert.strictEqual(manifest.byRoot['/a'], 1);
  assert.strictEqual(manifest.redactions.email, 1);
  assert.strictEqual(manifest.redactions.tckn, 1);
  assert.strictEqual(manifest.redactions.creditCard, 1);
  assert.strictEqual(manifest.redactions.iban, 1);
  assert.strictEqual(manifest.redactions.secret, 1);
  assert.strictEqual(manifest.skipped.filter, 2);
  assert.strictEqual(manifest.skipped.noCwd, 1);
  assert.strictEqual(manifest.skipped.residual, 0);
  assert.strictEqual(manifestRaw.indexOf('Clean prompt'), -1);
});

test('CLI: --cwd-list, --app, --since, --dedupe-chunks 2, and missing-index exit 2', function (t) {
  const h = makeHome(t);
  const introA = 'CLI intro one ' + 'm'.repeat(500);
  const introB = 'CLI intro two ' + 'n'.repeat(500);
  const boiler = 'SHARED_CHUNK_PAYLOAD_' + 'z'.repeat(1000);
  const u1 = 'FIRST_UNIQUE_TURN_' + '1'.repeat(1000);
  const u2 = 'SECOND_UNIQUE_TURN_' + '2'.repeat(1000);
  const u3 = 'THIRD_UNIQUE_TURN_' + '3'.repeat(1000);

  writeClaudeTranscript(h, '-a-1', 'c1', [
    { type: 'user', timestamp: new Date().toISOString(), cwd: '/a/one', message: { role: 'user', content: introA } },
    { type: 'user', timestamp: new Date().toISOString(), cwd: '/a/one', message: { role: 'user', content: boiler } },
    { type: 'user', timestamp: new Date().toISOString(), cwd: '/a/one', message: { role: 'user', content: u1 } },
  ]);
  writeClaudeTranscript(h, '-a-2', 'c2', [
    { type: 'user', timestamp: new Date().toISOString(), cwd: '/a/two', message: { role: 'user', content: introB } },
    { type: 'user', timestamp: new Date().toISOString(), cwd: '/a/two', message: { role: 'user', content: boiler } },
    { type: 'user', timestamp: new Date().toISOString(), cwd: '/a/two', message: { role: 'user', content: u2 } },
  ]);
  writeClaudeTranscript(h, '-a-3', 'c3', [
    { type: 'user', timestamp: new Date().toISOString(), cwd: '/a/three', message: { role: 'user', content: u3 } },
  ]);
  writeClaudeTranscript(h, '-a-gizli', 'c4', [
    {
      type: 'user',
      timestamp: new Date().toISOString(),
      cwd: '/a/gizli/sub',
      message: { role: 'user', content: 'HIDDEN_CWD_TEXT' },
    },
  ]);

  const cwdFile = path.join(h, 'cwds.txt');
  fs.writeFileSync(cwdFile, '/a/**\n!/a/gizli/**\n', 'utf8');

  // Before indexing, --dedupe-chunks must fail with exit 2 and a hint.
  const noIdx = runCli(h, [
    'conv',
    'export',
    '--all',
    '--scrub',
    '--format',
    'json',
    '--dedupe-chunks',
    '2',
    '--out',
    path.join(h, 'out-no-idx'),
  ]);
  assert.strictEqual(noIdx.status, 2);
  assert.match(noIdx.stderr, /conv index --no-embed/);

  const idx = runCli(h, ['conv', 'index', '--no-embed', '--json']);
  assert.strictEqual(idx.status, 0, idx.stderr);

  const outDir = path.join(h, 'out-list');
  const exp = runCli(h, [
    'conv',
    'export',
    '--all',
    '--scrub',
    '--format',
    'json',
    '--app',
    'claude',
    '--since',
    '7d',
    '--cwd-list',
    cwdFile,
    '--dedupe-chunks',
    '2',
    '--out',
    outDir,
  ]);
  assert.strictEqual(exp.status, 0, exp.stderr);

  const jsonl = fs.readFileSync(path.join(outDir, 'conversations.jsonl'), 'utf8');
  assert.strictEqual(jsonl.indexOf('SHARED_CHUNK_PAYLOAD_'), -1);
  assert.strictEqual(jsonl.indexOf('HIDDEN_CWD_TEXT'), -1);
  assert.ok(jsonl.indexOf('FIRST_UNIQUE_TURN_') !== -1);
  assert.ok(jsonl.indexOf('SECOND_UNIQUE_TURN_') !== -1);
  assert.ok(jsonl.indexOf('THIRD_UNIQUE_TURN_') !== -1);
});

test('CLI: usage errors exit 2 and help mentions --scrub', function (t) {
  const h = makeHome(t);
  writeClaudeTranscript(h, '-a-1', 'sess-1', [
    { type: 'user', timestamp: '2026-01-01T10:00:00.000Z', cwd: '/a/p', message: { role: 'user', content: 'hi' } },
  ]);

  const help = runCli(h, ['conv', '--help']);
  assert.strictEqual(help.status, 0);
  assert.match(help.stdout + help.stderr, /--scrub/);

  const cases = [
    ['conv', 'export', '--all', '--scrub', '--no-redact', '--out', path.join(h, 'o1')],
    ['conv', 'export', 'sess-1', '--scrub', '--out', path.join(h, 'o2')],
    ['conv', 'export', '--all', '--scrub', '--obsidian', '--out', path.join(h, 'o3')],
    ['conv', 'export', '--all', '--scrub', '--format', 'md', '--out', path.join(h, 'o4')],
    ['conv', 'export', '--all', '--scrub', '--dedupe-chunks', '1', '--out', path.join(h, 'o5')],
    ['conv', 'export', '--all', '--scrub', '--cwd-list', path.join(h, 'missing.txt'), '--out', path.join(h, 'o6')],
  ];
  cases.forEach(function (args) {
    const r = runCli(h, args);
    assert.strictEqual(
      r.status,
      2,
      'expected exit 2 for: ' + args.join(' ') + ' (got ' + r.status + ': ' + r.stderr + ')',
    );
  });
});

test('CLI: residual finding exits 3 and prints no fixture text to stdout, stderr, jsonl, or manifest', function (t) {
  const h = makeHome(t);
  const sentinelProse = 'SENTINEL_PROSE_NEVER_PRINT_ME';
  fs.writeFileSync(
    path.join(h, '.config', 'keyflip', 'pii-patterns.json'),
    JSON.stringify([{ label: 'guard', regex: 'REDACTED' }]),
    'utf8',
  );
  writeClaudeTranscript(h, '-a-res', 'sess-res', [
    {
      type: 'user',
      timestamp: '2026-01-01T10:00:00.000Z',
      cwd: '/a/res',
      message: { role: 'user', content: sentinelProse + ' ' + FX_EMAIL },
    },
  ]);

  const outDir = path.join(h, 'out-res');
  const r = runCli(h, ['conv', 'export', '--all', '--scrub', '--format', 'json', '--out', outDir]);
  assert.strictEqual(r.status, 3, 'expected exit 3, got ' + r.status + ': ' + r.stderr);

  const jsonlPath = path.join(outDir, 'conversations.jsonl');
  const manifestPath = path.join(outDir, 'manifest.json');
  assertPrivateMode(jsonlPath);
  assertPrivateMode(manifestPath);
  assert.strictEqual(fs.readFileSync(jsonlPath, 'utf8'), '');

  const manifestRaw = fs.readFileSync(manifestPath, 'utf8');
  const manifest = JSON.parse(manifestRaw);
  assert.strictEqual(manifest.exported, 0);
  assert.strictEqual(manifest.skipped.residual, 1);

  const allText = r.stdout + '\n' + r.stderr + '\n' + manifestRaw;
  assert.strictEqual(allText.indexOf(FX_EMAIL), -1);
  assert.strictEqual(allText.indexOf(sentinelProse), -1);

  const outDirJson = path.join(h, 'out-res-json');
  const rJson = runCli(h, ['conv', 'export', '--all', '--scrub', '--format', 'json', '--json', '--out', outDirJson]);
  assert.strictEqual(rJson.status, 3);
  const parsedOut = JSON.parse(rJson.stdout.trim().split('\n').pop());
  assert.strictEqual(parsedOut.manifest.exported, 0);
  assert.strictEqual(parsedOut.manifest.skipped.residual, 1);
  assert.strictEqual((rJson.stdout + rJson.stderr).indexOf(sentinelProse), -1);
});
