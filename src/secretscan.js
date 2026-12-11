// @ts-check
// Secret SCANNER / REDACTOR — the "never carry a secret" net that every outbound
// or versioned surface runs text through (router prompts, checkpoints, rules,
// project context, brain/Gemini payloads, agent config carry, ctx sync, codexbar).
//
// Two complementary strategies:
//   1. SHAPE  — SECRET_PATTERNS match known token formats (sk-ant-…, AKIA…, JWTs,
//      PEM private-key blocks, …) anywhere in free text.
//   2. KEY    — isCredentialKey() flags a config KEY name (password/token/secret/…)
//      so its value is dropped even when the value itself has no tell-tale shape.
//      isEnvRefOrEmpty() spares placeholders (`${FOO}`, "", <your-key>) from redaction.
//
// Redaction always errs BROAD: a false-positive redaction is harmless, a missed
// secret is a leak. Paths to secret FILES live in secretpaths.js — different concern.

/**
 * @typedef {{ label: string, re: RegExp, validate?: (match: string) => boolean, proseSkip?: boolean }} SecretPattern
 */

/**
 * @typedef {{ text: string, count: number }} RedactResult
 */

/**
 * @typedef {{ text: string, count: number, byLabel: Record<string, number> }} MaskSecretsResult
 */

const REDACTED = '«keyflip_redacted»';
const SECRET_MARKER = '[REDACTED:secret]';
/** @type {number} */
const PATTERN_VERSION = 3; // Bump whenever SECRET_PATTERNS changes.

/**
 * Build a case-insensitive regex fragment using character classes so callers that compile
 * `new RegExp(p.re.source, 'g')` without `p.re.flags` stay case-insensitive.
 * @param {string} word - ASCII letters to expand.
 * @returns {string}
 */
function ci(word) {
  return String(word).replace(/[A-Za-z]/g, function (c) {
    return '[' + c.toUpperCase() + c.toLowerCase() + ']';
  });
}

/**
 * Compute Shannon entropy (bits per character) of a string.
 * @param {string | null | undefined} s
 * @returns {number}
 */
function shannonEntropy(s) {
  const str = String(s == null ? '' : s);
  const len = str.length;
  if (!len) return 0;
  /** @type {Record<string, number>} */
  const freq = Object.create(null);
  for (let i = 0; i < len; i++) {
    const ch = str.charAt(i);
    freq[ch] = (freq[ch] || 0) + 1;
  }
  let h = 0;
  for (const ch of Object.keys(freq)) {
    const p = freq[ch] / len;
    h -= p * Math.log2(p);
  }
  return h;
}

const CURL_HEADER_NAMES = [
  ci('authorization'),
  ci('proxy') + '-' + ci('authorization'),
  ci('x') + '-' + ci('api') + '-' + ci('key'),
  ci('api') + '-' + ci('key'),
  ci('x') + '-' + ci('auth') + '-' + ci('token'),
  ci('x') + '-' + ci('access') + '-' + ci('token'),
  ci('x') + '-' + ci('secret') + '-' + ci('key'),
  ci('x') + '-' + ci('api') + '-' + ci('token'),
].join('|');
const CURL_AUTH_SCHEMES = [ci('bearer'), ci('basic'), ci('token'), ci('apikey'), ci('digest')].join('|');
const CURL_HDR_PREFIX = '(?:^|[\\s;|&(])(?:-H[ \\t]{1,8}|--header(?:=|[ \\t]{1,8}))';
const CURL_HDR_VAL_GUARD =
  '(?!(?:(?:' + CURL_AUTH_SCHEMES + ')[ \\t]{1,8})?(?:[$<[«]|' + ci('your') + '[-_]|' + ci('changeme') + '))';
const CURL_AUTH_HEADER_RE = new RegExp(
  '(?<=' +
    CURL_HDR_PREFIX +
    '"(?:' +
    CURL_HEADER_NAMES +
    ')[ \\t]{0,4}:[ \\t]{0,8})' +
    CURL_HDR_VAL_GUARD +
    '[^ \\t"\\r\\n][^"\\r\\n]*' +
    '|' +
    '(?<=' +
    CURL_HDR_PREFIX +
    "'(?:" +
    CURL_HEADER_NAMES +
    ')[ \\t]{0,4}:[ \\t]{0,8})' +
    CURL_HDR_VAL_GUARD +
    "[^ \\t'\\r\\n][^'\\r\\n]*",
);

const GENERIC_KEY_PARTS = [
  ci('api') + '[_-]?' + ci('key'),
  ci('access') + '[_-]?' + ci('key'),
  ci('client') + '[_-]?' + ci('secret'),
  ci('private') + '[_-]?' + ci('key'),
  ci('signing') + '[_-]?' + ci('key'),
  ci('secret'),
  ci('token'),
  ci('pass') + '(?:' + ci('word') + '|' + ci('wd') + '|' + ci('phrase') + ')',
  ci('auth'),
  ci('credential'),
].join('|');
const SAFE_KEY_SUFFIX = [
  ci('url'),
  ci('uri'),
  ci('type'),
  ci('name'),
  ci('path'),
  ci('file'),
  ci('dir'),
  ci('id'),
  ci('mode'),
  ci('scheme'),
  ci('method'),
  ci('provider'),
  ci('count'),
  ci('limit'),
  ci('budget'),
  ci('usage'),
  ci('label'),
  ci('prefix'),
  ci('suffix'),
  ci('format'),
  ci('length'),
  ci('size'),
  ci('status'),
  ci('state'),
  ci('error'),
  ci('message'),
  ci('reason'),
  ci('env'),
  ci('var'),
].join('|');
const GENERIC_API_KEY_RE = new RegExp(
  '(?<=(?:^|[^A-Za-z0-9_])["\']?[A-Za-z0-9_.-]{0,32}(?:' +
    GENERIC_KEY_PARTS +
    ')[A-Za-z0-9_.-]{0,16}(?<!(?:_|-|[a-z])(?:' +
    SAFE_KEY_SUFFIX +
    '))["\']?[ \\t]{0,8}(?:=>|:=|(?<![=!<>])=(?!=)|(?<!:):(?!:))[ \\t]{0,8}["\']?)' +
    '(?!' +
    ci('process') +
    '\\.' +
    ci('env') +
    '\\.|' +
    ci('your') +
    '[-_]|' +
    ci('changeme') +
    '|' +
    ci('xxx') +
    '+|' +
    ci('https') +
    '?://)' +
    '[A-Za-z0-9_.~+/-]{16,}={0,2}(?![A-Za-z0-9_.~+/-])',
);

// Known secret SHAPES. Each entry is { label, re }, consumed as new RegExp(re.source, 'g').
// `label` exists so a REPORT can name the KIND of secret without ever quoting its value.
/** @type {SecretPattern[]} */
const SECRET_PATTERNS = [
  {
    label: 'private-key-block',
    re: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  }, // PEM private key block
  {
    // FAB-4806: a block split by a chunk boundary. (a) BEGIN header without END: header plus the base64 body that follows.
    // Runs after the complete-block pattern, so a complete block is already masked and cannot match here.
    label: 'private-key-header',
    re: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----(?:\s+(?:Proc-Type:[^\n]*|DEK-Info:[^\n]*|[A-Za-z0-9+/=]{16,}))*/,
  },
  {
    // (b) the tail: base64 body lines that end in an END line whose BEGIN is in another chunk.
    label: 'private-key-tail',
    re: /(?<![^\n])(?:[A-Za-z0-9+/=]{16,}[ \t]*\r?\n)*[A-Za-z0-9+/=]*-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  },
  { label: 'anthropic-api-key', re: /sk-ant-[A-Za-z0-9_-]{16,}/ }, // Anthropic API key (incl. sk-ant-api03-…, admin)
  { label: 'openai-style-key', re: /sk-(?:proj|live|test)?-?[A-Za-z0-9]{20,}/ }, // OpenAI / Stripe-ish sk- keys
  { label: 'stripe-restricted-key', re: /rk_(?:live|test)_[A-Za-z0-9]{16,}/ }, // Stripe restricted key
  { label: 'aws-access-key-id', re: /AKIA[0-9A-Z]{16}/ }, // AWS access key id
  { label: 'aws-temp-access-key-id', re: /ASIA[0-9A-Z]{16}/ }, // AWS temp access key id
  { label: 'github-token', re: /gh[pousr]_[A-Za-z0-9]{30,}/ }, // GitHub token (ghp_/gho_/ghu_/ghs_/ghr_)
  { label: 'github-fine-grained-pat', re: /github_pat_[A-Za-z0-9_]{40,}/ }, // GitHub fine-grained PAT
  { label: 'gitlab-pat', re: /glpat-[A-Za-z0-9_-]{18,}/ }, // GitLab PAT
  { label: 'google-api-key', re: /AIza[0-9A-Za-z_-]{35}/ }, // Google API key
  { label: 'google-oauth-token', re: /ya29\.[0-9A-Za-z_-]{20,}/ }, // Google OAuth access token
  { label: 'slack-token', re: /xox[baprs]-[0-9A-Za-z-]{10,}/ }, // Slack token
  { label: 'npm-token', re: /npm_[A-Za-z0-9]{36}/ }, // npm token
  { label: 'digitalocean-token', re: /dop_v1_[a-f0-9]{64}/ }, // DigitalOcean token
  { label: 'huggingface-access-token', re: /\bhf_[A-Za-z0-9]{30,}/ }, // Hugging Face access token
  { label: 'keysmith-api-key', re: /\bks_[A-Za-z0-9_-]{20,}/ }, // keysmith API key
  { label: 'sourcegraph-access-token', re: /\bsgp_[A-Za-z0-9_-]{20,}/ }, // Sourcegraph token (prefix required)
  { label: 'cloudflare-origin-ca-key', re: /\bv1\.0-[0-9a-fA-F]{24,}-[0-9a-fA-F]{100,}\b/ }, // Cloudflare Origin CA key
  { label: 'jwt', re: /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ }, // JWT (header.payload.sig)
  {
    label: 'curl-auth-user',
    re: /(?<=(?:^|[\s;|&(])(?:-u[ \t]{1,8}|--user(?:=|[ \t]{1,8}))['"]?)(?![$<[«])[^\s'":]+:[^\s'"]+/,
    validate: function (match) {
      if (/^https?:\/\//i.test(match)) return false;
      const idx = match.indexOf(':');
      if (idx <= 0 || idx === match.length - 1) return false;
      const user = match.slice(0, idx);
      const pass = match.slice(idx + 1);
      if (/^\d+$/.test(user) && /^\d+$/.test(pass)) return false;
      if (user.includes('/')) return false;
      if (pass.includes('$')) return false;
      if (isEnvRefOrEmpty(pass) || isEnvRefOrEmpty(match)) return false;
      return true;
    },
  }, // curl -u / --user credentials
  {
    label: 'curl-auth-header',
    re: CURL_AUTH_HEADER_RE,
    validate: function (match) {
      const trimmed = match.trim();
      const val = trimmed.replace(/^(?:Bearer|Basic|Token|ApiKey|Digest)\s+/i, '').trim();
      if (val.length < 6) return false;
      if (isEnvRefOrEmpty(trimmed) || isEnvRefOrEmpty(val)) return false;
      if (val.includes('$') || /^<[^>]*>$/.test(val)) return false;
      return true;
    },
  }, // curl -H Authorization / X-Api-Key header values
  { label: 'bearer-token', re: /\b[Bb]earer\s+[A-Za-z0-9._~+/-]{20,}=*/ }, // Authorization: Bearer <token>
  {
    label: 'generic-api-key',
    re: GENERIC_API_KEY_RE,
    validate: function (match) {
      if (match.length < 16) return false;
      if (isEnvRefOrEmpty(match)) return false;
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(match)) return false;
      if (/^(?:\/|~\/|\.\.?\/)/.test(match)) return false;
      if (
        match.includes('/') &&
        /\.(?:js|mjs|cjs|ts|tsx|jsx|json|jsonl|md|yml|yaml|env|py|go|rs|sh|txt|html|css|sql|log)$/i.test(match)
      ) {
        return false;
      }
      if (shannonEntropy(match) < 3.5) return false;
      return true;
    },
  }, // Generic credential assignment (key=val, entropy >= 3.5)
  {
    // FAB-4806: the ground gitleaks' generic-api-key rule covers beyond 'generic-api-key' above: the bare keyword
    // `key`/`access`/`creds`, the separators `||`, `?=` and `>`, a newline or quote run before the value, and values
    // of 10 to 15 characters. Only the value is matched; the entropy floor (3.5 bits) keeps prose and words out.
    label: 'generic-assigned-secret',
    re: /(?<=(?:access|auth|api|credentials?|creds|key|passw(?:or)?d|secret|token)[ \t\w.-]{0,20}["'\s]{0,3}(?:=>|:=|\|\||\?=|[=:>])[`'"\s=]{0,5})[A-Za-z0-9_.=-]{10,150}/i,
    validate: function (match) {
      if (/redacted|placeholder|changeme|your[_-]/i.test(match)) return false;
      if (!/[0-9]/.test(match) || !/[A-Za-z]/.test(match)) return false;
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(match)) return false;
      if (/\.(?:js|mjs|cjs|ts|tsx|jsx|json|jsonl|md|yml|yaml|env|py|go|rs|sh|txt|html|css|sql|log)$/i.test(match)) {
        return false;
      }
      return shannonEntropy(match) >= 3.5;
    },
  }, // Wide generic credential assignment (entropy >= 3.5)
  { label: 'long-hex-secret', re: /\b[0-9a-fA-F]{40,}\b/, proseSkip: true }, // long hex secret (sha/hmac/hex token)
];

const CRED_KEY =
  /(pass(word|wd|phrase)?|pwd|secret|token|api[_-]?key|access[_-]?key|auth(oriz\w*)?|bearer|credential|priv(ate)?[_-]?key|client[_-]?secret|refresh[_-]?token|session[_-]?(key|token|id)|cookie|otp|mfa|signing[_-]?key)/i;
// Names that LOOK credential-ish but are safe (public material / identifiers).
const CRED_KEY_ALLOW =
  /^(public[_-]?key|pub[_-]?key|key[_-]?id|token[_-]?type|token[_-]?url|auth[_-]?url|secret[_-]?name|key[_-]?name)$/i;

/**
 * Determine whether a key name looks like a credential field (password, token, secret, etc.).
 * @param {string | null | undefined} key - The key name to check.
 * @returns {boolean} True if the key name matches credential patterns.
 */
function isCredentialKey(key) {
  if (key == null) return false;
  const k = String(key)
    .trim()
    .replace(/^["'\[]+|["'\]]+$/g, '');
  if (CRED_KEY_ALLOW.test(k)) return false;
  return CRED_KEY.test(k);
}

/**
 * Check whether a value is empty, a placeholder, or an env-var reference (not a real secret).
 * @param {string | null | undefined} val - The value to check.
 * @returns {boolean} True if the value is a placeholder/env-ref/empty.
 */
function isEnvRefOrEmpty(val) {
  if (val == null) return true;
  const v = String(val)
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim();
  if (v === '') return true;
  if (v === REDACTED) return true;
  if (/^\[REDACTED(?::[^\]]*)?\]$/.test(v)) return true;
  if (/^\[(?:EMAIL|PHONE|TCKN|PASSPORT|CREDIT_CARD|IBAN|IPV4|IPV6|ADDRESS|CUSTOM|SECRET)\]$/.test(v)) return true;
  if (/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(v)) return true; // $FOO / ${FOO}
  if (/^%[A-Za-z0-9_]+%$/.test(v)) return true; // %FOO% (windows)
  if (/^process\.env\.[A-Za-z_][A-Za-z0-9_]*$/.test(v)) return true;
  if (/^<[^>]*>$/.test(v)) return true; // <your-key-here>
  if (/^your[-_]/i.test(v)) return true; // your-token / your_api_key
  if (/^(null|undefined|none|todo|x{3,}|\*{3,}|\.{3,})$/i.test(v)) return true;
  if (/^changeme(?:[-_].*)?$/i.test(v)) return true;
  return false;
}

/**
 * Check whether a raw string value looks like a secret by shape or entropy.
 * @param {*} val - The value to inspect.
 * @returns {boolean} True if the value appears to be a secret.
 */
function looksSecret(val) {
  if (typeof val !== 'string') return false;
  const v = val.trim();
  if (v.length < 12) return false;
  if (isEnvRefOrEmpty(v)) return false;
  for (const p of SECRET_PATTERNS) {
    let m;
    const re = new RegExp(p.re.source, 'g');
    while ((m = re.exec(v)) !== null) {
      if (m[0] === '') {
        re.lastIndex++;
        continue;
      }
      if (!p.validate || p.validate(m[0])) return true;
    }
  }
  // entropy heuristic: one unbroken token, long, mixed classes or clearly base64/hex.
  if (/\s/.test(v)) return false;
  if (/^[A-Za-z0-9_\-+/=.]{24,}$/.test(v)) {
    const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[_\-+/=.]/].filter(function (r) {
      return r.test(v);
    }).length;
    if (classes >= 3) return true;
    if (/^[A-Fa-f0-9]{32,}$/.test(v)) return true; // pure hex
    if (/^[A-Za-z0-9+/]{32,}={0,2}$/.test(v)) return true; // pure base64
  }
  return false;
}

/**
 * Replace every known secret shape in a string with the REDACTED marker (or `opts.marker`).
 * Delegates to `maskSecrets` with `includeGenericHex: true` by default so callers honour
 * `p.validate` while keeping existing long-hex redaction behaviour.
 * @param {string | null | undefined} s - Input text.
 * @param {{ marker?: string, includeGenericHex?: boolean, patterns?: SecretPattern[] }} [opts] - Redaction options.
 * @returns {RedactResult} The redacted text and count of replacements.
 */
function redactShapes(s, opts) {
  const options = opts || {};
  const res = maskSecrets(s, {
    marker: options.marker !== undefined ? options.marker : REDACTED,
    includeGenericHex: options.includeGenericHex !== undefined ? !!options.includeGenericHex : true,
    patterns: options.patterns,
  });
  return { text: res.text, count: res.count };
}

/**
 * Mask secret shapes in free text (skipping prose false positives such as bare 40-hex SHAs
 * unless `opts.includeGenericHex` is true).
 * @param {string | null | undefined} text - Input text.
 * @param {{ marker?: string, includeGenericHex?: boolean, patterns?: SecretPattern[] }} [opts] - Masking options.
 * @returns {MaskSecretsResult} Masked text, total count, and counts per pattern label.
 */
function maskSecrets(text, opts) {
  const options = opts || {};
  const marker = options.marker !== undefined ? options.marker : SECRET_MARKER;
  const includeGenericHex = !!options.includeGenericHex;
  const patterns = Array.isArray(options.patterns) ? options.patterns : SECRET_PATTERNS;
  let out = String(text == null ? '' : text);
  let count = 0;
  /** @type {Record<string, number>} */
  const byLabel = {};
  if (!out) return { text: out, count: 0, byLabel: byLabel };
  for (const p of patterns) {
    if (!p || !p.re) continue;
    if (p.proseSkip && !includeGenericHex) continue;
    let re;
    try {
      re = new RegExp(p.re.source, 'g');
    } catch {
      continue;
    }
    out = out.replace(re, function (match) {
      if (p.validate && !p.validate(match)) return match;
      count++;
      const label = p.label || 'unnamed-secret';
      byLabel[label] = (byLabel[label] || 0) + 1;
      return marker;
    });
  }
  return { text: out, count: count, byLabel: byLabel };
}

/**
 * Scan text for known secret shapes and return all matches.
 * @param {string | null | undefined} text - The text to scan.
 * @param {{ includeGenericHex?: boolean }} [opts] - Scan options.
 * @returns {string[]} Array of matched secret strings (empty means clean).
 */
function scanText(text, opts) {
  const s = String(text == null ? '' : text);
  const includeGenericHex = !opts || opts.includeGenericHex !== false;
  const matches = [];
  for (const p of SECRET_PATTERNS) {
    if (p.proseSkip && !includeGenericHex) continue;
    let m;
    const re = new RegExp(p.re.source, 'g');
    while ((m = re.exec(s)) !== null) {
      if (m[0] === '') {
        re.lastIndex++;
        continue;
      }
      if (!p.validate || p.validate(m[0])) matches.push(m[0]);
    }
  }
  return matches;
}

/**
 * Redact every known secret shape in a string, but report WHICH KINDS matched — for a scan that
 * must tell the user "an anthropic-api-key is in there" without printing it.
 * @param {string | null | undefined} text - The text to scan.
 * @returns {string[]} Sorted, unique pattern labels (empty means clean).
 */
function scanLabeled(text) {
  const s = String(text == null ? '' : text);
  const found = new Set();
  for (const p of SECRET_PATTERNS) {
    let m;
    const re = new RegExp(p.re.source, 'g');
    while ((m = re.exec(s)) !== null) {
      if (m[0] === '') {
        re.lastIndex++;
        continue;
      }
      if (!p.validate || p.validate(m[0])) {
        found.add(p.label || 'unnamed-secret');
        break;
      }
    }
  }
  return Array.from(found).sort();
}

/**
 * Line-oriented key redaction: redacts values for credential-shaped keys in
 * `key: value` or `key = value` lines.
 * @param {string | null | undefined} s - The text to redact line-by-line.
 * @param {{ marker?: string }} [opts] - Redaction options.
 * @returns {RedactResult} The redacted text and count of replacements.
 */
function redactLines(s, opts) {
  const src = String(s == null ? '' : s);
  const marker = opts && opts.marker !== undefined ? opts.marker : REDACTED;
  let count = 0;
  const lines = src.split('\n').map(function (line) {
    const m = line.match(/^(\s*[-*]?\s*)(["']?[A-Za-z0-9_.\-\[\]]+["']?)(\s*[:=]\s*)(.+?)(\s*,?\s*)$/);
    if (!m) return line;
    const key = m[2].replace(/^["']|["']$/g, '');
    const rawVal = m[4];
    if (isCredentialKey(key) && !isEnvRefOrEmpty(rawVal)) {
      count++;
      const q = /^["']/.test(rawVal) ? rawVal.slice(0, 1) : '';
      return m[1] + m[2] + m[3] + q + marker + q + m[5];
    }
    return line;
  });
  return { text: lines.join('\n'), count: count };
}

/**
 * Redact a single value in the context of its (optional) key.
 * @param {string | null | undefined} key - The key name (used to detect credential keys).
 * @param {*} val - The value to redact.
 * @returns {*} The redacted value, or the original if no redaction was needed.
 */
function redactValue(key, val) {
  if (typeof val !== 'string') return val;
  if (key != null && isCredentialKey(key) && !isEnvRefOrEmpty(val)) return REDACTED;
  if (looksSecret(val)) return REDACTED;
  return redactShapes(val).text;
}

// Deep-redact a parsed JS value; mutates counter.n. Returns the redacted COPY.
function deepRedact(value, key, counter) {
  if (Array.isArray(value))
    return value.map(function (v) {
      return deepRedact(v, null, counter);
    });
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) out[k] = deepRedact(value[k], k, counter);
    return out;
  }
  if (typeof value === 'string') {
    if (key != null && isCredentialKey(key) && !isEnvRefOrEmpty(value)) {
      counter.n++;
      return REDACTED;
    }
    if (looksSecret(value)) {
      counter.n++;
      return REDACTED;
    }
    const r = redactShapes(value);
    counter.n += r.count;
    return r.text;
  }
  return value;
}

/**
 * Redact a JSON string. Returns redacted JSON and count, or null if not parseable.
 * @param {string} text - A JSON string to parse and redact.
 * @returns {RedactResult | null} The redacted JSON string and count, or null if not valid JSON.
 */
function redactJson(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return null;
  }
  const counter = { n: 0 };
  const red = deepRedact(parsed, null, counter);
  return { text: JSON.stringify(red, null, 2), count: counter.n };
}

/**
 * Redact arbitrary config text: JSON if it parses, else key=value lines plus a shape sweep.
 * @param {string | null | undefined} text - Config text to redact.
 * @returns {RedactResult} The redacted text and count of replacements.
 */
function redactConfig(text) {
  const s = String(text == null ? '' : text);
  const trimmed = s.trim();
  if (trimmed && (trimmed[0] === '{' || trimmed[0] === '[')) {
    const j = redactJson(s);
    if (j) return j;
  }
  const lined = redactLines(s);
  const shaped = redactShapes(lined.text);
  return { text: shaped.text, count: lined.count + shaped.count };
}

export {
  REDACTED,
  SECRET_MARKER,
  PATTERN_VERSION,
  SECRET_PATTERNS,
  shannonEntropy,
  isCredentialKey,
  isEnvRefOrEmpty,
  looksSecret,
  scanText,
  scanLabeled,
  redactShapes,
  maskSecrets,
  redactValue,
  redactLines,
  redactJson,
  redactConfig,
};
