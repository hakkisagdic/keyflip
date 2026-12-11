// Scan stdout, stderr, and ledger/log/config files produced by commands that touch Keychain items
// for raw secret values, 12+ hex prefixes of SHA-256/SHA-1 digests, and base64 encodings (FAB-3890).
// Fake secrets are constructed at runtime via string concatenation; only confined throwaway keychains are used.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as ak from '../src/kiroapikey.js';
import KeychainStore, { SECURITY } from '../src/stores/keychain.js';
import { slow } from './helpers.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'keyflip.js');
const DARWIN = process.platform === 'darwin';

function isKeychainUnreachable() {
  if (!DARWIN) return false;
  const probe = spawnSync(SECURITY, ['list-keychains', '-d', 'user'], {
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

function mkFakeKey(prefix) {
  return prefix + '_' + 'scan_' + crypto.randomBytes(12).toString('hex');
}

function assertNoSecretLeak(text, secret, label) {
  const s = String(text || '');
  assert.ok(!s.includes(secret), label + ': raw fake secret leaked');

  const sha256 = crypto.createHash('sha256').update(secret, 'utf8').digest('hex').toLowerCase();
  const sha1 = crypto.createHash('sha1').update(secret, 'utf8').digest('hex').toLowerCase();
  const hexMatches = s.match(/[0-9a-f]{12,}/gi) || [];
  for (const h of hexMatches) {
    const low = h.toLowerCase();
    assert.ok(!sha256.startsWith(low), label + ': SHA-256 digest prefix leaked (' + h + ')');
    assert.ok(!sha1.startsWith(low), label + ': SHA-1 digest prefix leaked (' + h + ')');
  }

  const b64 = Buffer.from(secret, 'utf8').toString('base64');
  const b64Unpadded = b64.replace(/=+$/, '');
  const b64Url = Buffer.from(secret, 'utf8').toString('base64url');
  for (const enc of [b64, b64Unpadded, b64Url]) {
    if (enc.length >= 8) {
      assert.ok(!s.includes(enc), label + ': base64 form of fake secret leaked');
    }
  }
}

function walkFiles(dir, out) {
  out = out || [];
  if (!fs.existsSync(dir)) return out;
  fs.readdirSync(dir, { withFileTypes: true }).forEach(function (ent) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(p, out);
    else if (ent.isFile()) out.push(p);
  });
  return out;
}

test('secret-output scanner catches raw values, 12-hex SHA-256/SHA-1 prefixes, and base64 encodings', function () {
  const secret = mkFakeKey('probe');
  const sha256Prefix = crypto.createHash('sha256').update(secret, 'utf8').digest('hex').slice(0, 12);
  const sha1Prefix = crypto.createHash('sha1').update(secret, 'utf8').digest('hex').slice(0, 12);
  const b64 = Buffer.from(secret, 'utf8').toString('base64');

  assert.throws(() => assertNoSecretLeak('val=' + secret, secret, 'raw'), /raw fake secret/);
  assert.throws(() => assertNoSecretLeak('sha=' + sha256Prefix, secret, 'sha256'), /SHA-256 digest prefix/);
  assert.throws(() => assertNoSecretLeak('sha=' + sha1Prefix, secret, 'sha1'), /SHA-1 digest prefix/);
  assert.throws(() => assertNoSecretLeak('b64=' + b64, secret, 'b64'), /base64 form/);
  assertNoSecretLeak('status=ok bytes=32', secret, 'clean');
});

test('in-process kiroapikey add/list/test/remove outputs and files leak no secret, digest, or base64', function () {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'kf-secscan-inproc-'));
  try {
    const cfg = path.join(dir, 'cfg');
    const ctx = { home: dir, platform: 'darwin', configDir: cfg, now: () => '2026-12-11T12:00:00.000Z' };
    const ownKey = mkFakeKey('own');
    const extKey = mkFakeKey('ext');
    const extSvc = 'kf-test-scan-' + crypto.randomBytes(6).toString('hex');
    const items = { [extSvc]: extKey };
    const logs = [];
    const run = function (cmd, args, input) {
      logs.push([cmd].concat(args || []).join(' '));
      if (cmd === SECURITY) {
        const svc = args[args.indexOf('-s') + 1];
        if (args[0] === 'find-generic-password') {
          if (!(svc in items)) return { code: 44, stdout: '', stderr: 'not found', error: null, timedOut: false };
          return {
            code: 0,
            stdout: args.includes('-w') ? items[svc] + '\n' : 'attributes\n',
            stderr: '',
            error: null,
            timedOut: false,
          };
        }
      }
      if (cmd === '/fake/kfkc') {
        if (args[0] === 'put') {
          items[args[1]] = input;
          return {
            code: 0,
            stdout: 'put ' + args[1] + ' (' + input.length + ' bytes)\n',
            stderr: '',
            error: null,
            timedOut: false,
          };
        }
        if (args[0] === 'stat') {
          const v = items[args[1]];
          return {
            code: v ? 0 : 4,
            stdout: v ? args[1] + ' bytes=' + v.length + '\n' : '',
            stderr: '',
            error: null,
            timedOut: false,
          };
        }
        if (args[0] === 'get') {
          const v = items[args[1]];
          return { code: v ? 0 : 4, stdout: v || '', stderr: '', error: null, timedOut: false };
        }
        if (args[0] === 'del') {
          delete items[args[1]];
          return { code: 0, stdout: '', stderr: '', error: null, timedOut: false };
        }
      }
      return { code: 0, stdout: 'OK\n', stderr: '', error: null, timedOut: false };
    };
    const deps = { run: run, helper: '/fake/kfkc' };
    const captured = [];
    const capture = (v) => captured.push(typeof v === 'string' ? v : JSON.stringify(v));

    capture(ak.addByValue(ctx, 'own1', ownKey + '\n', Object.assign({ length: true }, deps)));
    capture(ak.addByService(ctx, 'ext1', extSvc, Object.assign({ length: true, notify: capture }, deps)));
    capture(ak.listKeys(ctx, deps));
    capture(ak.listKeys(ctx, Object.assign({ length: true, notify: capture }, deps)));

    const echoStub = path.join(dir, 'echo.sh');
    fs.writeFileSync(echoStub, '#!/bin/sh\necho "bad $KIRO_API_KEY" >&2\nexit 1\n', { mode: 0o755 });
    const realStubDeps = {
      run: (cmd, args, input, opts) => {
        if (cmd === echoStub) {
          const r = spawnSync(cmd, args, { encoding: 'utf8', env: opts && opts.env, timeout: 5000 * slow() });
          return {
            code: r.status ?? 1,
            stdout: r.stdout || '',
            stderr: r.stderr || '',
            error: r.error || null,
            timedOut: false,
          };
        }
        return run(cmd, args, input, opts);
      },
      helper: '/fake/kfkc',
      kiroCli: echoStub,
      env: { PATH: process.env.PATH },
    };
    capture(ak.testKey(ctx, 'own1', { timeoutS: 10 }, realStubDeps));
    capture(ak.testKey(ctx, 'ext1', { timeoutS: 10 }, realStubDeps));
    capture(ak.removeKey(ctx, 'ext1', {}, deps));
    capture(ak.removeKey(ctx, 'own1', { deleteItem: true }, deps));

    const allTexts = captured.concat(logs).concat(walkFiles(cfg).map((f) => fs.readFileSync(f, 'utf8')));
    const combined = allTexts.join('\n');
    assertNoSecretLeak(combined, ownKey, 'inproc ownKey');
    assertNoSecretLeak(combined, extKey, 'inproc extKey');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'CLI commands touching confined test keychain emit no secret, 12-hex SHA prefix, or base64 to stdout, stderr, or files',
  {
    skip: !DARWIN
      ? 'macOS-only: confined Keychain CLI scan'
      : KEYCHAIN_UNREACHABLE && 'macOS Keychain service not reachable in this environment (sandboxed gate)',
  },
  function () {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'kf-secscan-cli-'));
    const kc = path.join(dir, 'scan.keychain-db');
    const timeoutMs = 15000 * slow();
    try {
      const made = spawnSync(SECURITY, ['create-keychain', '-p', 'pw', kc], { encoding: 'utf8', timeout: timeoutMs });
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
      spawnSync(SECURITY, ['unlock-keychain', '-p', 'pw', kc], { encoding: 'utf8', timeout: timeoutMs });

      const home = path.join(dir, 'home');
      const cfg = path.join(home, '.config', 'keyflip');
      const helperDir = path.join(dir, 'helper');
      fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
      fs.mkdirSync(cfg, { recursive: true });

      const ownKey = mkFakeKey('cliown');
      const extKey = mkFakeKey('cliext');
      const claudeAccess = mkFakeKey('sk_ant_access');
      const claudeRefresh = mkFakeKey('sk_ant_refresh');
      const foreignSvc = 'kf-test-scan-' + crypto.randomBytes(6).toString('hex');

      const addExt = spawnSync(SECURITY, ['add-generic-password', '-s', foreignSvc, '-a', 'acct', '-w', extKey, kc], {
        encoding: 'utf8',
        timeout: timeoutMs,
      });
      assert.equal(addExt.status, 0, addExt.stderr);

      // Seed a fake Claude OAuth credential inside the confined test keychain only.
      const store = new KeychainStore({ account: 'tester', keychainPath: kc });
      const blob = JSON.stringify({
        claudeAiOauth: {
          accessToken: claudeAccess,
          refreshToken: claudeRefresh,
          expiresAt: Date.now() + 3600 * 1000,
        },
      });
      store.setLive(blob);
      store.setProfile('scanacct', blob);
      fs.writeFileSync(
        path.join(home, '.claude.json'),
        JSON.stringify({
          oauthAccount: { emailAddress: 'scan@example.test', accountUuid: '00000000-0000-4000-8000-000000000001' },
        }),
      );
      fs.mkdirSync(path.join(cfg, 'profiles'), { recursive: true });
      fs.writeFileSync(
        path.join(cfg, 'profiles', 'scanacct.json'),
        JSON.stringify({
          name: 'scanacct',
          email: 'scan@example.test',
          oauthAccount: { emailAddress: 'scan@example.test', accountUuid: '00000000-0000-4000-8000-000000000001' },
        }),
      );

      const stub = path.join(dir, 'kiro-stub.sh');
      fs.writeFileSync(
        stub,
        '#!/bin/sh\nif [ "$1" = "chat" ]; then echo "rejected $KIRO_API_KEY" >&2; exit 1; fi\nexit 0\n',
        { mode: 0o755 },
      );

      const baseEnv = Object.assign({}, process.env, {
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: path.join(home, '.config'),
        KEYFLIP_CONFIG_DIR: cfg,
        KEYFLIP_VCS: 'off',
        KEYFLIP_TEST_OFFLINE: '1',
        KEYFLIP_KEYCHAIN_FILE: kc,
        KEYFLIP_HELPER_DIR: helperDir,
        KEYFLIP_KIRO_CLI: stub,
        KEYFLIP_APP_BUNDLE: path.join(dir, 'NoSuchClaude.app'),
      });

      const runCli = (args, input) =>
        spawnSync(process.execPath, [BIN].concat(args), {
          encoding: 'utf8',
          input: input,
          env: baseEnv,
          timeout: timeoutMs,
        });

      const outputs = [];
      const record = (res) => outputs.push(String(res.stdout || '') + '\n' + String(res.stderr || ''));

      let r = runCli(['kiro', 'apikey', 'add', 'own1', '--key-file', '-'], ownKey + '\n');
      assert.equal(r.status, 0, r.stderr);
      record(r);

      r = runCli(['kiro', 'apikey', 'add', 'ext1', '--keychain-service', foreignSvc]);
      assert.equal(r.status, 0, r.stderr);
      record(r);

      record(runCli(['kiro', 'apikey', 'list']));
      record(runCli(['kiro', 'apikey', 'list', '--json']));
      record(runCli(['kiro', 'apikey', 'list', '--length']));
      record(runCli(['kiro', 'apikey', 'list', '--length', '--json']));

      // Direct kfkc stat on owned item must also emit no digest.
      const kfkcBin = path.join(helperDir, 'kfkc');
      const st = spawnSync(kfkcBin, ['stat', 'keyflip:kiro-apikey:own1'], {
        encoding: 'utf8',
        timeout: timeoutMs,
        env: Object.assign({}, baseEnv, { KFKC_KEYCHAIN: kc }),
      });
      assert.equal(st.status, 0, st.stderr);
      record(st);

      record(runCli(['kiro', 'apikey', 'test', 'own1', '--json']));
      record(runCli(['kiro', 'apikey', 'test', 'ext1', '--json']));
      record(runCli(['kiro', 'apikey', 'remove', 'ext1']));
      record(runCli(['kiro', 'apikey', 'remove', 'own1', '--delete-item']));

      // Commands that touch KeychainStore / profile metadata in the confined keychain.
      record(runCli(['status', '--json']));
      record(runCli(['list', '--json']));
      record(runCli(['doctor', '--json']));

      const fileContents = walkFiles(cfg).map((f) => fs.readFileSync(f, 'utf8'));
      const everything = outputs.concat(fileContents).join('\n');

      for (const secret of [ownKey, extKey, claudeAccess, claudeRefresh]) {
        assertNoSecretLeak(everything, secret, 'cli + ledger/log/config');
      }
    } finally {
      spawnSync(SECURITY, ['delete-keychain', kc], { encoding: 'utf8', timeout: timeoutMs });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
