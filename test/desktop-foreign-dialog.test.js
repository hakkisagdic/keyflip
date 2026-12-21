// Regression tests for FAB-5204: when another application's window blocks quitting Claude Desktop,
// keyflip cancels Claude's own quit confirmation sheet (never touching the foreign app) or reports
// "geçiş yapılmadı, sebep: <application> penceresi" with non-zero exit and no success line.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx, writeClaude } from './helpers.js';
import * as core from '../src/core.js';
import * as appctl from '../src/platform.js';
import * as dr from '../src/desktoprestart.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');
const BUNDLE = 'com.anthropic.claudefordesktop';

function randVal() {
  return crypto.randomBytes(12).toString('hex');
}

const row = (proc, bundle, win, kind, fields, buttons, pid) =>
  [proc, bundle, String(pid), String(win), kind, String(fields), buttons.join('||')].join('\t') + '\n';

function fakeMac(dialogs) {
  const presses = [];
  let quits = 0;
  let inspects = 0;
  let t = 0;
  return {
    presses: presses,
    quits: () => quits,
    inspects: () => inspects,
    opts: {
      now: () => t,
      isRunning: () => true,
      sleep: async (ms) => {
        t += ms;
      },
      waitMs: 5000,
      pollMs: 500,
      graceMs: 500,
      run: (cmd, args) => {
        assert.strictEqual(cmd, 'osascript');
        const script = args.filter((_a, i) => args[i - 1] === '-e').join('\n');
        if (/to quit/.test(script)) {
          quits++;
          return { code: 0, stdout: '', stderr: '' };
        }
        if (/application processes whose background only/.test(script)) {
          inspects++;
          return { code: 0, stdout: dialogs, stderr: '' };
        }
        if (/on run argv/.test(script)) {
          presses.push(args.slice(args.lastIndexOf('-e') + 2));
          return { code: 0, stdout: 'pressed', stderr: '' };
        }
        throw new Error('unexpected osascript call');
      },
    },
  };
}

function twoAccounts() {
  const ctx = makeCtx({ platform: 'darwin', appDataDir: true });
  writeClaude(ctx, { oauthAccount: { emailAddress: 'acct-a@example.test' }, userID: 'u-a' });
  ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: randVal() } }));
  core.addCurrent(ctx);
  writeClaude(ctx, { oauthAccount: { emailAddress: 'acct-b@example.test' }, userID: 'u-b' });
  ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: randVal() } }));
  core.addCurrent(ctx);
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  fs.writeFileSync(path.join(ctx.configDir, 'app', 'acct-a.json'), '{}');
  fs.writeFileSync(path.join(ctx.configDir, 'app', 'acct-b.json'), '{}');
  return ctx;
}

test('(a) foreign window + Claude quit sheet: cancels only Claude own sheet, never touches foreign app', async function () {
  const dialogs =
    row('Preview', 'com.apple.Preview', 1, 'dialog', 0, ['OK', 'Cancel'], 9001) +
    row('Claude', BUNDLE, 1, 'sheet', 0, ['Cancel', 'Quit'], 4242);
  const m = fakeMac(dialogs);
  const r = await appctl.quitClaude('darwin', m.opts);
  assert.strictEqual(r.result, 'foreign-dialog');
  assert.strictEqual(r.foreign, 'Preview');
  assert.strictEqual(r.cancelled, 'Cancel');
  assert.match(r.message, /geçiş yapılmadı, sebep: Preview penceresi/);
  assert.match(r.message, /Nothing was changed/);
  assert.deepStrictEqual(m.presses, [['1', 'sheet', 'Cancel', '4242']]);
  assert.ok(m.presses.every((p) => p[3] === '4242'), 'no press may target the foreign pid 9001');
});

test('(b) Turkish Claude quit confirmation with foreign Finder window presses only İptal on Claude pid', async function () {
  const dialogs =
    row('Finder', 'com.apple.finder', 2, 'dialog', 0, ['Tamam', 'İptal'], 7777) +
    row('Claude', BUNDLE, 1, 'sheet', 0, ['İptal', 'Çık'], 4242);
  const m = fakeMac(dialogs);
  const r = await appctl.quitClaude('darwin', m.opts);
  assert.strictEqual(r.result, 'foreign-dialog');
  assert.strictEqual(r.foreign, 'Finder');
  assert.strictEqual(r.cancelled, 'İptal');
  assert.match(r.message, /geçiş yapılmadı, sebep: Finder penceresi/);
  assert.deepStrictEqual(m.presses, [['1', 'sheet', 'İptal', '4242']]);
});

test('(c) switchViaAgent with foreign-dialog stops cleanly and sends zero UI actions to foreign app', async function () {
  // Sub-case 1: quit() itself reports foreign-dialog
  const ctx1 = twoAccounts();
  try {
    const uiCalls1 = [];
    const ui1 = {
      inspectDialog: async () => {
        uiCalls1.push('inspectDialog');
        return { app: 'Preview', buttons: ['OK'] };
      },
      clickButton: async (_c, btn) => {
        uiCalls1.push('click:' + btn);
      },
      sendKey: async (_c, k) => {
        uiCalls1.push('key:' + k);
      },
    };
    const events1 = [];
    const r1 = await dr.switchViaAgent(ctx1, 'acct-a', {
      isRunning: () => true,
      quit: async () => ({
        result: 'foreign-dialog',
        foreign: 'Preview',
        message: 'geçiş yapılmadı, sebep: Preview penceresi. Nothing was changed.',
        dialogInspected: true,
        dialogDecision: 'foreign-dialog',
      }),
      open: () => events1.push('open'),
      notify: async () => {},
      ui: ui1,
      sessions: async () => [],
      kinds: {
        account: () => {
          events1.push('apply');
          return { ok: true };
        },
      },
      gate: false,
      turnWaitSeconds: 0,
      slackSeconds: 0,
      waitMs: 20,
      pollMs: 2,
      tickMs: 1,
      sleep: async () => {},
    });
    assert.strictEqual(r1.state, 'quit-failed');
    assert.match(r1.reason, /geçiş yapılmadı, sebep: Preview penceresi/);
    assert.doesNotMatch(r1.reason, /Switched to/i);
    assert.deepStrictEqual(uiCalls1, [], 'ui stub must not be called when quit already reported foreign-dialog');
    assert.deepStrictEqual(events1, [], 'neither apply nor open may run');
  } finally {
    fs.rmSync(ctx1.home, { recursive: true, force: true });
  }

  // Sub-case 2: ui.inspectDialog returns a foreign app dialog
  const ctx2 = twoAccounts();
  try {
    const uiCalls2 = [];
    const ui2 = {
      inspectDialog: async () => {
        uiCalls2.push('inspectDialog');
        return { app: 'Finder', buttons: ['Quit'] };
      },
      clickButton: async (_c, btn) => {
        uiCalls2.push('click:' + btn);
      },
      sendKey: async (_c, k) => {
        uiCalls2.push('key:' + k);
      },
    };
    const r2 = await dr.switchViaAgent(ctx2, 'acct-a', {
      isRunning: () => true,
      quit: async () => {},
      open: () => {},
      notify: async () => {},
      ui: ui2,
      sessions: async () => [],
      kinds: { account: () => ({ ok: true }) },
      gate: false,
      turnWaitSeconds: 0,
      slackSeconds: 0,
      waitMs: 20,
      pollMs: 2,
      tickMs: 1,
      sleep: async () => {},
    });
    assert.strictEqual(r2.state, 'quit-failed');
    assert.match(r2.reason, /geçiş yapılmadı, sebep: Finder penceresi/);
    assert.deepStrictEqual(uiCalls2, ['inspectDialog'], 'must never click or send keys to Finder');
  } finally {
    fs.rmSync(ctx2.home, { recursive: true, force: true });
  }
});

test(
  '(d) CLI exits non-zero with no success line and prints Turkish reason on foreign-dialog',
  { skip: process.platform !== 'darwin' },
  function () {
    const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'keyflip-5204-fd-'));
    const cfg = path.join(home, '.config', 'keyflip');
    try {
      fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
      fs.mkdirSync(path.join(cfg, 'creds'), { recursive: true });
      fs.mkdirSync(path.join(cfg, 'app'), { recursive: true });
      fs.writeFileSync(
        path.join(home, '.claude', '.credentials.json'),
        JSON.stringify({ claudeAiOauth: { accessToken: randVal() } }),
      );
      fs.writeFileSync(
        path.join(home, '.claude.json'),
        JSON.stringify({ oauthAccount: { emailAddress: 'acct-b@example.test' }, userID: 'u-b' }),
      );
      ['acct-a', 'acct-b'].forEach((n) => {
        fs.writeFileSync(
          path.join(cfg, n + '.json'),
          JSON.stringify({
            name: n,
            email: n + '@example.test',
            userID: 'u-' + n,
            oauthAccount: { emailAddress: n + '@example.test' },
          }),
        );
        fs.writeFileSync(
          path.join(cfg, 'creds', n + '.cred'),
          JSON.stringify({ claudeAiOauth: { accessToken: randVal() } }),
        );
      });
      fs.writeFileSync(path.join(cfg, 'app', 'acct-a.json'), '{}');

      const r = spawnSync(process.execPath, [BIN, 'acct-a', '--only', 'app', '--restart'], {
        encoding: 'utf8',
        timeout: 180000,
        env: Object.assign({}, process.env, {
          HOME: home,
          USERPROFILE: home,
          XDG_CONFIG_HOME: path.join(home, '.config'),
          KEYFLIP_CONFIG_DIR: cfg,
          KEYFLIP_TEST_CLAUDE: 'running',
          KEYFLIP_TEST_CLAUDE_QUIT: 'foreign-dialog',
          KEYFLIP_TEST_FOREIGN_APP: 'Preview',
          KEYFLIP_TEST_OFFLINE: '1',
        }),
      });
      const out = r.stdout + r.stderr;
      assert.notStrictEqual(r.status, 0, out);
      assert.doesNotMatch(out, /Switched to/, out);
      assert.match(out, /geçiş yapılmadı, sebep: Preview penceresi/, out);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  },
);

test('(e) matchCancelButton uses a closed set and rejects unknown/malformed inputs', function () {
  assert.strictEqual(appctl.matchCancelButton(['Cancel', 'Quit']), 'Cancel');
  assert.strictEqual(appctl.matchCancelButton(['İptal', 'Çık']), 'İptal');
  assert.strictEqual(appctl.matchCancelButton(['İPTAL']), 'İPTAL');
  assert.strictEqual(appctl.matchCancelButton(['iptal']), 'iptal');
  assert.strictEqual(appctl.matchCancelButton(['Vazgeç']), 'Vazgeç');
  assert.strictEqual(appctl.matchCancelButton(['Cancel and quit']), null);
  assert.strictEqual(appctl.matchCancelButton(['Quit']), null);
  assert.strictEqual(appctl.matchCancelButton(['']), null);
  assert.strictEqual(appctl.matchCancelButton(['Cancel\nQuit']), null);
  assert.strictEqual(appctl.matchCancelButton(['Cancel'.repeat(5000)]), null);
  assert.strictEqual(appctl.matchCancelButton('Cancel'), null);
  assert.strictEqual(appctl.matchCancelButton(null), null);
});
