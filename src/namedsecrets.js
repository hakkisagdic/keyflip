// @ts-check
// Secrets that only a NAME gives away: a short password, a PIN, a key, a card number or an IBAN, as people type them in
// a chat, in English and in Turkish, with a colon or without (`parolam x1y2z3`). secretscan.js knows keys by their shape;
// this is for text that conversations show, and only the value goes, so that the sentence can still be read.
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

// Between a name and its value: a closing quote, mark or tag, then `:`, `=`, `=>`, an arrow or the line of a table, then
// an opening one. The value can stand on the next line.
const SEPARATOR =
  '(?:</[a-z]{1,8}>)?["\'`*_)]{0,4}[ \\t]{0,8}(?:=>|->|→|:=|[:=](?![:=])|\\|(?!\\|))' +
  '(?:</[a-z]{1,8}>)?[ \\t*_`]{0,8}(?:\\r?\\n[ \\t]{0,8})?';
const QUOTED = '"[^"\\n]{1,200}"|\'[^\'\\n]{1,200}\'';
const VALUE = '(' + QUOTED + '|[^\\s"\'`]{1,200})';
const LEAD = '(?<![\\p{L}\\p{N}])';

/** @typedef {{ re: RegExp, takes: (value: string, after: string) => boolean }} NamedRule */

/** @param {string} value @returns {string} */
const bare = (value) => value.replace(/^[("'`*_<[{]{1,8}/, '').replace(/[)"'`*_>\]},.;:?]{1,8}$/, '');

/**
 * Whether a word has letters with digits or signs in it, as passwords have and words do not. A path, a card key
 * (`ABC-12`) and a member of an object (`req.body.x1`) are no password.
 * @param {string} value
 * @returns {boolean}
 */
function mixed(value) {
  const v = bare(value);
  if (v.length < 5 || !/\p{L}/u.test(v)) return false;
  if (/^[A-Z][A-Z0-9]{1,9}-\d{1,7}$/.test(v)) return false;
  if (
    /^[\w$]+(?:\.[A-Za-z_$][\w$]*)+(?:\(.*)?$/.test(v) ||
    /^(?:https?:\/\/|\.{0,2}\/|~\/)|\/.*\.[a-z]{1,5}$/.test(v) ||
    /[({]/.test(v)
  )
    return false;
  return /\d/.test(v) || /[!@#%^&*+~]/.test(v);
}

const isQuoted = (value) => /^(["']).*\1$/.test(value);
const placeholder = (value) => _secretscan.isEnvRefOrEmpty(value) || _secretscan.isEnvRefOrEmpty(bare(value));

/** @type {NamedRule[]} */
const RULES = [
  {
    // `şifre: x 2024`: a few words that end in a number and take the rest of the line.
    re: new RegExp(
      '((?:' +
        TURKISH_PASSWORD +
        '|' +
        PASSWORD +
        ')' +
        SEPARATOR +
        ')([^\\s"\'`]{1,40}(?:[ \\t][^\\s"\'`]{1,40}){1,3})(?=[ \\t]*$)',
      'gimu',
    ),
    takes: (value) => /\d{2}/.test(bare(value.slice(value.search(/\S+$/)))),
  },
  {
    // `şifre: x`. A plain word counts when nothing follows it, since `Şifre: ekranı düzelt` is a sentence.
    re: new RegExp('((?:' + TURKISH_PASSWORD + '|' + TURKISH_KEY + ')' + SEPARATOR + ')' + VALUE, 'giu'),
    takes: (value, after) =>
      mixed(value) || isQuoted(value) || /^\d{3,}$/.test(bare(value)) || !/^[ \t]*[\p{L}\p{N}]/u.test(after),
  },
  {
    // `password: string` is code.
    re: new RegExp(
      '((?:' + PASSWORD + '|' + KEY + '|' + LEAD + '(?:pass|secret|token|' + ANAHTAR + '))' + SEPARATOR + ')' + VALUE,
      'giu',
    ),
    takes: (value) => mixed(value) || (isQuoted(value) && value.length > 5),
  },
  {
    // With no colon only what is no word.
    re: new RegExp(
      '((?:' +
        TURKISH_PASSWORD +
        '|' +
        TURKISH_KEY +
        '|' +
        LEAD +
        '(?:' +
        PASSWORD +
        '|' +
        KEY +
        '))' +
        '[ \\t]{1,4}(?:(?:bu|da|de|ise|olarak|is|was|to|as)[ \\t]{1,4}){0,2})' +
        VALUE,
      'giu',
    ),
    takes: (value) => mixed(value),
  },
  {
    re: new RegExp(
      '(' +
        LEAD +
        CODE +
        '(?:' +
        SEPARATOR +
        '|[ \\t]{1,4}(?:(?:bu|is)[ \\t]{1,4})?))(\\d{3,8}(?:[ -]\\d{3,4})?(?!\\d))',
      'giu',
    ),
    takes: () => true,
  },
];

const CARD_RE = /(?<![\d.,-])[2-6]\d{3}(?:[ -]?\d){9,15}(?![\d-]|[.,]\d)/g;
const IBAN_RE = /(?<![\p{L}\p{N}])[a-z]{2}\d{2}(?:[ -]?[a-z0-9]){11,30}(?![\p{L}\p{N}])/giu;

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
      if (placeholder(value) || !rule.takes(value, whole.slice(end, end + 40))) return match;
      count++;
      // The end of the sentence is no part of it.
      const tail = isQuoted(value) ? '' : (/[)\]}>,;.?*_]{1,8}$/.exec(value) || [''])[0];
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
