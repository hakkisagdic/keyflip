// The real Keyflip.app, signed with its own certificate, and a stand-in Claude (test/fixtures/fake-claude) that asks whether to
// quit. FAB-4823. This makes a keychain file, opens windows and needs the Accessibility permission, which GitHub's own macOS
// machines give to what they run. So it runs on those throwaway machines and nowhere else, above all not on a person's Mac, and
// only here the stand-ins for `security` and `open` that test/run.js puts first on PATH are left out.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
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
    const listFile = path.join(os.userInfo().homedir, 'Library', 'Preferences', 'com.apple.security.plist');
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

    // One stand-in Claude, asked to quit by quitClaude -> { r, answers: the buttons Claude says were pressed, alive }. It is
    // no child of this process: an ended child stays in the process list until its parent looks, and Claude is no child either.
    const log = path.join(base, 'claude.log');
    const said = () => fs.readFileSync(log, 'utf8');
    const quit = async (mode, bin, waitMs) => {
      fs.writeFileSync(log, '');
      const start = '"$1" "$2" >"$3" 2>&1 </dev/null & echo $!';
      const pid = Number(must('/bin/sh', ['-c', start, 'sh', exe, mode, log]).stdout.trim());
      const alive = () => sh('ps', ['-o', 'pid=', '-p', String(pid)]).stdout.trim() !== '';
      try {
        for (let i = 0; i < 300 && !said().includes('up'); i++) await new Promise((ok) => setTimeout(ok, 100));
        assert.ok(said().includes('up'), 'the stand-in is on the screen: ' + said());
        const r = await appctl.quitClaude('darwin', {
          run: (cmd, args) => sh(cmd, args),
          appBin: bin,
          pids: [pid],
          waitMs: waitMs,
          isRunning: alive,
        });
        return { r, answers: (said().match(/answer \d/g) || []).map((l) => Number(l.slice(7))), alive: alive() };
      } finally {
        if (alive()) process.kill(pid, 'SIGKILL');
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
      assert.deepStrictEqual(
        [done.r.pressed, done.answers, done.alive],
        ['Quit anyway', [0], false],
        mode + ': ' + JSON.stringify(done.r),
      );
      assert.strictEqual(done.r.attempts[0].closed, true);
    }
    // Not closed. What else is on the screen (a dialog of the runner's own system) decides which of the two words it is.
    const open = ['timeout', 'foreign-dialog'];
    // A question with a text field is not the quit confirmation.
    const field = await quit('field', direct, 6000);
    assert.ok(open.includes(field.r.result), JSON.stringify(field.r));
    assert.deepStrictEqual([field.answers, field.alive, field.r.pressed], [[], true, undefined]);
    // An app that stays open after the press: tried three times, never called closed.
    const stubborn = await quit('stubborn', direct, 15000);
    assert.ok(open.includes(stubborn.r.result), JSON.stringify(stubborn.r));
    assert.strictEqual(stubborn.alive, true);
    const quits = stubborn.answers.filter((n) => n === 0).length;
    assert.ok(quits >= 1 && quits <= 3 && !stubborn.answers.includes(1), 'answers ' + stubborn.answers);
  },
);
