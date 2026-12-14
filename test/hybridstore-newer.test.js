// HybridStore: a profile written to the file backend during a Keychain fault is NEWER than the copy
// the Keychain still holds, in every later process, until a Keychain write succeeds again.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { HybridStore, KeychainStore, FileStore } from '../src/stores/index.js';
import { tmpdir } from './helpers.js';

// A fake Keychain behind the `security` runner: a shared item map, a switch that makes writes fail.
function fakeKeychain(items) {
  const state = { items: items || {}, failWrites: false };
  state.runner = function (cmd, args, input) {
    if (args[0] === 'find-generic-password') {
      const svc = args[args.indexOf('-s') + 1];
      if (!(svc in state.items)) return { code: 44, stdout: '', stderr: '', timedOut: false };
      return { code: 0, stdout: state.items[svc] + '\n', stderr: '', timedOut: false };
    }
    if (args[0] === '-i') {
      if (state.failWrites) return { code: 36, stdout: '', stderr: 'keychain locked', timedOut: false };
      const m = /-s "([^"]*)".* -X ([0-9a-f]+)/.exec(input);
      state.items[m[1]] = Buffer.from(m[2], 'hex').toString('utf8');
      return { code: 0, stdout: '', stderr: '', timedOut: false };
    }
    if (args[0] === 'delete-generic-password') {
      delete state.items[args[args.indexOf('-s') + 1]];
      return { code: 0, stdout: '', stderr: '', timedOut: false };
    }
    return { code: 0, stdout: '', stderr: '', timedOut: false };
  };
  return state;
}

function processOf(home, kcState) {
  const kc = new KeychainStore({ account: 'me', runner: kcState.runner });
  const file = new FileStore({
    credsFilePath: path.join(home, 'creds.json'),
    profileCredDir: path.join(home, 'creds'),
  });
  return new HybridStore(kc, file);
}

test('a file copy written during a Keychain fault wins over the older Keychain copy in the next process', function () {
  const home = tmpdir();
  const kc = fakeKeychain({ 'keyflip:a': 'OLD' });

  const p1 = processOf(home, kc);
  kc.failWrites = true;
  p1.setProfile('a', 'NEW'); // EKEYCHAIN -> file fallback
  assert.strictEqual(p1.fallback, true);
  const marker = path.join(home, 'creds', 'a.newer');
  assert.ok(fs.existsSync(marker), 'marker written');
  assert.ok(fs.readFileSync(marker, 'utf8').indexOf('NEW') === -1, 'marker holds no secret');
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(marker).mode & 0o777, 0o600);

  kc.failWrites = false;
  const p2 = processOf(home, kc); // fresh process: fallback=false, Keychain still holds OLD
  assert.strictEqual(kc.items['keyflip:a'], 'OLD');
  assert.strictEqual(p2.getProfile('a'), 'NEW');
});

test('the next successful Keychain write clears the marker and the file copy', function () {
  const home = tmpdir();
  const kc = fakeKeychain({ 'keyflip:a': 'OLD' });
  kc.failWrites = true;
  processOf(home, kc).setProfile('a', 'NEW');
  kc.failWrites = false;

  const p2 = processOf(home, kc);
  p2.setProfile('a', 'NEWER');
  assert.strictEqual(p2.fallback, false);
  assert.strictEqual(fs.existsSync(path.join(home, 'creds', 'a.newer')), false, 'marker gone');
  assert.strictEqual(fs.existsSync(path.join(home, 'creds', 'a.cred')), false, 'file copy gone');
  assert.strictEqual(kc.items['keyflip:a'], 'NEWER');

  const p3 = processOf(home, kc);
  assert.strictEqual(p3.getProfile('a'), 'NEWER');
});

test('delProfile removes the marker and the file copy', function () {
  const home = tmpdir();
  const kc = fakeKeychain({ 'keyflip:a': 'OLD' });
  kc.failWrites = true;
  processOf(home, kc).setProfile('a', 'NEW');
  kc.failWrites = false;

  const p2 = processOf(home, kc);
  p2.delProfile('a');
  assert.strictEqual(fs.existsSync(path.join(home, 'creds', 'a.newer')), false);
  assert.strictEqual(fs.existsSync(path.join(home, 'creds', 'a.cred')), false);
  assert.strictEqual(processOf(home, kc).getProfile('a'), null);
});

test('without a fault there is no marker and the Keychain copy is returned', function () {
  const home = tmpdir();
  const kc = fakeKeychain();
  const p = processOf(home, kc);
  p.setProfile('b', 'B1');
  assert.strictEqual(fs.existsSync(path.join(home, 'creds', 'b.newer')), false);
  assert.strictEqual(p.getProfile('b'), 'B1');
  assert.strictEqual(kc.items['keyflip:b'], 'B1');
});

test('a second write during the same fault keeps the newest file copy', function () {
  const home = tmpdir();
  const kc = fakeKeychain({ 'keyflip:a': 'OLD' });
  kc.failWrites = true;
  const p1 = processOf(home, kc);
  p1.setProfile('a', 'NEW');
  p1.setProfile('a', 'NEW2'); // sticky fallback path
  kc.failWrites = false;
  assert.strictEqual(processOf(home, kc).getProfile('a'), 'NEW2');
});

test('limitedReads: a read that a budget cut short does not make the store itself skip the Keychain', () => {
  const home = tmpdir();
  const kcState = fakeKeychain({ 'keyflip:work': 'FAKE-blob' });
  const store = processOf(home, kcState);
  const answer = kcState.runner;
  store.kc.run = () => ({ code: 1, stdout: '', stderr: '', timedOut: true });
  const view = store.limitedReads(() => 50);
  assert.throws(() => view.getProfile('work'), /timed out/);
  assert.strictEqual(view.fallback, true);
  assert.strictEqual(store.fallback, false);
  store.kc.run = answer;
  assert.strictEqual(store.getProfile('work'), 'FAKE-blob');
  fs.rmSync(home, { recursive: true, force: true });
});
