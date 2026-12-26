// @ts-check
// One health table for every saved login, of every provider keyflip knows.
//
//   keyflip health [--json]        one row per provider × account × surface
//   keyflip state  [--json]        the last snapshot + the open "needs you" notices (what the admin reads)
//   MCP keyflip_health             the same table, read-only
//
// A row says what kind of login it is (oauth | long-lived | cookie | api-key | sso | delegated), when
// it ends, when it was last renewed and with what result, whether keyflip (or the tool itself) can
// renew it without a human, and the ONE next action. Anything keyflip cannot read is `unknown` WITH
// the reason — never shown as fine.
//
// The refresh daemon calls renewTick() every 15 minutes: it renews what can be renewed without a
// human (Claude CLI OAuth via the guarded oauth.refreshDue, the desktop app's saved session copy),
// writes one ledger event (events.jsonl) per renewal with its result, and — once per day per login —
// writes a "needs you" notice when a login will need a human within 72 hours (or already does).
// Notices go to the ledger and to login-health.json (`keyflip state`); the notify path is used too,
// but only for sinks the user enabled for the `login-needs-human` event (no desktop banner by default).
//
// Read-only on credentials except where renewTick() renews them. Never prints or logs a value.
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as profiles from './profiles.js';
import * as history from './history.js';
import * as toolusage from './toolusage.js';
import { hasKeychainConsent } from './keychainconsent.js';
import { isMissing, unreadable } from './readfault.js';
import * as _lock from './lock.js';
import { placeNow } from './savedlogin.js';
import * as _journal from './kfagent/journal.js';

const HOUR = 3600000;
const DAY = 24 * HOUR;
const HUMAN_WINDOW_MS = 72 * HOUR;
const RENEW_INTERVAL_MS = 15 * 60 * 1000;
const NOTICE_EVENT = 'login-needs-human';

const PROVIDERS = [
  { id: 'claude-cli', label: 'Claude CLI' },
  { id: 'claude-app', label: 'Claude desktop app' },
  { id: 'claude-browser', label: 'Claude in the browser' },
  { id: 'kiro-cli', label: 'Kiro CLI' },
  { id: 'kiro-ide', label: 'Kiro IDE' },
  { id: 'kiro-apikey', label: 'Kiro API key' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'codex', label: 'Codex / ChatGPT' },
  { id: 'gemini', label: 'Gemini CLI' },
  { id: 'copilot', label: 'GitHub Copilot' },
  { id: 'qoder', label: 'Qoder' },
  { id: 'keysmith', label: 'keysmith sources' },
];

function healthPath(ctx) {
  return path.join(ctx.configDir, 'login-health.json');
}
function noticesPath(ctx) {
  return path.join(ctx.configDir, 'login-notices.json');
}

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    return null;
  }
}

function writeJson(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = p + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
}

function nowMsOf(ctx, deps) {
  if (deps && typeof deps.now === 'number') return deps.now;
  try {
    const v = ctx && typeof ctx.now === 'function' ? Date.parse(ctx.now()) : NaN;
    if (isFinite(v)) return v;
  } catch (e) {
    /* fall through */
  }
  return Date.now();
}

function iso(ms) {
  return typeof ms === 'number' && isFinite(ms) ? new Date(ms).toISOString() : null;
}

function toMs(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return isFinite(v) ? (v < 1e12 ? v * 1000 : v) : null;
  const n = Date.parse(String(v));
  return isFinite(n) ? n : null;
}

function errText(e) {
  return String((e && (e.code || e.message)) || e || 'error').slice(0, 160);
}

// A Keychain error in a few words: the message says what timed out or failed (a service name, never
// a secret), which the bare code EKEYCHAIN does not.
function keychainText(e) {
  return String((e && e.message) || (e && e.code) || e || 'keychain error')
    .replace(/\s+—\s+unlock the login keychain and try again$/, '')
    .slice(0, 160);
}

function homeOf(ctx, deps) {
  return (deps && deps.home) || (ctx && ctx.home) || os.homedir();
}

// ---- the row and its verdict ---------------------------------------------------------------------

// renewal: 'automatic' (keyflip or the tool renews it) | 'not-needed' (long-lived / key) |
//          'human' (only a sign-in renews it) | 'unknown'
// humanBy: the moment a human is needed (null = not foreseeable). status follows from it.
function row(provider, account, surface, f) {
  f = f || {};
  return {
    provider: provider,
    account: account,
    surface: surface,
    kind: f.kind || 'unknown',
    expiresAt: f.expiresAt || null,
    lastRefresh: f.lastRefresh || null,
    renewal: f.renewal || 'unknown',
    renewableWithoutHuman: f.renewal === 'automatic' || f.renewal === 'not-needed',
    humanBy: f.humanBy || null,
    status: f.status || null,
    needsHumanWithin72h: false,
    flags: f.flags || [],
    next: f.next || null,
    reason: f.reason || null,
  };
}

// Decide status / needsHumanWithin72h from humanBy. A row that already carries a terminal status
// (unknown, missing, disabled, keychain-unreadable) keeps it.
function settle(r, nowMs) {
  const by = toMs(r.humanBy);
  if (
    r.status === 'unknown' ||
    r.status === 'missing' ||
    r.status === 'disabled' ||
    r.status === 'keychain-unreadable'
  ) {
    r.needsHumanWithin72h = false;
    return r;
  }
  if (r.status === 'needs-human' || r.status === 'logged-out') {
    r.needsHumanWithin72h = true;
    if (!r.humanBy) r.humanBy = iso(nowMs);
    return r;
  }
  if (by !== null && by - nowMs <= HUMAN_WINDOW_MS) {
    r.status = 'needs-human';
    r.needsHumanWithin72h = true;
    return r;
  }
  r.status = 'ok';
  return r;
}

function lastRenewal(state, key) {
  const v = state && state.renewals && state.renewals[key];
  return v && v.at ? { at: v.at, result: v.result || null, error: v.error || null } : null;
}

// ---- Claude CLI ----------------------------------------------------------------------------------

function parseOauth(blob) {
  if (!blob) return null;
  try {
    const d = JSON.parse(blob);
    return d && d.claudeAiOauth && typeof d.claudeAiOauth === 'object' ? d.claudeAiOauth : null;
  } catch (e) {
    return null;
  }
}

function isLongLivedShape(o) {
  if (!o) return false;
  const scopes = Array.isArray(o.scopes) ? o.scopes : [];
  return !o.refreshToken && scopes.indexOf('user:inference') !== -1 && scopes.indexOf('user:profile') === -1;
}

function claudeCliRows(ctx, deps, nowMs, names) {
  const refreshState = deps.refreshState || readJson(path.join(ctx.configDir, 'refresh-state.json')) || {};
  return names.map(function (name) {
    /** @type {any} */
    const meta = profiles.read(ctx.configDir, name) || {};
    let blob = null;
    let ll = null;
    try {
      blob = ctx.store.getProfile(name);
      ll = ctx.store.getProfile('longlived__' + name);
    } catch (e) {
      if (e && e.code === 'EKEYCHAIN')
        return row('claude-cli', name, 'cli', {
          status: 'keychain-unreadable',
          reason: 'the Keychain could not be read (' + keychainText(e) + '); the saved login was not checked',
          next: 'nothing if it passes on the next check; if it stays: unlock the login keychain, then keyflip health',
        });
      return row('claude-cli', name, 'cli', {
        status: 'unknown',
        reason: 'the credential store could not be read (' + errText(e) + ')',
        next: 'unlock the login keychain, then: keyflip health',
      });
    }
    const st = refreshState[name] || null;
    const lastRefresh =
      st && st.lastAttemptAt
        ? { at: st.lastAttemptAt, result: st.lastResult || null, error: st.lastError || null }
        : null;
    const o = parseOauth(blob);
    const l = parseOauth(ll);
    const llUsable = !!(l && l.accessToken && (typeof l.expiresAt !== 'number' || l.expiresAt > nowMs));
    if (llUsable || (o && isLongLivedShape(o))) {
      const t = llUsable ? l : o;
      return row('claude-cli', name, 'cli', {
        kind: 'long-lived',
        expiresAt: iso(t.expiresAt),
        renewal: 'not-needed',
        humanBy: iso(t.expiresAt),
        lastRefresh: lastRefresh,
        next: 'nothing to do until ' + (iso(t.expiresAt) || 'its end').slice(0, 10),
      });
    }
    if (!o || !o.accessToken) {
      return row('claude-cli', name, 'cli', {
        status: meta.appOnly ? 'missing' : 'needs-human',
        kind: 'none',
        reason: meta.appOnly ? 'saved for the desktop app only; no CLI login stored' : 'no CLI login stored',
        next: 'keyflip login ' + name + ' --long-lived',
      });
    }
    const hasRefresh = typeof o.refreshToken === 'string' && o.refreshToken.length > 0;
    const flags = ['no-long-lived-token'];
    const fix = 'keyflip renew --long-lived ' + name;
    if (st && (st.lastResult === 'dead' || st.lastResult === 'persist-failed')) {
      return row('claude-cli', name, 'cli', {
        kind: 'oauth',
        expiresAt: iso(o.expiresAt),
        renewal: 'human',
        status: 'needs-human',
        lastRefresh: lastRefresh,
        flags: flags,
        reason: 'the last refresh was refused (' + st.lastResult + ')',
        next: fix,
      });
    }
    if (hasRefresh) {
      // The access token renews itself; the sign-in behind it ends at refreshTokenExpiresAt (Claude
      // Code stores it). Without it, when a human is needed is not known: unknown, never ok.
      const known = typeof o.refreshTokenExpiresAt === 'number';
      return row('claude-cli', name, 'cli', {
        kind: 'oauth',
        expiresAt: iso(o.expiresAt),
        renewal: 'automatic',
        humanBy: known ? iso(o.refreshTokenExpiresAt) : null,
        status: known ? null : 'unknown',
        lastRefresh: lastRefresh,
        flags: flags,
        reason: known
          ? 'the sign-in behind it ends ' + iso(o.refreshTokenExpiresAt)
          : 'the access token renews itself, but when the sign-in behind it ends is not stored',
        next: fix,
      });
    }
    return row('claude-cli', name, 'cli', {
      kind: 'oauth',
      expiresAt: iso(o.expiresAt),
      renewal: 'human',
      humanBy: iso(o.expiresAt) || iso(nowMs),
      lastRefresh: lastRefresh,
      flags: flags,
      reason: 'no refresh token stored: it cannot renew',
      next: fix,
    });
  });
}

// ---- Claude desktop app + browser (session cookies) -----------------------------------------------

function cookieRow(provider, account, surface, e, state, fix) {
  if (!e || e.state === 'unreadable')
    return row(provider, account, surface, {
      kind: 'cookie',
      status: 'unknown',
      reason: 'the saved cookie jar could not be read (sqlite3 missing or the file is not a cookie DB)',
      next: fix,
    });
  if (e.state === 'signed-out')
    return row(provider, account, surface, {
      kind: 'cookie',
      status: 'needs-human',
      renewal: 'human',
      reason: 'the saved capture has no sessionKey cookie: it cannot sign in',
      lastRefresh: lastRenewal(state, provider + '/' + account),
      next: fix,
    });
  return row(provider, account, surface, {
    kind: 'cookie',
    expiresAt: e.expiresAt || null,
    renewal: 'human',
    humanBy: e.expiresAt || null,
    lastRefresh: lastRenewal(state, provider + '/' + account),
    reason:
      'a session cookie is renewed only by a sign-in; signed in ' +
      (e.ageDays != null ? e.ageDays + ' day(s) ago' : 'at an unknown time') +
      (e.state === 'aging' ? ' (older than a sign-in the server refused before)' : ''),
    flags: e.state === 'aging' ? ['aging'] : [],
    next: fix,
  });
}

function claudeCookieRows(ctx, deps, state) {
  let rep;
  try {
    rep = deps.sessionReport ? deps.sessionReport(ctx) : null;
  } catch (e) {
    rep = { error: errText(e) };
  }
  const app = [];
  const brw = [];
  if (!rep || rep.error) {
    const why = 'the claude.ai session report failed' + (rep && rep.error ? ' (' + rep.error + ')' : '');
    app.push(row('claude-app', '-', 'app', { kind: 'cookie', status: 'unknown', reason: why }));
    brw.push(row('claude-browser', '-', 'browser', { kind: 'cookie', status: 'unknown', reason: why }));
    return { app: app, browser: brw };
  }
  (rep.accounts || []).forEach(function (a) {
    if (a.app)
      app.push(
        cookieRow(
          'claude-app',
          a.name,
          'app',
          a.app,
          state,
          'sign in as ' + a.name + ' in the Claude app, then: keyflip add ' + a.name + ' --app',
        ),
      );
    (a.browsers || []).forEach(function (b) {
      brw.push(
        cookieRow(
          'claude-browser',
          a.name,
          'browser:' + b.browser,
          b,
          state,
          'sign in as ' + a.name + ' on claude.ai in ' + b.browser + ', then: keyflip browser capture ' + a.name,
        ),
      );
    });
  });
  if (rep.stale && rep.stale.stale) {
    const who = rep.stale.profile || '-';
    app.push(
      row('claude-app', who, 'app:live', {
        kind: 'cookie',
        status: 'needs-human',
        renewal: 'human',
        reason: 'the desktop app shows "Sign in again" (session_stale_relogin)',
        next: 'sign in once in the Claude app' + (rep.stale.profile ? ' as ' + rep.stale.profile : ''),
      }),
    );
  }
  if (!app.length)
    app.push(
      row('claude-app', '-', 'app', {
        kind: 'cookie',
        status: 'missing',
        reason: 'no desktop-app login is saved',
        next: 'sign in in the Claude app, then: keyflip add --app',
      }),
    );
  if (!brw.length)
    brw.push(
      row('claude-browser', '-', 'browser', {
        kind: 'cookie',
        status: 'missing',
        reason: 'no browser session is saved',
        next: 'sign in on claude.ai, then: keyflip browser capture <account>',
      }),
    );
  return { app: app, browser: brw };
}

// ---- Kiro ----------------------------------------------------------------------------------------

function kiroRows(ctx, deps, nowMs) {
  const out = [];
  let accounts = [];
  let keys = [];
  let keysErr = null;
  let accErr = null;
  try {
    accounts = deps.kiroAccounts ? deps.kiroAccounts(ctx) : [];
  } catch (e) {
    accErr = errText(e);
  }
  try {
    keys = deps.kiroKeys ? deps.kiroKeys(ctx) : [];
  } catch (e) {
    keysErr = errText(e);
  }
  const keyByAcct = Object.create(null);
  (keys || []).forEach(function (k) {
    keyByAcct[k.account] = k;
  });
  if (accErr) {
    out.push(
      row('kiro-cli', '-', 'cli', {
        kind: 'sso',
        status: 'unknown',
        reason: 'saved Kiro logins unreadable: ' + accErr,
      }),
    );
    out.push(
      row('kiro-ide', '-', 'ide', {
        kind: 'sso',
        status: 'unknown',
        reason: 'saved Kiro logins unreadable: ' + accErr,
      }),
    );
  }
  (accounts || []).forEach(function (a) {
    const hasKey = !!(keyByAcct[a.name] && keyByAcct[a.name].present);
    const fix = hasKey
      ? 'headless use is covered by its API key; for the app: sign in as ' +
        (a.email || a.name) +
        ', then: keyflip kiro capture'
      : 'add an API key for headless use: keyflip kiro apikey add ' +
        a.name +
        ' --keychain-service <name>; or sign in as ' +
        (a.email || a.name) +
        ', then: keyflip kiro capture';
    [
      ['kiro-cli', 'cli', a.cli],
      ['kiro-ide', 'ide', a.ide],
    ].forEach(function (t) {
      const surf = t[2];
      if (!surf) {
        out.push(
          row(t[0], a.name, t[1], {
            kind: 'sso',
            status: 'missing',
            reason: 'no ' + (t[1] === 'cli' ? 'Kiro CLI' : 'Kiro IDE') + ' login saved for this account',
            next:
              'sign in as ' +
              (a.email || a.name) +
              ' in Kiro ' +
              (t[1] === 'cli' ? 'CLI' : 'IDE') +
              ', then: keyflip kiro capture',
          }),
        );
        return;
      }
      const exp = toMs(surf.expiresAt);
      // A saved CLI login that was refused after a switch: the same row as Antigravity's, while the hold lasts.
      let lf = null;
      try {
        lf = t[1] === 'cli' && deps.kiroLoginFailed ? deps.kiroLoginFailed(ctx, a.name, nowMs) : null;
      } catch (e) {
        lf = null;
      }
      if (lf) {
        out.push(
          row(t[0], a.name, t[1], {
            kind: 'sso',
            status: 'needs-human',
            expiresAt: iso(exp),
            renewal: 'human',
            reason:
              'its saved login was refused after a switch at ' +
              lf.at +
              '; keyflip does not switch to it for 24 hours or until it is captured again',
            flags: hasKey ? ['has-api-key'] : ['no-api-key'],
            next: 'sign in to Kiro CLI as ' + (a.email || a.name) + ', then: keyflip kiro capture ' + a.name,
          }),
        );
        return;
      }
      // keyflip never refreshes a saved Kiro SSO capture (its refresh token is single-use: a
      // refresh here would sign the IDE/CLI out), so its expiry is when a human is needed.
      out.push(
        row(t[0], a.name, t[1], {
          kind: 'sso',
          expiresAt: iso(exp),
          renewal: 'human',
          humanBy: exp !== null ? iso(exp) : null,
          status: exp === null ? 'unknown' : null,
          reason:
            exp === null
              ? 'the saved capture has no expiry'
              : exp <= nowMs
                ? 'the saved SSO login expired ' + iso(exp)
                : 'a saved SSO login is not refreshed by keyflip (single-use refresh token)',
          flags: hasKey ? ['has-api-key'] : ['no-api-key'],
          next: fix,
        }),
      );
    });
  });
  if (!accErr && !(accounts || []).length) {
    out.push(
      row('kiro-cli', '-', 'cli', {
        kind: 'sso',
        status: 'missing',
        reason: 'no Kiro login is saved',
        next: 'keyflip kiro capture',
      }),
    );
    out.push(
      row('kiro-ide', '-', 'ide', {
        kind: 'sso',
        status: 'missing',
        reason: 'no Kiro login is saved',
        next: 'keyflip kiro capture',
      }),
    );
  }
  if (keysErr) {
    out.push(
      row('kiro-apikey', '-', 'apikey', {
        kind: 'api-key',
        status: 'unknown',
        reason: 'Kiro API key list unreadable: ' + keysErr,
      }),
    );
  } else if (!(keys || []).length) {
    out.push(
      row('kiro-apikey', '-', 'apikey', {
        kind: 'api-key',
        status: 'missing',
        reason: 'no Kiro API key reference: headless Kiro depends on an SSO login that expires',
        next: 'keyflip kiro apikey add <account> --keychain-service <name>',
      }),
    );
  } else {
    keys.forEach(function (k) {
      out.push(
        row('kiro-apikey', k.account, 'apikey', {
          kind: 'api-key',
          renewal: 'not-needed',
          status: k.present ? null : 'missing',
          reason: k.present
            ? 'key present (validity not probed: keyflip kiro apikey test ' + k.account + ')'
            : 'the Keychain item it points to is gone',
          next: k.present ? null : 'keyflip kiro apikey add ' + k.account + ' --keychain-service <name>',
        }),
      );
    });
  }
  return out;
}

// ---- Antigravity, Codex --------------------------------------------------------------------------

function metricsOf(ctx, deps) {
  return deps.refreshMetrics || readJson(path.join(ctx.configDir, 'refresh-metrics.json')) || { tools: {} };
}

function metricRefresh(m, key) {
  const t = m && m.tools && m.tools[key];
  if (!t) return null;
  const okAt = t.lastRefresh ? Date.parse(t.lastRefresh) : 0;
  const badAt = t.lastFailure ? Date.parse(t.lastFailure) : 0;
  if (!okAt && !badAt) return null;
  return badAt > okAt ? { at: t.lastFailure, result: 'failed' } : { at: t.lastRefresh, result: 'refreshed' };
}

function antigravityRows(ctx, deps, nowMs) {
  let caps;
  try {
    caps = deps.antigravityCaptures ? deps.antigravityCaptures(ctx) : [];
  } catch (e) {
    return [
      row('antigravity', '-', 'cli', {
        kind: 'oauth',
        status: 'unknown',
        reason: 'captures unreadable: ' + errText(e),
      }),
    ];
  }
  if (!caps.length)
    return [
      row('antigravity', '-', 'cli', {
        kind: 'oauth',
        status: 'missing',
        reason: 'no Antigravity login is saved',
        next: 'keyflip antigravity capture <name>',
      }),
    ];
  const m = metricsOf(ctx, deps);
  return caps.map(function (c) {
    const lr = metricRefresh(m, 'antigravity/' + c.slug);
    // A saved login that gave no agy reading after a switch: the loops hold it back, a person signs in again.
    // The row shows only while the hold lasts (24 h, or until captured again).
    let lf = null;
    try {
      lf = deps.antigravityLoginFailed ? deps.antigravityLoginFailed(ctx, c.slug, nowMs) : null;
    } catch (e) {
      lf = null;
    }
    if (lf)
      return row('antigravity', c.slug, 'cli', {
        kind: 'oauth',
        status: 'needs-human',
        renewal: 'human',
        lastRefresh: lr,
        reason:
          'its saved login gave no agy reading after a switch at ' +
          lf.at +
          '; keyflip does not switch to it for 24 hours or until it is captured again',
        next: 'sign in to Antigravity as ' + c.email + ', then: keyflip antigravity capture ' + c.slug,
      });
    const tokenPath = path.join(ctx.configDir, 'surfaces', 'antigravity', c.slug, 'token.json');
    const t = readJson(placeNow(tokenPath));
    if (!t)
      return row('antigravity', c.slug, 'cli', {
        kind: 'oauth',
        status: 'unknown',
        lastRefresh: lr,
        reason: 'the capture keeps its token in the Keychain; keyflip cannot read its expiry',
        next: 'keyflip antigravity status',
      });
    const exp = toMs(t.expires_at);
    if (t.refresh_token)
      return row('antigravity', c.slug, 'cli', {
        kind: 'oauth',
        expiresAt: iso(exp),
        renewal: 'automatic',
        lastRefresh: lr,
        status: lr && lr.result === 'failed' ? 'needs-human' : null,
        reason: lr && lr.result === 'failed' ? 'the last refresh failed' : 'the refresh daemon renews it',
        next:
          lr && lr.result === 'failed'
            ? 'sign in to Antigravity as ' + c.email + ', then: keyflip antigravity capture ' + c.slug
            : null,
      });
    return row('antigravity', c.slug, 'cli', {
      kind: 'oauth',
      expiresAt: iso(exp),
      renewal: 'human',
      humanBy: iso(exp) || iso(nowMs),
      lastRefresh: lr,
      reason: 'no refresh token in the capture',
      next: 'sign in to Antigravity as ' + c.email + ', then: keyflip antigravity capture ' + c.slug,
    });
  });
}

function codexRows(ctx, deps) {
  let caps;
  try {
    caps = deps.codexCaptures ? deps.codexCaptures(ctx) : [];
  } catch (e) {
    return [
      row('codex', '-', 'auth.json', {
        kind: 'oauth',
        status: 'unknown',
        reason: 'captures unreadable: ' + errText(e),
      }),
    ];
  }
  const lr = metricRefresh(metricsOf(ctx, deps), 'codex/live');
  if (!caps.length)
    return [
      row('codex', '-', 'auth.json', {
        kind: 'oauth',
        status: 'missing',
        reason: 'no ChatGPT/Codex login is saved',
        next: 'sign in to ChatGPT or Codex, then: keyflip chatgpt capture <name>',
      }),
    ];
  return caps.map(function (c) {
    const fix = 'sign in to ChatGPT/Codex as ' + (c.email || c.slug) + ', then: keyflip chatgpt capture ' + c.slug;
    if (c.authMode && /api/i.test(String(c.authMode)))
      return row('codex', c.slug, 'auth.json', {
        kind: 'api-key',
        renewal: 'not-needed',
        reason: 'API-key login',
        lastRefresh: lr,
      });
    if (!c.usable)
      return row('codex', c.slug, 'auth.json', {
        kind: 'oauth',
        status: 'needs-human',
        renewal: 'human',
        reason: 'the capture cannot sign in',
        next: fix,
      });
    const dead = c.refreshReason === 'expired' || c.refreshReason === 'not-refreshable';
    return row('codex', c.slug, 'auth.json', {
      kind: 'oauth',
      expiresAt: c.expiresAt || null,
      renewal: dead ? 'human' : 'automatic',
      status: dead ? 'needs-human' : null,
      lastRefresh: lr,
      reason: dead
        ? 'expired and not refreshable (' + c.refreshReason + ')'
        : 'the live login is renewed by the refresh daemon; this capture is updated when it is live',
      next: dead ? fix : null,
    });
  });
}

// ---- Gemini, Copilot, Qoder: presence only where the tool keeps its own login --------------------

function exists(p) {
  try {
    return fs.existsSync(p);
  } catch (e) {
    return false;
  }
}

function geminiRows(ctx, deps, nowMs) {
  const home = homeOf(ctx, deps);
  const env = deps.env || process.env;
  const credFile = path.join(home, '.gemini', 'oauth_creds.json');
  const out = [];
  if (env.GEMINI_API_KEY || env.GOOGLE_API_KEY)
    out.push(
      row('gemini', 'env', 'api-key', {
        kind: 'api-key',
        renewal: 'not-needed',
        reason: 'an API key is set in the environment',
      }),
    );
  const c = exists(credFile) ? readJson(credFile) : null;
  if (c) {
    const exp = toMs(c.expiry_date);
    out.push(
      row('gemini', 'google', 'cli', {
        kind: 'oauth',
        expiresAt: iso(exp),
        renewal: c.refresh_token ? 'automatic' : 'human',
        humanBy: c.refresh_token ? null : iso(exp) || iso(nowMs),
        reason: c.refresh_token ? 'the Gemini CLI renews it itself' : 'no refresh token stored',
        next: c.refresh_token ? null : 'run gemini and sign in with Google',
      }),
    );
  } else if (exists(path.join(home, '.gemini'))) {
    out.push(
      row('gemini', '-', 'cli', {
        kind: 'oauth',
        status: 'unknown',
        reason:
          'no ~/.gemini/oauth_creds.json: the Gemini CLI is not signed in with Google here, or keeps its login elsewhere',
        next: 'run gemini and sign in, or set GEMINI_API_KEY',
      }),
    );
  } else if (!out.length) {
    out.push(
      row('gemini', '-', 'cli', {
        kind: 'oauth',
        status: 'missing',
        reason: 'the Gemini CLI is not set up (~/.gemini is absent)',
      }),
    );
  }
  return out;
}

async function copilotRows(ctx, deps) {
  const home = homeOf(ctx, deps);
  const env = deps.env || process.env;
  if (env.GITHUB_COPILOT_TOKEN)
    return [
      row('copilot', 'env', 'api-key', {
        kind: 'api-key',
        renewal: 'not-needed',
        reason: 'GITHUB_COPILOT_TOKEN is set',
      }),
    ];
  /** @type {any} */
  const tu = deps.toolUsage !== undefined ? deps.toolUsage || {} : ctx && ctx.configDir ? toolusage.readCache(ctx) : {};
  const cached = tu && tu.copilot && typeof tu.copilot === 'object' ? tu.copilot : null;
  const copilotDeps = Object.assign({}, deps, { home: home });
  const hasConfig = toolusage.copilotConfigPresent(ctx, copilotDeps);
  const user = toolusage.copilotLogin(ctx, copilotDeps);
  const acct = (user && user.login) || (cached && cached.login) || '-';
  if (cached && cached.signedOut) {
    return [
      row('copilot', acct, 'cli', {
        kind: 'oauth',
        status: 'logged-out',
        renewal: 'human',
        reason: cached.reason || toolusage.COPILOT_SIGNED_OUT,
        next: 'copilot login',
      }),
    ];
  }
  if (hasConfig) {
    if (!user) {
      return [
        row('copilot', '-', 'cli', {
          kind: 'oauth',
          status: 'logged-out',
          renewal: 'human',
          reason: toolusage.COPILOT_SIGNED_OUT,
          next: 'copilot login',
        }),
      ];
    }
    const hasKc = await toolusage.copilotKeychainHasToken(ctx, user, copilotDeps);
    if (hasKc === false) {
      return [
        row('copilot', user.login, 'cli', {
          kind: 'oauth',
          status: 'logged-out',
          renewal: 'human',
          reason: toolusage.COPILOT_SIGNED_OUT,
          next: 'copilot login',
        }),
      ];
    }
    return [
      row('copilot', user.login, 'cli', {
        kind: 'oauth',
        status: 'unknown',
        reason: 'Copilot keeps its GitHub sign-in in its own store; keyflip cannot read when it ends',
        next: 'if Copilot asks, sign in once; then: keyflip health',
      }),
    ];
  }
  if (exists(path.join(home, '.copilot')) || exists(path.join(home, '.config', 'github-copilot')))
    return [
      row('copilot', '-', 'cli', {
        kind: 'oauth',
        status: 'unknown',
        reason: 'Copilot keeps its GitHub sign-in in its own store; keyflip cannot read when it ends',
        next: 'if Copilot asks, sign in once; then: keyflip health',
      }),
    ];
  return [row('copilot', '-', 'cli', { kind: 'oauth', status: 'missing', reason: 'Copilot is not set up here' })];
}

function qoderRows(ctx, deps) {
  const home = homeOf(ctx, deps);
  if (exists(path.join(home, '.qoder')) || exists(path.join(home, '.qoder-cli')))
    return [
      row('qoder', '-', 'cli', {
        kind: 'oauth',
        status: 'unknown',
        reason: 'Qoder keeps its sign-in in its own store; keyflip cannot read when it ends',
        next: 'if Qoder asks, sign in once; then: keyflip health',
      }),
    ];
  return [row('qoder', '-', 'cli', { kind: 'oauth', status: 'missing', reason: 'Qoder is not set up here' })];
}

// ---- keysmith sources ----------------------------------------------------------------------------

function keysmithConfigPath(deps) {
  const env = deps.env || process.env;
  if (deps.keysmithConfig) return deps.keysmithConfig;
  if (env.KEYSMITH_CONFIG) return env.KEYSMITH_CONFIG;
  return path.join(env.XDG_CONFIG_HOME || path.join(homeOf(null, deps), '.config'), 'keysmith', 'config.json');
}

// The gateway's own keys are parsed in-process for their PRESENCE only — never printed or written.
function keysmithRows(ctx, deps) {
  const p = keysmithConfigPath(deps);
  const env = deps.env || process.env;
  let j;
  try {
    j = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    return [
      row('keysmith', '-', 'config', {
        kind: 'api-key',
        status: e && e.code === 'ENOENT' ? 'missing' : 'unknown',
        reason: 'the keysmith config could not be read (' + errText(e) + ')',
      }),
    ];
  }
  const adapters = (j && j.adapters) || {};
  const names = Object.keys(adapters).sort();
  if (!names.length)
    return [row('keysmith', '-', 'config', { kind: 'api-key', status: 'missing', reason: 'keysmith has no sources' })];
  return names.map(function (n) {
    const a = adapters[n] || {};
    if (a.disabled)
      return row('keysmith', n, a.kind || 'source', {
        kind: 'api-key',
        status: 'disabled',
        reason: 'source is disabled',
      });
    if (a.kind === 'cli')
      return row('keysmith', n, 'cli', {
        kind: 'delegated',
        renewal: 'unknown',
        status: 'unknown',
        reason:
          'runs ' + (a.bin ? path.basename(String(a.bin)) : 'a CLI') + " and uses that tool's own login (see its row)",
      });
    if (a.local)
      return row('keysmith', n, 'http', { kind: 'none', renewal: 'not-needed', reason: 'local endpoint, no key' });
    const lit = typeof a.apiKey === 'string' && a.apiKey.length > 0;
    const viaEnv = typeof a.apiKeyEnv === 'string' && a.apiKeyEnv ? !!env[a.apiKeyEnv] : false;
    if (lit || viaEnv)
      return row('keysmith', n, 'http', {
        kind: 'api-key',
        renewal: 'not-needed',
        reason: 'key present (validity not probed: keysmith test ' + n + ')',
      });
    if (a.apiKey === false || a.apiKey === true)
      return row('keysmith', n, 'http', { kind: 'none', renewal: 'not-needed', reason: 'no key needed' });
    return row('keysmith', n, 'http', {
      kind: 'api-key',
      status: 'missing',
      reason: 'no API key configured' + (a.apiKeyEnv ? ' (' + a.apiKeyEnv + ' is not set in this environment)' : ''),
      next: 'add the key to keysmith for source ' + n,
    });
  });
}

// ---- collect -------------------------------------------------------------------------------------

async function defaultDeps(ctx, opts) {
  const d = {};
  const [sessionage, kiro, kiroapikey, antigravity, codex] = await Promise.all([
    import('./sessionage.js'),
    import('./kiro.js'),
    import('./kiroapikey.js'),
    import('./antigravity.js'),
    import('./codex.js'),
  ]);
  d.sessionReport = function (c) {
    return sessionage.report(c, {});
  };
  d.kiroAccounts = function (c) {
    return kiro.listAccounts(c);
  };
  d.kiroLoginFailed = function (c, name, ms) {
    return kiro.loginFailed(c, name, ms);
  };
  d.kiroKeys = function (c) {
    return kiroapikey.listKeys(c, { noLength: true });
  };
  d.antigravityCaptures = function (c) {
    return antigravity.listCaptures(c);
  };
  d.antigravityLoginFailed = function (c, slug, ms) {
    return antigravity.loginFailed(c, slug, ms);
  };
  d.codexCaptures = function (c) {
    return codex.listCaptures(c);
  };
  return Object.assign(d, opts || {});
}

// The table. `opts` may replace any probe (tests pass fakes; a probe left out is skipped only when
// opts.only is given). Returns { at, rows, notices, providers }.
async function collect(ctx, opts) {
  opts = opts || {};
  const deps = opts.noDefaults ? opts : await defaultDeps(ctx, opts);
  const nowMs = nowMsOf(ctx, deps);
  const state = readJson(healthPath(ctx)) || {};
  let names = [];
  try {
    names = profiles.list(ctx.configDir);
  } catch (e) {
    names = [];
  }
  let rows = [];
  rows = rows.concat(
    names.length
      ? claudeCliRows(ctx, deps, nowMs, names)
      : [
          row('claude-cli', '-', 'cli', {
            kind: 'oauth',
            status: 'missing',
            reason: 'no Claude account is saved',
            next: 'keyflip add',
          }),
        ],
  );
  const ck = claudeCookieRows(ctx, deps, state);
  rows = rows.concat(ck.app, ck.browser);
  rows = rows.concat(kiroRows(ctx, deps, nowMs));
  rows = rows.concat(antigravityRows(ctx, deps, nowMs));
  rows = rows.concat(codexRows(ctx, deps));
  rows = rows.concat(geminiRows(ctx, deps, nowMs));
  rows = rows.concat(await copilotRows(ctx, deps));
  rows = rows.concat(qoderRows(ctx, deps));
  rows = rows.concat(keysmithRows(ctx, deps));
  rows.forEach(function (r) {
    settle(r, nowMs);
  });
  return {
    at: iso(nowMs),
    providers: PROVIDERS.map(function (p) {
      return p.id;
    }),
    rows: rows,
    notices: notices(rows, nowMs),
  };
}

// One notice per login that needs a human within 72 h (or now): which account and surface, and the
// single command or click that fixes it.
function notices(rows, nowMs) {
  return rows
    .filter(function (r) {
      return r.needsHumanWithin72h;
    })
    .map(function (r) {
      const by = toMs(r.humanBy);
      const now = by === null || by <= nowMs;
      const label = (PROVIDERS.find((p) => p.id === r.provider) || { label: r.provider }).label;
      return {
        key: r.provider + '/' + r.account + '/' + r.surface,
        provider: r.provider,
        account: r.account,
        surface: r.surface,
        when: now ? 'now' : r.humanBy,
        text:
          label +
          ' — ' +
          r.account +
          ' (' +
          r.surface +
          ') ' +
          (now ? 'needs you now' : 'needs you by ' + String(r.humanBy).slice(0, 16).replace('T', ' ') + 'Z') +
          (r.reason ? ': ' + r.reason : ''),
        fix: r.next || null,
      };
    });
}

// ---- notices once a day, the snapshot `keyflip state` reads ---------------------------------------

// Write the snapshot, and for every notice not yet raised TODAY: a ledger event + the notify path
// (which only delivers to sinks the user enabled for `login-needs-human`). Returns the notices raised.
async function publish(ctx, health, opts) {
  opts = opts || {};
  const nowMs = nowMsOf(ctx, opts);
  const today = iso(nowMs).slice(0, 10);
  const seen = readJson(noticesPath(ctx)) || {};
  const next = {};
  const raised = [];
  for (const n of health.notices || []) {
    if (seen[n.key] === today) {
      next[n.key] = today;
      continue;
    }
    next[n.key] = today;
    raised.push(n);
    record(ctx, {
      kind: NOTICE_EVENT,
      provider: n.provider,
      account: n.account,
      surface: n.surface,
      when: n.when,
      fix: n.fix,
    });
    if (opts.notify) {
      try {
        await opts.notify(ctx, NOTICE_EVENT, { text: n.text, fix: n.fix, when: n.when });
      } catch (e) {
        /* delivery is best-effort; the ledger and the snapshot already carry it */
      }
    }
  }
  try {
    writeJson(noticesPath(ctx), next);
  } catch (e) {
    /* ignore */
  }
  const prev = readJson(healthPath(ctx)) || {};
  try {
    writeJson(
      healthPath(ctx),
      Object.assign({}, prev, {
        at: health.at,
        rows: health.rows,
        notices: health.notices,
      }),
    );
  } catch (e) {
    /* ignore */
  }
  return raised;
}

function record(ctx, ev) {
  try {
    history.recordEvent(
      ctx.now ? ctx : Object.assign({}, ctx, { now: () => new Date().toISOString() }),
      Object.assign({}, ev),
    );
  } catch (e) {
    /* the ledger must never break a renewal */
  }
}

function noteRenewal(ctx, key, result, error) {
  const st = readJson(healthPath(ctx)) || {};
  st.renewals = st.renewals || {};
  st.renewals[key] = { at: new Date(nowMsOf(ctx, null)).toISOString(), result: result, error: error || null };
  try {
    writeJson(healthPath(ctx), st);
  } catch (e) {
    /* ignore */
  }
}

// ---- renewals (the daemon, every 15 minutes) -----------------------------------------------------

const UNANSWERED_PAUSE = 4 * HOUR; // nobody answered the Keychain dialog: do not raise it on every pass

const CLI_LEDGER = { refreshed: 1, dead: 1, transient: 1, 'persist-failed': 1, 'refresh-failed': 1 };

// Run fn while no other keyflip changes anything, or not at all (BUSY): the next pass comes in 15 minutes.
const BUSY = Symbol('busy');
async function underLock(ctx, fn) {
  const flow = _journal.listOpen(ctx)[0];
  if (flow && Date.now() - flow.updatedAt < 10 * 60000) return BUSY; // a desktop switch is under way
  let held;
  try {
    held = await _lock.acquire(ctx.configDir, { timeoutMs: 0 });
  } catch (e) {
    if (_lock.isBusy(e)) return BUSY;
    throw e;
  }
  try {
    return fn();
  } finally {
    held.release();
  }
}

// Re-save the desktop app's own login into the profile it belongs to, the way a switch's "kept
// login + session cookie fresh" step does: only while the app is closed (its jar is flushed and not
// locked), only when the live jar changed since the saved copy, only on a confirmed identity, and
// through snapshotToProfile — which refuses a copy without sessionKey and backs up the old one.
async function recaptureApp(ctx, deps) {
  deps = deps || {};
  const appauth = deps.appauth || (await import('./appauth.js'));
  const running = deps.isAppRunning || (await import('./platform.js')).isDesktopAppRunning;
  if (!ctx.appDataDir) return { result: 'skipped', reason: 'no desktop app data' };
  const live = appauth.cookiesPath(ctx);
  if (!live || !fs.existsSync(live)) return { result: 'skipped', reason: 'no live cookie jar' };
  if (running(ctx.platform)) return { result: 'skipped', reason: 'app running' };
  const st = readJson(healthPath(ctx)) || {};
  const nowMs = nowMsOf(ctx, deps);
  // Only a jar that changed since the last pass is worth a look: nothing (no Keychain read, no copy,
  // no ledger line) happens again for the same jar.
  let jarMtime = 0;
  try {
    jarMtime = fs.statSync(live).mtimeMs;
  } catch (e) {
    return { result: 'skipped', reason: 'no live cookie jar' };
  }
  if (st.appJarSeenMtime && st.appJarSeenMtime >= jarMtime) return { result: 'unchanged' };
  if (st.appRecaptureBlockedUntil && Date.parse(st.appRecaptureBlockedUntil) > nowMs)
    return { result: 'skipped', reason: 'keychain refused earlier' };
  if (st.appRecaptureAskAfter && Date.parse(st.appRecaptureAskAfter) > nowMs)
    return { result: 'skipped', reason: 'keychain did not answer earlier' };
  function saveState(patch) {
    const cur = readJson(healthPath(ctx)) || {};
    try {
      writeJson(healthPath(ctx), Object.assign(cur, patch));
    } catch (e) {
      /* ignore */
    }
  }
  // The app key is read ONCE here with a timeout (an unanswered Keychain dialog must not freeze the
  // daemon), and a refusal stops further tries for a day. A read that timed out is no verdict, but each one
  // puts a dialog on the screen, so the next try waits a few hours. One skipped because the Keychain is stuck
  // showed nothing: the next pass asks.
  let probeCtx = ctx;
  if (ctx.platform === 'darwin' && !Object.prototype.hasOwnProperty.call(ctx, 'safeStoragePassword')) {
    const canReadKeychain = typeof deps.readSafeStorage === 'function' || hasKeychainConsent(ctx, deps);
    if (!canReadKeychain) {
      return { result: 'skipped', reason: 'keychain-prompt-avoided' };
    }
    const readKey =
      deps.readSafeStorage ||
      async function () {
        const run = deps.run || (await import('./exec.js')).run;
        const r = run(
          '/usr/bin/security',
          ['find-generic-password', '-s', 'Claude Safe Storage', '-a', 'Claude Key', '-w'],
          undefined,
          { timeoutMs: 10000 },
        );
        if (r && (r.timedOut || r.skipped)) noAnswer = true;
        if (r && r.timedOut && !r.skipped) dialogLeft = true;
        return r && r.code === 0 ? String(r.stdout || '').replace(/\r?\n$/, '') : null;
      };
    let noAnswer = false;
    let dialogLeft = false;
    let pw = null;
    try {
      pw = await readKey();
    } catch (e) {
      pw = null;
    }
    if (!pw && noAnswer) {
      if (dialogLeft) saveState({ appRecaptureAskAfter: new Date(nowMs + UNANSWERED_PAUSE).toISOString() });
      return { result: 'skipped', reason: 'keychain-no-answer' };
    }
    if (st.appRecaptureAskAfter) saveState({ appRecaptureAskAfter: null }); // answered, one way or the other
    if (!pw) {
      saveState({ appRecaptureBlockedUntil: new Date(nowMs + DAY).toISOString() });
      return { result: 'skipped', reason: 'keychain-locked' };
    }
    probeCtx = Object.assign({}, ctx, { safeStoragePassword: pw });
  }
  // The app's files are read and copied in one go, never in the middle of a switch.
  const { jarTimes } = await import('./sessionage.js');
  const madeAt = (file) => (jarTimes(file, { run: ctx.run }) || {}).signedInAt || null;
  const loginText = function () {
    try {
      return fs.readFileSync(appauth.configPath(ctx), 'utf8');
    } catch {
      return null;
    }
  };
  const r = await underLock(ctx, function () {
    // The lock holds back other keyflips, not the app, and Claude can be opened now: what is copied must be what was
    // identified.
    const seen = { login: loginText(), madeAt: madeAt(live) };
    let det;
    try {
      det = appauth.detectAppAccount(probeCtx);
    } catch (e) {
      return { result: 'skipped', reason: errText(e) };
    }
    if (det && det.reason === 'keychain-locked') {
      saveState({ appRecaptureBlockedUntil: new Date(nowMs + DAY).toISOString() });
      return { result: 'skipped', reason: 'keychain-locked' };
    }
    saveState({ appJarSeenMtime: jarMtime });
    if (!det || det.reason || !det.org) return { result: 'skipped', reason: (det && det.reason) || 'unidentified' };
    // The same rule a switch uses: the login itself says whose it is; one that fits several profiles of an
    // organization (a Team plan) or none is not written anywhere.
    const name = appauth.ownerOfLogin(ctx, det);
    if (!name)
      return { result: 'skipped', reason: name === '' ? 'no saved profile for this login' : 'ambiguous profile' };
    // The person may have put a newer sign-in back since (`keyflip restore-capture`).
    if (appauth.liveSignInIsOlder(ctx, name) === true)
      return { result: 'skipped', account: name, reason: 'the saved login is from a later sign-in' };
    const cap = appauth.profileCookiesPath(ctx, name);
    try {
      if (fs.existsSync(cap) && fs.statSync(cap).mtimeMs >= jarMtime) return { result: 'unchanged', account: name };
    } catch (e) {
      /* fall through to a capture */
    }
    const r = appauth.snapshotToProfile(ctx, name, {
      run: ctx.run,
      accept: (file) => loginText() === seen.login && madeAt(file) === seen.madeAt,
    });
    if (r && r.changed) {
      saveState({ appJarSeenMtime: null }); // the next pass looks again
      return { result: 'skipped', account: name, reason: r.reason };
    }
    if (r && r.ok) return { result: r.cookies === 'ok' ? 'refreshed' : 'incomplete', account: name };
    return { result: r && r.refused ? 'refused' : 'failed', account: name, reason: (r && r.reason) || null };
  });
  return r === BUSY ? { result: 'skipped', reason: 'another keyflip is at work' } : r;
}

// Someone signed in in the Claude app and keyflip could not save it by itself: say so once per sign-in, at most
// once a day (the app also renews its cookie by itself, which looks the same from here).
async function tellUnsavedSignIn(ctx, made, opts) {
  const st = readJson(healthPath(ctx)) || {};
  const nowMs = nowMsOf(ctx, opts);
  if (st.unsavedSignIn === made.signedInAt || nowMs - (st.unsavedSignInToldAt || 0) < DAY) return;
  const notify =
    opts.notify !== undefined
      ? opts.notify
      : async function (c, ev, payload) {
          return (await import('./notify.js')).send(c, ev, payload, { force: true });
        };
  if (!notify) return;
  await notify(ctx, 'login-unsaved', {
    message:
      'You signed in in the Claude app, but that sign-in is not saved. Save it, or the next switch back to this ' +
      'account asks you to sign in again: keyflip add --app',
  });
  writeJson(
    healthPath(ctx),
    Object.assign(readJson(healthPath(ctx)) || {}, { unsavedSignIn: made.signedInAt, unsavedSignInToldAt: nowMs }),
  );
}

// One renewal pass. Every renewal (success or failure) is one ledger event; a failure deletes
// nothing — a refresh writes only on success, and a capture is replaced only by one that can sign in.
async function renewTick(ctx, opts) {
  opts = opts || {};
  const out = { at: new Date(nowMsOf(ctx, opts)).toISOString(), renewals: [] };
  // 1. Claude CLI OAuth (guarded: in-use accounts are held back, a lock serialises with `refresh`).
  try {
    const refreshDue = opts.refreshDue || (await import('./oauth.js')).refreshDue;
    const res = await refreshDue(ctx, {});
    (res.results || []).forEach(function (r) {
      if (!CLI_LEDGER[r.status]) return;
      const ev = {
        kind: 'login-renewal',
        provider: 'claude-cli',
        account: r.account,
        surface: 'cli',
        result: r.status,
      };
      if (r.error) ev.error = String(r.error).slice(0, 160);
      record(ctx, ev);
      noteRenewal(ctx, 'claude-cli/' + r.account, r.status, ev.error);
      out.renewals.push(ev);
    });
  } catch (e) {
    const ev = {
      kind: 'login-renewal',
      provider: 'claude-cli',
      account: '-',
      surface: 'cli',
      result: 'error',
      error: errText(e),
    };
    record(ctx, ev);
    out.renewals.push(ev);
  }
  // 2. The desktop app's saved session copy.
  if (opts.app !== false) {
    try {
      // A sign-in made by hand in the open app is saved without the Keychain when it is certain whose it is.
      const saveNew = opts.saveNew || (await import('./appsignin.js')).saveNew;
      const saved = await underLock(ctx, () => saveNew(ctx));
      const made = saved === BUSY ? { result: 'unknown', reason: 'settling' } : saved;
      // Not certain yet: a later pass looks again. The pass below goes by config.json, which can still hold the
      // login before this one, so it runs only when the log says nothing against it.
      const wait = made.result === 'not-saved' || (made.result === 'unknown' && made.reason !== 'no-line');
      const r =
        made.result === 'refreshed' || wait
          ? made
          : opts.recaptureApp
            ? await opts.recaptureApp(ctx)
            : await recaptureApp(ctx, opts);
      const kept = !!r && (r.result === 'refreshed' || r.result === 'unchanged');
      if (made.result === 'not-saved' || (made.result === 'unknown' && made.reason !== 'settling' && !kept))
        await tellUnsavedSignIn(ctx, made, opts);
      if (r && !wait && r.result !== 'skipped' && r.result !== 'unchanged') {
        const ev = {
          kind: 'login-renewal',
          provider: 'claude-app',
          account: r.account || '-',
          surface: 'app',
          result: r.result,
        };
        if (r.reason) ev.error = String(r.reason).slice(0, 160);
        record(ctx, ev);
        if (r.account) noteRenewal(ctx, 'claude-app/' + r.account, r.result, ev.error);
        out.renewals.push(ev);
      }
    } catch (e) {
      const ev = {
        kind: 'login-renewal',
        provider: 'claude-app',
        account: '-',
        surface: 'app',
        result: 'error',
        error: errText(e),
      };
      record(ctx, ev);
      out.renewals.push(ev);
    }
  }
  // 3. The table, and once-a-day notices for what needs a human.
  try {
    // In the background the table never asks the Keychain for the desktop app's key (no dialog
    // every 15 minutes): the session report then names the live app by its config only.
    const quietCtx = Object.prototype.hasOwnProperty.call(ctx, 'safeStoragePassword')
      ? ctx
      : Object.assign({}, ctx, { safeStoragePassword: null });
    const health = await collect(quietCtx, opts.collect || {});
    let notify = opts.notify;
    if (notify === undefined) {
      const nm = await import('./notify.js');
      notify = function (c, ev, payload) {
        return nm.send(c, ev, payload, {});
      };
    }
    out.notices = await publish(ctx, health, { notify: notify, now: opts.now });
  } catch (e) {
    out.healthError = errText(e);
  }
  return out;
}

// Throttle for the 5-minute daemon loop: true when a renewal pass is due.
function renewDue(ctx, nowMs) {
  const st = readJson(healthPath(ctx)) || {};
  const last = st.renewedAt ? Date.parse(st.renewedAt) : 0;
  return !last || nowMs - last >= RENEW_INTERVAL_MS - 30000;
}
function markRenewed(ctx, nowMs) {
  const st = readJson(healthPath(ctx)) || {};
  st.renewedAt = new Date(nowMs).toISOString();
  try {
    writeJson(healthPath(ctx), st);
  } catch (e) {
    /* ignore */
  }
}

function readState(ctx) {
  return readJson(healthPath(ctx));
}

// Why the snapshot that is there cannot be used, or null when it can or when there is none.
function stateFault(ctx) {
  try {
    JSON.parse(fs.readFileSync(healthPath(ctx), 'utf8'));
    return null;
  } catch (e) {
    if (isMissing(e)) return null;
    if (e instanceof SyntaxError) return 'the login snapshot is damaged: ' + healthPath(ctx);
    return unreadable('the login snapshot', healthPath(ctx), e).message;
  }
}

export {
  PROVIDERS,
  HUMAN_WINDOW_MS,
  RENEW_INTERVAL_MS,
  NOTICE_EVENT,
  collect,
  notices,
  publish,
  renewTick,
  renewDue,
  markRenewed,
  recaptureApp,
  readState,
  stateFault,
  healthPath,
  noticesPath,
  settle,
  row,
};
