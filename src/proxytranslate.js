// PROTOCOL TRANSLATION for the failover proxy (FAB-3374), off unless `proxy.translate` is on: an OpenAI-style
// client (POST /v1/chat/completions or /v1/responses) can use an Anthropic-style provider, and Claude Code can
// use a provider saved with `--compat openai`. Tool calls, images and streaming included.
//
// There is one meeting point, Anthropic's message format: a request is turned into it (or out of it) once, and
// an answer is read as a message or as Anthropic's stream events and written out in the client's words. So the
// guard, the routing rules, the virtual keys and the answer cache all see one format.
//
// What a request asks for and the other side cannot do is refused by name (Unsupported -> 400) when leaving it
// out would change the answer. A setting that only tunes the answer (seed, penalties, reasoning effort, ...)
// is left out and reported in the x-keyflip-dropped header.
//
// Pure functions: no network, no clock (`created` comes from the caller), no credentials.
import { createReader } from './proxystream.js';

class Unsupported extends Error {}

const DEFAULT_MAX_TOKENS = 8192; // Anthropic requires a limit, OpenAI clients often send none
const PDF_URL = /^data:application\/pdf;base64,(.+)$/s;
const IMAGE_URL = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/is;

// A request path the way the upstream's URL parser would read it, so /v1/./chat//completions is not taken for
// something else.
function plainPath(reqPath) {
  try {
    const p = decodeURIComponent(new URL('http://localhost' + String(reqPath)).pathname);
    return p.replace(/\/{2,}/g, '/').replace(/\/$/, '');
  } catch {
    return String(reqPath);
  }
}

// 'chat' | 'responses' | null for a request path.
function protocolOf(reqPath) {
  const p = plainPath(reqPath);
  if (/^\/v1\/chat\/completions(\/|$)/.test(p)) return 'chat';
  if (/^\/v1\/responses(\/|$)/.test(p)) return 'responses';
  return null;
}

function isObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
function given(v) {
  return v !== undefined && v !== null;
}
function leftOut(body, handled) {
  return Object.keys(body).filter(function (k) {
    return given(body[k]) && handled.indexOf(k) === -1;
  });
}
// Anthropic takes only these characters in a tool call id; both ends of a call go through here.
function toolId(id) {
  return String(id == null ? '' : id).replace(/[^A-Za-z0-9_-]/g, '_') || 'call';
}
// Arguments are a model's text. When it is not a JSON object, the text itself is kept under one name, so the
// conversation can go on and nothing is lost.
function parseArguments(text) {
  if (!text) return {};
  try {
    const j = JSON.parse(text);
    if (isObj(j)) return j;
  } catch {
    /* fall through */
  }
  return { arguments: String(text) };
}
function textBlock(s) {
  return s ? [{ type: 'text', text: s }] : [];
}

// ---- request: OpenAI -> Anthropic -------------------------------------------------------------------

function imageBlock(url) {
  const u = isObj(url) ? url.url : url;
  const m = IMAGE_URL.exec(String(u || ''));
  if (m) return { type: 'image', source: { type: 'base64', media_type: m[1].toLowerCase(), data: m[2] } };
  if (/^https?:\/\//i.test(String(u || ''))) return { type: 'image', source: { type: 'url', url: u } };
  throw new Unsupported('an image needs an http(s) or data: URL');
}

function fileBlock(f) {
  const m = PDF_URL.exec(String((f && f.file_data) || ''));
  if (!m) throw new Unsupported('a file is only supported as a PDF in file_data');
  const block = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: m[1] } };
  return f.filename ? Object.assign(block, { title: String(f.filename) }) : block;
}

// Content of one OpenAI message (a string or typed parts, of either API) as Anthropic blocks.
function blocksOf(content) {
  if (!given(content)) return [];
  if (typeof content === 'string') return textBlock(content);
  if (!Array.isArray(content)) throw new Unsupported('message content must be text or a list of parts');
  return content.flatMap(function (p) {
    if (typeof p === 'string') return textBlock(p);
    switch (p && p.type) {
      case 'text':
      case 'input_text':
      case 'output_text':
        return textBlock(p.text);
      case 'refusal':
        return textBlock(p.refusal);
      case 'image_url':
      case 'input_image':
        return [imageBlock(p.image_url)];
      case 'file':
        return [fileBlock(p.file)];
      case 'input_file':
        return [fileBlock(p)];
      default:
        throw new Unsupported("content part '" + String(p && p.type) + "' is not supported");
    }
  });
}

function systemText(content) {
  return blocksOf(content)
    .map(function (b) {
      if (b.type !== 'text') throw new Unsupported('a system message can only hold text');
      return b.text;
    })
    .join('\n');
}

// Collects turns: Anthropic wants the roles to take turns, and tool results at the front of the turn that
// answers the calls, while OpenAI sends one message per result.
function createTurns() {
  const system = [];
  const messages = [];
  return {
    system: function (content) {
      const t = systemText(content);
      if (t) system.push(t);
    },
    add: function (role, blocks) {
      if (!blocks.length) return;
      const last = messages[messages.length - 1];
      if (last && last.role === role) last.content = last.content.concat(blocks);
      else messages.push({ role: role, content: blocks });
    },
    finish: function (out) {
      messages.forEach(function (m) {
        const isResult = function (b) {
          return b.type === 'tool_result';
        };
        m.content = m.content.filter(isResult).concat(
          m.content.filter(function (b) {
            return !isResult(b);
          }),
        );
      });
      if (!messages.length) throw new Unsupported('the request holds no message');
      if (system.length) out.system = system.join('\n\n');
      out.messages = messages;
    },
  };
}

function resultBlock(id, content) {
  const blocks = blocksOf(content);
  return { type: 'tool_result', tool_use_id: toolId(id), content: blocks.length ? blocks : '' };
}

function toolOf(def, i) {
  if (!isObj(def) || typeof def.name !== 'string' || !def.name) throw new Unsupported('tool ' + i + ' has no name');
  const out = {
    name: def.name,
    input_schema: isObj(def.parameters) ? def.parameters : { type: 'object', properties: {} },
  };
  if (def.description) out.description = String(def.description);
  return out;
}

// tool_choice and parallel_tool_calls, which chat and responses spell almost alike.
function choiceOf(choice, parallel) {
  let out = null;
  if (choice === 'none') return { type: 'none' };
  if (choice === 'auto') out = { type: 'auto' };
  else if (choice === 'required') out = { type: 'any' };
  else if (isObj(choice) && choice.type === 'function')
    out = { type: 'tool', name: String((choice.function && choice.function.name) || choice.name || '') };
  else if (given(choice)) throw new Unsupported('this tool_choice is not supported');
  if (parallel === false) out = Object.assign(out || { type: 'auto' }, { disable_parallel_tool_use: true });
  return out;
}

function schemaFormat(format, schema) {
  if (!given(format) || format.type === 'text') return null;
  if (format.type === 'json_schema' && isObj(schema)) return { format: { type: 'json_schema', schema: schema } };
  throw new Unsupported("response format '" + String(format.type) + "' is not supported (use json_schema)");
}

// The settings both OpenAI APIs share.
function applySettings(out, body, tools) {
  if (tools.length) {
    out.tools = tools;
    const choice = choiceOf(body.tool_choice, body.parallel_tool_calls);
    if (choice) out.tool_choice = choice;
  }
  // OpenAI's scale ends at 2, Anthropic's at 1.
  if (typeof body.temperature === 'number') out.temperature = Math.min(1, body.temperature);
  if (typeof body.top_p === 'number') out.top_p = body.top_p;
  if (typeof body.user === 'string' && body.user) out.metadata = { user_id: body.user };
  if (body.stream === true) out.stream = true;
}

const SHARED = ['model', 'tools', 'tool_choice', 'parallel_tool_calls', 'temperature', 'top_p', 'user', 'stream'];
const CHAT_HANDLED = SHARED.concat([
  'messages',
  'max_tokens',
  'max_completion_tokens',
  'stop',
  'n',
  'response_format',
  'stream_options',
  'modalities',
  'logprobs',
]);
const RESPONSES_HANDLED = SHARED.concat([
  'input',
  'instructions',
  'max_output_tokens',
  'text',
  'previous_response_id',
  'conversation',
  'background',
]);

function chatToAnthropic(body, out) {
  if (!Array.isArray(body.messages)) throw new Unsupported('messages must be a list');
  if (given(body.n) && body.n !== 1) throw new Unsupported('n other than 1 is not supported');
  if (body.logprobs === true) throw new Unsupported('logprobs are not supported');
  if (Array.isArray(body.modalities) && body.modalities.indexOf('audio') !== -1)
    throw new Unsupported('audio output is not supported');
  if (given(body.functions) || given(body.function_call))
    throw new Unsupported('functions is not supported; use tools');
  const turns = createTurns();
  body.messages.forEach(function (m) {
    const role = m && m.role;
    if (role === 'system' || role === 'developer') turns.system(m.content);
    else if (role === 'user') turns.add('user', blocksOf(m.content));
    else if (role === 'tool') turns.add('user', [resultBlock(m.tool_call_id, m.content)]);
    else if (role === 'assistant') {
      const calls = (Array.isArray(m.tool_calls) ? m.tool_calls : []).map(function (c) {
        if (!c || !c.function) throw new Unsupported('only function tool calls are supported');
        return {
          type: 'tool_use',
          id: toolId(c.id),
          name: String(c.function.name),
          input: parseArguments(c.function.arguments),
        };
      });
      turns.add('assistant', blocksOf(m.content).concat(textBlock(m.refusal), calls));
    } else throw new Unsupported("message role '" + String(role) + "' is not supported");
  });
  turns.finish(out);
  out.max_tokens = body.max_completion_tokens || body.max_tokens || DEFAULT_MAX_TOKENS;
  if (given(body.stop)) out.stop_sequences = [].concat(body.stop);
  const rf = body.response_format;
  const format = schemaFormat(rf, rf && rf.json_schema && rf.json_schema.schema);
  if (format) out.output_config = format;
  applySettings(
    out,
    body,
    (body.tools || []).map(function (t, i) {
      if (!t || t.type !== 'function')
        throw new Unsupported("tool type '" + String(t && t.type) + "' is not supported");
      return toolOf(t.function, i);
    }),
  );
}

function responsesToAnthropic(body, out) {
  // The proxy keeps no conversation, so it cannot continue one it never saw.
  ['previous_response_id', 'conversation'].forEach(function (k) {
    if (given(body[k])) throw new Unsupported(k + ' is not supported; send the whole conversation in input');
  });
  if (body.background === true) throw new Unsupported('background responses are not supported');
  const turns = createTurns();
  if (given(body.instructions)) turns.system(body.instructions);
  const input = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : body.input;
  if (!Array.isArray(input)) throw new Unsupported('input must be text or a list');
  input.forEach(function (item) {
    const type = (item && item.type) || (item && item.role ? 'message' : '');
    if (type === 'message') {
      if (item.role === 'system' || item.role === 'developer') turns.system(item.content);
      else turns.add(item.role === 'assistant' ? 'assistant' : 'user', blocksOf(item.content));
    } else if (type === 'function_call') {
      turns.add('assistant', [
        { type: 'tool_use', id: toolId(item.call_id), name: String(item.name), input: parseArguments(item.arguments) },
      ]);
    } else if (type === 'function_call_output') turns.add('user', [resultBlock(item.call_id, item.output)]);
    // Another model's private reasoning means nothing to this one.
    else if (type !== 'reasoning') throw new Unsupported("input item '" + String(type) + "' is not supported");
  });
  turns.finish(out);
  out.max_tokens = body.max_output_tokens || DEFAULT_MAX_TOKENS;
  const tf = body.text && body.text.format;
  const format = schemaFormat(tf, tf && tf.schema);
  if (format) out.output_config = format;
  applySettings(
    out,
    body,
    (body.tools || []).map(function (t, i) {
      if (!t || t.type !== 'function')
        throw new Unsupported("tool type '" + String(t && t.type) + "' is not supported");
      return toolOf(t, i);
    }),
  );
}

// requestToAnthropic('chat' | 'responses', body) -> { body, stream, includeUsage, dropped }; throws Unsupported.
function requestToAnthropic(protocol, body) {
  if (!isObj(body)) throw new Unsupported('the body is not a JSON object');
  if (typeof body.model !== 'string' || !body.model) throw new Unsupported('model is missing');
  const out = { model: body.model };
  if (protocol === 'chat') chatToAnthropic(body, out);
  else responsesToAnthropic(body, out);
  return {
    body: out,
    stream: body.stream === true,
    includeUsage: !!(body.stream_options && body.stream_options.include_usage),
    dropped: leftOut(body, protocol === 'chat' ? CHAT_HANDLED : RESPONSES_HANDLED),
  };
}

// ---- request: Anthropic -> OpenAI chat ----------------------------------------------------------------

function joinText(content) {
  if (typeof content === 'string') return content;
  return (Array.isArray(content) ? content : [])
    .filter(function (b) {
      return b && b.type === 'text';
    })
    .map(function (b) {
      return b.text;
    })
    .join('\n');
}

function partOf(b) {
  if (b.type === 'text') return { type: 'text', text: b.text };
  const s = b.source || {};
  if (b.type === 'image') {
    if (s.type === 'url') return { type: 'image_url', image_url: { url: s.url } };
    if (s.type === 'base64')
      return { type: 'image_url', image_url: { url: 'data:' + s.media_type + ';base64,' + s.data } };
  }
  if (b.type === 'document' && s.type === 'text') return { type: 'text', text: s.data };
  if (b.type === 'document' && s.type === 'base64')
    return {
      type: 'file',
      file: { filename: b.title || 'document.pdf', file_data: 'data:' + s.media_type + ';base64,' + s.data },
    };
  throw new Unsupported("content block '" + String(b.type) + "' is not supported by an OpenAI-style provider");
}

// Text alone goes as a string: many local servers accept nothing else.
function contentOf(blocks) {
  const parts = blocks.map(partOf);
  const plain = parts.every(function (p) {
    return p.type === 'text';
  });
  if (!plain) return parts;
  return parts
    .map(function (p) {
      return p.text;
    })
    .join('\n');
}

function userToChat(blocks) {
  const out = [];
  const rest = [];
  blocks.forEach(function (b) {
    if (b.type !== 'tool_result') return void rest.push(b);
    const text = joinText(b.content);
    // There is no error flag in a tool message, so the text has to say it.
    out.push({ role: 'tool', tool_call_id: b.tool_use_id, content: b.is_error ? 'Error: ' + text : text });
    (Array.isArray(b.content) ? b.content : []).forEach(function (c) {
      if (c && c.type !== 'text') rest.push(c); // a tool message holds text only
    });
  });
  if (rest.length) out.push({ role: 'user', content: contentOf(rest) });
  return out;
}

function assistantToChat(blocks) {
  const calls = blocks
    .filter(function (b) {
      return b.type === 'tool_use';
    })
    .map(function (b) {
      return { id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input || {}) } };
    });
  const text = joinText(blocks);
  if (!calls.length && !text) return [];
  const msg = { role: 'assistant', content: text || null };
  if (calls.length) msg.tool_calls = calls;
  return [msg];
}

const MESSAGES_HANDLED = [
  'model',
  'system',
  'messages',
  'max_tokens',
  'stop_sequences',
  'temperature',
  'top_p',
  'tools',
  'tool_choice',
  'stream',
  'metadata',
];

// requestToChat(body, { openaiHost }) -> { body, stream, dropped }; throws Unsupported.
function requestToChat(body, opts) {
  if (!isObj(body) || !Array.isArray(body.messages)) throw new Unsupported('messages must be a list');
  const messages = [];
  const system = joinText(body.system);
  if (system) messages.push({ role: 'system', content: system });
  body.messages.forEach(function (m) {
    const blocks = typeof m.content === 'string' ? textBlock(m.content) : m.content || [];
    if (m.role === 'assistant') messages.push.apply(messages, assistantToChat(blocks));
    else if (m.role === 'system') messages.push({ role: 'system', content: joinText(blocks) });
    else messages.push.apply(messages, userToChat(blocks));
  });
  const out = { model: body.model, messages: messages };
  // OpenAI's own newer models refuse max_tokens; most other servers know nothing else.
  if (given(body.max_tokens)) out[opts && opts.openaiHost ? 'max_completion_tokens' : 'max_tokens'] = body.max_tokens;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) out.stop = body.stop_sequences;
  if (given(body.temperature)) out.temperature = body.temperature;
  if (given(body.top_p)) out.top_p = body.top_p;
  if (Array.isArray(body.tools) && body.tools.length) {
    out.tools = body.tools.map(function (t) {
      if (t.type && t.type !== 'custom') throw new Unsupported("server tool '" + t.type + "' is not supported here");
      const fn = { name: t.name, parameters: t.input_schema || { type: 'object', properties: {} } };
      if (t.description) fn.description = t.description;
      return { type: 'function', function: fn };
    });
    const c = body.tool_choice;
    if (c) {
      if (c.type === 'tool') out.tool_choice = { type: 'function', function: { name: c.name } };
      else out.tool_choice = c.type === 'any' ? 'required' : c.type;
      if (c.disable_parallel_tool_use) out.parallel_tool_calls = false;
    }
  }
  const format = body.output_config && body.output_config.format;
  if (format)
    out.response_format = { type: 'json_schema', json_schema: { name: 'answer', schema: format.schema, strict: true } };
  if (body.stream === true) {
    out.stream = true;
    out.stream_options = { include_usage: true };
  }
  const dropped = leftOut(body, MESSAGES_HANDLED.concat(['output_config']));
  if (body.output_config && given(body.output_config.effort)) dropped.push('output_config.effort');
  return { body: out, stream: body.stream === true, dropped: dropped };
}

// ---- answer: OpenAI chat -> Anthropic -------------------------------------------------------------------

const STOP_REASONS = { stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use', content_filter: 'refusal' };

// Some servers say 'stop' after a tool call.
function stopReason(finish, hasCalls) {
  if (hasCalls && (finish === 'stop' || finish === 'function_call')) return 'tool_use';
  return STOP_REASONS[finish] || 'end_turn';
}

function usageToAnthropic(u) {
  const cached = (u && u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0;
  return {
    input_tokens: Math.max(0, ((u && u.prompt_tokens) || 0) - cached),
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
    output_tokens: (u && u.completion_tokens) || 0,
  };
}

function chatToMessage(j) {
  const choice = j && Array.isArray(j.choices) && j.choices[0];
  const m = choice && choice.message;
  if (!m) throw new Error('the provider answered without a message');
  const calls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
  return {
    id: 'msg_' + String(j.id || 'keyflip').replace(/^chatcmpl-/, ''),
    type: 'message',
    role: 'assistant',
    model: j.model || null,
    content: textBlock(typeof m.content === 'string' ? m.content : joinText(m.content)).concat(
      textBlock(m.refusal),
      calls.map(function (c) {
        return {
          type: 'tool_use',
          id: toolId(c.id),
          name: c.function && c.function.name,
          input: parseArguments(c.function && c.function.arguments),
        };
      }),
    ),
    stop_reason: stopReason(choice.finish_reason, calls.length > 0),
    stop_sequence: null,
    usage: usageToAnthropic(j.usage),
  };
}

function errorEvent(message) {
  return { type: 'error', error: { type: 'api_error', message: message } };
}

// Chat chunks in, Anthropic events out.
function createChatEvents(emit) {
  let started = false;
  let ended = false;
  let index = -1;
  let open = null; // 'text', or the tool call's number in the chunks
  let openId = null;
  let calls = 0;
  let finish = null;
  let usage = null;
  function close() {
    if (open === null) return;
    emit({ type: 'content_block_stop', index: index });
    open = null;
  }
  function start(what, block) {
    close();
    index++;
    open = what;
    emit({ type: 'content_block_start', index: index, content_block: block });
  }
  function delta(d) {
    emit({ type: 'content_block_delta', index: index, delta: d });
  }
  function call(c) {
    const n = given(c.index) ? c.index : calls;
    const fn = c.function || {};
    // Some servers number every call 0 and only the id tells them apart.
    const fresh = !!(fn.name && c.id && c.id !== openId);
    if (open !== n || fresh) {
      if (n < calls && !fresh) throw new Error('the provider mixed two tool calls in its stream');
      calls = Math.max(calls, n + 1);
      openId = c.id || null;
      start(n, { type: 'tool_use', id: toolId(c.id || 'call_' + n), name: fn.name || '', input: {} });
    }
    if (fn.arguments) delta({ type: 'input_json_delta', partial_json: fn.arguments });
  }
  function stop() {
    if (ended) return;
    ended = true;
    if (!finish) return emit(errorEvent('the provider ended its answer early'));
    close();
    emit({
      type: 'message_delta',
      delta: { stop_reason: stopReason(finish, calls > 0), stop_sequence: null },
      usage: usageToAnthropic(usage),
    });
    emit({ type: 'message_stop' });
  }
  return {
    push: function (d) {
      if (ended) return;
      if (d === '[DONE]') return stop();
      if (!isObj(d)) return;
      if (d.error) {
        ended = true;
        return emit(errorEvent(String(d.error.message || 'the provider reported an error')));
      }
      if (!started) {
        started = true;
        const id = 'msg_' + String(d.id || 'keyflip').replace(/^chatcmpl-/, '');
        const message = { id: id, type: 'message', role: 'assistant', model: d.model || null, content: [] };
        emit({
          type: 'message_start',
          message: Object.assign(message, { stop_reason: null, stop_sequence: null, usage: usageToAnthropic(null) }),
        });
      }
      if (d.usage) usage = d.usage;
      const c = Array.isArray(d.choices) && d.choices[0];
      if (!c) return;
      const text = c.delta && (c.delta.content || c.delta.refusal);
      if (typeof text === 'string' && text) {
        if (open !== 'text') start('text', { type: 'text', text: '' });
        delta({ type: 'text_delta', text: text });
      }
      ((c.delta && c.delta.tool_calls) || []).forEach(call);
      if (c.finish_reason) finish = c.finish_reason;
    },
    end: stop,
  };
}

// ---- answer: Anthropic -> OpenAI ------------------------------------------------------------------------

const FINISH = {
  max_tokens: 'length',
  model_context_window_exceeded: 'length',
  tool_use: 'tool_calls',
  refusal: 'content_filter',
};

function finishOf(reason) {
  return FINISH[reason] || 'stop';
}

function promptTokens(u) {
  return (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
}

function usageToChat(u) {
  const usage = u || {};
  const prompt = promptTokens(usage);
  const output = usage.output_tokens || 0;
  return {
    prompt_tokens: prompt,
    completion_tokens: output,
    total_tokens: prompt + output,
    prompt_tokens_details: { cached_tokens: usage.cache_read_input_tokens || 0 },
  };
}

function usageToResponses(u) {
  const usage = u || {};
  const prompt = promptTokens(usage);
  const output = usage.output_tokens || 0;
  return {
    input_tokens: prompt,
    input_tokens_details: { cached_tokens: usage.cache_read_input_tokens || 0 },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: prompt + output,
  };
}

function bareId(id) {
  return String(id || 'keyflip').replace(/^msg_/, '');
}

function toolCallOf(b) {
  return { id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input || {}) } };
}

function messageToChat(m, created) {
  const calls = m.content
    .filter(function (b) {
      return b.type === 'tool_use';
    })
    .map(toolCallOf);
  const text = m.content
    .filter(function (b) {
      return b.type === 'text';
    })
    .map(function (b) {
      return b.text;
    })
    .join('');
  const message = { role: 'assistant', content: text || (calls.length ? null : ''), refusal: null };
  if (calls.length) message.tool_calls = calls;
  return {
    id: 'chatcmpl-' + bareId(m.id),
    object: 'chat.completion',
    created: created,
    model: m.model,
    choices: [{ index: 0, message: message, logprobs: null, finish_reason: finishOf(m.stop_reason) }],
    usage: usageToChat(m.usage),
  };
}

function responseShell(id, model, created) {
  return {
    id: 'resp_' + bareId(id),
    object: 'response',
    created_at: created,
    status: 'in_progress',
    error: null,
    incomplete_details: null,
    model: model,
    output: [],
    parallel_tool_calls: true,
    tool_choice: 'auto',
    tools: [],
    usage: null,
  };
}

function textItem(id, n, text, status) {
  const content = text === null ? [] : [{ type: 'output_text', text: text, annotations: [] }];
  return { id: 'msg_' + bareId(id) + '_' + n, type: 'message', status: status, role: 'assistant', content: content };
}
function callItem(id, n, block, args, status) {
  const item = { id: 'fc_' + bareId(id) + '_' + n, type: 'function_call', status: status };
  return Object.assign(item, { call_id: block.id, name: block.name, arguments: args });
}

function finishResponse(shell, items, stop, usage) {
  const cut = finishOf(stop) === 'length' ? 'max_output_tokens' : stop === 'refusal' ? 'content_filter' : null;
  return Object.assign({}, shell, {
    status: cut ? 'incomplete' : 'completed',
    incomplete_details: cut ? { reason: cut } : null,
    output: items,
    usage: usageToResponses(usage),
  });
}

function messageToResponse(m, created) {
  const items = [];
  m.content.forEach(function (b) {
    if (b.type === 'text') items.push(textItem(m.id, items.length, b.text, 'completed'));
    else if (b.type === 'tool_use')
      items.push(callItem(m.id, items.length, b, JSON.stringify(b.input || {}), 'completed'));
  });
  return finishResponse(responseShell(m.id, m.model, created), items, m.stop_reason, m.usage);
}

// Anthropic events in, text of the client's own stream out.
function createChatWriter(opts) {
  let base = null;
  let calls = -1;
  let bare = false; // a tool call that has had no arguments yet
  let usage = {};
  function chunk(delta, finish) {
    const c = Object.assign({}, base, { choices: [{ index: 0, delta: delta, logprobs: null, finish_reason: finish }] });
    if (opts.includeUsage) c.usage = null;
    return 'data: ' + JSON.stringify(c) + '\n\n';
  }
  return function (e) {
    if (e.type === 'message_start') {
      const m = e.message;
      usage = Object.assign({}, m.usage);
      base = { id: 'chatcmpl-' + bareId(m.id), object: 'chat.completion.chunk', created: opts.created, model: m.model };
      return chunk({ role: 'assistant', content: '' }, null);
    }
    if (e.type === 'content_block_start' && e.content_block.type === 'tool_use') {
      calls++;
      bare = true;
      const fn = { name: e.content_block.name, arguments: '' };
      return chunk({ tool_calls: [{ index: calls, id: e.content_block.id, type: 'function', function: fn }] }, null);
    }
    if (e.type === 'content_block_delta') {
      if (e.delta.type === 'text_delta') return chunk({ content: e.delta.text }, null);
      if (e.delta.type === 'input_json_delta' && e.delta.partial_json) {
        bare = false;
        return chunk({ tool_calls: [{ index: calls, function: { arguments: e.delta.partial_json } }] }, null);
      }
      return '';
    }
    if (e.type === 'content_block_stop' && bare) {
      bare = false; // no arguments are {} to an OpenAI client, which parses the text it collected
      return chunk({ tool_calls: [{ index: calls, function: { arguments: '{}' } }] }, null);
    }
    if (e.type === 'message_delta') {
      Object.assign(usage, e.usage);
      return chunk({}, finishOf(e.delta && e.delta.stop_reason));
    }
    if (e.type === 'message_stop') {
      const tail = opts.includeUsage
        ? 'data: ' + JSON.stringify(Object.assign({}, base, { choices: [], usage: usageToChat(usage) })) + '\n\n'
        : '';
      return tail + 'data: [DONE]\n\n';
    }
    if (e.type === 'error') return 'data: ' + JSON.stringify(openaiError(500, e.error)) + '\n\n';
    return '';
  };
}

function createResponsesWriter(opts) {
  let shell = null;
  let id = null;
  let usage = {};
  let stop = null;
  let seq = 0;
  let open = null; // { block, text }
  const items = [];
  function say(type, fields) {
    const e = Object.assign({ type: type, sequence_number: seq++ }, fields);
    return 'event: ' + type + '\ndata: ' + JSON.stringify(e) + '\n\n';
  }
  function at(extra) {
    return Object.assign({ output_index: items.length }, extra);
  }
  function itemId() {
    return open.block.type === 'text'
      ? textItem(id, items.length, null, '').id
      : callItem(id, items.length, open.block, '', '').id;
  }
  function begin(block) {
    open = { block: block, text: '' };
    if (block.type === 'text')
      return (
        say('response.output_item.added', at({ item: textItem(id, items.length, null, 'in_progress') })) +
        say(
          'response.content_part.added',
          at({ item_id: itemId(), content_index: 0, part: { type: 'output_text', text: '', annotations: [] } }),
        )
      );
    return say('response.output_item.added', at({ item: callItem(id, items.length, block, '', 'in_progress') }));
  }
  function finish() {
    const text = open.text;
    let out;
    let item;
    if (open.block.type === 'text') {
      const part = { type: 'output_text', text: text, annotations: [] };
      item = textItem(id, items.length, text, 'completed');
      out =
        say('response.output_text.done', at({ item_id: item.id, content_index: 0, text: text })) +
        say('response.content_part.done', at({ item_id: item.id, content_index: 0, part: part }));
    } else {
      item = callItem(id, items.length, open.block, text || '{}', 'completed');
      out = say('response.function_call_arguments.done', at({ item_id: item.id, arguments: item.arguments }));
    }
    out += say('response.output_item.done', at({ item: item }));
    items.push(item);
    open = null;
    return out;
  }
  return function (e) {
    if (e.type === 'message_start') {
      id = e.message.id;
      usage = Object.assign({}, e.message.usage);
      shell = responseShell(id, e.message.model, opts.created);
      return say('response.created', { response: shell }) + say('response.in_progress', { response: shell });
    }
    if (e.type === 'content_block_start') {
      const t = e.content_block.type;
      return t === 'text' || t === 'tool_use' ? begin(e.content_block) : '';
    }
    if (e.type === 'content_block_delta' && open) {
      if (e.delta.type === 'text_delta') {
        open.text += e.delta.text;
        return say('response.output_text.delta', at({ item_id: itemId(), content_index: 0, delta: e.delta.text }));
      }
      if (e.delta.type === 'input_json_delta' && e.delta.partial_json) {
        open.text += e.delta.partial_json;
        return say('response.function_call_arguments.delta', at({ item_id: itemId(), delta: e.delta.partial_json }));
      }
      return '';
    }
    if (e.type === 'content_block_stop') return open ? finish() : '';
    if (e.type === 'message_delta') {
      Object.assign(usage, e.usage);
      stop = e.delta && e.delta.stop_reason;
      return '';
    }
    if (e.type === 'message_stop') {
      const done = finishResponse(shell, items, stop, usage);
      return say('response.' + done.status, { response: done });
    }
    if (e.type === 'error') {
      const failed = Object.assign({}, shell || responseShell(null, null, opts.created), {
        status: 'failed',
        error: { code: 'server_error', message: e.error.message },
      });
      return say('response.failed', { response: failed });
    }
    return '';
  };
}

function writeEvent(e) {
  return 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n';
}

// ---- messages and events --------------------------------------------------------------------------------

// A finished message as the event stream that would have built it.
function messageToEvents(m) {
  const start = Object.assign({}, m, { content: [], stop_reason: null, stop_sequence: null });
  start.usage = Object.assign({}, m.usage, { output_tokens: 0 });
  const events = [{ type: 'message_start', message: start }];
  m.content.forEach(function (b, i) {
    let block = b;
    let delta = null;
    if (b.type === 'text') {
      block = Object.assign({}, b, { text: '' });
      delta = { type: 'text_delta', text: b.text };
    } else if (b.type === 'tool_use') {
      block = Object.assign({}, b, { input: {} });
      delta = { type: 'input_json_delta', partial_json: JSON.stringify(b.input || {}) };
    }
    events.push({ type: 'content_block_start', index: i, content_block: block });
    if (delta) events.push({ type: 'content_block_delta', index: i, delta: delta });
    events.push({ type: 'content_block_stop', index: i });
  });
  events.push({
    type: 'message_delta',
    delta: { stop_reason: m.stop_reason, stop_sequence: m.stop_sequence || null },
    usage: m.usage,
  });
  events.push({ type: 'message_stop' });
  return events;
}

// The other way: feed it events, then message() is the finished message, or null when the stream broke off,
// reported an error or held a block this cannot rebuild exactly (thinking, citations).
function createAccumulator() {
  let msg = null;
  let done = false;
  let exact = true;
  let failure = null;
  const json = [];
  return {
    push: function (e) {
      if (!isObj(e)) return;
      if (e.type === 'message_start') msg = Object.assign({}, e.message, { content: [] });
      else if (e.type === 'error') failure = (e.error && e.error.message) || 'the provider reported an error';
      else if (!msg) return;
      else if (e.type === 'content_block_start') {
        msg.content[e.index] = Object.assign({}, e.content_block);
        json[e.index] = '';
        if (e.content_block.type !== 'text' && e.content_block.type !== 'tool_use') exact = false;
      } else if (e.type === 'content_block_delta') {
        const b = msg.content[e.index];
        if (b && e.delta.type === 'text_delta') b.text += e.delta.text;
        else if (b && e.delta.type === 'input_json_delta') json[e.index] += e.delta.partial_json;
        else exact = false;
      } else if (e.type === 'content_block_stop') {
        const b = msg.content[e.index];
        if (b && b.type === 'tool_use' && json[e.index]) b.input = parseArguments(json[e.index]);
      } else if (e.type === 'message_delta') {
        Object.assign(msg, e.delta);
        msg.usage = Object.assign({}, msg.usage, e.usage);
      } else if (e.type === 'message_stop') done = true;
    },
    message: function () {
      return done && !failure ? msg : null;
    },
    exact: function () {
      return exact;
    },
    failure: function () {
      return failure;
    },
  };
}

// ---- errors ---------------------------------------------------------------------------------------------

const ERROR_TYPES = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  402: 'billing_error',
  403: 'permission_error',
  404: 'not_found_error',
  413: 'request_too_large',
  429: 'rate_limit_error',
  529: 'overloaded_error',
};

function openaiError(status, error) {
  const e = isObj(error) ? error : {};
  const type = String(e.type || ERROR_TYPES[status] || 'server_error');
  return { error: { message: String(e.message || 'request failed'), type: type, param: null, code: e.code || null } };
}

// An upstream's error body in the client's own shape. A body that is no API error (a gateway's HTML page) is
// summed up by its status.
function errorFor(client, status, body) {
  let e = null;
  try {
    const j = JSON.parse(String(body));
    e = isObj(j.error) ? j.error : typeof j.error === 'string' ? { message: j.error } : j.message ? j : null;
  } catch {
    /* not JSON */
  }
  if (!e || !e.message) e = { message: 'the provider answered with status ' + status };
  if (client) return openaiError(status, e);
  return { type: 'error', error: { type: ERROR_TYPES[status] || 'api_error', message: String(e.message) } };
}

// ---- the whole way back ---------------------------------------------------------------------------------

// createAnswer({ from: 'anthropic' | 'openai', client: 'chat' | 'responses' | null, inStream, outStream,
//   includeUsage, created, onMessage }) -> { push(chunk) -> text, end() -> text, failed() }
// Reads an upstream answer, whole or streamed, and writes it as the client asked for it, whole or streamed:
// a server that ignores `stream` still serves a client that wants one. onMessage(message, exact) is called
// once with the finished answer in Anthropic's format, when there is one.
function createAnswer(opts) {
  let out = '';
  const whole = createAccumulator();
  const chunks = [];
  let write = writeEvent;
  if (opts.client === 'chat') write = createChatWriter(opts);
  else if (opts.client === 'responses') write = createResponsesWriter(opts);
  let over = false; // the client's stream has had its last event
  function emit(e) {
    if (over) return;
    whole.push(e);
    if (opts.outStream) out += write(e);
    if (e.type === 'error' || e.type === 'message_stop') over = true;
  }
  const chat = opts.from === 'openai' ? createChatEvents(emit) : null;
  const reader = createReader(function (ev) {
    if (chat) chat.push(ev.data);
    else if (isObj(ev.data)) emit(ev.data);
  });
  function take() {
    const s = out;
    out = '';
    return s;
  }
  let broken = false;
  function finished(m) {
    broken = !m;
    if (m && opts.onMessage) opts.onMessage(m, whole.exact());
    if (opts.outStream) return take();
    if (!m)
      return JSON.stringify(
        errorFor(
          opts.client,
          502,
          JSON.stringify({ message: whole.failure() || 'the provider ended its answer early' }),
        ),
      );
    if (opts.client === 'chat') return JSON.stringify(messageToChat(m, opts.created));
    if (opts.client === 'responses') return JSON.stringify(messageToResponse(m, opts.created));
    return JSON.stringify(m);
  }
  return {
    push: function (chunk) {
      if (!opts.inStream) {
        chunks.push(chunk);
        return '';
      }
      try {
        reader.push(chunk);
      } catch (e) {
        emit(errorEvent(e.message));
      }
      return take();
    },
    end: function () {
      if (opts.inStream) {
        try {
          reader.end();
          if (chat) chat.end();
        } catch (e) {
          emit(errorEvent(e.message));
        }
        if (!over) emit(errorEvent('the provider ended its answer early'));
        return finished(whole.message());
      }
      try {
        const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const m = chat ? chatToMessage(j) : j;
        if (!Array.isArray(m.content)) throw new Error('the provider answered without a message');
        messageToEvents(m).forEach(emit);
        return finished(m);
      } catch {
        emit(errorEvent('the provider gave an answer that cannot be read'));
        return finished(null);
      }
    },
    failed: function () {
      return broken;
    },
  };
}

export {
  Unsupported,
  plainPath,
  protocolOf,
  requestToAnthropic,
  requestToChat,
  messageToEvents,
  createAccumulator,
  createAnswer,
  errorFor,
  openaiError,
};
