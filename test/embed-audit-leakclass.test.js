// FAB-4806: secret shapes gitleaks still found in masked raw-layer text: PEM blocks split by a chunk boundary, generic
// credential assignments, and a value-free classification of gitleaks findings.
// Fixture values are FAKE and built from parts, so no line of this file looks like a credential.
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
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
// The stand-in for gitleaks is a script with a shebang line.
const POSIX_ONLY = { skip: process.platform === 'win32' };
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

test(
  'auditEmbedInput with gitleaksFindings reports rule, chunk, key name, shape and marker, no value',
  POSIX_ONLY,
  async (t) => {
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
  },
);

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

test('the audit gives gitleaks its text on standard input and writes nothing to disk', POSIX_ONLY, async (t) => {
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

// ---- found by the seventh reading -----------------------------------------------------------------

const githubLike = () => ['gh', 'p_'].join('') + crypto.randomBytes(18).toString('hex');

test('a fixed-list key name is reported for variable names of 20 to 40 characters too', () => {
  for (const [name, want] of [
    ['AWS_SECRET_ACCESS_KEY', 'access_key'],
    ['STRIPE_WEBHOOK_SECRET', 'secret'],
    ['CLOUDFLARE_API_TOKEN', 'api_token'],
    ['OPENAI_ADMIN_API_KEY', 'api_key'],
    ['GITHUB_CLIENT_SECRET', 'client_secret'],
    ['github-app-client-secret', 'client_secret'],
    ['openaiAdminClientSecret', 'client_secret'],
  ]) {
    const line = name + '=' + FAKE_VALUE;
    assert.strictEqual(leakclass.classifyFinding(line, 1, line.length, 'generic-api-key').keyName, want, name);
  }
});

test('escaped quotes, URLs, query pairs and grep prefixes: the name and the shape are those of the finding', () => {
  const value = githubLike();
  const q = '\\"';
  for (const before of [
    '{' + q + 'api_key' + q + ': ' + q,
    '{' + q + 'api_key' + q + ':' + q,
    'https://host/p?api_key=',
    'https://host/p?a=1&api_key=',
    'a=1&api_key=',
    'app.env:12:API_KEY=',
  ]) {
    const line = 'log ' + before + value + (before.includes(q) ? q + '}' : '&b=2');
    const end = line.indexOf(value) + value.length;
    // gitleaks starts a generic finding at the name, a vendor rule's at the value.
    for (const start of [line.search(/api_key/i) + 1, line.indexOf(value) + 1]) {
      const c = leakclass.classifyFinding(line, start, end, 'some-rule');
      assert.deepStrictEqual([c.keyName, c.shape], ['api_key', 'ghp_'], before + ' from ' + start);
      assert.ok(!JSON.stringify(c).includes(value.slice(4, 10)));
    }
  }
});

test('a finding that starts at a value with = or : in it keeps the name and the shape of its own assignment', () => {
  const tail = crypto.randomBytes(12).toString('hex');
  for (const [value, shape] of [
    ['sk-' + 'proj-' + tail + '=' + tail, 'sk-'],
    ['AK' + 'IA' + 'A1B2C3D4E5F6G7H8' + ':' + tail, 'AKIA'],
  ]) {
    for (const [before, name] of [
      ['api_key = ', 'api_key'],
      ['log: api_key=', 'api_key'],
      ['https://host/p?api_key=', 'api_key'],
      ['note = ', null],
    ]) {
      const line = before + value;
      const starts = [before.length + 1];
      if (name) starts.push(line.indexOf(name) + 1); // gitleaks' generic rule starts at the name
      for (const start of starts) {
        const c = leakclass.classifyFinding(line, start, line.length, 'some-rule');
        assert.deepStrictEqual([c.keyName, c.shape], [name, shape], before + ' from ' + start);
      }
    }
  }
});

test('the summary order does not depend on the order of the findings', () => {
  const rows = [];
  for (const ruleId of ['a', 'ab'])
    for (const chunkId of ['b#1', 'c#1'])
      for (const keyName of [null, 'key'])
        for (const shape of ['hex32', 'uuid'])
          for (const nearMarker of [false, true]) rows.push({ ruleId, chunkId, keyName, shape, nearMarker });
  const order = (list) => {
    const sum = leakclass.createSummary();
    list.forEach((r) => sum.add(r));
    return sum.rows();
  };
  const want = order(rows);
  assert.deepStrictEqual(order(rows.slice().reverse()), want);
  assert.deepStrictEqual(
    want.map((r) => r.ruleId),
    want.map((r) => r.ruleId).sort(),
  );
});

// An index of one conversation per text, and an audit of it with a stand-in for gitleaks that is the given code: it gets
// `text` and `add(rule, from, to)`, and reports positions as gitleaks does (byte columns, one more after the first line).
async function auditWith(t, texts, code, opts) {
  const ctx = makeCtx();
  ctx.env = {};
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  const dir = path.join(ctx.home, '.claude', 'projects', '-work-fab4806');
  fs.mkdirSync(dir, { recursive: true });
  texts.forEach((text, i) =>
    fs.writeFileSync(
      path.join(dir, 'sess-' + i + '.jsonl'),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-01T10:00:00.000Z',
        cwd: '/work/proj',
        message: { role: 'user', content: text },
      }) + '\n',
    ),
  );
  assert.strictEqual((await convindex.build(ctx, { embed: false })).ok, true);
  if (opts && opts.rename) opts.rename(path.dirname(convindex.chunkPath(ctx, 'x')));
  const fake = path.join(ctx.home, 'gitleaks');
  fs.writeFileSync(
    fake,
    [
      '#!' + process.execPath,
      'const text = require("fs").readFileSync(0, "utf8");',
      'const out = [];',
      'const pos = (i) => { const l = text.slice(0, i).split("\\n");',
      '  return [l.length, Buffer.byteLength(l[l.length - 1]) + (l.length > 1 ? 1 : 0)]; };',
      'const add = (rule, from, to) => { const [a, b] = [pos(from), pos(to)];',
      '  out.push({ RuleID: rule, StartLine: a[0], StartColumn: a[1] + 1, EndLine: b[0], EndColumn: b[1] }); };',
      code,
      'process.stdout.write(JSON.stringify(out));',
      'process.exit(out.length ? 1 : 0);',
    ].join('\n'),
    { mode: 0o755 },
  );
  return convindex.auditEmbedInput(
    ctx,
    Object.assign({ layer: 'main', gitleaksBin: fake, gitleaksFindings: true }, opts && opts.audit),
  );
}

test('no gitleaks rule matches from one chunk into the next', POSIX_ONLY, async (t) => {
  // The rules of gitleaks that can cross lines: a generic assignment, curl with its header lines, a Kubernetes secret,
  // and a private key, which takes any text up to the next KEY line.
  const rules = {
    generic: /key[\s'"]{0,3}=[\s'"]{0,5}[\w-]{10,}/g,
    curl: /\bcurl\b(?:.*?|.*?(?:[\r\n]{1,2}.*?){1,5})[ \t\n\r]-H/g,
    kubernetes: /kind: secret[^]{0,200}?\bdata:[^]{0,100}?\s+[\w.-]+:/g,
    pgp: /-----BEGIN[ A-Z]{0,100}KEY(?: BLOCK)?-----[^]{64,}?KEY(?: BLOCK)?-----/g,
  };
  const code = Object.entries(rules)
    .map(([name, re]) => `for (const m of text.matchAll(${re})) add("${name}", m.index, m.index + m[0].length);`)
    .join('\n');
  const edge = (e) => ['-----', e, ' PGP PRIVATE', ' KEY BLOCK-----'].join('');
  const halves = [
    ['the last word is key =', 'wordsWithoutAnyDigits and more'],
    ['run curl example.org', '-H is a flag'],
    ['kind: secret', 'data: one two: three'],
    [
      edge('BEGIN') + ' is how it starts',
      'and, after a good many words of prose in between, it ends with ' + edge('END'),
    ],
  ];
  const r = await auditWith(t, halves.flat(), code);
  assert.deepStrictEqual(r.gitleaks.byRule, {});
  assert.strictEqual(r.gitleaks.total, 0);
  assert.deepStrictEqual(r.gitleaks.findings, []);
  // The same rules do see both halves inside one chunk, and the half key above does not hide a whole one after it.
  const whole = halves.map((h) => h.join('\n'));
  whole.unshift(halves[3][0]);
  const w = await auditWith(t, whole, code);
  assert.deepStrictEqual(w.gitleaks.byRule, { curl: 1, generic: 1, kubernetes: 1, pgp: 1 });
  assert.strictEqual(new Set(w.gitleaks.findings.map((f) => f.chunkId)).size, 4);
});

test('a finding over two lines, behind non-ASCII text, is classified from its own text', POSIX_ONLY, async (t) => {
  const uuid = crypto.randomUUID();
  const text = 'ığüşöç ığüşöç a = b, client_secret =\n"' + uuid + '" placeholder';
  // The value as the stand-in for masking misses it: the audit is told to mask nothing it does not know.
  const code =
    'for (const m of text.matchAll(/client_secret =\\n"[^"]*/g)) add("generic-api-key", m.index, m.index + m[0].length);';
  const r = await auditWith(t, ['first', text], code);
  assert.strictEqual(r.gitleaks.total, 1);
  const f = r.gitleaks.findings[0];
  assert.deepStrictEqual([f.keyName, f.nearMarker], ['client_secret', true]);
  const at = 'note\n' + text;
  const lines = at.split('\n');
  const bytes = (s) => Buffer.byteLength(s);
  const region = leakclass.findingRegion(lines, {
    StartLine: 2,
    StartColumn: bytes(lines[1].slice(0, lines[1].indexOf('client'))) + 2,
    EndLine: 3,
    EndColumn: 1 + uuid.length + 1,
  });
  const c = leakclass.classifyFinding(region.text, region.startCol, region.endCol, 'generic-api-key');
  assert.deepStrictEqual(c, { ruleId: 'generic-api-key', keyName: 'client_secret', shape: 'uuid', nearMarker: true });
});

test('a chunk whose file name is not safe to print gets an id of its own', POSIX_ONLY, async (t) => {
  const code = 'for (const m of text.matchAll(/finding/g)) add("r", m.index, m.index + m[0].length);';
  const rename = (dir) =>
    fs
      .readdirSync(dir)
      .sort()
      .forEach((f, i) =>
        fs.renameSync(path.join(dir, f), path.join(dir, ['a b', 'c d', 'file0', 'file1'][i] + '.jsonl')),
      );
  const texts = [0, 1, 2, 3].map((i) => 'one finding in text ' + i);
  for (const audit of [{}, { gitleaksBatchBytes: 1 }]) {
    const r = await auditWith(t, texts, code, { rename: rename, audit: audit });
    assert.strictEqual(r.gitleaks.total, 4);
    const ids = r.gitleaks.findings.map((f) => f.chunkId);
    assert.strictEqual(new Set(ids).size, 4, ids.join(' '));
    assert.ok(!ids.join('').includes(' '));
  }
});
