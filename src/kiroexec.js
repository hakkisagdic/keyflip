// `keyflip kiro apikey exec <name> -- <command...>`: run one command as a Kiro API key account (FAB-3885).
//
// The key goes from keyflip's own Keychain item to the child's KIRO_API_KEY and nowhere else: never an argument, never
// printed, logged or written to a file. The command owns the terminal (stdin, stdout and stderr are its own), its exit
// code is ours, and TERM, HUP and INT are passed on to it.
import os from 'os';
import { spawn } from 'child_process';
import { withUserBin } from './exec.js';
import { readOwnedKey } from './kiroapikey.js';

const SIGNALS = ['SIGTERM', 'SIGHUP', 'SIGINT'];

function childEnv(base, key) {
  const env = {};
  Object.keys(base).forEach(function (k) {
    if (k.toUpperCase() !== 'KIRO_API_KEY') env[k] = base[k]; // a key the caller had is another account's
  });
  env.KIRO_API_KEY = key;
  return withUserBin(env);
}

// -> the exit code of the command (128 + n when signal n ended it; 127 not found, 126 not runnable).
// d: the deps of readOwnedKey, and spawn, env, say (one line for the person).
async function execWithKey(ctx, account, argv, d) {
  d = d || {};
  if (!Array.isArray(argv) || !argv.length || !argv[0])
    throw new Error('usage: keyflip kiro apikey exec <name> -- <command> [args...]');
  const say = d.say || ((s) => process.stderr.write(s + '\n'));
  let key = await readOwnedKey(ctx, account, d);
  return await new Promise(function (resolve) {
    let child;
    try {
      child = (d.spawn || spawn)(argv[0], argv.slice(1), {
        stdio: 'inherit',
        env: childEnv(d.env || process.env, key),
      });
    } catch (e) {
      say('could not start ' + argv[0] + ': ' + ((e && e.code) || 'failed'));
      return resolve(126);
    } finally {
      key = null;
    }
    const handlers = SIGNALS.map(function (sig) {
      const h = function () {
        // Ctrl-C in a terminal reaches the command by itself; a second one could mean "quit now" to it.
        if (sig === 'SIGINT' && process.stdin.isTTY) return;
        child.kill(sig);
      };
      process.on(sig, h);
      return [sig, h];
    });
    const done = function (code) {
      handlers.forEach((x) => process.removeListener(x[0], x[1]));
      resolve(code);
    };
    child.on('error', function (e) {
      say('could not start ' + argv[0] + ': ' + ((e && e.code) || 'failed'));
      done(e && e.code === 'ENOENT' ? 127 : 126);
    });
    child.on('exit', function (code, signal) {
      done(typeof code === 'number' ? code : 128 + (os.constants.signals[signal] || 0));
    });
  });
}

// The command line: everything after the first `--` belongs to the command, whatever it looks like.
async function runExec(ctx, args, io) {
  const dd = args.indexOf('--');
  const own = dd === -1 ? args : args.slice(0, dd);
  const argv = dd === -1 ? [] : args.slice(dd + 1);
  if (own.length !== 1 || own[0][0] === '-' || !argv.length)
    return io.fail('usage: keyflip kiro apikey exec <name> -- <command> [args...]');
  try {
    process.exitCode = await execWithKey(ctx, own[0], argv, io.deps);
  } catch (e) {
    return io.fail(e.message);
  }
}

export { execWithKey, runExec, childEnv };
