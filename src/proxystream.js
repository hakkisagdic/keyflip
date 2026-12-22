// Reading an API answer while it passes through the proxy, whole or streamed (server-sent events), without
// holding the client back. createReader() turns bytes into events; createMeter() counts what an answer cost.
import { StringDecoder } from 'string_decoder';

const MAX_EVENT = 16 * 1024 * 1024; // one event larger than this is no API event
const MAX_WHOLE = 64 * 1024 * 1024;

// createReader(onEvent) -> { push(chunk), end() }. onEvent({ event, data }) is called with the parsed JSON of
// each event, or the raw string when it is not JSON (`[DONE]`). Chunk borders may fall anywhere, also inside a
// UTF-8 character or a CRLF.
function createReader(onEvent) {
  const decoder = new StringDecoder('utf8');
  let rest = '';
  let name = null;
  let data = [];
  let size = 0;
  function flush() {
    if (data.length) {
      const raw = data.join('\n');
      let parsed = raw;
      try {
        parsed = JSON.parse(raw);
      } catch {
        /* a marker such as [DONE] stays a string */
      }
      onEvent({ event: name, data: parsed });
    }
    name = null;
    data = [];
    size = 0;
  }
  function line(s) {
    if (s === '') return flush();
    const m = /^(event|data):[ ]?(.*)$/s.exec(s);
    if (!m) return; // a comment or a field nobody here uses
    if (m[1] === 'event') name = m[2];
    else {
      size += m[2].length;
      if (size > MAX_EVENT) throw new Error('event too large');
      data.push(m[2]);
    }
  }
  function lines(text) {
    rest += text;
    let from = 0;
    let at;
    while ((at = rest.indexOf('\n', from)) !== -1) {
      line(rest.slice(from, rest.charAt(at - 1) === '\r' && at > from ? at - 1 : at));
      from = at + 1;
    }
    rest = rest.slice(from);
    if (rest.length > MAX_EVENT) throw new Error('event too large');
  }
  return {
    push: function (chunk) {
      lines(decoder.write(chunk));
    },
    end: function () {
      lines(decoder.end() + '\n\n');
    },
  };
}

function isEventStream(headers) {
  const key = Object.keys(headers || {}).find(function (k) {
    return k.toLowerCase() === 'content-type';
  });
  return !!key && /^\s*text\/event-stream/i.test(String(headers[key]));
}

function count(v) {
  return typeof v === 'number' && isFinite(v) && v > 0 ? v : 0;
}

// One usage object, in Anthropic's or OpenAI's words, as the fields recordCost() takes. OpenAI counts cached
// tokens inside the prompt; Anthropic beside it.
function readUsage(u) {
  const details = u.prompt_tokens_details || u.input_tokens_details;
  const openai = u.prompt_tokens !== undefined || !!details;
  const total = count(openai && u.prompt_tokens !== undefined ? u.prompt_tokens : u.input_tokens);
  const cached = openai ? count(details && details.cached_tokens) : count(u.cache_read_input_tokens);
  const written = count(u.cache_creation_input_tokens);
  const written1h = count(u.cache_creation && u.cache_creation.ephemeral_1h_input_tokens);
  return {
    inputTokens: openai ? Math.max(0, total - cached) : total,
    outputTokens: count(u.completion_tokens !== undefined ? u.completion_tokens : u.output_tokens),
    cacheReadTokens: cached,
    cacheCreationTokens: Math.max(0, written - written1h),
    cacheCreation1hTokens: Math.min(written, written1h),
  };
}

// createMeter({ stream, inputEstimate }) -> { push(chunk) -> chunk, started(), usage(finished) }. started() says
// whether a streamed answer has begun, so that usage() has something to count even if it goes no further.
// Unlike a scan of the first few thousand chunks it sees the last event of a long answer. An answer that
// reports no usage (cut off by the client, a server that never does) is estimated instead of counted as
// free: the prompt's own estimate, and one output token for each piece of the answer that arrived.
function createMeter(opts) {
  let model = null;
  let fast = false;
  let seen = null;
  let pieces = 0;
  let bytes = 0;
  let broken = false;
  const chunks = [];
  function look(d) {
    if (!d || typeof d !== 'object') return;
    [d, d.message, d.response].forEach(function (o) {
      if (!o || typeof o !== 'object') return;
      if (!model && typeof o.model === 'string') model = o.model;
      if (!o.usage || typeof o.usage !== 'object') return;
      if (o.usage.speed === 'fast') fast = true;
      const u = readUsage(o.usage);
      if (!seen) seen = u;
      // Counts only grow over a stream, so the largest value is the final one.
      else
        Object.keys(u).forEach(function (k) {
          seen[k] = Math.max(seen[k], u[k]);
        });
    });
  }
  const reader = createReader(function (ev) {
    if (ev.data && typeof ev.data === 'object') pieces++;
    look(ev.data);
  });
  return {
    push: function (chunk) {
      bytes += chunk.length;
      if (!opts.stream) {
        if (bytes <= MAX_WHOLE) chunks.push(chunk);
        return chunk;
      }
      try {
        if (!broken) reader.push(chunk);
      } catch {
        broken = true; // the answer still goes to the client; the estimate below covers the count
      }
      return chunk;
    },
    started: function () {
      return pieces > 0 || broken;
    },
    usage: function (finished) {
      if (!opts.stream && bytes <= MAX_WHOLE) {
        try {
          look(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          /* not JSON: estimated */
        }
      }
      const out = Object.assign({ model: model || opts.model || null, fast: fast }, seen);
      const heard = opts.stream && !broken ? pieces : Math.ceil(bytes / 4);
      if (!seen) {
        out.inputTokens = opts.inputEstimate || 0;
        out.outputTokens = heard;
        out.estimated = true;
      } else if (!finished) out.outputTokens = Math.max(out.outputTokens, heard);
      return out;
    },
  };
}

export { createReader, createMeter, isEventStream, readUsage };
