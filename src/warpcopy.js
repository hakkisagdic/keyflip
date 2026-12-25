// keyflip's own copy of the chats in Warp's local file on macOS, for the scans to read (see the head of src/warp.js
// for why and where). `pull` is the only code that opens a file in Warp's container, and only
// `keyflip conv pull --app warp` calls it. `status` uses stat alone.
//
// Warp's database also holds its sign-in, terminal output and more. None of that is written anywhere: the pages of the
// three tables with the chats are read into memory, and only what src/warp.js makes of them goes to disk, one file per
// chat. There is no second database, not even a temporary one.
//
// Warp may write meanwhile and its locks are not taken. The log is read first, then the pages of the main file, and the
// read counts only when neither the main file nor the head of the log changed under it. A checkpoint, the one thing
// that moves pages between them, changes one of the two.
import fs from 'fs';
import path from 'path';
import * as _lock from './lock.js';
import * as sq from './sqliteread.js';
import * as warp from './warp.js';

const RUN = 'keyflip conv pull --app warp';
const REFUSED =
  "macOS did not let keyflip read Warp's file: run `" +
  RUN +
  '` again and click Allow, or give your terminal app Full Disk Access in System Settings > Privacy & Security';
const TRIES = 5;
const MAX_WAL_BYTES = 256 * 1024 * 1024;
const TEMP = /\.tmp-\d+$/;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function statOf(file) {
  try {
    const st = fs.statSync(file, { bigint: true });
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

// When Warp last wrote, in whole milliseconds; null without a file.
function writtenAt(live) {
  const main = statOf(live);
  if (!main) return null;
  const wal = statOf(live + '-wal');
  return Number(wal && wal.mtimeMs > main.mtimeMs ? wal.mtimeMs : main.mtimeMs);
}

// The list of a copy carries the time of the file it was made from.
function copiedUpTo(store) {
  try {
    return Math.round(fs.statSync(store.list).mtimeMs);
  } catch {
    return null;
  }
}

// One row per Warp file on this Mac: { app, store, state, upTo, run }. `state` is 'missing' (never copied), 'behind'
// (Warp wrote after the copy) or 'current'.
function status(ctx) {
  const out = [];
  warp.containerStores(ctx).forEach((store) => {
    const live = writtenAt(store.live);
    if (live === null) return;
    const upTo = copiedUpTo(store);
    out.push({
      app: 'warp',
      store: store.name,
      state: upTo === null ? 'missing' : live > upTo ? 'behind' : 'current',
      upTo: upTo === null ? null : new Date(upTo).toISOString(),
      run: RUN,
    });
  });
  return out;
}

// ---- reading Warp's file ----

// `open()` opens a file of Warp's.
function asked(open) {
  try {
    return open();
  } catch (e) {
    if (e && (e.code === 'EPERM' || e.code === 'EACCES')) throw new Error(REFUSED, { cause: e });
    throw e;
  }
}

function readLog(file) {
  const st = statOf(file);
  if (!st || !st.size) return null;
  if (st.size > MAX_WAL_BYTES)
    throw new Error("Warp's write-ahead log is too large to read; quit Warp once and run `" + RUN + '` again');
  let fd;
  try {
    fd = asked(() => fs.openSync(file, 'r'));
  } catch (e) {
    if (e && e.code === 'ENOENT') return null; // Warp has just folded it in: the look afterwards sees that
    throw e;
  }
  try {
    const buf = Buffer.alloc(Number(st.size));
    let at = 0;
    for (let n; at < buf.length && (n = fs.readSync(fd, buf, at, buf.length - at, at)) > 0;) at += n;
    return buf.subarray(0, at);
  } finally {
    fs.closeSync(fd);
  }
}

function headOfLog(file) {
  const st = statOf(file);
  if (!st || !st.size) return null;
  const fd = asked(() => fs.openSync(file, 'r'));
  try {
    const buf = Buffer.alloc(32);
    return buf.subarray(0, fs.readSync(fd, buf, 0, 32, 0));
  } finally {
    fs.closeSync(fd);
  }
}

const broken = (what) => new Error("Warp's file is not a whole database (" + what + ')');

// Throws unless every page of the trees of the three tables is there. The reader itself passes over a page it cannot
// make out, which is right for a scan and wrong here: nobody could say whose rows are missing.
function assertWhole(handle) {
  const { view, cx } = handle;
  const head = view.read(0, 100);
  // The page count in the head is valid when the two change counters agree.
  if (head.readUInt32BE(24) === head.readUInt32BE(92) && head.readUInt32BE(28) > handle.pages)
    throw broken('it is cut off');
  const roots = [1];
  for (const table of warp.TABLES) {
    const meta = sq.tableMeta(view, cx, table);
    if (meta) roots.push(meta.root);
  }
  for (const root of roots) {
    const seen = new Set();
    const todo = [root];
    while (todo.length) {
      const n = todo.pop();
      const base = (n - 1) * cx.pageSize;
      const at = base + (n === 1 ? 100 : 0);
      const h = view.read(at, 12);
      if (seen.has(n) || h.length < 12 || (h[0] !== 0x0d && h[0] !== 0x05)) throw broken('page ' + n);
      seen.add(n);
      if (h[0] === 0x0d) continue;
      for (let i = 0; i < h.readUInt16BE(3); i++) todo.push(view.u32(base + view.u16(at + 12 + 2 * i)));
      todo.push(h.readUInt32BE(8));
    }
  }
}

function readTables(live, log) {
  const handle = asked(() => sq.openFile(live, { wal: log }));
  try {
    assertWhole(handle);
    const found = warp.readConversations(handle);
    if (found.reason) throw new Error(found.reason);
    if (found.strayRows) throw broken(found.strayRows + ' row(s) are cut off');
    return found;
  } finally {
    handle.close();
  }
}

// The chats in Warp's file, or null when Warp changed it meanwhile.
function readOnce(live) {
  const before = statOf(live);
  if (!before) throw new Error("Warp's file is gone: " + live);
  const log = readLog(live + '-wal');
  const steady = function () {
    const headAfter = headOfLog(live + '-wal');
    const after = statOf(live);
    return (
      !!after &&
      ['ino', 'size', 'mtimeNs'].every((k) => after[k] === before[k]) &&
      (log ? !!headAfter && headAfter.equals(log.subarray(0, 32)) : !headAfter)
    );
  };
  let found;
  try {
    found = readTables(live, log);
  } catch (e) {
    if (steady()) throw e;
    return null;
  }
  return steady() ? found : null;
}

// ---- writing the copy ----

function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

// What a pull that was killed left behind. The caller holds the lock, so no other pull is writing.
function sweep(dir) {
  fs.readdirSync(dir)
    .filter((n) => TEMP.test(n))
    .forEach((n) => fs.rmSync(path.join(dir, n), { force: true }));
}

// The whole file or none of it. `mtime` (ms) is set before it gets its name.
function writeWhole(file, text, mtime) {
  const tmp = file + '.tmp-' + process.pid;
  try {
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (mtime) fs.utimesSync(tmp, new Date(mtime), new Date(mtime));
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// Leaves a file alone that is the same already, and, when this chat is a part only, one that has it whole or cannot be
// read: nobody knows what that one says.
function writeChat(store, chat) {
  const file = warp.chatFile(store.chats, chat.sessionId);
  const text = warp.chatText(chat);
  if (statOf(file)) {
    const before = warp.readChatHead(file);
    if (chat.partial && !(before && before.partial)) return;
    if (fs.readFileSync(file, 'utf8') === text) return;
  }
  writeWhole(file, text);
}

// `list` is what the pull wrote down, `files` the chats in the folder.
function rowOf(store, list, files, unchanged) {
  const now = new Set(list.chats);
  const heads = files.map((f) => f.head).filter(Boolean);
  return Object.assign(
    {
      store: store.name,
      chats: list.chats.length,
      older: heads.filter((h) => !now.has(h.sessionId)).length,
      partial: heads.filter((h) => now.has(h.sessionId) && h.partial).length,
      leftOut: list.leftOut,
      unchanged: unchanged,
    },
    list.logUnread
      ? { warning: 'the newest Warp writes (-wal) could not be read; quit Warp once and run `' + RUN + '` again' }
      : {},
  );
}

// The row of a copy that is still up to date and complete, else null.
function upToDate(store, liveAt) {
  if (copiedUpTo(store) !== liveAt) return null;
  const list = warp.readList(store.list);
  if (!list) return null;
  const files = warp.chatFiles(store.chats);
  const have = new Set(files.filter((f) => f.head).map((f) => f.head.sessionId));
  return list.chats.every((id) => have.has(id)) ? rowOf(store, list, files, true) : null;
}

async function pullStore(store, opts) {
  const liveAt = writtenAt(store.live);
  const same = upToDate(store, liveAt);
  if (same) return same;
  if (opts.onOpen) opts.onOpen();
  let found = null;
  for (let i = 0; i < TRIES && !found; i++) {
    if (i) await (opts.sleep || wait)(300 * i);
    found = readOnce(store.live);
  }
  if (!found) throw new Error('Warp keeps writing to its file; quit Warp once and run `' + RUN + '` again');
  [path.dirname(store.list), store.chats].forEach((dir) => {
    privateDir(dir);
    sweep(dir);
  });
  found.sessions.forEach((chat) => writeChat(store, chat));
  // Last, so that a pull that stopped half way counts as not done and the next one goes over everything again.
  const list = {
    warpCopy: 1,
    chats: Array.from(found.sessions.keys()),
    leftOut: found.lost,
    logUnread: found.logUnread,
  };
  writeWhole(store.list, JSON.stringify(list) + '\n', liveAt);
  return rowOf(store, list, warp.chatFiles(store.chats), false);
}

// Copies the chats of every Warp file in the macOS container. One row per file: { store, chats, older, partial,
// leftOut, unchanged, warning? } or { store, error }. `chats` are in Warp's file now, `partial` of them copied in part;
// `older` are only in the copies; `leftOut` could not be read. After an error every chat copied before is still whole.
// `opts.onOpen()` is called before macOS may ask.
async function pull(ctx, opts) {
  const stores = warp.containerStores(ctx).filter((s) => statOf(s.live));
  if (!stores.length) return [];
  const lock = await _lock.acquire(ctx.configDir, { resource: 'warp-copy' });
  try {
    const out = [];
    for (const store of stores) {
      try {
        out.push(await pullStore(store, opts || {}));
      } catch (e) {
        out.push({ store: store.name, error: (e && e.message) || String(e) });
      }
    }
    return out;
  } finally {
    lock.release();
  }
}

export { RUN, status, pull };
