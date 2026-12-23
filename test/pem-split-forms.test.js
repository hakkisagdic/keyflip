// FAB-4806 round 2: split PEM bodies in every form transcripts and tool output write them, linear time, the
// middle-chunk rule of residualCheck, and ordinary values that the wide assignment rule must leave alone.
// Body lines are random at run time (nothing here looks like a credential).
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import * as secretscan from '../src/secretscan.js';
import * as convscrub from '../src/convscrub.js';
import * as convindex from '../src/convindex.js';
import { randomAlnum } from './fake-secret.js';
import { slow } from './helpers.js';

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
  assert.ok(t05 < 500 * slow(), '0.5 MB took ' + t05.toFixed(0) + ' ms');
  assert.ok(t10 <= 4 * t05 + 25, '1 MB took ' + t10.toFixed(0) + ' ms against ' + t05.toFixed(0) + ' ms for 0.5 MB');
});

test('base64 lines that end in an END line, or follow a header, take linear time too', () => {
  const tail = base64Text(500000, false) + '\n' + pem('END');
  const head = pem('BEGIN') + '\n' + base64Text(500000, false);
  for (const t of [tail, head]) {
    const ms = bestMs(() => secretscan.maskSecrets(t));
    assert.ok(ms < 500 * slow(), 'took ' + ms.toFixed(0) + ' ms');
  }
  // many headers with no body must not multiply the work
  const many = (pem('BEGIN') + '\n').repeat(20000);
  assert.ok(bestMs(() => secretscan.maskSecrets(many)) < 1500 * slow());
  const manyEnds = (crypto.randomBytes(48).toString('base64') + '\n' + pem('END') + '\n').repeat(5000);
  assert.ok(bestMs(() => secretscan.maskSecrets(manyEnds)) < 1500 * slow());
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
  for (const t of [long, many]) assert.ok(bestMs(() => maskEmbed(t)) < 1500 * slow());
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
  // The rule, like gitleaks, starts at an entropy of 3.5; about one UUID in 23 is below it.
  let uuid;
  do uuid = crypto.randomUUID();
  while (secretscan.shannonEntropy(uuid) < 3.5);
  for (const value of [
    ['k3jx9q', 'wz7bt2', 'mfake4.js'].join(''),
    ['q7xk2', 'm9wz4', 'bt3fk', 'j8rv1'].join('-'),
    uuid,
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

// ---- third review: the four cases the base commit fixed, now held by a test -----------------------

test('BEGIN line plus a first body line cut to 4..15 characters loses the piece', () => {
  for (let round = 0; round < 8; round++) {
    const line = crypto.randomBytes(48).toString('base64'); // 64 characters, a real first body line
    for (let cut = 4; cut <= 15; cut++) {
      const piece = line.slice(0, cut);
      if (secretscan.SECRET_MARKER.includes(piece)) continue; // never mask the marker itself
      for (const pre of ['', 'log: ', 'some words before\n']) {
        const t = pre + pem('BEGIN') + '\n' + piece;
        const r = secretscan.maskSecrets(t).text;
        assert.ok(!r.includes(piece), 'piece survived: cut=' + cut + ' pre=' + JSON.stringify(pre));
      }
    }
  }
});

test('END only: a JSON array whose first entry is a shortened body line loses that entry', () => {
  for (let round = 0; round < 8; round++) {
    const line = crypto.randomBytes(57).toString('base64'); // 76 characters
    for (let cut = 4; cut <= 15; cut++) {
      const piece = line.slice(0, cut);
      if (secretscan.SECRET_MARKER.includes(piece)) continue;
      const rest = [crypto.randomBytes(48).toString('base64'), crypto.randomBytes(48).toString('base64')];
      const t = JSON.stringify([piece].concat(rest, [pem('END')]));
      const r = secretscan.maskSecrets(t).text;
      assert.ok(!r.includes(piece), 'array entry survived: cut=' + cut);
      assert.ok(r.includes(secretscan.SECRET_MARKER), 'the chunk is masked');
    }
  }
});

test('three 76-character body lines with a diff + are not clean for a remote endpoint', () => {
  for (let round = 0; round < 5; round++) {
    const lines = [0, 1, 2].map(() => crypto.randomBytes(57).toString('base64'));
    const t = 'chunk\n' + lines.map((l) => '+' + l).join('\n');
    const remote = convscrub.residualCheck(t, { remote: true });
    assert.strictEqual(remote.clean, false);
    assert.strictEqual(remote.byCategory['base64-body'], 1);
  }
});

test('a BEGIN line, then 40, 400 and 40,000 # marks, then a body line masks within 1.5 s', () => {
  const body = crypto.randomBytes(48).toString('base64');
  for (const n of [40, 400, 40000]) {
    const t = pem('BEGIN') + '\n' + '#'.repeat(n) + '\n' + body;
    const ms = bestMs(() => secretscan.maskSecrets(t));
    assert.ok(ms < 1500, n + ' # marks took ' + ms.toFixed(0) + ' ms');
  }
});

// ---- a key cut at any point ----------------------------------------------------------------------

test('a key cut at any point: no clean chunk keeps a run of 8 or more body characters', () => {
  const H = (e, k) => '-----' + e + ' ' + k + 'PRIVATE' + ' KEY-----';
  const J = JSON.stringify;
  const num = (l, sep) => l.map((v, i) => String(i + 1).padStart(6) + sep + v).join('\n');
  const F = {
    plain: (l) => l.join('\n'),
    crlf: (l) => l.join('\r\n'),
    json: (l) => J({ k: l.join('\n'), z: 1 }),
    json2: (l) => J({ a: J({ b: l.join('\n') }) }),
    num: (l) => num(l, '\t'),
    numArrow: (l) => num(l, '\u2192'),
    numColon: (l) => l.map((v, i) => i + 1 + ':' + v).join('\n'),
    jsonNum: (l) => J({ out: num(l, '\t') }),
    json2Num: (l) => J({ a: J({ out: num(l, '\t') }) }),
    jsonArrow: (l) => J({ out: num(l, '\u2192') }),
    indent: (l) => l.map((v) => '    ' + v).join('\n'),
    tabs: (l) => l.map((v) => '\t\t' + v).join('\n'),
    quote: (l) => l.map((v) => '> ' + v).join('\n'),
    plus: (l) => l.map((v) => '+' + v).join('\n'),
    minus: (l) => l.map((v) => '-' + v).join('\n'),
    plusInd: (l) => l.map((v) => '+    ' + v).join('\n'),
    hash: (l) => l.map((v) => '# ' + v).join('\n'),
    slashes: (l) => l.map((v) => '// ' + v).join('\n'),
    star: (l) => l.map((v) => ' * ' + v).join('\n'),
    grep: (l) => l.map((v, i) => 'conf/a.pem:' + (i + 1) + ':' + v).join('\n'),
    concat: (l) => l.map((v) => '"' + v + '\\n"').join(' +\n  '),
    concat1: (l) => l.map((v) => "'" + v + "\\n'").join(' + '),
    jconcat: (l) => J({ c: l.map((v) => '"' + v + '\\n"').join(' +\n  ') }),
    arr: (l) => J(l),
    arrPretty: (l) => J(l, null, 2),
    jarr: (l) => J({ a: J(l) }),
    space: (l) => l.join(' '),
    php: (l) => J({ k: l.join('\n') }).replace(/\//g, '\\/'),
    xml: (l) => '<k>' + l.join('\n') + '</k>',
    yaml: (l) => 'key: |\n' + l.map((v) => '  ' + v).join('\n'),
    env: (l) => 'PRIVATE_PEM="' + l.join('\\n') + '"',
    jplus: (l) => J({ d: l.map((v) => '+' + v).join('\n') }),
    blank: (l) => l.join('\n\n'),
  };
  const kinds = ['', 'RSA ', 'EC ', 'OPENSSH ', 'ENCRYPTED '];
  const names = Object.keys(F);
  const MIN = 8;
  const leaks = [];
  const N = 600;
  const started = process.cpuUsage();
  for (let i = 0; i < N; i++) {
    const w = [64, 64, 70, 76][i % 4];
    const body = crypto
      .randomBytes([48, 120, 600, 1200][crypto.randomInt(4)] + crypto.randomInt(60))
      .toString('base64');
    const lines = body.match(new RegExp('.{1,' + w + '}', 'g'));
    const k = kinds[crypto.randomInt(kinds.length)];
    const name = names[i % names.length];
    const pre = ['', 'some words before\n', 'run: cat key.pem\nResult: '][crypto.randomInt(3)];
    const post = ['', '\nthen the next step runs fine.\n', ' and more text'][crypto.randomInt(3)];
    const t = pre + F[name]([H('BEGIN', k)].concat(lines, [H('END', k)])) + post;
    const size = 350 + crypto.randomInt(1500);
    let at = crypto.randomInt(Math.min(size, t.length)) + 1;
    const cuts = [0, at];
    while (at < t.length) {
      at += size;
      cuts.push(Math.min(at, t.length));
    }
    for (let c = 0; c + 1 < cuts.length; c++) {
      const part = t.slice(cuts[c], cuts[c + 1]);
      if (!part) continue;
      const o = convindex.embedInput(part, { remote: true }, { embedMaskPii: 'off' });
      if (!o.clean) continue;
      const flat = o.text.replace(/\\+\//g, '/');
      let worst = 0;
      for (const l of lines) {
        for (let q = 0; q + MIN <= l.length; q++) {
          if (!flat.includes(l.slice(q, q + MIN))) continue;
          let n = MIN;
          while (q + n < l.length && flat.includes(l.slice(q, q + n + 1))) n++;
          worst = Math.max(worst, n);
          q += n;
        }
      }
      if (worst) {
        leaks.push({ form: name, cut: c, of: cuts.length - 1, len: part.length, worst: worst });
      }
    }
  }
  const d = process.cpuUsage(started);
  const secs = (d.user + d.system) / 1e6;
  assert.strictEqual(leaks.length, 0, 'leaky chunks: ' + JSON.stringify(leaks.slice(0, 5)));
  assert.ok(secs < 5, N + ' keys took ' + secs.toFixed(2) + ' s');
});

// ---- found by the fourth review ------------------------------------------------------------------

const MARK = secretscan.SECRET_MARKER;
const shortPiece = () =>
  crypto
    .randomBytes(48)
    .toString('base64')
    .slice(0, 4 + crypto.randomInt(12));
const manyLines = () =>
  crypto
    .randomBytes(400)
    .toString('base64')
    .match(/.{1,64}/g) || [];

test('a BEGIN line plus a short first body line and a newline loses the piece, plain and in JSON', () => {
  for (let i = 0; i < 200; i++) {
    const p = shortPiece();
    const head = pem('BEGIN');
    const cases = [
      [head + '\n' + p + '\n', MARK + '\n'],
      [head + '\r\n' + p + '\r\n', MARK + '\r\n'],
      [head + '\n' + p + '\nthen prose here', MARK + '\nthen prose here'],
      [json({ k: head + '\n' + p }), json({ k: MARK })],
      [json({ k: head + '\n' + p + '\n' }), json({ k: MARK + '\n' })],
      [json({ k: head + '\n' + p, next: 1 }), json({ k: MARK, next: 1 })],
      [json([head, p]), '["' + MARK + '"]'],
      [json({ a: json({ k: head + '\n' + p }) }), json({ a: json({ k: MARK }) })],
    ];
    for (const [t, want] of cases) {
      assert.strictEqual(secretscan.maskSecrets(t).text, want);
      assert.strictEqual(maskEmbed(t).text, want);
    }
  }
});

test('a short first body line does not stop the walk: the full lines after it are masked too', () => {
  const lines = manyLines();
  const t = pem('BEGIN') + '\n' + shortPiece() + '\n' + lines.join('\n') + '\nthen prose here';
  assert.strictEqual(secretscan.maskSecrets(t).text, MARK + '\nthen prose here');
});

test('an END line whose only body piece is a short JSON array entry loses the piece', () => {
  for (let i = 0; i < 200; i++) {
    const out = secretscan.maskSecrets(json([shortPiece(), pem('END')])).text;
    assert.strictEqual(out, '["' + MARK + '"]');
  }
});

test('a header line keeps what follows it when that is no body: an object key, prose, a list at a chunk start', () => {
  const t = json({ a: pem('BEGIN'), name: 'x y', port: 1 });
  assert.strictEqual(secretscan.maskSecrets(t).text, json({ a: MARK, name: 'x y', port: 1 }));
  // Dashes at a chunk's edge are the rest of a header line only when a real body line stands next to them.
  for (const s of ['- item\n- other\n', '---\nname: demo\n---\n', '-----\nSummary\n', '["word", "other"]\n-']) {
    assert.strictEqual(maskEmbed(s).text, s);
  }
});

test('body lines joined by an escaped carriage return alone are masked, and refused as a middle chunk', () => {
  for (let i = 0; i < 200; i++) {
    const lines = manyLines();
    const wraps = [(s) => json({ k: s }), (s) => json({ a: json({ k: s }) })];
    for (const wrap of wraps) {
      const head = wrap([pem('BEGIN')].concat(lines).join('\r'));
      const tail = wrap(lines.concat([pem('END')]).join('\r'));
      const middle = wrap(lines.join('\r'));
      assert.strictEqual(secretscan.maskSecrets(head).text, wrap(MARK));
      assert.deepStrictEqual(survivors(secretscan.maskSecrets(tail).text, lines), []);
      assert.strictEqual(convscrub.residualCheck(middle, { remote: true }).clean, false);
    }
  }
});

test('many escaped carriage returns and short lines after headers take linear time', () => {
  const piece = crypto.randomBytes(48).toString('base64');
  const inputs = [
    pem('BEGIN') + (piece + '\\r').repeat(8000) + pem('END').slice(0, 9),
    (piece + '\\r').repeat(8000) + pem('END'),
    (pem('BEGIN') + '\nabcd\n').repeat(12000),
    '\\r'.repeat(250000) + pem('END'),
    'sk-proj-'.repeat(64000),
  ];
  for (const t of inputs) {
    const ms = bestMs(() => {
      secretscan.maskSecrets(t);
      secretscan.hasBase64BodyRun(t);
    });
    assert.ok(ms < 1500, t.length + ' characters took ' + ms.toFixed(0) + ' ms');
  }
});

// ---- a header cut behind its line's own dash (reading of e0ac3c9) ---------------------------------

test('an END header cut at any point behind a dash of the line itself leaves no body line', () => {
  const left = [];
  for (const kind of ['', 'RSA ', 'OPENSSH '])
    for (const pre of [() => '', () => '-', () => '- ', (i) => i + 11 + '-', () => '+'])
      for (const count of [1, 2, 3]) {
        const lines = Array.from({ length: count }, () => crypto.randomBytes(48).toString('base64'));
        const end = ['-----END ', kind, 'PRIVATE', ' KEY-----'].join('');
        for (let cut = 1; cut < end.length; cut++) {
          const t = 'note\n' + lines.map((l, i) => pre(i) + l).join('\n') + '\n' + pre(count) + end.slice(0, cut);
          const r = maskEmbed(t).text;
          if (lines.some((l) => r.includes(l.slice(0, 16)) || r.includes(l.slice(-16))))
            left.push([JSON.stringify(pre(0)), kind + count, cut].join(' '));
        }
      }
  assert.deepStrictEqual(left, []);
});

test('a BEGIN header cut at any point leaves no body line when the lines after it start with a dash', () => {
  const left = [];
  for (const kind of ['', 'RSA ', 'OPENSSH '])
    for (const sep of ['\n-', '\n- ', '\n']) {
      const lines = [0, 1].map(() => crypto.randomBytes(48).toString('base64'));
      const begin = ['-----BEGIN ', kind, 'PRIVATE', ' KEY-----'].join('');
      for (let cut = 1; cut < begin.length; cut++) {
        const r = maskEmbed(begin.slice(cut) + sep + lines.join(sep)).text;
        if (lines.some((l) => r.includes(l.slice(0, 16)))) left.push([JSON.stringify(sep), kind, cut].join(' '));
      }
    }
  assert.deepStrictEqual(left, []);
});

test('a rule of dashes is no cut header: the line next to it stays', () => {
  for (const t of ['Summary\n----------', 'a b\n------\nSummary', '----------\nSummary', '| a | b |\n|---|---|'])
    assert.strictEqual(maskEmbed(t).text, t);
});

// ---- found by the seventh reading -----------------------------------------------------------------

// A full body line with a digit and both cases in it: a line of letters only (about one in 600,000) is no value for the
// assignment rule, as in gitleaks.
const b64Line = () => {
  for (;;) {
    const l = crypto.randomBytes(48).toString('base64');
    if ([/[a-z]/, /[A-Z]/, /[0-9]/].every((re) => re.test(l))) return l;
  }
};

test('an encrypted key cut after its body keeps no body line, however its lines are decorated', () => {
  const each = (f) => (l) => l.map(f).join('\n');
  const forms = {
    plain: each((x) => x),
    'diff +': each((x) => '+' + x),
    'diff -': each((x) => '-' + x),
    'quote >': each((x) => '> ' + x),
    'comment #': each((x) => '# ' + x),
    'comment //': each((x) => '// ' + x),
    'numbered tab': each((x, i) => i + 1 + '\t' + x),
    'numbered colon': each((x, i) => i + 1 + ':' + x),
    'grep file:line:': each((x, i) => 'conf/a.pem:' + (i + 1) + ':' + x),
    'grep file:': each((x) => 'conf/a.pem:' + x),
    'grep file:, indented': each((x) => 'a.yaml:    ' + x),
    concatenation: (l) => l.map((x) => '"' + x + '\\n"').join(' +\n  '),
    'array of lines': (l) => json(l),
    'array of lines, pretty': (l) => JSON.stringify(l, null, 2),
    'json of an array': (l) => json({ a: json(l) }),
    'array of grep lines': (l) => json(l.map((x, i) => 'conf/a.pem:' + (i + 1) + ':' + x)),
    'json of diff lines': (l) => json({ d: l.map((x) => '+' + x).join('\n') }),
  };
  const iv = crypto.randomBytes(16).toString('hex').toUpperCase();
  for (const [name, form] of Object.entries(forms)) {
    const lines = [b64Line(), b64Line(), crypto.randomBytes(7).toString('base64')];
    const t = form([pem('BEGIN'), 'Proc-Type: 4,ENCRYPTED', 'DEK-Info: AES-128-CBC,' + iv, ''].concat(lines));
    assert.deepStrictEqual(survivors(secretscan.maskSecrets(t).text, lines), [], name);
  }
});

test('fields and settings next to a split header stay, and JSON stays valid', () => {
  const body = b64Line();
  const sha = crypto.randomBytes(32).toString('hex');
  const B = pem('BEGIN');
  const E = pem('END');
  const objects = [
    [
      { k: B + '\n' + body, next: 1 },
      { k: MARK, next: 1 },
    ],
    [
      { k: B + '\n' + body, user: 'alice', z: 2 },
      { k: MARK, user: 'alice', z: 2 },
    ],
    [
      { k: B + '\n' + body, sha256: sha },
      { k: MARK, sha256: sha },
    ],
    [
      { a: B, id: 'abcdefghijklmnop', user: 'alice' },
      { a: MARK, id: 'abcdefghijklmnop', user: 'alice' },
    ],
    [
      { k: body + '\n' + E, u: 1 },
      { k: MARK, u: 1 },
    ],
    [
      { id: 'abcdefghijklmnop', a: E },
      { id: 'abcdefghijklmnop', a: MARK },
    ],
    [
      { user: 'alice', port: 8080, k: body + '\n' + E, u: 1 },
      { user: 'alice', port: 8080, k: MARK, u: 1 },
    ],
  ];
  for (const [from, want] of objects) {
    assert.strictEqual(secretscan.maskSecrets(json(from)).text, json(want));
    assert.strictEqual(secretscan.maskSecrets(json({ a: json(from) })).text, json({ a: json(want) }));
    assert.strictEqual(
      secretscan.maskSecrets(JSON.stringify(from, null, 2)).text,
      JSON.stringify(want, null, 2),
      'pretty',
    );
  }
  for (const rest of [
    'path: /usr/local/bin/node\nname: x',
    'port:8080\nhost:abc\n',
    'server.port: 8080',
    'ipv4: none',
  ]) {
    assert.strictEqual(secretscan.maskSecrets(B + '\n' + rest).text, MARK + '\n' + rest);
    assert.strictEqual(secretscan.maskSecrets(B + '\n' + body + '\n' + rest).text, MARK + '\n' + rest);
  }
  const before = 'name: demo\nid:abcdefgh\n';
  assert.strictEqual(secretscan.maskSecrets(before + body + '\n' + E).text, before + MARK);
});

test('a key whose lines are the fields of an object loses them all, the short last one too', () => {
  const lines = [b64Line(), b64Line(), shortPiece()];
  const fields = (l) => Object.fromEntries(l.map((x, i) => ['l' + i, x]));
  for (const all of [[pem('BEGIN')].concat(lines), lines.concat([pem('END')])]) {
    for (const t of [json(fields(all)), JSON.stringify(fields(all), null, 2), json({ a: json(fields(all)) })]) {
      assert.deepStrictEqual(survivors(secretscan.maskSecrets(t).text, lines), []);
    }
  }
  // A chunk that starts inside the name of the first field, or inside its value.
  for (const all of [
    json(fields(lines.concat([pem('END')]))),
    JSON.stringify(fields(lines.concat([pem('END')])), null, 2),
  ])
    for (let cut = 1; cut < 50; cut++) {
      const rest = all.slice(cut);
      const first = rest
        .slice(0, rest.indexOf(lines[0].slice(-12)) + 12)
        .slice(-64)
        .replace(/^[^]*"/, '');
      const left = survivors(secretscan.maskSecrets(rest).text, [first, lines[1], lines[2]]);
      assert.deepStrictEqual(left, [], 'cut ' + cut);
    }
});

test('a path after a split header stays whole', () => {
  const t = pem('BEGIN') + '\nconf/a.pem is the file';
  assert.strictEqual(secretscan.maskSecrets(t).text, MARK + '\nconf/a.pem is the file');
});

test('grep output without line numbers: short pieces of the same file as the header are masked', () => {
  for (const pre of ['conf/a.pem:', 'id_fake:', 'a.yaml:    ']) {
    const short = shortPiece();
    const line = b64Line();
    const head = [pem('BEGIN'), short].map((x) => pre + x).join('\n');
    const tail = [line, short, pem('END')].map((x) => pre + x).join('\n');
    assert.deepStrictEqual(survivors(secretscan.maskSecrets(head).text, [short]), [], pre);
    assert.deepStrictEqual(survivors(secretscan.maskSecrets(tail).text, [line, short]), [], pre);
  }
});

test('ordinary text above a few dashes at the end of a chunk stays', () => {
  const texts = [
    'Summary\n---',
    'Summary\n-----',
    '# Title\n---',
    'foo-',
    'path/to/file-',
    'see ticket FAB-4806-',
    'see ticket FAB-4806\n---',
    'result abc123-',
    'word\nother\n-',
    'const myFunc\n- ',
    'configurationNameForBuild\n---',
    'commit ' + crypto.randomBytes(20).toString('hex') + '\n---',
    crypto.randomBytes(32).toString('hex') + '\n---',
  ];
  for (const t of texts) assert.strictEqual(maskEmbed(t).text, t);
});

test('a body above a few dashes at the end of a chunk is masked, its short last line too', () => {
  for (let i = 0; i < 50; i++) {
    const line = b64Line();
    let last;
    // Ten letters of one case could be a word, so the rule does not take them for body.
    do last = crypto.randomBytes(7).toString('base64');
    while ([/[a-z]/, /[A-Z]/, /[0-9+/]/].filter((re) => re.test(last)).length < 2);
    for (const dashes of ['-', '--', '---', '----', '-----']) {
      for (const lines of [[line], [line, last], [last], [line.slice(0, 5), b64Line(), last]]) {
        const t = lines.join('\n') + '\n' + dashes;
        assert.deepStrictEqual(survivors(maskEmbed(t).text, lines), [], lines.length + dashes);
      }
      assert.deepStrictEqual(survivors(maskEmbed('log: ' + line + ' ' + last + ' ' + dashes).text, [line]), []);
    }
  }
});

test('words and short lines above the body of an END line stay', () => {
  const E = pem('END');
  const body = b64Line();
  for (const [t, want] of [
    ['2026 saw ' + E, '2026 saw ' + MARK],
    ['myFunc in ' + E, 'myFunc in ' + MARK],
    ['2026 saw\n' + E, '2026 saw\n' + MARK],
    ['list\nalpha\nbeta\n' + body + '\n' + E, 'list\nalpha\nbeta\n' + MARK],
    ['list\nalpha\nbeta\n' + E, 'list\nalpha\n' + MARK],
  ]) {
    assert.strictEqual(secretscan.maskSecrets(t).text, want);
  }
});

test('many file prefixes, quotes and short lines around headers take linear time', () => {
  const E = pem('END');
  const inputs = [
    pem('BEGIN') + '\n' + 'a'.repeat(200000) + ':',
    ('conf/a.pem:' + E + '\n').repeat(8000),
    ('a:'.repeat(100) + '\n').repeat(2500) + E,
    'ab '.repeat(160000) + E,
    'ab\n'.repeat(160000) + '---',
    ('f:' + b64Line() + '\n').repeat(7000) + '--',
  ];
  for (const t of inputs) {
    const ms = bestMs(() => {
      maskEmbed(t);
      secretscan.hasBase64BodyRun(t);
    });
    assert.ok(ms < 1500, t.length + ' characters took ' + ms.toFixed(0) + ' ms');
  }
});

// ---- grep -n, -A and -B around a cut header --------------------------------------------------------

// The line prefixes grep writes. `at`: the line holds the match, so its separator is `:` also when the others have `-`.
const GREP_FORMS = {
  'N:': (n) => n + ':',
  'N-': (n) => n + '-',
  'file:N:': (n) => 'conf/a.pem:' + n + ':',
  'file-N-': (n) => 'conf/a.pem-' + n + '-',
  'file:N-': (n) => 'conf/a.pem:' + n + '-',
  'file-': () => 'conf/a.pem-',
  'file-N-, name with dashes and digits': (n) => '01-my-cert-2.pem-' + n + '-',
  'N-, the header line N:': (n, at) => n + (at ? ':' : '-'),
  'file-N-, the header line file:N:': (n, at) => 'conf/a.pem' + (at ? ':' + n + ':' : '-' + n + '-'),
  'file-, the header line file:': (n, at) => 'conf/a.pem' + (at ? ':' : '-'),
};
// Ten characters and two more of padding, of at least two kinds: one kind alone could be a word.
const paddedLine = () => {
  for (;;) {
    const l = crypto.randomBytes(7).toString('base64');
    if ([/[a-z]/, /[A-Z]/, /[0-9+/]/].filter((re) => re.test(l)).length >= 2) return l;
  }
};

test('grep output: an END header cut at any point leaves no body line, and no such chunk is clean with one', () => {
  const left = [];
  for (const [name, pre] of Object.entries(GREP_FORMS))
    for (const full of [1, 2, 3])
      for (const last of ['short', 'full']) {
        const lines = Array.from({ length: full }, b64Line);
        if (last === 'short') lines.push(paddedLine());
        const end = pem('END');
        for (let cut = 1; cut <= end.length; cut++) {
          const text = lines.map((l, i) => pre(i + 11, false) + l + '\n').join('');
          const t = text + pre(lines.length + 11, true) + end.slice(0, cut);
          const o = convindex.embedInput(t, { remote: true }, { embedMaskPii: 'off' });
          if (survivors(maskEmbed(t).text, lines).length || (o.clean && survivors(o.text, lines).length))
            left.push([name, full, last, cut].join(' '));
        }
      }
  assert.deepStrictEqual(left, []);
});

test('grep output: a BEGIN header cut at any point leaves no body line, of an encrypted key too', () => {
  const left = [];
  const fields = [
    'Proc-Type: 4,ENCRYPTED',
    'DEK-Info: AES-128-CBC,' + crypto.randomBytes(16).toString('hex').toUpperCase(),
    '',
  ];
  for (const [name, pre] of Object.entries(GREP_FORMS))
    for (const head of [[], fields])
      for (const full of [1, 2, 3])
        for (const last of ['short', 'full']) {
          const lines = Array.from({ length: full }, b64Line);
          if (last === 'short') lines.push(paddedLine());
          const begin = pre(1, true) + pem('BEGIN');
          const after = head.concat(lines).map((l, i) => '\n' + pre(i + 2, false) + l);
          for (let cut = 0; cut < begin.length; cut++) {
            const t = begin.slice(cut) + after.join('');
            if (survivors(maskEmbed(t).text, lines).length) left.push([name, head.length, full, last, cut].join(' '));
          }
          // Other text before the file name.
          if (survivors(maskEmbed('Result: ' + begin + after.join('')).text, lines).length)
            left.push(name + ' after text');
        }
  assert.deepStrictEqual(left, []);
});

test('grep output of ordinary lines stays, also above a rule of dashes', () => {
  const sets = [
    ['request started', 'user alice logged in', 'done'],
    ['name: demo', 'port: 8080', 'path: /usr/local/bin/node'],
    ['alpha', 'beta', 'configurationNameForBuild'],
    ['commit ' + crypto.randomBytes(20).toString('hex'), crypto.randomBytes(20).toString('hex'), 'see FAB-4806'],
    ['2026-12-20T10:11:12Z start', '', 'src/components/button/index'],
    ['if (r.scanned) messagesScanned++', 'bitIdx++', 'messagesScanned++'],
    [
      'copies Cursor/Gemini/Codex/Copilot/Opencode/Aider',
      'Cursor/Gemini/Codex',
      'Cursor/Gemini/Codex/Copilot/Opencode/Aider',
    ],
  ];
  for (const [name, pre] of Object.entries(GREP_FORMS))
    for (const lines of sets)
      for (let n = 0; n <= 5; n++)
        for (const sep of ['\n', '\n' + pre(14, true)]) {
          const t = lines.map((l, i) => pre(i + 11, false) + l).join('\n') + sep + '-'.repeat(n);
          assert.strictEqual(maskEmbed(t).text, t, name);
          assert.strictEqual(maskEmbed(t + '\nmore text').text, t + '\nmore text', name);
        }
});

test('a key flattened to one line: the cut first line goes too when the last one is very short', () => {
  for (let i = 0; i < 100; i++) {
    let piece;
    do piece = b64Line().slice(-12);
    while (![/[a-z]/, /[A-Z]/, /[0-9]/].every((re) => re.test(piece)));
    for (const last of ['4=', 'Q==', 'Qg==', 'abc', 'abcd', 'x'])
      assert.strictEqual(secretscan.maskSecrets(piece + ' ' + last + ' ' + pem('END')).text, MARK, last);
  }
});

test('middle chunk: a body line masked for the word before it still counts as a body line', () => {
  for (const word of ['key', 'Api', 'AUTH'])
    for (const [name, form] of Object.entries({
      quote: (l) => l.map((x) => '> ' + x).join('\n'),
      array: (l) => json(l),
      'json of an array': (l) => json({ a: json(l) }),
    }))
      for (const at of [0, 1]) {
        const lines = [b64Line(), b64Line(), b64Line()];
        lines[at] = lines[at].slice(0, 64 - word.length) + word;
        const o = convindex.embedInput(form(lines), { remote: true }, { embedMaskPii: 'off' });
        assert.ok(o.text.includes(MARK), 'the line after the word is masked: ' + [name, word, at].join(' '));
        assert.strictEqual(o.clean, false, name + ' ' + word + ' ' + at);
      }
  // Markers alone, and markers among other text, are clean.
  for (const t of [[MARK, MARK, MARK].join('\n'), ['key: ' + MARK, b64Line(), 'x ' + MARK].join('\n')])
    assert.strictEqual(convscrub.residualCheck(t, { remote: true }).clean, true);
});

test('a key flattened to one line and cut inside its END header keeps no short last line', () => {
  for (let i = 0; i < 50; i++) {
    const last = paddedLine();
    for (const dashes of ['-', '--', '---', '----', '-----']) {
      const t = 'log: ' + [pem('BEGIN'), b64Line(), b64Line(), last, dashes].join(' ');
      assert.deepStrictEqual(survivors(maskEmbed(t).text, [last]), [], dashes);
    }
  }
  const t = 'ABCDefghij ' + b64Line() + ' ' + pem('END'); // the rest of a line without a digit, at a chunk start
  assert.strictEqual(secretscan.maskSecrets(t).text, MARK);
});

// ---- found by the second reading of round 9 --------------------------------------------------------

// A vendor prefix in a body line: that rule masks the line from there, before the body walk sees it.
const vendorPiece = (n) => ['AI', 'za'].join('') + crypto.randomBytes(40).toString('hex').slice(0, n);
const remoteEmbed = (t) => convindex.embedInput(t, { remote: true }, { embedMaskPii: 'off' });

test('grep -A: a file name with -digits- in it is read whole, below a header and in a middle chunk', () => {
  for (const file of ['fab-4806-key.pem', '2026-12-20-key.pem', 'a-1-b-2-c.pem']) {
    const lines = [b64Line(), b64Line(), b64Line()];
    const t = lines.map((l) => file + '-' + l).join('\n');
    assert.deepStrictEqual(survivors(maskEmbed(pem('BEGIN') + '\n' + t).text, lines), [], file);
    assert.strictEqual(remoteEmbed(t).clean, false, file);
  }
});

test('middle chunk: a third body line masked from a vendor prefix on counts', () => {
  const o = remoteEmbed([b64Line(), b64Line(), 'MIIE' + vendorPiece(56)].join('\n'));
  assert.ok(o.text.endsWith('MIIE' + MARK));
  assert.strictEqual(o.clean, false);
});

test('middle chunk: a masked line counts behind a grep prefix and as the field of an object', () => {
  const [a, b] = [b64Line(), b64Line()];
  for (const pre of [
    (n) => 'conf/a.pem-' + n + '-',
    () => 'conf/a.pem-',
    () => 'conf/a.pem:',
    (n) => 'conf/a.pem:' + n + ':',
  ])
    for (const at of [0, 1, 2]) {
      const lines = [a, b];
      lines.splice(at, 0, vendorPiece(60));
      const t = lines.map((l, i) => pre(i + 11) + l).join('\n');
      const o = remoteEmbed(t);
      assert.ok(o.text.includes(MARK));
      assert.strictEqual(o.clean, false, pre(11) + ' ' + at);
    }
  for (const names of [
    ['key', 'k2', 'k3'],
    ['k1', 'key', 'k3'],
    ['k1', 'k2', 'key'],
  ]) {
    const o = Object.fromEntries(names.map((n) => [n, b64Line()]));
    for (const t of [json(o), JSON.stringify(o, null, 2), json({ a: json(o) })]) {
      const r = remoteEmbed(t);
      assert.ok(r.text.includes(MARK));
      assert.strictEqual(r.clean, false, names.join(' '));
    }
  }
});

test('grep -n -A: the file name of a file:N: line is known on the file-N- lines after it', () => {
  for (const last of ['Qg' + '==', paddedLine()]) {
    const line = b64Line();
    const t = pem('BEGIN') + '\nconf/a.pem:2:' + line + '\nconf/a.pem-3-' + last;
    assert.strictEqual(secretscan.maskSecrets(t).text, MARK);
  }
});

// ---- the points left open by the landing decision --------------------------------------------------

test('middle chunk: an API key in the file name before every body line does not make the body clean', () => {
  const tokens = [['gh', 'p_'].join(''), ['AI', 'za'].join('')].map((p) => () => p + randomAlnum(36));
  const names = [(t) => 'conf/' + t + '.pem', (t) => t + '/a.pem', (t) => 'conf/' + t];
  const forms = [(n) => ':' + n + ':', (n) => '-' + n + '-', () => ':', () => '-'];
  let hiddenAndClean = 0;
  for (const token of tokens)
    for (const [i, name] of names.entries())
      for (const form of forms)
        for (let k = 0; k < 10; k++) {
          const file = name(token());
          const lines = [b64Line(), b64Line(), b64Line()];
          const o = remoteEmbed(lines.map((l, n) => file + form(n + 11) + l).join('\n'));
          assert.ok(o.text.includes(MARK));
          // The wide mask (src/outboundmask.js) often hides the body lines too; the window must be refused all the
          // same. Only a name that ends in the key can have its mask run on into the body, which leaves nothing to refuse.
          const readable = lines.some((l) => o.text.includes(l.slice(-24)));
          if (readable) assert.strictEqual(o.clean, false, [i, form(11)].join(' '));
          else if (o.clean && i !== 2) hiddenAndClean++;
        }
  // About one body in 30,000 is hidden whole behind the other names too: one of these 160 can be, two would be a fault.
  assert.ok(hiddenAndClean <= 1, hiddenAndClean + ' windows let by');
});

test('middle chunk: a masked line counts as the value of a YAML setting', () => {
  const forms = [
    (n, v) => n + ': ' + v,
    (n, v) => '  ' + n + ': ' + v,
    (n, v) => n + ': "' + v + '"',
    (n, v) => '+' + n + ': ' + v,
    (n, v) => '> ' + n + ": '" + v + "'",
  ];
  for (const names of [
    ['key', 'k2', 'k3'],
    ['k1', 'key', 'k3'],
    ['k1', 'k2', 'key'],
    ['key', 'k2', 'token'],
  ])
    for (const [i, form] of forms.entries())
      for (const sep of ['\n', '\r\n', '\\n']) {
        const o = remoteEmbed(names.map((n) => form(n, b64Line())).join(sep));
        assert.ok(o.text.includes(MARK));
        assert.strictEqual(o.clean, false, names.join(' ') + ' ' + i);
      }
});

test('masked settings and masked file names without key body stay clean', () => {
  for (const t of [
    ['user: demo', 'api_key: ' + MARK, 'token: ' + MARK, 'port: 8080'],
    ['api_key: ' + MARK, 'token: ' + MARK, 'secret: ' + MARK, 'password: "' + MARK + '"'],
    ['conf/' + MARK + '.pem:1:first', 'conf/' + MARK + '.pem:2:second', 'conf/' + MARK + '.pem:3:third'],
    ['conf/' + MARK + '.pem:1:' + b64Line(), 'conf/' + MARK + '.pem:2:some words here', 'key: ' + MARK],
  ])
    assert.strictEqual(convscrub.residualCheck(t.join('\n'), { remote: true }).clean, true, t[0]);
});
