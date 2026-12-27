// File-based credential store for Linux / Windows (and any machine where Claude
// stores credentials in ~/.claude/.credentials.json instead of a system keyring).
// The live blob is the whole credentials file; profile blobs are 0600 files under
// <configDir>/creds/<name>.cred.
import fs from 'fs';
import path from 'path';
import { atomicWrite } from '../fsutil.js';
import { registerSecret } from '../redact.js';
import { isMissing, unreadable } from '../readfault.js';

class FileStore {
  constructor(opts) {
    this.credsFilePath = opts.credsFilePath;
    this.profileCredDir = opts.profileCredDir;
    this.type = 'file';
  }

  // null: there is none. One that is there and cannot be read is an error, as in the Keychain store.
  _read(p) {
    try {
      return registerSecret(fs.readFileSync(p, 'utf8'));
    } catch (e) {
      if (isMissing(e)) return null;
      throw unreadable('the login', p, e);
    }
  }

  _write(p, blob) {
    registerSecret(blob);
    atomicWrite(p, blob, 0o600);
  }

  _profPath(name) {
    return path.join(this.profileCredDir, name + '.cred');
  }

  getLive() {
    return this._read(this.credsFilePath);
  }
  setLive(blob) {
    this._write(this.credsFilePath, blob);
  }
  delLive() {
    try {
      fs.unlinkSync(this.credsFilePath);
    } catch (e) {
      /* already gone */
    }
  }
  getProfile(name) {
    return this._read(this._profPath(name));
  }
  setProfile(name, blob) {
    this._write(this._profPath(name), blob);
  }
  // -> false when the file could not be removed.
  delProfile(name) {
    try {
      fs.unlinkSync(this._profPath(name));
      return true;
    } catch (e) {
      return isMissing(e);
    }
  }
}

export default FileStore;
