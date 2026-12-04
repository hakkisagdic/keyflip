// Tiny synchronous process runner. Never throws; returns a normalized result.
import { spawnSync } from 'child_process';
import path from 'path';
import os from 'os';
import { refuseCommand, active } from './spawnguard.js';

// KEYFLIP_KEYCHAIN_FILE (documented; set by the test setup to a throwaway file) sends every item-level
// `security` call that names no keychain to that one file instead of the login Keychain.
const ITEM_CMDS = new Set(['find-generic-password', 'add-generic-password', 'delete-generic-password']);
// The variable only counts while the test guard is active; a real run ignores it.
function confinedFile() {
  const file = process.env.KEYFLIP_KEYCHAIN_FILE;
  return file && active() ? file : null;
}
function withKeychainFile(cmd, args) {
  const file = confinedFile();
  if (!file || path.basename(String(cmd)) !== 'security' || !Array.isArray(args) || !ITEM_CMDS.has(args[0]))
    return args;
  if (args.some((a) => /\.keychain(-db)?$/.test(String(a)))) return args;
  return args.concat([file]);
}

// The same redirection for `security -i`, whose commands arrive on stdin one per line.
function withKeychainFileInput(cmd, args, input) {
  const file = confinedFile();
  if (!file || path.basename(String(cmd)) !== 'security' || !Array.isArray(args) || args[0] !== '-i') return input;
  if (typeof input !== 'string' || /\.keychain(-db)?\b/.test(input.split('\n').slice(0, 1).join(''))) return input;
  const q = '"' + file.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  return input
    .split('\n')
    .map(function (line, i) {
      return i === 0 && ITEM_CMDS.has(line.split(' ')[0]) ? line + ' ' + q : line;
    })
    .join('\n');
}

// launchd starts keyflipd with PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:..., which has no ~/.local/bin,
// where agy, qodercli and kiro-cli live (4 Dec 2026: the daemon's agy reading failed with "no reading" while the
// same call worked in a shell). Directories the caller's PATH lacks are appended, never put first.
function withUserBin(env) {
  if (process.platform === 'win32') return env;
  const base = env || process.env;
  const home = base.HOME || os.homedir();
  const cur = String(base.PATH || '')
    .split(path.delimiter)
    .filter(Boolean);
  const add = [path.join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'].filter(
    (d) => cur.indexOf(d) === -1,
  );
  if (!add.length) return env;
  return Object.assign({}, base, { PATH: cur.concat(add).join(path.delimiter) });
}

function run(cmd, args, input, opts) {
  opts = opts || {};
  input = withKeychainFileInput(cmd, args, input);
  args = withKeychainFile(cmd, args);
  // A test run never opens, quits or notifies through a real desktop tool (see spawnguard.js).
  const refusal = refuseCommand(cmd, args, input, opts);
  if (refusal) return refusal;
  const res = spawnSync(cmd, args || [], {
    input: input,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: opts.timeoutMs,
    cwd: opts.cwd, // undefined => inherit; orchestrator jobs must run in the job's own cwd
    env: withUserBin(opts.env), // undefined => inherit process.env (plus the user's bin dirs, see above)
  });
  return {
    code: typeof res.status === 'number' ? res.status : 1,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error || null,
    timedOut: !!(res.error && res.error.code === 'ETIMEDOUT'),
  };
}

export { run, withKeychainFile, withKeychainFileInput, withUserBin };
