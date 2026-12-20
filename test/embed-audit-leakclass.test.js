// FAB-4806: secret shapes gitleaks still found in masked raw-layer text: PEM blocks split by a chunk boundary, generic
// credential assignments, and a value-free classification of gitleaks findings.
// Fixture values are FAKE and built from parts, so no line of this file looks like a credential.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as secretscan from '../src/secretscan.js';
import * as convscrub from '../src/convscrub.js';
import * as convindex from '../src/convindex.js';
import * as leakclass from '../src/leakclass.js';

const BODY_LINE = ['FAKEbody', '0123456789', 'ABCDEFghij', 'klmnopqrst', 'uvwxyz0123', '456789ABCD'].join('');
const FAKE_VALUE = ['FAKE9kQ2', 'zP7Lm4Rt', '8Vw3Yb6N', 'c1Hd5Xs0'].join('');
const pem = (edge, kind) => ['-----', edge, ' ', kind ? kind + ' ' : '', 'PRIVATE', ' KEY-----'].join('');
const SHORT_FAKE = 'FAKE-0000-abcd';
const maskEmbed = (t) => secretscan.maskSecrets(t, { patterns: secretscan.EMBED_PATTERNS });

test('PATTERN_VERSION is bumped past 2', () => {
  assert.ok(secretscan.PATTERN_VERSION >= 3);
});

test('a complete PEM block is still masked as one block', () => {
  const t = pem('BEGIN') + '\n' + BODY_LINE + '\n' + pem('END') + '\nafter';
  const r = secretscan.maskSecrets(t);
  assert.strictEqual(r.text, '[REDACTED:secret]\nafter');
  assert.strictEqual(r.count, 1);
});

test('header-only chunk: BEGIN without END is masked through the end of its base64 body', () => {
  const t = 'notes\n' + pem('BEGIN', 'RSA') + '\n' + BODY_LINE + '\n' + BODY_LINE;
  const r = secretscan.maskSecrets(t);
  assert.strictEqual(r.text, 'notes\n[REDACTED:secret]');
  assert.strictEqual(secretscan.scanText(r.text).length, 0);
  // a header followed by prose stops at the prose
  const r2 = secretscan.maskSecrets(pem('BEGIN') + '\n' + BODY_LINE + '\nthen prose here');
  assert.strictEqual(r2.text, '[REDACTED:secret]\nthen prose here');
});

test('tail-only chunk: base64 body ending in an END line is masked', () => {
  const t = 'first line\n' + BODY_LINE + '\n' + BODY_LINE + '\n' + pem('END', 'OPENSSH') + '\nrest';
  const r = secretscan.maskSecrets(t);
  assert.strictEqual(r.text, 'first line\n[REDACTED:secret]\nrest');
  assert.ok(!r.text.includes(BODY_LINE));
  // a chunk that starts with the body
  const r2 = secretscan.maskSecrets(BODY_LINE + '\n' + pem('END'));
  assert.strictEqual(r2.text, '[REDACTED:secret]');
});

test('embedding input: credential assignments beyond the older generic rule are masked, the key name stays', () => {
  const short = maskEmbed('key = ' + FAKE_VALUE.slice(0, 13) + '\nfoo');
  assert.ok(!short.text.includes(FAKE_VALUE.slice(0, 13)));
  assert.ok(short.text.startsWith('key = [REDACTED:secret]'));
  const split = maskEmbed('secret =\n' + FAKE_VALUE);
  assert.ok(!split.text.includes(FAKE_VALUE));
  const or = maskEmbed('const token = cfg.token || "' + FAKE_VALUE + '"');
  assert.ok(!or.text.includes(FAKE_VALUE));
  // prose, low entropy, digit-free values and the marker itself stay
  assert.strictEqual(maskEmbed('token = aaaaaaaaaaaaaaaaaaaaaaaa').count, 0);
  assert.strictEqual(maskEmbed('password: correcthorsebatterystaple').count, 0);
  assert.strictEqual(maskEmbed('the key: values are listed below').count, 0);
  const again = maskEmbed(short.text);
  assert.strictEqual(again.text, short.text);
});

test('residualCheck treats a gitleaks-equivalent hit as not clean', () => {
  assert.strictEqual(convscrub.residualCheck('apiKey = ' + FAKE_VALUE).clean, false);
  assert.strictEqual(convscrub.residualCheck('x\n' + BODY_LINE + '\n' + pem('END')).clean, false);
  assert.strictEqual(convscrub.residualCheck('apiKey = [REDACTED:secret]').clean, true);
});

test('classifyFinding returns only safe fields and never the value', () => {
  const line = 'export OPENAI_API_KEY=' + SHORT_FAKE;
  const c = leakclass.classifyFinding(line, 8, line.length, 'generic-api-key');
  assert.deepStrictEqual(Object.keys(c).sort(), ['keyName', 'nearMarker', 'ruleId', 'shape']);
  assert.strictEqual(c.keyName, 'api_key');
  assert.strictEqual(c.nearMarker, true);
  assert.ok(leakclass.SHAPES.includes(c.shape));
  assert.ok(!JSON.stringify(c).includes(SHORT_FAKE));
  assert.strictEqual(leakclass.classifyFinding('', NaN, NaN, 'private-key').shape, 'pem');
  assert.strictEqual(leakclass.shapeOf('ghp_' + 'A'.repeat(36)), 'ghp_');
  assert.strictEqual(leakclass.shapeOf('AKIA' + 'A'.repeat(16)), 'AKIA');
  assert.strictEqual(leakclass.shapeOf('0'.repeat(32)), 'hex32');
  assert.strictEqual(leakclass.shapeOf('12345678-1234-1234-1234-123456789abc'), 'uuid');
});

test('auditEmbedInput with gitleaksFindings reports rule, chunk, key name, shape and marker, no value', async (t) => {
  const ctx = makeCtx();
  ctx.env = {};
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  const dir = path.join(ctx.home, '.claude', 'projects', '-work-fab4806');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'sess-gl.jsonl'),
    JSON.stringify({
      type: 'user',
      timestamp: '2026-12-01T10:00:00.000Z',
      cwd: '/work/proj',
      message: { role: 'user', content: 'export OPENAI_API_KEY=' + SHORT_FAKE },
    }) + '\n',
  );
  const b = await convindex.build(ctx, { embed: false });
  assert.strictEqual(b.ok, true);

  const fake = path.join(ctx.home, 'gitleaks');
  fs.writeFileSync(
    fake,
    [
      '#!' + process.execPath,
      'const out = [];',
      'const lines = require("fs").readFileSync(0, "utf8").split("\\n");',
      'lines.forEach((l, i) => { const k = l.indexOf("OPENAI_API_KEY"); if (k >= 0)',
      '  out.push({ RuleID: "generic-api-key", StartLine: i + 1, StartColumn: k + 1, EndColumn: l.length, Match: "REDACTED", Secret: "REDACTED" }); });',
      'process.stdout.write(JSON.stringify(out));',
      'process.exit(out.length ? 1 : 0);',
    ].join('\n'),
    { mode: 0o755 },
  );

  const r = await convindex.auditEmbedInput(ctx, {
    layer: 'main',
    remote: true,
    gitleaksBin: fake,
    gitleaksFindings: true,
  });
  assert.strictEqual(r.gitleaks.total, 1);
  assert.strictEqual(r.gitleaks.findings.length, 1);
  const f = r.gitleaks.findings[0];
  assert.strictEqual(f.ruleId, 'generic-api-key');
  assert.strictEqual(f.keyName, 'api_key');
  assert.strictEqual(f.nearMarker, true);
  assert.ok(/^[A-Za-z0-9._:#@-]+$/.test(f.chunkId));
  assert.ok(leakclass.SHAPES.includes(f.shape));
  assert.ok(!JSON.stringify(r).includes(SHORT_FAKE), 'audit result leaked the fixture value');

  // without the flag: counts only, no findings list
  const r0 = await convindex.auditEmbedInput(ctx, { layer: 'main', remote: true, gitleaksBin: fake });
  assert.strictEqual(r0.gitleaks.findings, undefined);
});

test('a stored raw row from an older PATTERN_VERSION holding a split PEM header is re-scrubbed by rescrub', async (t) => {
  const ctx = makeCtx();
  ctx.env = {};
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  const id = 'claude:local:sess-pem';
  const dir = path.join(ctx.home, '.claude', 'projects', '-work-fab4806');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'sess-pem.jsonl'),
    JSON.stringify({
      type: 'user',
      timestamp: '2026-12-01T10:00:00.000Z',
      cwd: '/work/proj',
      message: { role: 'user', content: 'run tool check' },
    }) +
      '\n' +
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-01T10:00:01.000Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Running.' },
            { type: 'tool_use', id: 'toolu_pem_1', name: 'Bash', input: { command: 'echo hello' } },
          ],
        },
      }) +
      '\n' +
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-01T10:00:02.000Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_pem_1', content: 'safe baseline output' }],
        },
      }) +
      '\n',
  );
  assert.strictEqual((await convindex.build(ctx, { embed: false })).ok, true);
  const rctx = convindex.rawCtx(ctx);
  const metaFile = convindex.metaPath(rctx);
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  const cFile = convindex.chunkPath(rctx, id);
  const chunks = convindex.readChunks(cFile);
  chunks[0].text = pem('BEGIN') + '\n' + BODY_LINE;
  const body = chunks.map((c) => JSON.stringify(c)).join('\n') + '\n';
  fs.writeFileSync(cFile, body, { mode: 0o600 });
  meta.sources[id].patternVersion = secretscan.PATTERN_VERSION - 1;
  meta.sources[id].chunkBytes = Buffer.byteLength(body);
  meta.sources[id].bytes = Buffer.byteLength(body);
  meta.sources[id].hash = 'raw:' + chunks.length + ':' + Buffer.byteLength(body);
  fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2) + '\n', { mode: 0o600 });

  const rep = await convindex.rescrub(ctx, {});
  assert.ok(rep.ok !== false);
  const after = convindex
    .readChunks(cFile)
    .map((c) => c.text)
    .join('\n');
  assert.ok(!after.includes(BODY_LINE), 'split PEM header body survived the re-scrub');
});

test('classifyFinding never takes a key name out of a value', () => {
  const value = ['FAKEab3', 'dQz9', 'Lm4='].join('') + 'Rt8Vw3Yb6Nc1==';
  for (const [line, want] of [
    ['key > ' + value, 'key'],
    ['api_key || "' + value + '"', 'api_key'],
    ['secret ?= ' + value, 'secret'],
    ['note ' + value, null],
  ]) {
    const c = leakclass.classifyFinding(line, 1, line.length, 'generic-api-key');
    assert.strictEqual(c.keyName, want, line.slice(0, 8));
    assert.ok(!JSON.stringify(c).includes('FAKEab3'));
  }
  // a region that starts inside the value: the name before it, or nothing
  const line = 'token = ' + value;
  assert.strictEqual(leakclass.classifyFinding(line, 12, line.length, 'generic-api-key').keyName, 'token');
});

test('a long run of := or => with nothing after it is classified in linear time', () => {
  for (const op of [':=', '=>', '||', '?=', '=']) {
    const line = 'key ' + op.repeat(20000) + ' ';
    const t0 = process.cpuUsage();
    leakclass.classifyFinding(line, 1, line.length, 'generic-api-key');
    const d = process.cpuUsage(t0);
    assert.ok((d.user + d.system) / 1000 < 1000, op + ' took ' + (d.user + d.system) / 1000 + ' ms');
  }
});

test('the finding summary keeps a bounded number of rows and counts the rest', () => {
  const sum = leakclass.createSummary(3);
  const row = (chunkId) => ({ ruleId: 'r', chunkId: chunkId, keyName: 'key', shape: 'other', nearMarker: false });
  for (let i = 0; i < 10; i++) sum.add(row('c' + i));
  sum.add(row('c1'));
  assert.strictEqual(sum.rows().length, 3);
  assert.strictEqual(sum.rows().find((r) => r.chunkId === 'c1').count, 2);
  assert.strictEqual(sum.dropped(), 7);
});

test('a key name is always a word from the fixed list, never text from the line', () => {
  // A padded token whose own text holds a credential word, with the padding read as an assignment.
  const padded = ['Q7fakeZx', 'key', 'Rt8Vw3', '=='].join('');
  for (const line of [padded + ' next', 'x ' + padded + '"more"', ['ab', 'token', 'cd9=='].join('-') + ' tail']) {
    const c = leakclass.classifyFinding(line, 1, line.length, 'some-rule');
    assert.ok(c.keyName === null || leakclass.KEY_NAMES.includes(c.keyName), String(c.keyName));
    assert.strictEqual(c.keyName === null || !/fake|Rt8/i.test(c.keyName), true);
  }
  for (const [name, want] of [
    ['authToken', 'auth_token'],
    ['my-service.client-secret', 'client_secret'],
    ['apikey', 'apikey'],
    ['monkey', null],
  ]) {
    const line = name + ' = ' + FAKE_VALUE;
    assert.strictEqual(leakclass.classifyFinding(line, 1, line.length, 'generic-api-key').keyName, want, name);
  }
});

test('the audit gives gitleaks its text on standard input and writes nothing to disk', async (t) => {
  const ctx = makeCtx();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  const tmp = path.join(ctx.home, 'tmp');
  const dir = path.join(ctx.home, '.claude', 'projects', '-work-fab4806');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(tmp);
  ctx.env = { TMPDIR: tmp, PATH: process.env.PATH };
  fs.writeFileSync(
    path.join(dir, 'sess-in.jsonl'),
    JSON.stringify({
      type: 'user',
      timestamp: '2026-12-01T10:00:00.000Z',
      cwd: '/work/proj',
      message: { role: 'user', content: 'plain words for the audit' },
    }) + '\n',
  );
  assert.strictEqual((await convindex.build(ctx, { embed: false })).ok, true);
  const seen = path.join(ctx.home, 'seen.json');
  const fake = path.join(ctx.home, 'gitleaks');
  fs.writeFileSync(
    fake,
    [
      '#!' + process.execPath,
      'const fs = require("fs");',
      'const text = fs.readFileSync(0, "utf8");',
      'fs.writeFileSync(' +
        JSON.stringify(seen) +
        ', JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(),',
      '  got: text.includes("plain words for the audit"), tmp: fs.readdirSync(' + JSON.stringify(tmp) + ') }));',
      'process.stdout.write("[]");',
    ].join('\n'),
    { mode: 0o755 },
  );
  const before = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  t.after(() => {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
  });
  const r = await convindex.auditEmbedInput(ctx, { layer: 'main', gitleaksBin: fake });
  assert.strictEqual(r.gitleaks.total, 0);
  const obs = JSON.parse(fs.readFileSync(seen, 'utf8'));
  assert.strictEqual(obs.argv[0], 'stdin');
  assert.ok(obs.argv.includes('--redact') && obs.argv.includes('--ignore-gitleaks-allow'));
  assert.strictEqual(obs.got, true);
  assert.deepStrictEqual(obs.tmp, []);
  assert.strictEqual(obs.cwd, path.parse(process.cwd()).root);

  // A run that ends without a report (a bad config) is an error, never a clean result.
  fs.writeFileSync(fake, '#!' + process.execPath + '\nprocess.exit(1);\n', { mode: 0o755 });
  const failed = await convindex.auditEmbedInput(ctx, { layer: 'main', gitleaksBin: fake });
  assert.match(failed.gitleaks.error, /no valid report/);
});
