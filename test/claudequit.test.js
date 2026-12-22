// Every press on Claude's quit confirmation leaves one ledger event and lines in the log (FAB-4823).
import test from 'node:test';
import assert from 'node:assert';
import * as claudequit from '../src/claudequit.js';
import * as ledger from '../src/ledger.js';
import * as secretpaths from '../src/secretpaths.js';
import { makeCtx } from './helpers.js';
import { APP_BIN, BUNDLE, row, viaApp } from './claude-app-stub.js';

const DIALOG = row('Claude', BUNDLE, 1, 'sheet', 0, ['Quit anyway', 'Wait for Claude', 'Cancel']);

function run(ctx, closesAfter) {
  let presses = 0;
  return claudequit.quitClaude(ctx, {
    appBin: APP_BIN,
    isRunning: () => presses < closesAfter,
    waitMs: 4000,
    pollMs: 500,
    graceMs: 0,
    sleep: async () => {},
    run: viaApp((call) => {
      if (call.op === 'press') {
        presses++;
        return { code: presses === closesAfter || call.argv[2] === 'Cancel' ? 0 : 1, closed: presses === closesAfter };
      }
      return { code: 0, stdout: call.op === 'look' ? DIALOG : '' };
    }),
  });
}

const events = (ctx) => ledger.query(ctx, { kind: 'desktop.quit-press', since: 0 });

test('a press that did not work and the one that did are both recorded, with the button and the AXError', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  const r = await run(ctx, 2);
  assert.strictEqual(r.result, 'closed');
  const got = events(ctx);
  assert.deepStrictEqual(got.map((e) => e.result).sort(), ['closed', 'press-failed']);
  const failed = got.find((e) => e.result === 'press-failed');
  assert.strictEqual(
    failed.reason,
    'pressed "Quit anyway" on sheet 1: press-failed, AXError -25204, still open after 1 s',
  );
  assert.match(got.find((e) => e.result === 'closed').reason, /AXError 0, closed within 1 s/);
});

test('a quit that needed no press records none', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  assert.strictEqual((await run(ctx, 0)).result, 'closed');
  assert.deepStrictEqual(events(ctx), []);
});

test('the certificate of Keyflip.app is never backed up or versioned', function () {
  const files = ['signing/keychain-pass', 'signing/keyflip-signing.keychain-db'];
  assert.ok(secretpaths.SECRET_DIRS.includes('signing'));
  for (const f of files) assert.ok(secretpaths.isSecretFile(f), f);
  assert.ok(secretpaths.gitignoreLines().includes('signing/'));
});
