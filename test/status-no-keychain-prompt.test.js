// Default `keyflip status` and `keyflip failover status` on macOS must never perform a
// prompt-capable Keychain read (`security ... -w/-g` or `kfkc stat/cmp/get`), even when
// an injected `run` runner is supplied as a test seam or browsers are installed.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import { main as cliMain } from '../src/cli.js';
import * as browserswitch from '../src/browserswitch.js';
import { TOOLS } from '../src/mcp.js';

function makeRecordingRunner() {
  const calls = [];
  const run = function (cmd, args) {
    const argv = Array.isArray(args) ? args : [];
    const base = path.basename(String(cmd || ''));
    calls.push({ cmd: String(cmd || ''), base: base, args: argv.slice() });
    if (base === 'security' && (argv.includes('-w') || argv.includes('-g'))) {
      throw new Error('prompt-capable security call on default path: ' + [cmd].concat(argv).join(' '));
    }
    if (base === 'kfkc' && ['stat', 'cmp', 'get'].includes(argv[0])) {
      throw new Error('prompt-capable kfkc read on default path: ' + [cmd].concat(argv).join(' '));
    }
    if (base === 'security') return { code: 44, stdout: '', stderr: 'not found' };
    return { code: 0, stdout: '', stderr: '' };
  };
  return { run, calls };
}

function seedInstalledChrome(home) {
  const cookiesDir = path.join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'Default');
  fs.mkdirSync(cookiesDir, { recursive: true });
  fs.writeFileSync(path.join(cookiesDir, 'Cookies'), '');
}

async function runCli(argv, ctx) {
  const out = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const prevExit = process.exitCode;
  process.stdout.write = function (c, enc, cb) {
    if (typeof c === 'string') {
      out.push(c);
      if (typeof enc === 'function') enc();
      else if (typeof cb === 'function') cb();
      return true;
    }
    return origOut(c, enc, cb);
  };
  try {
    await cliMain(argv, ctx);
  } finally {
    process.stdout.write = origOut;
    process.exitCode = prevExit;
  }
  return out.join('');
}

test('keyflip status --json and failover status on darwin make no security -w or kfkc read calls', async function () {
  const prevPrompt = process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  try {
    const rec = makeRecordingRunner();
    const ctx = makeCtx({ platform: 'darwin', appDataDir: true, run: rec.run });
    ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: 'tok-x' } }));
    fs.mkdirSync(ctx.appDataDir, { recursive: true });
    seedInstalledChrome(ctx.home);

    const statusOut = await runCli(['status', '--json'], ctx);
    const statusJson = JSON.parse(statusOut);
    assert.strictEqual(statusJson.browser.signedIn, null);
    assert.strictEqual(statusJson.browser.keychainSkipped, true);

    const foJsonOut = await runCli(['failover', 'status', '--json'], ctx);
    const foJson = JSON.parse(foJsonOut);
    assert.match(foJson.failover.surfaces.chrome, /unknown \(keychain skipped\)/);

    const foHumanOut = await runCli(['failover', 'status'], ctx);
    assert.match(foHumanOut, /unknown \(keychain skipped\)/);

    const badCalls = rec.calls.filter(
      (c) =>
        (c.base === 'security' && (c.args.includes('-w') || c.args.includes('-g'))) ||
        (c.base === 'kfkc' && ['stat', 'cmp', 'get'].includes(c.args[0])),
    );
    assert.deepStrictEqual(badCalls, []);
  } finally {
    if (prevPrompt === undefined) delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
    else process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT = prevPrompt;
  }
});

test('browserswitch.status treats injected run as a test seam, requiring explicit readKeychain consent on darwin', function () {
  const prevPrompt = process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  try {
    const ctx = makeCtx({ platform: 'darwin' });
    seedInstalledChrome(ctx.home);

    const deniedRec = makeRecordingRunner();
    const skippedSt = browserswitch.status(ctx, { run: deniedRec.run });
    assert.strictEqual(skippedSt.chrome.signedIn, null);
    assert.strictEqual(skippedSt.chrome.keychainSkipped, true);
    assert.strictEqual(skippedSt.chrome.label, 'unknown (keychain skipped)');

    const seen = [];
    const allowRec = function (cmd, args) {
      seen.push({ base: path.basename(String(cmd || '')), args: args || [] });
      return { code: 44, stdout: '', stderr: '' };
    };
    browserswitch.status(ctx, { run: allowRec, readKeychain: true });
    assert.ok(
      seen.some((c) => c.base === 'security' && c.args.includes('-w')),
      'readKeychain: true must invoke security -w through the injected runner',
    );
  } finally {
    if (prevPrompt === undefined) delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
    else process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT = prevPrompt;
  }
});

test('MCP keyflip_chat on darwin requires read_keychain=true or KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1', async function () {
  const prevPrompt = process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  try {
    const rec = makeRecordingRunner();
    const ctx = makeCtx({ platform: 'darwin', appDataDir: true, run: rec.run });
    const tool = TOOLS.find((t) => t.name === 'keyflip_chat');
    assert.ok(tool, 'keyflip_chat tool exists');
    await assert.rejects(() => tool.run(ctx, {}), /read_keychain=true/);
    assert.deepStrictEqual(rec.calls, []);
  } finally {
    if (prevPrompt === undefined) delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
    else process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT = prevPrompt;
  }
});
