import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import _child_process from 'child_process';
import { fileURLToPath } from 'url';
import * as notify from '../src/notify.js';
import { makeCtx, assertPrivateMode } from './helpers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.join(__dirname, '..');
const BIN = path.join(REPO_ROOT, 'bin', 'keyflip.js');

function setupSandbox(opts) {
  opts = opts || {};
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-app-test-'));
  const home = path.join(base, 'home');
  const binDir = path.join(base, 'bin');
  const osascriptHit = path.join(base, 'osascript-was-called.txt');
  const stubLog = path.join(base, 'stub-calls.jsonl');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  // Poison `osascript` placed first on PATH — must never be executed.
  const osaShim = path.join(binDir, 'osascript');
  fs.writeFileSync(
    osaShim,
    '#!/bin/sh\necho "osascript called: $*" >> ' + JSON.stringify(osascriptHit) + '\nexit 99\n',
    { mode: 0o755 },
  );

  let appPath = opts.appPath;
  if (!opts.skipStub) {
    const stubExit = opts.stubExit === undefined ? 0 : opts.stubExit;
    const sleepSec = opts.stubSleepSec || 0;
    const scriptBody =
      '#! ' +
      process.execPath +
      '\n' +
      'const fs = require("fs");\n' +
      'const out = ' +
      JSON.stringify(stubLog) +
      ';\n' +
      'fs.appendFileSync(out, JSON.stringify({ argv: process.argv.slice(2), pid: process.pid }) + "\\n");\n' +
      (sleepSec > 0
        ? 'setTimeout(function () { process.exit(' + stubExit + '); }, ' + sleepSec * 1000 + ');\n'
        : 'process.exit(' + stubExit + ');\n');

    if (opts.bundleLayout) {
      const bundle = path.join(base, 'Keyflip.app');
      const macos = path.join(bundle, 'Contents', 'MacOS');
      fs.mkdirSync(macos, { recursive: true });
      const exe = path.join(macos, 'Keyflip');
      fs.writeFileSync(exe, scriptBody, { mode: 0o755 });
      appPath = bundle;
    } else {
      const exe = path.join(base, 'keyflip-notify-stub');
      fs.writeFileSync(exe, scriptBody, { mode: 0o755 });
      appPath = exe;
    }
  }

  return { base, home, binDir, osascriptHit, stubLog, appPath };
}

function runCli(sb, args, extraEnv) {
  const env = Object.assign(
    {},
    process.env,
    {
      HOME: sb.home,
      USERPROFILE: sb.home,
      XDG_CONFIG_HOME: path.join(sb.home, '.config'),
      KEYFLIP_CONFIG_DIR: path.join(sb.home, '.config', 'keyflip'),
      PATH: sb.binDir + path.delimiter + (process.env.PATH || ''),
      KEYFLIP_TEST_CLAUDE: 'stopped',
    },
    extraEnv || {},
  );
  if (sb.appPath !== undefined) env.KEYFLIP_NOTIFY_APP = sb.appPath;
  else delete env.KEYFLIP_NOTIFY_APP;
  return _child_process.spawnSync(process.execPath, [BIN].concat(args), { encoding: 'utf8', env: env });
}

function readStubCalls(sb) {
  if (!fs.existsSync(sb.stubLog)) return [];
  const text = fs.readFileSync(sb.stubLog, 'utf8').trim();
  if (!text) return [];
  return text.split('\n').map(function (line) {
    return JSON.parse(line);
  });
}

test('keyflip notify send passes title, body, group, and valid --open URLs as separate arguments and never invokes osascript', function () {
  for (const layout of [false, true]) {
    const sb = setupSandbox({ bundleLayout: layout });
    const urls = [
      'https://jira.example.com/browse/FAB-5073',
      'http://127.0.0.1:4321/panel?tab=quota',
      'http://localhost:3847/',
    ];
    for (let i = 0; i < urls.length; i++) {
      const r = runCli(sb, [
        'notify',
        'send',
        '--title',
        'Quota alert',
        '--body',
        'Account rotated to alice',
        '--open',
        urls[i],
        '--group',
        'quota:alice',
      ]);
      assert.strictEqual(r.status, 0, r.stderr);
    }
    const calls = readStubCalls(sb);
    assert.strictEqual(calls.length, 3);
    assert.deepStrictEqual(calls[0].argv, [
      '--title',
      'Quota alert',
      '--body',
      'Account rotated to alice',
      '--group',
      'quota:alice',
      '--open',
      'https://jira.example.com/browse/FAB-5073',
    ]);
    assert.deepStrictEqual(calls[1].argv, [
      '--title',
      'Quota alert',
      '--body',
      'Account rotated to alice',
      '--group',
      'quota:alice',
      '--open',
      'http://127.0.0.1:4321/panel?tab=quota',
    ]);
    assert.deepStrictEqual(calls[2].argv, [
      '--title',
      'Quota alert',
      '--body',
      'Account rotated to alice',
      '--group',
      'quota:alice',
      '--open',
      'http://localhost:3847/',
    ]);
    assert.strictEqual(fs.existsSync(sb.osascriptHit), false, 'poison osascript must never be called');
  }
});

test('keyflip notify send truncates title/body (200/600), preserves Turkish alphabet, passes shell metacharacters literally, and redacts secrets', function () {
  const sb = setupSandbox();
  const longTitle = 'A'.repeat(250);
  const longBody = 'Çğİöşü '.repeat(120) + '$(echo pwn) `id` "quoted" sk-ant-FAKE-0000 ' + 'B'.repeat(500);
  const r = runCli(sb, ['notify', 'send', '--title', longTitle, '--body', longBody]);
  assert.strictEqual(r.status, 0, r.stderr);
  const calls = readStubCalls(sb);
  assert.strictEqual(calls.length, 1);
  const argv = calls[0].argv;
  assert.strictEqual(argv[0], '--title');
  assert.strictEqual(Array.from(argv[1]).length, 200);
  assert.strictEqual(argv[2], '--body');
  assert.strictEqual(Array.from(argv[3]).length, 600);
  assert.ok(argv[3].includes('Çğİöşü'), 'Turkish letters preserved');

  // Shorter body containing shell metacharacters + fake secret reaches stub intact (with secret redacted)
  const r2 = runCli(sb, [
    'notify',
    'send',
    '--title',
    'Çalışma özeti',
    '--body',
    '$(whoami) `uname` sk-ant-FAKE-0000 tamamlandı',
  ]);
  assert.strictEqual(r2.status, 0, r2.stderr);
  const calls2 = readStubCalls(sb);
  assert.strictEqual(calls2[1].argv[1], 'Çalışma özeti');
  assert.ok(calls2[1].argv[3].includes('$(whoami) `uname`'), 'shell metacharacters passed as literal arg');
  assert.strictEqual(calls2[1].argv[3].indexOf('sk-ant-FAKE-0000'), -1, 'secret redacted before reaching app');
  assert.strictEqual(fs.existsSync(sb.osascriptHit), false);
});

test('invalid --open addresses exit 2 without invoking the app or osascript', function () {
  const sb = setupSandbox();
  const badUrls = [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'ssh://user@host/path',
    '/etc/passwd',
    './relative/path',
    'relative/path',
    'data:text/html,hi',
    'ftp://example.com/file',
    'mailto:user@example.com',
    '//evil.example/path',
    '',
    'https://example.com/\nfoo',
    'https://example.com/\tbar',
    'https://example.com/ space',
    'https://user:FAKE@example.com/panel',
    'http://evil.com\\@good.com',
    'http://.',
    'http://..',
    'httpİ://example.com',
    'https://example.com/' + 'a'.repeat(30000),
  ];

  for (let i = 0; i < badUrls.length; i++) {
    const r = runCli(sb, ['notify', 'send', '--title', 'Title', '--body', 'Body', '--open', badUrls[i]]);
    assert.strictEqual(r.status, 2, 'expected exit 2 for: ' + JSON.stringify(badUrls[i]) + ' stderr=' + r.stderr);
  }
  assert.strictEqual(readStubCalls(sb).length, 0, 'stub must never be invoked on invalid --open');
  assert.strictEqual(fs.existsSync(sb.osascriptHit), false, 'osascript must never be invoked');
});

test('invalid --title, --body, --group, and malformed CLI flags exit 2 without invoking the app', function () {
  const sb = setupSandbox();
  const badArgvSets = [
    ['notify', 'send'],
    ['notify', 'send', '--title', 'Only title'],
    ['notify', 'send', '--body', 'Only body'],
    ['notify', 'send', '--title', '   \n\t ', '--body', 'Body'],
    ['notify', 'send', '--title', 'Title', '--body', '   '],
    ['notify', 'send', '--title', 'Title', '--body', 'Body', '--group', '../bad'],
    ['notify', 'send', '--title', 'Title', '--body', 'Body', '--group', ''],
    ['notify', 'send', '--title', 'Title', '--body', 'Body', '--unknown', '1'],
    ['notify', 'send', '--title', 'Title', '--body', 'Body', 'extra-positional'],
    ['notify', 'send', '--title', 'Title', '--body'],
    ['notify', 'send', '--title', 'A', '--title', 'B', '--body', 'Body'],
    [
      'notify',
      'send',
      '--title',
      'A',
      '--body',
      'Body',
      '--open',
      'https://ok.example',
      '--open',
      'file:///etc/passwd',
    ],
  ];

  for (let i = 0; i < badArgvSets.length; i++) {
    const r = runCli(sb, badArgvSets[i]);
    assert.strictEqual(r.status, 2, 'expected exit 2 for args: ' + JSON.stringify(badArgvSets[i]));
  }
  assert.strictEqual(readStubCalls(sb).length, 0);
  assert.strictEqual(fs.existsSync(sb.osascriptHit), false);
});

test('missing app exits 3, writes one sanitized line to notify.log (0600), and never calls osascript', function () {
  const sb = setupSandbox({ skipStub: true });
  sb.appPath = path.join(sb.base, 'MissingKeyflip.app');
  const r = runCli(sb, [
    'notify',
    'send',
    '--title',
    'Secret title sk-ant-FAKE-0000',
    '--body',
    'Secret body',
    '--group',
    'quota',
  ]);
  assert.strictEqual(r.status, 3, r.stderr);
  assert.strictEqual(fs.existsSync(sb.osascriptHit), false);

  const logFile = path.join(sb.home, '.config', 'keyflip', 'notify.log');
  assert.ok(fs.existsSync(logFile), 'notify.log created');
  assertPrivateMode(logFile);
  const content = fs.readFileSync(logFile, 'utf8');
  const lines = content.trim().split('\n');
  assert.strictEqual(lines.length, 1);
  assert.match(lines[0], /status=app-missing exit=3 group=quota/);
  assert.strictEqual(content.indexOf('Secret title'), -1, 'title must not be logged');
  assert.strictEqual(content.indexOf('Secret body'), -1, 'body must not be logged');
  assert.strictEqual(content.indexOf('sk-ant-FAKE-0000'), -1, 'secret must not be logged');

  // Unset KEYFLIP_NOTIFY_APP with empty HOME also exits 3 and appends second line.
  const sb2 = setupSandbox({ skipStub: true });
  const r2 = runCli(sb2, ['notify', 'send', '--title', 'Test', '--body', 'Body']);
  assert.strictEqual(r2.status, 3, r2.stderr);
  assert.strictEqual(fs.existsSync(sb2.osascriptHit), false);

  // Non-executable file also treated as missing (exit 3).
  const nonExec = path.join(sb2.base, 'not-executable');
  fs.writeFileSync(nonExec, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
  const r3 = runCli(sb2, ['notify', 'send', '--title', 'Test', '--body', 'Body'], { KEYFLIP_NOTIFY_APP: nonExec });
  assert.strictEqual(r3.status, 3, r3.stderr);
});

test('permission denied (stub exits 4) exits 4, writes one line to notify.log, and never calls osascript', function () {
  const sb = setupSandbox({ stubExit: 4 });
  const r = runCli(sb, ['notify', 'send', '--title', 'Switch', '--body', 'Switched to work', '--group', 'switch']);
  assert.strictEqual(r.status, 4, r.stderr);
  assert.strictEqual(readStubCalls(sb).length, 1);
  assert.strictEqual(fs.existsSync(sb.osascriptHit), false);

  const logFile = path.join(sb.home, '.config', 'keyflip', 'notify.log');
  assert.ok(fs.existsSync(logFile));
  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
  assert.strictEqual(lines.length, 1);
  assert.match(lines[0], /status=not-allowed exit=4 group=switch/);
});

test('two notifications with the same --group pass the same thread identifier; omitting --group omits the flag', function () {
  const sb = setupSandbox();
  const r1 = runCli(sb, ['notify', 'send', '--title', 'First', '--body', 'One', '--group', 'quota-main']);
  const r2 = runCli(sb, ['notify', 'send', '--title', 'Second', '--body', 'Two', '--group', 'quota-main']);
  const r3 = runCli(sb, ['notify', 'send', '--title', 'Third', '--body', 'Three']);
  assert.strictEqual(r1.status, 0, r1.stderr);
  assert.strictEqual(r2.status, 0, r2.stderr);
  assert.strictEqual(r3.status, 0, r3.stderr);

  const calls = readStubCalls(sb);
  assert.strictEqual(calls.length, 3);
  assert.strictEqual(calls[0].argv[calls[0].argv.indexOf('--group') + 1], 'quota-main');
  assert.strictEqual(calls[1].argv[calls[1].argv.indexOf('--group') + 1], 'quota-main');
  assert.strictEqual(calls[2].argv.indexOf('--group'), -1);
});

test('dependency failures, timeouts, empty/unknown runner results, and pre-existing notify.log behave safely', async function () {
  const sbFail = setupSandbox({ stubExit: 1 });
  const rFail = runCli(sbFail, ['notify', 'send', '--title', 'T', '--body', 'B']);
  assert.strictEqual(rFail.status, 1);

  const ctx = makeCtx({ platform: 'darwin' });
  const logFile = notify.notifyLogPath(ctx);
  fs.writeFileSync(logFile, '2025-12-31T00:00:00.000Z status=prior exit=4 group=- detail=earlier\n', { mode: 0o600 });

  // Timeout via real slow stub
  const sbSlow = setupSandbox({ stubSleepSec: 2, stubExit: 0 });
  const rSlow = await notify.sendDesktop(
    ctx,
    { title: 'T', body: 'B', group: 'slow' },
    { appPath: sbSlow.appPath, timeoutMs: 120 },
  );
  assert.strictEqual(rSlow.ok, false);
  assert.strictEqual(rSlow.code, 1);
  assert.strictEqual(rSlow.reason, 'app-timeout');

  // Empty / unknown runner responses never count as ok
  for (const badRes of [null, undefined, {}, { stdout: '' }]) {
    const rUnk = await notify.sendDesktop(
      ctx,
      { title: 'T', body: 'B' },
      {
        run: async function () {
          return badRes;
        },
      },
    );
    assert.strictEqual(rUnk.ok, false);
    assert.strictEqual(rUnk.code, 1);
    assert.strictEqual(rUnk.reason, 'app-unknown-result');
  }

  // Throwing runner is caught and logged
  const rThrow = await notify.sendDesktop(
    ctx,
    { title: 'T', body: 'B' },
    {
      run: async function () {
        throw new Error('boom-runner');
      },
    },
  );
  assert.strictEqual(rThrow.ok, false);
  assert.strictEqual(rThrow.code, 1);
  assert.strictEqual(rThrow.reason, 'app-error');

  // Pre-existing log line preserved + 6 new failure lines appended (1 timeout, 4 unknown, 1 throw)
  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
  assert.strictEqual(lines.length, 7);
  assert.match(lines[0], /status=prior/);
  assert.match(lines[1], /status=app-timeout/);

  // Unwritable notify.log (directory at log path) does not crash or turn failure into success
  const badCtx = makeCtx({ platform: 'darwin' });
  fs.mkdirSync(notify.notifyLogPath(badCtx), { recursive: true });
  const rDirLog = await notify.sendDesktop(badCtx, { title: 'T', body: 'B' }, { appPath: '/no/such/Keyflip.app' });
  assert.strictEqual(rDirLog.ok, false);
  assert.strictEqual(rDirLog.code, 3);
});

test('notify send --json returns structured output for success and errors', function () {
  const sb = setupSandbox();
  const okRes = runCli(sb, [
    'notify',
    'send',
    '--title',
    'Hello',
    '--body',
    'World',
    '--open',
    'http://127.0.0.1:4321/',
    '--group',
    'g1',
    '--json',
  ]);
  assert.strictEqual(okRes.status, 0, okRes.stderr);
  const okJson = JSON.parse(okRes.stdout);
  assert.strictEqual(okJson.ok, true);
  assert.strictEqual(okJson.code, 0);
  assert.strictEqual(okJson.group, 'g1');
  assert.strictEqual(okJson.open, 'http://127.0.0.1:4321/');

  const badUrlRes = runCli(sb, [
    'notify',
    'send',
    '--title',
    'Hello',
    '--body',
    'World',
    '--open',
    'ssh://host',
    '--json',
  ]);
  assert.strictEqual(badUrlRes.status, 2);
  const badJson = JSON.parse(badUrlRes.stdout);
  assert.strictEqual(badJson.ok, false);
  assert.strictEqual(badJson.code, 2);
  assert.strictEqual(badJson.error.code, 'invalid-open-url');

  const sbDenied = setupSandbox({ stubExit: 4 });
  const deniedRes = runCli(sbDenied, ['notify', 'send', '--title', 'Hello', '--body', 'World', '--json']);
  assert.strictEqual(deniedRes.status, 4);
  const deniedJson = JSON.parse(deniedRes.stdout);
  assert.strictEqual(deniedJson.ok, false);
  assert.strictEqual(deniedJson.code, 4);
  assert.strictEqual(deniedJson.error.code, 'not-allowed');
});

test('scripts/build-keyflip-app.sh --dry-run prints swiftc and codesign steps and writes no file', function () {
  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-dry-home-'));
  const scriptPath = path.join(REPO_ROOT, 'scripts', 'build-keyflip-app.sh');
  // Even without Xcode/swiftc on PATH, --dry-run succeeds and touches nothing.
  const r = _child_process.spawnSync('bash', [scriptPath, '--dry-run'], {
    encoding: 'utf8',
    env: { HOME: emptyHome, PATH: '/usr/bin:/bin' },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /swiftc\b/);
  assert.match(r.stdout, /codesign\b.*--sign -/);
  assert.match(r.stdout, /dev\.keyflip\.notify/);
  assert.deepStrictEqual(fs.readdirSync(emptyHome), [], '--dry-run must write no files into HOME');

  const badFlag = _child_process.spawnSync('bash', [scriptPath, '--bogus'], {
    encoding: 'utf8',
    env: { HOME: emptyHome, PATH: '/usr/bin:/bin' },
  });
  assert.strictEqual(badFlag.status, 2);
});

test('src/notify.js has no osascript desktop path and Keyflip.app bundle assets are complete', function () {
  const notifySrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'notify.js'), 'utf8');
  assert.strictEqual(notifySrc.indexOf('osascript'), -1, 'src/notify.js must not reference osascript');
  assert.strictEqual(
    notifySrc.indexOf('display notification'),
    -1,
    'src/notify.js must not build AppleScript notifications',
  );

  const appDir = path.join(REPO_ROOT, 'src', 'native', 'keyflip-app');
  assert.ok(fs.existsSync(path.join(appDir, 'Keyflip.icns')), 'Keyflip.icns present');
  const plist = fs.readFileSync(path.join(appDir, 'Info.plist'), 'utf8');
  assert.match(plist, /<string>dev\.keyflip\.notify<\/string>/);
  assert.match(plist, /<string>Keyflip<\/string>/);
  assert.match(plist, /<string>Keyflip\.icns<\/string>/);
  assert.match(plist, /<key>LSUIElement<\/key>\s*<true\/>/);

  const swift = fs.readFileSync(path.join(appDir, 'main.swift'), 'utf8');
  assert.match(swift, /UNUserNotificationCenter/);
  assert.match(swift, /NSWorkspace\.shared\.open/);
  assert.strictEqual(swift.indexOf('osascript'), -1);
});
