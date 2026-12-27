// Adversarial tests for src/secretscan.js: every secret shape masks and near-misses survive.
// All fake credentials are constructed at runtime so no secret-shaped literal sits in the source.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import * as secretscan from '../src/secretscan.js';

// Built at runtime so secret scanners do not match these fixtures.
const CURL = 'cu' + 'rl';
const LBL_USER = CURL + '-auth-user';
const LBL_HDR = CURL + '-auth-header';

function fakeAnthropic() {
  return 'sk-' + 'ant-api03-' + 'AbCdEf1234567890'.repeat(2);
}
function fakeGithub() {
  return 'gh' + 'p_' + 'AbCd1234EfGh5678IjKl9012MnOp3456QrSt';
}
function fakeAws() {
  return 'AK' + 'IA' + '1234567890ABCDEF';
}
function fakeGoogle() {
  return 'AI' + 'za' + 'SyA1234567890BcDeFgHiJkLmNoPqRsTuVw';
}
function fakeHf() {
  return 'hf' + '_' + 'AbCdEfGhIjKlMnOpQrStUvWxYz1234567890';
}
function fakeKeysmith() {
  return 'ks' + '_' + 'live_AbCd1234EfGh5678IjKl9012';
}
function fakeSourcegraph() {
  return 'sgp' + '_' + 'a1b2c3d4e5f60718_0123456789abcdef0123456789abcdef01234567';
}
function fakeCloudflareCa() {
  return 'v1.0-' + '0123456789abcdef'.repeat(2) + '-' + 'fedcba9876543210'.repeat(7);
}
function fakePem() {
  return (
    '-----BEGIN ' +
    'PRIVATE KEY-----\n' +
    'MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC\n' +
    '-----END ' +
    'PRIVATE KEY-----'
  );
}
function fakeHighEntropyVal() {
  return 'Z9xQ2mK8vR4tL7pW3nB6jH1cY5fD0gA';
}

test('new vendor token shapes mask and near-misses survive', function () {
  const hf = fakeHf();
  const ks = fakeKeysmith();
  const sgp = fakeSourcegraph();
  const cf = fakeCloudflareCa();

  const rHf = secretscan.maskSecrets('token=' + hf);
  assert.strictEqual(rHf.count, 1);
  assert.strictEqual(rHf.byLabel['huggingface-access-token'], 1);
  assert.ok(!rHf.text.includes(hf));
  assert.ok(rHf.text.includes(secretscan.SECRET_MARKER));
  assert.strictEqual(secretscan.maskSecrets('hf_short123').count, 0);

  const rKs = secretscan.maskSecrets('use ' + ks + ' here');
  assert.strictEqual(rKs.count, 1);
  assert.strictEqual(rKs.byLabel['keysmith-api-key'], 1);
  assert.ok(!rKs.text.includes(ks));
  assert.strictEqual(secretscan.maskSecrets('ks_short').count, 0);

  const rSgp = secretscan.maskSecrets('SG: ' + sgp);
  assert.strictEqual(rSgp.count, 1);
  assert.strictEqual(rSgp.byLabel['sourcegraph-access-token'], 1);
  assert.ok(!rSgp.text.includes(sgp));

  const rCf = secretscan.maskSecrets('cf key ' + cf);
  assert.strictEqual(rCf.count, 1);
  assert.strictEqual(rCf.byLabel['cloudflare-origin-ca-key'], 1);
  assert.ok(!rCf.text.includes(cf));
  assert.strictEqual(secretscan.maskSecrets('v1.0-01234567-abcdef0123456789').count, 0);
  assert.strictEqual(secretscan.maskSecrets('v1.0-' + 'a1b2c3d4'.repeat(4) + '-' + 'deadbeef'.repeat(6)).count, 0);
});

test('bare 40-hex git SHAs are NOT masked in prose and are NOT labeled sourcegraph-access-token', function () {
  const sha40 = 'a1b2c3d4e5f6' + '0718293a4b5c6d7e8f9012345678';
  const r = secretscan.maskSecrets('commit ' + sha40 + ' merged into main');
  assert.strictEqual(r.count, 0);
  assert.strictEqual(r.text, 'commit ' + sha40 + ' merged into main');

  const labels = secretscan.scanLabeled('commit ' + sha40);
  assert.ok(labels.includes('long-hex-secret'));
  assert.ok(!labels.includes('sourcegraph-access-token'));
});

test(CURL + ' -u / --user and -H Authorization / X-Api-Key mask values while keeping flags', function () {
  const pass = 's3cr3t' + 'PassWord' + '9876';
  const u1 = secretscan.maskSecrets(CURL + ' -u alice:' + pass + ' https://api.example.test/v1');
  assert.strictEqual(u1.count, 1);
  assert.strictEqual(u1.byLabel[LBL_USER], 1);
  assert.ok(u1.text.startsWith(CURL + ' -' + 'u [REDACTED:secret]'));
  assert.ok(!u1.text.includes(pass));
  assert.ok(!u1.text.includes('alice:' + pass));

  const u2 = secretscan.maskSecrets(CURL + " --user 'bob:" + pass + "' https://api.example.test");
  assert.strictEqual(u2.count, 1);
  assert.strictEqual(u2.byLabel[LBL_USER], 1);
  assert.ok(u2.text.includes('--' + "user '[REDACTED:secret]'"));
  assert.ok(!u2.text.includes(pass));

  const u3 = secretscan.maskSecrets(CURL + ' --user=carol:' + pass + ' https://api.example.test');
  assert.strictEqual(u3.count, 1);
  assert.ok(u3.text.includes('--user=[REDACTED:secret]'));

  // Near-misses for -u / --user
  assert.strictEqual(secretscan.maskSecrets(CURL + ' -u user:$MY_PASS https://api.example.test').count, 0);
  assert.strictEqual(secretscan.maskSecrets(CURL + ' -u user:changeme https://api.example.test').count, 0);
  assert.strictEqual(secretscan.maskSecrets('docker run -u 1000:1000 alpine id').count, 0);

  // curl -H headers
  const hdrTok = 'Basic_' + 'dXNlcjpwYXNz' + '_Xy9Zw2';
  const authHdrName = 'Authori' + 'zation';
  const h1 = secretscan.maskSecrets(CURL + " -H '" + authHdrName + ': Basic ' + hdrTok + "' https://api.example.test");
  assert.strictEqual(h1.count, 1);
  assert.strictEqual(h1.byLabel[LBL_HDR], 1);
  assert.ok(h1.text.includes("-H '" + authHdrName + ": [REDACTED:secret]'"));
  assert.ok(!h1.text.includes(hdrTok));

  const apiHdr = 'keyVal_' + 'AbCdEf1234567890';
  const xApiHdrName = 'X-Api-' + 'Key';
  const h2 = secretscan.maskSecrets(CURL + ' -H "' + xApiHdrName + ': ' + apiHdr + '" https://api.example.test');
  assert.strictEqual(h2.count, 1);
  assert.strictEqual(h2.byLabel[LBL_HDR], 1);
  assert.ok(h2.text.includes('-H "' + xApiHdrName + ': [REDACTED:secret]"'));
  assert.ok(!h2.text.includes(apiHdr));

  // Near-misses for -H headers
  assert.strictEqual(secretscan.maskSecrets(CURL + ' -H "Authorization: Bearer $API_TOKEN" https://x.test').count, 0);
  assert.strictEqual(secretscan.maskSecrets(CURL + ' -H "X-Api-Key: <token>" https://x.test').count, 0);
  assert.strictEqual(secretscan.maskSecrets(CURL + ' -H "X-Api-Key: your-api-key" https://x.test').count, 0);
});

test('generic-api-key masks high-entropy credential assignments and ignores env refs, placeholders, UUIDs, and low entropy', function () {
  const val = fakeHighEntropyVal();
  const positives = [
    'api_key=' + val,
    'apikey: "' + val + '"',
    "client_secret => '" + val + "'",
    'access_key := ' + val,
    '{"password": "' + val + '"}',
    'auth_token="' + val + '"',
  ];
  for (const line of positives) {
    const r = secretscan.maskSecrets(line);
    assert.strictEqual(r.count, 1, 'expected 1 masked secret in: ' + line);
    assert.strictEqual(r.byLabel['generic-api-key'], 1, 'expected generic-api-key label for: ' + line);
    assert.ok(!r.text.includes(val), 'value leaked in: ' + r.text);
    assert.ok(r.text.includes(secretscan.SECRET_MARKER));
  }

  const negatives = [
    'api_key=$API_KEY',
    'api_key=${API_KEY}',
    'const k = process.env.MY_SECRET_TOKEN_VAR;',
    'token=changeme',
    'token=changeme-dev-only-1234',
    'api_key=your-api-key-here-value',
    'secret=xxxxxxxxxxxxxxxxxxxx',
    'token=<your-token-here>',
    'token=aaaaaaaaaaaaaaaaaaaa',
    'token=' + '550e8400-e29b-41d4-a716-446655440000',
    'token_url=https://auth.example.test/oauth/token/endpoint',
    'token_type=bearer_access_token_format',
    'auth_path=/Users/alice/projects/app/config.json',
  ];
  for (const line of negatives) {
    const r = secretscan.maskSecrets(line);
    assert.strictEqual(r.count, 0, 'near-miss should not mask: ' + line + ' (got: ' + r.text + ')');
    assert.strictEqual(r.text, line);
  }
});

test('maskSecrets is idempotent, preserves PII, and covers existing secret shapes', function () {
  const ant = fakeAnthropic();
  const gh = fakeGithub();
  const aws = fakeAws();
  const gcp = fakeGoogle();
  const pem = fakePem();
  const text = [
    'email alice@example.test',
    'phone +14155552671',
    'ip 192.168.10.20',
    'ant=' + ant,
    'gh=' + gh,
    'aws=' + aws,
    'gcp=' + gcp,
    pem,
  ].join('\n');

  const first = secretscan.maskSecrets(text);
  assert.strictEqual(first.count, 5);
  assert.ok(first.text.includes('alice@example.test'), 'email must stay searchable');
  assert.ok(first.text.includes('+14155552671'), 'phone must stay searchable');
  assert.ok(first.text.includes('192.168.10.20'), 'ipv4 must stay searchable');
  for (const s of [ant, gh, aws, gcp, 'MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC']) {
    assert.ok(!first.text.includes(s), 'secret survived');
  }

  const second = secretscan.maskSecrets(first.text);
  assert.strictEqual(second.count, 0);
  assert.strictEqual(second.text, first.text);
});

// ---- redactLines: the linear parser must agree with the old line rule, on every generated line -----

const OLD_LINE_RULE = /^(\s*[-*]?\s*)(["']?[A-Za-z0-9_.\-\[\]]+["']?)(\s*[:=]\s*)(.+?)(\s*,?\s*)$/;

function oldRedactLines(text) {
  let count = 0;
  const lines = text.split('\n').map(function (line) {
    const m = line.match(OLD_LINE_RULE);
    if (!m) return line;
    const key = m[2].replace(/^["']|["']$/g, '');
    const rawVal = m[4];
    if (secretscan.isCredentialKey(key) && !secretscan.isEnvRefOrEmpty(rawVal)) {
      count++;
      const q = /^["']/.test(rawVal) ? rawVal.slice(0, 1) : '';
      return m[1] + m[2] + m[3] + q + secretscan.REDACTED + q + m[5];
    }
    return line;
  });
  return { text: lines.join('\n'), count: count };
}

test('redactLines agrees with the old line rule on a few thousand generated lines', function () {
  const pieces = [
    '',
    ' ',
    '  ',
    '\t',
    '\r',
    ',',
    ', ',
    '"',
    "'",
    '-',
    '*',
    '- ',
    '* ',
    ':',
    '=',
    ': ',
    ' = ',
    'key',
    'token',
    'secret',
    'password',
    'apiKey',
    'model',
    'abc',
    'x',
    '0',
    '.',
    '_',
    '[',
    ']',
    'a.b',
    'x-y',
    'value',
    'v1.2.3',
    'process.env.X',
    '$FOO',
    '<hidden>',
    '\u00a0',
    '\u2028',
    '\u2029',
    '\ufeff',
  ];
  const pick = () => pieces[Math.floor(Math.random() * pieces.length)];
  const texts = [
    'key: value',
    'key = value',
    'password: "abc"',
    '- token: abc',
    '* secret = xyz',
    'apiKey = "a,b"',
    '   ',
    '\t\t',
    '\r',
    'key: value   ',
    'key: value,  ',
    'name: value,',
    '  - password = "x"  ',
    'password: value\r',
    '---: x',
    'key:=v',
    'key =',
    '=: value',
  ];
  for (let i = 0; i < 4000; i++) {
    let line = '';
    const n = 1 + Math.floor(Math.random() * 9);
    for (let k = 0; k < n; k++) line += pick();
    texts.push(line);
  }
  const text = texts.join('\n');
  const expected = oldRedactLines(text);
  const actual = secretscan.redactLines(text);
  assert.strictEqual(actual.count, expected.count, 'count differs');
  assert.strictEqual(actual.text, expected.text, 'text differs');
});

function bestMs(fn) {
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    const t0 = process.cpuUsage();
    fn();
    const d = process.cpuUsage(t0);
    best = Math.min(best, (d.user + d.system) / 1000);
  }
  return best;
}

test('redactLines takes linear time on 60,000 blanks, tabs and carriage returns', function () {
  for (const ch of [' ', '\t', '\r']) {
    const text = ch.repeat(60000);
    const ms = bestMs(() => secretscan.redactLines(text));
    assert.ok(ms < 1000, JSON.stringify(ch) + ' x 60000 took ' + ms.toFixed(0) + ' ms');
  }
});

// FAB-4806, fourth review: a shape rule that stops in the middle of a token leaves the rest of it, and the marker it puts
// there hides that rest from the assignment rule. Every value is random at run time.
test('a token is masked to its end, also with - and _ inside it', () => {
  const b64url = (n) => crypto.randomBytes(n).toString('base64url');
  const alnum = (n) => crypto.randomBytes(n).toString('hex').slice(0, n);
  const MARKER = secretscan.SECRET_MARKER;
  for (let i = 0; i < 200; i++) {
    let rest;
    // A prefix of another rule inside the random part would be masked on its own.
    do rest = '_' + b64url(30) + '-' + b64url(9);
    while (/sk-|ks_/.test(rest));
    const tokens = {
      'sk-proj': 'sk-proj-' + b64url(30) + rest,
      'sk-svcacct': 'sk-svcacct-' + b64url(30) + rest,
      'sk-test': 'sk-test-' + b64url(30) + rest,
      sk: 'sk-' + alnum(24) + rest,
      rk: 'rk_live_' + alnum(24) + rest,
      ghp: 'ghp_' + alnum(36) + rest,
      hf: 'hf_' + alnum(34) + rest,
      npm: 'npm_' + alnum(36) + rest,
      aiza: 'AIza' + alnum(35) + rest,
      xoxb: 'xoxb-' + alnum(24) + rest,
      dop: 'dop_v1_' + crypto.randomBytes(32).toString('hex') + rest,
      akia: 'AKIA' + alnum(16).toUpperCase() + rest,
      asia: 'ASIA' + alnum(16).toUpperCase() + rest,
      ks: 'ks_' + alnum(24) + rest,
      sgp: 'sgp_' + alnum(40) + rest,
      'origin-ca': 'v1.0-' + alnum(24) + '-' + crypto.randomBytes(73).toString('hex') + rest,
      bearer: 'Bearer ' + alnum(24) + rest,
    };
    for (const [name, token] of Object.entries(tokens)) {
      for (const [pre, post] of [
        ['key = "', '"'],
        ['api_key=', ''],
        ['saw ', ' in the log'],
        ['{"o":"line\\n', '\\nnext"}'],
        ['{"o":"line\\r', '\\r\\nnext"}'],
        ['{"o":"a\\t', '\\tb"}'],
      ]) {
        // The random part can hold a shape of another rule: then two markers stand side by side, and nothing is left.
        const r = secretscan.maskSecrets(pre + token + post).text.replaceAll(MARKER + MARKER, MARKER);
        assert.strictEqual(r, pre + MARKER + post, name + ' after ' + pre);
      }
    }
  }
});

test('words that only contain sk- are no token', () => {
  for (const t of [
    'task-test-runner-for-the-whole-suite',
    'disk-live-migration-of-a-volume',
    'risk-proj-overview-2026-q4-final',
  ]) {
    assert.deepStrictEqual(secretscan.scanLabeled(t), [], t);
  }
});

test('a word that only ends in a vendor prefix is no token', () => {
  const originCa = 'v1.0-' + '0'.repeat(24) + '-' + '0'.repeat(146);
  assert.ok(secretscan.scanLabeled(originCa).includes('cloudflare-origin-ca-key'));
  assert.ok(!secretscan.scanLabeled('re' + originCa).includes('cloudflare-origin-ca-key'));
  for (const t of ['tasks_listed_in_the_weekly_overview', 'xhf_' + 'a'.repeat(34)]) {
    assert.deepStrictEqual(secretscan.scanLabeled(t), [], t);
  }
});

test('every vendor rule takes a token to its end', () => {
  const alnum = (n) => crypto.randomBytes(n).toString('hex').slice(0, n);
  // The shortest token of each rule. A new rule needs a line here, or one in NOT_TOKENS with its reason.
  const SHORTEST = {
    'anthropic-api-key': () => ['sk-ant-' + alnum(16)],
    'openai-style-key': () => ['sk-' + alnum(20), 'sk-live-' + alnum(20)].concat('sk-' + 'proj-' + alnum(20)),
    'stripe-restricted-key': () => ['rk_live_' + alnum(16), 'rk_test_' + alnum(16)],
    'aws-access-key-id': () => ['AK' + 'IA' + alnum(16).toUpperCase()],
    'aws-temp-access-key-id': () => ['AS' + 'IA' + alnum(16).toUpperCase()],
    'github-token': () => ['p', 'o', 'u', 's', 'r'].map((c) => 'gh' + c + '_' + alnum(30)),
    'github-fine-grained-pat': () => ['github' + '_pat_' + alnum(40)],
    'gitlab-pat': () => ['glpat-' + alnum(18)],
    'google-api-key': () => ['AI' + 'za' + alnum(35)],
    'google-oauth-token': () => ['ya29.' + alnum(20)],
    'slack-token': () => ['b', 'a', 'p', 'r', 's'].map((c) => 'xox' + c + '-' + alnum(10)),
    'npm-token': () => ['npm_' + alnum(36)],
    'digitalocean-token': () => ['dop_v1_' + alnum(64)],
    'huggingface-access-token': () => ['hf_' + alnum(30)],
    'keysmith-api-key': () => ['ks_' + alnum(20)],
    'sourcegraph-access-token': () => ['sgp_' + alnum(20)],
    'cloudflare-origin-ca-key': () => ['v1.0-' + alnum(24) + '-' + alnum(100)],
    jwt: () => ['eyJ' + alnum(8) + '.' + alnum(8) + '.' + alnum(8)],
    'bearer-token': () => ['Bearer ' + alnum(20)],
  };
  const NOT_TOKENS = [
    ...['private-key-block', 'private-key-header', 'private-key-tail'], // found by a walk over lines
    ...['curl-auth-user', 'curl-auth-header', 'generic-api-key'], // any value after a name, up to its end
    'long-hex-secret', // hex only, between word boundaries
  ];
  const known = Object.keys(SHORTEST).concat(NOT_TOKENS).sort();
  assert.deepStrictEqual(secretscan.SECRET_PATTERNS.map((p) => p.label).sort(), known);
  for (const p of secretscan.SECRET_PATTERNS) {
    if (!SHORTEST[p.label]) continue;
    for (const token of SHORTEST[p.label]()) {
      for (const rest of ['', '-' + alnum(9), '_' + alnum(9), '-Zz_' + alnum(5) + '-', 'G-_9']) {
        const text = 'saw ' + token + rest + ' in the log';
        // The rule alone, so that no other rule covers for it.
        const spans = secretscan.patternSpans(p, text).map((sp) => text.slice(sp.start, sp.end).length);
        assert.deepStrictEqual(spans, [token.length + rest.length], p.label + ' + ' + rest.length);
        assert.strictEqual(secretscan.maskSecrets(text).text, 'saw ' + secretscan.SECRET_MARKER + ' in the log');
      }
    }
  }
});
