// @ts-check
// Names of backup files that carry a time: `<stem><ext>`, and `<stem>.<n><ext>` for more than one of the same second.
// A new file never takes the name of one that is there, not even when two processes write at the same moment, and the
// order of the names is the order they were written in: `.10` comes after `.9`, and both after the plain name.
import fs from 'fs';
import path from 'path';

/** @param {string} name @param {string} ext @returns {{ stem: string, seq: number }} */
function backupNameKey(name, ext) {
  const head = name.slice(0, name.length - ext.length);
  const m = /^(.*?)\.(\d+)$/.exec(head);
  return m ? { stem: m[1], seq: Number(m[2]) } : { stem: head, seq: 0 };
}

/** Oldest first. @param {string} ext @returns {(a: string, b: string) => number} */
function compareBackupNames(ext) {
  return function (a, b) {
    const ka = backupNameKey(a, ext);
    const kb = backupNameKey(b, ext);
    if (ka.stem !== kb.stem) return ka.stem < kb.stem ? -1 : 1;
    if (ka.seq !== kb.seq) return ka.seq - kb.seq;
    return a < b ? -1 : a > b ? 1 : 0;
  };
}

/** The same order for names of any kind, folders without an extension too. @param {string} a @param {string} b @returns {number} */
function compareAnyBackupNames(a, b) {
  const ext = path.extname(a);
  return compareBackupNames(!/^\.\d+$/.test(ext) && path.extname(b) === ext ? ext : '')(a, b);
}

/** @param {string} dir @param {string} stem @param {string} ext @returns {number} */
function nextBackupSeq(dir, stem, ext) {
  let max = -1;
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    /* no folder yet */
  }
  names.forEach(function (name) {
    if (!name.endsWith(ext)) return;
    const k = backupNameKey(name, ext);
    if (k.stem === stem && k.seq > max) max = k.seq;
  });
  return max + 1;
}

/**
 * Write a backup under a name nothing has. A file that could not be written whole is taken away again.
 * @param {string} dir @param {string} stem @param {string} ext @param {string | Buffer} data
 * @returns {string} the path of the new file
 */
function writeNewBackup(dir, stem, ext, data) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (let n = nextBackupSeq(dir, stem, ext); ; n++) {
    const dest = path.join(dir, n === 0 ? stem + ext : stem + '.' + n + ext);
    try {
      fs.writeFileSync(dest, data, { flag: 'wx', mode: 0o600, flush: true });
      return dest;
    } catch (e) {
      if (e && /** @type {any} */ (e).code === 'EEXIST') continue;
      fs.rmSync(dest, { force: true });
      throw e;
    }
  }
}

export { compareBackupNames, compareAnyBackupNames, nextBackupSeq, writeNewBackup };
