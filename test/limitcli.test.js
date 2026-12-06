import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { makeCtx } from './helpers.js';
import { limitCli, USAGE } from '../src/limitcli.js';

function makeIo() {
  const printed = [];
  const failed = [];
  return {
    JSON_MODE: false,
    printed: printed,
    failed: failed,
    print: function (msg) {
      printed.push(msg);
    },
    fail: function (msg) {
      failed.push(msg);
    },
  };
}

async function withTempCtx(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-limitcli-'));
  const ctx = makeCtx({ home: dir });
  try {
    return await fn(ctx, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function captureStdoutAndExit(fn) {
  const origWrite = process.stdout.write;
  const prevExitCode = process.exitCode;
  let stdout = '';
  process.stdout.write = function (chunk) {
    stdout += typeof chunk === 'string' ? chunk : String(chunk);
    return true;
  };
  try {
    await fn();
    return { stdout: stdout, exitCode: process.exitCode };
  } finally {
    process.stdout.write = origWrite;
    process.exitCode = prevExitCode;
  }
}

test('limitCli: no sub and help print USAGE', async function () {
  await withTempCtx(async function (ctx) {
    for (const args of [[], ['help'], ['--help'], ['-h']]) {
      const io = makeIo();
      await limitCli(ctx, args, io);
      assert.deepStrictEqual(io.printed, [USAGE]);
      assert.deepStrictEqual(io.failed, []);
    }
  });
});

test('limitCli: detect with a usage-limit file sets process.exitCode to 0', async function () {
  await withTempCtx(async function (ctx, dir) {
    const file = path.join(dir, 'limit.log');
    fs.writeFileSync(file, "working...\nYou've hit your limit · resets 3pm (UTC)\n");
    const io = makeIo();
    const res = await captureStdoutAndExit(function () {
      return limitCli(ctx, ['detect', '--file', file], io);
    });
    assert.strictEqual(res.exitCode, 0);
    assert.deepStrictEqual(io.failed, []);
    const parsed = JSON.parse(res.stdout);
    assert.strictEqual(parsed.limit, true);
    assert.strictEqual(parsed.kind, 'quota');
  });
});

test('limitCli: detect with ordinary text sets process.exitCode to 1', async function () {
  await withTempCtx(async function (ctx, dir) {
    const file = path.join(dir, 'ordinary.log');
    fs.writeFileSync(file, 'All tasks finished cleanly.\n');
    const io = makeIo();
    const res = await captureStdoutAndExit(function () {
      return limitCli(ctx, ['detect', '--file', file], io);
    });
    assert.strictEqual(res.exitCode, 1);
    assert.deepStrictEqual(io.failed, []);
    const parsed = JSON.parse(res.stdout);
    assert.strictEqual(parsed.limit, false);
    assert.strictEqual(parsed.kind, null);
  });
});

test('limitCli: detect with unreadable file calls io.fail', async function () {
  await withTempCtx(async function (ctx, dir) {
    const io = makeIo();
    await limitCli(ctx, ['detect', '--file', path.join(dir, 'does-not-exist.log')], io);
    assert.strictEqual(io.failed.length, 1);
    assert.match(io.failed[0], /cannot read/);
    assert.deepStrictEqual(io.printed, []);
  });
});

test('limitCli: next without --from calls io.fail', async function () {
  await withTempCtx(async function (ctx) {
    const io = makeIo();
    await limitCli(ctx, ['next'], io);
    assert.deepStrictEqual(io.failed, [USAGE]);
    assert.deepStrictEqual(io.printed, []);
  });
});

test('limitCli: switch without --from calls io.fail without executing switch', async function () {
  await withTempCtx(async function (ctx) {
    const io = makeIo();
    await limitCli(ctx, ['switch'], io);
    assert.deepStrictEqual(io.failed, [USAGE]);
    assert.deepStrictEqual(io.printed, []);
  });
});

test('limitCli: unknown subcommand calls io.fail', async function () {
  await withTempCtx(async function (ctx) {
    const io = makeIo();
    await limitCli(ctx, ['bogus'], io);
    assert.deepStrictEqual(io.failed, [USAGE]);
    assert.deepStrictEqual(io.printed, []);
  });
});
