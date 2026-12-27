// "Which of this did I type?" for `conv search --mine` (FAB-5087).
//
// A chunk keeps a turn: the question, the answers and, in one app, tool output, as one text in which each
// message opens with `User: ` or `Assistant: `. Those labels have been in every chunk since the turn chunker
// (chunk scheme 2), so the owner's words can be cut out of an index that already exists: no new field, no
// re-index, no new vectors.
//
// What is left out: answers, tool output, and the text host apps put into the user's role (reminders,
// notifications, continuation summaries, skill bodies, messages of other agents). What cannot be told
// apart: a prompt that a script or an agent sent to a tool of its own; the transcript shows it as the user.
// `conv show` uses the same reading of a chunk to put a chat back together after its file is gone (FAB-1236).
// Pure functions over chunk text: no I/O.

const LABEL = /(^|\n\n)(User|Assistant): /g;
const HEAD_MAX = 230; // a continuation chunk opens with at most 220 characters of its question, then ' …'

// A whole message in the user's role that no person typed.
const MACHINE_TURN = [
  /^Tool output: /, // the chunker's own label for a tool's payload
  /^<(?:task-notification|cross-session-message|teammate-message|agent-message|local-command-|ci-monitor-event|scheduled-task|previous_session_context|environment_context|app-context|multi_agent_|user_instructions|permissions|skills_instructions|turn_aborted|command-|session-start-hook|user-prompt-submit-hook)/i,
  /^# AGENTS\.md instructions/i,
  /^This session is being continued from a previous conversation/i,
  /^\[Request interrupted by user/i,
  /^Base directory for this skill:/i,
  /^Caveat: The messages below were generated/i,
  /^(?:Stop|PreToolUse|PostToolUse|SubagentStop|UserPromptSubmit)(?::\w+)? hook (?:feedback|blocking error|additional context)/i,
  /^Another Claude session sent a message/i,
  /^\[traycer:agent-message\]/i,
];

// Blocks a host app puts inside a message the person did type. A block cut by the end of the chunk, or by its
// start, is dropped up to there.
function stripReminders(text) {
  return text
    .replace(/<(system-reminder|new-diagnostics|ide_[a-z_]+)>[\s\S]*?(?:<\/\1>|$)/gi, '')
    .replace(/^(?:(?!<system-reminder>)[\s\S])*?<\/system-reminder>/i, '')
    .trim();
}

// Did a host app, a hook or a tool write this message, whoever's role it stands in?
const isMachineText = (text) => MACHINE_TURN.some((re) => re.test(String(text || '').trimStart()));

function speakerOf(label, rest) {
  if (label !== 'User') return 'assistant';
  const s = rest.trimStart();
  // A turn that opens with a reminder is still the person's when words follow it.
  return MACHINE_TURN.some((re) => re.test(s)) ? 'machine' : 'user';
}

// [{ who, at, from, to }] of one chunk's text, from `start` on; `lead` says who was speaking there. `at` is
// where the label begins, `from` where the words do. `own`: how many of the line ends before `start` are the
// conversation's; the splitter puts a blank line of its own there, and that one makes no label.
function segments(text, start, lead, own) {
  const out = [];
  let cur = { who: lead, at: start, from: start, to: text.length };
  LABEL.lastIndex = start - own;
  let m;
  while ((m = LABEL.exec(text))) {
    cur.to = m.index;
    if (cur.to > cur.from) out.push(cur);
    const from = m.index + m[0].length;
    cur = { who: speakerOf(m[2], text.slice(from, from + 200)), at: m.index, from: from, to: text.length };
    LABEL.lastIndex = from;
  }
  if (cur.to > cur.from) out.push(cur);
  return out;
}

function speakerAt(segs, pos) {
  for (let i = segs.length - 1; i >= 0; i--) if (segs[i].at <= pos) return segs[i].who;
  return segs.length ? segs[0].who : 'unknown';
}

// Where the text proper starts in a continuation of an over-long turn, or -1. The splitter repeats the last
// `overlap` characters of the previous chunk after the short copy of the question.
function continuation(prev, text, overlap) {
  if (prev.length <= overlap) return -1;
  const at = text.indexOf('\n\n' + prev.slice(-overlap));
  return at >= 0 && at <= HEAD_MAX ? at + 2 : -1;
}

// The overlap is gone when a later masking pass changed one of the two copies. The copied question still
// gives the continuation away; who speaks after it is then unknown, and unknown is not the owner.
function sameHead(prev, text) {
  const end = text.indexOf(' …\n\n');
  if (end < 0 || end > HEAD_MAX) return -1;
  return prev.slice(0, Math.min(200, end)) === text.slice(0, Math.min(200, end)) ? end + 4 : -1;
}

// How `text` goes on from the chunk before it, when both are pieces of one long turn or text: { body, exact }, else null.
// `body` is where its own text starts, behind the copied question; `exact` says that this text starts with the overlap.
function seam(prev, text, overlap) {
  if (prev.length > overlap && text.startsWith(prev.slice(-overlap))) return { body: 0, exact: true };
  const at = continuation(prev, text, overlap);
  if (at >= 0) return { body: at, exact: true };
  const loose = sameHead(prev, text);
  if (loose >= 0) return { body: loose, exact: false };
  if (prev.length < 1000) return null; // too short to have been cut
  let same = 0; // a short question is copied without the ' …'
  while (same < HEAD_MAX && same < text.length && prev[same] === text[same]) same++;
  const gap = same > 2 ? text.lastIndexOf('\n\n', same - 2) : -1;
  return gap > 0 ? { body: gap + 2, exact: false } : null;
}

// The owner's own words in each chunk of one conversation, '' where there are none. `part(i, from, to)`: what to show for
// that part of chunk `i`, instead of the text itself.
function ownerTexts(chunks, overlap, part) {
  let prev = '';
  let prevSegs = [];
  return chunks.map((c, i) => {
    const text = String((c && c.text) || '');
    let start = continuation(prev, text, overlap);
    let lead = 'unknown';
    let own = 0;
    if (start >= 0) {
      const cut = prev.length - overlap; // the same place in the previous chunk, with what really stands before it
      lead = speakerAt(prevSegs, cut);
      own = /\n*$/.exec(prev.slice(Math.max(0, cut - 2), cut))[0].length;
    } else start = Math.max(0, sameHead(prev, text));
    const segs = segments(text, start, lead, own);
    prev = text;
    prevSegs = segs;
    return segs
      .filter((s) => s.who === 'user')
      .map((s) => stripReminders(part ? part(i, s.from, s.to) : text.slice(s.from, s.to)))
      .filter(Boolean)
      .join('\n\n');
  });
}

// The chunks of one conversation put back together (`conv show` of a chat whose file is gone): a continuation
// joins the piece it was cut from, without the copied question and the repeated overlap. Where a later
// masking pass changed the overlap the seam repeats a few words: nothing is ever dropped to hide it.
// `view(chunk)`: what to show of a chunk instead of its text, as long as it is.
// Returns [{ text, role, ts }], one per run of turns.
function joinPieces(chunks, overlap, view) {
  const out = [];
  let prev = '';
  chunks.forEach((c) => {
    const text = String((c && c.text) || '');
    const last = out[out.length - 1];
    const exact = last ? continuation(prev, text, overlap) : -1;
    const loose = last && exact < 0 ? sameHead(prev, text) : -1;
    const shown = view ? view(c) : text;
    if (exact >= 0) last.text += shown.slice(exact + overlap);
    else if (loose >= 0) last.text += shown.slice(loose);
    else out.push({ text: shown, role: c.role, ts: c.ts });
    prev = text;
  });
  return out;
}

// What the person typed in one user message: '' for a whole turn a host app or another agent wrote.
function typedText(text) {
  const s = String(text || '');
  return speakerOf('User', s) === 'machine' ? '' : stripReminders(s);
}

export { seam, ownerTexts, joinPieces, typedText, isMachineText };
