// I2 (opt-in): an EMBEDDING seam for true semantic recall. keyflip bundles NO model — it
// calls a user-run embedding endpoint (Ollama by default: POST /api/embed, or
// KEYFLIP_EMBED_URL) so zero-dep holds and nothing leaves the machine unless the user set up
// a hosted one. Used only by `recall --semantic`. Injectable poster for tests.
import http from 'http';
import https from 'https';

const DEFAULT_URL = 'http://localhost:11434/api/embed';
const DEFAULT_MODEL = 'bge-m3';

// How long one request may take. It follows the number of texts: with the GPU shared, 128 chunks took 17-47 s on a
// local server that needs under 3 s for 8 (FAB-4924), so one fixed limit is wrong for either.
const LIMIT_MIN_MS = 30 * 1000;
const LIMIT_PER_TEXT_MS = 1000;
const LIMIT_MAX_MS = 5 * 60 * 1000;
const TRIES = 3;
const TRY_PAUSE_MS = 1500;

function defaultUrl() {
  return process.env.KEYFLIP_EMBED_URL || DEFAULT_URL;
}
function defaultModel() {
  return process.env.KEYFLIP_EMBED_MODEL || DEFAULT_MODEL;
}

function requestLimitMs(count) {
  return Math.min(LIMIT_MAX_MS, Math.max(LIMIT_MIN_MS, count * LIMIT_PER_TEXT_MS));
}

function postJson(url, body, timeoutMs) {
  return new Promise(function (resolve, reject) {
    let u;
    try {
      u = new URL(url);
    } catch (e) {
      return reject(new Error('bad embed URL: ' + url));
    }
    const lib = u.protocol === 'https:' ? https : http;
    const payload = JSON.stringify(body);
    const req = lib.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + (u.search || ''),
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
        timeout: timeoutMs || LIMIT_MIN_MS,
      },
      function (res) {
        let b = '';
        res.on('data', function (d) {
          b += d;
          if (b.length > 64 * 1024 * 1024) req.destroy(new Error('embed response too large'));
        });
        res.on('end', function () {
          if (res.statusCode >= 300) {
            let hint = '';
            if (res.statusCode === 404 && body && body.model) {
              hint = ' (model "' + body.model + '" not found — try `ollama pull ' + body.model + '`)';
            }
            const err = new Error('embed endpoint returned http ' + res.statusCode + hint);
            err.status = res.statusCode;
            return reject(err);
          }
          try {
            resolve(JSON.parse(b));
          } catch (e) {
            reject(new Error('embed endpoint returned invalid JSON'));
          }
        });
      },
    );
    let timedOut = false;
    req.on('timeout', function () {
      timedOut = true;
      req.destroy(new Error('embed endpoint timed out'));
    });
    req.on('error', function (e) {
      const err = new Error(
        'embed endpoint unreachable (' + ((e && e.message) || 'error') + ') — is Ollama running? try `ollama serve`',
      );
      err.timedOut = timedOut;
      reject(err);
    });
    req.end(payload);
  });
}

// Half a surrogate pair (a cut emoji, or one the source already had) is no text to a tokenizer: the server answers
// HTTP 500 for the whole batch. U+FFFD takes its place in what is sent; the caller's own text stays as it is.
function wellFormed(text) {
  return typeof text === 'string' ? text.toWellFormed() : text;
}

// Embed an array of strings -> array of vectors. Handles Ollama's {embeddings:[[...]]} and the
// OpenAI-style {data:[{embedding}]}. Throws on an unreachable/odd endpoint.
async function embed(texts, opts) {
  opts = opts || {};
  const url = opts.url || defaultUrl();
  const model = opts.model || defaultModel();
  const post = opts.post || postJson;
  const body = { model: model, input: texts.map(wellFormed) };
  if (typeof opts.dimensions === 'number' && opts.dimensions > 0) body.dimensions = opts.dimensions;
  if (typeof opts.instruction === 'string' && opts.instruction.length > 0) body.instruction = opts.instruction;
  const res = await post(url, body, opts.timeoutMs || requestLimitMs(texts.length));
  if (res && Array.isArray(res.embeddings)) return res.embeddings;
  if (res && Array.isArray(res.data)) {
    // OpenAI-style: entries are NOT guaranteed to be in request order — each carries an
    // `index`. Scatter by index so vectors align with their input text.
    const out = [];
    res.data.forEach(function (d, i) {
      out[d && typeof d.index === 'number' ? d.index : i] = d && d.embedding;
    });
    return out;
  }
  if (res && Array.isArray(res.embedding)) return [res.embedding]; // single-vector shape
  throw new Error('unexpected embedding response shape');
}

// What a failed request says about the endpoint: 'timeout', 'http 503', 'unreachable' or 'error'. No text and no
// address, so it can go into the status and the ledger.
function failureKind(e) {
  const msg = String((e && e.message) || e || '');
  if ((e && (e.timedOut || e.code === 'ETIMEDOUT')) || /timed out|timeout|ETIMEDOUT/i.test(msg)) return 'timeout';
  const status = (e && e.status) || (/\bhttp (\d{3})\b/i.exec(msg) || [])[1];
  if (status) return 'http ' + status;
  return /unreachable|ECONN|EPIPE|socket hang up|refused/i.test(msg) ? 'unreachable' : 'error';
}

// Embed the first of `texts`, as many as one request may carry now (`size.max`). A flaky local endpoint (a busy
// model, a server that restarts and answers 503 meanwhile) costs a retry; three failures in a row are thrown. A
// request that timed out was too big for the endpoint as it is now, so the next one carries half as many texts, and
// `size` keeps that for the caller's further requests. -> { count, vectors }: the answer for texts[0..count)
async function embedSome(texts, opts, size, hooks) {
  for (let attempt = 1; ; attempt++) {
    if (hooks.beforeTry) hooks.beforeTry();
    const batch = texts.slice(0, size.max);
    try {
      return { count: batch.length, vectors: await embed(batch, opts) };
    } catch (e) {
      if (failureKind(e) === 'timeout') size.max = Math.max(1, Math.ceil(batch.length / 2));
      if (attempt >= TRIES) throw e;
      await hooks.sleep(TRY_PAUSE_MS * attempt);
    }
  }
}

function cosine(a, b) {
  if (!a || !b) return 0;
  // Different dimensions ⇒ vectors from different embedding spaces (e.g. a stale cached
  // vector vs a new-model query). Refuse rather than silently truncate to a garbage score.
  if (a.length !== b.length) return 0;
  let dot = 0,
    na = 0,
    nb = 0;
  const n = a.length;
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

export {
  DEFAULT_URL,
  DEFAULT_MODEL,
  embed,
  embedSome,
  failureKind,
  requestLimitMs,
  cosine,
  defaultUrl,
  defaultModel,
  wellFormed,
};
