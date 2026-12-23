// FAB-2914 D4: read a gzipped transcript (the archive's `<session>.jsonl.gz`) line by line, synchronously,
// so every parser that streams a plain `.jsonl` reads an archived one the same way.
//
// A small archive is decompressed in memory (up to MEMORY_BYTES) and split at the byte level, so no
// multi-hundred-MB string is ever built. A bigger one is decompressed by a child Node process into a
// private temp file (dir 0700, file 0600), which the caller then streams like any other source; the temp
// dir is removed when the read ends, whatever happens. zlib has no synchronous streaming API, and the
// parsers are synchronous. Zero-dep; no shell.
//
// `maxBytes` limits the unpacked size on both ways: unpacking stops there with a GZ_TOO_LARGE error, before a line is
// handed out. The size a gz file states about itself is not trusted (it is kept modulo 4 GB).
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { spawnSync } from 'child_process';

const MEMORY_BYTES = 64 * 1024 * 1024;
const CHILD_TIMEOUT_MS = 10 * 60 * 1000;
const CHILD_TOO_LARGE = 3; // the child's exit code for it
// The child gets the two paths and the limit as arguments, never inside the script text.
const GUNZIP_SCRIPT =
  "const fs=require('fs'),zlib=require('zlib'),{pipeline,Transform}=require('stream');" +
  'const [src,out,max]=process.argv.slice(1);let n=0,code=1;' +
  'const cap=new Transform({transform(c,_,cb){n+=c.length;if(n<=Number(max))return cb(null,c);' +
  'code=' +
  CHILD_TOO_LARGE +
  ';cb(new Error("too large"));}});' +
  'pipeline(fs.createReadStream(src),zlib.createGunzip(),cap,fs.createWriteStream(out,{mode:0o600,flags:"wx"}),' +
  '(e)=>{if(e){process.stderr.write(String(e&&e.message||e));process.exitCode=code;}});';

function isGz(file) {
  return /\.gz$/i.test(String(file || ''));
}

function tooLarge(file) {
  const e = new Error(path.basename(file) + ' is over the size limit when decompressed');
  e.code = 'GZ_TOO_LARGE';
  return e;
}

// The whole decompressed file when it fits in `limit` bytes, else null. A corrupt file throws.
function gunzipSmall(file, limit) {
  const comp = fs.readFileSync(file);
  try {
    return zlib.gunzipSync(comp, { maxOutputLength: limit > 0 ? limit : MEMORY_BYTES });
  } catch (e) {
    if (e && e.code === 'ERR_BUFFER_TOO_LARGE') return null;
    throw new Error('could not decompress ' + path.basename(file) + ': ' + ((e && e.message) || e), { cause: e });
  }
}

// Decompress into a private temp file (up to maxBytes, when given), hand its path to fn, and remove it afterwards.
function withGunzippedFile(file, fn, maxBytes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-gz-'));
  try {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* best-effort (Windows) */
    }
    const out = path.join(dir, 'source.jsonl');
    const max = String(maxBytes > 0 ? maxBytes : Infinity);
    const r = spawnSync(process.execPath, ['-e', GUNZIP_SCRIPT, file, out, max], {
      stdio: ['ignore', 'ignore', 'pipe'],
      encoding: 'utf8',
      timeout: CHILD_TIMEOUT_MS,
      windowsHide: true,
    });
    if (!r.error && r.status === CHILD_TOO_LARGE) throw tooLarge(file);
    if (r.error || r.status !== 0) {
      const why = (r.error && r.error.message) || String(r.stderr || '').split('\n')[0] || 'exit ' + r.status;
      throw new Error('could not decompress ' + path.basename(file) + ': ' + why);
    }
    return fn(out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Each line of a buffer, like `text.split('\n')` without its last empty piece. A line longer than
// maxLineChars goes to onOversized instead of onLine (it is only decoded when it could fit). onLine may
// return false to stop.
function eachBufferLine(buf, onLine, opts) {
  opts = opts || {};
  const max = opts.maxLineChars > 0 ? opts.maxLineChars : Infinity;
  const onOversized = typeof opts.onOversizedLine === 'function' ? opts.onOversizedLine : null;
  let start = 0;
  const n = buf.length;
  while (start < n) {
    let nl = buf.indexOf(10, start);
    const last = nl === -1;
    if (last) nl = n;
    const bytes = nl - start;
    // UTF-8 spends 1-3 bytes per UTF-16 unit: more than 3x the cap is over it without decoding.
    if (bytes > max * 3) {
      if (onOversized) onOversized();
    } else {
      const line = buf.toString('utf8', start, nl);
      if (line.length > max) {
        if (onOversized) onOversized();
      } else if (onLine(line) === false) return;
    }
    if (last) break;
    start = nl + 1;
  }
}

// Read a gzipped file line by line. `streamFile(path, onLine)` streams a plain file (the caller's own
// reader); it is used for an archive too big to decompress in memory.
function forEachGzLine(file, onLine, opts, streamFile) {
  opts = opts || {};
  const mem = opts.memoryBytes > 0 ? opts.memoryBytes : MEMORY_BYTES;
  const max = opts.maxBytes > 0 ? opts.maxBytes : Infinity;
  const buf = gunzipSmall(file, Math.min(mem, max));
  if (buf) {
    eachBufferLine(buf, onLine, opts);
    return;
  }
  if (max <= mem) throw tooLarge(file);
  withGunzippedFile(file, (plain) => streamFile(plain, onLine), max);
}

export { MEMORY_BYTES, isGz, gunzipSmall, withGunzippedFile, eachBufferLine, forEachGzLine };
