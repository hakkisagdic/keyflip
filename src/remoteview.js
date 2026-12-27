// What a remote MCP client (src/mcphttp.js) sees of a conversation: what a person and a model wrote. What a tool was given
// and what it printed is not sent, however it looks, because no mask can find every secret in it. In its place stands
// how long it was; the name of the tool is shown beside the message. `keyflip mcp --http --tool-content` sends it after
// all, masked like any other text. That is a word on the command line of the server, so no call can switch it on.
import { isMachineText } from './convmine.js';

// A command that a person typed at the prompt (`! ls`), its output, or that of a command of the app itself (`/cost`).
const SHELL_TEXT = /<(?:bash-(?:input|stdout|stderr)|local-command-(?:stdout|stderr)|user_shell_command)\b/i;
const TOOL_TEXT =
  /^(?:\[?tool(?:[ _-]?(?:result|output|response|call|use)\b[^\n:\]]{0,80})?\]?\s*:|\[tool[ _-](?:result|output|response|call|use)\b|<(?:skill[\s>]|channel source=)|[A-Z]\w+(?::[\w.:-]+)? hook (?:feedback|blocking error|additional context|error|success|stopped|cancelled)\b[^\n:]{0,80}:)/i;
// What an app puts around the words of a person: `<ide_selection>…</ide_selection>`. HTML has no `_` in its names, and a
// `-` only in custom elements, so a block with one is taken for an app's. Of the names that are known to be an app's the
// end can be missing too (cut off, or left out): `git checkout <branch-name>` is no block.
const TAG_RE = /<(\/?)(?=([a-z][\w-]*))\2([^<>]*)>/gi; // the name is read once: a long one is not tried at every length
const APP_TAG =
  /^(?:system-reminder|new-diagnostics|ide_\w+|terminal_output|ephemeral_message|bash-\w+|local-command-\w+|user_shell_command|command-(?:name|message|args)|task-notification|subagent_notification|environment_context|user_instructions|additional_data|attached_files|code_selection|persisted-output|tool_\w+|function_\w+)$/i;
const PERSON_TAG = /^(?:user_query|pasted_content)$/i;
const IDE_CONTEXT_RE =
  /^# (?:Context from my IDE setup|Files mentioned by the user)[\s\S]*?(?:(?=\n#+ My request for)|$)/i;
// Stands for one hidden character while the text around it is masked: of the private use area, so no text holds it.
const FILL = '\ue0f7';
const FILLED = new RegExp(FILL + '+', 'g');

const note = (n) => '[tool content, ' + n + ' characters, not sent to a remote client]';

// Did a tool, or the app itself, write this message?
const isToolText = (text) => SHELL_TEXT.test(text) || TOOL_TEXT.test(text.trimStart()) || isMachineText(text);

// The blocks that an app put into a text: [[from, to], …].
function appBlocks(text) {
  const tags = [...text.matchAll(TAG_RE)].filter((t) => /[-_]/.test(t[2]) && !PERSON_TAG.test(t[2]));
  /** @type {Map<string, number[]>} */
  const ends = new Map(); // where each name is closed, the last one first
  for (const t of tags.slice().reverse()) {
    const name = t[2].toLowerCase();
    if (!t[1]) continue;
    if (!ends.has(name)) ends.set(name, []);
    ends.get(name)?.push(t.index + t[0].length);
  }
  /** @type {[number, number][]} */
  const out = [];
  let covered = 0;
  for (const t of tags) {
    if (t.index < covered) continue;
    const name = t[2].toLowerCase();
    let to = 0;
    if (t[1]) {
      // Its beginning was cut off.
      if (APP_TAG.test(name)) {
        to = t.index + t[0].length;
        out.length = 0;
        out.push([0, to]);
      }
    } else if (!t[3].endsWith('/')) {
      const closed = ends.get(name) || [];
      while (closed.length && closed[closed.length - 1] <= t.index) closed.pop();
      to = closed.length ? closed[closed.length - 1] : APP_TAG.test(name) ? text.length : 0;
      if (to) out.push([t.index, to]);
    }
    covered = Math.max(covered, to);
  }
  return out;
}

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
  out.push(...appBlocks(text));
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

// What a person wrote in a message, without the rest and without notes: for a title.
const ownText = (m) =>
  filled(String(m.text || ''), toolRanges(m, String(m.text || '')))
    .replace(FILLED, ' ')
    .trim();

// Is a title or a preview made of this message made of what a tool or an app wrote?
const isToolTitle = (m, text) => toolRanges(m, String(text || '')).length > 0;

// Fields that hold what a program printed or what a tool was given, in any answer.
const PRINTED_FIELD =
  /^(?:std(?:out|err)|output|logs?(?:_?tail)?|tail|(?:tool|function)[-_]?(?:use|input|output|result|response|arguments)|diff|patch)$|[a-z]_?(?:stdout|stderr|output|tail)$/i;
const ERROR_FIELD = /^(?:error|detail|details|reason|last_?error)$/i;
const MAX_ERROR = 300;
// Where the message of a program that failed begins: `claude exited 1: …`, `Command failed: …`, `could not extract X: …`.
// A reason of keyflip's own (`search failed: no-index`) is none.
const FAILED =
  /\bexit(?:ed|s)?(?: with)?(?: code| status)? (?:-?\d+|null):|\bfailed:(?!\s*[a-z]+(?:-[a-z]+)*\s*(?:$|[(—;]))|\bcommand failed:|\b(?:could not extract|failed to (?:clone|launch|install))\b[^:]*:/i;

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

export {
  FILL,
  note,
  isToolText,
  isToolTitle,
  ownText,
  toolRanges,
  filled,
  showNotes,
  messageText,
  errorText,
  fieldText,
};
