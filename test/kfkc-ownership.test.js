// Confined throwaway-keychain tests for kfkc ownership enforcement and byte-only stat output (FAB-3890).
// Never touches the real login Keychain; all fake secrets are built at runtime.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import * as kiro from '../src/kiro.js';
import { slow } from './helpers.js';

const SEC = '/usr/bin/security';
const DARWIN = process.platform === 'darwin';

function isKeychainUnreachable() {
  if (!DARWIN) return false;
  const probe = spawnSync(SEC, ['list-keychains', '-d', 'user'], {
    encoding: 'utf8',
    timeout: 5000 * slow(),
  });
  if (probe.error) return true;
  if (probe.status === null && !String(probe.stdout || '').trim() && !String(probe.stderr || '').trim()) {
    return true;
  }
  return false;
}

const KEYCHAIN_UNREACHABLE = isKeychainUnreachable();

function mkFakeKey(tag) {
  return 'tk_' + tag + '_' + crypto.randomBytes(12).toString('hex');
}

function runKfkc(bin, kc, args, input, timeoutMs) {
  return spawnSync(bin, args, {
    encoding: 'utf8',
    input: input,
    timeout: timeoutMs,
    env: Object.assign({}, process.env, { KFKC_KEYCHAIN: kc }),
  });
}

test('kfkc source: the one function that builds a query leaves the program when the service name is not UTF-8', function () {
  const src = kiro.HELPER_SOURCE;
  const from = src.indexOf('CFMutableDictionaryRef q_service(');
  const body = src.slice(from, src.indexOf('\n}\n', from));
  const stop = body.search(/if \(!svc\) \{[^}]*exit\(KFKC_EXIT_BAD_NAME\); \}/);
  assert.ok(stop !== -1 && stop < body.indexOf('CFDictionaryCreateMutable('), body);
  assert.match(
    body,
    /\n {2}CFDictionarySetValue\(q, kSecAttrService, svc\);/,
    'the service is set without a condition',
  );
  // ownership is asked of every item of the name, never of the first one
  const all = src.slice(src.indexOf('static OSStatus all_items('), src.indexOf('int main('));
  assert.match(all, /kSecMatchLimitAll/);
  assert.doesNotMatch(all, /kSecMatchLimitOne/);
  // every search, update and delete takes its dictionary from it
  const calls = src.match(/SecItem(?:CopyMatching|Update|Delete)\((\w+)/g).map((c) => c.split('(')[1]);
  assert.ok(calls.length >= 6);
  for (const q of calls) assert.match(src, new RegExp('CFMutableDictionaryRef ' + q + ' = q_service\\('), q);
});

test(
  'kfkc marks owned items with keyflip-kfkc, refuses foreign items without reading, and prints bytes only',
  {
    skip: !DARWIN
      ? 'macOS-only: kfkc Keychain helper'
      : KEYCHAIN_UNREACHABLE && 'macOS Keychain service not reachable in this environment (sandboxed gate)',
  },
  function () {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'kf-kfkc-own-'));
    const kc = path.join(dir, 'test.keychain-db');
    const timeoutMs = 15000 * slow();
    const prevHelperDir = process.env.KEYFLIP_HELPER_DIR;
    const prevKcFile = process.env.KEYFLIP_KEYCHAIN_FILE;
    try {
      const made = spawnSync(SEC, ['create-keychain', '-p', 'pw', kc], { encoding: 'utf8', timeout: timeoutMs });
      // On macOS a throwaway keychain must always be creatable; a failure here is a real failure, not a skip.
      assert.equal(
        made.status,
        0,
        'create-keychain failed (status=' +
          made.status +
          ', error=' +
          (made.error ? made.error.message || String(made.error) : 'none') +
          '): ' +
          (made.stderr || ''),
      );
      spawnSync(SEC, ['unlock-keychain', '-p', 'pw', kc], { encoding: 'utf8', timeout: timeoutMs });

      const helperDir = path.join(dir, 'helper');
      process.env.KEYFLIP_HELPER_DIR = helperDir;
      process.env.KEYFLIP_KEYCHAIN_FILE = kc;

      const ctx = { home: dir, platform: 'darwin', configDir: path.join(dir, 'cfg') };
      const built = kiro.ensureHelper(ctx);
      assert.equal(built.ok, true, 'ensureHelper built kfkc: ' + (built.detail || built.reason || ''));
      const bin = built.path;

      const foreignSvc = 'kf-test-foreign-' + crypto.randomBytes(6).toString('hex');
      const foreignVal = mkFakeKey('foreign');
      const addForeign = spawnSync(
        SEC,
        ['add-generic-password', '-s', foreignSvc, '-a', 'acct', '-w', foreignVal, kc],
        { encoding: 'utf8', timeout: timeoutMs },
      );
      assert.equal(addForeign.status, 0, addForeign.stderr);

      // 1. Foreign item is refused by stat, get, set, put, del without reading its data.
      for (const [args, input] of [
        [['stat', foreignSvc], undefined],
        [['get', foreignSvc], undefined],
        [['set', foreignSvc], mkFakeKey('new') + '\n'],
        [['put', foreignSvc, 'acct'], mkFakeKey('new') + '\n'],
        [['del', foreignSvc], undefined],
      ]) {
        const r = runKfkc(bin, kc, args, input, timeoutMs);
        assert.equal(r.status, 6, 'expected exit 6 for ' + args[0] + ', got ' + r.status + ': ' + r.stderr);
        assert.match(r.stderr, /not owned/);
        assert.equal(r.stdout, '');
      }

      // 2. Owned item created via kfkc put sets kSecAttrLabel="keyflip-kfkc"; stat prints bytes only (no SHA-256).
      const ownedSvc1 = 'keyflip:kiro-apikey:own1';
      const ownedVal1 = mkFakeKey('owned1');
      const put1 = runKfkc(bin, kc, ['put', ownedSvc1, 'kiro-apikey'], ownedVal1 + '\n', timeoutMs);
      assert.equal(put1.status, 0, put1.stderr);

      const attrs1 = spawnSync(SEC, ['find-generic-password', '-s', ownedSvc1, kc], {
        encoding: 'utf8',
        timeout: timeoutMs,
      });
      assert.equal(attrs1.status, 0, attrs1.stderr);
      assert.match(attrs1.stdout, /"keyflip-kfkc"/, 'kSecAttrLabel set to keyflip-kfkc');

      const st1 = runKfkc(bin, kc, ['stat', ownedSvc1], undefined, timeoutMs);
      assert.equal(st1.status, 0, st1.stderr);
      assert.equal(st1.stdout, ownedSvc1 + ' bytes=' + Buffer.byteLength(ownedVal1) + '\n');
      assert.doesNotMatch(st1.stdout, /sha=/i);
      const sha256Prefix = crypto.createHash('sha256').update(ownedVal1).digest('hex').slice(0, 12);
      assert.ok(!st1.stdout.toLowerCase().includes(sha256Prefix), 'no sha256 prefix in stat output');

      const g1 = runKfkc(bin, kc, ['get', ownedSvc1], undefined, timeoutMs);
      assert.equal(g1.status, 0, g1.stderr);
      assert.equal(g1.stdout, ownedVal1);

      // cmp between owned and foreign refuses foreign without reading.
      const cmpForeign = runKfkc(bin, kc, ['cmp', ownedSvc1, foreignSvc], undefined, timeoutMs);
      assert.equal(cmpForeign.status, 6, cmpForeign.stderr);
      assert.match(cmpForeign.stderr, /not owned/);

      // cmp between two owned items succeeds.
      const ownedSvc2 = 'keyflip:kiro-apikey:own2';
      const put2 = runKfkc(bin, kc, ['put', ownedSvc2, 'kiro-apikey'], ownedVal1 + '\n', timeoutMs);
      assert.equal(put2.status, 0, put2.stderr);
      const cmpOk = runKfkc(bin, kc, ['cmp', ownedSvc1, ownedSvc2], undefined, timeoutMs);
      assert.equal(cmpOk.status, 0, cmpOk.stderr);
      assert.match(cmpOk.stdout, /IDENTICAL/);

      // 3. Legacy keyflip: item (created by older kfkc without explicit keyflip-kfkc label) is treated as owned and upgraded on write.
      const legacySvc = 'keyflip:kiro-apikey:legacy1';
      const legacyVal1 = mkFakeKey('legacy1');
      const legacyVal2 = mkFakeKey('legacy2');
      const addLegacy = spawnSync(
        SEC,
        ['add-generic-password', '-T', bin, '-s', legacySvc, '-a', 'kiro-apikey', '-w', legacyVal1, kc],
        { encoding: 'utf8', timeout: timeoutMs },
      );
      assert.equal(addLegacy.status, 0, addLegacy.stderr);
      const stLegacy = runKfkc(bin, kc, ['stat', legacySvc], undefined, timeoutMs);
      assert.equal(stLegacy.status, 0, stLegacy.stderr);
      assert.equal(stLegacy.stdout, legacySvc + ' bytes=' + Buffer.byteLength(legacyVal1) + '\n');

      const putLegacy = runKfkc(bin, kc, ['put', legacySvc, 'kiro-apikey'], legacyVal2 + '\n', timeoutMs);
      assert.equal(putLegacy.status, 0, putLegacy.stderr);
      const legacyAttrs = spawnSync(SEC, ['find-generic-password', '-s', legacySvc, kc], {
        encoding: 'utf8',
        timeout: timeoutMs,
      });
      assert.equal(legacyAttrs.status, 0, legacyAttrs.stderr);
      assert.match(legacyAttrs.stdout, /"keyflip-kfkc"/, 'legacy item upgraded to keyflip-kfkc label on write');

      // 4. Item with keyflip: prefix but explicit foreign label is refused.
      const labeledForeignSvc = 'keyflip:kiro-apikey:labeled-foreign';
      const addLabeled = spawnSync(
        SEC,
        [
          'add-generic-password',
          '-s',
          labeledForeignSvc,
          '-a',
          'other',
          '-l',
          'foreign-app',
          '-w',
          mkFakeKey('lbl'),
          kc,
        ],
        { encoding: 'utf8', timeout: timeoutMs },
      );
      assert.equal(addLabeled.status, 0, addLabeled.stderr);
      const stLabeled = runKfkc(bin, kc, ['stat', labeledForeignSvc], undefined, timeoutMs);
      assert.equal(stLabeled.status, 6, stLabeled.stderr);
      assert.match(stLabeled.stderr, /not owned/);

      // 4b. Two items of one name, one of them foreign: a write or delete would reach both, so it is refused.
      const mixedSvc = 'keyflip:kiro-apikey:mixed';
      const mixedVal = mkFakeKey('mixed');
      assert.equal(runKfkc(bin, kc, ['put', mixedSvc, 'kiro-apikey'], mixedVal + '\n', timeoutMs).status, 0);
      const addMixed = spawnSync(
        SEC,
        ['add-generic-password', '-s', mixedSvc, '-a', 'other', '-l', 'foreign-app', '-w', mkFakeKey('fgn'), kc],
        { encoding: 'utf8', timeout: timeoutMs },
      );
      assert.equal(addMixed.status, 0, addMixed.stderr);
      for (const args of [
        ['put', mixedSvc, 'kiro-apikey'],
        ['set', mixedSvc],
        ['del', mixedSvc],
      ]) {
        const r = runKfkc(bin, kc, args, mkFakeKey('next') + '\n', timeoutMs);
        assert.equal(r.status, 6, args[0] + ': ' + r.stderr);
      }
      const still = spawnSync(SEC, ['find-generic-password', '-s', mixedSvc, '-a', 'other', kc], {
        encoding: 'utf8',
        timeout: timeoutMs,
      });
      assert.equal(still.status, 0, 'the foreign item is still there');

      // 4c. An account name that is not UTF-8 writes nothing.
      const badSvc = 'keyflip:kiro-apikey:bad-account';
      const bad = spawnSync('/bin/sh', ['-c', '"$0" put "$1" "$(printf \'\\377\')"', bin, badSvc], {
        input: mkFakeKey('bad') + '\n',
        encoding: 'utf8',
        timeout: timeoutMs,
        env: Object.assign({}, process.env, { KFKC_KEYCHAIN: kc }),
      });
      assert.equal(bad.status, 7, bad.stderr);
      assert.equal(runKfkc(bin, kc, ['stat', badSvc], undefined, timeoutMs).status, 4);

      // 5. Kiro CLI live items refuse set unless KFKC_ALLOW_KIRO_SWITCH=1 is explicitly set.
      const kiroLiveVal = mkFakeKey('kirolive');
      const addKiro = spawnSync(
        SEC,
        ['add-generic-password', '-s', 'kirocli:odic:token', '-a', 'kiro', '-w', kiroLiveVal, kc],
        { encoding: 'utf8', timeout: timeoutMs },
      );
      assert.equal(addKiro.status, 0, addKiro.stderr);
      const setDenied = runKfkc(bin, kc, ['set', 'kirocli:odic:token'], mkFakeKey('next') + '\n', timeoutMs);
      assert.equal(setDenied.status, 6, setDenied.stderr);
      const setAllowed = spawnSync(bin, ['set', 'kirocli:odic:token'], {
        encoding: 'utf8',
        input: mkFakeKey('next') + '\n',
        timeout: timeoutMs,
        env: Object.assign({}, process.env, { KFKC_KEYCHAIN: kc, KFKC_ALLOW_KIRO_SWITCH: '1' }),
      });
      assert.equal(setAllowed.status, 0, setAllowed.stderr);

      // 6. A service name that is not valid UTF-8 is refused in every mode. Node passes arguments as UTF-8, so the
      //    shell writes the byte.
      for (const mode of ['get', 'stat', 'del', 'set', 'put']) {
        const r = spawnSync('/bin/sh', ['-c', 'exec "$0" "$1" "$(printf "keyflip:\\377")" acct', bin, mode], {
          encoding: 'utf8',
          input: mkFakeKey('name') + '\n',
          timeout: timeoutMs,
          env: Object.assign({}, process.env, { KFKC_KEYCHAIN: kc }),
        });
        assert.equal(r.status, 7, mode + ': ' + r.stderr);
        assert.match(r.stderr, /not valid UTF-8/);
        assert.equal(r.stdout, '');
      }
      const after = runKfkc(bin, kc, ['get', ownedSvc1], undefined, timeoutMs);
      assert.equal(after.stdout, ownedVal1, 'the items are unchanged');
    } finally {
      if (prevHelperDir === undefined) delete process.env.KEYFLIP_HELPER_DIR;
      else process.env.KEYFLIP_HELPER_DIR = prevHelperDir;
      if (prevKcFile === undefined) delete process.env.KEYFLIP_KEYCHAIN_FILE;
      else process.env.KEYFLIP_KEYCHAIN_FILE = prevKcFile;
      spawnSync(SEC, ['delete-keychain', kc], { encoding: 'utf8', timeout: timeoutMs });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
