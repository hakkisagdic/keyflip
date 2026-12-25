// The copies `keyflip migrate import` makes before its first write, under <configDir>/migrate-backups/<stamp>/: where a
// file lies in one (migrate.js writes them), and how the login of a removed account leaves them.
import fs from 'fs';
import path from 'path';
import { sameEmail } from './profiles.js';
import { isMissing, causeOf } from './readfault.js';

const OUTSIDE = 'outside-home';

function backupsRoot(ctx) {
  return path.join(ctx.configDir, 'migrate-backups');
}

// The place of the file `abs` inside a backup: as under the home folder, or one flat name for a file outside it.
function relOf(ctx, abs) {
  const rel = path.relative(ctx.home, abs);
  if (rel.indexOf('..') === 0 || path.isAbsolute(rel)) return path.join(OUTSIDE, abs.replace(/[/\\:]/g, '_'));
  return rel;
}

// The place of the value the credential store held under `key`.
function storeRel(key) {
  return path.join('store', key + '.cred');
}

// The files under `dir` go to `files`, a folder that cannot be read to `stays`.
function walk(dir, files, stays) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (!isMissing(e)) stays.push({ path: dir, why: 'could not be read, may hold this login (' + causeOf(e) + ')' });
  }
  entries.forEach(function (e) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, files, stays);
    else files.push(p);
  });
}

// The account record that lay beside the login file `p` of `name`, wherever the config folder was then:
// <folder>/creds/<name>.cred -> <folder>/<name>.json. '' when `p` is no such file.
function recordOf(dir, p, name) {
  const sep = path.dirname(p) === path.join(dir, OUTSIDE) ? '_' : path.sep;
  const tail = sep + 'creds' + sep + name + '.cred';
  return p.endsWith(tail) ? p.slice(0, -tail.length) + sep + name + '.json' : '';
}

// The address in the account record `p` of `name`; '' when it is no such record, has none or cannot be read.
function savedFor(p, name) {
  try {
    const rec = JSON.parse(fs.readFileSync(p, 'utf8'));
    return (rec && rec.name === name && rec.email) || '';
  } catch {
    return '';
  }
}

// `name` is removed: its login goes out of every backup; all else in them stays. `email`: the address it was saved for.
// A login goes only when the backup says that it was saved for that address.
// -> what stays: [{ path, why }]
function forgetAccount(ctx, name, email) {
  const root = backupsRoot(ctx);
  const stays = [];
  let stamps = [];
  try {
    stamps = fs.readdirSync(root);
  } catch (e) {
    if (!isMissing(e)) stays.push({ path: root, why: 'could not be read (' + causeOf(e) + ')' });
  }
  const unknown = sameEmail(email, email)
    ? 'the backup does not say whose login it is'
    : 'the account has no saved address, so nothing says whether this login is its own';
  stamps.forEach(function (stamp) {
    const dir = path.join(root, stamp);
    const files = [];
    walk(dir, files, stays);
    const inStore = path.join(dir, storeRel(name));
    files.forEach(function (p) {
      const beside = recordOf(dir, p, name);
      if (p !== inStore && !beside) return;
      // The store's copy has no record beside it: the records of the account in this backup say whose it is.
      const records =
        p === inStore
          ? files.filter((f) => f.endsWith(path.sep + name + '.json') || f.endsWith('_' + name + '.json'))
          : [beside];
      const same = records
        .map((f) => savedFor(f, name))
        .filter(Boolean)
        .map((e) => sameEmail(e, email));
      if (!same.length || same.includes(null)) {
        stays.push({ path: p, why: unknown });
        return;
      }
      if (same.includes(false)) {
        stays.push({ path: p, why: 'a login saved under this name for another address' });
        return;
      }
      try {
        fs.rmSync(p, { force: true });
      } catch (e) {
        stays.push({ path: p, why: 'could not be removed (' + causeOf(e) + ')' });
        return;
      }
      try {
        fs.rmdirSync(path.dirname(p)); // only when it is empty now
      } catch {
        /* other files are in it */
      }
    });
  });
  return stays;
}

export { backupsRoot, relOf, storeRel, forgetAccount };
