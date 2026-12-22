// The parts of `keyflip mcpreg` that came with FAB-1904: named sets (`mcpreg set …`), servers reached by URL
// (`add --url`), a surfaces-only change (`add <name> --surfaces …` with no command) and Claude Code's project
// scopes (`enable|disable --local|--project`). The older forms stay in cli.js. io: { JSON_MODE, jsonOut, print,
// fail, style }.
import * as mcpreg from '../mcpreg.js';
import * as mcpset from '../mcpset.js';
import * as mcprun from '../mcprun.js';

const SET_USAGE = 'usage: keyflip mcpreg set <set> <server...>   |   set list | set show <set> | set remove <set>';
const URL_USAGE =
  'usage: keyflip mcpreg add <name> --url <http(s) url> [--transport http|sse] [--headers-helper <command>] [--surfaces <id[,id...]|all>]';
const SCOPE_USAGE =
  'usage: keyflip mcpreg enable|disable <name> --local|--project [--dir <project folder>] [--public-args]';

function usage(io, text) {
  io.fail(text);
  process.exitCode = 2;
}

function has(args, flag) {
  return args.some((a) => a === flag || a.indexOf(flag + '=') === 0);
}

function handles(sub, args) {
  if (sub === 'set') return true;
  if (sub === 'add') return args.indexOf('--') === -1 && (has(args, '--url') || has(args, '--surfaces'));
  if (sub === 'enable' || sub === 'disable') return has(args, '--local') || has(args, '--project');
  return false;
}

// --flag v and --flag=v for `valued`, plain --flag for `bools`; anything else that starts with - is an error.
function parse(args, valued, bools) {
  const out = { flags: {}, pos: [], bad: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a[0] !== '-') {
      out.pos.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const k = eq === -1 ? a : a.slice(0, eq);
    if (bools.indexOf(a) !== -1) out.flags[a] = true;
    else if (valued.indexOf(k) !== -1) {
      const v = eq === -1 ? args[++i] : a.slice(eq + 1);
      if (!v || (eq === -1 && v[0] === '-')) out.bad = true;
      else out.flags[k] = v;
    } else out.bad = true;
  }
  return out;
}

function cmdSet(ctx, args, io) {
  const word = args[0] || 'list';
  if (args.some((a) => a[0] === '-')) return usage(io, SET_USAGE);
  if (word === 'list' || word === 'ls') {
    const sets = mcpset.list(ctx);
    if (io.JSON_MODE) return io.jsonOut({ sets: sets });
    if (!sets.length) io.print('No MCP sets (define one: keyflip mcpreg set <set> <server...>).');
    sets.forEach((s) => io.print('  ' + s.name + '   ' + s.servers.join(', ') + missingNote(s, io)));
    return;
  }
  if (word === 'show') {
    if (args.length !== 2) return usage(io, SET_USAGE);
    const s = mcpset.list(ctx).filter((x) => x.name === args[1])[0];
    if (!s) return io.fail("no such MCP set: '" + args[1] + "'");
    if (io.JSON_MODE) return io.jsonOut(Object.assign({}, s, { agents: mcprun.agents() }));
    io.print(s.name + ':' + missingNote(s, io));
    const rows = mcpreg.listPublic(ctx, []);
    s.servers.forEach(function (n) {
      const r = rows.filter((x) => x.name === n)[0];
      io.print('  ' + n + (r ? '   ' + (r.url ? r.type + ' ' + r.url : r.command) : '   not registered'));
    });
    io.print('A run can take it with:');
    mcprun.agents().forEach(function (a) {
      io.print(a.supported ? '  ' + io.style.ok('●') + ' ' + a.id : io.style.dim('  ○ ' + a.id + '   ' + a.reason));
    });
    return;
  }
  if (word === 'remove' || word === 'rm') {
    if (args.length !== 2) return usage(io, SET_USAGE);
    if (!mcpset.remove(ctx, args[1])) return io.fail("no such MCP set: '" + args[1] + "'");
    if (io.JSON_MODE) return io.jsonOut({ removed: args[1] });
    io.print('🗑  removed MCP set: ' + args[1] + ' (its servers stay registered)');
    return;
  }
  if (args.length < 2) return usage(io, SET_USAGE);
  let s;
  try {
    s = mcpset.define(ctx, word, args.slice(1));
  } catch (e) {
    return io.fail(e.message);
  }
  if (io.JSON_MODE) return io.jsonOut(s);
  io.print(io.style.ok('✅') + " MCP set '" + s.name + "': " + s.servers.join(', '));
  io.print(io.style.dim('  use it: keyflip run --mcp ' + s.name + ' -- <claude args>'));
}

function missingNote(s, io) {
  return s.missing.length ? '  ' + io.style.warn('(not registered: ' + s.missing.join(', ') + ')') : '';
}

function cmdAdd(ctx, args, io) {
  const p = parse(args, ['--url', '--transport', '--headers-helper', '--surfaces'], []);
  const url = p.flags['--url'];
  if (p.bad || p.pos.length !== 1 || (!url && (p.flags['--transport'] || p.flags['--headers-helper'])))
    return usage(io, URL_USAGE);
  const name = p.pos[0];
  if (!url && !Object.prototype.hasOwnProperty.call(mcpreg.readReg(ctx), name))
    return usage(io, "no such MCP server: '" + name + "' — give its command after -- , or --url");
  let entry;
  try {
    entry = mcpreg.add(ctx, name, {
      url: url,
      type: p.flags['--transport'],
      headersHelper: p.flags['--headers-helper'],
      surfaces: p.flags['--surfaces'] === undefined ? undefined : p.flags['--surfaces'].split(',').filter(Boolean),
    });
  } catch (e) {
    return usage(io, e.message);
  }
  const surf = entry.surfaces && entry.surfaces.length ? ' [surfaces: ' + entry.surfaces.join(', ') + ']' : '';
  io.print(
    io.style.ok('✅') +
      (url ? ' registered' : ' updated') +
      " MCP server '" +
      name +
      "'" +
      surf +
      '  (enable it: keyflip mcpreg enable ' +
      name +
      ' --all)',
  );
}

function cmdScoped(ctx, sub, args, io) {
  const p = parse(args, ['--dir'], ['--local', '--project', '--public-args']);
  const both = p.flags['--local'] && p.flags['--project'];
  if (p.bad || both || p.pos.length !== 1 || !(p.flags['--local'] || p.flags['--project']))
    return usage(io, SCOPE_USAGE);
  const scope = p.flags['--local'] ? 'local' : 'project';
  let r;
  try {
    r = mcpreg.setScoped(ctx, p.pos[0], scope, p.flags['--dir'] || process.cwd(), sub === 'enable', {
      publicArgs: !!p.flags['--public-args'],
    });
  } catch (e) {
    io.fail(e.message);
    if (e && e.code === 'E_SURFACE_RESTRICTED') process.exitCode = 3;
    return;
  }
  if (io.JSON_MODE) return io.jsonOut(Object.assign({ name: p.pos[0], scope: scope, enabled: sub === 'enable' }, r));
  io.print('  ' + scope + ': ' + sub + 'd in ' + r.file + (r.project ? ' (project ' + r.project + ')' : ''));
  if (r.envNames.length)
    io.print(
      '  the file is shared, so it names the variables and not their values; set them where Claude Code starts: ' +
        r.envNames.join(', '),
    );
}

function run(ctx, sub, args, io) {
  if (sub === 'set') return cmdSet(ctx, args, io);
  if (sub === 'add') return cmdAdd(ctx, args, io);
  return cmdScoped(ctx, sub, args, io);
}

/** After a server is removed: the sets that still name it would refuse to start. */
function warnSetsWith(ctx, server, io) {
  const names = mcpset
    .list(ctx)
    .filter((s) => s.servers.indexOf(server) !== -1)
    .map((s) => s.name);
  if (names.length) io.print(io.style.warn('  still named in MCP set: ' + names.join(', ')));
}

export { handles, run, warnSetsWith };
