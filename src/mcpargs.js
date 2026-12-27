// The one parser for everything after `keyflip mcp`. It returns named fields or an error; nothing looks at
// the raw words after it, so a value can never act as a switch and no word is ever ignored: a server that
// faces the internet must not start with other settings than the ones its owner typed.
//
// Refused (usage error): an unknown flag or extra word, a flag that the chosen form does not use, a repeated
// switch or single-value flag, a missing or empty value, a value that starts with `--`, a switch with a value
// (`--http=1`). One exception: `--tools` with an empty value, or as the last word, means `readonly`.
// The global flags (--json, --debug, --help) are taken out by main() before this runs.

const TOOLS = { key: 'tools', emptyMeans: 'readonly' };

// form -> flag -> { key, list? (repeatable), emptyMeans? }
const FORMS = {
  stdio: { '--tools': TOOLS },
  http: {
    '--tools': TOOLS,
    '--port': { key: 'port' },
    '--public-url': { key: 'publicUrl' },
    '--allow-host': { key: 'allowHosts', list: true },
    '--allow-origin': { key: 'allowOrigins', list: true },
    '--trust-proxy': { key: 'trustProxy', isSwitch: true },
    '--tool-content': { key: 'toolContent', isSwitch: true },
  },
  register: {},
  setup: {},
  passwd: {},
  call: {},
  'token new': { '--name': { key: 'name' } },
  'token list': {},
  'token revoke': {},
};
// The switch that selects a form; the other forms are words (`passwd`, `call`, `token <verb>`).
const FORM_SWITCHES = { '--http': 'http', '--register': 'register', '--setup': 'setup' };
const TOKEN_USAGE = 'usage: keyflip mcp token new [--name <label>] | list | revoke <id>';

/**
 * @typedef {{ form: string, tools: string | null, port: number | null, publicUrl: string | null, allowHosts: string[],
 *   allowOrigins: string[], trustProxy: boolean, toolContent: boolean, name: string | null, id: string | null }} McpArgs
 */

/**
 * Parse the words after `keyflip mcp`.
 * @param {string[]} words - The words, without the global flags.
 * @returns {{ args: McpArgs, error: null } | { args: null, error: string }}
 */
function parse(words) {
  const refuse = function (/** @type {string} */ error) {
    return { args: null, error: error };
  };
  /** @type {any} */
  const args = {
    form: 'stdio',
    tools: null,
    port: null,
    publicUrl: null,
    allowHosts: [],
    allowOrigins: [],
    trustProxy: false,
    toolContent: false,
    name: null,
    id: null,
  };
  let rest = words.map(String);

  if (rest[0] === 'passwd' || rest[0] === 'call') {
    args.form = rest[0];
    rest = rest.slice(1);
  } else if (rest[0] === 'token') {
    const form = 'token ' + rest[1];
    if (!Object.hasOwn(FORMS, form)) return refuse(TOKEN_USAGE);
    args.form = form;
    rest = rest.slice(2);
    if (form === 'token revoke') {
      if (!rest.length || rest[0].trim() === '' || rest[0].startsWith('-')) return refuse(TOKEN_USAGE);
      args.id = rest[0];
      rest = rest.slice(1);
    }
  }

  // Read every word first, without the form: `--port 1 --http` is as good as `--http --port 1`.
  const all = Object.assign({}, FORMS.http, FORMS['token new']);
  const seen = new Set();
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i];
    // The word itself is not repeated: it can be a password or a token typed in the wrong place.
    if (!word.startsWith('--')) return refuse('keyflip mcp: unexpected extra argument');
    const eq = word.indexOf('=');
    const flag = eq === -1 ? word : word.slice(0, eq);
    const isForm = Object.hasOwn(FORM_SWITCHES, flag);
    const spec = Object.hasOwn(all, flag) ? all[flag] : null;
    if (!isForm && !spec) return refuse('keyflip mcp: unknown flag ' + flag);
    if (seen.has(flag) && !(spec && spec.list)) return refuse(flag + ' may be given only once');
    seen.add(flag);

    if (isForm || spec.isSwitch) {
      if (eq !== -1) return refuse(flag + ' does not take a value');
      if (!isForm) args[spec.key] = true;
      else if (args.form !== 'stdio') return refuse(flag + ' cannot be used with keyflip mcp ' + formName(args.form));
      else args.form = FORM_SWITCHES[flag];
      continue;
    }
    let value = eq === -1 ? rest[++i] : word.slice(eq + 1);
    if (value === undefined || value === '') value = spec.emptyMeans || '';
    if (value.trim() === '') return refuse(flag + ' needs a value');
    if (value.startsWith('--')) return refuse(flag + ' needs a value, and a value cannot start with --');
    if (spec.list) args[spec.key].push(value);
    else args[spec.key] = value;
  }

  for (const flag of seen) {
    if (!Object.hasOwn(FORM_SWITCHES, flag) && !Object.hasOwn(FORMS[args.form], flag))
      return refuse(
        flag + ' cannot be used with keyflip mcp' + (args.form === 'stdio' ? '' : ' ' + formName(args.form)),
      );
  }
  if (args.port !== null) {
    if (!/^\d{1,5}$/.test(args.port) || Number(args.port) > 65535) return refuse('--port must be 0-65535');
    args.port = Number(args.port);
  }
  return { args: args, error: null };
}

function formName(/** @type {string} */ form) {
  return Object.values(FORM_SWITCHES).indexOf(form) === -1 ? form : '--' + form;
}

export { parse, TOKEN_USAGE };
