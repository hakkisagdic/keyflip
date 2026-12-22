// The proxy's outbound guard (FAB-3371): off by default; report / mask / block by config; the request body is
// checked value by value; a finding is only ever written down as a label and a count.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import http from 'http';
import path from 'path';
import zlib from 'zlib';
import * as proxy from '../src/proxy.js';
import * as proxyguard from '../src/proxyguard.js';
import * as secretpolicy from '../src/secretpolicy.js';
import * as config from '../src/config.js';
import * as core from '../src/core.js';
import * as ledger from '../src/ledger.js';
import * as provider from '../src/provider.js';
import { makeCtx, writeClaude } from './helpers.js';
import { randomToken, randomOpaque } from './fake-secret.js';

const EMAIL = 'someone@example.com';

function account(ctx) {
  writeClaude(ctx, { oauthAccount: { emailAddress: 'a@x.com' }, userID: 'u1' });
  ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: 'TA' } }));
  core.addCurrent(ctx);
  return ctx;
}

function fakeRes() {
  return {
    statusCode: null,
    headers: null,
    text: '',
    writeHead: function (s, h) {
      this.statusCode = s;
      this.headers = h || {};
    },
    write: function (c) {
      this.text += c;
    },
    end: function (c) {
      if (c != null) this.text += c;
    },
  };
}

// One request through the proxy with a recording upstream: { sent: Buffer|null, res, headers }.
async function send(ctx, body, headers) {
  const res = fakeRes();
  const out = { sent: null, sentHeaders: null, res: res };
  await proxy.handleRequest(
    ctx,
    {
      method: 'POST',
      path: '/v1/messages',
      headers: headers || {},
      body: Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
    },
    res,
    {
      forward: async function (up, info) {
        out.sent = info.body;
        out.sentHeaders = info.headers;
        return { status: 200, headers: {}, body: Buffer.from('{"model":"m"}') };
      },
    },
  );
  return out;
}

function say(text) {
  return { model: 'claude-x', messages: [{ role: 'user', content: text }] };
}

function guardLedger(ctx) {
  const dir = path.join(ctx.configDir, 'ledger');
  if (!fs.existsSync(dir)) return '';
  return fs
    .readdirSync(dir)
    .map(function (f) {
      return fs.readFileSync(path.join(dir, f), 'utf8');
    })
    .join('');
}

// A Turkish id number with correct check digits, made at run time from nine digits.
function tckn(nine) {
  const d = nine.split('').map(Number);
  const odd = d[0] + d[2] + d[4] + d[6] + d[8];
  const even = d[1] + d[3] + d[5] + d[7];
  d.push((((odd * 7 - even) % 10) + 10) % 10);
  d.push(
    d.reduce(function (a, b) {
      return a + b;
    }, 0) % 10,
  );
  return d.join('');
}

test('off by default: the body leaves byte for byte and nothing is recorded', async function () {
  const ctx = account(makeCtx());
  const raw = '{ "model":"claude-x", "messages":[{"role":"user","content":"mail ' + EMAIL + '"}] }';
  const r = await send(ctx, raw);
  assert.strictEqual(r.sent.toString(), raw);
  assert.strictEqual(r.res.headers['x-keyflip-guard'], undefined);
  assert.doesNotMatch(guardLedger(ctx), /proxy\.guard/);
});

test('mask: personal data and secrets are replaced in every text of the request, the rest is kept', async function () {
  const ctx = account(makeCtx());
  config.set(ctx, 'proxy.guard', 'mask');
  const key = randomToken('sk-ant-api03-', 40);
  const id = tckn('123456789');
  const r = await send(ctx, {
    model: 'claude-x',
    system: [{ type: 'text', text: 'owner is ' + EMAIL }],
    messages: [
      { role: 'user', content: 'use ' + key + ' please' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'find', input: { id: Number(id), n: 42 } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'call +90 532 123 45 67' }] },
    ],
  });
  const text = r.sent.toString();
  [EMAIL, key, id, '532 123'].forEach(function (v) {
    assert.ok(text.indexOf(v) === -1, 'a value left the machine');
  });
  const j = JSON.parse(text);
  assert.strictEqual(j.system[0].text, 'owner is [REDACTED:email]');
  assert.strictEqual(j.messages[0].content, 'use [REDACTED:secret] please');
  assert.deepStrictEqual(j.messages[1].content[0].input, { id: '[REDACTED:tckn]', n: 42 });
  assert.strictEqual(j.messages[2].content[0].content, 'call [REDACTED:phone]');
  assert.strictEqual(r.res.headers['x-keyflip-guard'], 'mask; 1 anthropic-api-key, 1 email, 1 phone, 1 tckn');
});

test('report: the original body is forwarded and only labels and counts are recorded', async function () {
  const ctx = account(makeCtx());
  config.set(ctx, 'proxy.guard', 'report');
  const raw = JSON.stringify(say(EMAIL + ' and ' + EMAIL));
  const r = await send(ctx, raw);
  assert.strictEqual(r.sent.toString(), raw);
  const row = ledger.query(ctx, { kind: 'proxy.guard' });
  const text = guardLedger(ctx);
  assert.strictEqual(row.length, 1);
  assert.strictEqual(row[0].result, 'reported');
  assert.strictEqual(row[0].reason, '2 email');
  assert.ok(text.indexOf(EMAIL) === -1);
});

test('block: the request is refused before any upstream call and the refusal names no value', async function () {
  const ctx = account(makeCtx());
  config.set(ctx, 'proxy.guard', 'block');
  const r = await send(ctx, say('write to ' + EMAIL));
  assert.strictEqual(r.sent, null);
  assert.strictEqual(r.res.statusCode, 400);
  const j = JSON.parse(r.res.text);
  assert.strictEqual(j.type, 'error');
  assert.match(j.error.message, /1 email/);
  assert.ok((r.res.text + JSON.stringify(r.res.headers) + guardLedger(ctx)).indexOf(EMAIL) === -1);
  const clean = await send(ctx, say('hello'));
  assert.strictEqual(clean.res.statusCode, 200);
});

test('a value cannot hide behind a JSON escape, a duplicate key, an object key or compression', async function () {
  const ctx = account(makeCtx());
  config.set(ctx, 'proxy.guard', 'mask');
  const escaped = await send(ctx, '{"messages":[{"role":"user","content":"someone\\u0040example.com"}]}');
  assert.strictEqual(JSON.parse(escaped.sent).messages[0].content, '[REDACTED:email]');
  const twice = await send(ctx, '{"system":"' + EMAIL + '","system":"hi","messages":[]}');
  assert.deepStrictEqual(JSON.parse(twice.sent), { system: 'hi', messages: [] });
  const asKey = await send(ctx, '{"input":{"' + EMAIL + '":1,"other@example.com":2}}');
  assert.deepStrictEqual(JSON.parse(asKey.sent), { input: { '[REDACTED:email]': 1, '[REDACTED:email]_': 2 } });
  const packed = await send(ctx, zlib.gzipSync(JSON.stringify(say(EMAIL))), {
    'Content-Encoding': 'gzip',
    'x-keep': '1',
  });
  assert.strictEqual(JSON.parse(packed.sent).messages[0].content, '[REDACTED:email]');
  assert.deepStrictEqual(packed.sentHeaders, { 'x-keep': '1' }, 'the body is plain now, so the header goes');
});

test('a body the guard cannot read is refused in mask and block, and recorded in report', async function () {
  const ctx = account(makeCtx());
  const cases = [
    [Buffer.from([0xff, 0xfe, 0x00, 0x01]), {}],
    [Buffer.from('hello there'), { 'content-encoding': 'gzip' }],
    [Buffer.from('hello there'), { 'content-encoding': 'constructor' }],
  ];
  for (const mode of ['mask', 'block']) {
    config.set(ctx, 'proxy.guard', mode);
    for (const c of cases) {
      const r = await send(ctx, c[0], c[1]);
      assert.strictEqual(r.sent, null, mode);
      assert.strictEqual(r.res.statusCode, 400);
    }
  }
  config.set(ctx, 'proxy.guard', 'report');
  const r = await send(ctx, cases[0][0], {});
  assert.deepStrictEqual(r.sent, cases[0][0]);
  assert.match(guardLedger(ctx), /"reported"[^\n]*not readable/);
});

test('a secret named by its JSON key is found; signed thinking, images and the user id are left alone', async function () {
  const ctx = account(makeCtx());
  config.set(ctx, 'proxy.guard', 'mask');
  const pw = randomOpaque(24);
  const signed = { type: 'thinking', thinking: 'mail ' + EMAIL, signature: 'c2ln' };
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA05321234567AA=' } };
  const r = await send(ctx, {
    metadata: { user_id: 'user_ab05321234567cd' },
    messages: [
      { role: 'assistant', content: [signed, { type: 'tool_use', input: { api_key: pw } }] },
      { role: 'user', content: [image] },
    ],
  });
  const j = JSON.parse(r.sent);
  assert.deepStrictEqual(j.messages[0].content[0], signed);
  assert.strictEqual(j.messages[0].content[1].input.api_key, '[REDACTED:secret]');
  assert.deepStrictEqual(j.messages[1].content[0], image);
  assert.strictEqual(j.metadata.user_id, 'user_ab05321234567cd');
  assert.match(r.res.headers['x-keyflip-guard'], /1 image or file not inspected/);
});

test('source code that only names a credential passes unchanged; an assigned value does not', async function () {
  const ctx = account(makeCtx());
  config.set(ctx, 'proxy.guard', 'mask');
  const code =
    'const token = usage.accessTokenOf(x);\nconst authFailed = hasBrowserAuthFailure;\n{ t: u.cacheTokens1h }';
  assert.strictEqual(JSON.parse((await send(ctx, say(code))).sent).messages[0].content, code);
  const pw = randomOpaque(24);
  const env = JSON.parse((await send(ctx, say('DB_PASSWORD=' + pw))).sent).messages[0].content;
  assert.strictEqual(env, 'DB_PASSWORD=[REDACTED:secret]');
});

test('secretpolicy rules quiet a secret kind only when they name a proxy/ path', async function () {
  const ctx = account(makeCtx());
  config.set(ctx, 'proxy.guard', 'block');
  const key = randomToken('AIza', 35);
  secretpolicy.addRule(ctx, { path: '*', kinds: ['google-api-key'] });
  assert.strictEqual((await send(ctx, say(key))).res.statusCode, 400, 'a history rule is no consent to send it');
  secretpolicy.addRule(ctx, { path: 'proxy/v1/messages', kinds: ['google-api-key'] });
  assert.strictEqual((await send(ctx, say(key))).res.statusCode, 200);
  assert.strictEqual((await send(ctx, say('api_key = ' + key))).res.statusCode, 200, 'the generic shape adds nothing');
  assert.strictEqual((await send(ctx, say(key + ' ' + EMAIL))).res.statusCode, 400);
  assert.strictEqual((await send(ctx, say(randomToken('sk-ant-api03-', 40)))).res.statusCode, 400);
});

test('guardCategories narrows the search; pii-patterns.json adds to it', async function () {
  const ctx = account(makeCtx());
  config.set(ctx, 'proxy.guard', 'mask');
  config.set(ctx, 'proxy.guardCategories', 'phone');
  fs.writeFileSync(
    path.join(ctx.configDir, 'pii-patterns.json'),
    JSON.stringify([{ label: 'project', regex: 'Bluebird' }]),
  );
  const r = await send(ctx, say(EMAIL + ' 0532 123 45 67 Bluebird'));
  assert.strictEqual(JSON.parse(r.sent).messages[0].content, EMAIL + ' [REDACTED:phone] [REDACTED:project]');
  assert.deepStrictEqual(proxyguard.parseCategories('no-such'), proxyguard.DEFAULT_CATEGORIES);
});

test('a config.json broken by a hand edit does not switch a running guard off', async function () {
  const ctx = account(makeCtx());
  config.set(ctx, 'proxy.guard', 'block');
  assert.strictEqual((await send(ctx, say(EMAIL))).res.statusCode, 400);
  fs.writeFileSync(path.join(ctx.configDir, 'config.json'), '{"proxy.guard": "blo');
  assert.strictEqual((await send(ctx, say(EMAIL))).res.statusCode, 400);
});

test('the guard keeps its own categories while config.json is broken', async function () {
  const ctx = account(makeCtx());
  config.set(ctx, 'proxy.guard', 'block');
  config.set(ctx, 'proxy.guardCategories', 'ipv4');
  assert.strictEqual((await send(ctx, say('at 203.0.113.77 now'))).res.statusCode, 400);
  fs.writeFileSync(path.join(ctx.configDir, 'config.json'), '{"proxy.guard": "blo');
  assert.strictEqual((await send(ctx, say('at 203.0.113.77 now'))).res.statusCode, 400);
});

test('a proxy that never saw a readable config.json answers 503 until it is repaired; a missing one is fine', async function () {
  const ctx = account(makeCtx());
  const file = path.join(ctx.configDir, 'config.json');
  for (const broken of ['{"proxy.guard": "block"', '', '[]', 'null']) {
    fs.writeFileSync(file, broken);
    const r = await send(ctx, say(EMAIL));
    assert.strictEqual(r.res.statusCode, 503, broken);
    assert.strictEqual(r.sent, null);
    assert.match(JSON.parse(r.res.text).error.message, /config\.json cannot be read/);
  }
  fs.rmSync(file);
  assert.strictEqual((await send(ctx, say(EMAIL))).res.statusCode, 200);
});

test('a chunked upload is guarded over real sockets and leaves with the right length', async function () {
  const ctx = account(makeCtx());
  const got = [];
  const upstream = http.createServer(function (req, res) {
    let body = '';
    req.on('data', function (c) {
      body += c;
    });
    req.on('end', function () {
      got.push({ headers: req.headers, body: body });
      res.end('{"model":"m"}');
    });
  });
  await new Promise(function (resolve) {
    upstream.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  provider.add(ctx, 'local', { baseUrl: 'http://127.0.0.1:' + upstream.address().port, key: 'FAKE-key' });
  provider.use(ctx, 'local');
  config.set(ctx, 'proxy.guard', 'mask');
  const s = await proxy.serve(ctx, { port: 0 });
  try {
    const status = await new Promise(function (resolve, reject) {
      const req = http.request(
        { host: '127.0.0.1', port: s.port, path: '/v1/messages', method: 'POST' },
        function (res) {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        },
      );
      req.on('error', reject);
      const raw = JSON.stringify(say('mail ' + EMAIL + ' now'));
      const cut = raw.indexOf('@'); // the address is split between two chunks
      req.write(raw.slice(0, cut));
      setImmediate(function () {
        req.end(raw.slice(cut));
      });
    });
    assert.strictEqual(status, 200);
    assert.strictEqual(JSON.parse(got[0].body).messages[0].content, 'mail [REDACTED:email] now');
    assert.strictEqual(got[0].headers['content-length'], String(Buffer.byteLength(got[0].body)));
    assert.strictEqual(got[0].headers['transfer-encoding'], undefined);
  } finally {
    s.server.close();
    upstream.close();
  }
});
