// Credentials of the REMOTE MCP server (`keyflip mcp --http`). Nothing here touches src/oauth.js
// (that module refreshes Claude account tokens); this is keyflip's own single-user login.
//
// Two files under <configDir>/mcp-remote/ (a secret dir: never versioned, backed up or synced — see
// secretpaths.js), both 0600:
//   auth.json   written by the CLI only: the login password (scrypt + salt) and the static bearer tokens
//               (`keyflip mcp token new`). `epoch` grows on every password change, which invalidates
//               every OAuth grant issued under the old password.
//   oauth.json  written by the server only: registered OAuth clients and the issued access/refresh
//               tokens. Splitting by writer means the CLI and a running server never overwrite each
//               other's changes.
// Only SHA-256 hashes of tokens are stored; a token is shown once, when it is made. Lookups go by the
// hash of the presented token, so no comparison ever runs on the secret itself; the password and the
// PKCE verifier are checked with crypto.timingSafeEqual.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { atomicWrite } from './fsutil.js';
import * as _ownergate from './ownergate.js';

const DIR = 'mcp-remote';
const ACCESS_TTL_MS = 60 * 60 * 1000; // 1 h
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days, rotated on every use
const CODE_TTL_MS = 60 * 1000;
const MIN_PASSWORD = 12;
// N=2^17 (128 MiB, about 0.2 s here) is the OWASP minimum for scrypt. The login is rare and online guesses
// are limited by the per-source lockout and the 2-at-once limit, so the cost is paid by the owner only a
// few times. A stored hash keeps the N it was made with (verifyPassword reads it back), so a password set
// before this change still works until the next `keyflip mcp passwd`.
const SCRYPT = { N: 1 << 17, r: 8, p: 1, keylen: 32 };
// Most memory and rounds a stored hash may ask for (8 times today's cost): the numbers come from a file, and scrypt
// throws on a memory limit past a safe integer, or tries to take whatever it is told.
const SCRYPT_MAX_MEM = 1024 * 1024 * 1024;
const SCRYPT_MAX_P = 16;
const MAX_CLIENTS = 50;
const MAX_SPENT = 500;

function dir(ctx) {
  return path.join(ctx.configDir, DIR);
}
function authPath(ctx) {
  return path.join(dir(ctx), 'auth.json');
}
function oauthPath(ctx) {
  return path.join(dir(ctx), 'oauth.json');
}

function readJson(file, fallback) {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : fallback;
  } catch {
    return fallback;
  }
}
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(path.dirname(file), 0o700);
  } catch {
    /* best effort (Windows) */
  }
  atomicWrite(file, JSON.stringify(obj, null, 2) + '\n', 0o600);
}

function sha256hex(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}
function randomToken(prefix) {
  return prefix + crypto.randomBytes(32).toString('base64url');
}
// Constant-time equality of two stored hex digests (anything that is not a string of equal byte length is no
// match). The byte lengths are compared, not the string lengths: a damaged entry with a multi-byte character has
// as many characters as a digest but more bytes, and timingSafeEqual throws a RangeError on unequal buffers.
function hashEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  if (!x.length || x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}
function safeEqual(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

// ---- auth.json (CLI-owned) ----------------------------------------------------------------------

function loadAuth(ctx) {
  const a = readJson(authPath(ctx), {});
  return {
    password: a.password && typeof a.password === 'object' ? a.password : null,
    epoch: typeof a.epoch === 'number' ? a.epoch : 0,
    tokens: Array.isArray(a.tokens) ? a.tokens : [],
  };
}
function saveAuth(ctx, a) {
  writeJson(authPath(ctx), a);
}

// The stored password hash as bytes, or null when it is not a whole hash. The length matters: a damaged value can
// decode to no bytes at all ('==='), and scrypt asked for zero bytes "matches" it for every password.
function storedHash(p) {
  if (!p || typeof p.salt !== 'string' || !p.salt || typeof p.hash !== 'string') return null;
  // scrypt throws on parameters outside these
  if (![p.N, p.r, p.p].every((n) => Number.isSafeInteger(n) && n > 0) || p.N < 2 || !Number.isInteger(Math.log2(p.N)))
    return null;
  if (128 * p.N * p.r > SCRYPT_MAX_MEM || p.p > SCRYPT_MAX_P) return null;
  const want = Buffer.from(p.hash, 'base64');
  return want.length === SCRYPT.keylen ? want : null;
}

function hasPassword(ctx) {
  return storedHash(loadAuth(ctx).password) !== null;
}

function setPassword(ctx, password) {
  const pw = String(password == null ? '' : password);
  if (pw.length < MIN_PASSWORD) throw new Error('the password needs at least ' + MIN_PASSWORD + ' characters');
  _ownergate.need(ctx, 'remote', 'mcp-password', 'a login password for remote MCP');
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: 128 * SCRYPT.N * SCRYPT.r * 2,
  });
  const a = loadAuth(ctx);
  a.password = {
    alg: 'scrypt',
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    salt: salt.toString('base64'),
    hash: hash.toString('base64'),
    setAt: new Date().toISOString(),
  };
  a.epoch = (a.epoch || 0) + 1;
  saveAuth(ctx, a);
}

// Async so a slow scrypt never blocks the event loop of the server.
function verifyPassword(ctx, password) {
  const p = loadAuth(ctx).password;
  return new Promise(function (resolve) {
    const want = storedHash(p);
    if (!p || !want) return resolve(false);
    crypto.scrypt(
      String(password == null ? '' : password),
      Buffer.from(p.salt, 'base64'),
      want.length,
      { N: p.N, r: p.r, p: p.p, maxmem: 128 * p.N * p.r * 2 },
      function (err, got) {
        if (err || got.length !== want.length) return resolve(false);
        resolve(crypto.timingSafeEqual(got, want));
      },
    );
  });
}

function newStaticToken(ctx, name) {
  _ownergate.need(ctx, 'remote', 'mcp-token', 'a new access token for remote MCP');
  const token = randomToken('kfs_');
  const a = loadAuth(ctx);
  const id = crypto.randomBytes(4).toString('hex');
  a.tokens.push({
    id: id,
    name: name ? String(name).slice(0, 64) : null,
    hash: sha256hex(token),
    createdAt: new Date().toISOString(),
  });
  saveAuth(ctx, a);
  return { id: id, token: token };
}
function listStaticTokens(ctx) {
  return loadAuth(ctx).tokens.map(function (t) {
    return { id: t.id, name: t.name || null, createdAt: t.createdAt || null };
  });
}
function revokeStaticToken(ctx, id) {
  const a = loadAuth(ctx);
  const before = a.tokens.length;
  a.tokens = a.tokens.filter(function (t) {
    return t.id !== String(id);
  });
  if (a.tokens.length === before) return false;
  saveAuth(ctx, a);
  return true;
}

// ---- runtime store (server-owned oauth.json + in-memory auth codes) ------------------------------

function createStore(ctx, opts) {
  opts = opts || {};
  const now =
    typeof opts.now === 'function'
      ? opts.now
      : function () {
          return Date.now();
        };
  const accessTtl = opts.accessTtlMs || ACCESS_TTL_MS;
  const refreshTtl = opts.refreshTtlMs || REFRESH_TTL_MS;
  const codes = new Map(); // codeHash -> grant (60 s, one use)
  let authCache = null;
  let authMtime = null;

  function auth() {
    let m;
    try {
      const st = fs.statSync(authPath(ctx));
      m = st.mtimeMs + ':' + st.ino + ':' + st.size;
    } catch {
      m = 'none';
    }
    if (!authCache || m !== authMtime) {
      authCache = loadAuth(ctx);
      authMtime = m;
    }
    return authCache;
  }
  function loadO() {
    const o = readJson(oauthPath(ctx), {});
    return {
      clients: o.clients && typeof o.clients === 'object' ? o.clients : {},
      access: o.access && typeof o.access === 'object' ? o.access : {},
      refresh: o.refresh && typeof o.refresh === 'object' ? o.refresh : {},
      spent: o.spent && typeof o.spent === 'object' ? o.spent : {},
    };
  }
  function saveO(o) {
    const t = now();
    // Drop expired entries on every write so the file never grows without bound.
    Object.keys(o.access).forEach(function (k) {
      if (o.access[k].exp <= t) delete o.access[k];
    });
    Object.keys(o.refresh).forEach(function (k) {
      if (o.refresh[k].exp <= t) delete o.refresh[k];
    });
    writeJson(oauthPath(ctx), o);
  }

  function registerClient(meta) {
    const o = loadO();
    const ids = Object.keys(o.clients);
    if (ids.length >= MAX_CLIENTS) {
      // Evict a client that holds no live refresh token, so open registration cannot lock the owner out by filling the
      // table: the oldest one of the source that registered the most of them. Were it the oldest of all, a stranger's
      // registrations would push out the owner's client while the owner is still typing the password.
      const live = new Set(
        Object.keys(o.refresh).map(function (k) {
          return o.refresh[k].clientId;
        }),
      );
      const perSource = new Map();
      const from = function (id) {
        return o.clients[id].from || '';
      };
      const idle = ids.filter(function (id) {
        return !live.has(id);
      });
      idle.forEach(function (id) {
        perSource.set(from(id), (perSource.get(from(id)) || 0) + 1);
      });
      idle.sort(function (x, y) {
        return perSource.get(from(y)) - perSource.get(from(x)) || o.clients[x].createdAt - o.clients[y].createdAt;
      });
      if (!idle.length) throw new Error('too many registered clients');
      delete o.clients[idle[0]];
    }
    const id = 'kfc_' + crypto.randomBytes(16).toString('hex');
    o.clients[id] = {
      name: meta.name || null,
      redirectUris: meta.redirectUris.slice(),
      createdAt: now(),
      from: meta.from || undefined,
    };
    saveO(o);
    return { clientId: id, client: o.clients[id] };
  }
  function getClient(id) {
    if (typeof id !== 'string') return null;
    const o = loadO();
    return Object.prototype.hasOwnProperty.call(o.clients, id) ? o.clients[id] : null;
  }

  function issueCode(grant) {
    const code = randomToken('kfo_');
    codes.forEach(function (g, k) {
      if (g.exp <= now()) codes.delete(k);
    });
    codes.set(sha256hex(code), Object.assign({}, grant, { exp: now() + CODE_TTL_MS, epoch: auth().epoch }));
    return code;
  }
  // One use: the code is deleted on the first exchange attempt, right or wrong.
  function consumeCode(code) {
    const k = sha256hex(code || '');
    const g = codes.get(k);
    codes.delete(k);
    // A code from before a password change is as dead as the tokens of that password.
    if (!g || g.exp <= now() || g.epoch !== auth().epoch) return null;
    return g;
  }

  function issueTokens(clientId, resource, family) {
    const o = loadO();
    const at = randomToken('kfa_');
    const rt = randomToken('kfr_');
    const fam = family || crypto.randomBytes(8).toString('hex');
    const ep = auth().epoch;
    o.access[sha256hex(at)] = {
      clientId: clientId,
      exp: now() + accessTtl,
      family: fam,
      epoch: ep,
      resource: resource,
    };
    o.refresh[sha256hex(rt)] = {
      clientId: clientId,
      exp: now() + refreshTtl,
      family: fam,
      epoch: ep,
      resource: resource,
    };
    saveO(o);
    return { access_token: at, token_type: 'Bearer', expires_in: Math.floor(accessTtl / 1000), refresh_token: rt };
  }

  // A spent entry is { family, at }; older files hold the bare family string (counted as the oldest).
  function spentFamily(v) {
    return typeof v === 'string' ? v : v && typeof v.family === 'string' ? v.family : null;
  }
  function spentAt(v) {
    return v && typeof v === 'object' && typeof v.at === 'number' ? v.at : 0;
  }
  // Keep the newest MAX_SPENT entries: drop the oldest by timestamp, never by object key order.
  function pruneSpent(o) {
    const keys = Object.keys(o.spent);
    if (keys.length <= MAX_SPENT) return;
    keys.sort(function (x, y) {
      return spentAt(o.spent[x]) - spentAt(o.spent[y]);
    });
    keys.slice(0, keys.length - MAX_SPENT).forEach(function (k) {
      delete o.spent[k];
    });
  }

  function revokeFamily(o, fam) {
    ['access', 'refresh'].forEach(function (kind) {
      Object.keys(o[kind]).forEach(function (k) {
        if (o[kind][k].family === fam) delete o[kind][k];
      });
    });
  }

  // Rotating refresh: the presented token is spent. A spent token presented again means it leaked, so
  // the whole family (every access/refresh token descended from that login) is revoked.
  function refresh(rt, clientId) {
    const o = loadO();
    const k = sha256hex(rt || '');
    const r = o.refresh[k];
    if (!r) {
      const spentFam = spentFamily(o.spent[k]);
      if (spentFam) {
        revokeFamily(o, spentFam);
        saveO(o);
      }
      return null;
    }
    delete o.refresh[k];
    o.spent[k] = { family: r.family, at: now() };
    pruneSpent(o);
    if (r.exp <= now() || r.clientId !== clientId || r.epoch !== auth().epoch) {
      saveO(o);
      return null;
    }
    saveO(o);
    return issueTokens(r.clientId, r.resource, r.family);
  }

  function revoke(token) {
    const o = loadO();
    const k = sha256hex(token || '');
    const hit = o.access[k] || o.refresh[k];
    if (!hit) return false;
    revokeFamily(o, hit.family);
    saveO(o);
    return true;
  }

  // -> { kind: 'oauth'|'static', clientId } or null
  function authenticate(bearer) {
    if (typeof bearer !== 'string' || !bearer) return null;
    const k = sha256hex(bearer);
    if (bearer.indexOf('kfs_') === 0) {
      const t = auth().tokens.filter(function (x) {
        return hashEqual(x.hash, k);
      })[0];
      return t ? { kind: 'static', clientId: 'static:' + t.id } : null;
    }
    if (bearer.indexOf('kfa_') !== 0) return null;
    const o = loadO();
    const a = o.access[k];
    if (!a || a.exp <= now() || a.epoch !== auth().epoch) return null;
    return { kind: 'oauth', clientId: a.clientId };
  }

  return {
    registerClient: registerClient,
    getClient: getClient,
    issueCode: issueCode,
    consumeCode: consumeCode,
    issueTokens: issueTokens,
    refresh: refresh,
    revoke: revoke,
    authenticate: authenticate,
    verifyPassword: function (pw) {
      return verifyPassword(ctx, pw);
    },
  };
}

// PKCE S256: base64url(sha256(verifier)) === challenge, verifier 43..128 unreserved chars (RFC 7636).
function pkceOk(verifier, challenge) {
  if (typeof verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  if (typeof challenge !== 'string' || !challenge) return false;
  const want = crypto.createHash('sha256').update(verifier).digest('base64url');
  return safeEqual(want, challenge);
}

export {
  DIR,
  MIN_PASSWORD,
  ACCESS_TTL_MS,
  authPath,
  oauthPath,
  hasPassword,
  setPassword,
  verifyPassword,
  newStaticToken,
  listStaticTokens,
  revokeStaticToken,
  createStore,
  pkceOk,
  safeEqual,
};
