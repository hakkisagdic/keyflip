// What a remote MCP client (src/mcphttp.js) sees of a conversation: what a person and a model wrote. What a tool was given
// and what it printed is not sent, however it looks, because no mask can find every secret in it. In its place stands
// how long it was; the name of the tool is shown beside the message. `keyflip mcp --http --tool-content` sends it after
// all, masked like any other text. That is a word on the command line of the server, so no call can switch it on.
import { isMachineText, stripReminders } from './convmine.js';

const LABEL = /(?:^|\n\n)(?:User|Assistant): /g;
// The output of a command that a person ran from the prompt (`! ls`), or of one of the app itself (`/cost`).
const SHELL_TEXT = /<(?:bash-(?:input|stdout|stderr)|local-command-stdout|user_shell_command)\b/i;
// Stands for one hidden character while the text around it is masked: of the private use area, so no text holds it.
const FILL = '\ue0f7';
const FILLED = new RegExp(FILL + '+', 'g');

const note = (n) => '[tool content, ' + n + ' characters, not sent to a remote client]';

// Did a tool write this message?
const isToolText = (text) => SHELL_TEXT.test(text) || isMachineText(text);

/**
 * A message as a remote client gets it.
 * @param {{ text?: string | null, machine?: boolean }} m
 * @returns {string}
 */
function messageText(m) {
  const text = String(m.text || '');
  if (!text) return '';
  return m.machine === true || isToolText(text) ? note(text.length) : stripReminders(text);
}

// The messages in a text of the index, from `start` on: [{ at, tool }], where `at` is the start of the label. `lead`: did a
// tool write what stands before the first label?
function messagesIn(text, start, lead) {
  const out = [{ at: start, tool: lead }];
  LABEL.lastIndex = start;
  for (let m; (m = LABEL.exec(text)); LABEL.lastIndex = m.index + m[0].length) {
    const from = m.index + m[0].length;
    out.push({ at: m.index, tool: isToolText(text.slice(from, from + 400)) });
  }
  return out;
}

const opensWithTool = (text) => messagesIn(text.slice(0, 500), 0, false).some((m) => !m.at && m.tool);

/**
 * The chunks of one conversation with the text of tools taken out, each as long as it was. A long turn is stored in
 * pieces: the ones behind the first begin with a copy of its question and the end of the piece before them.
 * @param {{ text?: string }[]} chunks
 * @param {(i: number) => { body: number, exact: boolean } | null} seamAt - Where the own text of chunk `i` begins when it
 *   goes on with the turn before it. Not `exact`: nobody knows from where it goes on.
 * @param {number} overlap - How many characters of a piece the next one begins with.
 * @returns {string[]}
 */
function chunkTexts(chunks, seamAt, overlap) {
  let messages = [];
  let length = 0; // of the piece before
  let head = false; // is the question of this turn the text of a tool?
  let any = false; // is there text of a tool in this turn?
  return chunks.map(function (c, i) {
    const text = String((c && c.text) || '');
    const seam = i ? seamAt(i) : null;
    let out = '';
    let start = 0;
    let lead = !/^(?:User|Assistant): /.test(text); // nothing says who wrote it
    if (seam) {
      const at = length - overlap;
      const last = messages.filter((m) => m.at <= at).pop();
      // Two turns can be so alike that the second one is taken for the rest of the first.
      const isOther = !head && opensWithTool(text);
      if (isOther) head = any = true;
      lead = isOther || (seam.exact && last ? last.tool : any);
      start = seam.body;
      out = head ? FILL.repeat(start) : text.slice(0, start);
    }
    messages = messagesIn(text, start, lead);
    if (!seam) {
      head = lead || opensWithTool(text);
      any = false;
    }
    any = any || messages.some((m) => m.tool);
    messages.forEach(function (m, k) {
      const end = k + 1 < messages.length ? messages[k + 1].at : text.length;
      out += m.tool ? hide(text.slice(m.at, end)) : text.slice(m.at, end);
    });
    length = text.length;
    return out;
  });
}

// The label stays: it says whose tool it was.
const hide = (part) =>
  part.replace(/^((?:\n\n)?(?:(?:User|Assistant): )?)([\s\S]*)$/, (_, l, t) => l + FILL.repeat(t.length));

// Fields that hold what a program printed or what a tool was given, in any answer.
const PRINTED_FIELD =
  /^(?:std(?:out|err)|output|log(?:s|Tail|_tail)|tail|(?:tool|function)[-_]?(?:use|input|output|result|response|arguments)|diff|patch)$/i;
const ERROR_FIELD = /^(?:error|detail|details)$/;
const MAX_ERROR = 300;
// Where the message of a program that failed begins: `claude exited 1: …`, `Command failed: …`, `could not extract X: …`.
const FAILED = /\b(?:exit(?:ed|s)?|fail(?:ed|ure)|could not|cannot|unable)\b[^:\n]{0,200}:(?=\s*\S)/i;

// An error as a remote client gets it: what keyflip says of it, without what a program printed.
function errorText(text) {
  const line = text.trimStart().split(/[\r\n]/, 1)[0];
  const m = FAILED.exec(line);
  const end = Math.min(m ? m.index + m[0].length - 1 : line.length, MAX_ERROR);
  return end < text.trim().length
    ? line.slice(0, end).toWellFormed() + ' (the rest is not sent to a remote client)'
    : text;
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

// What stands in place of the hidden characters.
const showNotes = (text) => text.replace(FILLED, (run) => note(run.length));

export { FILL, errorText, fieldText, note, isToolText, messageText, chunkTexts, showNotes };
