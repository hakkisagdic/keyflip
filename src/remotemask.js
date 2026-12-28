// What a remote MCP client gets to see (src/mcphttp.js): every string a tool returned, masked, and an answer of a bounded
// size. The tools use maskRemote() too, where they cut or search a text for such a client (src/mcp.js): a cut made before
// the mask can take away the word that names a secret, and a search in the plain text answers guesses about it.
import * as _commandmask from './commandmask.js';
import * as _convmask from './convmask.js';
import * as _outboundmask from './outboundmask.js';
import * as _pii from './pii.js';
import * as _remoteview from './remoteview.js';
import * as _secretscan from './secretscan.js';
import { redact, KEY_RULES } from './redact.js';

// Characters one answer may hold (its JSON is a little longer, and is sent twice: as text and as structuredContent).
// keyflip_conv_show gives at most 400 000. Masking this many takes some 0.2 s, and nobody else is served meanwhile.
const MAX_ANSWER = 500000;
// What a cut text is masked with past its cut, so that a hint that follows a value (`user:value@host`) is still seen.
// Longer than any rule looks ahead: the longest is 32 768, for the lines of a private key before its END line.
const MARGIN = 40000;
// What a value costs besides its characters: its quotes, comma and indent, and some of the time each one takes to mask.
const VALUE_COST = 10;
const CUT = '\n…[truncated by keyflip]';
const CUT_NOTE =
  'keyflip cut this answer at ' +
  MAX_ANSWER +
  ' characters, the most a remote client gets. Ask for less: a lower limit, a filter, or one item.';

// Fields that hold a credential by name, whatever the value looks like (`x-goog-api-key` in a header that a proxy rule
// sets, `apiKey`). Only the end of the name counts: `tokenKind` and `secretName` say something about one.
const SECRET_FIELD =
  /(?:(?:api|access|session|private)[-_]?key|authorization|cookie|password|passwd|pwd|passphrase|secret|credentials?|token)$/i;
// So does a variable of an environment: `{ env: { STRIPE_KEY: … } }`.
function isSecretField(key) {
  if (SECRET_FIELD.test(key)) return true;
  const end = key.length > 200 ? key.slice(-200).replace(/^[^A-Z]+/, '') : key; // a list asks this for each of its items
  const named = /^[A-Z][A-Z0-9_]*$/.test(end) ? _commandmask.secretName(end, false) : null;
  return named !== null && !named.plain;
}
// Fields that hold what a person or a model wrote. Their text gets the rules for free text also when it is one word.
const PROSE_FIELD = /^(?:text|content|context|prompt|result|output|answer|snippet|excerpt|preview|summary|title)$/;
// Fields that hold a command line in pieces, where the name stands in one piece and its value in the next
// (`--password`, `kiraz`).
const ARGV_FIELD =
  /^(?:args|argv|arguments|entry_?point|(?:cmd|command)_?line)$|(?:^|[a-z]_?)(?:cmd|command|helper)$|^aws(?:AuthRefresh|CredentialExport)$/i; // `headersHelper` too
// Fields that hold the variables of a program or the headers of a request: only the names are shown.
const VALUES_FIELD = /^(?:env|environment|(?:http_?)?headers)$/i;
// The same in one text.
const LINE_FIELD = ARGV_FIELD;
const RULE_FIELD = /^(?:allow|deny|ask)$/;
const ENTRY_FIELD = /^entry_?point$/i;
const PROGRAM_FIRST = /^(?!arg(?:s|uments)$)/i; // of these

// A list with an option or a variable in it (`--x`, `X=1`) is a command line too, whatever its field is called.
const OPTION = /^(?:--?[A-Za-z]|[A-Z_][A-Z0-9_]*=)/;
// One word that can still name a secret: `API_KEY=kiraz`, `?api_key=kiraz`, `user:kiraz@host`.
const NAMED_WORD = /=|:\/\/[^/\s]*@/;
// Fields that are stored cut, and the length from which their last word can be half of one. Labels and previews are cut at
// 100 to 200 characters. The index cuts a title first and masks it then, and a mask is often shorter than its value, so a
// title of any length can be a cut one.
const CUT_FIELD = { title: 0, label: 80, preview: 80, notes: 4000 };
// Half of a URL's user and password, and half of an e-mail address, before the sign of a cut: `…`, or the line that the
// write store (src/writeindex.js) puts where it cut a file. What gave them away stood behind the cut.
const HALF_URL = /(:\/\/[^\s/@"'`<>]{0,200}:)[^\s@"'`<>…]{1,400}(?=\s?(?:…|«keyflip_truncated))/g;
const HALF_EMAIL = /(?<![\w.+-])([\w.+-])[\w.+-]{0,200}(@[\w.-]{0,200})(?=\s?(?:…|«keyflip_truncated))/g;
// The first word behind that line can be the other half.
const HALF_START = /(«keyflip_truncated \d+ bytes»\n)[^\s[«]\S*/g;
// The beginning of a key before the sign of a cut is too short for the rule that knows the whole key, so there its prefix
// is enough, whatever follows. The prefixes are read out of the rules. The `…` in `o…@example.com` is no cut.
const CUT_SIGN = /\s?(?:…(?!@)|«keyflip_truncated)/g;
const RUN_CHAR = /[^\s"'`<>()[\]{}…«»]/;
const RULES = _outboundmask.KEY_RULES.concat(
  KEY_RULES,
  _secretscan.SECRET_PATTERNS.filter((p) => !p.proseSkip).map((p) => p.re),
);
const HALF_KEY = new RegExp('(?:' + RULES.flatMap(keyHeads).join('|') + ')' + RUN_CHAR.source + '+$');
// How much text before the last word is looked at with it: a name and its `:` or `=`, or `Bearer `.
const HEAD_CHARS = 120;
// How many characters hideSpans() looks through for texts that are not there: about a tenth of a second.
const MAX_SEARCH = 2e8;
// How far around a cut cutShown() looks. The rules for free text find the sign of a value within a few hundred characters.
const CUT_MARGIN = 2000;
// What a mask leaves in place of a value (`o…@example.com` for an address).
const MARK =
  /\[REDACTED(?::[^\]\n]{0,40})?\]|\[(?:EMAIL|PHONE|TCKN|PASSPORT|CREDIT_CARD|IBAN|IPV4|IPV6|ADDRESS|USER)\]|«keyflip_redacted»|\[…\]|…/g;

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
// `spans`: what the pieces of a list around it give away in this one. `cutEnd`: its last word can be half a value.
function maskRemote(s, prose, before, spans, cutEnd) {
  let out = redact(s);
  const free = prose || /\s/.test(out);
  if (free) out = _convmask.maskConvOutput(out).text;
  else out = _secretscan.maskSecrets(out).text;
  // Text can hold a secret of no known shape (`password: kiraz`, also in one line of a log or an error), so it gets the
  // rules for text that leaves the machine as well.
  if (free || before || NAMED_WORD.test(out))
    out = _outboundmask.maskOutbound(_secretscan.redactLines(out).text, { before: before }).text;
  // The rules for command lines read the text as it was written, and only add to what the others hid. Masked first, their
  // values could be what another rule needs to see (`-u KEY:unused`); read last, half of a value could be gone.
  out = maskHalves(maskEmails(out));
  if (cutEnd && !out.endsWith(_secretscan.SECRET_MARKER)) out = maskHalves(out + '…').slice(0, -1);
  return hideSpans(s, out, _commandmask.commandSpans(s).concat(spans || []));
}

// Hide the places `spans` of `full` in `masked`, which is `full` masked by other rules. What stands between two marks is
// found again in `full`. The same text can stand there more than once, and nothing tells which of them this is, so what is
// hidden in one of them is hidden here. Nothing but `masked` is ever returned.
function hideSpans(full, masked, spans) {
  if (!spans.length) return masked;
  let lost = false;
  let search = MAX_SEARCH;
  const all = [];
  for (const sp of spans.slice().sort((a, b) => a.start - b.start)) {
    const last = all[all.length - 1];
    if (last && sp.start <= last.end) last.end = Math.max(last.end, sp.end);
    else all.push({ start: sp.start, end: sp.end });
  }
  // The first span that ends behind `i`
  const spanAt = function (i) {
    let lo = 0;
    let hi = all.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (all[mid].end <= i) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  let out = '';
  let at = 0; // where to look on in `full`
  const show = function (text) {
    const hidden = [];
    let first = -1;
    for (let i = at; text && search > 0;) {
      const found = full.indexOf(text, i);
      search -= (found === -1 ? full.length : found) - i + 500;
      if (found === -1) break;
      if (first === -1) first = found;
      for (let k = spanAt(found); k < all.length && all[k].start < found + text.length; k++)
        hidden.push({ start: Math.max(0, all[k].start - found), end: Math.min(text.length, all[k].end - found) });
      if (text.length < 4) break; // too short to give anything away
      i = found + 1;
    }
    if (first === -1 || search <= 0) {
      if (/[\p{L}\p{N}]/u.test(text)) lost = true;
      if (first === -1) {
        out += text;
        return;
      }
    }
    at = first + text.length;
    let from = 0;
    for (const h of hidden.sort((a, b) => a.start - b.start)) {
      if (h.end <= from) continue;
      if (h.start > from || !out.endsWith(_secretscan.SECRET_MARKER))
        out += text.slice(from, Math.max(from, h.start)) + (h.start >= from ? _secretscan.SECRET_MARKER : '');
      from = h.end;
    }
    out += text.slice(from);
  };
  let last = 0;
  for (const m of masked.matchAll(MARK)) {
    show(masked.slice(last, m.index));
    out += m[0];
    last = m.index + m[0].length;
  }
  show(masked.slice(last));
  return lost ? _commandmask.maskCommands(out) : out; // another rule rewrote a word (`bearer X` to `Bearer …`)
}

// Where a text can be cut near `i`: not between the two halves of an emoji.
const cutAt = (s, i) => (i > 0 && i < s.length && /^[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(s[i - 1] + s[i]) ? i - 1 : i);

// What a rule wants in front of the long part of a key, one for each alternative: `gh[pousr]_` for
// `gh[pousr]_[A-Za-z0-9]{30,}`. The long part is the first set of characters repeated `{n,}` times, or a fixed number of
// times from 10 on. A rule without one takes a value of any length, so also one that was cut.
function keyHeads(re) {
  const src = re.source;
  const heads = [];
  let from = 0; // where this alternative starts
  let depth = 0;
  let found = false;
  for (let i = 0; i < src.length; i++) {
    if (src[i] === '\\') i++;
    else if (src[i] === '(') depth++;
    else if (src[i] === ')') depth--;
    else if (src[i] === '|' && depth === 0) {
      from = i + 1;
      found = false;
    } else if (src[i] === '[') {
      const at = i++;
      while (src[i] !== ']') i += src[i] === '\\' ? 2 : 1;
      if (found || !/^\{(?:\d+,|\d\d)\}/.test(src.slice(i + 1, i + 8))) continue;
      found = true;
      const head = src.slice(from, at) + ')'.repeat(depth);
      // `sk-` ends many words (`task-list`): behind a small letter it counts only when that ends a `%3d`.
      heads.push((head.startsWith('sk-(') ? '(?:(?<![a-z])|(?<=%[0-9a-f]{2}))' : '') + head);
    }
  }
  return heads;
}

function maskHalfKeys(s) {
  let out = '';
  let at = 0;
  for (const m of s.matchAll(CUT_SIGN)) {
    let word = m.index;
    while (word > at && RUN_CHAR.test(s[word - 1])) word--;
    if (word === m.index) continue;
    const from = Math.max(at, word - HEAD_CHARS);
    const key = HALF_KEY.exec(s.slice(from, m.index));
    if (!key) continue;
    out += s.slice(at, from + key.index) + _secretscan.SECRET_MARKER;
    at = m.index;
  }
  return out + s.slice(at);
}

// Values that were cut in half before they came here.
function maskHalves(s) {
  if (s.indexOf('…') === -1 && s.indexOf('«keyflip_truncated') === -1) return s;
  const out = s.replace(HALF_URL, '$1' + _secretscan.SECRET_MARKER).replace(HALF_EMAIL, '$1…$2');
  return maskHalfKeys(out).replace(HALF_START, '$1' + _secretscan.SECRET_MARKER);
}

// Can `s` be a text that was stored cut, in the field `key`?
const mayBeCut = (key, s) => key !== undefined && Object.hasOwn(CUT_FIELD, key) && s.length >= CUT_FIELD[key];

// A title as it is shown. A search in titles looks at this.
function maskTitle(s) {
  return maskRemote(s, true, undefined, undefined, true);
}

// The values that a mask took out of `full`: [{ from, to, mark }], where `mark` stands in `masked` instead. What stands
// between two marks is found again in `full`.
function valuesIn(full, masked) {
  const marks = masked.match(MARK) || [];
  const out = [];
  let value = null; // the one that ends where the next text is found
  let at = 0;
  masked.split(MARK).forEach(function (text, i) {
    const found = text ? full.indexOf(text, at) : -1;
    if (found !== -1) {
      if (value) value.to = found;
      value = null;
      at = found + text.length;
    }
    if (i === marks.length) return;
    if (!value) out.push((value = { from: at, to: full.length, mark: '' }));
    value.mark += (found === -1 ? text : '') + marks[i];
  });
  return out;
}

// The first `max` characters of `s`, for a text that is stored cut. Where the cut would take away what gives a value away
// (it goes through the value, or its `@` stands behind the cut), that value is stored masked. Everything else is stored as
// it was written, other values too: the mask of a remote answer still knows those. `fold`: as one line.
function cutShown(s, max, fold) {
  const line = function (t) {
    return fold ? t.replace(/\s+/g, ' ') : t;
  };
  if (line(s.slice(0, max)) === s) return s;
  max = cutAt(s, max);
  const from = cutAt(s, Math.max(0, max - CUT_MARGIN));
  const cut = max - from;
  const text = s.slice(from, cutAt(s, max + CUT_MARGIN));
  const mask = (t) => maskRemote(t, true, undefined, undefined, false, true);
  const masked = mask(text);
  const all = line(masked);
  const values = valuesIn(text, masked).filter((v) => v.from < cut);
  const hidden = new Set(); // the values that are stored masked
  const stored = function () {
    let out = '';
    let at = 0;
    for (const v of values) {
      if (!hidden.has(v)) continue;
      out += text.slice(at, v.from) + v.mark;
      at = v.to;
    }
    const t = line(out + text.slice(at, cut));
    return t.slice(0, cutAt(t, cut));
  };
  // Does the mask of what is stored show only what the mask of the whole text shows?
  const safe = function () {
    const shown = mask(stored()).split(MARK);
    let at = 0;
    return shown.every(function (part) {
      const found = all.indexOf(part, at);
      at = found + part.length;
      return found !== -1;
    });
  };
  // From the cut backwards: nearly always it is the last value, or none.
  for (let i = values.length; !safe();) {
    if (!i) return line(s.slice(0, from)) + all.slice(0, cutAt(all, cut)); // a mask that cannot be taken apart
    hidden.add(values[--i]);
  }
  // A value on the way to the one that had to be masked stays as it was written.
  for (const v of [...hidden]) {
    hidden.delete(v);
    if (!safe()) hidden.add(v);
  }
  return line(s.slice(0, from)) + stored();
}

// The part of `masked` that shows full[from, to), where `masked` is `full` masked. A mask leaves everything but the values,
// in order, so what stands between two marks is found again in `full`. Only `masked` is ever returned: a place found too
// early shows another part of it, never a value.
function partOf(full, masked, from, to) {
  let start = -1;
  let end = masked.length;
  let at = 0; // where to look on in `full`
  let last = 0; // the end of the piece found before, in `masked`
  const mark = new RegExp(MARK); // its own: `lastIndex` stays behind, and matchAll() would begin there
  for (let next = 0; ;) {
    mark.lastIndex = next;
    const m = mark.exec(masked);
    const stop = m ? m.index : masked.length;
    const found = stop > next ? full.indexOf(masked.slice(next, stop), at) : -1;
    if (found !== -1) {
      const until = found + stop - next;
      if (start === -1 && until > from) start = found <= from ? next + from - found : last;
      if (until >= to) {
        end = found < to ? next + to - found : next;
        break;
      }
      at = until;
      last = stop;
    }
    if (!m) break;
    next = stop + m[0].length;
  }
  return masked.slice(cutAt(masked, start === -1 ? last : start), cutAt(masked, end));
}

// The start of a text, masked, at most `max` characters of it. -> { text, cut }
function maskStart(s, max, prose, before, spans, cutEnd) {
  if (s.length <= max + MARGIN) {
    const all = maskRemote(s, prose, before, spans, cutEnd);
    return all.length <= max ? { text: all, cut: false } : { text: all.slice(0, cutAt(all, max)), cut: true };
  }
  const out = maskRemote(s.slice(0, cutAt(s, max + MARGIN)), prose, before, spans);
  return { text: out.slice(0, cutAt(out, Math.max(0, Math.min(max, out.length - MARGIN)))), cut: true };
}

// A piece of a command line as the ones after it see it: what it begins with, and the option it ends with.
const ends = (x) => (x.length > 130 ? x.slice(0, 30) + ' ' + x.slice(-100) : x);

// `room`: { left: characters this answer may still hold, cut: something was left out, names: keys masked already,
// open: what tools were given and printed is sent too (src/remoteview.js), named: in a chat that is sent as JSON text, what
// is known of its names and short values already (see isGivenAway) }
function newRoom(max, open) {
  return { left: max, cut: false, names: new Map(), open: open === true, named: null };
}

// Do the rules for free text hide the value in `"name": value`? A chat as JSON text is a text too: whoever reads it sees a
// name in front of each value, and the rules know more names than SECRET_FIELD, and values that only a name gives away.
// `shown`: what is left of the value on its own. `pair`: the name is the `name` of { name: …, value: … }.
function isGivenAway(key, v, shown, room, pair) {
  // keyflip's own count (src/convexport.js) says how many are gone, and is none.
  if (key === undefined || v === null || v === '' || (key === 'redactedSecrets' && typeof v === 'number')) return false;
  const name = JSON.stringify(key.length > 400 ? key.slice(0, 200) + key.slice(-200) : key);
  const head = pair ? '"name": ' + name + ',\n"value": ' : name + ': ';
  const hides = function (value, left) {
    const line = head + JSON.stringify(value);
    let known = room.named.get(line);
    if (known === undefined) {
      known = !maskRemote(line, true).endsWith(': ' + JSON.stringify(left));
      if (line.length < 1000 && room.named.size < 1000) room.named.set(line, known);
    }
    return known;
  };
  // Words that say nothing themselves: when one is hidden, the name did it, and then every value under that name is one. A
  // text of more words has been read as free text already; behind a name its quotes would be escaped, and all of it would go.
  if (!_secretscan.isEnvRefOrEmpty(v) && (hides('word', 'word') || hides('word1', 'word1'))) return true;
  return !/\s/.test(String(v).slice(0, 2000)) && hides(v, shown);
}

// The places in a text that the rules for free text find in its JSON line. In that line the name stands in front, a
// line break is the two characters \\n, and so the value that a name gives away can stand further on than over a line break.
function spansInLine(key, text) {
  const head = key === undefined ? '' : JSON.stringify(key.slice(-500)) + ': ';
  const line = head + JSON.stringify(text);
  const spans = _outboundmask.outboundSpans(line).concat(_commandmask.commandSpans(line));
  if (!spans.length) return spans;
  spans.sort((a, b) => a.start - b.start);
  // From places in the line to places in the text.
  let at = head.length + 1;
  let i = 0;
  const place = function (to) {
    while (at < to && i < text.length) {
      at += line[at] !== '\\' ? 1 : line[at + 1] === 'u' ? 6 : 2;
      i++;
    }
    return i;
  };
  const found = [];
  let last = 0;
  for (const sp of spans) {
    if (sp.end <= Math.max(last, head.length + 1)) continue;
    const start = place(Math.max(last, sp.start));
    const end = place((last = sp.end));
    if (end > start) found.push({ start: start, end: end });
  }
  return found;
}

// A field that holds a command line, whole or in pieces: only the program and what is harmless in it is shown. What
// keyflip tells a person to type (`keyflip refresh work`) is read like any text.
const ownCommand = (line) => /^(?:\S*\/)?keyflip(?: (?!-- |-[^-])[\w.@:=/-]+)*$/.test(line);
function closedList(v, key, program) {
  if (ownCommand((program ? [program] : []).concat(v).join(' '))) return v;
  let before = '';
  return v.map(function (piece, i) {
    if (typeof piece !== 'string') return piece;
    const first = !i && !program && PROGRAM_FIRST.test(key) && _commandmask.isProgram(piece);
    const show = first || _commandmask.isHarmless(piece, before);
    before = piece;
    return show ? piece : _secretscan.SECRET_MARKER;
  });
}

// A program and its words, whatever the list is called: `['mysql', '-u', 'root']`.
const isCommandLine = (v) =>
  v.length > 1 &&
  v.every((x) => typeof x === 'string' || typeof x === 'number') &&
  _commandmask.isProgram(String(v[0]));

// `program`: the command that the pieces of a list belong to, when it stands in a field of its own.
// `spans`: see maskRemote().
function redactResult(v, depth, key, room, before, program, spans) {
  const secret = key !== undefined && isSecretField(key);
  room.left -= VALUE_COST;
  if (typeof v === 'string') {
    if (!room.open) v = _remoteview.fieldText(key, v);
    // A rule of Claude Code: `Bash(npm run test)`
    const rule = key !== undefined && RULE_FIELD.test(key) ? /^(\w+\()([\s\S]+)(\))$/.exec(v) : null;
    if (rule) v = rule[1] + _commandmask.maskLine(rule[2], /^(?:Bash|PowerShell)\($/.test(rule[1])) + rule[3];
    if (key !== undefined && LINE_FIELD.test(key) && !ownCommand(v))
      v = _commandmask.maskLine(v, PROGRAM_FIRST.test(key));
    if (secret && !_secretscan.isEnvRefOrEmpty(v)) return _secretscan.REDACTED;
    const prose = !!room.named || (key !== undefined && PROSE_FIELD.test(key));
    const max = Math.max(0, room.left);
    if (room.named) spans = spansInLine(key, v.slice(0, max + MARGIN)).concat(spans || []);
    const r = maskStart(v, max, prose, before, spans, mayBeCut(key, v));
    // A cut (here, or before in a tool) can leave half an emoji, and a strict JSON reader refuses the whole answer for it.
    const text = r.text.toWellFormed();
    if (room.named && isGivenAway(key, r.cut ? r.text : v, text, room)) return _secretscan.REDACTED;
    room.left -= text.length;
    if (!r.cut) return text;
    room.cut = true;
    return text + CUT;
  }
  if (v === null || typeof v !== 'object') return room.named && isGivenAway(key, v, v, room) ? _secretscan.REDACTED : v;
  if (depth > 64) return null; // nothing leaves unread
  if (Array.isArray(v)) {
    const command = v.some((x) => typeof x === 'string' && OPTION.test(x));
    if (key !== undefined && (ARGV_FIELD.test(key) || (command && isCommandLine(v)))) v = closedList(v, key, program);
    const list = [];
    for (let i = 0; i < v.length; i++) {
      if (room.left <= 0) {
        room.cut = true;
        break;
      }
      const item = v[i];
      let given;
      if (command && typeof item === 'string' && item.length < 100000) {
        // The program stands first, the option right before its value.
        const pieces = i > 12 ? v.slice(0, 4).concat(v.slice(i - 8, i)) : v.slice(0, i);
        if (program) pieces.unshift(program);
        const strings = pieces.filter((x) => typeof x === 'string').map(ends);
        given = _commandmask.pieceSpans(item, strings);
      }
      list.push(
        redactResult(
          item,
          depth + 1,
          ARGV_FIELD.test(key || '') && !Array.isArray(item) ? undefined : key,
          room,
          undefined,
          undefined,
          given,
        ),
      );
    }
    return list;
  }
  const out = {};
  // { env: { NAME: … } }: any of these can be a secret, whatever its name is.
  const values = key !== undefined && VALUES_FIELD.test(key);
  // { name: 'STRIPE_KEY', value: … }
  const label = typeof v.name === 'string' ? v.name : v.key;
  const named = typeof label === 'string' && typeof v.value === 'string' && isSecretField(label);
  // { key: 'statusLine.command', value: 'mysql -p…' }
  const path = typeof label === 'string' ? label.split('.') : [];
  const last = path.findLast((p) => !/^\d+$/.test(p)) || ''; // `args.1` is one of `args`
  // { key: 'env.REGION', value: … }
  const isOne = path.slice(0, -1).some((p) => VALUES_FIELD.test(p));
  // { command: 'mysql', args: [ … ] }
  const command = [v.command, v.cmd].find((x) => typeof x === 'string');
  // { Entrypoint: […], Cmd: […] }: the second holds only words of the first
  const entry = Object.keys(v).find((k) => ENTRY_FIELD.test(k) && v[k] && v[k].length);
  for (const k of Object.keys(v)) {
    if (room.left <= 0) {
      room.cut = true;
      break;
    }
    // A key can be an account's address too ({ groups: { <account>: [...] } }).
    let name = room.names.get(k);
    if (name === undefined) room.names.set(k, (name = maskStart(k, 1000, !!room.named).text.toWellFormed()));
    while (Object.hasOwn(out, name)) name += '′'; // two addresses can look the same once masked
    room.left -= name.length;
    const json = !secret && !values && k === 'content' && v.format === 'json' ? jsonOf(v[k]) : null;
    if (json) {
      // Its quotes and indents are characters of this answer too.
      const max = Math.max(0, room.left);
      const inner = jsonRoom(max, room.open);
      const text = asJson(redactResult(json, depth + 1, undefined, inner));
      room.left = Math.max(0, Math.min(inner.left, max - text.length));
      if (inner.cut || text.length > max) room.cut = true;
      out[name] = text.length > max ? text.slice(0, cutAt(text, max)) + CUT : text;
      continue;
    }
    const field = secret
      ? key
      : values || (isOne && k === 'value')
        ? 'password'
        : named && k === 'value'
          ? label
          : k === 'value' && [ARGV_FIELD, VALUES_FIELD, RULE_FIELD].some((f) => f.test(last))
            ? last
            : k; // `password: { value: … }`: all of it is the secret
    out[name] = redactResult(v[k], depth + 1, field, room, undefined, entry && k !== entry ? entry : command);
    // { name: 'signing_key', value: … }: the name of this value stands beside it
    if (room.named && k === 'value' && typeof label === 'string' && Object(v[k]) !== v[k])
      if ([false, true].some((pair) => isGivenAway(label, v[k], out[name], room, pair)))
        out[name] = _secretscan.REDACTED;
  }
  return out;
}

// A chat that a tool gives as JSON text (`{ format: 'json', content: '{ … }' }`) is masked as the value it encodes. The
// rules for free text take the number behind `"redactedSecrets":` or a quote at the end of a value, and nobody can parse
// what is left. -> the value, or null for text that is no whole JSON object: that is masked like any text.
function jsonOf(s) {
  if (typeof s !== 'string' || !/^\s*\{/.test(s)) return null;
  try {
    return hideSplitKeys(JSON.parse(s), s);
  } catch {
    return null;
  }
}

// A private key that begins in one text and ends in another (one message for each line, a list of lines): no line shows by
// itself what it is, so all texts between its first and its last line go.
const KEY_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/;
const KEY_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/;
const KEY_ENDS = new RegExp(KEY_END, 'g');
// Who wrote a message and when is no line of a key.
const NO_KEY_LINE = /^(?:user|assistant|system|tool|\d{4}-\d\d-\d\dT[\d:.]+Z)$/;
function hideSplitKeys(value, json) {
  // Another program may write any letter as an escape, so only a text without the words and without escapes is let by.
  if (!json.includes('PRIVATE KEY') && !json.includes('\\u')) return value;
  const texts = []; // { of: the object or list that holds the text, k: its place there }
  const walk = function (v) {
    for (const k of Object.keys(v))
      if (typeof v[k] === 'string') texts.push({ of: v, k: k });
      else if (v[k] && typeof v[k] === 'object') walk(v[k]);
  };
  walk(value);
  // Read once from the start: which texts end a key, and how many characters stand before each text.
  const ends = [];
  const before = [0];
  for (let i = 0; i < texts.length; i++) {
    const text = texts[i].of[texts[i].k];
    if (KEY_END.test(text)) ends.push(i);
    before.push(before[i] + text.length);
  }
  for (let i = 0, e = 0; i < texts.length; i++) {
    while (e < ends.length && ends[e] <= i) e++;
    if (e === ends.length) break; // no key ends after this text: a first line is masked by itself
    const j = ends[e];
    const first = texts[i].of[texts[i].k];
    // What ended in this text began in it. Only the end of a private key counts: "-----END NOTE-----" ends none.
    let from = 0;
    for (const m of first.matchAll(KEY_ENDS)) from = m.index + m[0].length;
    const begin = KEY_BEGIN.exec(first.slice(from));
    if (!begin) continue;
    const start = from + begin.index;
    if (first.length - start + before[j] - before[i + 1] >= MARGIN) continue; // too far away to be the end of this key
    texts[i].of[texts[i].k] = first.slice(0, start) + _secretscan.REDACTED;
    for (let t = i + 1; t < j; t++)
      if (!NO_KEY_LINE.test(texts[t].of[texts[t].k])) texts[t].of[texts[t].k] = _secretscan.REDACTED;
    const last = texts[j].of[texts[j].k];
    const end = KEY_END.exec(last);
    texts[j].of[texts[j].k] = _secretscan.REDACTED + last.slice(end.index + end[0].length);
    i = j - 1;
  }
  return value;
}
const jsonRoom = (max, open) => Object.assign(newRoom(max, open), { named: new Map() });
const asJson = (v) => JSON.stringify(v, null, 2) + '\n';

// maskStart() for such a text. What is longer than `max` is cut like any text, and is no JSON then.
function maskJson(s, max, open) {
  const v = jsonOf(s);
  if (!v) return maskStart(s, max, true);
  const room = jsonRoom(max + MARGIN, open);
  const all = asJson(redactResult(v, 0, undefined, room));
  const cut = room.cut || all.length > max;
  return { text: cut ? all.slice(0, cutAt(all, max)) : all, cut: cut };
}

// The text block of a tool result is its structuredContent as JSON. It is masked as the value it encodes: in the
// JSON text a line break is the two characters \n, so a token at the start of a line would follow an `n` and no
// rule that looks for the start of a word would see it.
function redactContent(c, room) {
  if (c && c.type === 'text' && typeof c.text === 'string' && /^\s*[{[]/.test(c.text)) {
    let parsed;
    try {
      parsed = JSON.parse(c.text);
    } catch {
      parsed = undefined;
    }
    if (parsed && typeof parsed === 'object')
      return Object.assign({}, c, { text: JSON.stringify(redactObject(parsed, room), null, 2) });
  }
  return redactResult(c, 0, undefined, room);
}

function redactObject(v, room) {
  const out = redactResult(v, 0, undefined, room);
  if (room.cut && !Array.isArray(out)) out.answerTruncated = CUT_NOTE;
  return out;
}

// Mask secrets and e-mail addresses in what a tool RETURNED (content, structuredContent, every string of an error), and
// cut it at MAX_ANSWER characters. The tool list is left alone, so tools/list stays byte-identical to stdio. `total`:
// { left } for the answers of one batch, which share that size; each gets at least room for an error. `open`: see newRoom().
function redactResponse(r, total, open) {
  if (!r || typeof r !== 'object') return r;
  const limit = total ? Math.max(2000, total.left) : MAX_ANSWER;
  const room = newRoom(limit, open);
  const blocks = newRoom(limit, open); // the content blocks that are no copy of structuredContent
  const out = Object.assign({}, r);
  const res = out.result;
  if (res && typeof res === 'object' && (res.content || res.structuredContent)) {
    const sc = res.structuredContent;
    const rest = Object.assign({}, res);
    delete rest.content;
    delete rest.structuredContent;
    const masked = redactResult(rest, 0, undefined, newRoom(limit, open));
    // mcp.js sends the same answer in both forms: it is masked once.
    const same = sc && typeof sc === 'object' ? JSON.stringify(sc, null, 2) : null;
    if (sc !== undefined) masked.structuredContent = redactObject(sc, room);
    const block = function (c) {
      if (res.isError && !open && c && typeof c.text === 'string')
        c = Object.assign({}, c, { text: _remoteview.errorText(c.text) });
      if (same !== null && c && c.type === 'text' && c.text === same)
        return Object.assign({}, c, { text: JSON.stringify(masked.structuredContent, null, 2) });
      return redactContent(c, blocks);
    };
    if (res.content !== undefined)
      masked.content = Array.isArray(res.content) ? res.content.map(block) : redactContent(res.content, blocks);
    out.result = masked;
  }
  // Every string of an error (message, data, anything nested), not only its message.
  if (out.error && typeof out.error === 'object') {
    const message = !open && typeof out.error.message === 'string' ? _remoteview.errorText(out.error.message) : null;
    out.error = redactResult(
      message === null ? out.error : Object.assign({}, out.error, { message: message }),
      0,
      undefined,
      room,
    );
  }
  if (total) total.left -= 2 * limit - room.left - blocks.left;
  return out;
}

export { maskRemote, maskTitle, maskStart, maskJson, cutShown, keyHeads, partOf, redactResponse, MAX_ANSWER, CUT };
