// Named MCP sets (FAB-1904): "this agent gets these servers", by name. A set is a list of server names from
// the registry (mcpreg.js), kept in <configDir>/mcp-sets.json. It holds names only, so it carries no secret and
// a change to a server reaches every set it is in. mcprun.js turns a set into one agent run.
import fs from 'fs';
import path from 'path';
import { writeJsonStable, readJsonForWrite } from './fsutil.js';
import * as profiles from './profiles.js';
import * as mcpreg from './mcpreg.js';

// Words of `keyflip mcpreg set <word>`: a set with one of these names could not be addressed.
const RESERVED = ['list', 'ls', 'show', 'remove', 'rm'];

function setsFile(ctx) {
  return path.join(ctx.configDir, 'mcp-sets.json');
}

function clean(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  Object.keys(raw)
    .sort()
    .forEach(function (n) {
      if (validName(n) && Array.isArray(raw[n])) out[n] = raw[n].filter((s) => profiles.isValidName(s));
    });
  return out;
}

function validName(name) {
  return profiles.isValidName(name) && RESERVED.indexOf(String(name).toLowerCase()) === -1;
}

function readSets(ctx) {
  try {
    return clean(JSON.parse(fs.readFileSync(setsFile(ctx), 'utf8')));
  } catch {
    return {};
  }
}

function get(ctx, name) {
  const sets = readSets(ctx);
  return Object.prototype.hasOwnProperty.call(sets, String(name)) ? sets[String(name)] : null;
}

function list(ctx) {
  const sets = readSets(ctx);
  const reg = mcpreg.readReg(ctx);
  return Object.keys(sets).map(function (n) {
    return { name: n, servers: sets[n], missing: sets[n].filter((s) => !Object.prototype.hasOwnProperty.call(reg, s)) };
  });
}

/** Define (or replace) a set. Every server must be registered: a typo is found here, not when an agent starts. */
function define(ctx, name, servers) {
  if (!validName(name)) throw new Error("invalid MCP set name: '" + name + "'");
  const names = (servers || []).map(String).filter((s, i, all) => all.indexOf(s) === i);
  if (!names.length) throw new Error('an MCP set needs at least one server');
  const reg = mcpreg.readReg(ctx);
  const unknown = names.filter((s) => !Object.prototype.hasOwnProperty.call(reg, s));
  if (unknown.length)
    throw new Error('not in the MCP registry: ' + unknown.join(', ') + ' (keyflip mcpreg add, or mcpreg list)');
  const sets = clean(readJsonForWrite(setsFile(ctx))); // throws when the file is corrupt: never replace it with one set
  sets[name] = names;
  writeJsonStable(setsFile(ctx), sets, 0o600);
  return { name: name, servers: names };
}

function remove(ctx, name) {
  const sets = clean(readJsonForWrite(setsFile(ctx)));
  if (!Object.prototype.hasOwnProperty.call(sets, String(name))) return false;
  delete sets[String(name)];
  writeJsonStable(setsFile(ctx), sets, 0o600);
  return true;
}

/** The set's servers with their definitions: [{ name, def }]. Throws, by name, on anything missing. */
function resolve(ctx, name) {
  const names = get(ctx, name);
  if (!names) {
    const known = Object.keys(readSets(ctx));
    throw new Error(
      "no such MCP set: '" + name + "' (" + (known.length ? 'known: ' + known.join(', ') : 'none defined') + ')',
    );
  }
  const reg = mcpreg.readReg(ctx);
  const gone = names.filter((s) => !Object.prototype.hasOwnProperty.call(reg, s));
  if (gone.length) throw new Error("MCP set '" + name + "' names servers no longer registered: " + gone.join(', '));
  return names.map((s) => ({ name: s, def: reg[s] }));
}

export { define, remove, get, list, resolve, setsFile, RESERVED };
