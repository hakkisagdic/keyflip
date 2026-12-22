// The real Keyflip.app, signed with its own certificate, and a stand-in Claude (test/fixtures/fake-claude) that asks whether to
// quit. FAB-4823. This makes a keychain file, opens windows and needs the Accessibility permission, which GitHub's own macOS
// machines give to what they run. So it runs on those throwaway machines and nowhere else, above all not on a person's Mac, and
// only here the stand-ins for `security` and `open` that test/run.js puts first on PATH are left out.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as appctl from '../src/platform.js';

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const HERE =
  process.platform === 'darwin' &&
  process.env.GITHUB_ACTIONS === 'true' &&
  process.env.RUNNER_ENVIRONMENT === 'github-hosted';

const PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.anthropic.claudefordesktop</string>
<key>CFBundleExecutable</key><string>Claude</string>
<key>CFBundleName</key><string>Claude</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
`;

test(
  "Keyflip.app keeps its signature over a rebuild and presses Claude's quit confirmation, only that",
  { skip: !HERE && 'GitHub macOS only' },
  async function (t) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-quit-window-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const signDir = path.join(base, 'signing');
    const sh = (cmd, args) => {
      const r = spawnSync(cmd, args, {
        encoding: 'utf8',
        timeout: 300000,
        env: Object.assign({}, process.env, { KEYFLIP_SIGN_DIR: signDir, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }),
      });
      return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
    };
    const must = (cmd, args) => {
      const r = sh(cmd, args);
      assert.strictEqual(r.code, 0, cmd + ': ' + r.stderr);
      return r;
    };
    const app = path.join(base, 'Keyflip.app');
    // The keychain search list, as macOS keeps it on disk.
    const listFile = path.join(os.homedir(), 'Library', 'Preferences', 'com.apple.security.plist');
    const searchList = () => (fs.existsSync(listFile) ? fs.readFileSync(listFile, 'base64') : null);
    const keychains = searchList();
    const buildScript = path.join(REPO_ROOT, 'scripts', 'build-keyflip-app.sh');
    const built = must('bash', [buildScript, '--out', app]);
    assert.match(built.stdout, /^Signed with: Keyflip Local Signing \(/m, built.stderr);

    // macOS keeps a permission for the app's "designated requirement": the same one after a build of other code.
    const requirement = () => must('codesign', ['-d', '-r-', app]).stdout;
    const cdhash = () => /^CDHash=(.*)$/m.exec(must('codesign', ['-dvvv', app]).stderr)[1];
    const before = requirement();
    assert.match(before, /identifier "dev\.keyflip\.notify" and certificate leaf = H"[0-9a-f]{40}"/);
    const oldCode = cdhash();
    const copy = path.join(base, 'copy');
    fs.cpSync(path.join(REPO_ROOT, 'src', 'native'), path.join(copy, 'src', 'native'), { recursive: true });
    fs.mkdirSync(path.join(copy, 'scripts'));
    fs.copyFileSync(buildScript, path.join(copy, 'scripts', 'build-keyflip-app.sh'));
    fs.appendFileSync(path.join(copy, 'src', 'native', 'keyflip-app', 'claude-quit.swift'), 'let laterVersion = 2\n');
    must('bash', [path.join(copy, 'scripts', 'build-keyflip-app.sh'), '--out', app]);
    assert.notStrictEqual(cdhash(), oldCode, 'it is another build');
    assert.strictEqual(requirement(), before);
    // The certificate stays in its own two files, the password readable by the person only, and the search list is as it was.
    assert.deepStrictEqual(fs.readdirSync(signDir).sort(), ['keychain-pass', 'keyflip-signing.keychain-db']);
    assert.strictEqual(fs.statSync(path.join(signDir, 'keychain-pass')).mode & 0o777, 0o600);
    assert.strictEqual(searchList(), keychains);

    const claude = path.join(base, 'Claude.app');
    const exe = path.join(claude, 'Contents', 'MacOS', 'Claude');
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(path.join(claude, 'Contents', 'Info.plist'), PLIST);
    const fake = path.join(REPO_ROOT, 'test', 'fixtures', 'fake-claude', 'main.swift');
    must('swiftc', ['-framework', 'Cocoa', fake, '-o', exe]);
    must('codesign', ['--force', '--sign', '-', claude]);

    // One stand-in Claude, asked to quit by quitClaude -> { result, answers: the buttons Claude says were pressed, alive }.
    const quit = async (mode, bin, waitMs) => {
      const child = spawn(exe, [mode], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      let gone = false;
      child.on('exit', () => (gone = true));
      try {
        for (let i = 0; i < 300 && !out.includes('up'); i++) await new Promise((r) => setTimeout(r, 100));
        assert.ok(out.includes('up'), 'the stand-in is on the screen');
        const r = await appctl.quitClaude('darwin', {
          run: (cmd, args) => sh(cmd, args),
          appBin: bin,
          pids: [child.pid],
          waitMs: waitMs,
          isRunning: () => {
            // The exit event waits for this loop to give way; the process itself can be asked at once.
            const s = sh('ps', ['-o', 'stat=', '-p', String(child.pid)]).stdout.trim();
            return s !== '' && !s.startsWith('Z');
          },
        });
        await new Promise((ok) => setTimeout(ok, 200));
        return { r, answers: (out.match(/answer \d/g) || []).map((l) => Number(l.slice(7))), alive: !gone };
      } finally {
        child.kill('SIGKILL');
      }
    };

    // Opened as an app of its own, Keyflip.app has not been given the permission: the request is made, nothing is pressed.
    const bundled = path.join(app, 'Contents', 'MacOS', 'Keyflip');
    const without = await quit('sheet', bundled, 20000);
    assert.strictEqual(without.r.result, 'needs-accessibility', without.r.message);
    assert.deepStrictEqual([without.answers, without.alive], [[], true]);

    // Started by the test, it counts as part of the runner, which has it.
    const direct = path.join(base, 'as-the-runner');
    fs.writeFileSync(direct, '#!/bin/sh\nexec "' + bundled + '" "$@"\n', { mode: 0o755 });
    const access = JSON.parse(sh(direct, ['--claude-access']).stdout);
    if (access.code !== 'trusted') return t.skip('this runner does not have the Accessibility permission');

    for (const mode of ['sheet', 'dialog']) {
      const done = await quit(mode, direct, 20000);
      assert.strictEqual(done.r.result, 'closed', mode + ': ' + done.r.message);
      assert.deepStrictEqual([done.r.pressed, done.answers, done.alive], ['Quit anyway', [0], false], mode);
      assert.strictEqual(done.r.attempts[0].closed, true);
    }
    // A question with a text field is not the quit confirmation.
    const field = await quit('field', direct, 6000);
    assert.deepStrictEqual([field.r.result, field.answers, field.alive], ['timeout', [], true], field.r.message);
    // An app that stays open after the press: tried three times, never called closed.
    const stubborn = await quit('stubborn', direct, 15000);
    assert.strictEqual(stubborn.r.result, 'timeout', stubborn.r.message);
    assert.strictEqual(stubborn.alive, true);
    assert.ok(stubborn.answers.length >= 1 && stubborn.answers.every((n) => n === 0));
  },
);
