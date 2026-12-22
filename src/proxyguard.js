// OUTBOUND GUARD of the failover proxy (FAB-3371): looks for personal data and secrets in a request body
// before the body leaves the machine. Off unless `proxy.guard` says otherwise:
//   report  forward the request as it is, and record what was found
//   mask    replace each finding with '[REDACTED:<label>]' and forward the rest
//   block   refuse the request
//
// Nothing here is a new masker. Personal data comes from pii.js (built-in categories plus the user's
// pii-patterns.json), secret shapes from secretscan.js, and what counts as "I know about that one" from
// secretpolicy.js, whose rules can name a request path: `keyflip secrets tolerate proxy/v1/messages
// --kind google-api-key`. Only a rule whose path starts with proxy/ counts. A rule that quiets the HISTORY
// scan ("*", some kind) was never consent to send that secret to an upstream.
//
// A JSON body is walked value by value instead of being scanned as raw text, because "\u0040" in the raw
// text is an "@" to the reader and no pattern would see it. In mask and block mode the body that leaves is
// written from the parsed value, so what was scanned is what is sent (a duplicate key cannot hide a value).
//
// No finding ever carries its value: only labels and counts leave this module.
import * as pii from './pii.js';
import * as secretscan from './secretscan.js';
import * as secretpolicy from './secretpolicy.js';
import * as proxybody from './proxybody.js';

const MODES = ['off', 'report', 'mask', 'block'];
// IP addresses, passports and street addresses are left out by default: in source code and logs they match
// version numbers, `::` and identifiers all day. `proxy.guardCategories` can add them.
const DEFAULT_CATEGORIES = ['secret', 'email', 'phone', 'tckn', 'creditCard', 'iban'];
const POLICY_PREFIX = 'proxy/';
const MIN_LEN = 6; // nothing in any category is shorter

// The request's own `metadata` holds ids (a long hex user id from Claude Code); a digit run inside one is
// not a phone number.
const ID_CATEGORIES = ['secret', 'email'];
// Values the upstream signed or encrypted itself: it has already seen them, and one changed byte makes it
// refuse the whole conversation.
const OPAQUE_KEYS = ['signature', 'encrypted_content', 'encrypted_index'];
const DATA_URL = /^data:[^,]{0,200};base64,/i;
const PLAIN_KEY = /^[A-Za-z_]{1,64}$/;
// Shapes that match on the words around a value. When a specific shape on the same spot is tolerated,
// these say nothing new about it.
const GENERIC_KINDS = ['generic-api-key', 'bearer-token', 'curl-auth-header', 'curl-auth-user'];
// `token: opts.refreshToken` in source code matches generic-api-key, and masking it would hand the model
// broken code to edit. A dotted path of plain names, or one camelCase or snake_case name without a digit,
// is a reference to a value and not the value.
const CODE_PATH = /^[A-Za-z_$]+(?:\d{1,3}[A-Za-z_$]*)?(?:\.[A-Za-z_$]+(?:\d{1,3}[A-Za-z_$]*)?)+$/;
const CODE_NAME = /^(?=.*(?:[a-z][A-Z]|_))[A-Za-z_$]+$/;
// A number in a tool input can be an id or card number written without quotes. Eleven digits, or a card's
// 15-16 that start like a card; a millisecond timestamp has 13.
const ID_NUMBER = /^(?:[1-9]\d{10}|[3-6]\d{14,15})$/;

function parseCategories(value) {
  const asked = String(value == null ? '' : value)
    .split(',')
    .map(function (s) {
      return s.trim();
    })
    .filter(function (c) {
      return pii.CATEGORIES.indexOf(c) !== -1;
    });
  return asked.length ? asked : DEFAULT_CATEGORIES.slice();
}

// The secret kinds the user tolerates for this request path.
function toleratedKinds(ctx, reqPath) {
  const all = secretpolicy.load(ctx);
  const policy = Object.assign({}, all, {
    rules: all.rules.filter(function (r) {
      return r.path.indexOf(POLICY_PREFIX) === 0;
    }),
  });
  if (!policy.rules.length) return [];
  const file = 'proxy' + String(reqPath || '/').split('?')[0];
  return secretscan.SECRET_PATTERNS.map(function (p) {
    return p.label;
  }).filter(function (label) {
    return secretpolicy.classify(ctx, [{ file: file, kinds: [label] }], { policy: policy }).tolerated.length > 0;
  });
}

function secretSpans(text, tolerated) {
  const spans = [];
  const known = [];
  secretscan.SECRET_PATTERNS.forEach(function (p) {
    if (p.proseSkip) return; // a bare 40-hex run is a commit id far more often than a token
    secretscan.patternSpans(p, text).forEach(function (s) {
      const value = p.label === 'generic-api-key' ? text.slice(s.start, s.end) : '';
      if (CODE_PATH.test(value) || CODE_NAME.test(value)) return;
      const span = { start: s.start, end: s.end, label: 'secret', kind: p.label };
      if (tolerated.indexOf(p.label) !== -1) known.push(span);
      else spans.push(span);
    });
  });
  if (!known.length) return spans;
  return spans.filter(function (s) {
    if (GENERIC_KINDS.indexOf(s.kind) === -1) return true;
    return !known.some(function (k) {
      return k.start < s.end && s.start < k.end;
    });
  });
}

function spansOf(scan, text, categories) {
  const personal = categories.filter(function (c) {
    return c !== 'secret';
  });
  const found =
    personal.length || scan.custom.length ? pii.detect(text, { categories: personal, custom: scan.custom }) : [];
  return categories.indexOf('secret') === -1 ? found : found.concat(secretSpans(text, scan.tolerated));
}

// Count what survives overlap resolution and return the masked text.
function settle(scan, text, spans) {
  if (!spans.length) return text;
  const kept = pii.resolve(spans);
  kept.forEach(function (s) {
    const label = s.label === 'secret' ? s.kind || 'secret' : s.label;
    scan.found.counts[label] = (scan.found.counts[label] || 0) + 1;
    scan.found.total++;
  });
  return pii.redactString(text, spans);
}

function scanString(scan, text, key) {
  if (text.length < MIN_LEN || OPAQUE_KEYS.indexOf(key) !== -1) return text;
  if (DATA_URL.test(text)) {
    scan.found.binary++;
    return text;
  }
  const categories = scan.categories;
  let spans = spansOf(scan, text, categories);
  // {"password": "..."}: the shape that names a secret by its key needs the key next to the value.
  if (!spans.length && key && categories.indexOf('secret') !== -1 && secretscan.isCredentialKey(key)) {
    const lead = JSON.stringify(key) + ': "';
    spans = secretSpans(lead + text, scan.tolerated)
      .filter(function (s) {
        return s.end > lead.length;
      })
      .map(function (s) {
        return Object.assign(s, { start: Math.max(0, s.start - lead.length), end: s.end - lead.length });
      });
  }
  return settle(scan, text, spans);
}

function scanNumber(scan, n) {
  const s = String(n);
  if (!scan.numberCategories.length || !ID_NUMBER.test(s)) return n;
  const masked = settle(scan, s, pii.detect(s, { categories: scan.numberCategories }));
  return masked === s ? n : masked;
}

function scanKey(scan, key, taken) {
  if (PLAIN_KEY.test(key)) return key;
  let out = scanString(scan, key, null);
  while (out !== key && Object.hasOwn(taken, out)) out += '_'; // two masked keys stay two keys
  return out;
}

function isSigned(node) {
  return node.type === 'redacted_thinking' || (node.type === 'thinking' && typeof node.signature === 'string');
}

// `key` is the name the value sits under; null at the top of the body and nowhere else.
function walk(scan, node, key) {
  if (typeof node === 'string') return scanString(scan, node, key);
  if (typeof node === 'number') return scanNumber(scan, node);
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) {
    return node.map(function (v) {
      return walk(scan, v, key);
    });
  }
  if (isSigned(node)) return node;
  const binary = node.type === 'base64' && typeof node.data === 'string';
  if (binary) scan.found.binary++;
  const out = {};
  Object.keys(node).forEach(function (k) {
    const v = binary && k === 'data' ? node[k] : walk(key === null && k === 'metadata' ? scan.ids : scan, node[k], k);
    // defineProperty, not assignment: a key named "__proto__" is data here, not a prototype.
    Object.defineProperty(out, scanKey(scan, k, out), {
      value: v,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  });
  return out;
}

// The findings are kept in one `found` object, which the scan for ids shares with the main one.
function newScan(ctx, opts) {
  const categories = opts.categories || DEFAULT_CATEGORIES;
  const only = function (list) {
    return list.filter(function (c) {
      return categories.indexOf(c) !== -1;
    });
  };
  const scan = {
    categories: categories,
    numberCategories: only(['tckn', 'creditCard']),
    custom: pii.loadCustom(ctx),
    tolerated: categories.indexOf('secret') === -1 ? [] : toleratedKinds(ctx, opts.path),
    found: { counts: Object.create(null), total: 0, binary: 0 },
    ids: null,
  };
  scan.ids = Object.assign({}, scan, { categories: only(ID_CATEGORIES), numberCategories: [] });
  return scan;
}

// inspect(ctx, { mode, path, headers, body, categories }) -> {
//   action: 'pass' | 'block', headers, body,   what to forward when it passes
//   counts, total, binary, unreadable }        what was found, by label; never a value
// A body that cannot be read (unknown compression, not text) is a refusal in mask and block mode: the
// guard was asked to vouch for what leaves, and it cannot.
function inspect(ctx, opts) {
  const mode = MODES.indexOf(opts.mode) === -1 ? 'off' : opts.mode;
  const res = {
    action: 'pass',
    headers: opts.headers,
    body: opts.body,
    counts: Object.create(null),
    total: 0,
    binary: 0,
    unreadable: null,
  };
  if (mode === 'off' || !opts.body || !opts.body.length) return res;
  const plain = proxybody.decode(opts.headers || {}, opts.body);
  const text = plain.error ? null : proxybody.textOf(plain.body);
  if (text === null) {
    res.unreadable = plain.error || 'the body is not text';
    if (mode !== 'report') res.action = 'block';
    return res;
  }
  const scan = newScan(ctx, opts);
  const json = proxybody.jsonOf(plain.body);
  const clean = json
    ? JSON.stringify(walk(scan, json, null))
    : settle(scan, text, spansOf(scan, text, scan.categories));
  Object.assign(res, scan.found);
  if (mode === 'block' && res.total) res.action = 'block';
  if (mode === 'report' || res.action === 'block') return res;
  res.headers = plain.headers;
  res.body = Buffer.from(clean, 'utf8');
  return res;
}

// "2 email, 1 google-api-key": the one form in which a finding is ever written down.
function summary(res) {
  const parts = Object.keys(res.counts)
    .sort()
    .map(function (label) {
      return res.counts[label] + ' ' + label;
    });
  if (res.binary) parts.push(res.binary + ' image or file not inspected');
  if (res.unreadable) parts.push('not readable (' + res.unreadable + ')');
  return parts.join(', ');
}

export { MODES, DEFAULT_CATEGORIES, parseCategories, inspect, summary };
