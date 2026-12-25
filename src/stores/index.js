// Chooses the right credential backend for the current machine, and provides an
// in-memory store used by the tests.
import fs from 'fs';
import path from 'path';
import KeychainStore from './keychain.js';
import FileStore from './file.js';
import { registerSecret } from '../redact.js';
import { atomicWrite } from '../fsutil.js';

// macOS store: live credential ALWAYS lives in the Keychain (Claude Code reads it
// there first), but keyflip's own profile backups learn to fall back to files
// when the keychain is locked/unavailable (SSH session, locked login keychain) —
// so add/list/remove keep working and only the live swap fails loudly.
//
// The fallback is a short pause, not a verdict for the life of the process: a long-running process
// (the daemon's refresh and agent services, the MCP server) that met one Keychain timeout under load
// used to read every account as "no saved CLI login" until it was restarted. After RETRY_MS the
// Keychain is asked again; until then a profile with no file copy throws the Keychain error (callers
// report "keychain unreadable", never "no login").
const RETRY_MS = 60 * 1000;

class HybridStore {
  constructor(kc, file, opts) {
    this.kc = kc;
    this.file = file;
    this.fallbackUntil = 0; // the Keychain is skipped until this moment (ms) after it misbehaved
    this.lastKeychainError = null;
    this.retryMs = opts && typeof opts.retryMs === 'number' ? opts.retryMs : RETRY_MS;
    this.now =
      opts && typeof opts.now === 'function'
        ? opts.now
        : function () {
            return Date.now();
          };
    this.type = 'keychain';
  }
  // A view for a caller with a time budget (see KeychainStore.limitedReads). A read that such a budget cut short is no
  // proof of a broken Keychain: the view keeps its faults to itself.
  limitedReads(leftMs) {
    const view = Object.create(this);
    if (typeof this.kc.limitedReads === 'function') view.kc = this.kc.limitedReads(leftMs);
    return view;
  }
  // True while the Keychain is being skipped after a fault (read-only; set by _fault).
  get fallback() {
    return this.fallbackUntil > 0 && this.now() < this.fallbackUntil;
  }
  _fault(e) {
    this.fallbackUntil = this.now() + this.retryMs;
    this.lastKeychainError = e;
  }
  // `<name>.newer` next to the file copy: "the file copy was written while the Keychain failed, so it
  // is newer than whatever the Keychain still holds". Holds a timestamp only, never a secret.
  _newerPath(name) {
    return path.join(this.file.profileCredDir, name + '.newer');
  }
  _hasNewer(name) {
    try {
      return fs.existsSync(this._newerPath(name));
    } catch {
      return false;
    }
  }
  _clearNewer(name) {
    try {
      fs.unlinkSync(this._newerPath(name));
    } catch {
      /* already gone */
    }
  }
  // The file copy to prefer over the Keychain, or null when no fault left a newer one behind.
  _newerFileCopy(name) {
    if (!this._hasNewer(name)) return null;
    try {
      return this.file.getProfile(name);
    } catch {
      return null;
    }
  }
  getLive() {
    return registerSecret(this.kc.getLive());
  }
  setLive(blob) {
    registerSecret(blob);
    return this.kc.setLive(blob);
  }
  delLive() {
    return this.kc.delLive();
  }
  getProfile(name) {
    const newer = this._newerFileCopy(name);
    if (newer !== null) return registerSecret(newer);
    if (this.fallback) {
      const fv = this.file.getProfile(name);
      if (fv !== null) return registerSecret(fv);
      if (this.lastKeychainError) throw this.lastKeychainError;
      return null;
    }
    try {
      const v = this.kc.getProfile(name);
      if (v !== null) return registerSecret(v);
      try {
        return registerSecret(this.file.getProfile(name));
      } catch {
        return null;
      }
    } catch (e) {
      if (e && e.code === 'EKEYCHAIN') {
        this._fault(e);
        let fv = null;
        try {
          fv = this.file.getProfile(name);
        } catch {
          fv = null;
        }
        if (fv !== null) return registerSecret(fv);
      }
      throw e;
    }
  }
  setProfile(name, blob) {
    registerSecret(blob);
    const hadNewer = this._hasNewer(name);
    if (!this.fallback) {
      let wrote = false;
      try {
        this.kc.setProfile(name, blob);
        wrote = true;
      } catch (e) {
        if (!(e && e.code === 'EKEYCHAIN')) throw e;
        this._fault(e);
      }
      if (wrote) {
        // The Keychain holds the newest copy again: the file copy and its marker are stale.
        if (hadNewer) {
          this._clearNewer(name);
          try {
            this.file.delProfile(name);
          } catch (e) {
            /* ignore */
          }
        }
        return undefined;
      }
    }
    // Keychain fault: the file copy is the newest. File first, marker second, so a failed file
    // write never leaves a marker that points at an older file copy.
    this.file.setProfile(name, blob);
    atomicWrite(this._newerPath(name), new Date().toISOString() + '\n', 0o600);
    return undefined;
  }
  // -> false when a copy may be left: the Keychain refused, did not answer or is being skipped after a fault, or the
  // file could not be removed.
  delProfile(name) {
    let gone = false;
    if (!this.fallback) {
      try {
        gone = this.kc.delProfile(name);
      } catch (e) {
        if (!(e && e.code === 'EKEYCHAIN')) throw e;
        this._fault(e);
      }
    }
    if (this.file.delProfile(name) === false) gone = false;
    this._clearNewer(name);
    return gone;
  }
}

// Detection order:
//  1) If Claude already keeps a credentials FILE, use the file backend (any OS,
//     any version — this is what actually holds the live token).
//  2) Otherwise on macOS use the Keychain (with learned file fallback for profiles).
//  3) Otherwise (Linux / Windows without the file yet) default to the file backend.
function createStore(opts) {
  const platform = opts.platform || process.platform;
  const profileCredDir = path.join(opts.configDir, 'creds');
  const fileOpts = { credsFilePath: opts.credsFilePath, profileCredDir: profileCredDir };

  let credsFileExists = false;
  try {
    credsFileExists = fs.existsSync(opts.credsFilePath);
  } catch (e) {
    credsFileExists = false;
  }

  if (credsFileExists) return new FileStore(fileOpts);
  if (platform === 'darwin') {
    return new HybridStore(new KeychainStore({ account: opts.account, runner: opts.runner }), new FileStore(fileOpts));
  }
  return new FileStore(fileOpts);
}

// Reconciliation (macOS): Claude Code reads the Keychain BEFORE the plaintext
// credentials file, so when the live credential was written to the FILE backend,
// a stale Keychain item would silently win. Best-effort remove it.
function reconcileStaleKeychain(ctx) {
  if (ctx.platform !== 'darwin' || !ctx.store || ctx.store.type !== 'file') return false;
  try {
    new KeychainStore({ account: ctx.account, runner: ctx.keychainRunner }).delLive();
    return true;
  } catch (e) {
    return false;
  }
}

// macOS with the file backend: the Keychain, which this backend never asks. It may still hold the logins saved before
// Claude had a credentials file. Null everywhere else.
function keychainBeside(ctx) {
  if (ctx.platform !== 'darwin' || !ctx.store || ctx.store.type !== 'file') return null;
  return new KeychainStore({ account: ctx.account, runner: ctx.keychainRunner });
}

// In-memory store for tests (no filesystem, no Keychain).
class MemoryStore {
  constructor() {
    this.type = 'memory';
    this.live = null;
    this.profiles = Object.create(null);
  }
  getLive() {
    return registerSecret(this.live);
  }
  setLive(blob) {
    registerSecret(blob);
    this.live = blob;
  }
  delLive() {
    this.live = null;
  }
  getProfile(name) {
    return Object.prototype.hasOwnProperty.call(this.profiles, name) ? registerSecret(this.profiles[name]) : null;
  }
  setProfile(name, blob) {
    registerSecret(blob);
    this.profiles[name] = blob;
  }
  delProfile(name) {
    delete this.profiles[name];
  }
}

export {
  createStore,
  MemoryStore,
  KeychainStore,
  FileStore,
  HybridStore,
  reconcileStaleKeychain,
  keychainBeside,
  RETRY_MS,
};
