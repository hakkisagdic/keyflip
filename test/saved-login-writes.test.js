// No saved login is written, moved or deleted around src/savedlogin.js. Two checks: the source is counted here, and every
// test process watches the real calls (test/savedloginguard.js).
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { AROUND, OTHER } from './savedloginledger.js';
import * as fsutil from '../src/fsutil.js';
import * as savedlogin from '../src/savedlogin.js';
import { isSavedLogin, violations } from './savedloginguard.js';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
// How a module names the place of a saved login.
const KNOWS_THE_PLACE =
  /'surfaces'|'browser-sessions'|configDir, 'app'|'capture-backups'|'kept-logins'|\b(?:captureDir|accountDir|profilePath|sessionStorePath|tokenPathOf|extensionSnapshotPath|cookiesProfilePath|setProfile|delProfile)\(/;
const WRITES =
  /\bfs\.(?:writeFileSync|appendFileSync|renameSync|rmSync|rmdirSync|unlinkSync|copyFileSync|cpSync|truncateSync|createWriteStream|openSync)\(|\b(?:atomicWrite|atomicWriteChunks|stageWrite|writeJsonStable|rmTree|copyStore)\(|\.(?:set|del)Profile\(/g;
const STARTS = /^(?:export )?(?:async )?function\*? (\w+)|^(?:const|let) (\w+) = (?:async )?(?:function|\()/;

function count() {
  const out = {};
  const files = fs.readdirSync(SRC, { recursive: true }).map((f) => String(f).split(path.sep).join('/'));
  files
    .filter((f) => f.endsWith('.js') && f !== 'savedlogin.js')
    .forEach(function (f) {
      const text = fs.readFileSync(path.join(SRC, f), 'utf8');
      if (!KNOWS_THE_PLACE.test(text)) return;
      let fn = '(top)';
      text.split('\n').forEach(function (line) {
        const m = STARTS.exec(line);
        if (m) fn = m[1] || m[2];
        const n = /^(?:async )?function/.test(line) ? 0 : (line.replace(/\/\/.*$/, '').match(WRITES) || []).length;
        if (n) out[f + ' ' + fn] = (out[f + ' ' + fn] || 0) + n;
      });
    });
  return out;
}

test('every write in a module that knows where saved logins are is named in the ledger', function () {
  const named = {};
  for (const part of [AROUND, OTHER])
    for (const [f, fns] of Object.entries(part))
      for (const [fn, n] of Object.entries(fns)) {
        assert.ok(!named[f + ' ' + fn], 'named twice: ' + f + ' ' + fn);
        named[f + ' ' + fn] = n;
      }
  const found = count();
  const wrong = [...new Set(Object.keys(found).concat(Object.keys(named)))]
    .filter((k) => found[k] !== named[k])
    .sort()
    .map((k) => 'src/' + k + '(): ' + (found[k] || 0) + ' in the source, ' + (named[k] || 0) + ' in the ledger');
  assert.deepStrictEqual(
    wrong,
    [],
    'A saved login is written with savedlogin.save(), keep() or remove(). Anything else: name it in test/savedloginledger.js',
  );
});

test('the watch in every test process stops a write around it, and lets the module and the tests themselves write', function () {
  const cfg = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kf-watch-')), 'cfg');
  const file = path.join(cfg, 'surfaces', 'tool', 'alpha', 'token.json');
  const login = { account: 'alpha', kind: 'tool', parts: { 'token.json': file } };
  assert.ok(savedlogin.save({ configDir: cfg }, login, { 'token.json': 'a' }, { owner: 'person', holds: true }).ok);
  fs.writeFileSync(file, 'b'); // a test's own fixture
  // Any other module: here one that is loaded from a file in a folder called src.
  const src = path.join(path.dirname(cfg), 'src');
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(
    path.join(src, 'around.js'),
    "import fs from 'fs';\nexport const write = (f) => fs.writeFileSync(f, 'c');\nexport const drop = (f) => fs.rmSync(f, { recursive: true });\nexport const via = (f, w) => w(f, 'c', 0o600);\n",
  );
  return import(path.join(src, 'around.js')).then(function (around) {
    const before = violations.length;
    const around3 = [
      () => around.write(file),
      () => around.drop(path.dirname(file)),
      () => around.via(file, fsutil.atomicWrite),
    ];
    around3.forEach(function (f, i) {
      violations.length = before;
      assert.throws(f);
      assert.match(String(violations[before]), /^src\/around\.js /, 'way ' + i);
    });
    violations.length = before; // these were meant
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'b');
    around.write(path.join(path.dirname(file), 'meta.json')); // no login
  });
});

test('isSavedLogin(): the logins of every surface, and not what lies beside them', function () {
  const yes = [
    '/x/surfaces/kiro/b/cli-token.json',
    '/x/surfaces/kiro/b/ide-registration.json',
    '/x/surfaces/antigravity/b/token.json',
    '/x/surfaces/codex/b/auth.json',
    '/x/surfaces/qoder/b/files/0',
    '/x/surfaces/kiro/b',
    '/x/browser-sessions/a__chrome.sql',
    '/x/browser-sessions/a__chrome-Profile-2.ext',
    '/x/browser-sessions/a__chrome.ext/Local/000003.log',
    '/x/app/a.cookies',
    '/x/kept-logins/a/kiro-cli/2026/cli-token.json',
  ];
  const no = [
    '/x/surfaces/kiro/b/meta.json',
    '/x/surfaces/antigravity/active.json',
    '/x/surfaces/command-code/.backups/1.json',
    '/x/browser-sessions/chrome.ext-owner.json',
    '/x/browser-sessions/a__chrome.meta.json',
    '/x/surfaces/kiro/b/login-failed.json',
  ];
  yes.forEach((p) => assert.ok(isSavedLogin(p), p));
  no.forEach((p) => assert.ok(!isSavedLogin(p), p));
});
