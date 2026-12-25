// The copies `keyflip migrate import` makes before its first write, under <configDir>/migrate-backups/<stamp>/: where a
// file lies in one (migrate.js writes them), and how the login of a removed account leaves them.
import fs from 'fs';
import path from 'path';
import { isMissing, causeOf } from './readfault.js';

function backupsRoot(ctx) {
  return path.join(ctx.configDir, 'migrate-backups');
}

// The place of the file `abs` inside a backup: as under the home folder, or one flat name for a file outside it.
function relOf(ctx, abs) {
  const rel = path.relative(ctx.home, abs);
  if (rel.indexOf('..') === 0 || path.isAbsolute(rel)) return path.join('outside-home', abs.replace(/[/\\:]/g, '_'));
  return rel;
}

// The place of the value the credential store held under `key`.
function storeRel(key) {
  return path.join('store', key + '.cred');
}

// `name` is removed: its login goes out of every backup; all else in them stays. `email`: the address it was saved for.
// A login that was saved under this name for another address is another account's.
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
  const logins = [storeRel(name), relOf(ctx, path.join(ctx.configDir, 'creds', name + '.cred'))];
  const metaRel = relOf(ctx, path.join(ctx.configDir, name + '.json'));
  stamps.forEach(function (stamp) {
    const dir = path.join(root, stamp);
    const held = logins
      .map((rel) => path.join(dir, rel))
      .filter(function (p) {
        try {
          fs.lstatSync(p);
          return true;
        } catch (e) {
          if (!isMissing(e))
            stays.push({ path: p, why: 'could not be read, it may hold this login (' + causeOf(e) + ')' });
          return false;
        }
      });
    if (!held.length) return;
    let savedFor = '';
    try {
      savedFor = JSON.parse(fs.readFileSync(path.join(dir, metaRel), 'utf8')).email || '';
    } catch (e) {
      if (!isMissing(e)) {
        held.forEach((p) => stays.push({ path: p, why: 'the backup does not say whose login it is' }));
        return;
      }
    }
    if (savedFor && email && String(savedFor).toLowerCase() !== String(email).toLowerCase()) {
      held.forEach((p) => stays.push({ path: p, why: 'a login saved under this name for another address' }));
      return;
    }
    held.forEach(function (p) {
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
