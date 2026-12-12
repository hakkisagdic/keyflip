// FAB-4806 round 2: split PEM bodies in every form transcripts and tool output write them, linear time, the
// middle-chunk rule of residualCheck, and ordinary values that the wide assignment rule must leave alone.
// Body lines are random at run time (nothing here looks like a credential).
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import * as secretscan from '../src/secretscan.js';
import * as convscrub from '../src/convscrub.js';

const pem = (edge) => ['-----', edge, ' RSA PRIVATE', ' KEY-----'].join('');
const bodyLines = () => {
  const lines = [];
  for (let i = 0; i < 10; i++) lines.push(crypto.randomBytes(48).toString('base64'));
  lines.push(crypto.randomBytes(7).toString('base64')); // short last line, under 16 characters
  return lines;
};

// Each form: how one body line is decorated (i is its index) and what joins the lines.
const FORMS = {
  'real newlines': { sep: '\n' },
  'escaped \\n': { sep: '\\n', open: '"', close: '"' },
  'escaped \\r\\n': { sep: '\\r\\n', open: '"', close: '"' },
  'double-escaped \\\\n': { sep: '\\\\n', open: '"', close: '"' },
  'real CRLF': { sep: '\r\n' },
  'indented (YAML block)': { sep: '\n', pre: () => '    ' },
  'quoted (> )': { sep: '\n', pre: () => '> ' },
  'diff added (+)': { sep: '\n', pre: () => '+' },
  'diff context (space)': { sep: '\n', pre: () => ' ' },
  'numbered tab': { sep: '\n', pre: (i) => String(i + 2).padStart(6) + '\t' },
  'numbered colon': { sep: '\n', pre: (i) => i + 2 + ': ' },
  'numbered pipe': { sep: '\n', pre: (i) => i + 2 + '|' },
  'string concatenation': { sep: '\n', pre: () => '  "', post: () => '" +' },
};

function render(form, lines) {
  const decorated = lines.map((l, i) => (form.pre ? form.pre(i) : '') + l + (form.post ? form.post(i) : ''));
  return decorated.join(form.sep);
}

for (const [name, form] of Object.entries(FORMS)) {
  test('header-only chunk is masked, no body piece survives: ' + name, () => {
    const lines = bodyLines();
    const t = (form.open || '') + 'log: ' + pem('BEGIN') + form.sep + render(form, lines) + (form.close || '');
    const r = secretscan.maskSecrets(t);
    for (const l of lines) assert.ok(!r.text.includes(l), 'body piece survived: ' + l.length);
    assert.ok(r.text.includes('[REDACTED:secret]'));
    assert.ok(secretscan.scanText(t).length > 0, 'scanText sees the fragment');
    assert.deepStrictEqual(secretscan.scanText(r.text), []);
    assert.strictEqual(convscrub.residualCheck(r.text).clean, true);
  });

  test('tail-only chunk is masked, no body piece survives: ' + name, () => {
    const lines = bodyLines();
    const t = (form.open || '') + render(form, lines) + form.sep + pem('END') + (form.close || '') + ' done';
    const r = secretscan.maskSecrets(t);
    for (const l of lines) assert.ok(!r.text.includes(l), 'body piece survived: ' + l.length);
    assert.ok(r.text.includes('[REDACTED:secret]'));
    assert.strictEqual(convscrub.residualCheck(t).clean, false);
    assert.strictEqual(convscrub.residualCheck(r.text).clean, true);
  });
}

test('prose after a header, and prose before an END line, stay', () => {
  const body = crypto.randomBytes(48).toString('base64');
  const a = secretscan.maskSecrets(pem('BEGIN') + '\n' + body + '\nthen prose here');
  assert.strictEqual(a.text, '[REDACTED:secret]\nthen prose here');
  const b = secretscan.maskSecrets('some prose here\n' + body + '\n' + pem('END'));
  assert.strictEqual(b.text, 'some prose here\n[REDACTED:secret]');
});

function base64Text(bytes, withEdges) {
  const parts = [];
  let size = 0;
  while (size < bytes) {
    const l = crypto.randomBytes(48).toString('base64');
    parts.push(l);
    size += l.length + 1;
  }
  return (withEdges ? pem('BEGIN') + '\n' : '') + parts.join('\n') + (withEdges ? '\n' + pem('END') : '');
}

function bestMs(fn) {
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    // CPU time of this process, so a loaded machine does not count against the bound
    const t0 = process.cpuUsage();
    fn();
    const d = process.cpuUsage(t0);
    best = Math.min(best, (d.user + d.system) / 1000);
  }
  return best;
}

test('base64 lines take linear time: 0.5 MB under 500 ms, 1 MB at most 4 times 0.5 MB', () => {
  const half = base64Text(500000, false);
  const full = base64Text(1000000, false);
  const run = (t) => () => {
    secretscan.maskSecrets(t);
    secretscan.scanText(t);
    secretscan.redactShapes(t);
    secretscan.redactLines(t);
    convscrub.residualCheck(t, { remote: true });
  };
  const t05 = bestMs(run(half));
  const t10 = bestMs(run(full));
  assert.ok(t05 < 500, '0.5 MB took ' + t05.toFixed(0) + ' ms');
  assert.ok(t10 <= 4 * t05 + 25, '1 MB took ' + t10.toFixed(0) + ' ms against ' + t05.toFixed(0) + ' ms for 0.5 MB');
});

test('base64 lines that end in an END line, or follow a header, take linear time too', () => {
  const tail = base64Text(500000, false) + '\n' + pem('END');
  const head = pem('BEGIN') + '\n' + base64Text(500000, false);
  for (const t of [tail, head]) {
    const ms = bestMs(() => secretscan.maskSecrets(t));
    assert.ok(ms < 500, 'took ' + ms.toFixed(0) + ' ms');
  }
  // many headers with no body must not multiply the work
  const many = (pem('BEGIN') + '\n').repeat(20000);
  assert.ok(bestMs(() => secretscan.maskSecrets(many)) < 1500);
  const manyEnds = (crypto.randomBytes(48).toString('base64') + '\n' + pem('END') + '\n').repeat(5000);
  assert.ok(bestMs(() => secretscan.maskSecrets(manyEnds)) < 1500);
});

test('middle chunk: 3 or more base64 body lines are not clean for a remote endpoint only', () => {
  const lines = [0, 1, 2].map(() => crypto.randomBytes(48).toString('base64'));
  for (const [name, form] of Object.entries(FORMS)) {
    const t = 'chunk ' + form.sep + render(form, lines);
    const remote = convscrub.residualCheck(t, { remote: true });
    assert.strictEqual(remote.clean, false, name);
    assert.strictEqual(remote.byCategory['base64-body'], 1, name);
    assert.strictEqual(convscrub.residualCheck(t).clean, true, name + ' (local)');
    assert.strictEqual(convscrub.residualCheck(t, { remote: false }).clean, true, name + ' (local)');
    // not masked
    assert.strictEqual(secretscan.maskSecrets(t).count, 0, name);
  }
  const two = lines.slice(0, 2).join('\n');
  assert.strictEqual(convscrub.residualCheck(two, { remote: true }).clean, true);
  const split = [lines[0], lines[1], 'prose line here', lines[2]].join('\n');
  assert.strictEqual(convscrub.residualCheck(split, { remote: true }).clean, true);
  const odd = [0, 1, 2].map(() => crypto.randomBytes(30).toString('base64')); // 40 characters
  assert.strictEqual(convscrub.residualCheck(odd.join('\n'), { remote: true }).clean, true);
});

test('ordinary values are not flagged by the wide assignment rule', () => {
  const ordinary = [
    'model: claude-sonnet-5-5',
    'key: gpt-4o-mini-2024-07-18',
    '"model": "claude-opus-4-1-20250805"',
    'model = gemini-2.5-flash-lite',
    'token: v1.2.3',
    'version: 1.14.2-beta.3',
    'key = src/convindex.js',
    'key: ./lib/secretscan.test.js',
    'secret: 248c71a',
    'commit key: 248c71a1b2c3',
    'key: text-gray-500',
    'className: btn-primary-lg-2',
    'apiKey: process.env.API_KEY',
    'api_key = os.environ.get',
    'access: read-write-all',
    'auth: oauth2-bearer',
    'key: en-US',
    'token_type: bearer',
    'keyboard: layout-us-intl',
    'key: package-lock.json',
    'password: correcthorsebatterystaple',
  ];
  for (const line of ordinary) {
    assert.deepStrictEqual(secretscan.scanLabeled(line), [], line);
    assert.strictEqual(secretscan.maskSecrets(line).count, 0, line);
  }
});
