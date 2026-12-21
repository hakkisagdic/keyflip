// Tiny process runner (sync and async). Never throws; returns a normalized result.
import { spawn, spawnSync } from 'child_process';
import path from 'path';
import os from 'os';
import { refuseCommand, active } from './spawnguard.js';
import * as _keychainwait from './keychainwait.js';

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

// End a call that ran out of time together with every process it started (opts.killGroup; the call then leads its
// own process group). kiro-cli starts `security`: killing only kiro-cli leaves that child waiting. ESRCH: all gone.
function killGroup(pid) {
  if (process.platform === 'win32' || !(pid > 1)) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
}

function run(cmd, args, input, opts) {
  opts = opts || {};
  input = withKeychainFileInput(cmd, args, input);
  args = withKeychainFile(cmd, args);
  // A test run never opens, quits or notifies through a real desktop tool (see spawnguard.js).
  const refusal = refuseCommand(cmd, args, input, opts);
  if (refusal) return refusal;
  // A Keychain read always has a limit, and is skipped at once while the Keychain did not answer (keychainwait.js).
  const kw = _keychainwait.before(cmd, args, opts);
  if (kw && kw.skipped) return kw;
  const timeoutMs = kw ? kw.timeoutMs : opts.timeoutMs;
  const res = spawnSync(cmd, args || [], {
    input: input,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: timeoutMs,
    cwd: opts.cwd, // undefined => inherit; orchestrator jobs must run in the job's own cwd
    env: withUserBin(opts.env), // undefined => inherit process.env (plus the user's bin dirs, see above)
    detached: opts.killGroup === true && process.platform !== 'win32',
  });
  if (opts.killGroup === true && res.error && res.error.code === 'ETIMEDOUT') killGroup(res.pid);
  const out = {
    code: typeof res.status === 'number' ? res.status : 1,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error || null,
    timedOut: !!(res.error && res.error.code === 'ETIMEDOUT'),
  };
  _keychainwait.after(cmd, args, out, undefined, timeoutMs);
  return out;
}

const MAX_ASYNC_BUFFER = 1024 * 1024;
const EXIT_CLOSE_GRACE_MS = 100;

function runAsync(cmd, args, input, opts) {
  opts = opts || {};
  input = withKeychainFileInput(cmd, args, input);
  args = withKeychainFile(cmd, args);
  // A test run never opens, quits or notifies through a real desktop tool (see spawnguard.js).
  const refusal = refuseCommand(cmd, args, input, opts);
  if (refusal) return Promise.resolve(refusal);
  const kw = _keychainwait.before(cmd, args, opts);
  if (kw && kw.skipped) return Promise.resolve(kw);
  const timeoutMs = kw ? kw.timeoutMs : opts.timeoutMs;
  return new Promise(function (resolve) {
    let settled = false;
    let timer = null;
    let exitTimer = null;
    let child = null;
    function destroyStreams() {
      if (!child) return;
      for (const stream of [child.stdout, child.stderr, child.stdin]) {
        if (stream && !stream.destroyed) {
          try {
            stream.destroy();
          } catch {
            /* ignore */
          }
        }
      }
    }
    function finish(res, destroy) {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (exitTimer) {
        clearTimeout(exitTimer);
        exitTimer = null;
      }
      if (destroy) destroyStreams();
      _keychainwait.after(cmd, args, res, undefined, timeoutMs);
      resolve(res);
    }
    try {
      child = spawn(cmd, args || [], {
        cwd: opts.cwd,
        env: withUserBin(opts.env),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: opts.killGroup === true && process.platform !== 'win32',
      });
    } catch (error) {
      finish({ code: 1, stdout: '', stderr: '', error: error, timedOut: false });
      return;
    }
    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let errBytes = 0;
    if (child.stdout) {
      child.stdout.on('data', function (chunk) {
        if (outBytes >= MAX_ASYNC_BUFFER) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const room = MAX_ASYNC_BUFFER - outBytes;
        const slice = buf.length > room ? buf.subarray(0, room) : buf;
        outChunks.push(slice);
        outBytes += slice.length;
      });
    }
    if (child.stderr) {
      child.stderr.on('data', function (chunk) {
        if (errBytes >= MAX_ASYNC_BUFFER) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const room = MAX_ASYNC_BUFFER - errBytes;
        const slice = buf.length > room ? buf.subarray(0, room) : buf;
        errChunks.push(slice);
        errBytes += slice.length;
      });
    }
    if (child.stdin) {
      child.stdin.on('error', function () {
        /* ignore EPIPE */
      });
      if (typeof input === 'string') child.stdin.end(input, 'utf8');
      else child.stdin.end();
    }
    if (timeoutMs > 0) {
      timer = setTimeout(function () {
        if (opts.killGroup === true) killGroup(child.pid);
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
        finish(
          {
            code: 1,
            stdout: Buffer.concat(outChunks).toString('utf8'),
            stderr: Buffer.concat(errChunks).toString('utf8'),
            error: null,
            timedOut: true,
          },
          true,
        );
      }, timeoutMs);
    }
    child.on('error', function (error) {
      finish({ code: 1, stdout: '', stderr: '', error: error, timedOut: false });
    });
    child.on('exit', function (code) {
      if (settled || exitTimer) return;
      const exitCode = typeof code === 'number' ? code : 1;
      exitTimer = setTimeout(function () {
        finish(
          {
            code: exitCode,
            stdout: Buffer.concat(outChunks).toString('utf8'),
            stderr: Buffer.concat(errChunks).toString('utf8'),
            error: null,
            timedOut: false,
          },
          true,
        );
      }, EXIT_CLOSE_GRACE_MS);
    });
    child.on('close', function (code) {
      finish({
        code: typeof code === 'number' ? code : 1,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        error: null,
        timedOut: false,
      });
    });
  });
}

export { run, runAsync, withKeychainFile, withKeychainFileInput, withUserBin };
