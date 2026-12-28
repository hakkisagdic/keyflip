// @ts-check
// Secrets that only a NAME gives away: a short password, a PIN, a key, a card number or an IBAN, as people type them in
// a chat, in English and in Turkish, with a colon or without (`parolam x1y2z3`). secretscan.js knows keys by their shape;
// this is for text that people read. Only the value goes, and only when it looks like a password: an answer (`Şifre:
// yok`), the id of a commit and the name of a field stay, and so does a password that is a plain word.
import * as _secretscan from './secretscan.js';

// Letters as people type them: with or without the dots of ş, ı and ğ, also when a dot is a character of its own.
const S = '[sSşŞ]\\u0327?';
const I = '[iIıİ]\\u0307?';
const G = '[gGğĞ]\\u0306?';
const O = '[oOöÖ]\\u0308?';
const U = '[uUüÜ]\\u0308?';
const SUFFIX = "\\p{L}{0,20}(?:['’]\\p{L}{1,10})?";
const TURKISH_PASSWORD = '(?:' + S + I + 'fre|parola)' + SUFFIX;
const ANAHTAR = 'anahtar' + SUFFIX;
const TURKISH_KEY =
  '(?:api|g' + I + 'zl' + I + '|' + O + 'zel|er' + I + S + I + 'm|l' + I + 'sans|kurtarma)[ _-]{0,3}' + ANAHTAR;
const PASSWORD = '(?:password|passwd|passphrase|passcode|pwd)s?';
const KEY = '(?:api|secret|access|private)[ _-]?key';
const CODE =
  '(?:p' +
  I +
  "n(?:['’]?" +
  I +
  '(?:m(?:' +
  I +
  ')?)?)?(?: kod' +
  U +
  ')?|cvv2?|cvc2?|otp|' +
  '(?:do' +
  G +
  'rulama|onay|sms|g' +
  U +
  'venl' +
  I +
  'k)[ _-]kod' +
  U +
  '|(?:verification|security)[ _-]code)';

// Between a name and its value: a closing quote, mark or tag, then `:`, `=`, `=>` or an arrow, then an opening one. A
// value on the next line has a rule of its own.
const SEPARATOR =
  '(?:</[a-z]{1,8}>)?["\'`*_)]{0,4}[ \\t]{0,8}(?:=>|->|→|:=|[:=](?![:=]))' + '(?:</[a-z]{1,8}>)?[ \\t*_`]{0,8}';
const QUOTED = '"[^"\\n]{1,200}"|\'[^\'\\n]{1,200}\'';
const VALUE = '(' + QUOTED + '|[^\\s"\'`|]{1,200})';
const LEAD = '(?<![\\p{L}\\p{N}])';
// Names of nothing but a secret, and names that a field of a program has as well (`anahtar` is any key).
const SURE = '(?:' + TURKISH_PASSWORD + '|' + TURKISH_KEY + '|' + PASSWORD + '|' + KEY + ')';
const LOOSE = LEAD + '(?:pass|secret|token|' + ANAHTAR + ')';

/** @typedef {{ re: RegExp, takes: (value: string, after: string, lead: string) => boolean }} NamedRule */

/** @param {string} value @returns {string} */
const bare = (value) => value.replace(/^[("'`*_<[{]{1,8}/, '').replace(/[)"'`*_>\]},.;:?]{1,8}$/, '');

// Words with a digit in them that say how a password is kept, a size or a version.
const NO_PASSWORD =
  /^(?:(?:sha|aes|rsa|md|utf|base|rs|hs|es|ed|x|v|bcrypt|argon|scrypt|pbkdf|oauth|totp|hotp|python|node|bm|gpt|qwen)[-_]?\d[\w.-]{0,6}|\d+(?:[.,]\d+)*\s?\p{L}{1,3}|v?\d+(?:\.\d+)+)$/iu;

/**
 * Whether a value has the shape of a password: letters with digits or signs in it, which words do not have. A path, a
 * card key (`ABC-12`) and a member of an object (`req.body.x1`) are no password.
 * @param {string} value
 * @returns {boolean}
 */
function shaped(value) {
  const v = bare(value);
  if (v.length < 5 || /\s/.test(v) || !/\p{L}/u.test(v)) return false;
  if (/^[A-Z][A-Z0-9]{1,9}-\d{1,7}$/.test(v) || NO_PASSWORD.test(v)) return false;
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?:=|$)/.test(v)) return false; // the name of a variable
  if (
    /^[\w$]+(?:\.[A-Za-z_$][\w$]*)+(?:\(.*)?$/.test(v) ||
    /^(?:https?:\/\/|\.{0,2}\/|~\/)|\/.*\.[a-z]{1,5}$/.test(v) ||
    /^[("'`]?\{/.test(value) ||
    /[({|<]|[\w)\]]\[|\)[[.,;]|%[sd]/.test(v)
  )
    return false;
  // `Hayır!` is a word and `!ready` is code; `hun!ter` is neither.
  return /\d/.test(v) || /[\p{L}\p{N}][!@#%^&*+~]+[\p{L}\p{N}]/u.test(v);
}

/**
 * Whether a value is the id of a commit: 40 letters and digits of a hash, or the short form where the sentence says so.
 * @param {string} value
 * @param {string} after - What stands behind it.
 * @param {string} lead - The name before it, with what stands between the two.
 * @returns {boolean}
 */
function isCommit(value, after, lead) {
  const v = bare(value);
  if (/^[0-9a-f]{40}$/.test(v)) return true;
  if (!/^[0-9a-f]{7,12}$/.test(v)) return false;
  return (
    !/[:=>→]/.test(lead) ||
    /^['’]\p{L}|^[ \t]*(?:commit|sürüm|revision|branch|ile (?:indi|geldi|birleşti)|u[cç](?!\p{L})|ucu|dal)/iu.test(
      after,
    )
  );
}

const placeholder = (value) => _secretscan.isEnvRefOrEmpty(value) || _secretscan.isEnvRefOrEmpty(bare(value));
/** A name of a field or a file: `step_2`, `chat-search-v2`. @param {string} value @returns {boolean} */
const isField = (value) => /^[a-z]+(?:[_-][a-z0-9]+)+$/.test(bare(value));
const NOT_A_CODE =
  /^(?:-\d|[.,]\d|['’]|[ \t]*(?:port|saniye|sn|dakika|dk|saat|gün|kez|kere|defa|hane|karakter|adet|tane|satır|px|ms|dön|hata|times|second|minute|hour|digit|char|row|error))/iu;

/** @type {NamedRule[]} */
const RULES = [
  {
    re: new RegExp('(' + SURE + SEPARATOR + ')' + VALUE, 'giu'),
    takes: (value, after, lead) =>
      (shaped(value) && !isCommit(value, after, lead) && !(isField(value) && /key|anahtar/iu.test(lead))) ||
      (/^\d{4,}$/.test(bare(value)) && !/key|anahtar/iu.test(lead)),
  },
  {
    re: new RegExp('(' + LOOSE + SEPARATOR + ')' + VALUE, 'giu'),
    takes: (value, after, lead) => shaped(value) && !isField(value) && !isCommit(value, after, lead),
  },
  {
    // With no colon.
    re: new RegExp(
      '(' + LEAD + SURE + '[ \\t]{1,4}(?:(?:bu|da|de|ise|olarak|is|was|to|as)[ \\t]{1,4}){0,2})' + VALUE,
      'giu',
    ),
    takes: (value, after, lead) =>
      (shaped(value) && !isField(value) && !isCommit(value, after, lead)) ||
      (/^\d{6,8}$/.test(bare(value)) && !NOT_A_CODE.test(after)),
  },
  {
    // `the password is as follows`, and there it is on a line of its own.
    re: new RegExp(
      '(' + LEAD + SURE + '[^\\n]{0,80}\\n(?:[ \\t]*\\r?\\n){0,2}[ \\t]{0,8})(\\S{5,200})(?=[ \\t\\r]*(?:\\n|$))',
      'giu',
    ),
    takes: (value, after) =>
      shaped(value) && !isField(value) && !isCommit(value, after, '') && !/[=,;"'`(){}<>[\]\\/]/.test(value),
  },
  {
    // A row of a table, not its head.
    re: new RegExp('(^[ \\t]*\\|[^\\n]{0,80}?' + SURE + '[ \\t*_`]{0,8}\\|[ \\t*_`]{0,8})' + VALUE, 'gimu'),
    takes: (value, after, lead) =>
      shaped(value) && !isCommit(value, after, lead) && !/^[^\n]*\n[ \t]*\|[ \t:|-]+(?:\n|$)/.test(after),
  },
  {
    re: new RegExp('(' + LEAD + CODE + SEPARATOR + ')(\\d{3,8}(?:[ -]\\d{3,4})?(?!\\d))', 'giu'),
    takes: (value, after, lead) =>
      (value.length > 3 || /^cv/i.test(lead)) && !NOT_A_CODE.test(after) && !/^\d{4}-\d{2}/.test(value),
  },
  {
    re: new RegExp('(' + LEAD + CODE + '[ \\t]{1,4}(?:(?:bu|is)[ \\t]{1,4})?)(\\d{3,8}(?: \\d{3,4})?(?!\\d))', 'giu'),
    takes: (value, after, lead) => (value.length > 3 || /^cv/i.test(lead)) && !NOT_A_CODE.test(after),
  },
];

// A number of its own, in one piece or in the groups that stand on a card: not a part of an invoice number or a date.
const CARD_RE =
  /(?<![\p{L}\p{N}.,/_-])(?:[2-6]\d{12,18}|[2-6]\d{3}([ -])\d{4}\1\d{4}\1\d{1,7}|3[47]\d\d([ -])\d{6}\2\d{5})(?![\p{L}\p{N}_-]|[.,]\d)/gu;
const IBAN_RE = /(?<![\p{L}\p{N}+/=_-])[a-z]{2}\d{2}(?:[ -]?[a-z0-9]){11,30}(?![\p{L}\p{N}])/giu;

/** The check digit of card numbers. @param {string} text @returns {boolean} */
function luhn(text) {
  const digits = text.replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19 || /^(\d)\1+$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return sum % 10 === 0;
}

/** The check digits of an IBAN. @param {string} iban @returns {boolean} */
function ibanHolds(iban) {
  const turned = iban.slice(4) + iban.slice(0, 4);
  let rest = 0;
  for (const c of turned) {
    const n = parseInt(c, 36);
    rest = (rest * (n > 9 ? 100 : 10) + n) % 97;
  }
  return rest === 1;
}

/**
 * The IBAN that a run starts with: words after it can look like more of it.
 * @param {string} run
 * @returns {number} Its length in `run`, or 0.
 */
function ibanLength(run) {
  let clean = '';
  let found = 0;
  for (let i = 0; i < run.length; i++) {
    if (run[i] === ' ' || run[i] === '-') continue;
    clean += run[i].toUpperCase();
    const ends = i + 1 === run.length || run[i + 1] === ' ' || run[i + 1] === '-';
    if (ends && clean.length >= 15 && clean.length <= 34 && ibanHolds(clean)) found = i + 1;
  }
  return found;
}

/**
 * Mask the values that a name or a check digit gives away.
 * @param {string} text
 * @returns {{ text: string, count: number }}
 */
function maskNamed(text) {
  let count = 0;
  let out = text;
  for (const rule of RULES) {
    out = out.replace(rule.re, function (match, lead, value) {
      const at = arguments[arguments.length - 2];
      const whole = arguments[arguments.length - 1];
      const end = at + match.length;
      if (placeholder(value) || !rule.takes(value, whole.slice(end, end + 200), lead)) return match;
      count++;
      // The end of the sentence is no part of it.
      const tail = /^(["']).*\1$/.test(value) ? '' : (/[)\]}>,;.?*_]{1,8}$/.exec(value) || [''])[0];
      return lead + _secretscan.SECRET_MARKER + tail;
    });
  }
  out = out.replace(CARD_RE, function (match) {
    if (!luhn(match)) return match;
    count++;
    return _secretscan.SECRET_MARKER;
  });
  out = out.replace(IBAN_RE, function (match) {
    const n = ibanLength(match);
    if (!n) return match;
    count++;
    return _secretscan.SECRET_MARKER + match.slice(n);
  });
  return { text: out, count: count };
}

export { maskNamed };
