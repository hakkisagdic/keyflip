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
  'numbered arrow': { sep: '\n', pre: (i) => String(i + 2).padStart(6) + '\u2192', last: true },
  'numbered colon, END line too': { sep: '\n', pre: (i) => i + 2 + ':', last: true },
  'grep output (file:line:)': { sep: '\n', pre: (i) => 'conf/id_fake:' + (i + 2) + ':', last: true },
  'grep output (file:)': { sep: '\n', pre: () => 'conf/id_fake:', last: true },
  'commented (#)': { sep: '\n', pre: () => '# ', last: true },
  'commented (//)': { sep: '\n', pre: () => '// ', last: true },
  'commented ( * )': { sep: '\n', pre: () => ' * ', last: true },
  'diff removed (-)': { sep: '\n', pre: () => '-', last: true },
  'nested JSON escape': { sep: '\\\\\\\\n', open: '"', close: '"' },
  'newlines turned into spaces': { sep: ' ' },
  'string concatenation': { sep: '\n', pre: () => '  "', post: () => '" +' },
};

// `last`: the END line carries the same decoration as the body lines.
const endPre = (form, i) => (form.last && form.pre ? form.pre(i) : '');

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
    const t =
      (form.open || '') +
      render(form, lines) +
      form.sep +
      endPre(form, lines.length) +
      pem('END') +
      (form.close || '') +
      ' done';
    const r = secretscan.maskSecrets(t);
    for (const l of lines) assert.ok(!r.text.includes(l), 'body piece survived: ' + l.length);
    assert.ok(r.text.includes('[REDACTED:secret]'));
    assert.strictEqual(convscrub.residualCheck(t).clean, false);
    assert.strictEqual(convscrub.residualCheck(r.text).clean, true);
  });
}

const maskEmbed = (t) => secretscan.maskSecrets(t, { patterns: secretscan.EMBED_PATTERNS });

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

test('embedding input: an upper-case or mixed-case name is masked like a lower-case one', () => {
  const value = ['Fa7k', 'Qz92', 'mW4x', 'Lp'].join(''); // 14 characters, below the older rule's 16
  for (const name of ['secret', 'SECRET', 'Secret', 'DB_PASSWORD', 'API_KEY', 'TOKEN']) {
    const t = name + '=' + value;
    assert.ok(!maskEmbed(t).text.includes(value), name);
    assert.strictEqual(convscrub.residualCheck(t, { embedInput: true }).clean, false, name);
  }
});

test('body runs that share a line with other text are masked, the other text stays', () => {
  const [a, b, c] = [0, 1, 2].map(() => crypto.randomBytes(48).toString('base64'));
  const short = crypto.randomBytes(7).toString('base64');
  const tails = [
    'some words ' + [a, b, c, short].join(' ') + ' ' + pem('END'),
    'some words ' + [a, b, c].join('\n') + '\n' + pem('END'),
    'some words ' + a + '\n' + b + '\n' + c + '\n' + short + '\n' + pem('END'),
  ];
  const heads = [
    pem('BEGIN') + ' ' + [a, b, c].join(' ') + ' some words',
    pem('BEGIN') + '\n' + [a, b].join('\n') + '\n' + c + ' some words',
  ];
  for (const t of tails.concat(heads)) {
    const r = secretscan.maskSecrets(t).text;
    for (const x of [a, b, c, short]) assert.ok(!r.includes(x), 'body piece survived');
    assert.ok(r.includes('some words'));
  }
  const prose = 'a sentence that ends right before it ' + pem('END');
  assert.ok(secretscan.maskSecrets(prose).text.startsWith('a sentence that ends right before it'));
});

// ---- found by the second review ------------------------------------------------------------------

test('a header fragment inside a JSON string loses its short last line too', () => {
  const lines = bodyLines();
  const fragment = pem('BEGIN') + '\n' + lines.join('\n');
  for (const t of [
    JSON.stringify({ data: fragment }),
    JSON.stringify({ data: fragment, next: 1 }),
    `[${JSON.stringify(fragment)}]`,
  ]) {
    const r = secretscan.maskSecrets(t).text;
    for (const l of lines) assert.ok(!r.includes(l), 'body piece survived: ' + l.length);
  }
});

test('middle chunk: body lines that start with + or / count in full', () => {
  for (const lead of ['+', '++', '/', '//', '+/']) {
    const lines = [0, 1, 2].map(
      () =>
        lead +
        crypto
          .randomBytes(42)
          .toString('base64')
          .slice(0, 56 - lead.length),
    );
    assert.strictEqual(convscrub.residualCheck(lines.join('\n'), { remote: true }).clean, false, lead);
  }
});

test('a value of letters only with base64 padding is masked, a plain word is not', () => {
  const value = ['FakeQz', 'WmLpTr', 'VbNcXy', 'Kj'].join('') + '==';
  for (const t of ['key = ' + value, 'token: "' + value + '"']) {
    assert.ok(!maskEmbed(t).text.includes(value), t.slice(0, 6));
  }
  assert.strictEqual(maskEmbed('key = configurationNameForBuild').count, 0);
});

test('looksSecret still knows a complete private key', () => {
  const key = pem('BEGIN') + '\n' + bodyLines().join('\n') + '\n' + pem('END');
  assert.strictEqual(secretscan.looksSecret(key), true);
  assert.strictEqual(secretscan.looksSecret(pem('BEGIN') + '\n' + bodyLines()[0]), true);
});

test('a header on a credential line is masked with its body, not instead of it', () => {
  const lines = bodyLines().slice(0, 2);
  for (const name of ['privateKey', 'secret', 'note']) {
    const t = name + ': ' + pem('BEGIN') + '\n' + lines.join('\n');
    for (const out of [convscrub.scrubText(t).text, secretscan.redactLines(t).text]) {
      for (const l of lines) assert.ok(!out.includes(l), name + ': body line survived');
      assert.ok(out.startsWith(name + ': '));
    }
  }
});

test('file and history scanners: ordinary values after a key name are no finding', () => {
  for (const t of [
    ['token_name', 'releaseProduction2026'].join(' = '),
    'key = fontSize24px',
    'key = 1.2.3-rc1+build5',
    'key: Qwen2.5-Coder-32B-Instruct',
    'key = Config2026Production/settings.json',
    'cache key: build2026Release/out/app.min.js',
    'key = src/components/button2/index',
    'key: /opt/tools/worker12/main',
    'key=my-lib.v2.minified',
  ]) {
    assert.strictEqual(secretscan.maskSecrets(t).count, 0, t);
  }
});

test('wide assignment rule takes linear time on long values', () => {
  const long = 'key = ' + crypto.randomBytes(400000).toString('hex') + '/x';
  const many = 'key=a1'.repeat(80000);
  for (const t of [long, many]) assert.ok(bestMs(() => maskEmbed(t)) < 1500);
});

test('base64 values with + or / and dash- or dot-split random values are masked whole', () => {
  // Built from parts; none of them is a real credential.
  for (const value of [
    ['Z8+q8ZHyy', 'GEJmrcICk', 'CjwFAKE'].join(''),
    ['mTAdVMPharudh/', 'xZHkNopf', 'Qyww=='].join(''),
    ['k+T1vb', 'EHYZBs'].join(''),
    ['zTtDss-', 'vkbTNOAb.', 'Tjkb2'].join(''),
  ]) {
    for (const t of ['key = ' + value, 'creds: "' + value + '"', 'access || ' + value + '.']) {
      const r = maskEmbed(t).text;
      assert.ok(
        !r.includes(value.slice(0, 5)) && !r.includes(value.slice(-5)),
        t.slice(0, 8) + ' left part of a value',
      );
    }
  }
});

// ---- found by the third review -------------------------------------------------------------------

const json = (x) => JSON.stringify(x);
const numbered = (lines, sep) => lines.map((l, i) => String(i + 1).padStart(6) + sep + l).join('\n');
// How a key's lines can look inside one chunk; every form takes the lines and gives the text.
const MORE_FORMS = {
  'json of a string concatenation': (l) => json({ code: l.map((x) => '"' + x + '\\n"').join(' +\n  ') }),
  'json of numbered lines (tab)': (l) => json({ out: numbered(l, '\t') }),
  'json of numbered lines (arrow)': (l) => json({ out: numbered(l, '\u2192') }),
  'json twice': (l) => json({ a: json({ b: l.join('\n') }) }),
  'json twice of numbered lines': (l) => json({ a: json({ b: numbered(l, '\t') }) }),
  'array of lines': (l) => json(l),
  'array of lines, pretty': (l) => JSON.stringify({ lines: l }, null, 2),
  'json of an array of lines': (l) => json({ a: json(l) }),
  'concatenation on one line': (l) => 'const k = ' + l.map((x) => '"' + x + '\\n"').join(' + ') + ';',
  'escaped slashes': (l) => json({ key: l.join('\n') }).replace(/\//g, '\\/'),
  'xml element': (l) => '<key>' + l.join('\n') + '</key>',
  'indented with tabs, escaped': (l) => json({ y: l.map((x) => '\t\t' + x).join('\n') }),
};
const survivors = (out, lines) => {
  const flat = out.replace(/\\+\//g, '/');
  return lines.filter((l) => flat.includes(l.replace(/=+$/, ''))).map((l) => l.length);
};

test('half keys in JSON, array and joined forms lose every body line', () => {
  for (let round = 0; round < 5; round++) {
    const lines = bodyLines();
    for (const [name, form] of Object.entries(MORE_FORMS)) {
      const head = form([pem('BEGIN')].concat(lines));
      const tail = form(lines.concat([pem('END')]));
      assert.deepStrictEqual(survivors(secretscan.maskSecrets(head).text, lines), [], name + ': BEGIN only');
      assert.deepStrictEqual(survivors(secretscan.maskSecrets(tail).text, lines), [], name + ': END only');
    }
  }
});

test('middle chunk: three body lines inside JSON, array and joined forms are refused for a remote endpoint', () => {
  const lines = [0, 1, 2].map(() => crypto.randomBytes(48).toString('base64'));
  for (const [name, form] of Object.entries(MORE_FORMS)) {
    assert.strictEqual(convscrub.residualCheck(form(lines), { remote: true }).clean, false, name);
    assert.strictEqual(
      convscrub.residualCheck('x' + form(lines.slice(0, 2)), { remote: true }).byCategory['base64-body'],
      undefined,
    );
  }
  // Local behaviour is unchanged.
  assert.strictEqual(convscrub.residualCheck(lines.join('\n'), {}).byCategory['base64-body'], undefined);
});

test('embedding input: file-like, dash-split and UUID values after a key name are masked', () => {
  for (const value of [
    ['k3jx9q', 'wz7bt2', 'mfake4.js'].join(''),
    ['q7xk2', 'm9wz4', 'bt3fk', 'j8rv1'].join('-'),
    crypto.randomUUID(),
  ]) {
    for (const t of [
      'key = ' + value,
      'access, ' + value,
      'key :::= ' + value,
      json({ a: json({ api_key: value }) }),
    ]) {
      assert.ok(!maskEmbed(t).text.includes(value), t.slice(0, 8));
    }
  }
});
