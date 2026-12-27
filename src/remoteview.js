// What a remote MCP client (src/mcphttp.js) sees of a conversation: what a person and a model wrote. What a tool was given
// and what it printed is not sent, however it looks, because no mask can find every secret in it. In its place stands
// how long it was; the name of the tool is shown beside the message. `keyflip mcp --http --tool-content` sends it after
// all, masked like any other text. That is a word on the command line of the server, so no call can switch it on.
import { isMachineText } from './convmine.js';

// A command that a person typed at the prompt (`! ls`), its output, or that of a command of the app itself (`/cost`).
const SHELL_TEXT = /<(?:bash-(?:input|stdout|stderr)|local-command-(?:stdout|stderr)|user_shell_command)\b/i;
const TOOL_TEXT = /^\[?tool[ _-]?(?:result|output|response|call|use)?\]?\s*:|^\[tool[ _-](?:result|output|response)/i;
// What an app puts around the words of a person: `<ide_selection>…</ide_selection>`. HTML has no `_` in its names, and a
// `-` only in custom elements. Without its end a block goes to the end of the text.
const OWN_TAGS = '(?!(?:user_query|pasted_content)\\b)';
const TAG = '(?:system-reminder|[a-z][a-z0-9]*(?:[-_][a-z0-9]+)+)';
const BLOCK_RE = new RegExp('<' + OWN_TAGS + '(' + TAG + ')\\b[^<>]*(?<!/)>[\\s\\S]*?(?:</\\1\\s*>|$)', 'gi');
const CLOSING_RE = new RegExp('</' + OWN_TAGS + TAG + '\\s*>', 'gi'); // its beginning was cut off
const IDE_CONTEXT_RE =
  /^# (?:Context from my IDE setup|Files mentioned by the user)[\s\S]*?(?:(?=\n#+ My request for)|$)/i;
// Stands for one hidden character while the text around it is masked: of the private use area, so no text holds it.
const FILL = '\ue0f7';
const FILLED = new RegExp(FILL + '+', 'g');

const note = (n) => '[tool content, ' + n + ' characters, not sent to a remote client]';

// Did a tool, or the app itself, write this message?
const isToolText = (text) => SHELL_TEXT.test(text) || TOOL_TEXT.test(text.trimStart()) || isMachineText(text);

/**
 * The parts of a message that a tool or an app wrote: [[from, to], …], in order. `text`: the message as it is stored.
 * @param {{ role?: string, machine?: boolean, fromTool?: boolean }} m
 * @param {string} text
 * @returns {[number, number][]}
 */
function toolRanges(m, text) {
  if (!text) return [];
  if (m.machine === true || m.fromTool === true || (m.role !== 'user' && m.role !== 'assistant'))
    return [[0, text.length]];
  if (m.role === 'assistant') return [];
  if (isToolText(text)) return [[0, text.length]];
  /** @type {[number, number][]} */
  const out = [];
  const ide = IDE_CONTEXT_RE.exec(text);
  if (ide) out.push([0, ide[0].length]);
  for (const b of text.matchAll(BLOCK_RE)) out.push([b.index, b.index + b[0].length]);
  for (const c of text.matchAll(CLOSING_RE)) {
    const end = c.index + c[0].length;
    if (!out.some((r) => r[0] < c.index && r[1] >= end)) out.push([0, end]);
  }
  out.sort((a, b) => a[0] - b[0]);
  /** @type {[number, number][]} */
  const joined = [];
  for (const r of out) {
    const last = joined[joined.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else joined.push(r);
  }
  return joined;
}

// `text` with these parts taken out, as long as it was.
function filled(text, ranges) {
  let out = '';
  let at = 0;
  for (const [from, to] of ranges || []) {
    const start = Math.max(at, from);
    const end = Math.min(text.length, Math.max(start, to));
    out += text.slice(at, start) + FILL.repeat(end - start);
    at = end;
  }
  return out + text.slice(at);
}

// What stands in place of the hidden characters.
const showNotes = (text) => text.replace(FILLED, (run) => note(run.length));

/**
 * A message as a remote client gets it.
 * @param {{ role?: string, text?: string | null, machine?: boolean, fromTool?: boolean }} m
 * @returns {string}
 */
function messageText(m) {
  const text = String(m.text || '');
  return showNotes(filled(text, toolRanges(m, text)));
}

// Is a title or a preview made of this message made of what a tool or an app wrote?
const isToolTitle = (m, text) => toolRanges(m, String(text || '')).length > 0;

// Fields that hold what a program printed or what a tool was given, in any answer.
const PRINTED_FIELD =
  /^(?:std(?:out|err)|output|logs?(?:_?tail)?|tail|(?:tool|function)[-_]?(?:use|input|output|result|response|arguments)|diff|patch)$|[a-z]_?(?:stdout|stderr|output|tail)$/i;
const ERROR_FIELD = /^(?:error|detail|details|reason|last_?error)$/i;
const MAX_ERROR = 300;
// Where the message of a program that failed begins: `claude exited 1: …`, `Command failed: …`, `could not extract X: …`.
const FAILED =
  /\bexit(?:ed|s)?(?: with)?(?: code| status)? -?\d+:|\bcommand failed:|\b(?:could not extract|failed to (?:clone|launch|install))\b[^:]*:/i;

// An error as a remote client gets it: what keyflip says of it, without what a program printed.
function errorText(text) {
  const line = text.trimStart().split(/[\r\n]/, 1)[0];
  const m = FAILED.exec(line);
  const end = Math.min(m ? m.index + m[0].length - 1 : line.length, MAX_ERROR);
  if (end >= text.trim().length) return text;
  return line.slice(0, end).toWellFormed() + ' (the rest is not sent to a remote client)';
}

/**
 * A field of an answer as a remote client gets it.
 * @param {string | undefined} key
 * @param {string} text
 * @returns {string}
 */
function fieldText(key, text) {
  if (!key || !text) return text;
  if (PRINTED_FIELD.test(key)) return note(text.length);
  return ERROR_FIELD.test(key) ? errorText(text) : text;
}

export { FILL, note, isToolText, isToolTitle, toolRanges, filled, showNotes, messageText, errorText, fieldText };
