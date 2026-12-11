// Adversarial tests for src/secretscan.js: every secret shape masks and near-misses survive.
// All fake credentials are constructed at runtime so no secret-shaped literal sits in the source.
import test from 'node:test';
import assert from 'node:assert';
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
