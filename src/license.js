// LICENSE: offline, phone-home-free license verification + tier gating for the
// open-core paywall. A license is a signed TOKEN carrying { tier, email, expiry,
// issued }. It is signed with the maintainer's Ed25519 PRIVATE key at release
// time; only the PUBLIC key ships (PUBKEY_B64 below), so the client can VERIFY a
// license entirely offline but can never MINT one. verify() checks the Ed25519
// signature over a canonical JSON of the payload plus expiry — no network, ever.
// State lives at <configDir>/license.json (0600). Effective tier collapses to
// 'free' whenever there is no license, the signature is bad, or it has expired,
// so a paid feature is enabled ONLY by a genuine, unexpired, sufficiently-tiered
// license. Pure w.r.t. ctx (paths + injectable now) so tests need no real time.
//
// Two softer edges, both decided on this machine and both without a network call:
//   * grace: a genuine license keeps its tier for GRACE_DAYS after its expiry, so a late renewal does not
//     stop anyone's work. `valid` is false the whole time, and every surface says when the grace ends.
//   * trial: `keyflip license trial` gives the pro tier for TRIAL_DAYS, once. It is a local file: whoever
//     deletes it can start again. That is the price of not phoning home, and it is accepted.
// All of it, and the value ledger below, is inert while enforcement is off (the default).
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { atomicWrite, readJsonForWrite } from './fsutil.js';

// The release VERIFYING key: single-line base64 of an Ed25519 SPKI DER (exactly
// the shape src/fleet.js publishes). It is the PUBLIC half of the issuer keypair —
// the matching PRIVATE key lives only at issuer/private/issuer.key (mode 0600,
// gitignored) and never ships in any artifact. A client can therefore VERIFY a
// license fully offline but can never MINT one.
//
// Generated with `node issuer/keygen.js`. ROTATE by generating a new keypair and
// replacing this one line — but note that every license signed by the old key
// stops verifying the moment you do, so reissue the affected customers first.
// Fail-closed: an unparseable key here makes verify() answer 'no-pubkey' and
// every effective tier collapse to 'free', so a broken release locks nothing
// open — it locks everything shut. Paywall enforcement itself is a separate
// switch (KEYFLIP_LICENSING, below) and is OFF unless explicitly enabled.
const PUBKEY_B64 = 'MCowBQYDK2VwAyEAem3b9ybdmIiW0h/gq3FqLz1q0aDDUrIsZMw6Beq6rxM=';

let PUBLIC_KEY_B64 = PUBKEY_B64;
let _pubCache = null; // cached KeyObject
let _pubCacheFor = null; // the b64 it was built from (invalidate on change)

// Swap the verifying key (release build patches PUBKEY_B64; tests inject a
// throwaway public key so they can mint + verify with their own keypair).
function setPublicKey(b64) {
  PUBLIC_KEY_B64 = String(b64 == null ? '' : b64);
  _pubCache = null;
  _pubCacheFor = null;
}
function getPublicKeyB64() {
  return PUBLIC_KEY_B64;
}

// Build (and cache) the Ed25519 public KeyObject. Throws when the embedded key is
// still the placeholder / otherwise unparseable — callers treat that as "no key".
function publicKeyObject() {
  if (_pubCache && _pubCacheFor === PUBLIC_KEY_B64) return _pubCache;
  const obj = crypto.createPublicKey({ key: Buffer.from(PUBLIC_KEY_B64, 'base64'), format: 'der', type: 'spki' });
  _pubCache = obj;
  _pubCacheFor = PUBLIC_KEY_B64;
  return obj;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const TRIAL_DAYS = 14;
const TRIAL_TIER = 'pro';
const GRACE_DAYS = 7;
const MAX_SEATS = 100000;

// ---- tiers -------------------------------------------------------------------
// Ordered least->most capable; a feature gated at tier T is unlocked by T and any
// tier to its right. TIER_RANK is a null-proto map so a hostile tier string
// (e.g. '__proto__') can never resolve to an inherited, truthy rank.
const TIER_ORDER = ['free', 'pro', 'team', 'enterprise'];
const TIER_RANK = Object.create(null);
TIER_ORDER.forEach(function (t, i) {
  TIER_RANK[t] = i;
});
function rankOf(t) {
  return TIER_RANK[t] == null ? -1 : TIER_RANK[t];
}

// Feature -> minimum tier. Null-proto so gate('__proto__') can't inherit a value
// and mis-report a non-feature as gated. Anything NOT listed here is a free
// feature (gate returns true). Paid surfaces, per product spec:
//   pro : fleet, orchestrator/jobs, cost, budget, notify, autoswitch, router/cache
//   team: teampool, policy, vault, swarm
const FEATURES = Object.assign(Object.create(null), {
  fleet: 'pro',
  orchestrator: 'pro',
  jobs: 'pro',
  cost: 'pro',
  budget: 'pro',
  notify: 'pro',
  autoswitch: 'pro',
  router: 'pro',
  cache: 'pro',
  teampool: 'team',
  policy: 'team',
  vault: 'team',
  swarm: 'team',
});

// Paywall enforcement is OFF unless KEYFLIP_LICENSING is explicitly enabled. So requireTier() and the
// central CLI/MCP gates are no-ops by default — shipping the machinery WITHOUT gating anyone until the
// product launches. Flip it on with `KEYFLIP_LICENSING=1` (env) once the issuer/checkout are live.
function enforcementEnabled() {
  const v = process.env.KEYFLIP_LICENSING;
  return v === '1' || v === 'true' || v === 'on';
}

// Map a CLI command OR an MCP tool name to the paywalled feature it belongs to (null = free/core).
const CMD_FEATURE = Object.assign(Object.create(null), {
  fleet: 'fleet',
  'run-job': 'orchestrator',
  jobs: 'orchestrator',
  fanout: 'orchestrator',
  'fan-out': 'orchestrator',
  cost: 'cost',
  budget: 'budget',
  notify: 'notify',
  autoswitch: 'autoswitch',
  failover: 'autoswitch',
  route: 'router',
  cache: 'router',
  post: 'notify',
  team: 'teampool',
  policy: 'policy',
  vault: 'vault',
  swarm: 'swarm',
});
const AREA_FEATURE = Object.assign(Object.create(null), {
  fleet: 'fleet',
  job: 'orchestrator',
  jobs: 'orchestrator',
  fanout: 'orchestrator',
  cost: 'cost',
  budget: 'budget',
  notify: 'notify',
  autoswitch: 'autoswitch',
  failover: 'autoswitch',
  route: 'router',
  cache: 'router',
  post: 'notify',
  team: 'teampool',
  policy: 'policy',
  vault: 'vault',
  swarm: 'swarm',
});
function featureFor(name) {
  const n = String(name || '');
  if (Object.prototype.hasOwnProperty.call(CMD_FEATURE, n)) return CMD_FEATURE[n];
  const m = /^keyflip_([a-z]+)/.exec(n); // MCP tool: keyflip_<area>_...
  return (m && AREA_FEATURE[m[1]]) || null;
}

// ---- token codec -------------------------------------------------------------
function b64uEnc(buf) {
  return Buffer.from(buf).toString('base64url');
}
function b64uDec(s) {
  return Buffer.from(String(s), 'base64url');
}

// How many people a license covers. null = the license does not say (every license made before seats
// existed), undefined = the field is there but is not a seat count.
function seatsOf(p) {
  if (!p || p.seats == null) return null;
  return Number.isInteger(p.seats) && p.seats >= 1 && p.seats <= MAX_SEATS ? p.seats : undefined;
}

// The exact bytes that get signed/verified: a fixed-key-order JSON of the four
// meaningful fields, with every field coerced deterministically so signer and
// verifier always agree (an absent email/expiry can never shift the bytes).
// `seats` is written only when the license states it, so a license without it has
// the same bytes as before. issuer/sign.js carries the same function.
function canonicalPayload(p) {
  p = p || {};
  const out = {
    email: p.email == null ? '' : String(p.email),
    expiry: p.expiry == null ? null : String(p.expiry),
    issued: p.issued == null ? '' : String(p.issued),
  };
  if (p.seats != null) out.seats = p.seats;
  out.tier = p.tier == null ? '' : String(p.tier);
  return JSON.stringify(out);
}

// A token is `base64url(canonicalJSON).base64url(ed25519sig)` — whitespace-free
// and copy-pasteable.
function nowIso(opts) {
  opts = opts || {};
  if (typeof opts.now === 'function') return opts.now();
  return new Date().toISOString();
}

// ---- verify (offline) --------------------------------------------------------
// verify(token, {now}) -> { valid, tier, reason, expiry, email, issued, seats, daysLeft, graceEndsAt }.
//   * tier is the CLAIMED tier for a genuine signature (so callers can say
//     "your pro license expired"); it is 'free' when there is nothing to trust
//     (bad signature / malformed / no verifying key).
//   * valid is true only for a genuine, known-tier, unexpired license.
//   * daysLeft counts whole days to the expiry (null = never expires, negative = past it);
//     graceEndsAt is set only while an expired license is still inside its grace.
// Never touches the network or the real clock (now is injected).
function verify(token, opts) {
  const untrusted = function (reason) {
    return {
      valid: false,
      tier: 'free',
      reason: reason,
      expiry: null,
      email: null,
      issued: null,
      seats: null,
      daysLeft: null,
      graceEndsAt: null,
    };
  };
  if (typeof token !== 'string') return untrusted('malformed');
  const parts = token.trim().split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return untrusted('malformed');

  let canonical, sig, payload;
  try {
    canonical = b64uDec(parts[0]).toString('utf8');
    sig = b64uDec(parts[1]);
  } catch (e) {
    return untrusted('malformed');
  }
  try {
    payload = JSON.parse(canonical);
  } catch (e) {
    return untrusted('malformed');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return untrusted('malformed');

  let pub;
  try {
    pub = publicKeyObject();
  } catch (e) {
    return untrusted('no-pubkey');
  }

  // Re-serialize to the canonical form and verify the signature over THAT — so a
  // reordered/reencoded transport still checks, and a tampered field flips it.
  let ok = false;
  try {
    ok = crypto.verify(null, Buffer.from(canonicalPayload(payload), 'utf8'), pub, sig);
  } catch (e) {
    ok = false;
  }
  if (!ok) return untrusted('bad-signature');

  const email = payload.email == null ? null : String(payload.email);
  const issued = payload.issued == null ? null : String(payload.issued);
  const expiry = payload.expiry == null ? null : String(payload.expiry);

  const seats = seatsOf(payload);
  // Signature is genuine from here on — a known tier is required to be valid.
  const answer = function (valid, t, reason, extra) {
    return Object.assign(
      {
        valid: valid,
        tier: t,
        reason: reason,
        expiry: expiry,
        email: email,
        issued: issued,
        seats: seats === undefined ? null : seats,
        daysLeft: null,
        graceEndsAt: null,
      },
      extra || {},
    );
  };
  if (TIER_ORDER.indexOf(payload.tier) === -1) return answer(false, 'free', 'unknown-tier');
  if (seats === undefined) return answer(false, payload.tier, 'bad-seats');
  if (expiry === null) return answer(true, payload.tier, 'ok');
  const expMs = Date.parse(expiry);
  if (isNaN(expMs)) return answer(false, payload.tier, 'bad-expiry');
  const nowMs = Date.parse(nowIso(opts));
  if (isNaN(nowMs)) return answer(false, payload.tier, 'bad-clock'); // an expiry that cannot be checked is not met
  const daysLeft = Math.floor((expMs - nowMs) / DAY_MS);
  if (nowMs <= expMs) return answer(true, payload.tier, 'ok', { daysLeft: daysLeft });
  const graceEnd = expMs + GRACE_DAYS * DAY_MS;
  return answer(false, payload.tier, 'expired', {
    daysLeft: daysLeft,
    graceEndsAt: nowMs <= graceEnd ? new Date(graceEnd).toISOString() : null,
  });
}

// ---- state (activate / status / effective tier) ------------------------------
function licensePath(ctx) {
  return path.join(ctx.configDir, 'license.json');
}

// The stored record, or null when absent/corrupt (corrupt = treat as no license
// so a mangled file fails closed to 'free' rather than throwing on every gate).
function readStored(ctx) {
  let rec;
  try {
    rec = readJsonForWrite(licensePath(ctx));
  } catch (e) {
    return null;
  }
  if (!rec || typeof rec !== 'object' || Array.isArray(rec) || typeof rec.token !== 'string') return null;
  return rec;
}

// Pull a bare token out of file contents: a JSON wrapper ({token|license|key}),
// or the first whitespace-delimited token (tokens themselves never contain
// whitespace), tolerating a trailing newline or surrounding blank lines.
function extractToken(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  if (s[0] === '{') {
    try {
      const o = JSON.parse(s);
      const t = o && (o.token || o.license || o.key);
      if (t) return String(t).trim();
    } catch (e) {
      /* fall through to raw */
    }
  }
  return s.split(/\s+/)[0];
}

// activate(ctx, { file | token }): verify FIRST, then persist to
// <configDir>/license.json (0600). Throws on an invalid/expired license so the
// caller never stores something that wouldn't unlock anything.
function activate(ctx, opts) {
  opts = opts || {};
  let token = opts.token;
  if (!token && opts.file) {
    let raw;
    try {
      raw = fs.readFileSync(opts.file, 'utf8');
    } catch (e) {
      throw new Error('cannot read license file ' + opts.file + ': ' + ((e && e.message) || e));
    }
    token = extractToken(raw);
  }
  if (typeof token !== 'string' || !token.trim())
    throw new Error('no license token provided (pass a token or a license file)');
  token = token.trim();

  const v = verify(token, { now: ctx.now });
  if (!v.valid) throw new Error('this license is not valid (' + v.reason + ') — nothing was activated');

  const rec = {
    token: token,
    tier: v.tier,
    email: v.email,
    expiry: v.expiry,
    issued: v.issued,
    seats: v.seats,
    activatedAt: ctx.now(),
  };
  atomicWrite(licensePath(ctx), JSON.stringify(rec, null, 2), 0o600);
  return { tier: v.tier, email: v.email, expiry: v.expiry, seats: v.seats, valid: true };
}

// Remove any stored license (back to free). Returns whether one existed.
function deactivate(ctx) {
  const had = !!readStored(ctx);
  try {
    fs.rmSync(licensePath(ctx), { force: true });
  } catch (e) {
    /* best effort */
  }
  return had;
}

// ---- trial ---------------------------------------------------------------------
function trialPath(ctx) {
  return path.join(ctx.configDir, '.license-trial.json');
}

// The trial this machine started, or null. `active` also needs a start that is not in the future: a clock
// that was moved back does not make a trial longer.
function readTrial(ctx) {
  let rec;
  try {
    rec = JSON.parse(fs.readFileSync(trialPath(ctx), 'utf8'));
  } catch (e) {
    return null;
  }
  const start = Date.parse(rec && rec.startedAt);
  if (isNaN(start)) return null;
  const end = start + TRIAL_DAYS * DAY_MS;
  const now = Date.parse(ctx.now());
  return {
    startedAt: new Date(start).toISOString(),
    expiry: new Date(end).toISOString(),
    active: now >= start && now <= end,
    daysLeft: Math.floor((end - now) / DAY_MS),
  };
}

// startTrial(ctx) -> { tier, startedAt, expiry, daysLeft }. Once per machine, and only while there is
// something to try: with enforcement off every feature is open, so the days would run out unused.
function startTrial(ctx) {
  if (!enforcementEnabled())
    throw new Error('the paywall is off, so every feature is already open — no trial is needed (none was started)');
  if (rankOf(tier(ctx)) >= rankOf(TRIAL_TIER))
    throw new Error('this machine already has the ' + tier(ctx) + ' plan — no trial was started');
  if (fs.existsSync(trialPath(ctx))) {
    const old = readTrial(ctx);
    throw new Error(
      'the trial of this machine was already used' + (old ? ' (it started ' + old.startedAt.slice(0, 10) + ')' : ''),
    );
  }
  atomicWrite(trialPath(ctx), JSON.stringify({ startedAt: ctx.now() }) + '\n', 0o600);
  const t = readTrial(ctx);
  return { tier: TRIAL_TIER, startedAt: t.startedAt, expiry: t.expiry, daysLeft: t.daysLeft };
}

// status(ctx) -> { tier, email, expiry, valid, reason, seats, daysLeft, graceEndsAt, trial }. tier is the
// CLAIMED tier of the stored license (for display, e.g. "pro (expired)"); valid says whether it is currently
// in force. No license -> free / not valid. A running trial speaks up only where the license grants less.
function status(ctx) {
  const rec = readStored(ctx);
  const v = rec ? verify(rec.token, { now: ctx.now }) : null;
  const t = readTrial(ctx);
  const inForce = v && (v.valid || v.graceEndsAt) ? rankOf(v.tier) : rankOf('free');
  if (t && t.active && inForce < rankOf(TRIAL_TIER))
    return {
      tier: TRIAL_TIER,
      email: null,
      expiry: t.expiry,
      valid: true,
      reason: 'trial',
      seats: null,
      daysLeft: t.daysLeft,
      graceEndsAt: null,
      trial: true,
    };
  const base = v
    ? {
        tier: v.tier,
        email: v.email,
        expiry: v.expiry,
        valid: v.valid,
        reason: v.reason,
        seats: v.seats,
        daysLeft: v.daysLeft,
        graceEndsAt: v.graceEndsAt,
      }
    : {
        tier: 'free',
        email: null,
        expiry: null,
        valid: false,
        reason: t ? 'trial-over' : 'no-license',
        seats: null,
        daysLeft: null,
        graceEndsAt: null,
      };
  return Object.assign(base, { trial: false });
}

// tier(ctx) -> EFFECTIVE tier: 'free' unless a genuine license that is unexpired or in
// its grace, or a running trial, grants more. This is the single source of truth every
// gate() consults.
function tier(ctx) {
  const s = status(ctx);
  return s.valid || s.graceEndsAt ? s.tier : 'free';
}

// One line for a paid command that only runs because of the grace; null otherwise.
function graceNotice(ctx, name) {
  if (!enforcementEnabled() || !featureFor(name)) return null;
  const s = status(ctx);
  if (!s.graceEndsAt) return null;
  return (
    'your ' +
    s.tier +
    ' license expired on ' +
    s.expiry.slice(0, 10) +
    '; paid features keep working until ' +
    s.graceEndsAt.slice(0, 10)
  );
}

// requireSeats(ctx, wanted): a license that states its seats covers at most that many people (the members of
// one team pool). Refused only while enforcement is on, and only when someone is added.
function requireSeats(ctx, wanted) {
  if (!enforcementEnabled()) return true;
  const s = status(ctx);
  if (s.seats === null || wanted <= s.seats) return true;
  const err = new Error(
    'your license covers ' + s.seats + ' seat' + (s.seats === 1 ? '' : 's') + '; this would be member ' + wanted,
  );
  err.code = 'SEATS_EXCEEDED';
  err.seats = s.seats;
  throw err;
}

// ---- value ledger ----------------------------------------------------------------
// What the paid features did on this machine, so a customer can judge whether the plan is worth it: one line
// { at, kind } per event, append-only, in <configDir>/.license-value.jsonl (0600). Counted events only. There
// is no money figure, because keyflip does not measure one. Written only while enforcement is on.
const VALUE_KINDS = Object.assign(Object.create(null), {
  autoswitch: 'limitSwitches', // moved off an account at its threshold
  'proxy-failover': 'limitSwitches', // the proxy sent a refused request to another account
  'autoswitch-early': 'earlySwitches', // quota used before it would have expired at its reset
  'autoswitch-desktop': 'desktopSwitches',
  'failover-engage': 'apiFailovers', // every account was out; work went on through the gateway
});
const VALUE_MAX_BYTES = 2 * 1024 * 1024;
const VALUE_KEEP_MONTHS = 13;

function valuePath(ctx) {
  return path.join(ctx.configDir, '.license-value.jsonl');
}
function readValue(ctx) {
  let text = '';
  try {
    text = fs.readFileSync(valuePath(ctx), 'utf8');
  } catch (e) {
    return [];
  }
  return text
    .split('\n')
    .map(function (l) {
      try {
        const o = JSON.parse(l);
        return o && VALUE_KINDS[o.kind] && !isNaN(Date.parse(o.at)) ? o : null;
      } catch (e) {
        return null; // an empty or half-written line
      }
    })
    .filter(Boolean);
}

// Called for every event the history records (history.recordEvent). Never throws: bookkeeping must not stop
// a switch.
function recordValue(ctx, kind) {
  if (!VALUE_KINDS[kind] || !enforcementEnabled()) return false;
  try {
    const file = valuePath(ctx);
    fs.appendFileSync(file, JSON.stringify({ at: ctx.now(), kind: kind }) + '\n', { mode: 0o600 });
    if (fs.statSync(file).size > VALUE_MAX_BYTES) {
      const from = new Date(Date.parse(ctx.now()) - VALUE_KEEP_MONTHS * 31 * DAY_MS).toISOString();
      const keep = readValue(ctx).filter(function (o) {
        return o.at >= from;
      });
      atomicWrite(file, keep.map((o) => JSON.stringify(o) + '\n').join(''), 0o600);
    }
    return true;
  } catch (e) {
    return false;
  }
}

// -> { month: 'YYYY-MM', thisMonth: {counter: n}, total: {counter: n}, since }
function valueSummary(ctx) {
  const zero = function () {
    return { limitSwitches: 0, earlySwitches: 0, desktopSwitches: 0, apiFailovers: 0 };
  };
  const month = String(ctx.now()).slice(0, 7);
  const out = { month: month, thisMonth: zero(), total: zero(), since: null };
  readValue(ctx).forEach(function (o) {
    const counter = VALUE_KINDS[o.kind];
    out.total[counter]++;
    if (o.at.slice(0, 7) === month) out.thisMonth[counter]++;
    if (!out.since || o.at < out.since) out.since = o.at;
  });
  return out;
}

// ---- gating ------------------------------------------------------------------
// gate(ctx, feature) -> boolean. Unlisted feature = free = always allowed.
function gate(ctx, feature) {
  const min = FEATURES[feature];
  if (!min) return true;
  return rankOf(tier(ctx)) >= rankOf(min);
}

// requireTier(ctx, feature): allow, or throw a clear LICENSE_REQUIRED error naming
// the plan the user needs. Call this at the TOP of every paid handler.
function requireTier(ctx, feature) {
  if (!enforcementEnabled()) return true; // paywall OFF by default — a pure no-op until KEYFLIP_LICENSING=1
  if (!feature || !FEATURES[feature]) return true; // free/core feature
  if (gate(ctx, feature)) return true;
  const min = FEATURES[feature] || 'pro';
  // offered only when it would open this feature and was not used yet
  const canTry = rankOf(TRIAL_TIER) >= rankOf(min) && !fs.existsSync(trialPath(ctx));
  const err = new Error(
    'this feature needs the ' +
      min +
      ' plan (keyflip license activate ...)' +
      (canTry ? ' — or try it for ' + TRIAL_DAYS + ' days: keyflip license trial' : ''),
  );
  err.code = 'LICENSE_REQUIRED';
  err.feature = feature;
  err.requiredTier = min;
  err.currentTier = tier(ctx);
  throw err;
}

// Feature names unlocked at the current effective tier (handy for status UIs).
function unlockedFeatures(ctx) {
  const cur = rankOf(tier(ctx));
  return Object.keys(FEATURES)
    .filter(function (f) {
      return cur >= rankOf(FEATURES[f]);
    })
    .sort();
}

// ---- test helper -------------------------------------------------------------
// makeLicense(privKey, payload, {now}) -> token string. `privKey` is a KeyObject,
// a PEM/DER string, or a Buffer. Lets a test mint a license with a throwaway
// keypair (pair with setPublicKey) so the whole mint->verify path runs offline.
function makeLicense(privKey, payload, opts) {
  opts = opts || {};
  payload = payload || {};
  const p = {
    tier: payload.tier,
    email: payload.email != null ? payload.email : '',
    expiry: payload.expiry !== undefined ? payload.expiry : null,
    issued: payload.issued != null ? payload.issued : nowIso(opts),
  };
  if (payload.seats != null) p.seats = payload.seats;
  const canonical = canonicalPayload(p);
  const key = typeof privKey === 'string' || Buffer.isBuffer(privKey) ? crypto.createPrivateKey(privKey) : privKey;
  const sig = crypto.sign(null, Buffer.from(canonical, 'utf8'), key);
  return b64uEnc(Buffer.from(canonical, 'utf8')) + '.' + b64uEnc(sig);
}

// ---- MCP tool descriptors (spliced into src/mcp.js TOOLS via wiring) ---------
// Self-contained (own annotations + confirm check) so mcp.js only has to concat
// them. status = read-only; activate = mutating + requires confirm:true.
const mcpTools = [
  {
    name: 'keyflip_license_status',
    title: 'License / plan status',
    description:
      "Show the machine's keyflip license: effective plan (free|pro|team|enterprise), the licensed email, expiry, seats, days left, whether it is currently valid, a running trial or the end of the grace after an expiry, which paid features are unlocked, and whether the paywall is actually enforcing (enforcement=false means paid features are not gated in this environment yet). Fully offline (no phone-home). Read-only.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    run: async function (ctx) {
      const s = status(ctx);
      return {
        plan: tier(ctx),
        tier: s.tier,
        email: s.email,
        expiry: s.expiry,
        valid: s.valid,
        reason: s.reason,
        seats: s.seats,
        daysLeft: s.daysLeft,
        graceEndsAt: s.graceEndsAt,
        trial: s.trial,
        value: valueSummary(ctx),
        features: unlockedFeatures(ctx),
        enforcement: enforcementEnabled(),
      };
    },
  },
  {
    name: 'keyflip_license_activate',
    title: 'Activate a license file',
    description:
      "Verify a license FILE offline and, if valid, store it as this machine's license (unlocking its plan). Pass the path to the license file. Mutating — ask the user first, then set confirm=true.",
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Path to the license file to verify and activate.' },
        confirm: { type: 'boolean', description: 'Must be true — set it only after the user has agreed.' },
      },
      required: ['file', 'confirm'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    run: async function (ctx, args) {
      if (!args || args.confirm !== true)
        throw new Error('confirmation required: ask the user first, then call again with confirm=true');
      const r = activate(ctx, { file: String(args.file) });
      return { activated: true, tier: r.tier, email: r.email, expiry: r.expiry, seats: r.seats };
    },
  },
];

function requireForName(ctx, name) {
  return requireTier(ctx, featureFor(name));
}

export {
  makeLicense,
  makeLicense as signCommandForTest,
  setPublicKey,
  getPublicKeyB64,
  PUBKEY_B64,
  deactivate,
  status,
  tier,
  licensePath,
  requireTier,
  enforcementEnabled,
  featureFor,
  unlockedFeatures,
  FEATURES,
  CMD_FEATURE,
  AREA_FEATURE,
  TIER_ORDER,
  requireForName,
  startTrial,
  trialPath,
  graceNotice,
  requireSeats,
  recordValue,
  valueSummary,
  valuePath,
  TRIAL_DAYS,
  GRACE_DAYS,
  verify,
  canonicalPayload,
  activate,
  gate,
  mcpTools,
};
