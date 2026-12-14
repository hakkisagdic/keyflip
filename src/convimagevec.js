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
import path from 'path';
import crypto from 'crypto';
import http from 'http';
import https from 'https';
import * as _config from './config.js';
import * as _images from './convimages.js';
import * as _fsutil from './fsutil.js';
import { pidAlive } from './pid.js';

const ROOT = 'image-vectors';
const DEFAULT_URL = 'http://127.0.0.1:11435/api/embed';
const DEFAULT_MODEL = 'Qwen/Qwen3-VL-Embedding-8B';
const SEARCH_INSTRUCTION =
  'Given a search query, retrieve the screenshots and images from past conversations that show it.';
const TIMEOUT_MS = 120 * 1000;
const DUTY_DEFAULT = 25;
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
function isLoopback(url) {
  try {
    const h = new URL(url).hostname;
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]' || h.endsWith('.localhost');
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
  if (!isLoopback(url))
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

// Open (and quietly repair) one space. The shorter side wins: a half-written line is cut, and a
// vector that has no line after it is cut too, so every row keeps its own vector.
function openStore(ctx, space) {
  const dir = ensureDir(space.dir);
  const rowsFile = path.join(dir, 'rows.jsonl');
  const vecFile = path.join(dir, 'vectors.f32');
  const spaceFile = path.join(dir, 'space.json');
  if (!readJson(spaceFile)) {
    _fsutil.atomicWrite(
      spaceFile,
      JSON.stringify({ model: space.model, dims: space.dims, at: new Date().toISOString() }),
      0o600,
    );
  }
  const info = readRows(rowsFile);
  truncateTo(rowsFile, info.validBytes);
  const rowBytes = space.dims * 4;
  let vecBytes = 0;
  try {
    vecBytes = fs.statSync(vecFile).size;
  } catch {
    /* absent */
  }
  let vecRows = Math.floor(vecBytes / rowBytes);
  if (vecRows > info.rows.length) {
    truncateTo(vecFile, info.rows.length * rowBytes);
    vecRows = info.rows.length;
  }
  let rows = info.rows;
  if (rows.length > vecRows) {
    truncateTo(rowsFile, vecRows > 0 ? info.ends[vecRows - 1] : 0);
    rows = rows.slice(0, vecRows);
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
  const fd = fs.openSync(file, 'a', 0o600);
  try {
    fs.writeSync(fd, line);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Vector first (fsynced), then its line. The order is what makes a crash repairable.
function appendVector(store, hash, ext, vec, at) {
  const buf = Buffer.alloc(store.dims * 4);
  for (let i = 0; i < store.dims; i++) buf.writeFloatLE(vec[i], i * 4);
  const vfd = fs.openSync(store.vecFile, 'a', 0o600);
  try {
    fs.writeSync(vfd, buf);
    fs.fsyncSync(vfd);
  } finally {
    fs.closeSync(vfd);
  }
  const line = JSON.stringify({ n: store.rows.length, hash: hash, ext: ext, at: at }) + '\n';
  appendLine(store.rowsFile, line);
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
  const n = Math.floor(buf.length / (store.dims * 4));
  const out = new Float32Array(n * store.dims);
  for (let i = 0; i < n; i++) {
    for (let d = 0; d < store.dims; d++) out[i * store.dims + d] = buf.readFloatLE((i * store.dims + d) * 4);
  }
  return out;
}

// ---- the run lock --------------------------------------------------------------------------
function acquireLock(ctx) {
  ensureDir(rootDir(ctx));
  const file = lockPath(ctx);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return {
        ok: true,
        release: function () {
          try {
            const cur = readJson(file);
            if (cur && cur.pid === process.pid) fs.rmSync(file, { force: true });
          } catch {
            /* best effort */
          }
        },
      };
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      const cur = readJson(file);
      if (cur && Number.isInteger(cur.pid) && pidAlive(cur.pid)) return { ok: false, pid: cur.pid };
      try {
        fs.rmSync(file, { force: true });
      } catch {
        /* raced */
      }
    }
  }
  return { ok: false, pid: null };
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
    const payload = JSON.stringify(body);
    const req = lib.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || undefined,
        path: (u.pathname || '/') + (u.search || ''),
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
        timeout: timeoutMs || TIMEOUT_MS,
      },
      function (res) {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', function (d) {
          text += d;
          if (text.length > 64 * 1024 * 1024)
            req.destroy(Object.assign(new Error('response too large'), { timeout: false }));
        });
        res.on('end', function () {
          if (res.statusCode >= 300) {
            const err = new Error('image embedding endpoint returned HTTP ' + res.statusCode);
            err.status = res.statusCode;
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
    req.on('error', function (e) {
      if (e && (e.status || e.timeout)) return reject(e);
      const err = new Error('image embedding endpoint unreachable (' + ((e && e.message) || 'network error') + ')');
      err.code = e && e.code;
      reject(err);
    });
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

function unitOf(list, dims) {
  if (!Array.isArray(list) || !list.length)
    throw Object.assign(new Error('answer held no embedding'), { refuse: true });
  if (dims && list.length !== dims)
    throw Object.assign(new Error('embedding has ' + list.length + ' dimensions, the store has ' + dims), {
      refuse: true,
    });
  const out = new Array(list.length);
  let norm = 0;
  for (let i = 0; i < list.length; i++) {
    const n = Number(list[i]);
    if (!Number.isFinite(n)) throw Object.assign(new Error('embedding held a non-number'), { refuse: true });
    out[i] = n;
    norm += n * n;
  }
  if (!(norm > 0)) throw Object.assign(new Error('embedding is all zeros'), { refuse: true });
  const s = Math.sqrt(norm);
  for (let i = 0; i < out.length; i++) out[i] = out[i] / s;
  return out;
}

function oneEmbedding(res, dims) {
  if (!res || !Array.isArray(res.embeddings) || res.embeddings.length !== 1)
    throw Object.assign(new Error('answer did not hold exactly one embedding'), { refuse: true });
  return unitOf(res.embeddings[0], dims);
}

async function requestWithRetries(post, url, body, opts) {
  const tries = opts.retries == null ? 3 : Math.max(1, opts.retries);
  let last = null;
  for (let i = 0; i < tries; i++) {
    try {
      return { ok: true, res: await post(url, body, opts.timeoutMs || TIMEOUT_MS) };
    } catch (e) {
      last = e;
      if (e && (e.status === 400 || e.status === 413))
        return { ok: false, refused: true, reason: 'server-rejected (' + e.status + ')' };
      if (!isRetryable(e)) return { ok: false, fatal: true, error: e };
      if (i + 1 < tries && !(opts.isStopped && opts.isStopped())) await (opts.sleep || sleep)(1500 * (i + 1));
    }
  }
  return { ok: false, fatal: true, error: last };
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

function loadRefs(ctx) {
  const r = readJson(refsPath(ctx));
  if (!r || r.version !== 1 || typeof r.sources !== 'object' || typeof r.bySource !== 'object') return null;
  return r;
}

// Rebuild the image -> conversation map from the chunk files. A source whose signature did not
// move is reused as it was, so a search reads only the conversations the index changed.
function buildRefs(ctx) {
  const meta = readMeta(ctx);
  const root = ensureDir(rootDir(ctx));
  const prev = loadRefs(ctx);
  const next = {
    version: 1,
    builtAt: new Date().toISOString(),
    indexSig: (meta && (meta.builtAt || meta.updatedAt || meta.hash)) || null,
    sources: {},
    bySource: {},
    byImage: {},
    conv: {},
  };
  if (!meta) {
    _fsutil.atomicWrite(path.join(root, 'refs.json'), JSON.stringify(next), 0o600);
    return next;
  }
  for (const id of Object.keys(meta.sources)) {
    const s = meta.sources[id] || {};
    const sig = sourceSig(s);
    next.sources[id] = sig;
    next.conv[id] = {
      id: id,
      app: s.app || null,
      surface: s.surface || null,
      title: s.title || '',
      updatedAt: s.updatedAt || null,
      account: s.account || null,
      accountConfidence: s.accountConfidence || null,
    };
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

// ---- status --------------------------------------------------------------------------------
function lastRun(ctx) {
  const r = readJson(lastRunPath(ctx));
  if (!r || !r.at) return null;
  return r;
}

function status(ctx) {
  const imageDir = _images.storeDir(ctx.configDir);
  const stored = _images.storeList(imageDir);
  const spaces = listSpaces(ctx);
  const primary = spaces[0] || null;
  const embedded = primary ? primary.rows : 0;
  const refusedSet = new Set(primary ? readRefused(path.join(primary.dir, 'refused.jsonl')) : []);
  for (const h of globalRefused(ctx)) refusedSet.add(h);
  const refused = refusedSet.size;
  let bytes = 0;
  for (const s of stored) bytes += s.bytes || 0;
  for (const sp of spaces) bytes += sp.bytes || 0;
  const waiting = Math.max(0, stored.length - embedded - refused);
  return {
    exists: !!readMeta(ctx),
    stored: stored.length,
    embedded: embedded,
    refused: refused,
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
  _fsutil.atomicWrite(
    lastRunPath(ctx),
    JSON.stringify({
      at: report.finishedAt,
      secondsPerImage: report.secondsPerImage == null ? null : report.secondsPerImage,
      embedded: report.embedded,
      refused: report.refused,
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
    return { ok: true, busy: true, busyPid: gate.pid, embedded: 0, refused: 0, requests: 0, stored: 0, waiting: 0 };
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
  let space = resolveSpace(ctx, opts.model, 0);
  let store = space ? openStore(ctx, space) : null;

  const globalRef = globalRefused(ctx);
  const pending = [];
  for (const img of stored) {
    if (store && store.hashes.has(img.hash)) continue;
    if (!opts.retryRefused && (globalRef.has(img.hash) || (store && store.refused.has(img.hash)))) continue;
    pending.push(img);
  }
  const limit = opts.maxImages > 0 ? opts.maxImages : pending.length;
  const work = pending.slice(0, limit);

  const report = {
    ok: true,
    busy: false,
    startedAt: startedAt,
    stored: stored.length,
    waiting: pending.length,
    embedded: 0,
    refused: 0,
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

  function recordRefusal(hash, reason) {
    report.refused++;
    if (store) appendRefused(store, hash, reason, new Date().toISOString());
    else appendGlobalRefused(ctx, hash, reason, new Date().toISOString());
  }

  if (!work.length) {
    report.finishedAt = new Date().toISOString();
    report.secondsPerImage = null;
    report.message = stored.length ? 'every stored image is already embedded' : 'the image store is empty';
    saveLastRun(ctx, report);
    guard.remove();
    return report;
  }

  function stopReason() {
    if (guard.signalled) return 'signal';
    if (opts.pauseCheck && opts.pauseCheck()) return 'pause';
    for (const f of holdFiles) {
      try {
        if (fs.existsSync(f)) return 'hold-file ' + f;
      } catch {
        /* ignore */
      }
    }
    if (opts.isStopped && opts.isStopped()) return 'stop';
    if (maxRunMs && clock() - startedAt >= maxRunMs) return 'max-run';
    return null;
  }

  for (const img of work) {
    const why = stopReason();
    if (why) {
      report.stopped = why;
      break;
    }
    let buf;
    try {
      buf = readFile(img.file);
    } catch (e) {
      recordRefusal(img.hash, 'unreadable (' + ((e && e.code) || 'read error') + ')');
      continue;
    }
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
        isStopped: function () {
          return !!stopReason();
        },
      },
    );
    const workMs = Math.max(0, clock() - t0);
    report.workMs += workMs;
    if (!ans.ok) {
      if (ans.refused) {
        recordRefusal(img.hash, ans.reason);
        continue;
      }
      report.ok = false;
      report.reason = 'server';
      report.error =
        ((ans.error && ans.error.message) || 'image embedding server failed') +
        '. Start the Qwen3-VL server with: python3 contrib/qwen3-vl/server.py (or set conv.imageEmbedUrl to its loopback address).';
      report.stopped = 'error';
      break;
    }
    let vec;
    try {
      vec = oneEmbedding(ans.res, store ? store.dims : 0);
    } catch (e) {
      recordRefusal(img.hash, 'bad-vector: ' + ((e && e.message) || 'invalid'));
      continue;
    }
    if (!store) {
      space = resolveSpace(ctx, opts.model, vec.length);
      store = openStore(ctx, space);
      report.space = store.dir;
      report.dims = store.dims;
      if (store.hashes.has(img.hash)) continue;
    }
    appendVector(store, img.hash, img.ext, vec, new Date().toISOString());
    report.embedded++;
    const rest = Math.round((workMs * (100 - duty)) / duty);
    report.restMs += rest;
    if (rest > 0 && !stopReason()) await sleeper(rest);
  }

  report.waiting = Math.max(0, report.waiting - report.embedded - report.refused);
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
      ans.refused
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
  const store = openStore(ctx, space);
  const refs = ensureRefs(ctx);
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
      const conv = refs.conv[ref.id];
      if (!conv) continue;
      if (!matchesSince(conv, opts.sinceMs) || !matchesAccount(conv, opts.account) || !matchesApps(conv, opts.apps))
        continue;
      if (conversations.some((c) => c.id === ref.id && c.chunk === ref.chunk)) continue;
      conversations.push({
        id: ref.id,
        app: conv.app || null,
        title: conv.title || '',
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
  validateUrl,
  isLoopback,
};
