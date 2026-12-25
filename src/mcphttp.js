// Remote MCP: the Streamable HTTP transport (`keyflip mcp --http`) with a built-in single-user OAuth 2.1
// authorization server. The JSON-RPC dispatch is mcp.js's handleEnvelope — the same function the stdio
// server runs — so both transports answer identically; this file only adds HTTP, auth and exposure.
//
// SECURITY MODEL
//   * Binds 127.0.0.1 only. Reaching it from outside is the job of a reverse proxy/tunnel in front
//     (e.g. Tailscale Funnel); its hostname must be allowed with --public-url / --allow-host.
//   * DNS-rebinding guard: every request's Host must be an allowed host, and an Origin, when sent,
//     an allowed origin. Anything else is 403 before any other work.
//   * Every /mcp request needs a valid bearer: an OAuth access token (1 h) or a static token
//     (`keyflip mcp token new`). No token -> 401 + WWW-Authenticate pointing at the RFC 9728 metadata.
//   * OAuth: RFC 8414 metadata, RFC 7591 open registration (public clients, PKCE S256 required),
//     /authorize behind the owner's password, exact redirect_uri match, one-use 60 s codes,
//     rotating refresh tokens with reuse detection, RFC 7009 revocation.
//   * Brute force: password attempts back off per SOURCE (the proxy-set client address, see sourceOf and sourceGroup) with
//     growing waits. A burst across many sources slows every attempt; the right password is refused only while the
//     waiting room (MAX_LOGINS_WAITING) is full, and a refusal there is not counted as a failure.
//   * Exposure: only the tools in the resolved --tools set (src/mcpexpose.js); `redact:false` is refused
//     and every string in a result has its secrets and e-mail addresses masked before it leaves (maskRemote).
//   * Audit: time, client id and tool name of every call go to keyflip's action log — never arguments.
import http from 'http';
import crypto from 'crypto';
import net from 'net';
import * as mcp from './mcp.js';
import * as mcpauth from './mcpauth.js';
import * as mcpexpose from './mcpexpose.js';
import * as logmod from './log.js';
import * as _mcpstale from './mcpstale.js';
import * as _config from './config.js';
import * as _convmask from './convmask.js';
import * as _outboundmask from './outboundmask.js';
import * as _pii from './pii.js';
import * as _secretscan from './secretscan.js';
import { redact } from './redact.js';

const MAX_BODY = 1024 * 1024;
const SESSION_IDLE_MS = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 200;
const IP_FREE_FAILURES = 5;
const IP_BASE_LOCK_MS = 30 * 1000;
const IP_MAX_LOCK_MS = 60 * 60 * 1000;
const GLOBAL_WINDOW_MS = 15 * 60 * 1000;
const GLOBAL_MAX_FAILURES = 20;
// Past GLOBAL_MAX_FAILURES failures in the window every attempt is delayed (not locked out): +1 s per
// failure above the limit, at most 5 s. Why a delay and not a lock: a lock set by wrong passwords keeps
// the owner out too, which hands an attacker a way to lock the owner out on purpose.
const GLOBAL_SLOW_STEP_MS = 1000;
const GLOBAL_SLOW_MAX_MS = 5000;
const MAX_SCRYPT_INFLIGHT = 2;
// Login attempts that may wait at once, for their delay or for a free password check; one more gets 429. Each
// waiting attempt holds a socket and its form (up to MAX_BODY), so from rotating addresses an unlimited number
// could be parked. Why 50: a check takes about 0.2 s and 2 run at once, so about 50 finish within the longest
// delay (5 s); more places would only make the queue longer, not let more people in.
const MAX_LOGINS_WAITING = 50;
// The global window keeps only the newest failures that can still change slow(): past this many the delay is
// already at its cap, so more entries change nothing. This bounds memory and the work of every attempt.
const GLOBAL_KEEP = GLOBAL_MAX_FAILURES + Math.ceil(GLOBAL_SLOW_MAX_MS / GLOBAL_SLOW_STEP_MS) - 1;
const MAX_SOURCES = 10000;
// A call that has not finished in this time is answered with an error and the queue moves on, so one hung
// tools/call cannot block the endpoint for every client. The call itself may still be running.
const CALL_TIMEOUT_MS = 5 * 60 * 1000;

// Socket addresses and URL hostnames: URL.hostname keeps the brackets of an IPv6 literal ("[::1]").
function isLoopback(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '[::1]' || addr === '::ffff:127.0.0.1';
}

// The source a login attempt is charged to. The server listens on loopback only, so a reverse proxy or
// tunnel (Tailscale Funnel) is the peer of every remote client. With trustProxy (--trust-proxy) and a
// loopback TCP peer, the source is the LAST X-Forwarded-For entry: the one the trusted local proxy added
// (it sets the header, or appends to what the client sent; client-sent entries come earlier). That entry
// must be an IP address; anything else (empty, junk) falls back to the peer. A header is never trusted
// when the peer is not loopback, and never without trustProxy.
function sourceOf(peer, xff, trustProxy) {
  const sock = peer || '';
  if (!trustProxy || !isLoopback(sock) || typeof xff !== 'string') return sock;
  const parts = xff.split(',');
  const last = parts[parts.length - 1].trim();
  return net.isIP(last) ? last.toLowerCase() : sock;
}

// Who a source is for counting: an IPv4 address, or the /64 of an IPv6 one. One subscriber gets a whole /64, so counted
// by address one stranger would never reach a lock, could fill the waiting room and so keep the owner out.
function sourceGroup(ip) {
  if (net.isIP(ip) !== 6 || isLoopback(ip)) return ip;
  const sides = new URL('http://[' + ip.replace(/%.*$/, '') + ']/').hostname.slice(1, -1).split('::');
  const parts = sides.map(function (x) {
    return x ? x.split(':') : [];
  });
  const all = parts[0].concat(
    Array(sides.length > 1 ? 8 - parts[0].length - parts[1].length : 0).fill('0'),
    parts[1] || [],
  );
  if (all.slice(0, 6).join(':') === '0:0:0:0:0:ffff') return ip; // an IPv4 address in IPv6 form
  return all.slice(0, 4).join(':') + '::/64';
}

// ---- brute-force guard --------------------------------------------------------------------------
// Per source: 5 free failures, then a wait of 30 s that doubles with every further failure (cap 1 h). A
// source that waits is refused (429) even with the right password; every other source is unaffected.
// Across all sources: past GLOBAL_MAX_FAILURES failures in the window every attempt is slowed, never
// locked out (slow() -> ms to sleep before the password check).
function createGuard(now) {
  const perIp = new Map(); // source -> { fails, lockedUntil }
  // Timestamps of the newest failures, oldest first, at most GLOBAL_KEEP: the count of those still in the
  // window is min(GLOBAL_KEEP, real count), and slow() is the same for both because it is capped there.
  let globalFails = [];
  function recent(t) {
    while (globalFails.length && globalFails[0] <= t - GLOBAL_WINDOW_MS) globalFails.shift();
    return globalFails;
  }
  return {
    // -> ms this source must wait (0 = may try)
    wait: function (ip) {
      const e = perIp.get(ip);
      const t = now();
      return e && e.lockedUntil > t ? e.lockedUntil - t : 0;
    },
    // -> ms to delay an attempt because of failures anywhere (0 = none). `more`: failures to count on top, so an
    // attempt can learn its own delay before it is charged.
    slow: function (more) {
      const n = recent(now()).length + (more || 0);
      return n >= GLOBAL_MAX_FAILURES
        ? Math.min(GLOBAL_SLOW_MAX_MS, GLOBAL_SLOW_STEP_MS * (n - GLOBAL_MAX_FAILURES + 1))
        : 0;
    },
    fail: function (ip) {
      const t = now();
      const e = perIp.get(ip) || { fails: 0, lockedUntil: 0 };
      e.fails++;
      if (e.fails >= IP_FREE_FAILURES) {
        e.lockedUntil = t + Math.min(IP_MAX_LOCK_MS, IP_BASE_LOCK_MS * Math.pow(2, e.fails - IP_FREE_FAILURES));
      }
      // Back to the end of the Map: at MAX_SOURCES the source that failed longest ago is dropped, never one that is
      // still attacking (and would lose its lock).
      perIp.delete(ip);
      perIp.set(ip, e);
      if (perIp.size > MAX_SOURCES) perIp.delete(perIp.keys().next().value);
      recent(t).push(t);
      if (globalFails.length > GLOBAL_KEEP) globalFails.shift();
    },
    // A success refunds the attempt it was charged for (fail() runs BEFORE the password check, so a
    // parallel burst cannot slip past the lock while scrypt is still running).
    ok: function (ip) {
      perIp.delete(ip);
      globalFails.pop();
    },
    // -> sizes of the bounded state (tests and diagnostics)
    sizes: function () {
      return { sources: perIp.size, globalFails: globalFails.length };
    },
  };
}

// A value bound for the log: control characters (CR, LF, ...) are escaped, so a client-chosen string can
// never start a line of its own in keyflip.log.
function logField(v, max) {
  // eslint-disable-next-line no-control-regex
  const s = String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, function (c) {
    return '\\u' + ('000' + c.charCodeAt(0).toString(16)).slice(-4);
  });
  return max && s.length > max ? s.slice(0, max) : s;
}

// -> the promise, or a rejection after ms when it has not settled by then; onLate() runs right before that rejection
function withTimeout(p, ms, onLate) {
  let timer;
  const limit = new Promise(function (resolve, reject) {
    timer = setTimeout(function () {
      onLate();
      reject(
        new Error(
          'the call did not finish within ' + Math.round(ms / 1000) + ' s; it may still be running on the server',
        ),
      );
    }, ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([p, limit]).finally(function () {
    clearTimeout(timer);
  });
}

// ---- helpers ------------------------------------------------------------------------------------
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

// Fields that hold a credential by name, whatever the value looks like (`x-goog-api-key` in a header that a proxy rule
// sets, `apiKey`). Only the end of the name counts: `tokenKind` and `secretName` say something about one.
const SECRET_FIELD =
  /(?:(?:api|access|session|private)[-_]?key|authorization|cookie|password|passwd|pwd|passphrase|secret|credentials?|token)$/i;
// Fields that hold what a person or a model wrote. Their text gets the rules for free text also when it is one word.
const PROSE_FIELD = /^(?:text|content|context|prompt|result|output|answer|snippet|excerpt|preview|summary|title)$/;
// Fields that hold a command line in pieces, where the name stands in one piece and its value in the next
// (`--password`, `kiraz`).
const ARGV_FIELD = /^(?:cmd|command|args|argv)$/;
// One word that can still name a secret: `API_KEY=kiraz`, `?api_key=kiraz`, `user:kiraz@host`.
const NAMED_WORD = /=|:\/\/[^/\s]*@/;

// owner@example.com -> o…@example.com: accounts stay apart in the answer, the address does not leave the machine.
function maskEmails(s) {
  if (s.indexOf('@') === -1) return s;
  let out = '';
  let at = 0;
  _pii.detect(s, { categories: ['email'] }).forEach(function (m) {
    if (m.start < at) return;
    out += s.slice(at, m.start) + m.match[0] + '…' + m.match.slice(m.match.lastIndexOf('@'));
    at = m.end;
  });
  return out + s.slice(at);
}

// One string on its way out. An identifier (one word) is only checked for the known shapes, because the entropy rules
// would take ids that later calls need. `before`: the pieces of a command line in front of it.
function maskRemote(s, prose, before) {
  let out = redact(s);
  const free = prose || /\s/.test(out);
  if (free) out = _convmask.maskConvOutput(out).text;
  else out = _secretscan.maskSecrets(out).text;
  // Text can hold a secret of no known shape (`password: kiraz`, also in one line of a log or an error), so it gets the
  // rules for text that leaves the machine as well.
  if (free || before || NAMED_WORD.test(out))
    out = _outboundmask.maskOutbound(_secretscan.redactLines(out).text, { before: before }).text;
  return maskEmails(out);
}

function redactResult(v, depth, key, before) {
  const secret = key !== undefined && SECRET_FIELD.test(key);
  if (typeof v === 'string') {
    if (secret && !_secretscan.isEnvRefOrEmpty(v)) return _secretscan.REDACTED;
    return maskRemote(v, key !== undefined && PROSE_FIELD.test(key), before);
  }
  if (!v || typeof v !== 'object') return v;
  if (depth > 64) return null; // nothing leaves unread
  if (Array.isArray(v)) {
    const argv = key !== undefined && ARGV_FIELD.test(key);
    return v.map(function (x, i) {
      return redactResult(x, depth + 1, key, argv && i ? v.slice(Math.max(0, i - 8), i).join(' ') + ' ' : undefined);
    });
  }
  const out = {};
  Object.keys(v).forEach(function (k) {
    // A key can be an account's address too ({ groups: { <account>: [...] } }).
    let name = maskRemote(k, false);
    while (Object.hasOwn(out, name)) name += '′'; // two addresses can look the same once masked
    out[name] = redactResult(v[k], depth + 1, secret ? key : k); // `password: { value: … }`: all of it is the secret
  });
  return out;
}

// The text block of a tool result is its structuredContent as JSON. It is masked as the value it encodes: in the
// JSON text a line break is the two characters \n, so a token at the start of a line would follow an `n` and no
// rule that looks for the start of a word would see it.
function redactContent(c) {
  if (c && c.type === 'text' && typeof c.text === 'string' && /^\s*[{[]/.test(c.text)) {
    let parsed;
    try {
      parsed = JSON.parse(c.text);
    } catch {
      parsed = undefined;
    }
    if (parsed && typeof parsed === 'object')
      return Object.assign({}, c, { text: JSON.stringify(redactResult(parsed, 0), null, 2) });
  }
  return redactResult(c, 0);
}

// Mask secrets and e-mail addresses in what a tool RETURNED (content, structuredContent, every string of an error).
// The tool list is left alone, so tools/list stays byte-identical to stdio.
function redactResponse(r) {
  if (!r || typeof r !== 'object') return r;
  const out = Object.assign({}, r);
  if (out.result && typeof out.result === 'object' && (out.result.content || out.result.structuredContent)) {
    const content = out.result.content;
    out.result = redactResult(Object.assign({}, out.result, { content: undefined }), 0);
    if (content === undefined) delete out.result.content;
    else out.result.content = Array.isArray(content) ? content.map(redactContent) : redactResult(content, 0);
  }
  // Every string of an error (message, data, anything nested), not only its message.
  if (out.error && typeof out.error === 'object') out.error = redactResult(out.error, 0);
  return out;
}

function readBody(req) {
  return new Promise(function (resolve, reject) {
    const chunks = [];
    let size = 0;
    req.on('data', function (c) {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', function () {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

function parseForm(s) {
  const out = Object.create(null);
  new URLSearchParams(s).forEach(function (v, k) {
    if (!(k in out)) out[k] = v;
  });
  return out;
}

function baseHeaders(extra) {
  return Object.assign(
    {
      'Cache-Control': 'no-store',
      Pragma: 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
    extra || {},
  );
}
function sendJson(res, status, obj, extra) {
  const body = JSON.stringify(obj);
  res.writeHead(status, baseHeaders(Object.assign({ 'Content-Type': 'application/json' }, extra || {})));
  res.end(body);
}
function oauthError(res, status, code, desc) {
  sendJson(res, status, { error: code, error_description: desc });
}

// A redirect_uri a public client may register: https anywhere, http only to a loopback host; never a
// fragment. Matching later is redirectMatches().
function validRedirectUri(u) {
  if (typeof u !== 'string' || u.length > 2000) return false;
  let p;
  try {
    p = new URL(u);
  } catch {
    return false;
  }
  if (u.indexOf('#') !== -1 || p.hash) return false; // a bare trailing # has an empty p.hash
  if (p.protocol === 'https:') return true;
  return isLoopbackRedirect(p);
}

function isLoopbackRedirect(p) {
  return p.protocol === 'http:' && (p.hostname === 'localhost' || isLoopback(p.hostname));
}

// Is `uri` one of the registered ones? Exact string equality, with the one exception of RFC 8252 7.3: for a http
// loopback address the PORT is ignored, because a native client (Claude Code) listens on another free port at every
// sign-in and keeps its registration. Scheme, host, path and query still have to be the same.
function redirectMatches(registered, uri) {
  if (typeof uri !== 'string') return false;
  if (registered.indexOf(uri) !== -1) return true;
  if (!validRedirectUri(uri)) return false;
  const portless = function (u) {
    const p = new URL(u);
    if (!isLoopbackRedirect(p) || p.username || p.password) return null;
    p.port = '';
    return p.href;
  };
  const want = portless(uri);
  return (
    want !== null &&
    registered.some(function (r) {
      return validRedirectUri(r) && portless(r) === want;
    })
  );
}

function loginPage(q, client, message) {
  let redirectHost;
  try {
    redirectHost = new URL(q.redirect_uri).host;
  } catch {
    redirectHost = '';
  }
  const hidden = [
    'response_type',
    'client_id',
    'redirect_uri',
    'code_challenge',
    'code_challenge_method',
    'state',
    'scope',
    'resource',
  ]
    .filter(function (k) {
      return q[k] != null;
    })
    .map(function (k) {
      return '<input type="hidden" name="' + esc(k) + '" value="' + esc(q[k]) + '">';
    })
    .join('');
  return (
    '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>keyflip MCP sign-in</title><style>body{font-family:system-ui,sans-serif;max-width:26rem;margin:4rem auto;padding:0 1rem}' +
    'input[type=password]{width:100%;padding:.5rem;font-size:1rem}button{margin-top:1rem;padding:.5rem 1rem;font-size:1rem}' +
    '.err{color:#b00020}.dim{color:#555;font-size:.9rem}</style></head><body>' +
    '<h1>keyflip MCP</h1><p><b>' +
    esc((client && client.name) || 'An MCP client') +
    '</b> asks for access to this keyflip server.</p><p class="dim">After sign-in you go back to <b>' +
    esc(redirectHost) +
    '</b>.</p>' +
    (message ? '<p class="err">' + esc(message) + '</p>' : '') +
    '<form method="post" action="/authorize">' +
    hidden +
    '<label for="pw">Password</label><input id="pw" type="password" name="password" autocomplete="current-password" autofocus required>' +
    '<button type="submit">Allow</button></form></body></html>'
  );
}
function sendHtml(res, status, html, extra) {
  res.writeHead(
    status,
    baseHeaders(
      Object.assign(
        {
          'Content-Type': 'text/html; charset=utf-8',
          // Not 'no-referrer': under it a browser sends `Origin: null` with the form of this very page (Fetch
          // standard), and route() refuses that. 'same-origin' sends nothing to any other site either.
          'Referrer-Policy': 'same-origin',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
          'X-Frame-Options': 'DENY',
        },
        extra || {},
      ),
    ),
  );
  res.end(html);
}

// ---- server -------------------------------------------------------------------------------------
// opts: { port (0 = ephemeral), allowedTools: Set, publicUrl, allowHosts: [], allowOrigins: [], trustProxy,
//         now(), accessTtlMs, staleTracker, callTimeoutMs, handleEnvelope (tests) }
// -> Promise<{ server, port, baseUrl, close() }>
function start(ctx, opts) {
  opts = opts || {};
  if (!mcpauth.hasPassword(ctx)) {
    return Promise.reject(new Error('no login password is set for the remote MCP server — run: keyflip mcp passwd'));
  }
  if (!(opts.allowedTools instanceof Set)) return Promise.reject(new Error('mcphttp: allowedTools (Set) is required'));
  const now =
    typeof opts.now === 'function'
      ? opts.now
      : function () {
          return Date.now();
        };
  const store = mcpauth.createStore(ctx, { now: now, accessTtlMs: opts.accessTtlMs });
  const guard = createGuard(now);
  const sessions = new Map(); // id -> { clientId, lastSeen }
  const stats = { scryptInflight: 0, scryptMaxInflight: 0, scryptCalls: 0, loginsWaiting: 0, loginsMaxWaiting: 0 };
  const checkQueue = []; // resolvers of the attempts that wait for a free password check, oldest first
  let staleMode;
  try {
    staleMode = process.env.KEYFLIP_MCP_CHILD === '1' ? 'off' : _config.get(ctx, 'mcp.staleCode');
  } catch {
    staleMode = 'delegate';
  }
  const callOpts = {
    allowedTools: opts.allowedTools,
    remote: true,
    staleTracker: opts.staleTracker || _mcpstale.createTracker({ disabled: staleMode === 'off' }),
  };
  let chain = Promise.resolve();
  const callTimeoutMs = opts.callTimeoutMs > 0 ? opts.callTimeoutMs : CALL_TIMEOUT_MS;
  const readOnlyTools = new Set(
    mcp.TOOLS.filter(mcpexpose.isReadOnly).map(function (t) {
      return t.name;
    }),
  );
  let overdue = 0; // calls that may change state, were answered with a timeout and still run
  const handleEnvelope = typeof opts.handleEnvelope === 'function' ? opts.handleEnvelope : mcp.handleEnvelope;
  const cfg = { baseUrl: null, resource: null, hosts: new Set(), origins: new Set() };

  // An empty entry would let a request with an empty Host or Origin through the guard in route(). The CLI
  // refuses it too; this holds for every other caller.
  function allow(set, value, what) {
    if (
      typeof value !== 'string' ||
      !value
        .replace(/^https?:(?:\/\/|$)/i, '')
        .replace(/:\d*$/, '')
        .trim()
    )
      throw new Error('mcphttp: an empty ' + what + ' is not allowed');
    set.add(value.toLowerCase());
  }

  function configure(port) {
    const local = ['127.0.0.1:' + port, 'localhost:' + port, '[::1]:' + port];
    local.forEach(function (h) {
      cfg.hosts.add(h);
      cfg.origins.add('http://' + h);
    });
    let pub = null;
    if (opts.publicUrl != null) {
      if (!String(opts.publicUrl).trim()) throw new Error('--public-url must not be empty');
      pub = new URL(opts.publicUrl);
      const local = isLoopback(pub.hostname) || pub.hostname === 'localhost';
      if (pub.protocol !== 'https:' && !(pub.protocol === 'http:' && local))
        throw new Error('--public-url must be https');
    }
    const extra = (opts.allowHosts || []).slice();
    if (pub) {
      allow(cfg.hosts, pub.host, 'host');
      allow(cfg.origins, pub.origin, 'origin');
      if (pub.protocol === 'https:') extra.push(pub.host);
    }
    extra.forEach(function (h) {
      allow(cfg.hosts, h, 'host');
      const host = h.toLowerCase();
      if (host.indexOf(':') === -1 || host.endsWith(']')) cfg.hosts.add(host + ':443');
      allow(cfg.origins, 'https://' + host.replace(/:443$/, ''), 'origin');
    });
    (opts.allowOrigins || []).forEach(function (o) {
      allow(cfg.origins, typeof o === 'string' ? o.replace(/\/+$/, '') : o, 'origin');
    });
    cfg.baseUrl = pub ? pub.origin : 'http://127.0.0.1:' + port;
    cfg.resource = cfg.baseUrl + '/mcp';
  }

  function clientIp(req) {
    return sourceOf(req.socket.remoteAddress, req.headers['x-forwarded-for'], opts.trustProxy);
  }

  function resourceMetadataUrl() {
    return cfg.baseUrl + '/.well-known/oauth-protected-resource';
  }
  function unauthorized(res, hadToken) {
    let h = 'Bearer resource_metadata="' + resourceMetadataUrl() + '"';
    if (hadToken) h += ', error="invalid_token"';
    sendJson(
      res,
      401,
      { error: 'unauthorized', error_description: 'a valid bearer token is required' },
      {
        'WWW-Authenticate': h,
      },
    );
  }
  function resourceOk(r) {
    if (r == null || r === '') return true;
    const v = String(r).replace(/\/+$/, '');
    return v === cfg.resource || v === cfg.baseUrl;
  }

  // ---- OAuth endpoints ----
  function metaAS(res) {
    sendJson(res, 200, {
      issuer: cfg.baseUrl,
      authorization_endpoint: cfg.baseUrl + '/authorize',
      token_endpoint: cfg.baseUrl + '/token',
      registration_endpoint: cfg.baseUrl + '/register',
      revocation_endpoint: cfg.baseUrl + '/revoke',
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['mcp'],
      authorization_response_iss_parameter_supported: true, // RFC 9207: redirectWith always gets `iss`
    });
  }
  function metaPR(res) {
    sendJson(res, 200, {
      resource: cfg.resource,
      authorization_servers: [cfg.baseUrl],
      bearer_methods_supported: ['header'],
      scopes_supported: ['mcp'],
      resource_name: 'keyflip',
    });
  }

  async function register(req, res) {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return oauthError(res, 400, 'invalid_client_metadata', 'body must be JSON');
    }
    const uris = body && body.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 5 || !uris.every(validRedirectUri))
      return oauthError(res, 400, 'invalid_redirect_uri', 'redirect_uris: 1-5 https (or loopback http) URIs');
    const method = body.token_endpoint_auth_method || 'none';
    if (method !== 'none')
      return oauthError(res, 400, 'invalid_client_metadata', 'only public clients (token_endpoint_auth_method none)');
    const name = typeof body.client_name === 'string' ? body.client_name.slice(0, 100) : null;
    let r;
    try {
      r = store.registerClient({ name: name, redirectUris: uris, from: sourceGroup(clientIp(req)) });
    } catch (e) {
      return oauthError(res, 503, 'temporarily_unavailable', e.message);
    }
    logmod.log('mcp-http register client=' + logField(r.clientId));
    sendJson(res, 201, {
      client_id: r.clientId,
      client_id_issued_at: Math.floor(r.client.createdAt / 1000),
      client_name: name || undefined,
      redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
  }

  function redirectWith(res, redirectUri, params) {
    const u = new URL(redirectUri);
    Object.keys(params).forEach(function (k) {
      if (params[k] != null) u.searchParams.set(k, params[k]);
    });
    res.writeHead(302, baseHeaders({ Location: u.toString() }));
    res.end();
  }

  // Validate the authorization request. Every error is shown, never redirected: registration is open, so before the
  // password anyone could register a client and use a link to this server to send people to an address of theirs
  // (an open redirector, RFC 9700 4.11.2).
  function checkAuthorize(res, q) {
    const client = store.getClient(q.client_id);
    if (!client) {
      sendHtml(res, 400, '<p>Unknown client.</p>');
      return null;
    }
    if (!redirectMatches(client.redirectUris, q.redirect_uri)) {
      sendHtml(res, 400, '<p>redirect_uri does not match the registered one.</p>');
      return null;
    }
    const refuse = function (err, desc) {
      sendHtml(res, 400, '<p>' + esc(err) + ': ' + esc(desc) + '.</p>');
      return null;
    };
    if (q.response_type !== 'code') return refuse('unsupported_response_type', 'response_type must be code');
    if (
      q.code_challenge_method !== 'S256' ||
      typeof q.code_challenge !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge)
    )
      return refuse('invalid_request', 'PKCE with code_challenge_method S256 is required');
    if (!resourceOk(q.resource)) return refuse('invalid_target', 'unknown resource');
    return client;
  }

  async function authorizeGet(req, res, url) {
    const q = Object.create(null);
    url.searchParams.forEach(function (v, k) {
      if (!(k in q)) q[k] = v;
    });
    const client = checkAuthorize(res, q);
    if (!client) return;
    sendHtml(res, 200, loginPage(q, client, null));
  }

  // Sleep `ms`, then wait for one of the MAX_SCRYPT_INFLIGHT places; on return the place is taken.
  async function waitForCheck(ms) {
    stats.loginsWaiting++;
    if (stats.loginsWaiting > stats.loginsMaxWaiting) stats.loginsMaxWaiting = stats.loginsWaiting;
    if (ms > 0)
      await new Promise(function (r) {
        setTimeout(r, ms);
      });
    if (stats.scryptInflight < MAX_SCRYPT_INFLIGHT) stats.scryptInflight++;
    else
      await new Promise(function (r) {
        checkQueue.push(r);
      });
    stats.loginsWaiting--;
  }

  async function authorizePost(req, res) {
    let q;
    try {
      q = parseForm(await readBody(req));
    } catch {
      return sendHtml(res, 400, '<p>Bad request.</p>');
    }
    const client = checkAuthorize(res, q);
    if (!client) return;
    const ip = clientIp(req);
    const source = sourceGroup(ip);
    const wait = guard.wait(source);
    if (wait > 0) {
      logmod.log('mcp-http login refused (locked) ip=' + logField(ip));
      return sendHtml(res, 429, loginPage(q, client, 'Too many attempts. Try again later.'), {
        'Retry-After': String(Math.ceil(wait / 1000)),
      });
    }
    // A burst of failures anywhere slows every attempt, and scrypt costs 128 MB and real CPU, so at most
    // MAX_SCRYPT_INFLIGHT checks run at once: an attempt may have to wait for either. Whether it gets a place is
    // decided BEFORE it is charged, so an attempt whose password is never checked leaves no failure behind.
    const slow = guard.slow(1);
    const mustWait = slow > 0 || stats.scryptInflight >= MAX_SCRYPT_INFLIGHT;
    if (mustWait && stats.loginsWaiting >= MAX_LOGINS_WAITING) {
      logmod.log('mcp-http login refused (busy) ip=' + logField(ip));
      return sendHtml(res, 429, loginPage(q, client, 'Too many attempts at once. Try again.'), {
        'Retry-After': String(Math.max(1, Math.ceil(slow / 1000))),
      });
    }
    // Charge the attempt before any await, so a parallel burst from one source locks that source while its first
    // checks still run; a correct password refunds it below.
    guard.fail(source);
    if (mustWait) await waitForCheck(slow);
    else stats.scryptInflight++;
    stats.scryptCalls++;
    if (stats.scryptInflight > stats.scryptMaxInflight) stats.scryptMaxInflight = stats.scryptInflight;
    let ok;
    try {
      ok = await store.verifyPassword(q.password || '');
    } finally {
      // Hand the place to the oldest waiting attempt, or free it.
      const next = checkQueue.shift();
      if (next) next();
      else stats.scryptInflight--;
    }
    if (!ok) {
      logmod.log('mcp-http login failed ip=' + logField(ip) + ' client=' + logField(q.client_id, 200));
      return sendHtml(res, 401, loginPage(q, client, 'Wrong password.'));
    }
    guard.ok(source);
    const code = store.issueCode({
      clientId: q.client_id,
      redirectUri: q.redirect_uri,
      challenge: q.code_challenge,
      resource: q.resource || cfg.resource,
    });
    logmod.log('mcp-http login ok client=' + logField(q.client_id, 200));
    redirectWith(res, q.redirect_uri, { code: code, state: q.state, iss: cfg.baseUrl });
  }

  async function token(req, res) {
    let f;
    try {
      f = parseForm(await readBody(req));
    } catch {
      return oauthError(res, 400, 'invalid_request', 'bad body');
    }
    if (f.grant_type === 'authorization_code') {
      const g = store.consumeCode(f.code);
      if (!g) return oauthError(res, 400, 'invalid_grant', 'code is invalid, used or expired');
      if (g.clientId !== f.client_id || g.redirectUri !== f.redirect_uri)
        return oauthError(res, 400, 'invalid_grant', 'client_id or redirect_uri does not match');
      if (!mcpauth.pkceOk(f.code_verifier, g.challenge))
        return oauthError(res, 400, 'invalid_grant', 'PKCE check failed');
      if (f.resource && !resourceOk(f.resource)) return oauthError(res, 400, 'invalid_target', 'unknown resource');
      const t = store.issueTokens(g.clientId, g.resource);
      t.scope = 'mcp';
      return sendJson(res, 200, t);
    }
    if (f.grant_type === 'refresh_token') {
      const t = store.refresh(f.refresh_token, f.client_id);
      if (!t) return oauthError(res, 400, 'invalid_grant', 'refresh token is invalid, used or expired');
      t.scope = 'mcp';
      return sendJson(res, 200, t);
    }
    return oauthError(res, 400, 'unsupported_grant_type', 'authorization_code or refresh_token');
  }

  async function revoke(req, res) {
    let f;
    try {
      f = parseForm(await readBody(req));
    } catch {
      return oauthError(res, 400, 'invalid_request', 'bad body');
    }
    if (store.revoke(f.token)) logmod.log('mcp-http revoke');
    // RFC 7009: 200 whether or not the token was known.
    res.writeHead(200, baseHeaders());
    res.end();
  }

  // ---- MCP endpoint ----
  // `sessions` is kept in least-recently-used order (a used session is moved to the end), so at MAX_SESSIONS
  // the session dropped is the one idle longest, never an active one pushed out by a burst of initialize.
  function pruneSessions() {
    const t = now();
    sessions.forEach(function (s, id) {
      if (s.lastSeen + SESSION_IDLE_MS <= t) sessions.delete(id);
    });
    while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
  }

  // A tools/call of anything but a known read-only tool.
  function mayChangeState(m) {
    return !!m && m.method === 'tools/call' && !readOnlyTools.has(m.params && m.params.name);
  }

  // The answer to calls that have to wait for an overdue one: an error for every message that has an id.
  function busyAnswer(parsed) {
    const errors = (Array.isArray(parsed) ? parsed : [parsed])
      .filter(function (m) {
        return m && m.id !== undefined;
      })
      .map(function (m) {
        const message =
          'not run: an earlier call that ran out of time is still running on the server; try again when it has ' +
          'finished, or restart the server if it hangs';
        return { jsonrpc: '2.0', id: m.id, error: { code: -32000, message: message } };
      });
    if (!errors.length) return null;
    return Array.isArray(parsed) ? errors : errors[0];
  }

  async function mcpPost(req, res, principal) {
    let raw;
    try {
      raw = await readBody(req);
    } catch (e) {
      return sendJson(res, e.status || 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: e.message } });
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
    }
    const msgs = Array.isArray(parsed) ? parsed : [parsed];
    const isInit = msgs.some(function (m) {
      return m && m.method === 'initialize';
    });
    // `initialize` negotiates the version in its body, so a client that already names a newer one in the header gets
    // an answer it can go on with. For anything else a 400 that is no error of the 2026-07-28 revision tells a client
    // of that revision to fall back to `initialize`.
    const pv = req.headers['mcp-protocol-version'];
    if (!isInit && pv && mcp.SUPPORTED_VERSIONS.indexOf(String(pv)) === -1)
      return sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'unsupported MCP-Protocol-Version' },
      });
    pruneSessions();
    let sid = req.headers['mcp-session-id'];
    const extra = {};
    if (isInit) {
      if (msgs.length !== 1)
        return sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'initialize must be sent alone' },
        });
      sid = crypto.randomUUID();
      sessions.set(sid, { clientId: principal.clientId, lastSeen: now() });
      pruneSessions();
      extra['Mcp-Session-Id'] = sid;
    } else {
      if (!sid)
        return sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Mcp-Session-Id header is required' },
        });
      const s = sessions.get(String(sid));
      if (!s || s.clientId !== principal.clientId)
        return sendJson(res, 404, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'session not found' } });
      s.lastSeen = now();
      sessions.delete(String(sid));
      sessions.set(String(sid), s);
    }
    msgs.forEach(function (m) {
      if (m && m.method === 'tools/call') {
        const name = m.params && typeof m.params.name === 'string' ? logField(m.params.name, 100) : '?';
        logmod.log('mcp-http call client=' + logField(principal.clientId) + ' tool=' + name);
      }
    });
    // Same strict ordering as stdio: this server mutates machine state. One global chain on purpose (calls
    // of different sessions touch the same accounts and config). A call that outlives callTimeoutMs is
    // answered with an error and releases the chain, so one hung tools/call cannot block every client. It
    // cannot be cancelled, so while it runs no other call that may change state starts next to it.
    const changes = msgs.some(mayChangeState);
    const run = chain.then(function () {
      if (changes && overdue > 0) return busyAnswer(parsed);
      const call = Promise.resolve().then(function () {
        return handleEnvelope(ctx, parsed, callOpts);
      });
      return withTimeout(call, callTimeoutMs, function () {
        if (!changes) return;
        const settled = function () {
          overdue--;
        };
        overdue++;
        call.then(settled, settled);
      });
    });
    chain = run.catch(function () {});
    let result;
    try {
      result = await run;
    } catch (e) {
      const rid = !Array.isArray(parsed) && parsed && parsed.id !== undefined ? parsed.id : null;
      result = { jsonrpc: '2.0', id: rid, error: { code: -32603, message: (e && e.message) || 'internal error' } };
    }
    if (!result) {
      res.writeHead(202, baseHeaders(extra));
      return res.end();
    }
    result = Array.isArray(result) ? result.map(redactResponse) : redactResponse(result);
    const accept = String(req.headers.accept || '');
    if (accept.indexOf('text/event-stream') !== -1 && accept.indexOf('application/json') === -1) {
      res.writeHead(200, baseHeaders(Object.assign({ 'Content-Type': 'text/event-stream' }, extra)));
      res.end('event: message\ndata: ' + JSON.stringify(result) + '\n\n');
      return;
    }
    sendJson(res, 200, result, extra);
  }

  function authenticate(req) {
    const h = req.headers.authorization;
    if (typeof h !== 'string') return { token: false, principal: null };
    const m = /^Bearer\s+([A-Za-z0-9._~+/=-]+)\s*$/i.exec(h);
    if (!m) return { token: true, principal: null };
    return { token: true, principal: store.authenticate(m[1]) };
  }

  async function route(req, res) {
    // DNS-rebinding guard first: unknown Host or Origin never reaches anything else.
    const host = String(req.headers.host || '').toLowerCase();
    if (!cfg.hosts.has(host)) return sendJson(res, 403, { error: 'forbidden', error_description: 'host not allowed' });
    const origin = req.headers.origin;
    if (origin != null && !cfg.origins.has(String(origin).toLowerCase()))
      return sendJson(res, 403, { error: 'forbidden', error_description: 'origin not allowed' });
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    const m = req.method;
    if (
      m === 'GET' &&
      (p === '/.well-known/oauth-protected-resource' || p === '/.well-known/oauth-protected-resource/mcp')
    )
      return metaPR(res);
    if (
      m === 'GET' &&
      (p === '/.well-known/oauth-authorization-server' || p === '/.well-known/oauth-authorization-server/mcp')
    )
      return metaAS(res);
    if (m === 'POST' && p === '/register') return register(req, res);
    if (m === 'GET' && p === '/authorize') return authorizeGet(req, res, url);
    if (m === 'POST' && p === '/authorize') return authorizePost(req, res);
    if (m === 'POST' && p === '/token') return token(req, res);
    if (m === 'POST' && p === '/revoke') return revoke(req, res);
    if (p === '/mcp') {
      const a = authenticate(req);
      if (!a.principal) return unauthorized(res, a.token);
      if (m === 'POST') return mcpPost(req, res, a.principal);
      if (m === 'DELETE') {
        const sid = req.headers['mcp-session-id'];
        const s = sid && sessions.get(String(sid));
        if (!s || s.clientId !== a.principal.clientId) return sendJson(res, 404, { error: 'session not found' });
        sessions.delete(String(sid));
        res.writeHead(204, baseHeaders());
        return res.end();
      }
      // No server-initiated stream: this server never sends requests or notifications on its own.
      res.writeHead(405, baseHeaders({ Allow: 'POST, DELETE' }));
      return res.end();
    }
    sendJson(res, 404, { error: 'not_found' });
  }

  const server = http.createServer(function (req, res) {
    route(req, res).catch(function (e) {
      try {
        if (!res.headersSent) sendJson(res, e && e.status ? e.status : 500, { error: 'server_error' });
        else res.end();
      } catch {
        /* peer gone */
      }
    });
  });
  return new Promise(function (resolve, reject) {
    server.once('error', reject);
    server.listen(opts.port != null ? opts.port : 8797, '127.0.0.1', function () {
      server.removeListener('error', reject);
      // A lasting listener: a later server error (an accept failure such as EMFILE) is logged and never
      // throws, so it cannot end the process. Only the code is written, never a request, header or token.
      server.on('error', function (e) {
        logmod.log('mcp-http server error code=' + logField(e && e.code ? e.code : 'unknown', 100));
      });
      const port = server.address().port;
      try {
        configure(port);
      } catch (e) {
        server.close();
        return reject(e);
      }
      logmod.log('mcp-http started port=' + port + ' tools=' + opts.allowedTools.size);
      resolve({
        server: server,
        port: port,
        baseUrl: cfg.baseUrl,
        resource: cfg.resource,
        stats: stats,
        close: function () {
          return new Promise(function (r) {
            server.close(function () {
              r();
            });
            if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
          });
        },
      });
    });
  });
}

export { start, createGuard, validRedirectUri, redactResponse, sourceOf, sourceGroup };
