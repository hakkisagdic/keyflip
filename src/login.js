// Helpers for `keyflip login` — capture the credential minted by an isolated,
// OFFICIAL `claude auth login` (run with CLAUDE_CONFIG_DIR=<temp>). Claude writes
// the token to <temp>/.credentials.json; on macOS it may migrate to a Keychain
// item named "Claude Code-credentials-<sha256(dir)[:8]>". We read whichever
// exists, so the user's real login is never touched.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import _cp from 'child_process';
import * as _exec from './exec.js';
import * as _claude from './claude.js';
import * as _profiles from './profiles.js';
import * as _core from './core.js';
import * as _longtoken from './longtoken.js';
import * as _dupcred from './dupcred.js';
import * as _identity from './identity.js';
import * as _loginwrite from './loginwrite.js';
import * as _oauth from './oauth.js';
import * as _claudesources from './claudesources.js';
import * as _usage from './usage.js';
import _os from 'os';
import _readline from 'readline';

// macOS Keychain service name Claude derives for a non-default CLAUDE_CONFIG_DIR.
function isoKeychainService(dir) {
  return 'Claude Code-credentials-' + crypto.createHash('sha256').update(String(dir)).digest('hex').slice(0, 8);
}

// Return the blob unchanged if it's a well-formed OAuth credential, else null.
function validBlob(s) {
  try {
    const d = JSON.parse(s);
    return d && d.claudeAiOauth && typeof d.claudeAiOauth.accessToken === 'string' && d.claudeAiOauth.accessToken.trim()
      ? s
      : null;
  } catch (e) {
    return null;
  }
}

// Read the credential an isolated `claude auth login` produced. Order: the
// plaintext file first (Linux/Windows always, macOS before migration), then the
// hashed macOS Keychain item. `opts.run` is exec.run; `opts.platform` selects OS.
function readIsolatedCredential(dir, opts) {
  opts = opts || {};
  const platform = opts.platform || process.platform;
  try {
    const s = fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8');
    const v = validBlob(s);
    if (v) return v;
  } catch (e) {
    /* not a file — try keychain */
  }
  if (platform === 'darwin' && opts.run) {
    const svc = isoKeychainService(dir);
    const r = opts.run('/usr/bin/security', ['find-generic-password', '-s', svc, '-w'], undefined, { timeoutMs: 8000 });
    if (r && r.code === 0 && r.stdout) {
      const v = validBlob(String(r.stdout).trim());
      if (v) return v;
    }
  }
  return null;
}

// Parse `claude auth status` JSON output → { email, orgId, orgName, plan } | null.
function parseAuthStatus(stdout) {
  try {
    const j = JSON.parse(String(stdout || '').trim());
    if (!j || typeof j !== 'object') return null;
    return {
      email: j.email || null,
      orgId: j.orgId || null,
      orgName: j.orgName || null,
      plan: j.subscriptionType || null,
      loggedIn: !!j.loggedIn,
    };
  } catch (e) {
    return null;
  }
}

// Best-effort removal of the hashed Keychain item Claude may have created. Never throws; true when no such item is
// left (deleted, never there, or not macOS), false when that is not known.
function cleanIsolatedKeychain(dir, opts) {
  opts = opts || {};
  if ((opts.platform || process.platform) !== 'darwin') return true;
  if (!opts.run) return false;
  try {
    const r = opts.run('/usr/bin/security', ['delete-generic-password', '-s', isoKeychainService(dir)], undefined, {
      timeoutMs: 8000,
    });
    return !!r && (r.code === 0 || r.code === 44); // 44: no such item
  } catch (e) {
    return false;
  }
}

// Build the `claude auth login` argv from options. Pure — one place both the auto and
// manual login paths use, so `--sso`/`--console`/`--email` can't silently drift apart.
function buildLoginArgs(opts) {
  opts = opts || {};
  const args = ['auth', 'login', opts.useConsole ? '--console' : '--claudeai'];
  if (opts.sso) args.push('--sso');
  if (opts.email) args.push('--email', opts.email);
  return args;
}

const SIGN_IN_URL = 'https://claude.ai/login';

// Whose login this must be: the e-mail asked for, else the one of the saved account that was named.
// -> an e-mail, or null (a new account: whoever signs in).
function expectedEmail(ctx, opts) {
  const saved = (opts.name && _profiles.email(ctx.configDir, opts.name)) || '';
  if (saved && opts.email && saved.toLowerCase() !== opts.email.toLowerCase()) {
    const e = /** @type {any} */ (new Error("'" + opts.name + "' is saved for " + saved + ', not ' + opts.email));
    e.code = 'name-taken';
    throw e;
  }
  return saved || opts.email || null;
}

// The browser was signed in to another account. The way out is a private window: clearing claude.ai cookies (--fresh,
// `browser logout`) signs every browser out and disconnects the Claude extension.
function mismatchError(actual, want, opts) {
  const named = opts.name && _profiles.isValidName(opts.name) ? opts.name : null;
  const again =
    'keyflip login' + (named ? ' ' + named : '') + (opts.email ? ' --email ' + opts.email : '') + ' --manual';
  const e = /** @type {any} */ (
    new Error('the browser is signed in as ' + actual + ', not ' + want + '; nothing was saved')
  );
  e.code = 'mismatch';
  e.actual = actual;
  e.expected = want;
  e.url = SIGN_IN_URL;
  e.help =
    'Open the sign-in page in a private window and sign in as ' +
    want +
    ': ' +
    SIGN_IN_URL +
    '\nThen run `' +
    again +
    '`, open the URL it prints in that same private window (not the tab that opens by itself), and paste the code.';
  return e;
}

// A new login was saved: what is stored about the old one (its refused renewal, its dead or duplicate mark, its last
// failed usage read) is no longer true. Without this `keyflip list` and the quota rows still say "refresh failed" and
// "login dead". Best effort: the login itself is saved already.
function clearLoginFailure(ctx, name) {
  try {
    const st = _oauth.readRefreshState(ctx);
    if (st[name]) {
      delete st[name];
      _oauth.writeRefreshState(ctx, st);
    }
  } catch (e) {
    /* best effort */
  }
  _claudesources.forgetLoginFailure(ctx, name);
  _usage.forgetFailedRead(ctx, name);
}

// Run the OFFICIAL `claude auth login` in an isolated CLAUDE_CONFIG_DIR and save
// the minted token as a keyflip profile. Pure mechanics (no printing) so both the
// CLI and the MCP server can use it. opts: { email, name, useConsole, sso, stdio }.
// A name that is saved already means that account: a login of anyone else is refused, and nothing is written.
// Returns { status:'captured'|'refreshed', name, email }. Throws Error with a
// `.code` ('claude-missing'|'login-failed'|'no-cred'|'mismatch'|'name-taken'|'unverified').
// opts.waitForPerson(fn): runs fn, the part in which a person signs in; a caller that holds the lock lets it go there.
async function performLogin(ctx, opts) {
  opts = opts || {};
  const os = _os;
  const cp = _cp;
  const exec = _exec;
  const claude = _claude;

  // Also says before the browser opens when a name and an --email do not belong together.
  const want = expectedEmail(ctx, opts);
  const isoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-login-'));
  const env = Object.assign({}, process.env, { CLAUDE_CONFIG_DIR: isoDir });
  try {
    try {
      claude.writeConfig(path.join(isoDir, '.claude.json'), { hasCompletedOnboarding: true });
    } catch (e) {
      /* best-effort */
    }
    const args = buildLoginArgs(Object.assign({}, opts, { email: want }));
    const signIn = function () {
      return cp.spawnSync('claude', args, { stdio: opts.stdio || 'inherit', env: env });
    };
    const r = opts.waitForPerson ? await opts.waitForPerson(signIn) : signIn();
    if (r.error) {
      const e = new Error(
        'could not run `claude auth login` (is Claude Code installed and on PATH?): ' + r.error.message,
      );
      e.code = 'claude-missing';
      throw e;
    }
    if (typeof r.status === 'number' && r.status !== 0) {
      const e = new Error('the login did not complete (exit ' + r.status + ')');
      e.code = 'login-failed';
      throw e;
    }
    return captureFromIso(ctx, isoDir, env, opts);
  } finally {
    cleanIsolatedKeychain(isoDir, { platform: ctx.platform, run: exec.run });
    try {
      fs.rmSync(isoDir, { recursive: true, force: true });
    } catch (e) {
      /* ignore */
    }
  }
}

// The saved account a sign-in belongs to: identity.whichSaved's answer.
function savedForLogin(ctx, email, org) {
  return email
    ? _identity.whichSaved(ctx, { emailAddress: email, organizationUuid: org })
    : { name: null, among: [], fits: false, same: [] };
}

function whichOfThem(email, names) {
  const e = /** @type {any} */ (
    new Error(
      email +
        ' is saved more than once: ' +
        names.join(', ') +
        '. Nothing was saved; name the one you mean, for example: keyflip login ' +
        names[0],
    )
  );
  e.code = 'name-needed';
  return e;
}

// Can the sign-in (saved: savedForLogin's answer for it) be the account saved as `name`?
const canBeThat = (saved, name) => (saved.fits ? saved.among : []).concat(saved.same, saved.name || []).includes(name);

function notThatOne(saved, name, email) {
  const e = /** @type {any} */ (
    new Error(
      saved.name
        ? `this login belongs to the saved account '${saved.name}', not to '${name}'; nothing was saved. Use the name '${saved.name}'`
        : `'${name}' is saved for another organization of ${email}; nothing was saved. Give this login its own name`,
    )
  );
  e.code = 'name-taken';
  return e;
}

// Read the credential an isolated `claude auth login` just wrote, resolve the real
// identity (guard against the browser-session mismatch), and save it as a profile.
// Throws Error with `.code` on failure. Shared by the auto and manual login paths.
function captureFromIso(ctx, isoDir, env, opts) {
  opts = opts || {};
  const exec = _exec;
  const profiles = _profiles;
  const core = _core;
  const run = opts.run || exec.run;
  const want = expectedEmail(ctx, opts);
  const blob = readIsolatedCredential(isoDir, { platform: ctx.platform, run: run });
  if (!blob) {
    const e = new Error('login completed but the new credential could not be read from the isolated store');
    e.code = 'no-cred';
    throw e;
  }
  let em = null,
    org = null;
  const st = parseAuthStatus(run('claude', ['auth', 'status'], undefined, { timeoutMs: 8000, env: env }).stdout);
  if (st) {
    em = st.email || null;
    org = st.orgId || null;
  }
  if (want && em && em.toLowerCase() !== want.toLowerCase()) throw mismatchError(em, want, opts);
  // Where an account is expected, only a login that is known to be that account is saved, under any name.
  if (want && !em) {
    const e = /** @type {any} */ (
      new Error('could not check that the account that signed in is ' + want + '; nothing was saved')
    );
    e.code = 'unverified';
    throw e;
  }
  const named = opts.name && profiles.exists(ctx.configDir, opts.name) ? opts.name : null;
  // The same e-mail can be saved for two organizations.
  const saved = savedForLogin(ctx, em, org);
  if (named && want && !canBeThat(saved, named)) throw notThatOne(saved, named, em);
  const existing = named && want ? named : saved.name;
  if (!existing && saved.fits && !opts.name) throw whichOfThem(em, saved.among);
  const finalName = existing || opts.name || (em ? core.freeName(ctx, em) : core.autoName(ctx, ''));
  if (!existing && profiles.exists(ctx.configDir, finalName) && (em || profiles.email(ctx.configDir, finalName))) {
    const e = new Error("profile '" + finalName + "' already exists for a different account — pass a name");
    e.code = 'name-taken';
    throw e;
  }
  _loginwrite.writeSaved(ctx, finalName, blob, { keepNew: true });
  const prev = (existing && profiles.read(ctx.configDir, existing)) || {};
  const before = prev.oauthAccount || {};
  const next = {
    name: finalName,
    email: em || '',
    // The sign-in does not name the account id; the saved one stays.
    oauthAccount: _identity.accountInfo(prev.oauthAccount, { email: em, org: org }, null).oauthAccount,
    userID: '',
    savedAt: ctx.now(),
    viaLogin: true,
  };
  // The live login's label can be older than this organization: identity.whichSaved has to know.
  if (org && before.accountUuid && (!before.organizationUuid || prev.orgByLogin)) next.orgByLogin = true;
  profiles.write(ctx.configDir, next);
  clearLoginFailure(ctx, finalName);
  return { status: existing ? 'refreshed' : 'captured', name: finalName, email: em || null };
}

// Pull the OAuth `code` out of whatever the user pastes — a bare code, or the full
// redirect URL (…/callback?code=XXX&state=…). Returns the trimmed input otherwise.
function extractCode(line) {
  const s = String(line || '').trim();
  const m = s.match(/[?&]code=([^&\s]+)/);
  if (!m) return s;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    // A malformed escape (`%zz`) must not throw here: the caller feeds the
    // result to the login child, and a throw would be mistaken for a dead child
    // and leave the login waiting forever. Fall back to the raw value.
    return m[1].trim();
  }
}

// Manual/paste login: run the isolated `claude auth login` interactively; the user
// completes the sign-in however they like (email code, magic link, …) and pastes
// the resulting code OR the whole redirect URL, which we feed to claude. Resolves
// like performLogin. Interactive — for a real terminal, not the MCP server.
async function performLoginManual(ctx, opts) {
  opts = opts || {};
  const want = expectedEmail(ctx, opts); // throws (rejects) before the browser opens, as in performLogin
  const isoDir = fs.mkdtempSync(path.join(_os.tmpdir(), 'keyflip-login-'));
  const env = Object.assign({}, process.env, { CLAUDE_CONFIG_DIR: isoDir });
  try {
    try {
      _claude.writeConfig(path.join(isoDir, '.claude.json'), { hasCompletedOnboarding: true });
    } catch (e) {
      /* best-effort */
    }
    const args = buildLoginArgs(Object.assign({}, opts, { email: want }));
    const signIn = function () {
      return signInByHand(args, env);
    };
    await (opts.waitForPerson ? opts.waitForPerson(signIn) : signIn());
    // The child finished — either the browser callback completed it, or it accepted
    // the code we fed. Capture whatever credential it wrote.
    return captureFromIso(ctx, isoDir, env, opts);
  } finally {
    cleanIsolatedKeychain(isoDir, { platform: ctx.platform, run: _exec.run });
    try {
      fs.rmSync(isoDir, { recursive: true, force: true });
    } catch (e) {
      /* ignore */
    }
  }
}

// Resolves when the login child has ended, however it ended.
function signInByHand(args, env) {
  return new Promise(function (resolve, reject) {
    let settled = false,
      rl = null;
    function done(fn, arg) {
      if (settled) return;
      settled = true;
      try {
        if (rl) rl.close();
      } catch (e) {
        /* */
      }
      fn(arg);
    }

    const child = _cp.spawn('claude', args, { stdio: ['pipe', 'inherit', 'inherit'], env: env });
    child.on('error', function (e) {
      const err = new Error('could not run `claude auth login`: ' + e.message);
      err.code = 'claude-missing';
      done(reject, err);
    });
    child.on('exit', function () {
      done(resolve);
    });

    rl = _readline.createInterface({ input: process.stdin, output: process.stderr });
    rl.question(
      '\nSign in in the browser (email code, magic link, whatever). When you see a code — or land on the redirect URL — paste it here and press Enter\n(or just wait if the browser finishes on its own): ',
      function (line) {
        try {
          child.stdin.write(extractCode(line) + '\n');
        } catch (e) {
          /* child may already be gone */
        }
      },
    );
  });
}

// Sign the Claude Code CLI out (official logout + clear the live credential +
// strip the account from ~/.claude.json). Never touches saved keyflip profiles.
function cliLogout(ctx) {
  const exec = _exec;
  const claude = _claude;
  try {
    exec.run('claude', ['auth', 'logout'], undefined, { timeoutMs: 8000 });
  } catch (e) {
    /* best-effort */
  }
  try {
    ctx.store.delLive();
  } catch (e) {
    /* already gone */
  }
  try {
    const c = claude.readConfig(ctx.claudeConfigPath);
    if (c && (c.oauthAccount || c.userID)) {
      delete c.oauthAccount;
      delete c.userID;
      claude.writeConfig(ctx.claudeConfigPath, c);
    }
  } catch (e) {
    /* ignore */
  }
  return true;
}

// Open a URL in the default browser. The URL carries only a PKCE challenge + state, never a secret,
// so argv is fine here. Windows: rundll32, because `cmd /c start` splits the query string on `&`.
function openUrl(ctx, url, run) {
  const r = run || _exec.run;
  const p = ctx.platform;
  try {
    if (p === 'darwin') r('/usr/bin/open', [url]);
    else if (p === 'win32') r('rundll32', ['url.dll,FileProtocolHandler', url]);
    else r('xdg-open', [url]);
  } catch (e) {
    /* the printed URL is the fallback */
  }
}

// `keyflip login [name] --long-lived [--email x]` — mint a one-year inference-only CLI token for an
// account (longtoken.js) and file it where a switch will find it. One browser "Authorize" click.
//   * The account's expected identity comes from its saved profile (or --email); a token for anyone
//     else is refused before it is stored.
//   * It always goes into the `longlived__<name>` slot. It ALSO replaces the normal slot when that is
//     missing or dead for good (no refresh token) — a dead login is worth nothing, and every reader
//     that only looks at the normal slot then sees a working CLI credential.
//   * If this account is the one the machine is on and its live credential is dead, the live item is
//     replaced too, so the CLI works right now without a switch.
// Resolves { name, email, expiresAt, status:'added'|'updated', replacedProfile, replacedLive, problems }.
// problems: a login that was not replaced because it could not be read or copied, one line each.
// opts: { name, email, open(url), print(url), mint (test seam), now }
async function performLongLived(ctx, opts) {
  opts = opts || {};
  const longtoken = _longtoken;
  const profiles = _profiles;
  const core = _core;
  const now = opts.now !== undefined ? opts.now : Date.now();
  let name = opts.name || null;
  let meta = name ? profiles.read(ctx.configDir, name) : null;
  if (!meta && opts.email) {
    const saved = savedForLogin(ctx, opts.email, null);
    if (!saved.name && saved.fits && !name) throw whichOfThem(opts.email, saved.among);
    if (saved.name) {
      meta = profiles.read(ctx.configDir, saved.name);
      name = saved.name;
    }
  }
  const metaEmail = (meta && meta.email) || '';
  if (opts.email && metaEmail && metaEmail.toLowerCase() !== opts.email.toLowerCase()) {
    const e = new Error("profile '" + name + "' belongs to " + metaEmail + ', not ' + opts.email);
    e.code = 'name-taken';
    throw e;
  }
  const want = metaEmail || opts.email || null;
  const org = (meta && meta.oauthAccount && meta.oauthAccount.organizationUuid) || null;
  let prev = null;
  if (meta)
    try {
      prev = ctx.store.getProfile(name);
    } catch (e) {
      prev = null;
    }
  const res = await (opts.mint || longtoken.mint)({
    email: want,
    org: org,
    prev: prev,
    open: opts.open,
    print: opts.print,
    now: now,
  });
  if (meta) meta = profiles.read(ctx.configDir, name); // the click takes minutes: the account may be removed by now
  // An account saved without its organization: the token can be of another saved one.
  const whose = meta && metaEmail && !org && res.org ? savedForLogin(ctx, metaEmail, res.org) : null;
  if (whose && !canBeThat(whose, name)) throw notThatOne(whose, name, metaEmail);
  // No profile matched up front (bare `--long-lived` or a new name): the token says who it is.
  if (!meta) {
    const em = res.email || '';
    const saved = savedForLogin(ctx, em, res.org);
    if (saved.name) {
      meta = profiles.read(ctx.configDir, saved.name);
      name = saved.name;
    }
    if (!meta) {
      // Also when it can be one of several: a name of its own takes nobody's place.
      name = name || (em ? core.freeName(ctx, em) : core.autoName(ctx, ''));
      if (!profiles.isValidName(name)) throw new Error("invalid profile name: '" + name + "'");
      if (profiles.exists(ctx.configDir, name) && (em || profiles.email(ctx.configDir, name))) {
        const e = new Error("profile '" + name + "' already exists for a different account — pass a name");
        e.code = 'name-taken';
        throw e;
      }
    }
  }
  const status = meta ? 'updated' : 'added';
  _loginwrite.writeSaved(ctx, name, res.blob, { slot: longtoken.storeName(name), keepNew: true });
  const problems = [];
  // The one-year token is saved by now, so a login that has to stay is told and stops nothing else.
  const replace = function (what, write) {
    try {
      write();
      return true;
    } catch (e) {
      if (!e || e.code !== 'EKEEPLOGIN') throw e;
      problems.push(what + ' was not replaced: ' + e.message);
      return false;
    }
  };
  let cur = null;
  let unread = false;
  try {
    cur = ctx.store.getProfile(name);
  } catch (e) {
    unread = true; // it is not known whether it still works
  }
  // The saved profile is replaced when it cannot be used any more, and also when it is a copy of
  // another account's token (duplicate credential): kept, it would still be the one a switch writes.
  let dupProfile = false;
  if (cur && !longtoken.isDead(cur, now)) {
    try {
      const t = JSON.parse(cur).claudeAiOauth.accessToken;
      dupProfile = !!t && _dupcred.twinsOf(ctx, name, { token: t }).length > 0;
    } catch (e) {
      dupProfile = false;
    }
  }
  let replacedProfile = unread || !cur || longtoken.isDead(cur, now) || dupProfile;
  // One that could not be read is looked at again: a login that still works stays.
  const mayGo = (prev) =>
    !prev || dupProfile || longtoken.isDead(prev, now)
      ? { ok: true }
      : { ok: false, reason: 'it could be read only at the second try, and it still works' };
  if (replacedProfile)
    replacedProfile = replace('its normal login', () => _loginwrite.writeSaved(ctx, name, res.blob, { check: mayGo }));
  if (replacedProfile) clearLoginFailure(ctx, name);
  if (!meta) {
    const oa = {};
    if (res.org) oa.organizationUuid = res.org;
    if (res.email) oa.emailAddress = res.email;
    profiles.write(ctx.configDir, {
      name: name,
      email: res.email || '',
      oauthAccount: oa,
      userID: '',
      savedAt: ctx.now(),
    });
  }
  let replacedLive = false;
  const live = _identity.liveSync(ctx);
  const names = _identity.labelOf(ctx).same; // one account under two names
  if (live.name === name || (names.indexOf(live.name) !== -1 && names.indexOf(name) !== -1)) {
    replace('the login that is live', function () {
      const held = _loginwrite.readLive(ctx);
      if (held && !longtoken.isDead(held, now)) return;
      _loginwrite.writeLive(ctx, name, res.blob, name);
      replacedLive = true;
    });
  }
  return {
    name: name,
    email: res.email,
    expiresAt: res.expiresAt,
    status: status,
    replacedProfile: replacedProfile,
    replacedLive: replacedLive,
    problems: problems,
  };
}

export {
  buildLoginArgs,
  isoKeychainService,
  validBlob,
  readIsolatedCredential,
  parseAuthStatus,
  cleanIsolatedKeychain,
  SIGN_IN_URL,
  clearLoginFailure,
  performLogin,
  performLoginManual,
  captureFromIso,
  extractCode,
  cliLogout,
  openUrl,
  performLongLived,
};
