// A rough efficiency score for one Claude Code session, from its own transcript. It compares sessions with
// each other ("which of these burned tokens for little"); it says nothing about whether the work was right.
//
//   tools   1 - failed tool calls / tool calls                                        weight 0.4
//   cache   cached prompt tokens / all prompt tokens                                  weight 0.3
//   output  lines written per 1000 output tokens, 1 at FULL_YIELD lines or more       weight 0.3
//   score   100 * sum(weight * part) / sum(weights of the parts that exist)
//
// A part exists only when it can be measured: a session that called no tool has no `tools`, one that wrote no
// file has no `output` (a review is not a failed coding session). With no part at all the score is null.
//
// Sub-agents keep their own transcripts and are not added in. Only counts leave this module, never text.
import * as conversations from './conversations.js';
import * as writeindex from './writeindex.js';

const WEIGHTS = { tools: 0.4, cache: 0.3, output: 0.3 };
// A line of code is about 10 tokens, so 50 lines per 1000 output tokens means half of what the model said went
// into files. Tool arguments and explanations take the other half in a session that goes well.
const FULL_YIELD = 50;

function num(v) {
  return typeof v === 'number' && isFinite(v) && v > 0 ? v : 0;
}
function lineCount(text) {
  const s = String(text == null ? '' : text);
  return s === '' ? 0 : s.split('\n').length - (s.endsWith('\n') ? 1 : 0);
}
function linesOf(write) {
  if (Array.isArray(write.edits))
    return write.edits.reduce(function (n, e) {
      return n + lineCount(e.newString);
    }, 0);
  return lineCount(write.content);
}

// counts = { toolCalls, failedCalls, promptTokens, cachedTokens, outputTokens, linesWritten, writes }
function scoreOf(counts) {
  const parts = {
    tools: counts.toolCalls > 0 ? 1 - Math.min(counts.failedCalls, counts.toolCalls) / counts.toolCalls : null,
    cache: counts.promptTokens > 0 ? counts.cachedTokens / counts.promptTokens : null,
    output:
      counts.writes > 0 && counts.outputTokens > 0
        ? Math.min(1, (counts.linesWritten * 1000) / counts.outputTokens / FULL_YIELD)
        : null,
  };
  let sum = 0;
  let weight = 0;
  Object.keys(WEIGHTS).forEach(function (k) {
    if (parts[k] === null) return;
    sum += WEIGHTS[k] * parts[k];
    weight += WEIGHTS[k];
    parts[k] = Math.round(parts[k] * 100) / 100;
  });
  return { score: weight > 0 ? Math.round((100 * sum) / weight) : null, parts: parts };
}

// Read one transcript (plain or archived .gz) line by line.
function scoreFile(file, home) {
  const counts = {
    toolCalls: 0,
    failedCalls: 0,
    promptTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    linesWritten: 0,
    writes: 0,
  };
  // One answer is written as one line per content block, each with the usage of the whole answer: count an
  // answer once, by its id, with the last usage seen.
  const usage = new Map();
  const state = {};
  let n = 0;
  conversations.forEachLine(file, function (line) {
    n++;
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      return;
    }
    const msg = j && j.message;
    if (!msg || typeof msg !== 'object') return;
    const blocks = Array.isArray(msg.content) ? msg.content : [];
    if (j.type === 'assistant') {
      if (msg.usage && typeof msg.usage === 'object') usage.set(msg.id || 'line:' + n, msg.usage);
      blocks.forEach(function (b) {
        if (b && b.type === 'tool_use') counts.toolCalls++;
      });
      writeindex.extractLine(line, n, { path: file }, state, home).forEach(function (w) {
        counts.writes++;
        counts.linesWritten += linesOf(w);
      });
    } else if (j.type === 'user') {
      blocks.forEach(function (b) {
        if (b && b.type === 'tool_result' && b.is_error === true) counts.failedCalls++;
      });
    }
  });
  usage.forEach(function (u) {
    const cached = num(u.cache_read_input_tokens);
    counts.cachedTokens += cached;
    counts.promptTokens += cached + num(u.input_tokens) + num(u.cache_creation_input_tokens);
    counts.outputTokens += num(u.output_tokens);
  });
  return Object.assign(scoreOf(counts), { counts: counts });
}

export { scoreOf, scoreFile, WEIGHTS, FULL_YIELD };
