// Tests for src/kiroapikey.js. The login Keychain is faked in memory behind the
// `security` runner seam and the kfkc helper; kiro-cli is a stub shell script.
// No real key or real Keychain item is ever used: values are random per run.
import './setup.js';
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
import { HELPER_SOURCE } from '../src/kiro.js';
import { TOOLS } from '../src/mcp.js';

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
        stdout: args[1] + ' bytes=' + (v || '').length + '\n',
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

test('K1 add by service name and list: default reads NO length and NO stat; --length reads one stat per item', function () {
  const ctx = makeCtx();
  const svc1 = 'kf-test-' + crypto.randomBytes(6).toString('hex');
  const svc2 = 'kf-test-' + crypto.randomBytes(6).toString('hex');
  const key1 = randomKey();
  const key2 = randomKey();
  const e = makeEnv({ [svc1]: key1, [svc2]: key2 });
  const r = ak.addByService(ctx, 'a1', svc1, e.deps);
  assert.strictEqual(r.service, svc1);
  assert.strictEqual(r.owned, false);
  assert.strictEqual(r.bytes, null);
  ak.addByService(ctx, 'a2', svc2, e.deps);
  const f = ak.metaFile(ctx, 'a1');
  assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(f, 'utf8').includes(key1));
  const l = ak.listKeys(ctx, e.deps);
  assert.deepStrictEqual(
    l.map((x) => [x.account, x.service, x.present, x.bytes]),
    [
      ['a1', svc1, true, null],
      ['a2', svc2, true, null],
    ],
  );
  assert.ok(
    e.argvLog.every((a) => !a.includes(' -w') && !a.includes(' -g') && !a.startsWith(FAKE_HELPER + ' stat')),
    'default add/list never read the value or run kfkc stat',
  );
  // --no-length accepted as a no-op
  const lNoLen = ak.listKeys(ctx, Object.assign({ noLength: true }, e.deps));
  assert.deepStrictEqual(
    lNoLen.map((x) => x.bytes),
    [null, null],
  );
  assert.ok(!e.argvLog.some((a) => a.startsWith(FAKE_HELPER + ' stat')), '--no-length runs no stat');
  // --length runs exactly one stat per present item
  const before = e.argvLog.length;
  const lLen = ak.listKeys(ctx, Object.assign({ length: true }, e.deps));
  assert.deepStrictEqual(
    lLen.map((x) => [x.account, x.service, x.present, x.bytes]),
    [
      ['a1', svc1, true, key1.length],
      ['a2', svc2, true, key2.length],
    ],
  );
  const statCalls = e.argvLog.slice(before).filter((a) => a.startsWith(FAKE_HELPER + ' stat '));
  assert.strictEqual(statCalls.length, 2, 'exactly one stat per item when length=true');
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
  assert.strictEqual(r.bytes, null);
  assert.strictEqual(items['keyflip:kiro-apikey:a2'], key);
  assert.ok(!e.argvLog.some((a) => a.startsWith(FAKE_HELPER + ' stat')), 'default addByValue runs no stat');
  const rLen = ak.addByValue(ctx, 'a2b', key + '\n', Object.assign({ length: true }, e.deps));
  assert.strictEqual(rLen.bytes, key.length);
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

test('parseArgs keeps flag values out of positionals and defaults length to false', function () {
  const o = ak.parseArgs(['add', 'a1', '--keychain-service', 'svc', '--timeout', '5', '--delete-item']);
  assert.deepStrictEqual(o.positional, ['add', 'a1']);
  assert.strictEqual(o.keychainService, 'svc');
  assert.strictEqual(o.timeoutS, 5);
  assert.strictEqual(o.deleteItem, true);
  assert.strictEqual(o.length, false);
  assert.strictEqual(o.noLength, false);
  assert.strictEqual(ak.parseArgs(['list', '--length']).length, true);
  const noLen = ak.parseArgs(['list', '--length', '--no-length']);
  assert.strictEqual(noLen.noLength, true);
  assert.strictEqual(noLen.length, false);
});

test('K6 default and --no-length read nothing and notify nothing; --length emits no foreign-service prompt notice', function () {
  const ctx = makeCtx();
  const svc = 'kf-test-' + crypto.randomBytes(6).toString('hex');
  const e = makeEnv({ [svc]: randomKey() });
  const notes = [];
  const r = ak.addByService(ctx, 'y', svc, {
    run: e.run,
    helper: FAKE_HELPER,
    length: true,
    notify: (m) => notes.push(m),
  });
  assert.strictEqual(typeof r.bytes, 'number');
  assert.deepStrictEqual(notes, [], 'kfkc stat refuses foreign items without reading or prompting');

  const e2 = makeEnv({ [svc]: randomKey() });
  const r2 = ak.addByService(ctx, 'z', svc, {
    run: e2.run,
    helper: FAKE_HELPER,
    notify: (m) => notes.push(m),
  });
  assert.strictEqual(r2.bytes, null);
  assert.deepStrictEqual(notes, []);
  assert.ok(!e2.argvLog.some((a) => a.startsWith(FAKE_HELPER)), 'default add never runs the helper');
  const lDef = ak.listKeys(ctx, { run: e2.run, helper: FAKE_HELPER, notify: (m) => notes.push(m) });
  assert.ok(lDef.every((x) => x.bytes === null));
  assert.deepStrictEqual(notes, []);
  assert.ok(!e2.argvLog.some((a) => a.startsWith(FAKE_HELPER)), 'default list never runs the helper');
  const lNoLen = ak.listKeys(ctx, { run: e2.run, helper: FAKE_HELPER, noLength: true });
  assert.ok(lNoLen.every((x) => x.bytes === null));
  assert.ok(!e2.argvLog.some((a) => a.startsWith(FAKE_HELPER)));
  const lLen = ak.listKeys(ctx, { run: e2.run, helper: FAKE_HELPER, length: true, notify: (m) => notes.push(m) });
  assert.ok(lLen.every((x) => typeof x.bytes === 'number'));
  assert.deepStrictEqual(notes, [], 'list --length emits no macOS prompt warning for foreign items');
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
  const deps = { run: realRun, helper: helper, env: env, length: true };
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

test('MCP keyflip_kiro_apikey_list defaults to no length reads and accepts length=true', async function () {
  const tool = TOOLS.find((t) => t.name === 'keyflip_kiro_apikey_list');
  assert.ok(tool, 'keyflip_kiro_apikey_list exists');
  assert.strictEqual(tool.inputSchema.properties.length.type, 'boolean');
  assert.deepStrictEqual(tool.inputSchema.required, []);
  const ctx = makeCtx();
  fs.mkdirSync(ak.metaDir(ctx), { recursive: true });
  fs.writeFileSync(
    ak.metaFile(ctx, 'm1'),
    JSON.stringify({ account: 'm1', service: 'keyflip:kiro-apikey:m1', owned: true }),
    { mode: 0o600 },
  );
  ctx.run = () => ({ code: 0, stdout: '', stderr: '', error: null, timedOut: false });
  const res = await tool.run(ctx, {});
  assert.strictEqual(res.apikeys.length, 1);
  assert.strictEqual(res.apikeys[0].bytes, null);
});

test('MCP keyflip_kiro_apikey_list length=true reads the length of an owned item once, never of a foreign one', async function () {
  const tool = TOOLS.find((t) => t.name === 'keyflip_kiro_apikey_list');
  const ctx = makeCtx();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-akey-mcp-'));
  const log = path.join(dir, 'log');
  // the helper as ensureHelper finds it: the source of today beside a program that can be run
  fs.writeFileSync(path.join(dir, 'kfkc.c'), HELPER_SOURCE);
  // like the real one it refuses an item it did not make, before any read
  fs.writeFileSync(
    path.join(dir, 'kfkc'),
    '#!/bin/sh\ncase "$2" in keyflip:*) ;; *) echo "$2: not owned" >&2; exit 6;; esac\n' +
      'echo "$@" >> "' +
      log +
      '"\necho "$2 bytes=7"\n',
    { mode: 0o755 },
  );
  const listed = [];
  const run = function (cmd, args, input, opts) {
    if (cmd === SECURITY) {
      listed.push(args.includes('-w'));
      return { code: 0, stdout: '', stderr: '', error: null, timedOut: false };
    }
    return realRun(cmd, args, input, opts);
  };
  fs.mkdirSync(ak.metaDir(ctx), { recursive: true });
  for (const [account, service] of [
    ['m1', 'keyflip:kiro-apikey:m1'],
    ['m2', 'kf-test-foreign-item'],
  ])
    fs.writeFileSync(ak.metaFile(ctx, account), JSON.stringify({ account, service, owned: account === 'm1' }));
  const before = { d: process.env.KEYFLIP_HELPER_DIR, k: process.env.KEYFLIP_KEYCHAIN_FILE };
  process.env.KEYFLIP_HELPER_DIR = dir;
  process.env.KEYFLIP_KEYCHAIN_FILE = path.join(dir, 'k.keychain-db');
  ctx.run = run;
  try {
    const none = await tool.run(ctx, { length: false });
    assert.deepStrictEqual(
      none.apikeys.map((k) => k.bytes),
      [null, null],
    );
    assert.ok(!fs.existsSync(log), 'length=false starts no helper');
    const res = await tool.run(ctx, { length: true });
    assert.deepStrictEqual(
      res.apikeys.map((k) => [k.account, k.bytes]),
      [
        ['m1', 7],
        ['m2', null],
      ],
    );
    assert.deepStrictEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['stat keyflip:kiro-apikey:m1']);
    assert.ok(!listed.includes(true), 'no `security -w`');
  } finally {
    for (const [name, v] of [
      ['KEYFLIP_HELPER_DIR', before.d],
      ['KEYFLIP_KEYCHAIN_FILE', before.k],
    ])
      if (v === undefined) delete process.env[name];
      else process.env[name] = v;
  }
});

test('testKey ownedOnly (the MCP tool without consent): a foreign item is never read, an owned one is tested', function () {
  const ctx = makeCtx();
  const key = randomKey();
  const e = makeEnv({ 'kf-test-foreign-item': key });
  ak.addByService(ctx, 'f1', 'kf-test-foreign-item', e.deps);
  const r = ak.testKey(ctx, 'f1', { ownedOnly: true }, e.deps);
  assert.strictEqual(r.pass, false);
  assert.strictEqual(r.category, 'not readable without a permission window');
  assert.ok(!e.argvLog.some((a) => a.includes(' -w')), 'no `security -w`');
  ak.addByValue(ctx, 'o1', key, e.deps);
  const env = Object.assign({}, process.env, {
    STUB_EXPECT: key,
    STUB_MODE: 'ok',
    STUB_ENVLOG: path.join(ctx.configDir, 'env.log'),
  });
  const deps = Object.assign({ kiroCli: makeStub(ctx.configDir), env: env }, e.deps);
  assert.strictEqual(ak.testKey(ctx, 'o1', { ownedOnly: true }, deps).pass, true);
});
