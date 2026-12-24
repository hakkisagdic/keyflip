// What sample.js, chunks.js and rank.js share: a safe output directory and JSONL files.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

export function fail(message) {
  console.error(message);
  process.exit(1);
}

export const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

// The outputs hold private conversations, so they never go where a commit could pick them up. Checked before
// anything is created, on the real path (a link into a repository is still in it).
export function outDir(dir) {
  if (!dir) fail('--out is missing');
  let real = path.resolve(dir);
  const missing = [];
  while (!fs.existsSync(real)) {
    missing.unshift(path.basename(real));
    real = path.dirname(real);
  }
  real = fs.realpathSync(real);
  for (let d = real; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) fail('refused: ' + dir + ' is inside a git work tree');
    if (fs.existsSync(path.join(d, 'meta.json'))) fail('refused: ' + dir + " is inside keyflip's index");
    if (path.dirname(d) === d) break;
  }
  const out = path.join(real, ...missing);
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  return out;
}

// Rows go to a temporary file that takes the real name only when it is complete.
export function lineWriter(file) {
  const tmp = file + '.tmp';
  const fd = fs.openSync(tmp, 'w', 0o600);
  return {
    add: (row) => fs.writeSync(fd, JSON.stringify(row) + '\n'),
    done: () => {
      fs.closeSync(fd);
      fs.renameSync(tmp, file);
    },
  };
}

export function writeJson(file, value) {
  const w = lineWriter(file);
  w.add(value);
  w.done();
}

// The message of a parse error quotes the file, and these files hold private questions.
export function readJson(file) {
  const text = fs.readFileSync(file, 'utf8');
  try {
    return JSON.parse(text);
  } catch {
    return fail(path.basename(file) + ' is not valid JSON');
  }
}

// Line by line from the bytes: one string of a whole file would meet V8's length limit first. An error names the line
// and does not quote it, as in readJson().
export function* readLines(file) {
  const buf = fs.readFileSync(file);
  for (let at = 0, line = 1; at < buf.length; line++) {
    let end = buf.indexOf(10, at);
    if (end === -1) end = buf.length;
    if (end > at) {
      let row;
      try {
        row = JSON.parse(buf.toString('utf8', at, end));
      } catch {
        fail(path.basename(file) + ' line ' + line + ' is not valid JSON');
      }
      yield row;
    }
    at = end + 1;
  }
}
