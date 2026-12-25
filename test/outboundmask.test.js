// FAB-4805: the wide masking for text that leaves this machine. Every secret here is made up; keys are built at run
// time from random characters.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import { maskOutbound, outboundSpans } from '../src/outboundmask.js';
import { SECRET_MARKER } from '../src/secretscan.js';
import * as convindex from '../src/convindex.js';

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const pick = (n, from) => Array.from(crypto.randomBytes(n), (b) => from[b % from.length]).join('');
const an = (n) => 'x7' + pick(n - 2, ALNUM); // at least one digit
const hex = (n) => 'a1' + pick(n - 2, '0123456789abcdef');
const up = (n) => 'Q7' + pick(n - 2, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789');
const remote = (text) => convindex.embedInput(text, { remote: true }, {});

// No piece of `secret` of 6 characters or more may be left.
function assertGone(out, secret, label) {
  for (let i = 0; i + 6 <= secret.length; i++) assert.ok(!out.includes(secret.slice(i, i + 6)), label + ': ' + out);
}

test('provider keys are masked in running text, by prefix or by their look', function () {
  const keys = {
    sendgrid: ['SG', an(22), an(43)].join('.'),
    'sendgrid with - and _': ['SG', an(10) + '-_' + an(10), an(20) + '_-' + an(20)].join('.'),
    'stripe live': 'sk_' + 'live_' + an(24),
    'stripe webhook': 'whsec' + '_' + an(32),
    twilio: 'SK' + hex(32),
    mailgun: 'key-' + hex(32),
    brevo: 'xkeysib-' + hex(64) + '-' + an(16),
    telegram: '123456789:AA' + an(33),
    shopify: 'shpat' + '_' + hex(32),
    groq: 'gsk' + '_' + an(52),
    notion: 'ntn' + '_' + an(46),
    atlassian: 'ATATT3x' + an(60) + '=' + up(8),
    vault: 'hvs.' + an(90),
    databricks: 'dapi' + hex(32),
    resend: 're_' + an(8) + '_' + an(24),
    docker: 'dckr_pat_' + an(27),
    'google client': 'GOCSPX-' + an(28),
    'unknown provider': an(40),
    'hex key': hex(32),
    bcrypt: '$2b$12$' + an(53),
  };
  for (const [name, key] of Object.entries(keys))
    for (const text of [
      'I used ' + key + ' and it ran',
      '(' + key + ')',
      'x="' + key + '",',
      'a\\n' + key + '\\n',
      key,
    ]) {
      const r = remote(text);
      assert.strictEqual(r.clean, true, name);
      // `AA`, `123456789:` and the like are no secret; the random part is
      assertGone(r.text, key.replace(/^(?:123456789:AA|\$2b\$12\$)/, ''), name);
    }
});

const PLACES = {
  line: (v) => 'password: ' + v,
  sentence: (v) => 'then I set password: ' + v + ' and it worked',
  assignment: (v) => 'run with DB_PASSWORD=' + v + ' node app.js',
  short: (v) => 'env DB_PASS=' + v + ' next',
  connection: (v) => 'Server=db;User Id=sa;Pwd=' + v + ';Encrypt=true',
  json: (v) => 'body {"user":"x","password":"' + v + '","a":1}',
  'escaped json': (v) => 'body {\\"user\\":\\"x\\",\\"password\\":\\"' + v + '\\"}',
  option: (v) => 'tool login --user x --password ' + v + ' --host h',
  'option =': (v) => 'tool --password=' + v + ' --host h',
  'quoted option': (v) => "tool --token '" + v + "' --host h",
  url: (v) => 'connect postgres://app:' + v + '@db.local:5432/x now',
  'url without a user': (v) => 'redis://:' + v + '@h:6379/0',
  mysql: (v) => 'mysql -u root -p' + v + ' db',
  sshpass: (v) => 'sshpass -p ' + v + ' ssh h',
  english: (v) => 'the password is ' + v + ' for now',
  turkish: (v) => 'şifre: ' + v + ' olacak',
  'turkish, capitals': (v) => 'ŞİFRE = ' + v,
  'turkish, no marks': (v) => 'Sifresi ' + v + ' olan hesap',
  parola: (v) => 'yeni parola ' + v + ' oldu',
  'value first': (v) => v + ' bu hesabın şifresi',
  sql: (v) => "CREATE USER x IDENTIFIED BY '" + v + "';",
  netrc: (v) => 'machine h login u password ' + v,
  xml: (v) => '<password>' + v + '</password>',
  table: (v) => '| Password | ' + v + ' |',
  markdown: (v) => '**Password:** `' + v + '`',
  sudo: (v) => "echo '" + v + "' | sudo -S ls",
  query: (v) => 'GET /login?user=x&password=' + v + '&a=1',
  'next line': (v) => 'Password:\n' + v + '\n',
  code: (v) => 'const dbPassword = "' + v + '";',
  comment: (v) => 'login("me", "' + v + '") // password',
  'login pair': (v) => 'giriş: admin / ' + v,
  cookie: (v) => 'Cookie: a=1; sid=' + v + '; b=2',
};

test('a long key with no digit and few changes is masked, a long name is not', function () {
  const UP = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const low = (n) => pick(n, UP.toLowerCase());
  for (let i = 0; i < 20; i++) {
    const part = () => pick(3, UP) + low(2) + pick(2, UP) + low(5);
    const key = part() + part() + '-' + part();
    assertGone(remote('loose ' + key + ' value').text, key, 'loose');
  }
  for (const name of ['forEachPropertyOfHTMLElementAndSVGElement', 'getUserAccountSettingsPageControllerFactory'])
    assert.strictEqual(maskOutbound('see ' + name + '()').text, 'see ' + name + '()');
});

test('a long row of capitals takes linear time', function () {
  const start = process.cpuUsage().user;
  maskOutbound('A'.repeat(80000) + ' ');
  const seconds = (process.cpuUsage().user - start) / 1e6;
  assert.ok(seconds < 2, 'took ' + seconds + ' s'); // milliseconds; a quadratic rule takes ten seconds
});

test('passwords are masked wherever they are usually written', function () {
  for (const secret of ['Kiraz!27x', 'kiraz27', 'Zeytin.dali#4', 'P@ss/w0rd@9'])
    for (const [name, at] of Object.entries(PLACES)) {
      const r = remote(at(secret));
      assert.strictEqual(r.clean, true, name);
      assertGone(r.text, secret, name);
    }
  // where the place says that it is a password, letters alone are enough
  for (const name of ['line', 'json', 'option', 'url', 'mysql', 'turkish', 'sql', 'netrc', 'xml', 'table', 'next line'])
    assertGone(remote(PLACES[name]('kirazlar')).text, 'kirazlar', name);
  assertGone(remote('PIN password 47114711').text, '47114711', 'digits');
  assertGone(remote('{"password": "two words 12"}').text, 'words', 'a passphrase with spaces');
});

test('ordinary text stays readable', function () {
  for (const text of [
    'The build of FAB-4805 took 12 minutes; see src/convindex.js line 10941.',
    'max_tokens: 4096 and token_count = 12',
    'password: ${DB_PASSWORD}',
    'session aaaaaaaa-0000-4000-8000-00000000e401 ended at 2026-04-01T10:00:00.000Z',
    'convertChunkToEmbeddingInputWithoutVectors(rows)',
    'is/20261222-keyflip-ek-duzeltme merged into main',
    'commit a1b2c3d4e5f60718293a4b5c6d7e8f9012345678 is on main',
    'Bu hesabın girişi çalışıyor, sonra kapandı.',
  ])
    assert.strictEqual(maskOutbound(text).text, text);
});

test('a masked text has nothing left to mask, also when values and names touch', function () {
  const parts = [
    'password',
    'şifre',
    'token',
    ': ',
    '=',
    '"',
    "'",
    '\\',
    '\n',
    ' ',
    'Kiraz!27x',
    'abc',
    '12345',
    '://u:p@h/',
  ];
  parts.push(
    '-p ',
    '--key ',
    '[EMAIL]',
    SECRET_MARKER,
    '|',
    'Cookie: ',
    'login ',
    '/',
    '@',
    'mysql ',
    '(',
    '<',
    '>',
    'SG.',
  );
  parts.push(an(24));
  let seed = 7; // a fixed walk through the combinations
  const next = (n) => (seed = (seed * 48271) % 2147483647) % n;
  for (let i = 0; i < 4000; i++) {
    let s = '';
    for (let j = 1 + next(12); j > 0; j--) s += parts[next(parts.length)];
    const r = maskOutbound(s);
    assert.deepStrictEqual(outboundSpans(r.text), [], JSON.stringify([s, r.text]));
    assert.strictEqual(maskOutbound(r.text).count, 0);
  }
});

test('a piece of a longer text: the name before it counts, and a cut word at its ends goes', function () {
  const cut = an(12);
  assert.strictEqual(maskOutbound('Kiraz and more', { before: 'the password: ' }).text, SECRET_MARKER + ' and more');
  assert.strictEqual(maskOutbound(cut + ' and more ' + cut).count, 0, 'too short to tell when it stands alone');
  assert.strictEqual(
    maskOutbound(cut + ' and more ' + cut, { cutStart: true, cutEnd: true }).text,
    SECRET_MARKER + ' and more ' + SECRET_MARKER,
  );
  assert.strictEqual(maskOutbound('ing the logs of a run', { cutStart: true, cutEnd: true }).count, 0);
});

test('long lines take linear time', function () {
  for (const part of ['password"', '"password":"', 'şifre', 'password x1y2z ', 'http://a:', 'mysql a -p', 'a1B']) {
    const s = part.repeat(Math.ceil(200000 / part.length));
    const t0 = process.hrtime.bigint();
    outboundSpans(s);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 8000, part + ' took ' + ms + ' ms'); // well under a second on a free machine; quadratic is minutes
  }
});

test('many values in one long text take linear time', function () {
  const t0 = process.hrtime.bigint();
  const r = maskOutbound('the password: kiraz12 is out\n'.repeat(60000));
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.strictEqual(r.count, 60000);
  assert.ok(ms < 15000, 'took ' + ms + ' ms'); // half a second on a free machine; it was more than a minute
});
