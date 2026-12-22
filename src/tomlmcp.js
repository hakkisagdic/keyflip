// The [mcp_servers.<name>] tables of Codex's config.toml: read them, and add, change or delete ONE of them
// while every other byte of the file (comments, order, spacing, other tables) stays as it is. This is not a
// general TOML writer: the file is split into statements with their offsets, and only the spans that belong
// to the named server are replaced. A layout it cannot edit that way (servers written inline, a file that is
// not valid TOML) is refused with the reason; nothing is guessed.
import { isDeepStrictEqual } from 'util';

const BARE_KEY = /^[A-Za-z0-9_-]+$/;
// The keys keyflip owns in a server table, per transport. The rest (timeouts, tool lists, cwd, comments) is
// the user's and stays; when the transport changes, the other transport's own keys go too, because Codex
// refuses a table that has both.
const STDIO_KEYS = ['command', 'args', 'env'];
const URL_KEYS = ['url', 'http_headers', 'http_headers_helper'];
const STDIO_ONLY = STDIO_KEYS.concat(['env_vars', 'cwd']);
const URL_ONLY = URL_KEYS.concat(['bearer_token_env_var', 'env_http_headers', 'auth', 'scopes', 'oauth_resource']);

function shapeError(message) {
  const e = new Error(message);
  // @ts-ignore
  e.code = 'E_TOML_SHAPE';
  return e;
}

// ---- reading ---------------------------------------------------------------------------------------

function parser(text) {
  let i = 0;
  const bad = function (what) {
    const line = text.slice(0, i).split('\n').length;
    return shapeError('not valid TOML at line ' + line + ' (' + what + ')');
  };
  const blanks = function () {
    while (text[i] === ' ' || text[i] === '\t') i++;
  };
  const toLineEnd = function () {
    while (i < text.length && text[i] !== '\n') i++;
  };
  // Blanks, newlines and comments: allowed between the parts of an array or a (TOML 1.1) inline table.
  const filler = function () {
    for (;;) {
      blanks();
      if (text[i] === '#') toLineEnd();
      else if (text[i] === '\n' || text[i] === '\r') i++;
      else return;
    }
  };

  function basicEscape() {
    const c = text[i + 1];
    const simple = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\' };
    if (Object.prototype.hasOwnProperty.call(simple, c)) {
      i += 2;
      return simple[c];
    }
    const len = { x: 2, u: 4, U: 8 }[c];
    const hex = len ? text.slice(i + 2, i + 2 + len) : '';
    if (!len || hex.length !== len || !/^[0-9A-Fa-f]+$/.test(hex) || parseInt(hex, 16) > 0x10ffff)
      throw bad('unknown escape in a string');
    i += 2 + len;
    return String.fromCodePoint(parseInt(hex, 16));
  }

  function string() {
    const q = text[i];
    const basic = q === '"';
    let out = '';
    if (text.slice(i, i + 3) === q + q + q) {
      i += 3;
      if (text[i] === '\r' && text[i + 1] === '\n') i++;
      if (text[i] === '\n') i++; // a newline right after the opening quotes is not part of the value
      for (;;) {
        if (i >= text.length) throw bad('a multi-line string is not closed');
        if (text.slice(i, i + 3) === q + q + q) {
          i += 3;
          // Up to two quotes may stand right before the closing three.
          while (text[i] === q) {
            out += q;
            i++;
          }
          return out;
        }
        if (basic && text[i] === '\\') {
          const fold = /^\\[ \t]*\r?\n[ \t\r\n]*/.exec(text.slice(i));
          if (fold) i += fold[0].length;
          else out += basicEscape();
        } else out += text[i++];
      }
    }
    i++;
    for (;;) {
      if (i >= text.length || text[i] === '\n') throw bad('a string is not closed');
      if (text[i] === q) {
        i++;
        return out;
      }
      if (basic && text[i] === '\\') out += basicEscape();
      else out += text[i++];
    }
  }

  function key() {
    const path = [];
    for (;;) {
      blanks();
      if (text[i] === '"' || text[i] === "'") path.push(string());
      else {
        const m = /^[A-Za-z0-9_-]+/.exec(text.slice(i, i + 256));
        if (!m) throw bad('a key was expected');
        path.push(m[0]);
        i += m[0].length;
      }
      blanks();
      if (text[i] !== '.') return path;
      i++;
    }
  }

  function value() {
    const c = text[i];
    if (c === '"' || c === "'") return string();
    if (c === '[') {
      const arr = [];
      i++;
      for (;;) {
        filler();
        if (text[i] === ']') {
          i++;
          return arr;
        }
        if (i >= text.length) throw bad('an array is not closed');
        arr.push(value());
        filler();
        if (text[i] === ',') i++;
        else if (text[i] !== ']') throw bad('a comma or ] was expected');
      }
    }
    if (c === '{') {
      const obj = Object.create(null);
      i++;
      for (;;) {
        filler();
        if (text[i] === '}') {
          i++;
          return Object.assign({}, obj);
        }
        if (i >= text.length) throw bad('an inline table is not closed');
        assign(obj, pair());
        filler();
        if (text[i] === ',') i++;
        else if (text[i] !== '}') throw bad('a comma or } was expected');
      }
    }
    const from = i;
    while (i < text.length && ',]}#\n\r'.indexOf(text[i]) === -1) i++;
    const raw = text.slice(from, i).trim();
    i = from + text.slice(from, i).trimEnd().length;
    if (raw === 'true' || raw === 'false') return raw === 'true';
    if (/^[+-]?(\d[\d_]*)(\.[\d_]+)?([eE][+-]?\d+)?$/.test(raw)) return Number(raw.replace(/_/g, ''));
    if (!/^[0-9+-]|^(inf|nan)$/.test(raw)) throw bad('a value was expected');
    return raw; // dates, hex numbers, inf: nothing here needs their value
  }

  function pair() {
    const k = key();
    if (text[i] !== '=') throw bad('= was expected');
    i++;
    blanks();
    return { key: k, value: value() };
  }

  function statements() {
    const out = [];
    if (text.charCodeAt(0) === 0xfeff) i++;
    while (i < text.length) {
      const start = i;
      blanks();
      if (text[i] === '\r') i++;
      if (i >= text.length) break;
      if (text[i] === '\n') {
        i++;
        continue;
      }
      if (text[i] === '#') {
        toLineEnd();
        i++;
        continue;
      }
      let st;
      if (text[i] === '[') {
        const array = text[i + 1] === '[';
        i += array ? 2 : 1;
        st = { header: key(), array: array };
        if (text.slice(i, i + (array ? 2 : 1)) !== (array ? ']]' : ']')) throw bad('] was expected');
        i += array ? 2 : 1;
      } else st = pair();
      blanks();
      if (text[i] === '#') toLineEnd();
      if (text[i] === '\r') i++;
      if (i < text.length && text[i] !== '\n') throw bad('unexpected text after a value');
      i = Math.min(text.length, i + 1);
      st.start = start;
      st.end = i;
      out.push(st);
    }
    return out;
  }
  return { statements: statements };
}

// obj[a][b][c] = value for the dotted key a.b.c.
function assign(obj, p) {
  let o = obj;
  for (let k = 0; k < p.key.length - 1; k++) {
    if (!Object.prototype.hasOwnProperty.call(o, p.key[k]) || !o[p.key[k]] || typeof o[p.key[k]] !== 'object')
      o[p.key[k]] = Object.create(null);
    o = o[p.key[k]];
  }
  o[p.key[p.key.length - 1]] = p.value;
}

function plain(v) {
  if (Array.isArray(v)) return v.map(plain);
  if (!v || typeof v !== 'object') return v;
  const out = {};
  Object.keys(v).forEach(function (k) {
    Object.defineProperty(out, k, { value: plain(v[k]), enumerable: true, writable: true, configurable: true });
  });
  return out;
}

// The file as tables: [{ path, start, end, items }], the root table (path []) first.
// `end` is the end of the table's last statement, so a comment that follows it belongs to what comes next.
function tables(text) {
  const out = [{ path: [], array: false, start: 0, headerEnd: 0, end: 0, items: [] }];
  parser(text)
    .statements()
    .forEach(function (st) {
      if (st.header)
        out.push({ path: st.header, array: st.array, start: st.start, headerEnd: st.end, end: st.end, items: [] });
      else {
        const t = out[out.length - 1];
        t.items.push(st);
        t.end = st.end;
      }
    });
  return out;
}

function isServerTable(t, name) {
  return !t.array && t.path[0] === 'mcp_servers' && t.path.length >= 2 && (name === undefined || t.path[1] === name);
}

// Every server the file defines, whichever way it is written: { name: { command, args, env, url, … } }.
function readServers(text) {
  const root = Object.create(null);
  tables(text).forEach(function (t) {
    t.items.forEach(function (it) {
      const full = t.path.concat(it.key);
      if (full[0] === 'mcp_servers' && !t.array) assign(root, { key: full, value: it.value });
    });
    if (isServerTable(t) && !t.items.length) {
      const seen = root.mcp_servers && root.mcp_servers[t.path[1]];
      if (!seen) assign(root, { key: ['mcp_servers', t.path[1]], value: Object.create(null) });
    }
  });
  const servers = plain(root.mcp_servers || {});
  return servers && typeof servers === 'object' && !Array.isArray(servers) ? servers : {};
}

// ---- writing ---------------------------------------------------------------------------------------

function tomlString(s) {
  // A JSON string is a TOML basic string except for DEL, which TOML wants escaped.
  return JSON.stringify(String(s)).replace(/\x7f/g, '\\u007f');
}
function tomlKey(k) {
  return BARE_KEY.test(k) ? k : tomlString(k);
}
function tomlValue(v) {
  if (Array.isArray(v)) return '[' + v.map(tomlValue).join(', ') + ']';
  if (v && typeof v === 'object') {
    const ks = Object.keys(v);
    if (!ks.length) return '{}';
    return '{ ' + ks.map((k) => tomlKey(k) + ' = ' + tomlValue(v[k])).join(', ') + ' }';
  }
  return typeof v === 'boolean' || typeof v === 'number' ? String(v) : tomlString(v);
}

function eolOf(text) {
  return /\r\n/.test(text) ? '\r\n' : '\n';
}

// The server is written in a way that has no table of its own to edit.
function refuseInline(all, name) {
  all.forEach(function (t) {
    t.items.forEach(function (it) {
      const full = t.path.concat(it.key);
      if (full[0] !== 'mcp_servers') return;
      const wholeTable = t.path.length === 0; // mcp_servers = {…} or mcp_servers.x.y = … at the top
      if (wholeTable || (t.path.length === 1 && full[1] === name))
        throw shapeError(
          'mcp_servers' +
            (wholeTable ? '' : '.' + name) +
            ' is written inline; keyflip edits only [mcp_servers.<name>] tables',
        );
    });
  });
}

function cut(text, spans) {
  let out = text;
  spans
    .slice()
    .sort((a, b) => b.start - a.start)
    .forEach(function (s) {
      out = out.slice(0, s.start) + (s.text || '') + out.slice(s.end);
    });
  return out;
}

/**
 * Add the server, or bring its table to `entry` ({command, args, env} or {url, http_headers, …}).
 * A server whose values already match is left exactly as the user wrote it.
 */
function upsert(text, name, entry) {
  const all = tables(text);
  refuseInline(all, name);
  const isUrl = !!entry.url;
  const owned = isUrl ? URL_KEYS : STDIO_KEYS;
  const drop = owned.concat(isUrl ? STDIO_ONLY : URL_ONLY);
  const want = {};
  owned.forEach(function (k) {
    const v = entry[k];
    const empty = v === undefined || v === null || (typeof v === 'object' && !Object.keys(v).length);
    if (!empty) want[k] = v;
  });
  const cur = readServers(text)[name];
  if (cur) {
    const have = {};
    drop.forEach(function (k) {
      const v = cur[k];
      if (v !== undefined && !(typeof v === 'object' && !Object.keys(v).length)) have[k] = v;
    });
    if (cur.enabled !== false && isDeepStrictEqual(have, want)) return text;
  }
  const eol = eolOf(text);
  const lines = Object.keys(want)
    .map((k) => k + ' = ' + tomlValue(want[k]) + eol)
    .join('');
  const main = all.filter((t) => isServerTable(t, name) && t.path.length === 2)[0];
  if (!main) {
    const lead = !text || text.endsWith('\n') ? '' : eol;
    return text + lead + (text ? eol : '') + '[mcp_servers.' + tomlKey(name) + ']' + eol + lines;
  }
  const spans = [];
  all.forEach(function (t) {
    if (isServerTable(t, name) && t.path.length > 2 && drop.indexOf(t.path[2]) !== -1)
      spans.push({ start: t.start, end: t.end });
  });
  main.items.forEach(function (it) {
    if (drop.indexOf(it.key[0]) !== -1 || (it.key[0] === 'enabled' && it.value === false))
      spans.push({ start: it.start, end: it.end });
  });
  const headerClosed = text[main.headerEnd - 1] === '\n';
  spans.push({ start: main.headerEnd, end: main.headerEnd, text: (headerClosed ? '' : eol) + lines });
  return cut(text, spans);
}

/** Delete the server's tables. A blank line keyflip put before an appended table goes with it. */
function remove(text, name) {
  const all = tables(text);
  if (!Object.prototype.hasOwnProperty.call(readServers(text), name)) return text;
  refuseInline(all, name);
  const spans = all
    .filter((t) => isServerTable(t, name))
    .map(function (t) {
      const after = text.slice(t.end);
      const before = /(^|\n)(\r?\n)$/.exec(text.slice(0, t.start));
      const start = before && (after === '' || /^\r?\n/.test(after)) ? t.start - before[2].length : t.start;
      return { start: start, end: t.end };
    });
  return cut(text, spans);
}

export { readServers, upsert, remove, tomlValue, tomlKey, BARE_KEY };
