// VIRTUAL KEYS for the failover proxy (FAB-3370): `vk_...` keys to hand to a tool or an agent in place of the
// real provider key, each with an optional spend cap (USD or TRY), a requests-per-minute limit and a temporary
// boost that ends by itself. `keyflip budget key create|list|revoke|boost`; proxy.js enforces them.
//
//   <configDir>/virtual-keys.json    the keys: a SHA-256 of each, never the key. It is shown once, by create.
//   <configDir>/vkey-spend.jsonl     what each key spent, one line per answer. A file of its own, because the
//                                    proxy writes it while the CLI may be rewriting the first one, and because
//                                    `keyflip reset --soft` clears the proxy's statistics but not a budget.
//
// Spend is counted in USD at list price. A TRY amount is converted with `proxy.usdTryRate`, which the user
// sets; keyflip never fetches a rate. Without one a TRY cap refuses requests, it does not lapse.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import * as config from './config.js';
import * as proxybody from './proxybody.js';
import { plainPath } from './proxytranslate.js';
import { atomicWrite, readJsonForWrite } from './fsutil.js';

const PREFIX = 'vk_';
const KEY_RE = /^vk_[A-Za-z0-9_-]{8,200}$/;
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/;
const MINUTE_MS = 60 * 1000;
const MAX_BOOST_MINUTES = 31 * 24 * 60;
const MAX_AMOUNT = 1e9;

function keysPath(ctx) {
  return path.join(ctx.configDir, 'virtual-keys.json');
}
function spendPath(ctx) {
  return path.join(ctx.configDir, 'vkey-spend.jsonl');
}
function hashOf(secret) {
  return crypto.createHash('sha256').update(String(secret)).digest('hex');
}

// ---- money --------------------------------------------------------------------

// The user's own USD/TRY rate, or null when none is set.
function rateOf(ctx) {
  const r = config.get(ctx, 'proxy.usdTryRate');
  return typeof r === 'number' && r > 0 ? r : null;
}

function isMoney(m) {
  return (
    !!m &&
    typeof m === 'object' &&
    (m.currency === 'USD' || m.currency === 'TRY') &&
    typeof m.amount === 'number' &&
    isFinite(m.amount) &&
    m.amount > 0 &&
    m.amount <= MAX_AMOUNT
  );
}

function toUsd(money, rate) {
  if (money.currency === 'USD') return money.amount;
  return rate ? money.amount / rate : null;
}

// { usd } or { try } from a caller -> money, or null when neither was given.
function moneyFrom(ctx, given) {
  if (given.usd !== undefined && given.try !== undefined) throw new Error('give the amount in USD or in TRY, not both');
  if (given.usd === undefined && given.try === undefined) return null;
  const money =
    given.usd !== undefined ? { amount: given.usd, currency: 'USD' } : { amount: given.try, currency: 'TRY' };
  if (!isMoney(money)) throw new Error('the amount must be a number greater than 0');
  if (money.currency === 'TRY' && !rateOf(ctx))
    throw new Error('a TRY amount needs your exchange rate first: keyflip config set proxy.usdTryRate <TRY for 1 USD>');
  return money;
}

// ---- the keys file ------------------------------------------------------------

// Throws on a file that exists and cannot be read or is not a key list: an unreadable budget must refuse,
// and a rewrite must never replace it with an empty one.
function load(ctx) {
  const parsed = readJsonForWrite(keysPath(ctx));
  if (parsed == null || (!Array.isArray(parsed) && typeof parsed === 'object' && !Object.keys(parsed).length))
    return [];
  if (!Array.isArray(parsed.keys)) throw new Error('virtual-keys.json holds no key list');
  return parsed.keys.filter(function (k) {
    return k && typeof k === 'object' && typeof k.id === 'string' && /^[0-9a-f]{64}$/.test(String(k.hash));
  });
}

function save(ctx, keys) {
  atomicWrite(keysPath(ctx), JSON.stringify({ version: 1, keys: keys }, null, 2), 0o600);
}

function nowMsOf(ctx, opts) {
  if (opts && typeof opts.nowMs === 'number') return opts.nowMs;
  return Date.parse(ctx.now());
}

function live(keys) {
  return keys.filter(function (k) {
    return !k.revokedAt;
  });
}

function pick(keys, who) {
  const w = String(who == null ? '' : who).trim();
  if (w.indexOf(PREFIX) === 0) throw new Error('name the key by its id or label, not by the key itself');
  const hit = live(keys).find(function (k) {
    return k.id === w || k.label === w;
  });
  if (!hit) throw new Error("no active virtual key '" + w + "' (see: keyflip budget key list)");
  return hit;
}

function create(ctx, opts) {
  opts = opts || {};
  const label = String(opts.label == null ? '' : opts.label).trim();
  if (!LABEL_RE.test(label)) throw new Error('a label is 1-40 letters, digits, spaces, dots, dashes or underscores');
  if (label.indexOf(PREFIX) === 0) throw new Error('a label cannot start with vk_');
  const cap = moneyFrom(ctx, opts);
  let rpm = null;
  if (opts.rpm !== undefined) {
    if (!Number.isInteger(opts.rpm) || opts.rpm < 1 || opts.rpm > 100000)
      throw new Error('--rpm must be a whole number of requests per minute, at least 1');
    rpm = opts.rpm;
  }
  const keys = load(ctx);
  if (
    live(keys).some(function (k) {
      return k.label === label;
    })
  )
    throw new Error("an active virtual key is already called '" + label + "'");
  const secret = PREFIX + crypto.randomBytes(32).toString('base64url');
  const rec = {
    id: 'k' + crypto.randomBytes(5).toString('hex'),
    label: label,
    hash: hashOf(secret),
    cap: cap,
    rpm: rpm,
    boost: null,
    createdAt: ctx.now(),
    revokedAt: null,
  };
  save(ctx, keys.concat([rec]));
  return { secret: secret, key: view(ctx, rec, nowMsOf(ctx, opts)) };
}

function revoke(ctx, who) {
  const keys = load(ctx);
  const rec = pick(keys, who);
  rec.revokedAt = ctx.now();
  save(ctx, keys);
  return view(ctx, rec, nowMsOf(ctx));
}

// Raise a cap for a while. The end time is part of the boost; there is no open-ended one.
function boost(ctx, who, opts) {
  opts = opts || {};
  const keys = load(ctx);
  const rec = pick(keys, who);
  if (!rec.cap) throw new Error("'" + rec.label + "' has no spend cap to raise");
  const extra = moneyFrom(ctx, opts);
  if (!extra) throw new Error('say how much: --usd N or --try N');
  if (typeof opts.minutes !== 'number' || !(opts.minutes > 0) || opts.minutes > MAX_BOOST_MINUTES)
    throw new Error('say for how long: --minutes N or --hours N (at most 31 days)');
  const nowMs = nowMsOf(ctx, opts);
  rec.boost = Object.assign({}, extra, { until: new Date(nowMs + opts.minutes * MINUTE_MS).toISOString() });
  save(ctx, keys);
  return view(ctx, rec, nowMs);
}

// ---- spend --------------------------------------------------------------------

// Totals per file, read forward from where the last read stopped: a long-running proxy asks before every
// request, and a second proxy's lines have to count too. A file that got shorter is read again from the start.
const totals = new Map(); // file -> { offset, rest, byKey, unsaved }

function spendState(file) {
  if (!totals.has(file))
    totals.set(file, { offset: 0, rest: '', byKey: Object.create(null), unsaved: Object.create(null) });
  return totals.get(file);
}

function readSpend(ctx) {
  const file = spendPath(ctx);
  const st = spendState(file);
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (size < st.offset) Object.assign(st, { offset: 0, rest: '', byKey: Object.create(null) });
  if (size > st.offset) {
    const buf = Buffer.alloc(size - st.offset);
    const fd = fs.openSync(file, 'r');
    let got;
    try {
      got = fs.readSync(fd, buf, 0, buf.length, st.offset);
    } finally {
      fs.closeSync(fd);
    }
    st.offset += got;
    const lines = (st.rest + buf.toString('utf8', 0, got)).split('\n');
    st.rest = lines.pop() || '';
    lines.forEach(function (l) {
      let row = null;
      try {
        row = JSON.parse(l);
      } catch {
        return;
      }
      if (row && typeof row.key === 'string' && typeof row.usd === 'number' && row.usd > 0)
        st.byKey[row.key] = (st.byKey[row.key] || 0) + row.usd;
    });
  }
  return st;
}

function spentUsd(ctx, id) {
  const st = readSpend(ctx);
  return (st.byKey[id] || 0) + (st.unsaved[id] || 0);
}

function recordSpend(ctx, id, row) {
  if (!(row.usd > 0)) return;
  const line = { at: ctx.now(), key: id, usd: row.usd, model: row.model || null };
  if (row.estimated) line.estimated = true;
  try {
    fs.appendFileSync(spendPath(ctx), JSON.stringify(line) + '\n', { mode: 0o600 });
  } catch {
    // A full disk must not turn a cap off: this process remembers what it could not write.
    const st = spendState(spendPath(ctx));
    st.unsaved[id] = (st.unsaved[id] || 0) + row.usd;
  }
}

// ---- what a key may spend now ---------------------------------------------------

// { capUsd, boosted } ; capUsd null = no cap, NaN = a TRY amount without a rate.
function limitOf(rec, rate, nowMs) {
  if (rec.cap == null) return { capUsd: null, boosted: false };
  if (!isMoney(rec.cap)) return { capUsd: NaN, boosted: false };
  let cap = toUsd(rec.cap, rate);
  const b = rec.boost;
  const boosted = isMoney(b) && nowMs < Date.parse(b.until);
  if (boosted && cap !== null) {
    const extra = toUsd(b, rate);
    cap = extra === null ? null : cap + extra;
  }
  return { capUsd: cap === null ? NaN : cap, boosted: boosted };
}

// A key without its hash, for the CLI, MCP and headers.
function view(ctx, rec, nowMs) {
  const rate = rateOf(ctx);
  const limit = limitOf(rec, rate, nowMs);
  const spent = spentUsd(ctx, rec.id);
  const known = limit.capUsd !== null && !isNaN(limit.capUsd);
  let status = 'active';
  if (rec.revokedAt) status = 'revoked';
  else if (limit.capUsd !== null && !known) status = 'no exchange rate';
  else if (known && spent >= limit.capUsd) status = 'cap reached';
  return {
    id: rec.id,
    label: rec.label,
    status: status,
    cap: rec.cap || null,
    capUsd: known ? limit.capUsd : null,
    boost: limit.boosted ? rec.boost : null,
    rpm: rec.rpm || null,
    spentUsd: spent,
    spentTry: rate ? spent * rate : null,
    leftUsd: known ? Math.max(0, limit.capUsd - spent) : null,
    createdAt: rec.createdAt,
    revokedAt: rec.revokedAt || null,
  };
}

function list(ctx, opts) {
  const nowMs = nowMsOf(ctx, opts);
  return load(ctx).map(function (k) {
    return view(ctx, k, nowMs);
  });
}

// ---- what a request may cost, before it is sent ----------------------------------

// The calls whose answer says what they cost, with the fields that limit their output. Some clients leave /v1
// out because the provider's base URL has it.
const SPENDING_PATH = /^(?:\/v1)?\/(messages|chat\/completions|responses)$/;
const COUNT_PATH = /^(?:\/v1)?\/messages\/count_tokens$/;
const MODELS_PATH = /^(?:\/v1)?\/models(?:\/.+)?$/;
const LIMIT_FIELDS = {
  messages: ['max_tokens'],
  'chat/completions': ['max_completion_tokens', 'max_tokens'],
  responses: ['max_output_tokens'],
};
const DEFAULT_OUTPUT_TOKENS = 32000; // reserved for a request that names no limit of its own
const IMAGE_TOKENS = 1600; // about one full-size image; its base64 text says nothing about its price
const WINDOW_TOKENS = 1e6; // the largest context window: what a request can hold when its size cannot be seen

// About four characters a token in plain English and code, but about one in Chinese, Japanese or emoji.
function textTokens(s) {
  let wide = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 127) wide++;
  return (s.length - wide) / 4 + wide;
}

// The blocks a model reads as content, tool results and nested documents included. Only there is an image an
// image: the same object inside a tool's input or schema is text to the model.
function contentBlocks(body) {
  const found = [];
  const left = [body.messages, body.input];
  while (left.length) {
    const v = left.pop();
    if (Array.isArray(v)) v.forEach((item) => left.push(item));
    else if (v && typeof v === 'object') {
      found.push(v);
      left.push(v.content, v.output, v.source && v.source.content);
    }
  }
  return found;
}

// What the text of one block does not say about its price:
//   { image: true, text }   an image; `text` is its base64 inside the body, '' when it is sent by link
//   { packed: text }        a PDF or another packed file in base64
//   { unseen: true }        something the provider fetches itself, so its size is not in the request
function hiddenSize(b) {
  const src = b.source || {};
  if (b.type === 'image') {
    const inside = src.type === 'base64' && /^image\//i.test(src.media_type) && typeof src.data === 'string';
    return src.type === 'url' || src.type === 'file' || inside ? { image: true, text: inside ? src.data : '' } : null;
  }
  if (b.type === 'image_url' || b.type === 'input_image' || b.type === 'computer_screenshot') {
    const url = String((b.image_url && b.image_url.url) || b.image_url || '');
    if (/^data:image\/[^,]{0,200};base64,/i.test(url)) return { image: true, text: url };
    return /^data:/i.test(url) ? null : { image: true, text: '' };
  }
  if (b.type === 'container_upload' || b.type === 'item_reference' || (!b.type && !b.role && b.id))
    return { unseen: true };
  const file = b.type === 'document' ? src : b.type === 'file' ? b.file || {} : b.type === 'input_file' ? b : null;
  if (!file) return null;
  if (file.type === 'url' || file.file_id || file.file_url) return { unseen: true };
  const data = b.type === 'document' ? file.type === 'base64' && file.data : file.file_data;
  return typeof data === 'string' && !/^data:text\//i.test(data) ? { packed: data } : null;
}

// Everything in the body is prompt, tools and schemas too -> { tokens, note }. Whatever is not known to be an
// image counts by its length. A page of a PDF is compressed text plus a picture of the page: up to about 5,000
// tokens, and seldom fewer characters of base64 than that, so a packed file counts one token a character.
function promptTokens(body, text) {
  let tokens = textTokens(text);
  let packed = 0;
  let unseen = !!(body.previous_response_id || body.conversation || (body.prompt && body.prompt.id));
  contentBlocks(body).forEach(function (b) {
    const h = hiddenSize(b);
    if (!h) return;
    if (h.image) tokens += IMAGE_TOKENS - textTokens(h.text);
    else if (h.packed) {
      tokens -= textTokens(h.packed);
      packed += h.packed.length;
    } else unseen = true;
  });
  tokens += Math.min(packed, WINDOW_TOKENS);
  if (unseen) tokens = Math.max(tokens, WINDOW_TOKENS);
  return {
    tokens: Math.ceil(tokens),
    note: unseen ? ' (it names a file or an earlier answer whose size is not in the request)' : '',
  };
}

// Writing the prompt cache costs more than plain input, so a request that asks for it reserves that: '1h', '5m'
// or null. The same words inside a message have escaped quotes in JSON and do not match.
function cacheWrite(text) {
  if (!/"cache_control":\{/.test(text)) return null;
  return /"ttl":"1h"/.test(text) ? '1h' : '5m';
}

// The most output a request can ask for -> { tokens, from }, `from` in words for the refusal.
function outputLimit(kind, body) {
  const fields = LIMIT_FIELDS[kind].filter(function (f) {
    return body[f] !== undefined && body[f] !== null;
  });
  let tokens = 0;
  fields.forEach(function (f) {
    const n = Number(body[f]);
    tokens = Math.max(tokens, n > 0 && isFinite(n) ? n : DEFAULT_OUTPUT_TOKENS); // -1 is "no limit" to some servers
  });
  if (!fields.length) tokens = DEFAULT_OUTPUT_TOKENS;
  const choices = kind === 'chat/completions' && Number(body.n) > 1 ? Number(body.n) : 1;
  const from = fields.length ? fields.join(', ') : 'the request sets no ' + LIMIT_FIELDS[kind][0];
  return { tokens: tokens * choices, from: from + (choices > 1 ? ', n=' + choices : '') };
}

const CLOSED_PATH = {
  status: 403,
  type: 'permission_error',
  message:
    'has a spend cap, and a capped key works only for messages, count_tokens, chat/completions, responses and ' +
    'the model list: what any other call costs cannot be read from its answer',
};
const CLOSED_BACKGROUND = {
  status: 403,
  type: 'permission_error',
  message: 'has a spend cap, and a background response does not say what it costs; send it without `background`',
};
const CLOSED_BODY = {
  status: 400,
  type: 'invalid_request_error',
  message: 'has a spend cap, and the body of this request cannot be read as JSON, so its cost cannot be limited',
};

// What the proxy knows about a request's price before it is sent:
//   { free, model, inputTokens, inputNote, cacheWrite, outputTokens, outputFrom, fast, closed }
// `free` costs nothing at any provider; `closed` is why a key with a spend cap may not send it, or null.
function priceTag(req) {
  const where = plainPath(req.path);
  const read = req.method === 'GET';
  const open = read ? MODELS_PATH.test(where) : req.method === 'POST' && COUNT_PATH.test(where);
  const tag = { model: null, inputTokens: 0, inputNote: '', outputTokens: 0, outputFrom: null, fast: false };
  if (read || /\/count_tokens$/.test(where))
    return Object.assign(tag, { free: true, closed: open ? null : CLOSED_PATH });
  const plain = proxybody.decode(req.headers || {}, req.body);
  const body = plain.error ? null : proxybody.jsonOf(plain.body);
  const spending = req.method === 'POST' ? SPENDING_PATH.exec(where) : null;
  Object.assign(tag, { free: false, closed: spending ? null : CLOSED_PATH });
  if (!body || Array.isArray(body)) {
    tag.inputTokens = Math.ceil(((req.body && req.body.length) || 0) / 4);
    return Object.assign(tag, { closed: tag.closed || CLOSED_BODY });
  }
  tag.model = typeof body.model === 'string' ? body.model : null;
  const text = JSON.stringify(body);
  const input = promptTokens(body, text);
  Object.assign(tag, { inputTokens: input.tokens, inputNote: input.note, cacheWrite: cacheWrite(text) });
  tag.fast = body.speed === 'fast';
  if (!spending) return tag;
  const limit = outputLimit(spending[1], body);
  if (body.background) tag.closed = CLOSED_BACKGROUND;
  return Object.assign(tag, { outputTokens: limit.tokens, outputFrom: limit.from });
}

// ---- the proxy's side -----------------------------------------------------------

// The vk_ key a request carries, wherever its client puts an API key; null when it carries none.
function secretFrom(headers) {
  let found = null;
  Object.keys(headers || {}).forEach(function (k) {
    const name = k.toLowerCase();
    if (name !== 'x-api-key' && name !== 'authorization') return;
    const raw = Array.isArray(headers[k]) ? headers[k][0] : headers[k];
    const v = String(raw == null ? '' : raw)
      .replace(/^\s*bearer\s+/i, '')
      .trim();
    if (v.indexOf(PREFIX) === 0) found = v;
  });
  return found;
}

const starts = new Map(); // file + id -> times of the requests of the last minute
const reserved = new Map(); // file + id -> USD of the requests now under way

function refusal(status, type, message, headers) {
  return { refusal: { status: status, type: type, message: message, headers: headers } };
}

const UNREADABLE = refusal(503, 'api_error', 'the virtual key files cannot be read, so no virtual key is accepted');

function usdText(n) {
  return '$' + n.toFixed(4);
}

// Is there room for this request under the key's cap? -> a refusal or null. `held` is what the other requests under
// way reserve. `req.why` says why the price is not the one of the model the client named.
function capRefusal(ctx, rec, spent, held, req) {
  const name = "virtual key '" + rec.label + "'";
  const limit = limitOf(rec, rateOf(ctx), req.nowMs);
  if (limit.capUsd === null) return null;
  if (isNaN(limit.capUsd))
    return refusal(402, 'billing_error', name + ' has a TRY cap and proxy.usdTryRate is not set');
  if (req.tag.closed) return refusal(req.tag.closed.status, req.tag.closed.type, name + ' ' + req.tag.closed.message);
  const usedText = usdText(spent) + ' of ' + usdText(limit.capUsd);
  if (spent >= limit.capUsd)
    return refusal(402, 'billing_error', name + ' has reached its spend cap (' + usedText + ')');
  if (spent + held + req.estimateUsd <= limit.capUsd) return null;
  return refusal(
    402,
    'billing_error',
    name +
      ' has no room for this request under its spend cap (' +
      usedText +
      ' spent, ' +
      usdText(held) +
      ' reserved for requests under way): until it is answered it reserves the most it can cost, ' +
      usdText(req.estimateUsd) +
      ' for about ' +
      req.tag.inputTokens +
      ' input tokens' +
      req.tag.inputNote +
      ' and up to ' +
      req.tag.outputTokens +
      ' output tokens (' +
      req.tag.outputFrom +
      ')' +
      (req.why || '') +
      '; a lower output limit reserves less',
  );
}

// May this request go ahead? -> { refusal } or { id, label, tag, estimateUsd, raise(req), settle(row) }.
// req = { nowMs, tag, estimateUsd }, with `tag` from priceTag() and the most it can cost. settle() is called once,
// with what the answer cost, or with nothing when there was none. Until then that most counts against the cap, so
// twenty requests at the same moment do not all see the same free dollar. raise() is for a request that was changed
// after it was let in, before it is sent: null when the higher price fits too, and then that is what is reserved;
// otherwise { refusal }, and the reservation stays as it was. It never lowers one.
function admit(ctx, secret, req) {
  let rec;
  let spent;
  try {
    const hash = KEY_RE.test(secret) ? hashOf(secret) : null;
    rec = load(ctx).find(function (k) {
      return k.hash === hash;
    });
    spent = rec ? spentUsd(ctx, rec.id) : 0;
  } catch {
    return UNREADABLE;
  }
  if (!rec || rec.revokedAt) return refusal(401, 'authentication_error', 'unknown or revoked virtual key');
  const name = "virtual key '" + rec.label + "'";
  const slot = keysPath(ctx) + '\n' + rec.id;
  const estimate = req.estimateUsd > 0 ? req.estimateUsd : 0;
  const held = reserved.get(slot) || 0;
  const no = capRefusal(ctx, rec, spent, held, Object.assign({}, req, { estimateUsd: estimate }));
  if (no) return no;
  if (rec.rpm) {
    const recent = (starts.get(slot) || []).filter(function (t) {
      return req.nowMs - t < MINUTE_MS;
    });
    starts.set(slot, recent);
    if (recent.length >= rec.rpm) {
      const wait = Math.max(1, Math.ceil((recent[recent.length - rec.rpm] + MINUTE_MS - req.nowMs) / 1000));
      return refusal(429, 'rate_limit_error', name + ' is over its limit of ' + rec.rpm + ' requests per minute', {
        'retry-after': String(wait),
      });
    }
    recent.push(req.nowMs);
  }
  reserved.set(slot, held + estimate);
  let open = true;
  const grant = {
    id: rec.id,
    label: rec.label,
    tag: req.tag,
    estimateUsd: estimate,
    raise: function (next) {
      if (!open || !(next.estimateUsd > grant.estimateUsd)) return null;
      const others = Math.max(0, (reserved.get(slot) || 0) - grant.estimateUsd);
      let now;
      try {
        now = spentUsd(ctx, rec.id);
      } catch {
        return UNREADABLE;
      }
      const tooMuch = capRefusal(ctx, rec, now, others, next);
      if (tooMuch) return tooMuch;
      reserved.set(slot, others + next.estimateUsd);
      grant.tag = next.tag;
      grant.estimateUsd = next.estimateUsd;
      return null;
    },
    settle: function (row) {
      if (!open) return;
      open = false;
      const left = (reserved.get(slot) || 0) - grant.estimateUsd;
      if (left > 1e-12) reserved.set(slot, left);
      else reserved.delete(slot);
      if (row) recordSpend(ctx, rec.id, row);
    },
  };
  return grant;
}

export { PREFIX, keysPath, spendPath, rateOf, create, revoke, boost, list, secretFrom, priceTag, admit };
