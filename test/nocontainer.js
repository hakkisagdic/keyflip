// Refuses, and writes down, every `fs` open (a file's content, a folder's listing) and every program argument below
// another app's container: `~/Library/Group Containers`, `~/Library/Containers`. macOS answers such an open with a
// window and holds the call until somebody clicks; `stat` is free and stays allowed.
//
// Preloaded into a CLI under test with NODE_OPTIONS=--import=<this file>, so its children have it too. The refusals
// go to the file KEYFLIP_TEST_CONTAINER_LOG names, one line each.
import cp from 'child_process';
import fs from 'fs';
import { syncBuiltinESMExports } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';

const INSIDE = /[\\/]Library[\\/](?:Group )?Containers(?:[\\/]|$)/i;
const log = process.env.KEYFLIP_TEST_CONTAINER_LOG;
const append = fs.appendFileSync;
const real = fs.realpathSync;

function isInside(arg) {
  let p = arg instanceof URL ? fileURLToPath(arg) : Buffer.isBuffer(arg) ? arg.toString() : arg;
  if (typeof p !== 'string') return false;
  p = path.resolve(p);
  if (INSIDE.test(p)) return true;
  try {
    return INSIDE.test(real(p));
  } catch {
    return false;
  }
}

function guard(object, name, pathArgs, answers) {
  const original = object[name];
  if (typeof original !== 'function') return;
  object[name] = function (...args) {
    const hit = args.slice(0, pathArgs).find(isInside);
    if (hit === undefined) return original.apply(this, args);
    append(log, name + ' ' + hit + '\n');
    const e = Object.assign(new Error('EPERM: operation not permitted, ' + name), { code: 'EPERM' });
    const callback = args[args.length - 1];
    if (answers === 'promise') return Promise.reject(e);
    if (answers === 'callback' && typeof callback === 'function') return void process.nextTick(callback, e);
    throw e;
  };
}

if (log) {
  const one = ['open', 'readFile', 'readdir', 'opendir'];
  const two = ['copyFile', 'cp'];
  one.concat(two).forEach((name) => {
    const n = two.includes(name) ? 2 : 1;
    guard(fs, name + 'Sync', n);
    guard(fs, name, n, 'callback');
    guard(fs.promises, name, n, 'promise');
  });
  guard(fs, 'createReadStream', 1);
  ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync'].forEach((name) => {
    const original = cp[name];
    cp[name] = function (...args) {
      const words = [args[0]].concat(Array.isArray(args[1]) ? args[1] : []);
      const hit = words.find((w) => typeof w === 'string' && INSIDE.test(w));
      if (hit) append(log, name + ' ' + hit + '\n');
      return original.apply(this, args);
    };
  });
  syncBuiltinESMExports();
}
