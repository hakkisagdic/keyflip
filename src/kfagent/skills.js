// The keyflip agent's skills: Agent Skills folders (one SKILL.md each, YAML-ish front matter + body),
// the same format Claude Code, Deep Code and DeepSeek Harness read, so a skill moves between them.
//
// Sources, later ones override earlier ones by name:
//   <package>/skills/keyflip/SKILL.md        keyflip's own skill (the plugin's skill), as the base
//   <package>/skills/agent/<name>/SKILL.md   the task skills shipped with keyflip
//   <configDir>/agent-skills/<name>/SKILL.md the owner's own task skills
//
// A task skill names the tools it may use in `allowed-tools` (comma-separated). The tool registry
// (toolloop.js) still decides: a tool that spends money does not exist, and a desktop move is only
// ever recommended. A skill cannot widen that.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_SKILLS = path.join(__dirname, '..', '..', 'skills');
const MAX_BODY = 12000;

function parse(text) {
  const s = String(text || '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(s);
  const meta = {};
  let body = s;
  if (m) {
    body = m[2];
    m[1].split(/\r?\n/).forEach(function (line) {
      const kv = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
      if (!kv) return;
      let v = kv[2].trim();
      if ((v[0] === '"' && v.slice(-1) === '"') || (v[0] === "'" && v.slice(-1) === "'")) v = v.slice(1, -1);
      meta[kv[1]] = v;
    });
  }
  const tools = String(meta['allowed-tools'] || '')
    .split(',')
    .map(function (t) {
      return t.trim();
    })
    .filter(Boolean);
  return {
    name: meta.name || null,
    description: meta.description || '',
    allowedTools: tools,
    body: body.trim().slice(0, MAX_BODY),
  };
}

function readSkill(file, origin) {
  try {
    const sk = parse(fs.readFileSync(file, 'utf8'));
    sk.name = sk.name || path.basename(path.dirname(file));
    sk.file = file;
    sk.origin = origin;
    return sk;
  } catch {
    return null;
  }
}

function dirSkills(dir, origin) {
  let names = [];
  try {
    names = fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
  return names
    .map(function (n) {
      return readSkill(path.join(dir, n, 'SKILL.md'), origin);
    })
    .filter(Boolean);
}

/** { base, tasks: { name: skill } }. opts.pkgDir overrides the package skills dir (tests). */
function load(ctx, opts) {
  opts = opts || {};
  const pkg = opts.pkgDir || PKG_SKILLS;
  const base = readSkill(path.join(pkg, 'keyflip', 'SKILL.md'), 'keyflip');
  const tasks = {};
  dirSkills(path.join(pkg, 'agent'), 'keyflip').forEach(function (s) {
    tasks[s.name] = s;
  });
  if (ctx && ctx.configDir)
    dirSkills(path.join(ctx.configDir, 'agent-skills'), 'owner').forEach(function (s) {
      tasks[s.name] = s;
    });
  return { base: base, tasks: tasks };
}

/** The system prompt for one task skill: the base skill's summary, then the task skill's body. */
function systemPrompt(skills, name) {
  const t = skills.tasks[name];
  if (!t) return null;
  const parts = [
    "You are keyflip's own background agent. You run with no person watching. You never type a password, " +
      'never solve a CAPTCHA, never approve an OAuth prompt and never spend money: such a step becomes a ' +
      '"needs human" notice. Use only the tools you are given; use only numbers the tools return.',
  ];
  if (skills.base && skills.base.description) parts.push('About keyflip: ' + skills.base.description);
  parts.push('Task skill "' + t.name + '": ' + t.description + '\n\n' + t.body);
  return parts.join('\n\n');
}

export { PKG_SKILLS, parse, load, systemPrompt };
