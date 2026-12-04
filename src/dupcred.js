// Duplicate credentials: two saved accounts whose CLI login is the SAME token. A switch between them
// changes nothing for the quota (the same account keeps paying), while every surface reports the other
// name. keyflip compares token fingerprints (a truncated SHA-256, never the value) when a login is saved
// and before a CLI switch, warns with "duplicate credential" and refuses the switch to the copy.
// Which of the twins really owns the token is claudesources.sharedToken's answer (learned from the
// rate-limit headers against each account's own reading; else the live account; else the first name).
import crypto from 'crypto';
import * as _profiles from './profiles.js';
import * as _longtoken from './longtoken.js';
import * as _claudesources from './claudesources.js';

function fp(token) {
  return token ? crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 16) : null;
}

function tokenOf(blob) {
  try {
    const o = JSON.parse(blob).claudeAiOauth;
    return (o && typeof o.accessToken === 'string' && o.accessToken) || null;
  } catch {
    return null;
  }
}

// The access token a CLI switch to `name` would put live (the one longtoken.pick chooses), or null.
function switchToken(ctx, name, nowMs) {
  try {
    return tokenOf(_longtoken.pick(ctx.store, name, nowMs).blob);
  } catch {
    return null;
  }
}

// The other saved accounts whose switch credential has the same fingerprint as `name`'s. -> [names]
function twinsOf(ctx, name, opts) {
  opts = opts || {};
  const mine = fp(opts.token || switchToken(ctx, name, opts.nowMs));
  if (!mine) return [];
  return accountsOf(ctx, opts).filter(function (n) {
    return n !== name && fp(switchToken(ctx, n, opts.nowMs)) === mine;
  });
}

function accountsOf(ctx, opts) {
  try {
    return Array.isArray(opts.accounts) ? opts.accounts : _profiles.list(ctx.configDir);
  } catch {
    return [];
  }
}

// Every saved account whose CLI switch must be refused, in one pass (each credential read once):
// name -> { reason, owner, twins }. An account that owns its token, or has none, is absent.
function refusals(ctx, opts) {
  opts = opts || {};
  const all = accountsOf(ctx, opts);
  const tokens = {};
  const groups = {};
  all.forEach(function (n) {
    const t = switchToken(ctx, n, opts.nowMs);
    if (!t) return;
    tokens[n] = t;
    const k = fp(t);
    (groups[k] = groups[k] || []).push(n);
  });
  const out = {};
  Object.keys(groups).forEach(function (k) {
    const group = groups[k];
    if (group.length < 2) return;
    // The owner: the account whose one-year slot holds this token (it was minted for that account,
    // identity checked); else claudesources' answer (learned from the headers, else the live account).
    let owner =
      group.filter(function (n) {
        try {
          return tokenOf(ctx.store.getProfile(_longtoken.storeName(n))) === tokens[n];
        } catch {
          return false;
        }
      })[0] || null;
    if (!owner)
      try {
        owner = _claudesources.sharedToken(ctx, group[0], tokens[group[0]], {
          accounts: group,
          activeCli: opts.activeCli,
        }).owner;
      } catch {
        owner = null;
      }
    if (!owner || group.indexOf(owner) === -1) owner = group.slice().sort()[0];
    group.forEach(function (n) {
      if (n === owner) return;
      out[n] = {
        owner: owner,
        twins: group.filter(function (x) {
          return x !== n;
        }),
        reason:
          'duplicate credential: the saved CLI login of ' +
          n +
          ' is the same token as ' +
          owner +
          "'s, so a switch to " +
          n +
          ' changes nothing for the quota (sign in as ' +
          n +
          ': keyflip login ' +
          n +
          ' --long-lived)',
      };
    });
  });
  return out;
}

// Why a CLI switch to `name` must be refused (see refusals). -> { reason, owner, twins } | null
function switchRefusal(ctx, name, opts) {
  return refusals(ctx, opts)[name] || null;
}

// A warning for a login just saved under `name` that is the same token as another account's. -> text|null
function saveWarning(ctx, name, opts) {
  const twins = twinsOf(ctx, name, opts);
  if (!twins.length) return null;
  return (
    'duplicate credential: the CLI login just saved for ' +
    name +
    ' is the same token as ' +
    twins.join(', ') +
    "'s; a switch between them changes nothing for the quota. Sign in as " +
    name +
    ' and save it again (keyflip login ' +
    name +
    ' --long-lived)'
  );
}

export { fp, switchToken, twinsOf, refusals, switchRefusal, saveWarning };
