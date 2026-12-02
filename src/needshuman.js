// @ts-check
// "Needs human" notices: the steps keyflip's own agent must never do for a person.
//
// A background step (a browser reading through a saved session, a renewal, a desktop move) that
// meets a password field, a CAPTCHA or an OAuth consent screen STOPS there and writes a notice. It
// never types a password, never solves a CAPTCHA and never approves an OAuth prompt.
//
// Notices live in <configDir>/needs-human.json (mode 0600), one per key; the same key raised again
// on the same day only updates its count. Each new notice also goes to the ledger (kind
// `needs-human`). The daemon UI and `keyflip daemon status` read them; `keyflip daemon clear <key>`
// (or a later successful step calling clear()) closes one.
import fs from 'fs';
import path from 'path';
import { atomicWrite } from './fsutil.js';
import * as ledger from './ledger.js';

const FILE = 'needs-human.json';
const MAX_NOTICES = 200;

// Page shapes a background step must stop on. Checked against the page text (HTML or plain) and URL.
const PATTERNS = [
  {
    kind: 'captcha',
    re: /g-recaptcha|hcaptcha|cf-turnstile|challenges\.cloudflare\.com|cf-chl-|just a moment\.\.\.|verify you are human|are you a robot|i'?m not a robot|captcha/i,
  },
  {
    kind: 'password',
    re: /<input[^>]+type\s*=\s*["']?password|enter your password|parolan[ıi]z[ıi] girin|şifrenizi girin|sign in to continue|log in to continue|continue with google|continue with email/i,
  },
  {
    kind: 'oauth-consent',
    re: /authorize (?:access|this app)|wants to access your|grant access|allow access to your account|oauth\/authorize|consent/i,
  },
  {
    kind: 'two-factor',
    re: /verification code|two-factor|2-step|two-step|authenticator app|security key|passkey|doğrulama kodu|iki adımlı/i,
  },
];

const URL_PATTERNS = [
  { kind: 'password', re: /\/(?:login|signin|sign-in|auth\/login)(?:[/?#]|$)/i },
  { kind: 'oauth-consent', re: /\/oauth\/authorize|\/o\/oauth2\/|consent/i },
  { kind: 'captcha', re: /challenges\.cloudflare\.com|\/cdn-cgi\/challenge/i },
];

/**
 * What kind of human-only page this is, or null. page: { url?, text?, status?, contentType? }.
 * A JSON body is never a human page (an API answered).
 * @param {{url?: string, text?: string, status?: number, contentType?: string}} page
 */
function classify(page) {
  page = page || {};
  const text = String(page.text || '');
  const ct = String(page.contentType || '').toLowerCase();
  const trimmed = text.trim();
  const looksJson = ct.indexOf('json') !== -1 || /^[[{]/.test(trimmed);
  if (!looksJson) {
    for (const p of PATTERNS) if (p.re.test(text)) return p.kind;
  }
  const url = String(page.url || '');
  for (const p of URL_PATTERNS) if (p.re.test(url)) return p.kind;
  return null;
}

const WHAT = {
  captcha: 'a CAPTCHA / bot check',
  password: 'a sign-in page asking for a password',
  'oauth-consent': 'an OAuth consent screen',
  'two-factor': 'a two-factor / verification-code prompt',
};

function filePath(ctx) {
  return path.join(ctx.configDir, FILE);
}

function readAll(ctx) {
  try {
    const j = JSON.parse(fs.readFileSync(filePath(ctx), 'utf8'));
    return j && typeof j === 'object' && j.notices && typeof j.notices === 'object' ? j.notices : {};
  } catch {
    return {};
  }
}

function writeAll(ctx, notices) {
  const keys = Object.keys(notices);
  if (keys.length > MAX_NOTICES) {
    keys
      .sort(function (a, b) {
        return String(notices[a].lastAt).localeCompare(String(notices[b].lastAt));
      })
      .slice(0, keys.length - MAX_NOTICES)
      .forEach(function (k) {
        delete notices[k];
      });
  }
  fs.mkdirSync(ctx.configDir, { recursive: true });
  atomicWrite(filePath(ctx), JSON.stringify({ schemaVersion: 1, notices: notices }, null, 2) + '\n', 0o600);
}

function nowIso(opts) {
  return new Date(opts && typeof opts.nowMs === 'number' ? opts.nowMs : Date.now()).toISOString();
}

/**
 * Raise (or refresh) a notice. n: { key, source, kind, account?, text, fix? }. Returns
 * { raised: true } for a new notice (ledger line written), { raised: false } for a known one.
 */
function raise(ctx, n, opts) {
  opts = opts || {};
  const at = nowIso(opts);
  const key = String(n.key || n.source + '/' + (n.account || '-') + '/' + n.kind).slice(0, 200);
  const all = readAll(ctx);
  const prev = all[key];
  const text = ledger.scrub(String(n.text || ''), null, 300);
  all[key] = {
    key: key,
    source: String(n.source || 'keyflip'),
    kind: String(n.kind || 'needs-human'),
    account: n.account ? String(n.account) : null,
    text: text,
    fix: n.fix ? ledger.scrub(String(n.fix), null, 200) : null,
    firstAt: prev ? prev.firstAt : at,
    lastAt: at,
    count: prev ? (prev.count || 1) + 1 : 1,
  };
  try {
    writeAll(ctx, all);
  } catch {
    /* the ledger line below still carries it */
  }
  const isNew = !prev || String(prev.lastAt).slice(0, 10) !== at.slice(0, 10);
  if (isNew) {
    try {
      ledger.append(ctx, {
        kind: 'needs-human',
        tool: 'keyflip',
        surface: String(n.source || 'keyflip'),
        account: n.account || undefined,
        result: String(n.kind || 'needs-human'),
        reason: text,
      });
    } catch {
      /* best effort */
    }
  }
  return { raised: isNew, notice: all[key] };
}

/**
 * A browser step's guard: if the page is a human-only page, raise a notice and return it; else null.
 * The caller must then stop (never fill, click or retry on it).
 */
function guardPage(ctx, page, where, opts) {
  const kind = classify(page);
  if (!kind) return null;
  where = where || {};
  const r = raise(
    ctx,
    {
      key: (where.source || 'browser') + '/' + (where.account || '-') + '/' + kind,
      source: where.source || 'browser',
      kind: kind,
      account: where.account || null,
      text:
        (where.what || 'A browser step') +
        (where.account ? ' for ' + where.account : '') +
        ' met ' +
        WHAT[kind] +
        '; keyflip stopped there and will not type, solve or approve anything.',
      fix: where.fix || 'sign in to it yourself in the browser, then run the step again',
    },
    opts,
  );
  return { kind: kind, notice: r.notice, raised: r.raised };
}

function list(ctx) {
  const all = readAll(ctx);
  return Object.keys(all)
    .map(function (k) {
      return all[k];
    })
    .sort(function (a, b) {
      return String(b.lastAt).localeCompare(String(a.lastAt));
    });
}

function clear(ctx, key) {
  const all = readAll(ctx);
  if (!all[key]) return false;
  delete all[key];
  writeAll(ctx, all);
  return true;
}

export { FILE, classify, raise, guardPage, list, clear, filePath };
