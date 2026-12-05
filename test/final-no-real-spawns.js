// Run by test/run.js AFTER the whole suite (not named *.test.js, so the suite does not pick it up).
// It fails if any test, or any CLI a test spawned, reached a real osascript/open/say/terminal-notifier
// call or a real webhook POST (the guard in src/spawnguard.js refused it and logged it) or a PATH-shim
// stand-in (osascript, open, security) ran. A passing run proves nothing touched the developer's desktop.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';

// Same name in test/setup.js.
const NO_KEYCHAIN_MARKER = 'no-throwaway-keychain';

test('the suite made no real desktop or network side-effect calls', function (t) {
  const file = process.env.KEYFLIP_SPAWN_LOG;
  if (!file) {
    t.skip('no KEYFLIP_SPAWN_LOG: run through `npm test`');
    return;
  }
  const lines = fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(function (l) {
      return l.trim() !== '';
    });
  // test/setup.js leaves this marker only when it could not create the throwaway keychain (the kit gate sandbox
  // cannot run `security`). Then every `security`/`kfkc` call is refused by the guard and logged as `keychain ...`;
  // those refusals are the guard working (nothing reached a real keychain), so they are counted and printed, not
  // failed. Any other line (a real osascript/open/say/notify spawn or webhook POST, a PATH shim that ran) still
  // fails, and so does every `keychain` line in a run that had a throwaway keychain.
  const noKeychain = fs.existsSync(path.join(path.dirname(file), NO_KEYCHAIN_MARKER));
  const refused = noKeychain ? lines.filter((l) => /^keychain (security|kfkc)\b/.test(l)) : [];
  const real = lines.filter((l) => !refused.includes(l));
  if (refused.length) {
    t.diagnostic('no throwaway keychain in this run: ' + refused.length + ' refused keychain call(s) tolerated');
  }
  assert.deepEqual(real, [], 'real side effects were attempted during the suite:\n' + real.join('\n'));
});
