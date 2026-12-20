// Image vectors (FAB-3638): embed the images a conversation held with a local Qwen3-VL server,
// then find a conversation by a phrase that describes a picture.
//
// One vector per stored image, in a store of its own under the text index:
//   <configDir>/conv-index/image-vectors/<16-char hash of model and dims>/
//     space.json    { model, dims }
//     vectors.f32   append-only, one unit-length float32 row per image, in row order
//     rows.jsonl    one line per row, the row number first: { n, hash, ext, at }
//     refused.jsonl one line per image we will not embed again: { hash, reason, at }
// The two files are written vector-first, then the line, so a crash can leave an extra vector but
// never a line without its vector. Opening the store trims the shorter side (half a line, or the
// vectors after it) and never renumbers a row.
//
// refs.json (beside the space dirs) maps an image hash to the conversations and chunks that name
// it; it is built from the chunk files at the start of a run and on a search when the index moved.
//
// A run sends ONE image per request, pauses so work stays within --duty %, and stops on a hold
// file, a pause, a signal or a time budget. Nothing here touches the text index or its locks.
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import http from 'http';
import https from 'https';
import * as _config from './config.js';
import * as _images from './convimages.js';
import * as _fsutil from './fsutil.js';
import * as _convmask from './convmask.js';
import { pidAlive } from './pid.js';

const ROOT = 'image-vectors';
const DEFAULT_URL = 'http://127.0.0.1:11435/api/embed';
const DEFAULT_MODEL = 'Qwen/Qwen3-VL-Embedding-8B';
const SEARCH_INSTRUCTION =
  'Given a search query, retrieve the screenshots and images from past conversations that show it.';
const TIMEOUT_MS = 120 * 1000;
const DUTY_DEFAULT = 25;
// A rest is slept in pieces this long so a pause, hold file or signal ends it in under a second.
const REST_CHUNK_MS = 500;
const QUARANTINE_STRIKES = 2;
const QUARANTINE_RETRY_MS = 24 * 60 * 60 * 1000;
const SUPPORTED = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const HASH_RE = /^[0-9a-f]{64}$/;

function cfgGet(ctx, key, fallback) {
  if (!ctx || !ctx.configDir) return fallback;
  try {
    const v = _config.get(ctx, key);
    return v === undefined || v === null || v === '' ? fallback : v;
  } catch {
    return fallback;
  }
}

function urlOf(ctx, opts) {
  return String((opts && opts.embedUrl) || cfgGet(ctx, 'conv.imageEmbedUrl', DEFAULT_URL));
}

function modelOf(ctx, opts) {
  return String((opts && opts.embedModel) || cfgGet(ctx, 'conv.imageEmbedModel', DEFAULT_MODEL));
}

// ---- the loopback guard --------------------------------------------------------------------
//
// Pictures are the most identifying thing a transcript holds, so the endpoint must be this
// machine. The check runs before anything is read or sent, in a run, in a search and in MCP.
// A name such as x.localhost resolves through DNS like any other subdomain, so it is not "this
// machine": only the literal loopback names are accepted.
function isStrictLoopback(url) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
  } catch {
    return false;
  }
}

function validateUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error('image embedding URL is not a valid URL: ' + String(url));
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:')
    throw new Error('image embedding URL must be http:// or https://, got ' + u.protocol);
  if (!isStrictLoopback(url))
    throw new Error(
      'refusing to send conversation images to ' +
        String(url) +
        ': the image embedding URL must be loopback (127.0.0.1, ::1 or localhost). ' +
        'Start the Qwen3-VL server here or set conv.imageEmbedUrl to a loopback address; there is no override.',
    );
  return url;
}

// ---- paths ---------------------------------------------------------------------------------
function indexDir(ctx) {
  return ctx.convIndexDir || path.join(ctx.configDir, 'conv-index');
}

function rootDir(ctx) {
  return path.join(indexDir(ctx), ROOT);
}

function refsPath(ctx) {
  return path.join(rootDir(ctx), 'refs.json');
}

function lastRunPath(ctx) {
  return path.join(rootDir(ctx), 'last-run.json');
}

function lockPath(ctx) {
  return path.join(rootDir(ctx), 'run.lock');
}

function quarantinePath(ctx) {
  return path.join(rootDir(ctx), 'quarantine.json');
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function spaceHash(model, dims) {
  return crypto
    .createHash('sha256')
    .update('image-vector\0' + model + '\0' + String(dims))
    .digest('hex')
    .slice(0, 16);
}

function spaceDir(ctx, hash) {
  return path.join(rootDir(ctx), hash);
}

// ---- spaces --------------------------------------------------------------------------------
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function spaceInfo(ctx, hash) {
  const dir = spaceDir(ctx, hash);
  const s = readJson(path.join(dir, 'space.json'));
  if (!s || typeof s.model !== 'string' || !Number.isInteger(s.dims) || s.dims <= 0) return null;
  const rows = countLines(path.join(dir, 'rows.jsonl'));
  let bytes = 0;
  try {
    bytes = fs.statSync(path.join(dir, 'vectors.f32')).size;
  } catch {
    /* no vectors yet */
  }
  return { hash: hash, dir: dir, model: s.model, dims: s.dims, rows: rows, bytes: bytes, at: s.at || null };
}

function countLines(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    let n = 0;
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        if (r && Number.isInteger(r.n)) n++;
      } catch {
        /* torn tail */
      }
    }
    return n;
  } catch {
    return 0;
  }
}

// Every image-vector space on disk, newest first.
function listSpaces(ctx) {
  const root = rootDir(ctx);
  let names;
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    if (!/^[0-9a-f]{16}$/.test(n)) continue;
    const s = spaceInfo(ctx, n);
    if (s) out.push(s);
  }
  out.sort((a, b) => b.rows - a.rows || (a.hash < b.hash ? 1 : -1));
  return out;
}

// The space a run or search uses for this model: the known dims pick the hash; with no dims yet,
// an existing space for the same model is reused (else the first answer creates it).
function resolveSpace(ctx, model, dims) {
  const spaces = listSpaces(ctx);
  if (dims > 0) {
    const hash = spaceHash(model, dims);
    const hit = spaces.find((s) => s.hash === hash);
    return hit || { hash: hash, dir: spaceDir(ctx, hash), model: model, dims: dims, rows: 0, bytes: 0, at: null };
  }
  const same = spaces.filter((s) => s.model === model);
  if (!same.length) return null;
  return same[0];
}

// ---- the vector store ----------------------------------------------------------------------
function readRows(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return { rows: [], ends: [], validBytes: 0 };
  }
  const rows = [];
  const ends = [];
  let pos = 0;
  while (pos < raw.length) {
    const nl = raw.indexOf('\n', pos);
    if (nl === -1) break;
    const line = raw.slice(pos, nl);
    let rec = null;
    try {
      rec = JSON.parse(line);
    } catch {
      /* torn */
    }
    if (
      rec &&
      Number.isInteger(rec.n) &&
      rec.n === rows.length &&
      typeof rec.hash === 'string' &&
      HASH_RE.test(rec.hash)
    ) {
      rows.push(rec);
      ends.push(nl + 1);
      pos = nl + 1;
    } else break;
  }
  return { rows: rows, ends: ends, validBytes: ends.length ? ends[ends.length - 1] : 0 };
}

function truncateTo(file, size) {
  try {
    const st = fs.statSync(file);
    if (st.size > size) fs.truncateSync(file, size);
  } catch {
    /* absent */
  }
}

function readRefused(file) {
  const set = new Set();
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return set;
  }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r && typeof r.hash === 'string' && HASH_RE.test(r.hash)) set.add(r.hash);
    } catch {
      /* torn tail */
    }
  }
  return set;
}

// Open one space. A run repairs it (the shorter side wins: a half-written line is cut, a vector
// with no line after it is cut, stray bytes past the last row are cut), but a search must never
// write: it opens the same files read-only and just ignores any tail that has no row.
function openStore(ctx, space, options) {
  const repair = !!(options && options.repair);
  const dir = repair ? ensureDir(space.dir) : space.dir;
  const rowsFile = path.join(dir, 'rows.jsonl');
  const vecFile = path.join(dir, 'vectors.f32');
  const spaceFile = path.join(dir, 'space.json');
  if (repair && !readJson(spaceFile)) {
    _fsutil.atomicWrite(
      spaceFile,
      JSON.stringify({ model: space.model, dims: space.dims, at: new Date().toISOString() }),
      0o600,
    );
  }
  const info = readRows(rowsFile);
  const rowBytes = space.dims * 4;
  let vecBytes = 0;
  try {
    vecBytes = fs.statSync(vecFile).size;
  } catch {
    /* absent */
  }
  const vecRows = Math.floor(vecBytes / rowBytes);
  let rows = info.rows;
  if (repair) {
    truncateTo(rowsFile, info.validBytes);
    const count = Math.min(info.rows.length, vecRows);
    if (info.rows.length > count) {
      truncateTo(rowsFile, count > 0 ? info.ends[count - 1] : 0);
      rows = rows.slice(0, count);
    }
    // Also cuts 13 bytes left by a write that died inside one row.
    truncateTo(vecFile, count * rowBytes);
  } else {
    rows = rows.slice(0, Math.min(info.rows.length, vecRows));
  }
  return {
    dir: dir,
    model: space.model,
    dims: space.dims,
    rowsFile: rowsFile,
    vecFile: vecFile,
    rows: rows,
    refused: readRefused(path.join(dir, 'refused.jsonl')),
    hashes: new Set(rows.map((r) => r.hash)),
  };
}

function appendRefused(store, hash, reason, at) {
  const line = JSON.stringify({ hash: hash, reason: reason, at: at }) + '\n';
  appendLine(path.join(store.dir, 'refused.jsonl'), line);
  store.refused.add(hash);
}

function globalRefused(ctx) {
  return readRefused(path.join(rootDir(ctx), 'refused.jsonl'));
}

function appendGlobalRefused(ctx, hash, reason, at) {
  ensureDir(rootDir(ctx));
  appendLine(path.join(rootDir(ctx), 'refused.jsonl'), JSON.stringify({ hash: hash, reason: reason, at: at }) + '\n');
}

function appendLine(file, line) {
  const buf = Buffer.from(line, 'utf8');
  let oldSize = 0;
  try {
    oldSize = fs.statSync(file).size;
  } catch {
    oldSize = 0;
  }
  const fd = fs.openSync(file, 'a', 0o600);
  try {
    const written = fs.writeSync(fd, buf, 0, buf.length, oldSize);
    if (written !== buf.length)
      throw Object.assign(
        new Error('short write to ' + path.basename(file) + ' (' + written + ' of ' + buf.length + ' bytes)'),
        { code: 'ESHORTWRITE' },
      );
    fs.fsyncSync(fd);
  } catch (e) {
    truncateTo(file, oldSize);
    throw e;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* already closed */
    }
  }
}

// Vector first (fsynced), then its line. The order is what makes a crash repairable. A short or
// failed write rolls the file back to the size it had, so no half row survives to shift the next.
function appendVector(store, hash, ext, vec, at, onBeforeLine) {
  const rowBytes = store.dims * 4;
  const buf = Buffer.alloc(rowBytes);
  for (let i = 0; i < store.dims; i++) buf.writeFloatLE(vec[i], i * 4);
  let oldSize = 0;
  try {
    oldSize = fs.statSync(store.vecFile).size;
  } catch {
    oldSize = 0;
  }
  // Any other size means something else wrote here: stop before a vector lands on the wrong row.
  if (oldSize !== store.rows.length * rowBytes) throw new Error('the vector file does not match its rows');
  const vfd = fs.openSync(store.vecFile, 'a', 0o600);
  try {
    const written = fs.writeSync(vfd, buf, 0, buf.length, oldSize);
    if (written !== buf.length)
      throw Object.assign(new Error('short write to image vectors (' + written + ' of ' + buf.length + ' bytes)'), {
        code: 'ESHORTWRITE',
      });
    fs.fsyncSync(vfd);
  } catch (e) {
    truncateTo(store.vecFile, oldSize);
    throw e;
  } finally {
    try {
      fs.closeSync(vfd);
    } catch {
      /* already closed */
    }
  }
  if (typeof onBeforeLine === 'function') onBeforeLine(store);
  const line = JSON.stringify({ n: store.rows.length, hash: hash, ext: ext, at: at }) + '\n';
  try {
    appendLine(store.rowsFile, line);
  } catch (e) {
    truncateTo(store.vecFile, oldSize);
    throw e;
  }
  store.rows.push({ n: store.rows.length, hash: hash, ext: ext, at: at });
  store.hashes.add(hash);
}

function readVectors(store) {
  let buf;
  try {
    buf = fs.readFileSync(store.vecFile);
  } catch {
    return new Float32Array(0);
  }
  const rowBytes = store.dims * 4;
  const avail = Math.floor(buf.length / rowBytes);
  // Never read a vector past the last row: the tail may be a half-written neighbour.
  const n = Number.isInteger(store.rows.length) ? Math.min(store.rows.length, avail) : avail;
  const out = new Float32Array(n * store.dims);
  for (let i = 0; i < n; i++) {
    for (let d = 0; d < store.dims; d++) out[i * store.dims + d] = buf.readFloatLE((i * store.dims + d) * 4);
  }
  return out;
}

// ---- the run lock --------------------------------------------------------------------------
const EMPTY_LOCK_STALE_MS = 5 * 1000;
const GUARD_DEPTH = 3;

function lockToken() {
  return process.pid + '-' + Date.now() + '-' + crypto.randomBytes(6).toString('hex');
}

function lockContent(token) {
  return JSON.stringify({ pid: process.pid, token: token || lockToken(), at: new Date().toISOString() });
}

function readRawLock(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function emptyLockStale(file) {
  try {
    return Date.now() - fs.statSync(file).mtimeMs > EMPTY_LOCK_STALE_MS;
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    return false;
  }
}

// Create `file` with its full fsynced content in one atomic step (write temp, hard-link to name,
// unlink temp) so no racing process ever sees an empty lock file. Falls back to `wx` on file
// systems without hard links, where an empty file is treated as mid-write until EMPTY_LOCK_STALE_MS.
function createLockExclusive(file, content, st) {
  if (st.linkable) {
    const tmp = file + '.' + lockToken() + '.tmp';
    try {
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try {
        fs.writeSync(fd, content);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.linkSync(tmp, file);
      return true;
    } catch (e) {
      if (e && e.code === 'EEXIST') return false;
      if (e && (e.code === 'EPERM' || e.code === 'ENOTSUP' || e.code === 'ENOSYS' || e.code === 'EXDEV')) {
        st.linkable = false;
      } else {
        throw e;
      }
    } finally {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* best effort */
      }
    }
  }
  let fd;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
  } catch (e) {
    if (e && e.code === 'EEXIST') return false;
    throw e;
  }
  try {
    fs.writeSync(fd, content);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    return true;
  } catch (e) {
    try {
      fs.closeSync(fd);
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* ignore */
    }
    throw e;
  }
}

function isLiveLockContent(raw) {
  let cur;
  try {
    cur = JSON.parse(raw);
  } catch {
    return null;
  }
  return cur && Number.isInteger(cur.pid) && pidAlive(cur.pid) && !predatesBoot(cur.at) ? cur : null;
}

// Compare-and-remove serialized by a per-content guard file (same protocol as src/lock.js): never
// renames or removes a live winner's lock that replaced `expectedRaw` between our read and reclaim.
function removeLockIfSame(file, expectedRaw, st, depth) {
  const guard = file + '.rm-' + crypto.createHash('sha256').update(expectedRaw).digest('hex').slice(0, 16);
  const mine = lockContent();
  for (let tries = 0; tries < 5; tries++) {
    if (createLockExclusive(guard, mine, st)) {
      try {
        if (readRawLock(file) !== expectedRaw) return 'changed';
        if (expectedRaw === '' && emptyLockStale(file) !== true) return 'changed';
        fs.rmSync(file, { force: true });
        return 'removed';
      } finally {
        try {
          if (readRawLock(guard) === mine) fs.rmSync(guard, { force: true });
        } catch {
          /* best effort */
        }
      }
    }
    const g = readRawLock(guard);
    if (g === null) continue;
    if (g === '') {
      if (emptyLockStale(guard) !== true || depth >= GUARD_DEPTH) return 'busy';
      removeLockIfSame(guard, g, st, depth + 1);
      continue;
    }
    if (isLiveLockContent(g) || depth >= GUARD_DEPTH) return 'busy';
    removeLockIfSame(guard, g, st, depth + 1);
  }
  return 'busy';
}

// A lock from before the last boot is dead even when its process number is alive again: the number
// may belong to another program now. The same rule as the text index's build lock. There is no age
// limit: a run that only slept with the Mac is alive, and two writers would mix up the vectors.
function predatesBoot(at) {
  const written = Date.parse(at || '');
  return Number.isFinite(written) && written < Date.now() - os.uptime() * 1000 - 60 * 1000;
}

function makeLockHandle(file, content, st) {
  let released = false;
  return {
    ok: true,
    release: function () {
      if (released) return;
      released = true;
      try {
        removeLockIfSame(file, content, st, 0);
      } catch {
        /* best effort */
      }
    },
  };
}

function acquireLock(ctx) {
  ensureDir(rootDir(ctx));
  const file = lockPath(ctx);
  const content = lockContent();
  const st = { linkable: true };
  for (let attempt = 0; attempt < 20; attempt++) {
    if (createLockExclusive(file, content, st)) return makeLockHandle(file, content, st);
    const raw = readRawLock(file);
    if (raw === null) continue;
    if (raw === '') {
      const stale = emptyLockStale(file);
      if (stale === null) continue;
      if (!stale) return { ok: false, pid: null };
      if (removeLockIfSame(file, raw, st, 0) === 'removed' && createLockExclusive(file, content, st))
        return makeLockHandle(file, content, st);
      continue;
    }
    const live = isLiveLockContent(raw);
    if (live) return { ok: false, pid: live.pid };
    if (removeLockIfSame(file, raw, st, 0) === 'removed' && createLockExclusive(file, content, st))
      return makeLockHandle(file, content, st);
  }
  const finalRaw = readRawLock(file);
  const finalLive = finalRaw ? isLiveLockContent(finalRaw) : null;
  return { ok: false, pid: finalLive ? finalLive.pid : null };
}

// ---- HTTP ----------------------------------------------------------------------------------
function postJson(url, body, timeoutMs) {
  return new Promise(function (resolve, reject) {
    let u;
    try {
      u = new URL(url);
    } catch {
      return reject(new Error('image embedding URL is not a valid URL'));
    }
    const lib = u.protocol === 'https:' ? https : http;
    // URL keeps the brackets around an IPv6 literal; the request layer resolves the bare address.
    const hostname = u.hostname.replace(/^\[(.*)\]$/, '$1');
    const payload = JSON.stringify(body);
    // An explicit agent keeps the picture on this machine: with NODE_USE_ENV_PROXY=1 Node would
    // otherwise hand a request without an agent to HTTP_PROXY, image bytes and all.
    const agent =
      u.protocol === 'https:' ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false });
    const fail = function (e) {
      if (e && (e.status || e.timeout)) return reject(e);
      const err = new Error('image embedding endpoint unreachable (' + ((e && e.message) || 'network error') + ')');
      err.code = e && e.code;
      reject(err);
    };
    const req = lib.request(
      {
        protocol: u.protocol,
        hostname: hostname,
        port: u.port || undefined,
        path: (u.pathname || '/') + (u.search || ''),
        method: 'POST',
        agent: agent,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
        timeout: timeoutMs || TIMEOUT_MS,
      },
      function (res) {
        let text = '';
        res.setEncoding('utf8');
        // A server that dies in the middle of its answer must end the wait, not leave the run hanging.
        res.on('error', fail);
        res.on('close', function () {
          if (!res.complete) fail(Object.assign(new Error('connection closed mid-answer'), { code: 'ECONNRESET' }));
        });
        res.on('data', function (d) {
          text += d;
          if (text.length > 64 * 1024 * 1024)
            req.destroy(Object.assign(new Error('response too large'), { timeout: false }));
        });
        res.on('end', function () {
          if (res.statusCode >= 300) {
            const err = new Error('image embedding endpoint returned HTTP ' + res.statusCode);
            err.status = res.statusCode;
            try {
              const parsed = JSON.parse(text);
              if (parsed && typeof parsed.error === 'string') {
                const detail = parsed.error
                  .replace(/[\u0000-\u001f\u007f]+/g, ' ')
                  .trim()
                  .slice(0, 200);
                if (detail) err.serverError = detail;
              }
            } catch {
              /* non-JSON error body */
            }
            return reject(err);
          }
          try {
            resolve(JSON.parse(text));
          } catch {
            reject(new Error('image embedding endpoint returned invalid JSON'));
          }
        });
      },
    );
    req.on('timeout', function () {
      req.destroy(Object.assign(new Error('image embedding endpoint timed out'), { timeout: true }));
    });
    req.on('error', fail);
    req.end(payload);
  });
}

function isRetryable(e) {
  if (!e) return false;
  if (e.timeout) return true;
  if (e.status && e.status >= 500) return true;
  return (
    ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EHOSTUNREACH', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN'].indexOf(e.code) !==
    -1
  );
}

function sleep(ms) {
  return new Promise(function (r) {
    setTimeout(r, ms);
  });
}

// A bad vector is one image's fault: the run defers it and only stops on a streak. A bad shape
// for the whole answer (`oneEmbedding`) is the server's fault: the run stops at once.
function unitOf(list, dims) {
  if (!Array.isArray(list) || !list.length)
    throw Object.assign(new Error('answer held no embedding'), { badVector: true });
  if (dims && list.length !== dims)
    throw Object.assign(new Error('embedding has ' + list.length + ' dimensions, the store has ' + dims), {
      badVector: true,
    });
  const out = new Array(list.length);
  let norm = 0;
  for (let i = 0; i < list.length; i++) {
    const n = list[i];
    if (typeof n !== 'number' || !Number.isFinite(n))
      throw Object.assign(new Error('embedding held a non-number'), { badVector: true });
    out[i] = n;
    norm += n * n;
  }
  if (!(norm > 0)) throw Object.assign(new Error('embedding is all zeros'), { badVector: true });
  const s = Math.sqrt(norm);
  for (let i = 0; i < out.length; i++) out[i] = out[i] / s;
  return out;
}

function oneEmbedding(res, dims) {
  if (!res || !Array.isArray(res.embeddings) || res.embeddings.length !== 1)
    throw Object.assign(
      new Error(
        'answer did not hold exactly one embedding' +
          (res && Array.isArray(res.embeddings) ? ' (' + res.embeddings.length + ' given)' : ''),
      ),
      { serverFault: true },
    );
  const one = res.embeddings[0];
  if (!Array.isArray(one) || !one.length)
    throw Object.assign(new Error('answer did not hold one usable embedding'), { serverFault: true });
  if (dims && one.length !== dims)
    throw Object.assign(new Error('embedding has ' + one.length + ' dimensions, the store has ' + dims), {
      serverFault: true,
    });
  return unitOf(one, dims);
}

async function requestWithRetries(post, url, body, opts) {
  const tries = opts.retries == null ? 3 : Math.max(1, opts.retries);
  const remainder = () => {
    if (opts.stopReason) return opts.stopReason();
    return opts.isStopped && opts.isStopped() ? 'stop' : null;
  };
  const sleeper = opts.sleep || sleep;
  let last = null;
  let attempts = 0;
  for (let i = 0; i < tries; i++) {
    // A pause, hold file, signal or time budget that arrives before a retry ends the run here: the
    // loop must not send another request on behalf of an image that is still pending.
    if (i > 0) {
      const why = remainder();
      if (why) return { ok: false, stopped: true, reason: why, attempts: attempts };
    }
    try {
      attempts++;
      return { ok: true, res: await post(url, body, opts.timeoutMs || TIMEOUT_MS), attempts: attempts };
    } catch (e) {
      last = e;
      if (e && (e.status === 400 || e.status === 413))
        return { ok: false, refused: true, reason: 'server-rejected (' + e.status + ')', attempts: attempts };
      if (!isRetryable(e)) return { ok: false, fatal: true, error: e, attempts: attempts };
      if (i + 1 < tries) {
        // Sleep in the same short pieces as the rest of the run so a stop ends the wait at once.
        let left = 1500 * (i + 1);
        while (left > 0) {
          const why = remainder();
          if (why) return { ok: false, stopped: true, reason: why, attempts: attempts };
          const step = Math.min(left, REST_CHUNK_MS);
          await sleeper(step);
          left -= step;
        }
      }
    }
  }
  return { ok: false, fatal: true, error: last, attempts: attempts };
}

// ---- refs.json -----------------------------------------------------------------------------
function sourceSig(s) {
  return [s.hash || '', s.size || 0, s.chunks || 0, s.chunkBytes || 0, s.chunkScheme || '', s.profanitySig || ''].join(
    '|',
  );
}

function readMeta(ctx) {
  const m = readJson(path.join(indexDir(ctx), 'meta.json'));
  if (!m || !m.sources || typeof m.sources !== 'object') return null;
  return m;
}

function chunkPath(ctx, id) {
  const key = crypto.createHash('sha1').update(String(id)).digest('hex').slice(0, 16);
  return path.join(indexDir(ctx), 'chunks', key + '.jsonl');
}

function readChunks(file) {
  const out = [];
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const c = JSON.parse(line);
      if (c && typeof c.text === 'string') out.push(c);
    } catch {
      /* torn line */
    }
  }
  return out;
}

function imagesInChunk(ctx, c) {
  const dir = _images.storeDir(ctx.configDir);
  const full = [];
  if (Array.isArray(c.images)) {
    for (const im of c.images) if (im && HASH_RE.test(String(im.hash || ''))) full.push(String(im.hash));
  }
  if (!full.length) {
    for (const h16 of _images.labelHashes(c.text || '')) {
      const f = _images.storeFind(dir, h16);
      if (f) full.push(path.basename(f).split('.')[0]);
    }
  }
  return full;
}

// Version 2 holds only what the chunk files decide (image -> conversation/chunk). Titles,
// accounts, apps and dates are read live from meta.json so a search never shows a stale label.
function loadRefs(ctx) {
  const r = readJson(refsPath(ctx));
  if (!r || r.version !== 2 || typeof r.sources !== 'object' || typeof r.bySource !== 'object') return null;
  return r;
}

// Rebuild the image -> conversation map from the chunk files. A source whose signature did not
// move is reused as it was, so a search reads only the conversations the index changed.
function buildRefs(ctx) {
  const meta = readMeta(ctx);
  const root = ensureDir(rootDir(ctx));
  const prev = loadRefs(ctx);
  const next = {
    version: 2,
    builtAt: new Date().toISOString(),
    indexSig: (meta && (meta.builtAt || meta.updatedAt || meta.hash)) || null,
    sources: {},
    bySource: {},
    byImage: {},
  };
  if (!meta) {
    _fsutil.atomicWrite(path.join(root, 'refs.json'), JSON.stringify(next), 0o600);
    return next;
  }
  for (const id of Object.keys(meta.sources)) {
    const s = meta.sources[id] || {};
    const sig = sourceSig(s);
    next.sources[id] = sig;
    if (prev && prev.sources[id] === sig && prev.bySource[id]) {
      next.bySource[id] = prev.bySource[id];
      continue;
    }
    const images = {};
    const chunks = readChunks(chunkPath(ctx, id));
    for (let n = 0; n < chunks.length; n++) {
      for (const hash of imagesInChunk(ctx, chunks[n])) {
        if (!images[hash]) images[hash] = [];
        if (images[hash].indexOf(n) === -1) images[hash].push(n);
      }
    }
    next.bySource[id] = { sig: sig, images: images };
  }
  for (const id of Object.keys(next.bySource)) {
    const images = next.bySource[id].images;
    for (const hash of Object.keys(images)) {
      if (!next.byImage[hash]) next.byImage[hash] = [];
      for (const chunk of images[hash]) next.byImage[hash].push({ id: id, chunk: chunk });
    }
  }
  _fsutil.atomicWrite(path.join(root, 'refs.json'), JSON.stringify(next), 0o600);
  return next;
}

function ensureRefs(ctx) {
  const prev = loadRefs(ctx);
  const meta = readMeta(ctx);
  if (!prev || !meta) return buildRefs(ctx);
  let same = true;
  const ids = Object.keys(meta.sources);
  if (ids.length !== Object.keys(prev.sources).length) same = false;
  if (same) {
    for (const id of ids) {
      if (prev.sources[id] !== sourceSig(meta.sources[id] || {})) {
        same = false;
        break;
      }
    }
  }
  if (same) return prev;
  return buildRefs(ctx);
}

// ---- quarantine ----------------------------------------------------------------------------
function sanitizeReason(s) {
  const clean = String(s == null ? '' : s)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, 200);
  return clean || 'http-500';
}

function reasonFor500(err) {
  return err && err.serverError ? sanitizeReason('http-500: ' + err.serverError) : 'http-500';
}

function emptyQuarantine() {
  return { version: 1, strikes: Object.create(null), quarantined: Object.create(null) };
}

function readQuarantine(ctx) {
  const q = emptyQuarantine();
  const raw = readJson(quarantinePath(ctx));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return q;
  if (raw.strikes && typeof raw.strikes === 'object' && !Array.isArray(raw.strikes)) {
    for (const h of Object.keys(raw.strikes)) {
      if (!HASH_RE.test(h)) continue;
      const s = raw.strikes[h];
      if (!s || typeof s !== 'object' || Array.isArray(s)) continue;
      const runs = Number.isInteger(s.runs) && s.runs > 0 ? s.runs : 0;
      if (!runs) continue;
      const attempts = Number.isInteger(s.attempts) && s.attempts >= 0 ? s.attempts : runs;
      q.strikes[h] = {
        runs: runs,
        attempts: attempts,
        reason: sanitizeReason(s.reason),
        at: typeof s.at === 'string' ? s.at : null,
      };
    }
  }
  if (raw.quarantined && typeof raw.quarantined === 'object' && !Array.isArray(raw.quarantined)) {
    for (const h of Object.keys(raw.quarantined)) {
      if (!HASH_RE.test(h)) continue;
      const e = raw.quarantined[h];
      if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
      const at = typeof e.at === 'string' ? e.at : null;
      const lastTriedAt = typeof e.lastTriedAt === 'string' ? e.lastTriedAt : at;
      const attempts = Number.isInteger(e.attempts) && e.attempts >= 0 ? e.attempts : 0;
      q.quarantined[h] = {
        hash: h,
        reason: sanitizeReason(e.reason),
        attempts: attempts,
        at: at,
        lastTriedAt: lastTriedAt,
      };
    }
  }
  return q;
}

function saveQuarantine(ctx, state) {
  ensureDir(rootDir(ctx));
  _fsutil.atomicWrite(
    quarantinePath(ctx),
    JSON.stringify({ version: 1, strikes: state.strikes, quarantined: state.quarantined }),
    0o600,
  );
}

function countActiveQuarantined(qState, storedSet, embeddedHashes, refusedSet) {
  let count = 0;
  for (const h of Object.keys(qState.quarantined)) {
    if (!storedSet.has(h) || embeddedHashes.has(h) || refusedSet.has(h)) continue;
    count++;
  }
  return count;
}

function isQuarantineDue(entry, nowMs) {
  const t = Date.parse((entry && (entry.lastTriedAt || entry.at)) || '');
  return !Number.isFinite(t) || nowMs - t >= QUARANTINE_RETRY_MS;
}

// ---- status --------------------------------------------------------------------------------
function lastRun(ctx) {
  const r = readJson(lastRunPath(ctx));
  if (!r || !r.at) return null;
  return r;
}

function status(ctx) {
  const imageDir = _images.storeDir(ctx.configDir);
  const stored = _images.storeList(imageDir);
  const storedSet = new Set(stored.map((s) => s.hash));
  const spaces = listSpaces(ctx);
  const primary = spaces[0] || null;
  const embedded = primary ? primary.rows : 0;
  const refusedSet = new Set(primary ? readRefused(path.join(primary.dir, 'refused.jsonl')) : []);
  for (const h of globalRefused(ctx)) refusedSet.add(h);
  // An image that was refused and later embedded is embedded; it must not keep counting as refused.
  const embeddedHashes = new Set(primary ? readRows(path.join(primary.dir, 'rows.jsonl')).rows.map((r) => r.hash) : []);
  let refused = 0;
  for (const h of refusedSet) if (!embeddedHashes.has(h)) refused++;
  const qState = readQuarantine(ctx);
  const quarantined = countActiveQuarantined(qState, storedSet, embeddedHashes, refusedSet);
  let bytes = 0;
  for (const s of stored) bytes += s.bytes || 0;
  for (const sp of spaces) bytes += sp.bytes || 0;
  const waiting = Math.max(0, stored.length - embedded - refused - quarantined);
  return {
    exists: !!readMeta(ctx),
    stored: stored.length,
    embedded: embedded,
    refused: refused,
    quarantined: quarantined,
    waiting: waiting,
    bytes: bytes,
    model: primary ? primary.model : modelOf(ctx, null),
    dims: primary ? primary.dims : 0,
    space: primary ? primary.hash : null,
    lastRun: lastRun(ctx),
  };
}

function saveLastRun(ctx, report) {
  ensureDir(rootDir(ctx));
  const prev = lastRun(ctx);
  const has = report.secondsPerImage != null;
  _fsutil.atomicWrite(
    lastRunPath(ctx),
    JSON.stringify({
      at: report.finishedAt,
      secondsPerImage: has ? report.secondsPerImage : prev ? prev.secondsPerImage : null,
      secondsPerImageAt: has ? report.finishedAt : prev ? prev.secondsPerImageAt || null : null,
      embedded: report.embedded,
      refused: report.refused,
      quarantined: report.quarantined || 0,
      requests: report.requests,
      stopped: report.stopped || null,
      ok: report.ok,
    }),
    0o600,
  );
}

// ---- the indexing run ----------------------------------------------------------------------
function signalGuard() {
  const state = { signalled: false };
  const handler = function () {
    if (state.signalled) process.exit(143);
    state.signalled = true;
  };
  process.on('SIGINT', handler);
  process.on('SIGTERM', handler);
  state.remove = function () {
    process.removeListener('SIGINT', handler);
    process.removeListener('SIGTERM', handler);
  };
  return state;
}

async function run(ctx, opts) {
  opts = opts || {};
  const url = urlOf(ctx, opts);
  const model = modelOf(ctx, opts);
  validateUrl(url); // before any read or request
  const gate = acquireLock(ctx);
  if (!gate.ok) {
    return {
      ok: true,
      busy: true,
      busyPid: gate.pid,
      embedded: 0,
      refused: 0,
      quarantined: 0,
      requests: 0,
      stored: 0,
      waiting: 0,
    };
  }
  try {
    return await runLocked(ctx, Object.assign({}, opts, { url: url, model: model }));
  } finally {
    gate.release();
  }
}

async function runLocked(ctx, opts) {
  const clock = opts.clock || Date.now;
  const sleeper = opts.sleep || sleep;
  const post = opts.post || postJson;
  const readFile =
    opts.readFile ||
    function (file) {
      return fs.readFileSync(file);
    };
  const guard = opts.stopOnSignal === false ? { signalled: false, remove: function () {} } : signalGuard();
  const startedAt = clock();
  const maxRunMs = opts.maxRunMinutes > 0 ? opts.maxRunMinutes * 60 * 1000 : 0;
  const duty = opts.duty == null ? DUTY_DEFAULT : Math.max(1, Math.min(100, Number(opts.duty)));
  const holdFiles = Array.isArray(opts.holdFiles) ? opts.holdFiles : opts.holdFile ? [opts.holdFile] : [];

  buildRefs(ctx);

  const imageDir = _images.storeDir(ctx.configDir);
  const stored = _images.storeList(imageDir).sort((a, b) => b.mtimeMs - a.mtimeMs || (a.hash < b.hash ? 1 : -1));
  const storedSet = new Set(stored.map((s) => s.hash));
  let space = resolveSpace(ctx, opts.model, 0);
  let store = space ? openStore(ctx, space, { repair: true }) : null;

  const globalRef = globalRefused(ctx);
  const allRefused = new Set(globalRef);
  if (store) for (const h of store.refused) allRefused.add(h);

  const qState = readQuarantine(ctx);
  let qDirty = false;
  for (const h of Object.keys(qState.strikes)) {
    if ((store && store.hashes.has(h)) || allRefused.has(h)) {
      delete qState.strikes[h];
      qDirty = true;
    }
  }
  for (const h of Object.keys(qState.quarantined)) {
    if ((store && store.hashes.has(h)) || allRefused.has(h)) {
      delete qState.quarantined[h];
      qDirty = true;
    }
  }
  if (qDirty) saveQuarantine(ctx, qState);

  const pending = [];
  const dueQuarantined = [];
  const nowMs = clock();
  for (const img of stored) {
    if (store && store.hashes.has(img.hash)) continue;
    const isRefused = allRefused.has(img.hash);
    if (!opts.retryRefused && isRefused) continue;
    if (qState.quarantined[img.hash]) {
      if (!isRefused && isQuarantineDue(qState.quarantined[img.hash], nowMs)) dueQuarantined.push(img);
      continue;
    }
    pending.push(img);
  }
  dueQuarantined.sort((a, b) => {
    const ea = qState.quarantined[a.hash];
    const eb = qState.quarantined[b.hash];
    const ta = Date.parse((ea && (ea.lastTriedAt || ea.at)) || '') || 0;
    const tb = Date.parse((eb && (eb.lastTriedAt || eb.at)) || '') || 0;
    return ta - tb || (a.hash < b.hash ? 1 : -1);
  });

  const limit = opts.maxImages > 0 ? opts.maxImages : pending.length;
  const work = pending.slice(0, limit);
  const initialQuarantined = countActiveQuarantined(qState, storedSet, store ? store.hashes : new Set(), allRefused);

  const report = {
    ok: true,
    busy: false,
    startedAt: startedAt,
    stored: stored.length,
    waiting: pending.length,
    embedded: 0,
    refused: 0,
    quarantined: initialQuarantined,
    skipped: 0,
    requests: 0,
    workMs: 0,
    restMs: 0,
    stopped: null,
    error: null,
    reason: null,
    space: store ? store.dir : null,
    model: opts.model,
    dims: store ? store.dims : 0,
  };

  let normalEmbedded = 0;
  let normalRefused = 0;
  let normalSkipped = 0;
  let newlyQuarantined = 0;

  function recordRefusal(hash, reason) {
    report.refused++;
    normalRefused++;
    allRefused.add(hash);
    if (store) appendRefused(store, hash, reason, new Date().toISOString());
    else appendGlobalRefused(ctx, hash, reason, new Date().toISOString());
    if (qState.strikes[hash] || qState.quarantined[hash]) {
      delete qState.strikes[hash];
      delete qState.quarantined[hash];
      saveQuarantine(ctx, qState);
    }
  }

  if (!work.length && !dueQuarantined.length) {
    report.finishedAt = new Date().toISOString();
    report.secondsPerImage = null;
    report.message = !stored.length
      ? 'the image store is empty'
      : report.quarantined > 0
        ? 'no pending images (' + report.quarantined + ' in quarantine)'
        : 'every stored image is already embedded';
    saveLastRun(ctx, report);
    guard.remove();
    return report;
  }

  function stopReason() {
    if (guard.signalled) return 'signal';
    // Hold files come before the pause switch: the CLI's pause check also looks at them, and the
    // operator needs the file's own name rather than the generic "pause".
    for (const f of holdFiles) {
      try {
        if (fs.existsSync(f)) return 'hold-file ' + f;
      } catch {
        /* ignore */
      }
    }
    if (opts.pauseCheck && opts.pauseCheck()) return 'pause';
    if (opts.isStopped && opts.isStopped()) return 'stop';
    if (maxRunMs && clock() - startedAt >= maxRunMs) return 'max-run';
    return null;
  }

  // An image the server would not take (HTTP 400/413, an unusable vector) is only set aside. It is
  // marked as refused once the server has proved itself: by a later good answer, or at the end of a
  // run that was not cut short and had one. Else it stays pending. A long streak ends the run.
  const BAD_STREAK = 3;
  const HTTP_STREAK = 5;
  let badStreak = [];
  let httpStreak = [];
  let readStreak = 0;
  function settle() {
    const aside = badStreak.concat(httpStreak);
    badStreak = [];
    httpStreak = [];
    for (const s of aside) recordRefusal(s.hash, s.reason);
  }
  function fatal(reason, error) {
    report.ok = false;
    report.reason = reason;
    report.error = error;
    report.stopped = 'error';
  }
  const START_HINT =
    '. Start the Qwen3-VL server with: python3 contrib/qwen3-vl/server.py (or set conv.imageEmbedUrl to its loopback address).';

  function ensureStoreForVec(vec) {
    if (!store) {
      space = resolveSpace(ctx, opts.model, vec.length);
      store = openStore(ctx, space, { repair: true });
      report.space = store.dir;
      report.dims = store.dims;
    }
    return store;
  }

  async function applyDutyRest(workMs) {
    const rest = Math.round((workMs * (100 - duty)) / duty);
    report.restMs += rest;
    if (rest > 0) {
      let left = rest;
      while (left > 0 && !stopReason()) {
        const step = Math.min(left, REST_CHUNK_MS);
        await sleeper(step);
        left -= step;
      }
    }
  }

  async function probeServerHealth(failedHash, startIdx) {
    const why = stopReason();
    if (why) return { healthy: false, stopped: why };
    if (opts.maxImages > 0 && opts.maxImages <= 1) return { healthy: false };

    const candidates = [];
    for (const c of work.slice(startIdx + 1)) candidates.push({ img: c, alreadyEmbedded: false });
    if (store) {
      for (const c of stored) {
        if (c.hash !== failedHash && store.hashes.has(c.hash)) candidates.push({ img: c, alreadyEmbedded: true });
      }
    }

    for (const cand of candidates) {
      const cWhy = stopReason();
      if (cWhy) return { healthy: false, stopped: cWhy };
      let buf;
      try {
        buf = readFile(cand.img.file);
      } catch {
        continue;
      }
      const actual = crypto.createHash('sha256').update(buf).digest('hex');
      if (actual !== cand.img.hash) continue;
      const kind = _images.sniff(buf);
      if (!kind || !SUPPORTED.has(kind)) continue;

      const tProbe = clock();
      report.requests++;
      const probeAns = await requestWithRetries(
        post,
        opts.url,
        { model: opts.model, input: [{ image: buf.toString('base64') }] },
        {
          retries: 1,
          timeoutMs: opts.timeoutMs,
          sleep: opts.sleep,
          stopReason: stopReason,
          isStopped: function () {
            return !!stopReason();
          },
        },
      );
      report.workMs += Math.max(0, clock() - tProbe);
      if (probeAns.stopped) return { healthy: false, stopped: probeAns.reason };
      if (!probeAns.ok) return { healthy: false };

      let vec;
      try {
        vec = oneEmbedding(probeAns.res, store ? store.dims : 0);
      } catch {
        return { healthy: false };
      }

      if (!cand.alreadyEmbedded) {
        ensureStoreForVec(vec);
        if (!store.hashes.has(cand.img.hash)) {
          try {
            appendVector(store, cand.img.hash, cand.img.ext, vec, new Date().toISOString(), opts.onBeforeLine);
          } catch (e) {
            return { healthy: false, writeError: e };
          }
          report.embedded++;
          normalEmbedded++;
          if (qState.strikes[cand.img.hash]) {
            delete qState.strikes[cand.img.hash];
            saveQuarantine(ctx, qState);
          }
        }
      }
      return { healthy: true };
    }
    return { healthy: false };
  }

  for (let idx = 0; idx < work.length; idx++) {
    const img = work[idx];
    const why = stopReason();
    if (why) {
      report.stopped = why;
      break;
    }
    let buf;
    try {
      buf = readFile(img.file);
    } catch (e) {
      const code = (e && e.code) || 'read-error';
      report.skipped++;
      normalSkipped++;
      if (code === 'ENOENT') {
        readStreak = 0;
        continue;
      }
      readStreak++;
      if (readStreak >= BAD_STREAK) {
        fatal(
          'read',
          'could not read ' +
            readStreak +
            ' image files in a row (' +
            code +
            '); nothing was marked. Retry when the file system is available.',
        );
        break;
      }
      continue;
    }
    readStreak = 0;
    const actual = crypto.createHash('sha256').update(buf).digest('hex');
    if (actual !== img.hash) {
      recordRefusal(img.hash, 'hash-mismatch');
      continue;
    }
    const kind = _images.sniff(buf);
    if (!kind || !SUPPORTED.has(kind)) {
      recordRefusal(img.hash, 'unsupported-type');
      continue;
    }
    const t0 = clock();
    report.requests++;
    const ans = await requestWithRetries(
      post,
      opts.url,
      { model: opts.model, input: [{ image: buf.toString('base64') }] },
      {
        retries: opts.retries,
        timeoutMs: opts.timeoutMs,
        sleep: opts.sleep,
        stopReason: stopReason,
        isStopped: function () {
          return !!stopReason();
        },
      },
    );
    const workMs = Math.max(0, clock() - t0);
    report.workMs += workMs;
    if (!ans.ok) {
      if (ans.stopped) {
        report.stopped = ans.reason;
        break;
      }
      if (ans.refused) {
        httpStreak.push({ hash: img.hash, reason: ans.reason });
        if (httpStreak.length >= HTTP_STREAK) {
          fatal(
            'server',
            'the image embedding server answered HTTP 400/413 for ' +
              HTTP_STREAK +
              ' images in a row; nothing was marked. Check that conv.imageEmbedModel and conv.imageEmbedUrl match the server.' +
              START_HINT,
          );
          break;
        }
        continue;
      }
      if (ans.error && ans.error.status === 500) {
        const probe = await probeServerHealth(img.hash, idx);
        if (probe.stopped) {
          report.stopped = probe.stopped;
          break;
        }
        if (probe.writeError) {
          fatal(
            'write',
            'could not write the image vector: ' +
              ((probe.writeError && probe.writeError.message) || 'write error') +
              '; the partial row was rolled back and the image stays pending.',
          );
          break;
        }
        if (probe.healthy) {
          const prev = qState.strikes[img.hash];
          const runs = (prev ? prev.runs : 0) + 1;
          const attempts = (prev ? prev.attempts : 0) + (ans.attempts || 1);
          const at = new Date(clock()).toISOString();
          const reason = reasonFor500(ans.error);
          if (runs >= QUARANTINE_STRIKES) {
            qState.quarantined[img.hash] = {
              hash: img.hash,
              reason: reason,
              attempts: attempts,
              at: at,
              lastTriedAt: at,
            };
            delete qState.strikes[img.hash];
            newlyQuarantined++;
          } else {
            qState.strikes[img.hash] = { runs: runs, attempts: attempts, reason: reason, at: at };
          }
          saveQuarantine(ctx, qState);
        }
      }
      fatal('server', ((ans.error && ans.error.message) || 'image embedding server failed') + START_HINT);
      break;
    }
    let vec;
    try {
      vec = oneEmbedding(ans.res, store ? store.dims : 0);
    } catch (e) {
      if (e && e.serverFault) {
        fatal('server', ((e && e.message) || 'image embedding server failed') + START_HINT);
        break;
      }
      badStreak.push({ hash: img.hash, reason: 'bad-vector: ' + ((e && e.message) || 'invalid') });
      if (badStreak.length >= BAD_STREAK) {
        fatal(
          'server',
          'the endpoint returned ' +
            BAD_STREAK +
            ' unusable embeddings in a row; nothing was marked. Check that conv.imageEmbedModel matches the server and its dimensions.' +
            START_HINT,
        );
        break;
      }
      continue;
    }
    settle();
    const hadStore = !!store;
    ensureStoreForVec(vec);
    if (!hadStore && store.hashes.has(img.hash)) continue;
    try {
      appendVector(store, img.hash, img.ext, vec, new Date().toISOString(), opts.onBeforeLine);
    } catch (e) {
      fatal(
        'write',
        'could not write the image vector: ' +
          ((e && e.message) || 'write error') +
          '; the partial row was rolled back and the image stays pending.',
      );
      break;
    }
    report.embedded++;
    normalEmbedded++;
    if (qState.strikes[img.hash]) {
      delete qState.strikes[img.hash];
      saveQuarantine(ctx, qState);
    }
    await applyDutyRest(workMs);
  }
  if (!report.stopped && report.embedded > 0) settle();

  if (!report.stopped && !report.error && work.length === pending.length && dueQuarantined.length > 0) {
    const qBudget = opts.maxImages > 0 ? Math.max(0, opts.maxImages - work.length) : dueQuarantined.length;
    for (const img of dueQuarantined.slice(0, qBudget)) {
      const why = stopReason();
      if (why) {
        report.stopped = why;
        break;
      }
      const entry = qState.quarantined[img.hash];
      if (!entry) continue;
      let buf;
      try {
        buf = readFile(img.file);
      } catch (e) {
        const code = (e && e.code) || 'read-error';
        report.skipped++;
        if (code === 'ENOENT') {
          readStreak = 0;
          continue;
        }
        readStreak++;
        if (readStreak >= BAD_STREAK) {
          fatal(
            'read',
            'could not read ' +
              readStreak +
              ' image files in a row (' +
              code +
              '); nothing was marked. Retry when the file system is available.',
          );
          break;
        }
        continue;
      }
      readStreak = 0;
      const actual = crypto.createHash('sha256').update(buf).digest('hex');
      if (actual !== img.hash) {
        entry.attempts = (entry.attempts || 0) + 1;
        entry.lastTriedAt = new Date(clock()).toISOString();
        entry.reason = 'hash-mismatch';
        saveQuarantine(ctx, qState);
        continue;
      }
      const kind = _images.sniff(buf);
      if (!kind || !SUPPORTED.has(kind)) {
        entry.attempts = (entry.attempts || 0) + 1;
        entry.lastTriedAt = new Date(clock()).toISOString();
        entry.reason = 'unsupported-type';
        saveQuarantine(ctx, qState);
        continue;
      }
      const t0 = clock();
      report.requests++;
      const ans = await requestWithRetries(
        post,
        opts.url,
        { model: opts.model, input: [{ image: buf.toString('base64') }] },
        {
          retries: 1,
          timeoutMs: opts.timeoutMs,
          sleep: opts.sleep,
          stopReason: stopReason,
          isStopped: function () {
            return !!stopReason();
          },
        },
      );
      const qWorkMs = Math.max(0, clock() - t0);
      report.workMs += qWorkMs;
      if (ans.stopped) {
        report.stopped = ans.reason;
        break;
      }
      if (!ans.ok) {
        if (ans.refused || (ans.error && ans.error.status === 500)) {
          entry.attempts = (entry.attempts || 0) + (ans.attempts || 1);
          entry.lastTriedAt = new Date(clock()).toISOString();
          entry.reason = ans.refused ? ans.reason : reasonFor500(ans.error);
          saveQuarantine(ctx, qState);
          continue;
        }
        fatal('server', ((ans.error && ans.error.message) || 'image embedding server failed') + START_HINT);
        break;
      }
      let vec;
      try {
        vec = oneEmbedding(ans.res, store ? store.dims : 0);
      } catch (e) {
        if (e && e.serverFault) {
          fatal('server', ((e && e.message) || 'image embedding server failed') + START_HINT);
          break;
        }
        entry.attempts = (entry.attempts || 0) + (ans.attempts || 1);
        entry.lastTriedAt = new Date(clock()).toISOString();
        entry.reason = sanitizeReason('bad-vector: ' + ((e && e.message) || 'invalid'));
        saveQuarantine(ctx, qState);
        continue;
      }
      settle();
      ensureStoreForVec(vec);
      if (!store.hashes.has(img.hash)) {
        try {
          appendVector(store, img.hash, img.ext, vec, new Date().toISOString(), opts.onBeforeLine);
        } catch (e) {
          fatal(
            'write',
            'could not write the image vector: ' +
              ((e && e.message) || 'write error') +
              '; the partial row was rolled back and the image stays pending.',
          );
          break;
        }
        report.embedded++;
      }
      delete qState.quarantined[img.hash];
      delete qState.strikes[img.hash];
      saveQuarantine(ctx, qState);
      await applyDutyRest(qWorkMs);
    }
  }

  const aside = badStreak.length + httpStreak.length;
  if (!report.stopped && report.embedded > 0) settle();
  else if (aside && !report.error && !report.message)
    report.message =
      'the server turned down ' + aside + ' image(s) without a good answer after them; they stay pending';

  report.quarantined = countActiveQuarantined(qState, storedSet, store ? store.hashes : new Set(), allRefused);
  report.waiting = Math.max(0, pending.length - normalEmbedded - normalRefused - normalSkipped - newlyQuarantined);
  report.finishedAt = new Date().toISOString();
  report.secondsPerImage = report.embedded > 0 ? Math.round(report.workMs / report.embedded / 10) / 100 : null;
  saveLastRun(ctx, report);
  guard.remove();
  return report;
}

// ---- search --------------------------------------------------------------------------------
async function embedQuery(ctx, opts, query) {
  const post = opts.post || postJson;
  const ans = await requestWithRetries(
    post,
    opts.url,
    { model: opts.model, input: [String(query)], instruction: SEARCH_INSTRUCTION },
    { retries: opts.retries, timeoutMs: opts.timeoutMs, sleep: opts.sleep, isStopped: opts.isStopped },
  );
  if (!ans.ok) {
    const e = new Error(
      ans.stopped
        ? 'image search stopped before the query was embedded (' + ans.reason + ')'
        : ans.refused
          ? 'image embedding server rejected the query (' + ans.reason + ')'
          : 'image embedding server failed: ' + ((ans.error && ans.error.message) || 'unknown'),
    );
    e.code = 'EIMAGESERVER';
    throw e;
  }
  return oneEmbedding(ans.res, opts.dims);
}

function matchesSince(conv, sinceMs) {
  if (!sinceMs) return true;
  const t = Date.parse(conv.updatedAt || '');
  return Number.isFinite(t) && t >= sinceMs;
}

function matchesAccount(conv, account) {
  if (!account) return true;
  return String(conv.account || '').toLowerCase() === String(account).toLowerCase();
}

function matchesApps(conv, apps) {
  if (!apps || !apps.length) return true;
  return apps.indexOf(conv.app) !== -1;
}

async function search(ctx, query, opts) {
  opts = opts || {};
  const url = urlOf(ctx, opts);
  const model = modelOf(ctx, opts);
  validateUrl(url); // before reading refs or the store
  const q = String(query == null ? '' : query).trim();
  if (!q) return { ok: false, reason: 'empty-query', hits: [] };
  const spaces = listSpaces(ctx);
  const space = spaces.find((s) => s.model === model) || null;
  if (!space || !space.rows) return { ok: false, reason: 'no-image-vectors', hits: [], stored: status(ctx).stored };
  const store = openStore(ctx, space); // read-only: a search repairs nothing and writes nothing
  const refs = ensureRefs(ctx);
  const meta = readMeta(ctx);
  const allowIds = Array.isArray(opts.ids) ? new Set(opts.ids) : null;
  const vec = await embedQuery(ctx, Object.assign({}, opts, { url: url, model: model, dims: space.dims }), q);
  const all = readVectors(store);
  const scored = [];
  for (let i = 0; i < store.rows.length && i * store.dims < all.length; i++) {
    let dot = 0;
    for (let d = 0; d < store.dims; d++) dot += all[i * store.dims + d] * vec[d];
    scored.push({ hash: store.rows[i].hash, ext: store.rows[i].ext, score: dot });
  }
  scored.sort((a, b) => b.score - a.score);
  const limit = opts.limit > 0 ? opts.limit : 10;
  const hits = [];
  let unmatched = 0;
  let filtered = 0;
  const seen = new Set();
  for (const row of scored) {
    if (hits.length >= limit) break;
    if (seen.has(row.hash)) continue;
    seen.add(row.hash);
    const named = refs.byImage[row.hash] || [];
    if (!named.length) {
      unmatched++;
      continue;
    }
    const conversations = [];
    for (const ref of named) {
      if (allowIds && !allowIds.has(ref.id)) continue;
      const conv = meta && meta.sources ? meta.sources[ref.id] : null;
      if (!conv) continue;
      if (!matchesSince(conv, opts.sinceMs) || !matchesAccount(conv, opts.account) || !matchesApps(conv, opts.apps))
        continue;
      if (conversations.some((c) => c.id === ref.id && c.chunk === ref.chunk)) continue;
      conversations.push({
        id: ref.id,
        app: conv.app || null,
        title: _convmask.maskConvOutput(conv.title || '').text,
        updatedAt: conv.updatedAt || null,
        account: conv.account || null,
        chunk: ref.chunk,
      });
    }
    if (!conversations.length) {
      filtered++;
      continue;
    }
    const file = path.join(_images.storeDir(ctx.configDir), row.hash + '.' + row.ext);
    let dim = null;
    try {
      dim = _images.dimensions(fs.readFileSync(file));
    } catch {
      /* keep the hit, size unknown */
    }
    hits.push({
      hash: row.hash,
      short: row.hash.slice(0, 16),
      ext: row.ext,
      path: file,
      pixels: dim ? { w: dim.w, h: dim.h } : null,
      score: row.score,
      conversations: conversations.slice(0, 5),
      more: Math.max(0, conversations.length - 5),
    });
  }
  return {
    ok: true,
    mode: 'images',
    space: space.hash,
    model: space.model,
    dims: space.dims,
    scored: scored.length,
    hits: hits,
    unmatched: unmatched,
    filtered: filtered,
    stored: status(ctx).stored,
  };
}

export {
  DEFAULT_URL,
  DEFAULT_MODEL,
  SEARCH_INSTRUCTION,
  DUTY_DEFAULT,
  run,
  search,
  status,
  buildRefs,
  ensureRefs,
  listSpaces,
  resolveSpace,
  spaceHash,
  spaceDir,
  rootDir,
  refsPath,
  quarantinePath,
  validateUrl,
};
