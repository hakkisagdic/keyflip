// What a remote MCP client gets to see (src/mcphttp.js): every string a tool returned, masked, and an answer of a bounded
// size. The tools use maskRemote() too, where they cut or search a text for such a client (src/mcp.js): a cut made before
// the mask can take away the word that names a secret, and a search in the plain text answers guesses about it.
import * as _convmask from './convmask.js';
import * as _outboundmask from './outboundmask.js';
import * as _pii from './pii.js';
import * as _secretscan from './secretscan.js';
import { redact } from './redact.js';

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

// The start of a text, masked, at most `max` characters of it. -> { text, cut }
function maskStart(s, max, prose, before) {
  if (s.length <= max + MARGIN) {
    const all = maskRemote(s, prose, before);
    return all.length <= max ? { text: all, cut: false } : { text: all.slice(0, max), cut: true };
  }
  const out = maskRemote(s.slice(0, max + MARGIN), prose, before);
  return { text: out.slice(0, Math.max(0, Math.min(max, out.length - MARGIN))), cut: true };
}

// `room`: { left: characters this answer may still hold, cut: something was left out, names: keys masked already }
function newRoom(max) {
  return { left: max, cut: false, names: new Map() };
}

function redactResult(v, depth, key, room, before) {
  const secret = key !== undefined && SECRET_FIELD.test(key);
  room.left -= VALUE_COST;
  if (typeof v === 'string') {
    if (secret && !_secretscan.isEnvRefOrEmpty(v)) return _secretscan.REDACTED;
    const r = maskStart(v, Math.max(0, room.left), key !== undefined && PROSE_FIELD.test(key), before);
    room.left -= r.text.length;
    if (!r.cut) return r.text;
    room.cut = true;
    return r.text + CUT;
  }
  if (!v || typeof v !== 'object') return v;
  if (depth > 64) return null; // nothing leaves unread
  if (Array.isArray(v)) {
    const argv = key !== undefined && ARGV_FIELD.test(key);
    const list = [];
    for (let i = 0; i < v.length; i++) {
      if (room.left <= 0) {
        room.cut = true;
        break;
      }
      const lead = argv && i ? v.slice(Math.max(0, i - 8), i).join(' ') + ' ' : undefined;
      list.push(redactResult(v[i], depth + 1, key, room, lead));
    }
    return list;
  }
  const out = {};
  for (const k of Object.keys(v)) {
    if (room.left <= 0) {
      room.cut = true;
      break;
    }
    // A key can be an account's address too ({ groups: { <account>: [...] } }).
    let name = room.names.get(k);
    if (name === undefined) room.names.set(k, (name = maskStart(k, 1000, false).text));
    while (Object.hasOwn(out, name)) name += '′'; // two addresses can look the same once masked
    room.left -= name.length;
    out[name] = redactResult(v[k], depth + 1, secret ? key : k, room); // `password: { value: … }`: all of it is the secret
  }
  return out;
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
// { left } for the answers of one batch, which share that size; each gets at least room for an error.
function redactResponse(r, total) {
  if (!r || typeof r !== 'object') return r;
  const limit = total ? Math.max(2000, total.left) : MAX_ANSWER;
  const room = newRoom(limit);
  const blocks = newRoom(limit); // the content blocks that are no copy of structuredContent
  const out = Object.assign({}, r);
  const res = out.result;
  if (res && typeof res === 'object' && (res.content || res.structuredContent)) {
    const sc = res.structuredContent;
    const rest = Object.assign({}, res);
    delete rest.content;
    delete rest.structuredContent;
    const masked = redactResult(rest, 0, undefined, newRoom(limit));
    // mcp.js sends the same answer in both forms: it is masked once.
    const same = sc && typeof sc === 'object' ? JSON.stringify(sc, null, 2) : null;
    if (sc !== undefined) masked.structuredContent = redactObject(sc, room);
    const block = function (c) {
      if (same !== null && c && c.type === 'text' && c.text === same)
        return Object.assign({}, c, { text: JSON.stringify(masked.structuredContent, null, 2) });
      return redactContent(c, blocks);
    };
    if (res.content !== undefined)
      masked.content = Array.isArray(res.content) ? res.content.map(block) : redactContent(res.content, blocks);
    out.result = masked;
  }
  // Every string of an error (message, data, anything nested), not only its message.
  if (out.error && typeof out.error === 'object') out.error = redactResult(out.error, 0, undefined, room);
  if (total) total.left -= 2 * limit - room.left - blocks.left;
  return out;
}

export { maskRemote, maskStart, redactResponse, MAX_ANSWER, CUT };
