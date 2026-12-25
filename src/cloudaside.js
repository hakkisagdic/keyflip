// keyflip's own copies of chats, put aside when `conv forget` takes the chat and put back by `--undo` (FAB-5841):
//   <configDir>/cloud-chats/<folder>/<name>.jsonl
//   <configDir>/cloud-chats/forgotten/<key of the forget>/<folder>/<name>.jsonl
// Not the Trash: it may be emptied, it gives a file another name, and Windows has none that a program can use. The two
// places are on one disk, so a file is moved in one step and is never in none of them.
//
// The names come from ids that other apps wrote. So right before a file is moved it is looked at again: it has to be a
// plain file with the name of a copy, in a folder of copies that no link leads out of. In any doubt it stays where it
// is, and the caller says so.
import fs from 'fs';
import path from 'path';

const ASIDE = 'forgotten';
const FOLDERS = ['warp', 'droid', 'warp-local/stable', 'warp-local/preview'];
const NAME = /^([A-Za-z0-9][A-Za-z0-9_-]{0,127})\.jsonl$/;
const NAME_ASIDE = /^([A-Za-z0-9][A-Za-z0-9_-]{0,127})(?:\.(\d{1,6}))?\.jsonl$/;
const KEY = /^[0-9a-f]{16}$/;

const rootOf = (ctx) => path.join(ctx.configDir, 'cloud-chats');

function lstat(p) {
  try {
    return fs.lstatSync(p);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw e;
  }
}

// The folder below the copies, one step after the other: each a real folder, no link. With `make` a missing one is made.
function realFolder(ctx, steps, make) {
  const root = rootOf(ctx);
  let at = root;
  for (const step of steps) {
    at = path.join(at, step);
    if (make && !lstat(at)) fs.mkdirSync(at, { mode: 0o700 });
    const st = lstat(at);
    if (!st || !st.isDirectory()) throw new Error('not a folder of keyflip: ' + at);
  }
  if (fs.realpathSync(at) !== path.join(fs.realpathSync(root), ...steps))
    throw new Error('not in the folder of the copies: ' + at);
  return at;
}

// { folder, name } of one of keyflip's copies. Throws for anything else.
function own(ctx, file) {
  const abs = path.resolve(file);
  const folder = path.relative(rootOf(ctx), path.dirname(abs)).split(path.sep).join('/');
  const name = path.basename(abs);
  if (!FOLDERS.includes(folder) || !NAME.test(name)) throw new Error('not the place of a copy');
  realFolder(ctx, folder.split('/'));
  const st = lstat(abs);
  if (!st || !st.isFile()) throw new Error('not a plain file');
  return { folder: folder, name: name };
}

const isCopyName = (name) => NAME.test(name);

function isOwn(ctx, file) {
  try {
    return !!own(ctx, file);
  } catch {
    return false;
  }
}

// Moves the copy to the others of the forget `key`. One of the same chat that is there already keeps its name.
function putAside(ctx, key, file) {
  if (!KEY.test(key)) throw new Error('not the key of a forget');
  const { folder, name } = own(ctx, file);
  const dir = realFolder(ctx, [ASIDE, key].concat(folder.split('/')), true);
  let to = path.join(dir, name);
  for (let n = 2; lstat(to) && !fs.readFileSync(to).equals(fs.readFileSync(file)); n++)
    to = path.join(dir, name.replace(/\.jsonl$/, '.' + n + '.jsonl'));
  fs.renameSync(file, to);
  return to;
}

// What Finder writes into a folder that it shows.
const FINDER = '.DS_Store';

function removeEmpty(dir) {
  try {
    if (fs.readdirSync(dir).join() === FINDER) fs.rmSync(path.join(dir, FINDER));
    fs.rmdirSync(dir);
  } catch {
    /* it holds something, or is no folder */
  }
}

// Puts back what the forget `key` put aside, the newest of each chat. Nothing is written over. Returns { back: [file],
// left: [{ file, reason }] }, `left` what is still aside.
function putBack(ctx, key) {
  const out = { back: [], left: [] };
  const group = path.join(rootOf(ctx), ASIDE, key);
  if (!KEY.test(key) || !lstat(group)) return out;
  for (const folder of FOLDERS) {
    const steps = folder.split('/');
    const from = path.join(group, ...steps);
    if (!lstat(from)) continue;
    let names;
    try {
      realFolder(ctx, [ASIDE, key].concat(steps));
      names = fs.readdirSync(from);
    } catch (e) {
      out.left.push({ file: from, reason: e.message });
      continue;
    }
    names
      .filter((n) => n !== FINDER)
      .map((n) => ({ name: n, m: NAME_ASIDE.exec(n) }))
      .sort((a, b) => Number((b.m && b.m[2]) || 1) - Number((a.m && a.m[2]) || 1))
      .forEach(({ name, m }) => {
        const file = path.join(from, name);
        try {
          if (!m || !lstat(file).isFile()) throw new Error('not one of the copies');
          const to = path.join(realFolder(ctx, steps, true), m[1] + '.jsonl');
          if (lstat(to)) throw new Error('there is a newer copy in its place');
          fs.renameSync(file, to);
          out.back.push(to);
        } catch (e) {
          out.left.push({ file: file, reason: e.message });
        }
      });
    steps.forEach((_, i) => removeEmpty(path.join(group, ...steps.slice(0, steps.length - i))));
  }
  removeEmpty(group);
  removeEmpty(path.dirname(group));
  return out;
}

export { isCopyName, isOwn, putAside, putBack };
