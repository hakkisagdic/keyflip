// SINGLE SOURCE OF TRUTH for secret-bearing paths under keyflip's config dir.
// Consumed by BOTH vcs.js (the managed .gitignore) and backup.js (the backup SKIP set)
// so the two can never drift apart. That drift is exactly what let the desktop-app OAuth
// token cache and the claude.ai `sessionKey` cookie leak into keyflip's own git history
// (and into metadata backups): `app/` was git-ignored in neither place, and
// `pre-sync-backups/` (raw tokens) was skipped by backup.js but not by vcs. ADD A NEW
// SECRET FILE OR DIR HERE — nowhere else — and every consumer picks it up.
import path from 'path';

// Directories (relative to configDir) that hold secrets or per-account secret snapshots.
// NEVER git-versioned, NEVER copied into a metadata backup.
const SECRET_DIRS = [
  'creds', // *.cred OS-credential-store fallbacks
  'browser-sessions', // captured browser cookie DBs (*.sql)
  'app', // desktop-app oauth token cache (app/<name>.json) + cookies (app/<name>.cookies)
  'pre-sync-backups', // pre-overwrite snapshots that contain raw OAuth access/refresh tokens
  'backups', // copies made before a switch or sign-out: desktop config + cookies, Codex auth.json, settings
  'capture-backups', // dated copies of saved logins (capturekeep.js): CLI credentials, app + browser cookies
  'kept-logins', // saved logins that another one took the place of (savedlogin.js)
  // Third-party tool captures (surfaces/<tool>/<account>/auth.json, extension leveldb, …).
  // Their basenames look innocent (auth.json, CURRENT, 000003.log), so the DIR has to be the
  // secret boundary — otherwise a capture is git-tracked and backed up like plain metadata.
  'surfaces',
  // #35: the merged CONVERSATION TEXT of a thread (`keyflip threads mirror`, opt-in). Like `surfaces`,
  // the basename is innocent (`<slug>.md`) and the file sits inside the git-versioned state dir, so the
  // DIR is the boundary. Thread POINTERS stay versioned on purpose; their transcripts never do.
  'thread-mirror',
  // Cross-app retrieval index (`keyflip conv index`): chunked CONVERSATION TEXT plus embedding
  // vectors. Rebuildable, but still raw prose — 0600, never versioned, backed up or synced.
  'conv-index',
  // What `keyflip conv pull` copies: chats from Warp's and Factory's cloud and from Warp's local file. Raw
  // conversation text, like the index.
  'cloud-chats',
  // The conversation image store (`<configDir>/images/<sha256>.<ext>`, FAB-2914 D1): screenshots
  // copied out of transcripts. Same boundary as the index — 0700/0600, never versioned, backed up or synced.
  'images',
  // The proxy's answer cache (`proxy.cache`, src/proxycache.js): model answers, so conversation text.
  'cache',
  // Downloaded local ML models and runtime (`keyflip conv profanity-model install`): large
  // binary weights/node_modules kept under configDir, never versioned, backed up or synced.
  'models',
  // Remote MCP login (`keyflip mcp --http`): the password hash, static bearer-token hashes, OAuth
  // clients and issued token hashes. Hashes only, but still the server's credentials.
  'mcp-remote',
  // One MCP config file per agent run started with `--mcp <set>` (mcprun.js), deleted when the run ends:
  // the servers' env values and headers in plain text.
  'mcp-run',
  // The certificate Keyflip.app is signed with (scripts/build-keyflip-app.sh): its keychain file and that file's password.
  'signing',
];
// A person's own copy of such a folder beside it (`conv-index.kopya-20261223`, `app-old`, `images 2`) holds the same
// things: the name of the folder, then anything that does not go on with a letter. Only at the top of configDir. No
// folder of keyflip's own may be called so.
const copyOf = (d) => new RegExp('^' + d + '(?:[^a-z].*)?$', 'i');
const SECRET_DIR_OR_COPY = SECRET_DIRS.map(copyOf);
const isSecretDir = (name) => SECRET_DIR_OR_COPY.some((re) => re.test(name));
const copyLine = (d) => '/' + d + '[!A-Za-z]*/'; // the copies, as a line of the managed .gitignore

// Secret-shaped files, by extension (no leading dot).
// `pre-scrub` is the reversible-copy suffix `memory audit --apply` leaves behind: a redacted keepsake
// keeps its ORIGINAL (secret intact) next to it, so that file is exactly as secret as the one it came
// from — and it sits inside the git-versioned config dir, so it must be ignored or it becomes a leak.
const SECRET_FILE_EXTS = ['cred', 'cookies', 'key', 'token', 'pem', 'sql', 'pre-scrub'];
// Secret-shaped files, by exact basename. `auth.json` is the credential file of Codex/OpenAI and
// opencode (surface.js already declares it `secret: true`), so it must never be versioned either.
// `virtual-keys.json` holds hashes only, but it is what the proxy checks keys against (like `mcp-remote`).
// `fleet-key.json` holds the private key this machine signs its fleet commands with (fleet.js): a new one is refused by
// every machine that knows the old one.
const SECRET_FILE_NAMES = [
  '.credentials.json',
  'mcp-registry.json',
  'auth.json',
  'virtual-keys.json',
  'fleet-key.json',
];

// What says whose login lies in a folder of a parallel session (session.js) or of a job (accountdir.js). The login itself is
// in no backup and no change history, so these are not either: an older one beside a newer login would name the wrong
// account, and that login would be saved as the one of this account.
const LOGIN_DIRS = ['sessions', 'accounts'];
const LOGIN_NOTES = ['.claude.json', '.keyflip-login', '.keyflip-forgotten'];
const isLoginNote = (top, name) => LOGIN_DIRS.indexOf(top) !== -1 && LOGIN_NOTES.indexOf(name) !== -1;

// The desktop app's dated copies in backups/ (appauth.js): `cookies-<ISO stamp>[.n]`, `config-<ISO stamp>[.n].json`.
const DESKTOP_BACKUP = /^(?:cookies|config)-\d{4}-\d{2}-\d{2}t[\d-]+z(?:\.\d+)?(?:\.json)?$/;

// A basename is secret if it carries a secret extension, matches a secret name, is a legacy/stray
// `<something>credentials.json` or a desktop backup. A path relative to configDir is also secret when
// it lies in a secret directory or a copy of one; in a path that starts elsewhere (absolute, or with `..`) any part
// counts that is called like the directory.
// `.`, `..`, the kind of slash and upper case make no difference.
function isSecretFile(name) {
  const full = path.posix.normalize(String(name).replace(/\\/g, '/')).toLowerCase();
  const parts = full.split('/');
  const isDir = (part) => SECRET_DIRS.indexOf(part) !== -1;
  if (/^(?:\/|\.\.\/|[a-z]:)/.test(full) ? parts.some(isDir) : parts.length > 1 && isSecretDir(parts[0])) return true;
  const lower = parts[parts.length - 1];
  if (DESKTOP_BACKUP.test(lower)) return true;
  const ext = lower.indexOf('.') === -1 ? '' : lower.slice(lower.lastIndexOf('.') + 1);
  if (SECRET_FILE_EXTS.indexOf(ext) !== -1) return true;
  if (SECRET_FILE_NAMES.indexOf(lower) !== -1) return true;
  if (/credentials\.json$/.test(lower)) return true;
  return false;
}

// gitignore glob lines for the secret set: dirs as `d/`, extensions as `*.e`, names verbatim; and for the login notes.
function gitignoreLines() {
  return SECRET_DIRS.map(function (d) {
    return d + '/';
  })
    .concat(SECRET_DIRS.map(copyLine))
    .concat(
      SECRET_FILE_EXTS.map(function (e) {
        return '*.' + e;
      }),
    )
    .concat(SECRET_FILE_NAMES)
    .concat(LOGIN_DIRS.flatMap((d) => LOGIN_NOTES.map((n) => '/' + d + '/**/' + n)));
}

export {
  SECRET_DIRS,
  SECRET_FILE_EXTS,
  SECRET_FILE_NAMES,
  isSecretDir,
  copyOf,
  copyLine,
  isSecretFile,
  isLoginNote,
  gitignoreLines,
};
