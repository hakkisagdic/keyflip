// A model id is user-supplied and becomes a MAP KEY, so it must be bounded and
// free of reserved object-property names (prototype-pollution safety). The char
// set covers real ids: claude-opus-4-8, us.anthropic.claude-*, anthropic/x, gpt-4o@2024.
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/;
const RESERVED = ['__proto__', 'prototype', 'constructor'];

function isValidModelId(s) {
  return typeof s === 'string' && s.length >= 1 && s.length <= 200 && MODEL_RE.test(s) && RESERVED.indexOf(s) === -1;
}

export { isValidModelId };
