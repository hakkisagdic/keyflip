// Edit one member of a JSON or JSONC document in place: opencode.jsonc carries the user's comments and
// trailing commas, so parsing and writing it back would throw them away. The text is read into nodes with
// offsets, and only the span of the named member changes; every other byte stays.
import { isDeepStrictEqual } from 'util';

function parse(text) {
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const bad = function (what) {
    return new Error('not valid JSON at line ' + text.slice(0, i).split('\n').length + ' (' + what + ')');
  };
  const skip = function () {
    for (;;) {
      if (i < text.length && ' \t\r\n'.indexOf(text[i]) !== -1) i++;
      else if (text.startsWith('//', i)) {
        while (i < text.length && text[i] !== '\n') i++;
      } else if (text.startsWith('/*', i)) {
        const e = text.indexOf('*/', i + 2);
        if (e === -1) throw bad('a comment is not closed');
        i = e + 2;
      } else return;
    }
  };
  const string = function () {
    const m = /^"(?:[^"\\\n]|\\.)*"/.exec(text.slice(i));
    if (!m) throw bad('a string was expected');
    let s;
    try {
      s = JSON.parse(m[0]);
    } catch {
      throw bad('a string is not valid');
    }
    i += m[0].length;
    return s;
  };
  // Members of {…} or items of […]: `each` reads one; a trailing comma is allowed, as in JSONC.
  const list = function (close, each) {
    i++;
    for (;;) {
      skip();
      if (text[i] === close) {
        i++;
        return;
      }
      const item = each();
      skip();
      if (text[i] === ',') {
        if (item) item.comma = i;
        i++;
      } else if (text[i] !== close) throw bad('a comma or ' + close + ' was expected');
    }
  };
  function node() {
    skip();
    const n = { start: i, end: i, value: undefined, members: null };
    if (text[i] === '{') {
      n.members = [];
      n.value = {};
      list('}', function () {
        const m = { start: i, key: string(), node: null, comma: -1 };
        skip();
        if (text[i] !== ':') throw bad(': was expected');
        i++;
        m.node = node();
        Object.defineProperty(n.value, m.key, {
          value: m.node.value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        n.members.push(m);
        return m;
      });
    } else if (text[i] === '[') {
      n.value = [];
      list(']', function () {
        n.value.push(node().value);
        return null;
      });
    } else if (text[i] === '"') n.value = string();
    else {
      const m = /^[^\s,\]}/]+/.exec(text.slice(i, i + 64));
      try {
        n.value = JSON.parse(m ? m[0] : '');
      } catch {
        throw bad('a value was expected');
      }
      i += m[0].length;
    }
    n.end = i;
    return n;
  }
  const root = node();
  skip();
  if (i < text.length) throw bad('unexpected text at the end');
  return root;
}

function eolOf(text) {
  return /\r\n/.test(text) ? '\r\n' : '\n';
}
// The whitespace a line starts with, for the line that holds offset `at`.
function indentAt(text, at) {
  const from = text.lastIndexOf('\n', at - 1) + 1;
  return /^[ \t]*/.exec(text.slice(from, at))[0];
}
// One level of indentation as this file does it: the root's first member, else two spaces.
function unitOf(text, root) {
  const m = root.members && root.members[0];
  const ind = m && text.slice(0, m.start).indexOf('\n') !== -1 ? indentAt(text, m.start) : '';
  return ind || '  ';
}
function render(value, unit, indent, eol) {
  return JSON.stringify(value, null, unit).replace(/\n/g, eol + indent);
}

function insertMember(text, root, obj, key, value) {
  const eol = eolOf(text);
  const unit = unitOf(text, root);
  const last = obj.members[obj.members.length - 1];
  const base = indentAt(text, obj.start);
  const body = text.slice(obj.start + 1, obj.end - 1);
  if (last && body.indexOf('\n') === -1) {
    // {"a": 1} on one line stays on one line.
    const at = last.comma !== -1 ? last.comma + 1 : last.node.end;
    const add = (last.comma !== -1 ? ' ' : ', ') + JSON.stringify(key) + ': ' + JSON.stringify(value);
    return text.slice(0, at) + add + (last.comma !== -1 ? ',' : '') + text.slice(at);
  }
  const ind = last ? indentAt(text, last.start) : base + unit;
  const line = ind + JSON.stringify(key) + ': ' + render(value, unit, ind, eol);
  if (!last) {
    if (body.trim() === '') return text.slice(0, obj.start + 1) + eol + line + eol + base + text.slice(obj.end - 1);
    // Only comments inside: they stay above the new member.
    const at = obj.start + 1 + body.trimEnd().length;
    return text.slice(0, at) + eol + line + eol + base + text.slice(obj.end - 1);
  }
  // The new line goes after a comment that stands on the last member's own line, so the comment stays with it.
  const from = last.comma !== -1 ? last.comma + 1 : last.node.end;
  const tail = /^(?:[ \t]|\/\*(?:(?!\*\/)[^\n])*\*\/)*(?:\/\/[^\r\n]*)?/.exec(text.slice(from))[0].trimEnd();
  const at = from + tail.length;
  return (
    text.slice(0, last.node.end) +
    (last.comma !== -1 ? '' : ',') +
    text.slice(last.node.end, at) +
    eol +
    line +
    (last.comma !== -1 ? ',' : '') +
    text.slice(at)
  );
}

/** Set bucket[key] = value in the document (bucket: a top-level member, made when missing). */
function setMember(text, bucket, key, value) {
  const doc = text.trim() === '' ? '{}\n' : text;
  const root = parse(doc);
  if (!root.members) throw new Error('must contain a JSON object');
  const b = root.members.filter((m) => m.key === bucket).pop();
  if (!b) return insertMember(doc, root, root, bucket, { [key]: value });
  if (!b.node.members) throw new Error('"' + bucket + '" is not a JSON object');
  const m = b.node.members.filter((x) => x.key === key).pop();
  if (!m) return insertMember(doc, root, b.node, key, value);
  if (isDeepStrictEqual(m.node.value, value)) return text;
  const ind = indentAt(doc, m.start);
  return doc.slice(0, m.node.start) + render(value, unitOf(doc, root), ind, eolOf(doc)) + doc.slice(m.node.end);
}

/** Delete bucket[key]; the text comes back unchanged when it is not there. */
function removeMember(text, bucket, key) {
  if (text.trim() === '') return text;
  const root = parse(text);
  const b = root.members && root.members.filter((m) => m.key === bucket).pop();
  const members = b && b.node.members;
  const at = members ? members.map((m) => m.key).lastIndexOf(key) : -1;
  if (at === -1) return text;
  const m = members[at];
  // From the end of the line above (when the member starts its own line) to the member's end or its comma.
  const lead = /\r?\n[ \t]*$/.exec(text.slice(0, m.start));
  const start = lead ? m.start - lead[0].length : m.start;
  let out = text.slice(0, start) + text.slice(m.comma !== -1 ? m.comma + 1 : m.node.end);
  const prev = members[at - 1];
  // The member above is the last one now: its comma goes, unless this file writes trailing commas anyway.
  if (m.comma === -1 && prev) out = out.slice(0, prev.comma) + out.slice(prev.comma + 1);
  if (members.length === 1 && text.slice(b.node.start + 1, start).trim() === '') {
    const close = out.length - (text.length - b.node.end) - 1;
    if (out.slice(start, close).trim() === '') out = out.slice(0, b.node.start + 1) + out.slice(close);
  }
  return removeMember(out, bucket, key);
}

function read(text) {
  return text.trim() === '' ? {} : parse(text).value;
}

export { read, setMember, removeMember };
