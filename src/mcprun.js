// Start ONE agent run with a named MCP set (FAB-1904): `keyflip run --mcp <set>`, a runner job with --mcp, and
// `keyflip run-job --mcp`. The agent sees the set's servers and no others, and nothing in its own config changes.
//
//   claude   a temporary config file (0600) passed as --mcp-config with --strict-mcp-config
//   codex    `-c mcp_servers.…` overrides; every other configured server is switched off for the run
//   gemini   --allowed-mcp-server-names: a filter over the servers its settings already hold
//   others   NO_WAY says, per agent, why not; the run is refused with that reason, never started without the set
//
// Env values and headers can be secrets, so they never go into an argument (arguments show in `ps` and in job
// records): Claude's are in the file, Codex's travel in the child's environment and the arguments name the variables.
//
// The file lives in <configDir>/mcp-run/ and its name says who needs it: `<job id>.json` or `p-<pid>-<n>.json`.
// It is deleted when the run ends; after a crash the next run with --mcp deletes every file whose owner is gone.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { atomicWrite } from './fsutil.js';
import { pidAlive } from './pid.js';
import * as mcpreg from './mcpreg.js';
import * as mcpset from './mcpset.js';
import { secretIn } from './mcpsecret.js';
import * as codex from './codex.js';
import * as toml from './tomlmcp.js';

const DIR = 'mcp-run';
const STRAY_MS = 60 * 60 * 1000;

const NO_WAY = {
  kiro:
    'Kiro has no per-run option for MCP servers: it reads ~/.kiro/settings/mcp.json, or a custom agent file ' +
    '(--agent <name>) with its own mcpServers, which keyflip does not write',
  agy: 'Antigravity (agy) has no per-run option for MCP servers: it reads its mcp_config.json, where a server is only on or off',
  opencode:
    'opencode has no command-line option for MCP servers, and its version 2 documentation no longer names the ' +
    'OPENCODE_CONFIG_CONTENT variable that version 1 read',
};
const BINARIES = { claude: 'claude', codex: 'codex', gemini: 'gemini' };
Object.assign(BINARIES, {
  'kiro-cli': 'kiro',
  'kiro-cli-chat': 'kiro',
  kiro: 'kiro',
  agy: 'agy',
  opencode: 'opencode',
});
const RUNS = ['claude', 'codex', 'gemini'];

function refuse(message) {
  const e = new Error(message);
  // @ts-ignore
  e.code = 'MCP_SET_REFUSED';
  return e;
}

/** Which agent a command starts, by its program name; null when it is not one keyflip knows. */
function cliOf(program) {
  const base = String(program || '')
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|ps1)$/, '');
  return Object.prototype.hasOwnProperty.call(BINARIES, base) ? BINARIES[base] : null;
}

/** `--mcp <set>` / `--mcp=<set>` out of an argument list -> { set, rest, error }. */
function takeFlag(args) {
  const rest = [];
  let set = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '--mcp' && args[i].indexOf('--mcp=') !== 0) {
      rest.push(args[i]);
      continue;
    }
    const v = args[i] === '--mcp' ? args[++i] : args[i].slice('--mcp='.length);
    if (!v || v[0] === '-') return { set: null, rest: rest, error: '--mcp needs the name of an MCP set' };
    if (set !== null) return { set: null, rest: rest, error: '--mcp can be given only once' };
    set = v;
  }
  return { set: set, rest: rest, error: null };
}

/**
 * The arguments that make Claude Code use one MCP config file and nothing else. The order matters:
 * --mcp-config takes several values, so a prompt right after the file would be read as a second file.
 */
function claudeArgs(file) {
  return ['--mcp-config', file, '--strict-mcp-config'];
}

function hasFlag(args, flag) {
  const end = args.indexOf('--');
  return (end === -1 ? args : args.slice(0, end)).some((a) => a === flag || a.indexOf(flag + '=') === 0);
}

function allowedOn(server, surface) {
  const s = server.def.surfaces;
  if (Array.isArray(s) && s.length && s.indexOf(surface) === -1)
    throw refuse(
      "MCP server '" + server.name + "' is restricted to surfaces [" + s.join(', ') + "], not '" + surface + "'",
    );
}

function planClaude(ctx, servers, args) {
  if (hasFlag(args, '--mcp-config')) throw refuse('--mcp and --mcp-config cannot be used together');
  const mcpServers = {};
  servers.forEach(function (s) {
    allowedOn(s, 'claude-code');
    mcpServers[s.name] = mcpreg.claudeEntry(ctx, s.def);
  });
  return { config: { mcpServers: mcpServers }, args: (file) => claudeArgs(file).concat(args), env: {} };
}

// Gemini's option only filters, so a server that is not in its settings would be missing without a word.
function planGemini(ctx, servers, args) {
  const flag = '--allowed-mcp-server-names';
  if (hasFlag(args, flag)) throw refuse('--mcp and ' + flag + ' cannot be used together');
  servers.forEach((s) => allowedOn(s, 'gemini'));
  const row = mcpreg.surfaces(ctx).filter((r) => r.id === 'gemini')[0];
  const absent = servers.map((s) => s.name).filter((n) => !row || (row.servers || []).indexOf(n) === -1);
  if (absent.length)
    throw refuse(
      'Gemini CLI can only choose among the servers in its own settings, and these are not there: ' +
        absent.join(', ') +
        ' (keyflip mcpreg enable <name> --surface gemini)',
    );
  // Last, because the option takes several values and would swallow a prompt that follows it.
  const at = args.indexOf('--') === -1 ? args.length : args.indexOf('--');
  const extra = [flag, servers.map((s) => s.name).join(',')];
  return { config: null, args: () => args.slice(0, at).concat(extra, args.slice(at)), env: {} };
}

// The servers Codex would start on its own: its config.toml, and .codex/config.toml from the working directory up.
function codexConfigured(ctx, cwd) {
  const home = codex.codexHome(ctx);
  const files = [path.join(home, 'config.toml')];
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
    const f = path.join(d, '.codex', 'config.toml');
    if (files.indexOf(f) === -1) files.push(f);
    if (path.dirname(d) === d) break;
  }
  const out = {};
  files
    .filter((f) => fs.existsSync(f))
    .forEach(function (f) {
      Object.assign(out, mcpreg.readServers(f, 'codex'));
    });
  return out;
}

// Variables that decide which login or endpoint Codex uses: a server's env must not change them for the run.
const CODEX_OWN_ENV = /^(CODEX|OPENAI)_/;

function planCodex(ctx, servers, args, opts) {
  const configured = codexConfigured(ctx, opts.cwd);
  const env = {};
  const out = [];
  const set = (name, key, value) => out.push('-c', 'mcp_servers.' + name + '.' + key + '=' + toml.tomlValue(value));
  const plainName = function (n) {
    if (!toml.BARE_KEY.test(n))
      throw refuse("Codex cannot take the MCP server name '" + n + "' (letters, digits, - and _ only)");
  };
  // A value goes into the child's environment under `key`; the argument then names the variable.
  const carry = function (server, key, value) {
    const cur = Object.prototype.hasOwnProperty.call(env, key) ? env[key] : opts.env[key];
    if (CODEX_OWN_ENV.test(key) || (cur !== undefined && cur !== value))
      throw refuse(
        "Codex gets a server's variables from its own environment, and " +
          key +
          " of MCP server '" +
          server +
          "' already has another meaning there; enable the server in Codex instead (keyflip mcpreg enable " +
          server +
          ' --surface codex)',
      );
    env[key] = value;
  };
  servers.forEach(function (s, n) {
    plainName(s.name);
    allowedOn(s, 'codex');
    const had = configured[s.name];
    const url = mcpreg.isUrlDef(s.def);
    if (had && (url ? had.command : had.url))
      throw refuse("Codex's own config has another kind of server named '" + s.name + "'; the two cannot be combined");
    // -c adds to the table in the file and cannot take a key out of it, so an older value there would still count.
    const fixed = had ? Object.assign({}, had.env, had.http_headers) : {};
    const now = Object.assign({}, s.def.env, s.def.headers);
    if ((had && had.bearer_token_env_var) || Object.keys(fixed).some((k) => fixed[k] !== now[k]))
      throw refuse(
        "Codex's own config gives MCP server '" +
          s.name +
          "' other variables or headers than the registry; bring it up to date first (keyflip mcpreg enable " +
          s.name +
          ' --surface codex)',
      );
    if (url && s.def.type === 'sse')
      throw refuse("Codex has no SSE transport, which MCP server '" + s.name + "' needs");
    const e = url ? null : mcpreg.entryFor(ctx, s.def);
    const secret = secretIn(url ? { url: s.def.url, headersHelper: s.def.headersHelper } : e);
    if (secret)
      throw refuse(
        "MCP server '" +
          s.name +
          "' has a secret in its command or URL (" +
          secret +
          '), and Codex takes those as arguments other programs can read; move it to env or a header, or write an ' +
          'environment variable reference like ${NAME} where the server itself reads one',
      );
    if (url) {
      set(s.name, 'url', s.def.url);
      const names = {};
      Object.keys(s.def.headers || {}).forEach(function (h, k) {
        const v = String(s.def.headers[h]);
        const m = /\$\{/.test(v);
        if (m) throw refuse("Codex does not expand ${…} in the header '" + h + "' of MCP server '" + s.name + "'");
        names[h] = 'KEYFLIP_MCP_HEADER_' + n + '_' + k;
        carry(s.name, names[h], v);
      });
      if (Object.keys(names).length) set(s.name, 'env_http_headers', names);
      if (s.def.headersHelper) set(s.name, 'http_headers_helper', s.def.headersHelper);
    } else {
      set(s.name, 'command', e.command);
      set(s.name, 'args', e.args);
      const vars = Object.keys(e.env);
      vars.forEach((k) => carry(s.name, k, String(e.env[k])));
      if (vars.length) set(s.name, 'env_vars', vars);
    }
    set(s.name, 'enabled', true);
  });
  Object.keys(configured)
    .filter((n) => !servers.some((s) => s.name === n))
    .forEach(function (n) {
      plainName(n);
      set(n, 'enabled', false);
    });
  return { config: null, args: () => out.concat(args), env: env };
}

/**
 * What a run with this set would be, without writing anything. cmd is [program, …args].
 * opts: cli (when the program name does not say it), env (the run's environment), cwd.
 * Throws, naming the server or the agent, when the run would not have exactly this set.
 */
function plan(ctx, setName, cmd, opts) {
  opts = Object.assign({ env: process.env, cwd: process.cwd() }, opts);
  const servers = mcpset.resolve(ctx, setName);
  const cli = opts.cli || cliOf(cmd[0]);
  if (cli && NO_WAY[cli]) throw refuse("cannot give '" + cmd[0] + "' an MCP set: " + NO_WAY[cli]);
  if (!cli)
    throw refuse(
      "cannot give '" + cmd[0] + "' an MCP set: keyflip knows how for " + RUNS.join(', ') + ' (as the command itself)',
    );
  const how = { claude: planClaude, codex: planCodex, gemini: planGemini }[cli];
  const p = how(ctx, servers, cmd.slice(1).map(String), opts);
  return {
    cli: cli,
    set: String(setName),
    servers: servers.map((s) => s.name),
    config: p.config,
    env: p.env,
    cmdFor: (file) => [cmd[0]].concat(p.args(file)),
  };
}

function runDir(ctx) {
  return path.join(ctx.configDir, DIR);
}
function jobConfigFile(ctx, jobId) {
  return path.join(runDir(ctx), jobId + '.json');
}

function writeConfig(ctx, file, config) {
  fs.mkdirSync(runDir(ctx), { recursive: true, mode: 0o700 });
  atomicWrite(file, JSON.stringify(config, null, 2) + '\n', 0o600);
}

function removeFile(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    /* the next sweep tries again */
  }
}

/** The runner calls this when a job ends, whatever way it ended. */
function removeForJob(ctx, jobId) {
  if (/^j-[0-9a-f-]+$/.test(String(jobId))) removeFile(jobConfigFile(ctx, jobId));
}

function jobLive(ctx, id) {
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(ctx.configDir, 'runner', 'jobs', id + '.json'), 'utf8'));
    return ['queued', 'waiting', 'running'].indexOf(rec.state) !== -1;
  } catch (e) {
    return !(e && e.code === 'ENOENT'); // an unreadable record is not proof that the job is over
  }
}

/** Delete the files of runs that are gone. Returns how many. */
function sweep(ctx, deps) {
  const alive = (deps && deps.pidAlive) || pidAlive;
  let names;
  try {
    names = fs.readdirSync(runDir(ctx));
  } catch {
    return 0;
  }
  let n = 0;
  names.forEach(function (name) {
    const file = path.join(runDir(ctx), name);
    const own = /^p-(\d+)-[0-9a-f]+\.json$/.exec(name);
    const job = /^(j-[0-9a-f-]+)\.json$/.exec(name);
    let gone;
    if (own) gone = !alive(Number(own[1]));
    else if (job) gone = !jobLive(ctx, job[1]);
    else {
      // A half-written temporary file of atomicWrite.
      try {
        gone = Date.now() - fs.statSync(file).mtimeMs > STRAY_MS;
      } catch {
        gone = false;
      }
    }
    if (!gone) return;
    removeFile(file);
    n++;
  });
  return n;
}

/**
 * For a run this process starts and waits for: { cmd, env, file, done }. env is opts.env plus what the agent
 * needs. Call done() when the child has ended; if this process dies first, the next run's sweep does it.
 */
function start(ctx, setName, cmd, opts) {
  opts = Object.assign({ env: process.env }, opts);
  const p = plan(ctx, setName, cmd, opts);
  sweep(ctx, opts);
  const file = p.config
    ? path.join(runDir(ctx), 'p-' + process.pid + '-' + crypto.randomBytes(6).toString('hex') + '.json')
    : null;
  if (file) writeConfig(ctx, file, p.config);
  return {
    cmd: p.cmdFor(file),
    env: Object.assign({}, opts.env, p.env),
    file: file,
    servers: p.servers,
    done: function () {
      if (file) removeFile(file);
    },
  };
}

/**
 * For a runner job: the file is named after the job, and the runner deletes it when the job ends.
 * Returns { cmd, env, write }: the caller stores the job record first and then calls write(), so that a sweep in
 * between finds a live job and leaves the file alone.
 */
function forJob(ctx, setName, cmd, jobId, opts) {
  const p = plan(ctx, setName, cmd, opts);
  const file = jobConfigFile(ctx, jobId);
  return {
    cmd: p.cmdFor(file),
    env: p.env,
    write: function () {
      sweep(ctx, opts);
      if (p.config) writeConfig(ctx, file, p.config);
    },
  };
}

/** For `mcpreg set show`: per agent, whether a run can take a set, and why not. */
function agents() {
  return RUNS.map((id) => ({ id: id, supported: true })).concat(
    Object.keys(NO_WAY).map((id) => ({ id: id, supported: false, reason: NO_WAY[id] })),
  );
}

export { plan, start, forJob, removeForJob, sweep, takeFlag, claudeArgs, cliOf, agents, runDir };
