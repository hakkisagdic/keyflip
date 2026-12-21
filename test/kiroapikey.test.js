// Tests for src/kiroapikey.js. The login Keychain is faked in memory behind the
// `security` runner seam and the kfkc helper; kiro-cli is a stub shell script.
// No real key or real Keychain item is ever used: values are random per run.
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Worker } from 'node:worker_threads';
import { run as realRun } from '../src/exec.js';
import { SECURITY } from '../src/stores/keychain.js';
import * as ak from '../src/kiroapikey.js';

const FAKE_HELPER = '/fake/kfkc';

function makeCtx() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-akey-'));
  return { home: home, platform: 'darwin', configDir: path.join(home, 'cfg'), now: () => '2026-11-17T12:00:00.000Z' };
}

function randomKey() {
  return 'tk_' + crypto.randomBytes(18).toString('hex');
}

// In-memory Keychain + argv log. `items` maps service -> value.
function makeEnv(items) {
  const argvLog = [];
  const run = function (cmd, args, input, opts) {
    argvLog.push([cmd].concat(args || []).join(' '));
    if (cmd === SECURITY) {
      if (args[0] === '-i') {
        const sm = /-s "([^"]*)"/.exec(input);
        const xm = /-X ([0-9a-f]+)/.exec(input);
        items[sm[1]] = Buffer.from(xm[1], 'hex').toString('utf8');
        return { code: 0, stdout: '', stderr: '', error: null, timedOut: false };
      }
      const svc = args[args.indexOf('-s') + 1];
      if (args[0] === 'find-generic-password') {
        if (!(svc in items)) return { code: 44, stdout: '', stderr: 'not found', error: null, timedOut: false };
        const out = args.indexOf('-w') !== -1 ? items[svc] + '\n' : 'keychain: attributes only\n';
        return { code: 0, stdout: out, stderr: '', error: null, timedOut: false };
      }
      if (args[0] === 'delete-generic-password') {
        delete items[svc];
        return { code: 0, stdout: '', stderr: '', error: null, timedOut: false };
      }
    }
    if (cmd === FAKE_HELPER && args[0] === 'put') {
      items[args[1]] = input;
      return { code: 0, stdout: 'put\n', stderr: '', error: null, timedOut: false };
    }
    if (cmd === FAKE_HELPER && args[0] === 'del') {
      delete items[args[1]];
      return { code: 0, stdout: '', stderr: '', error: null, timedOut: false };
    }
    if (cmd === FAKE_HELPER && args[0] === 'get') {
      const g = items[args[1]];
      return { code: g === undefined ? 4 : 0, stdout: g || '', stderr: '', error: null, timedOut: false };
    }
    if (cmd === FAKE_HELPER) {
      const v = items[args[1]];
      return {
        code: v === undefined ? 4 : 0,
        stdout: 'x bytes=' + (v || '').length + ' sha=abcdef012345\n',
        stderr: '',
        error: null,
        timedOut: false,
      };
    }
    return realRun(cmd, args, input, opts);
  };
  return { run, argvLog, deps: { run: run, helper: FAKE_HELPER } };
}

function makeStub(dir) {
  const f = path.join(dir, 'kiro-cli-stub.sh');
  fs.writeFileSync(
    f,
    [
      '#!/bin/sh',
      'env | cut -d= -f1 > "$STUB_ENVLOG"',
      'if [ "$KIRO_API_KEY" != "$STUB_EXPECT" ]; then echo "invalid api key" >&2; exit 1; fi',
      'case "$STUB_MODE" in',
      '  reject) echo "401 unauthorized" >&2; exit 1;;',
      '  plan) echo "your plan is not eligible for api keys" >&2; exit 1;;',
      '  sleep) sleep 5;;',
      'esac',
      'echo OK',
      'echo "Credits used: 0.02"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  return f;
}

function allFiles(dir) {
  const out = [];
  (function walk(d) {
    fs.readdirSync(d, { withFileTypes: true }).forEach(function (e) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(p);
    });
  })(dir);
  return out;
}

test('K1 add by service name: meta is 0600 and holds no value; list shows present and length', function () {
  const ctx = makeCtx();
  const svc = 'kf-test-' + crypto.randomBytes(6).toString('hex');
  const key = randomKey();
  const e = makeEnv({ [svc]: key });
  const r = ak.addByService(ctx, 'a1', svc, e.deps);
  assert.strictEqual(r.service, svc);
  assert.strictEqual(r.owned, false);
  const f = ak.metaFile(ctx, 'a1');
  assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(f, 'utf8').includes(key));
  const l = ak.listKeys(ctx, e.deps);
  assert.deepStrictEqual(
    l.map((x) => [x.account, x.service, x.present, x.bytes]),
    [['a1', svc, true, key.length]],
  );
  assert.ok(
    e.argvLog.every((a) => !a.includes(' -w') && !a.includes(' -g')),
    'add/list never read the value',
  );
});

test('K2 add with a missing service fails and records nothing', function () {
  const ctx = makeCtx();
  const e = makeEnv({});
  assert.throws(() => ak.addByService(ctx, 'a1', 'kf-test-absent', e.deps), /no Keychain item/);
  assert.ok(!fs.existsSync(ak.metaFile(ctx, 'a1')));
  assert.throws(() => ak.addByService(ctx, '../x', 'kf-test-absent', e.deps), /invalid account name/);
});

test('K3 the hold prefix is refused by add, test and remove --delete-item', function () {
  const ctx = makeCtx();
  const svc = 'kiro-api-hold:something';
  const items = { [svc]: randomKey() };
  const e = makeEnv(items);
  assert.throws(() => ak.addByService(ctx, 'h', svc, e.deps), /refused/);
  // a hand-edited meta pointing at the hold item is still refused
  fs.mkdirSync(ak.metaDir(ctx), { recursive: true });
  fs.writeFileSync(ak.metaFile(ctx, 'h'), JSON.stringify({ account: 'h', service: svc, owned: true }));
  assert.throws(() => ak.testKey(ctx, 'h', {}, e.deps), /refused/);
  assert.throws(() => ak.removeKey(ctx, 'h', { deleteItem: true }, e.deps), /refused/);
  assert.ok(svc in items, 'the item is untouched');
  assert.ok(!e.argvLog.some((a) => a.includes(svc)), 'the hold item was never even queried');
});

test('K4 add from stdin creates a keyflip-owned item; no value in argv, meta or errors', function () {
  const ctx = makeCtx();
  const key = randomKey();
  const items = {};
  const e = makeEnv(items);
  const r = ak.addByValue(ctx, 'a2', key + '\n', e.deps);
  assert.strictEqual(r.service, 'keyflip:kiro-apikey:a2');
  assert.strictEqual(r.owned, true);
  assert.strictEqual(items['keyflip:kiro-apikey:a2'], key);
  assert.ok(!e.argvLog.join('\n').includes(key), 'value never in argv');
  assert.ok(!fs.readFileSync(ak.metaFile(ctx, 'a2'), 'utf8').includes(key));
  assert.throws(() => ak.addByValue(ctx, 'a3', '\n', e.deps), /empty/);
});

function stubEnv(dir, key, mode) {
  return {
    PATH: process.env.PATH,
    HOME: dir,
    STUB_EXPECT: key,
    STUB_MODE: mode || 'ok',
    STUB_ENVLOG: path.join(dir, 'envlog'),
    AWS_PROFILE: 'leak',
    KIRO_OTHER: 'leak',
  };
}

test('K5 test PASS: key reaches the child as KIRO_API_KEY only, other KIRO_/AWS_ cleared', function () {
  const ctx = makeCtx();
  const key = randomKey();
  const svc = 'kf-test-' + crypto.randomBytes(6).toString('hex');
  const e = makeEnv({ [svc]: key });
  ak.addByService(ctx, 'a1', svc, e.deps);
  const stub = makeStub(ctx.home);
  const r = ak.testKey(
    ctx,
    'a1',
    { timeoutS: 20 },
    Object.assign({}, e.deps, { kiroCli: stub, env: stubEnv(ctx.home, key) }),
  );
  assert.strictEqual(r.pass, true);
  assert.match(r.credits, /Credits used/);
  const names = fs.readFileSync(path.join(ctx.home, 'envlog'), 'utf8').split('\n');
  assert.ok(names.includes('KIRO_API_KEY'));
  assert.ok(!names.includes('AWS_PROFILE') && !names.includes('KIRO_OTHER'));
  assert.ok(
    !e.argvLog
      .filter((a) => a.includes('kiro-cli-stub'))
      .join('')
      .includes(key),
  );
});

test('K6 test categories: rejected, plan not eligible, timeout, key missing', function () {
  const ctx = makeCtx();
  const key = randomKey();
  const svc = 'kf-test-' + crypto.randomBytes(6).toString('hex');
  const items = { [svc]: key };
  const e = makeEnv(items);
  ak.addByService(ctx, 'a1', svc, e.deps);
  const stub = makeStub(ctx.home);
  const cat = function (mode) {
    return ak.testKey(
      ctx,
      'a1',
      // only the sleeping stub is meant to hit the timer; every other mode
      // answers at once and gets a generous limit so machine load cannot win
      { timeoutS: mode === 'sleep' ? 1 : 60 },
      Object.assign({}, e.deps, { kiroCli: stub, env: stubEnv(ctx.home, key, mode) }),
    );
  };
  assert.strictEqual(cat('reject').category, 'rejected');
  assert.strictEqual(cat('plan').category, 'plan not eligible');
  assert.strictEqual(cat('sleep').category, 'timeout');
  assert.strictEqual(cat('reject').pass, false);
  delete items[svc];
  const miss = ak.testKey(ctx, 'a1', {}, Object.assign({}, e.deps, { kiroCli: stub }));
  assert.strictEqual(miss.category, 'key missing');
  assert.strictEqual(miss.pass, false);
});

test('K7 remove keeps a foreign item; --delete-item deletes only a keyflip-owned one', function () {
  const ctx = makeCtx();
  const svc = 'kf-test-' + crypto.randomBytes(6).toString('hex');
  const items = { [svc]: randomKey() };
  const e = makeEnv(items);
  ak.addByService(ctx, 'a1', svc, e.deps);
  ak.addByValue(ctx, 'a2', randomKey(), e.deps);
  assert.throws(() => ak.removeKey(ctx, 'a1', { deleteItem: true }, e.deps), /refused/);
  assert.ok(fs.existsSync(ak.metaFile(ctx, 'a1')), 'refusal leaves the reference');
  assert.ok(svc in items);
  const r1 = ak.removeKey(ctx, 'a1', {}, e.deps);
  assert.strictEqual(r1.itemDeleted, false);
  assert.ok(svc in items, 'foreign item stays');
  assert.ok(!fs.existsSync(ak.metaFile(ctx, 'a1')));
  // an owned-looking meta whose service lacks the keyflip prefix is still refused
  fs.writeFileSync(ak.metaFile(ctx, 'a4'), JSON.stringify({ account: 'a4', service: svc, owned: true }));
  assert.throws(() => ak.removeKey(ctx, 'a4', { deleteItem: true }, e.deps), /refused/);
  assert.ok(svc in items);
  const r2 = ak.removeKey(ctx, 'a2', { deleteItem: true }, e.deps);
  assert.strictEqual(r2.itemDeleted, true);
  assert.ok(!('keyflip:kiro-apikey:a2' in items));
});

test('K8 leak guard: the value appears in no result, error text, config file or logged argv', function () {
  const ctx = makeCtx();
  const key = randomKey();
  const svc = 'kf-test-' + crypto.randomBytes(6).toString('hex');
  const items = { [svc]: key };
  const e = makeEnv(items);
  const seen = [];
  const take = (x) => seen.push(typeof x === 'string' ? x : JSON.stringify(x));
  take(ak.addByService(ctx, 'a1', svc, e.deps));
  take(ak.addByValue(ctx, 'a2', key, e.deps));
  take(ak.listKeys(ctx, e.deps));
  const stub = makeStub(ctx.home);
  ['ok', 'reject', 'plan', 'sleep'].forEach(function (mode) {
    take(
      ak.testKey(
        ctx,
        'a1',
        { timeoutS: mode === 'sleep' ? 1 : 60 },
        Object.assign({}, e.deps, { kiroCli: stub, env: stubEnv(ctx.home, mode === 'reject' ? 'other' : key, mode) }),
      ),
    );
  });
  // a stub that echoes the key on failure must be redacted out of the result
  const echo = path.join(ctx.home, 'echo.sh');
  fs.writeFileSync(echo, '#!/bin/sh\necho "bad key $KIRO_API_KEY" >&2\nexit 1\n', { mode: 0o755 });
  const echoed = ak.testKey(
    ctx,
    'a1',
    { timeoutS: 5 },
    Object.assign({}, e.deps, { kiroCli: echo, env: { PATH: process.env.PATH } }),
  );
  take(echoed);
  assert.ok(echoed.detail.includes('[REDACTED]'));
  [
    () => ak.addByService(ctx, 'a9', 'missing', e.deps),
    () => ak.removeKey(ctx, 'a1', { deleteItem: true }, e.deps),
  ].forEach(function (f) {
    try {
      f();
    } catch (err) {
      take(err.message);
    }
  });
  take(e.argvLog.join('\n'));
  allFiles(ctx.configDir).forEach((f) => take(fs.readFileSync(f, 'utf8')));
  seen.forEach(function (s) {
    assert.ok(!s.includes(key), 'value leaked');
  });
});

test('parseArgs keeps flag values out of positionals', function () {
  const o = ak.parseArgs(['add', 'a1', '--keychain-service', 'svc', '--timeout', '5', '--delete-item']);
  assert.deepStrictEqual(o.positional, ['add', 'a1']);
  assert.strictEqual(o.keychainService, 'svc');
  assert.strictEqual(o.timeoutS, 5);
  assert.strictEqual(o.deleteItem, true);
});

test('K6 a foreign item: the notice comes BEFORE the length read; --no-length reads nothing and notifies nothing', function () {
  const ctx = makeCtx();
  const svc = 'kf-test-' + crypto.randomBytes(6).toString('hex');
  const e = makeEnv({ [svc]: randomKey() });
  const events = [];
  const run = function (cmd, args, input, opts) {
    events.push(cmd === FAKE_HELPER ? 'stat' : 'other');
    return e.run(cmd, args, input, opts);
  };
  const r = ak.addByService(ctx, 'y', svc, {
    run: run,
    helper: FAKE_HELPER,
    notify: function (m) {
      events.push('notice');
      assert.match(m, /macOS will ask once/);
    },
  });
  assert.ok(events.indexOf('notice') !== -1 && events.indexOf('notice') < events.indexOf('stat'));
  assert.strictEqual(typeof r.bytes, 'number');

  const e2 = makeEnv({ [svc]: randomKey() });
  const notes = [];
  const r2 = ak.addByService(ctx, 'z', svc, {
    run: e2.run,
    helper: FAKE_HELPER,
    noLength: true,
    notify: (m) => notes.push(m),
  });
  assert.strictEqual(r2.bytes, null);
  assert.deepStrictEqual(notes, []);
  assert.ok(!e2.argvLog.some((a) => a.startsWith(FAKE_HELPER)), 'the helper never ran');
  const l = ak.listKeys(ctx, { run: e2.run, helper: FAKE_HELPER, noLength: true });
  assert.ok(l.every((x) => x.bytes === null));
  assert.ok(!e2.argvLog.some((a) => a.startsWith(FAKE_HELPER)));
});

test('owned keys are written, read and deleted by the helper, never by `security -i` or -w', function () {
  const ctx = makeCtx();
  const key = randomKey();
  const e = makeEnv({});
  ak.addByValue(ctx, 'o1', key + '\n', e.deps);
  assert.ok(e.argvLog.some((a) => a === FAKE_HELPER + ' put keyflip:kiro-apikey:o1 kiro-apikey'));
  assert.ok(!e.argvLog.some((a) => a.includes('/usr/bin/security')), 'security never used for owned items');
  assert.ok(
    e.argvLog.every((a) => !a.includes(key)),
    'value never in argv',
  );
  ak.removeKey(ctx, 'o1', { deleteItem: true }, e.deps);
  assert.ok(e.argvLog.some((a) => a === FAKE_HELPER + ' del keyflip:kiro-apikey:o1'));
});

test('K2b a confined keychain: the real runner never asks the helper for the length of a foreign item', function () {
  const ctx = makeCtx();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-akey-h-'));
  const mark = path.join(dir, 'called');
  const helper = path.join(dir, 'kfkc');
  fs.writeFileSync(helper, '#!/bin/sh\necho "$@" >> "' + mark + '"\necho bytes=7\n', { mode: 0o755 });
  const env = Object.assign({}, process.env, { KEYFLIP_KEYCHAIN_FILE: path.join(dir, 'k.keychain-db') });
  const deps = { run: realRun, helper: helper, env: env, noLength: false };
  assert.strictEqual(ak._itemLength(ctx, 'kf-test-foreign-x', deps), null);
  assert.ok(!fs.existsSync(mark), 'no helper call for a foreign item');
  assert.strictEqual(ak._itemLength(ctx, ak.OWNED_PREFIX + 'a2', deps), 7);
  assert.ok(fs.existsSync(mark), 'an owned item is still measured');
});

function startQuotaFixtureServer() {
  const workerCode = `
    const http = require('node:http');
    const { parentPort } = require('node:worker_threads');
    const routes = {
      '/overage-400': {
        status: 400,
        headers: { 'x-amzn-requestid': 'req-hdr-0001-aaaa-bbbb-000000000001' },
        body: JSON.stringify({
          __type: 'com.amazon.aws.codewhisperer#ServiceQuotaExceededException',
          message: 'You have reached the limit for overages',
          reason: 'OVERAGE_REQUEST_LIMIT_EXCEEDED',
          requestId: 'req-body-1111-2222-3333-444444444444',
        }),
      },
      '/overage-only': {
        status: 400,
        body: JSON.stringify({
          message: 'Monthly overage cap reached',
          request_id: 'req-body-5555-6666-7777-888888888888',
        }),
      },
      '/quota-only': {
        status: 400,
        body: JSON.stringify({
          __type: 'ServiceQuotaExceededException',
          message: 'Account quota limit reached',
          'x-amz-request-id': 'req-body-9999-aaaa-bbbb-cccccccccccc',
        }),
      },
      '/reason-code': {
        status: 400,
        body: JSON.stringify({
          reason: 'OVERAGE_REQUEST_LIMIT_EXCEEDED',
          'request-id': 'req-body-dddd-eeee-ffff-000000000002',
        }),
      },
      '/single-long-line': {
        status: 400,
        body:
          'SINGLE-LINE-PREAMBLE-' +
          'x'.repeat(420) +
          ' ServiceQuotaExceededException OVERAGE_REQUEST_LIMIT_EXCEEDED requestId=req-single-9999-0000',
      },
      '/rejected-401': {
        status: 401,
        body: JSON.stringify({ message: '401 Unauthorized: invalid api key' }),
      },
      '/rejected-403': {
        status: 403,
        body: JSON.stringify({ message: '403 Forbidden: access denied' }),
      },
      '/plan-400': {
        status: 400,
        body: JSON.stringify({ message: 'Your plan is not eligible for API keys' }),
      },
      '/generic-400': {
        status: 400,
        body: JSON.stringify({
          __type: 'ValidationException',
          message: 'Bad request payload',
          requestId: 'req-generic-400-id',
        }),
      },
      '/server-500': {
        status: 500,
        body: JSON.stringify({
          message: 'Internal server error',
          requestId: 'req-server-500-id',
        }),
      },
      '/server-503': {
        status: 503,
        body: JSON.stringify({
          message: 'Service temporarily unavailable',
          requestId: 'req-server-503-id',
        }),
      },
    };
    const server = http.createServer((req, res) => {
      const hit = routes[req.url];
      if (!hit) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      const headers = Object.assign({ 'content-type': 'application/json' }, hit.headers || {});
      res.writeHead(hit.status, headers);
      res.end(hit.body);
    });
    server.listen(0, '127.0.0.1', () => {
      parentPort.postMessage({ port: server.address().port });
    });
    parentPort.on('message', (msg) => {
      if (msg === 'close') {
        server.close(() => process.exit(0));
      }
    });
  `;
  const worker = new Worker(workerCode, { eval: true });
  return new Promise(function (resolve, reject) {
    worker.once('message', function (msg) {
      resolve({
        port: msg.port,
        close: function () {
          worker.postMessage('close');
          return worker.terminate();
        },
      });
    });
    worker.once('error', reject);
  });
}

function makeHttpStub(dir) {
  const script = path.join(dir, 'kiro-http-stub.mjs');
  const bin = path.join(dir, 'kiro-http-stub.sh');
  fs.writeFileSync(
    script,
    [
      "import http from 'node:http';",
      'const url = process.env.STUB_URL;',
      'const key = process.env.KIRO_API_KEY || "";',
      'if (key !== process.env.STUB_EXPECT) {',
      '  process.stderr.write("401 unauthorized: unexpected key\\n");',
      '  process.exit(1);',
      '}',
      'http.get(url, { headers: { "x-api-key": key } }, (res) => {',
      '  const chunks = [];',
      '  res.on("data", (c) => chunks.push(c));',
      '  res.on("end", () => {',
      '    const body = Buffer.concat(chunks).toString("utf8");',
      '    if (process.env.STUB_SINGLE_LINE === "1") {',
      '      process.stderr.write(body + "\\n");',
      '    } else {',
      '      for (let i = 1; i <= 10; i++) {',
      '        process.stderr.write("PREAMBLE-LINE-" + String(i).padStart(2, "0") + " " + ".".repeat(40) + "\\n");',
      '      }',
      '      process.stderr.write("HTTP " + res.statusCode + "\\n");',
      '      if (res.headers["x-amzn-requestid"]) {',
      '        process.stderr.write("x-amzn-requestid: " + res.headers["x-amzn-requestid"] + "\\n");',
      '      }',
      '      process.stderr.write(body + "\\n");',
      '    }',
      '    process.exit(res.statusCode >= 200 && res.statusCode < 300 ? 0 : 1);',
      '  });',
      '}).on("error", (e) => {',
      '  process.stderr.write("stub transport error: " + e.message + "\\n");',
      '  process.exit(1);',
      '});',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(bin, '#!/bin/sh\nexec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(script) + '\n', {
    mode: 0o755,
  });
  return bin;
}

test('K9 quota exhausted: 400 overage/quota responses classify as quota exhausted, show tail detail, mask requestId, and preserve other 4xx/5xx', async function () {
  const ctx = makeCtx();
  const key = 'FAKE-kiro-apikey-quota-test';
  const svc = 'kf-test-quota-' + crypto.randomBytes(6).toString('hex');
  const e = makeEnv({ [svc]: key });
  ak.addByService(ctx, 'a1', svc, e.deps);
  const stub = makeHttpStub(ctx.home);
  const srv = await startQuotaFixtureServer();
  const runCase = function (route, extraEnv) {
    return ak.testKey(
      ctx,
      'a1',
      { timeoutS: 30 },
      Object.assign({}, e.deps, {
        kiroCli: stub,
        env: Object.assign(
          {
            PATH: process.env.PATH,
            HOME: ctx.home,
            STUB_EXPECT: key,
            STUB_URL: 'http://127.0.0.1:' + srv.port + route,
          },
          extraEnv || {},
        ),
      }),
    );
  };
  try {
    const overage400 = runCase('/overage-400');
    assert.strictEqual(overage400.pass, false);
    assert.strictEqual(overage400.category, 'quota exhausted');
    assert.ok(overage400.detail.length <= 400, 'detail stays within 400 chars');
    assert.ok(!overage400.detail.includes('PREAMBLE-LINE-01'), 'detail drops the leading >400-char preamble');
    assert.ok(overage400.detail.includes('OVERAGE_REQUEST_LIMIT_EXCEEDED'), 'detail preserves reason from tail');
    assert.ok(
      overage400.detail.includes('You have reached the limit for overages'),
      'detail preserves message from tail',
    );
    assert.ok(
      !overage400.detail.includes('req-body-1111-2222-3333-444444444444'),
      'JSON requestId is masked in detail',
    );
    assert.ok(
      !overage400.detail.includes('req-hdr-0001-aaaa-bbbb-000000000001'),
      'header x-amzn-requestid is masked in detail',
    );
    assert.ok(overage400.detail.includes('[REDACTED]'), 'masked requestId shows [REDACTED]');
    assert.ok(!overage400.detail.includes(key), 'fake key never leaks into detail');

    const overageOnly = runCase('/overage-only');
    assert.strictEqual(overageOnly.pass, false);
    assert.strictEqual(overageOnly.category, 'quota exhausted');
    assert.ok(!overageOnly.detail.includes('req-body-5555-6666-7777-888888888888'));
    assert.ok(overageOnly.detail.includes('[REDACTED]'));

    const quotaOnly = runCase('/quota-only');
    assert.strictEqual(quotaOnly.pass, false);
    assert.strictEqual(quotaOnly.category, 'quota exhausted');
    assert.ok(!quotaOnly.detail.includes('req-body-9999-aaaa-bbbb-cccccccccccc'));
    assert.ok(quotaOnly.detail.includes('[REDACTED]'));

    const reasonCode = runCase('/reason-code');
    assert.strictEqual(reasonCode.pass, false);
    assert.strictEqual(reasonCode.category, 'quota exhausted');
    assert.ok(!reasonCode.detail.includes('req-body-dddd-eeee-ffff-000000000002'));
    assert.ok(reasonCode.detail.includes('[REDACTED]'));

    const singleLong = runCase('/single-long-line', { STUB_SINGLE_LINE: '1' });
    assert.strictEqual(singleLong.pass, false);
    assert.strictEqual(singleLong.category, 'quota exhausted');
    assert.ok(singleLong.detail.length <= 400);
    assert.ok(!singleLong.detail.includes('SINGLE-LINE-PREAMBLE-'));
    assert.ok(singleLong.detail.includes('OVERAGE_REQUEST_LIMIT_EXCEEDED'));
    assert.ok(!singleLong.detail.includes('req-single-9999-0000'));
    assert.ok(singleLong.detail.includes('[REDACTED]'));

    assert.strictEqual(runCase('/rejected-401').category, 'rejected');
    assert.strictEqual(runCase('/rejected-403').category, 'rejected');
    assert.strictEqual(runCase('/plan-400').category, 'plan not eligible');

    const generic400 = runCase('/generic-400');
    assert.strictEqual(generic400.category, 'failed');
    assert.ok(!generic400.detail.includes('req-generic-400-id'));
    assert.ok(generic400.detail.includes('Bad request payload'));

    const err500 = runCase('/server-500');
    assert.strictEqual(err500.category, 'failed');
    assert.ok(!err500.detail.includes('req-server-500-id'));

    const err503 = runCase('/server-503');
    assert.strictEqual(err503.category, 'failed');
    assert.ok(!err503.detail.includes('req-server-503-id'));
  } finally {
    await srv.close();
  }
});
