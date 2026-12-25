// macOS credential store backed by the login Keychain via /usr/bin/security.
// Secrets never touch the filesystem here, and writes go through stdin so the
// secret never appears in the process table.
//
// Error taxonomy: `security` exit 44 (errSecItemNotFound) is a genuine miss and
// reads return null; any other failure (locked keychain, denied ACL, timeout)
// throws an Error with code 'EKEYCHAIN' so callers can say "keychain locked"
// instead of the misleading "no credentials".
import { run as defaultRun } from '../exec.js';
import { registerSecret } from '../redact.js';

const SERVICE_LIVE = 'Claude Code-credentials'; // the item Claude itself manages
const PROFILE_PREFIX = 'keyflip:';
const SECURITY = '/usr/bin/security';
const NOT_FOUND = 44; // errSecItemNotFound
const TIMEOUT_MS = 5000; // a locked keychain must not hang the CLI
const RETRY_MS = 3000; // the second ask of a slow read: 5 s + 3 s stays under 10 s
// `security -i` reads stdin with a ~4096-byte line buffer; a longer command line
// is split and its tail is mis-parsed as a bogus command. Keep the whole
// `add-generic-password … -X <hex>` line safely under that. A real Claude OAuth
// blob is ~500 bytes (≈1000 hex), so the stdin path ALWAYS covers real
// credentials; only a synthetic >~1.9 KB blob ever falls back to argv.
const STDIN_CMD_LIMIT = 3800; // hex chars (≈1900-byte blob)

function keychainError(op, r) {
  const detail = r.timedOut
    ? 'timed out (keychain locked or waiting on a prompt?)'
    : (r.stderr || '').trim() || 'exit ' + r.code;
  const err = new Error('Keychain ' + op + ' failed: ' + detail + ' — unlock the login keychain and try again');
  err.code = 'EKEYCHAIN';
  return err;
}

// Quote a value for a `security -i` command line.
function q(s) {
  return '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

class KeychainStore {
  constructor(opts) {
    this.account = (opts && opts.account) || '';
    this.run = (opts && opts.runner) || defaultRun;
    this.keychainPath = (opts && opts.keychainPath) || null; // for tests/CI: a throwaway keychain
    this.type = 'keychain';
  }

  _tail() {
    return this.keychainPath ? [this.keychainPath] : [];
  }

  // The same store for a caller with a time budget: no read outlasts what `leftMs()` says is left of it.
  limitedReads(leftMs) {
    const view = Object.create(this);
    view._leftMs = leftMs;
    return view;
  }

  _readLimit() {
    return this._leftMs ? Math.min(TIMEOUT_MS, Math.floor(this._leftMs())) : TIMEOUT_MS;
  }

  _read(service) {
    const args = ['find-generic-password', '-s', service, '-a', this.account, '-w'].concat(this._tail());
    let r = this.run(SECURITY, args, undefined, { timeoutMs: Math.max(1, this._readLimit()) });
    // A timeout on a busy machine is usually securityd queueing, not a locked keychain: ask once more, shorter,
    // before calling the read failed (a locked keychain or a refused ACL answers at once, not slowly). A read that
    // was skipped because the Keychain did not answer earlier in this run (exec.js, keychainwait.js) is not asked
    // again: that second ask is what made one stuck Keychain cost every read 10 s (FAB-5184).
    // What is left is asked once: a second look can be past the end, and a limit of 0 means no limit at all.
    const left = r.code !== 0 && r.timedOut && !r.skipped ? this._readLimit() : 0;
    if (left > 0)
      r = this.run(SECURITY, args, undefined, {
        timeoutMs: Math.min(RETRY_MS, left),
        keychainRetry: true,
      });
    if (r.code === 0) return registerSecret(r.stdout.replace(/\r?\n$/, ''));
    if (r.code === NOT_FOUND) return null;
    throw keychainError('read of "' + service + '"', r);
  }

  _write(service, blob) {
    registerSecret(blob);
    // Preferred: feed `add-generic-password ... -X <hex>` to `security -i` on
    // stdin — the secret never becomes an argv value visible in `ps`. Very large
    // blobs fall back to argv (-w) rather than risk truncating the command line.
    const hex = Buffer.from(String(blob), 'utf8').toString('hex');
    const tail = this.keychainPath ? ' ' + q(this.keychainPath) : '';
    let r;
    if (hex.length <= STDIN_CMD_LIMIT) {
      // Preferred: hex-encoded value fed to `security -i` on stdin so the secret
      // never appears in argv (`ps`). Fits the ~4 KB stdin line for any real blob.
      const cmd = 'add-generic-password -U -s ' + q(service) + ' -a ' + q(this.account) + ' -X ' + hex + tail + '\n';
      r = this.run(SECURITY, ['-i'], cmd, { timeoutMs: TIMEOUT_MS });
    } else {
      // Only synthetic, larger-than-any-real-credential blobs land here: the
      // stdin line would overflow, so fall back to argv (briefly `ps`-visible).
      r = this.run(
        SECURITY,
        ['add-generic-password', '-U', '-s', service, '-a', this.account, '-X', hex].concat(this._tail()),
        undefined,
        { timeoutMs: TIMEOUT_MS },
      );
    }
    if (r.code !== 0) throw keychainError('write of "' + service + '"', r);
  }

  // -> true when no such item is left; false when the Keychain refused.
  _delete(service) {
    const r = this.run(
      SECURITY,
      ['delete-generic-password', '-s', service, '-a', this.account].concat(this._tail()),
      undefined,
      { timeoutMs: TIMEOUT_MS },
    );
    if (r.code !== 0 && r.code !== NOT_FOUND && r.timedOut) throw keychainError('delete of "' + service + '"', r);
    return r.code === 0 || r.code === NOT_FOUND;
  }

  getLive() {
    return this._read(SERVICE_LIVE);
  }
  setLive(blob) {
    this._write(SERVICE_LIVE, blob);
  }
  delLive() {
    this._delete(SERVICE_LIVE);
  }
  getProfile(name) {
    return this._read(PROFILE_PREFIX + name);
  }
  setProfile(name, blob) {
    this._write(PROFILE_PREFIX + name, blob);
  }
  delProfile(name) {
    return this._delete(PROFILE_PREFIX + name);
  }
}

export default KeychainStore;
export { SERVICE_LIVE, PROFILE_PREFIX, SECURITY };
