// An endpoint key that stays in the file its owner keeps it in (FAB-5439).
//
// Owner rule: a file that holds a credential is never copied. `llm.key_file` and a provider
// profile's `keyFileRef` therefore store only a PATH; the key is read from that file at every
// request, handed to the one caller that builds the Authorization header, and kept nowhere else —
// no store, no config, no cache, no module variable. The only trace is the process-local redaction
// set (registerSecret), which exists so the value can never reach a log line or an error.
//
// Before every read the file is checked on the OPENED descriptor, not on the path, so a swap
// between the check and the read cannot slip another file in: a regular file (O_NOFOLLOW refuses a
// symlink), owned by the current user, mode exactly 0600, 1..4096 bytes. Anything else is refused
// with an error that names the path and the reason only — never a byte of the content.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { registerSecret } from './redact.js';

const MAX_BYTES = 4096;

// What the user may write as a key-file path: an absolute path or one under the home folder. A
// relative path would depend on the working directory of whoever reads it (the daemon, a cron job),
// and anything else — a key pasted where the path belongs — must never be stored as a "path".
function isPathShaped(p) {
  const s = String(p == null ? '' : p);
  return s === '~' || s.indexOf('~/') === 0 || path.isAbsolute(s);
}

class KeyFileError extends Error {
  // `cause` is the fs error behind a refusal (it names the path and an errno, never the content).
  constructor(file, reason, cause) {
    super('key file ' + file + ': ' + reason, cause ? { cause: cause } : undefined);
    this.name = 'KeyFileError';
    this.path = file;
    this.reason = reason;
  }
}

function expand(p) {
  const s = String(p == null ? '' : p);
  if (!s) throw new KeyFileError('(empty)', 'no path given');
  // Not echoed: what stands where the path belongs may be the key itself.
  if (!isPathShaped(s)) throw new KeyFileError('(not a path)', 'not an absolute path (use /… or ~/…)');
  if (s === '~') return os.homedir();
  if (s.indexOf('~/') === 0) return path.join(os.homedir(), s.slice(2));
  return s;
}

function openReason(e) {
  const code = e && e.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'does not exist';
  if (code === 'ELOOP' || code === 'EMLINK') return 'is a symlink (only a regular file is accepted)';
  if (code === 'EACCES' || code === 'EPERM') return 'cannot be opened (permission denied)';
  if (code === 'EISDIR') return 'is a directory';
  return 'cannot be opened (' + (code || 'error') + ')';
}

// Open the file and check the descriptor. Returns { fd, file, size }; throws KeyFileError (the fd is
// closed again on every refusal).
function openChecked(p) {
  const file = expand(p);
  if (process.platform === 'win32' || typeof process.getuid !== 'function')
    throw new KeyFileError(file, 'owner and mode cannot be checked on this platform');
  const c = fs.constants;
  if (typeof c.O_NOFOLLOW !== 'number')
    throw new KeyFileError(file, 'symlinks cannot be refused on this platform');
  let fd;
  try {
    // O_NONBLOCK: a FIFO in the key's place must be refused, not wait for a writer forever.
    fd = fs.openSync(file, c.O_RDONLY | c.O_NOFOLLOW | (c.O_NONBLOCK || 0));
  } catch (e) {
    throw new KeyFileError(file, openReason(e), e);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new KeyFileError(file, 'is not a regular file');
    if (st.uid !== process.getuid()) throw new KeyFileError(file, 'is not owned by the current user');
    const mode = st.mode & 0o7777;
    if (mode !== 0o600)
      throw new KeyFileError(file, 'mode is ' + mode.toString(8).padStart(4, '0') + ', must be 0600 (chmod 600)');
    if (st.size < 1) throw new KeyFileError(file, 'is empty');
    if (st.size > MAX_BYTES) throw new KeyFileError(file, 'is larger than ' + MAX_BYTES + ' bytes');
    return { fd: fd, file: file, size: st.size };
  } catch (e) {
    fs.closeSync(fd);
    throw e instanceof KeyFileError ? e : new KeyFileError(file, 'cannot be checked (' + (e.code || 'error') + ')', e);
  }
}

// Does the file pass the checks? Opens and stats it; never reads a byte of the content.
// -> { ok:true, path } | { ok:false, path, reason, message }
function check(p) {
  try {
    const o = openChecked(p);
    fs.closeSync(o.fd);
    return { ok: true, path: o.file };
  } catch (e) {
    if (!(e instanceof KeyFileError)) throw e;
    return { ok: false, path: e.path, reason: e.reason, message: e.message };
  }
}

// Read the key from the file, after the checks, from the same descriptor. Throws KeyFileError.
// The caller uses the value for one request and drops it.
function read(p) {
  const o = openChecked(p);
  let buf;
  let n = 0;
  try {
    // One byte more than allowed, so a file that grew after fstat is caught instead of cut short.
    buf = Buffer.alloc(MAX_BYTES + 1);
    for (;;) {
      const r = fs.readSync(o.fd, buf, n, buf.length - n, null);
      if (r === 0) break;
      n += r;
      if (n >= buf.length) break;
    }
  } catch (e) {
    throw new KeyFileError(o.file, 'cannot be read (' + ((e && e.code) || 'error') + ')', e);
  } finally {
    fs.closeSync(o.fd);
  }
  try {
    if (n > MAX_BYTES) throw new KeyFileError(o.file, 'is larger than ' + MAX_BYTES + ' bytes');
    const key = buf.toString('utf8', 0, n).trim();
    if (!key) throw new KeyFileError(o.file, 'holds no key (only whitespace)');
    // One printable token: a key with a line break or a space inside would become a broken (or
    // smuggled) header, and a file holding more than one line is not "a key file".
    if (!/^[\x21-\x7e]+$/.test(key))
      throw new KeyFileError(o.file, 'does not hold a single-line key (printable ASCII, no spaces)');
    return registerSecret(key);
  } finally {
    buf.fill(0);
  }
}

export { MAX_BYTES, KeyFileError, isPathShaped, expand, check, read };
