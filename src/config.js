// SETTINGS store (E4): one validated home for the toggles that were scattered
// across modules. State lives in <configDir>/config.json as a FLAT, namespaced
// key/value map (e.g. 'autoswitch.threshold'=90, 'notify.desktop'=true). A SCHEMA
// declares every KNOWN key — its type, default, bounds and help — so `set` can
// coerce CLI string input to a typed value and REJECT unknown keys, bad types and
// out-of-range values before anything touches disk. Other modules read their
// toggle through get(ctx, key) instead of re-reading raw files, so config.js is a
// single seam. A tampered/hand-edited file can never inject an unknown key, a
// dangerous type, or a prototype-polluting key: every map is Object.create(null)
// and every stored value is re-validated against the SCHEMA on read.
//
// A setting marked `ownerOnly` is a permission of the owner on this machine. It lives in <configDir>/.config-owner.json,
// which no history and no backup holds (vcs.js, backup.js), and counts from there only: undo, restore and a restored
// backup cannot give it an older value.
import path from 'path';
import { atomicWrite, readJsonForWrite } from './fsutil.js';
import { DEFAULT_CATEGORIES as PII_DEFAULT_CATEGORIES } from './pii.js';

const NAME = 'config'; // <configDir>/config.json — also profiles.RESERVED_FILES
const MAX_STRING = 1024; // cap a string value (anti-DoS / anti-garbage)
// eslint-disable-next-line no-control-regex
const CTRL = /[\u0000-\u001f\u007f]/; // control chars (incl. ANSI ESC / newline) — refused in string values

// ---- SCHEMA: the set of KNOWN keys. Object.create(null) so a key can never
// collide with an inherited prototype property during a `key in SCHEMA` lookup.
// Each entry: { type:'int'|'float'|'bool'|'string'|'enum', default, min?, max?, values?, help }.
const SCHEMA = Object.create(null);
// How autoswitch and `keyflip next --strategy` may choose the next account (usage.pickByStrategy).
const STRATEGIES = ['best', 'next-available', 'soonest-reset'];
SCHEMA['autoswitch.threshold'] = {
  type: 'int',
  default: 95,
  min: 0,
  max: 100,
  help: 'Utilization % at/above which autoswitch rotates to another account.',
};
SCHEMA['autoswitch.strategy'] = {
  type: 'enum',
  values: STRATEGIES.slice(),
  default: 'best',
  help: 'How autoswitch chooses the next account (most headroom, first available, or the one whose weekly window resets first).',
};
SCHEMA['autoswitch.resetSeed'] = {
  type: 'string',
  default: '',
  help:
    'Weekly reset time used only for an account that has never had a reading: an ISO date for every account, ' +
    'or name=ISO pairs separated by commas (empty = none).',
};
SCHEMA['autoswitch.maxStaleSeconds'] = {
  type: 'int',
  default: 900,
  min: 0,
  max: 21600,
  help: 'While the usage endpoint is throttled, act on the last good reading if it is at most this old (0 = never).',
};
SCHEMA['autoswitch.soonestMarginHours'] = {
  type: 'int',
  default: 6,
  min: 0,
  max: 168,
  help: 'Preemptively switch to an available account whose weekly window resets within this many hours (0 = off).',
};
SCHEMA['autoswitch.warnPoints'] = {
  type: 'int',
  default: 2,
  min: 0,
  max: 20,
  help: 'Notify once when the active account comes within this many points of autoswitch.threshold, naming the account the switch would move to (0 = off).',
};
SCHEMA['autoswitch.surfaces'] = {
  type: 'string',
  default: 'claude',
  help: 'Comma-separated surfaces managed by autoswitch.',
};
SCHEMA['autoswitch.antigravity.pool'] = {
  type: 'string',
  default: 'gemini',
  help: 'Antigravity quota pool that triggers an account switch when exhausted.',
};
SCHEMA['autoswitch.antigravity.threshold'] = {
  type: 'int',
  default: 95,
  min: 0,
  max: 100,
  help: 'Antigravity pool utilization % at/above which autoswitch switches to another Antigravity capture.',
};
SCHEMA['autoswitch.appThreshold'] = {
  type: 'int',
  default: 95,
  min: 0,
  max: 100,
  help:
    'Utilization % at/above which autoswitch moves the Claude desktop app to another account. ' +
    'Independent of autoswitch.threshold, which only governs the CLI account.',
};
SCHEMA['autoswitch.desktopTurnWaitSeconds'] = {
  type: 'int',
  default: 1200,
  min: 0,
  max: 86400,
  help:
    'How long the desktop agent waits at a busy turn edge before quitting Claude Desktop, ' +
    'for a switch autoswitch started (desktop.turnWaitSeconds stays the bound for manual switches).',
};
SCHEMA['autoswitch.warmCacheWaitSeconds'] = {
  type: 'int',
  default: 0,
  min: 0,
  max: 1800,
  help:
    'How long an automatic CLI switch may wait for a running turn on a warm prompt cache to end (0 = switch at once). ' +
    'An account at 100% never waits.',
};
SCHEMA['autoswitch.tickMaxSeconds'] = {
  type: 'int',
  default: 240,
  min: 0,
  max: 3600,
  help: 'Wall-time bound in seconds for one autoswitch --once tick; kills a stuck tick and exits non-zero (0 = off).',
};
SCHEMA['autoswitch.unknownTarget'] = {
  type: 'enum',
  values: ['never', 'guarded'],
  default: 'never',
  help: 'When an account at 100% has no readable target, whether an account with unknown (?) usage may be used: never (stay and notify) or guarded (sole candidate not at 100% in last 5h, no ping-pong).',
};
SCHEMA['kiro.holdFile'] = {
  type: 'string',
  default: '',
  help:
    'Path of a file that stops every Kiro login read while it exists (empty: none). Another program or a person ' +
    'creates it when the Kiro sign-in needs attention; keyflip never creates or removes it.',
};
// P5: Claude Desktop restarts to pick up a new account/gateway — only while it is idle.
SCHEMA['desktop.autoRestart'] = {
  type: 'bool',
  default: true,
  help: 'Restart Claude Desktop (when idle, with a notification) so it follows an autoswitch or the API failover.',
};
SCHEMA['desktop.agent'] = {
  type: 'bool',
  default: false,
  help: 'Use the journaled embedded desktop agent orchestrator with bounded waiting instead of infinite idle deferral.',
};
SCHEMA['desktop.resumeAfterSwitch'] = {
  type: 'bool',
  default: true,
  help:
    'After a restart of Claude Desktop for an exhausted account, record the Desktop session ids it ' +
    'interrupted so a scheduled task can offer to resume them (`keyflip desktop resume-pending`).',
};
SCHEMA['desktop.resumeAtLimit'] = {
  type: 'bool',
  default: false,
  help:
    'Also record the open Desktop sessions that stand at a usage limit when a switch restarts Claude Desktop, so that ' +
    'the same scheduled task lets them go on with the new account.',
};
SCHEMA['desktop.ignoreBusyTaskNames'] = {
  type: 'stringArray',
  default: ['keyflip-desktop-resume'],
  help:
    'Scheduled-task session names (matched case-insensitively against the session name) that do ' +
    'not count as busy Desktop work. Falls back to this when a scheduled-task run cannot be told ' +
    'apart by its session record, e.g. the keyflip desktop-resume task itself.',
};
SCHEMA['desktop.turnWaitSeconds'] = {
  type: 'int',
  default: 600,
  min: 0,
  max: 86400,
  help: 'Maximum seconds the desktop agent waits at a busy turn edge before proceeding to quit.',
};
SCHEMA['desktop.switchWithoutKeychain'] = {
  type: 'bool',
  default: false,
  help:
    'Let background switches of the Claude desktop app go on without the Keychain key (macOS): only when the ' +
    "app's sign-in, its log and its organization list all name the same saved account, and only while no session works.",
};
SCHEMA['desktop.forceAfterSeconds'] = {
  type: 'int',
  default: 0,
  min: 0,
  max: 86400,
  help:
    'For a desktop switch in the background: after this many seconds a Claude session that is still working is cut, ' +
    'one minute after a notification that says how to keep it (keyflip agent wait). With no notification channel on ' +
    'nothing is cut. 0 = off. A switch started on a command line does not use it: there it is --force-after.',
};
SCHEMA['desktop.criticalWaitSeconds'] = {
  type: 'int',
  default: 1800,
  min: 0,
  max: 86400,
  help: 'Maximum seconds a switch that quits an app (Claude Desktop, Kiro, ChatGPT, Cursor, Codex, Antigravity) waits for a keyflip run job of that tool to leave its critical section; on timeout the switch fails and changes nothing.',
};
SCHEMA['desktop.minSwitchIntervalHours'] = {
  type: 'int',
  default: 12,
  min: 0,
  max: 168,
  help: 'Minimum hours between desktop agent switches (and cooldown after a stopped rollback for the same target).',
};
SCHEMA['desktop.exhaustedGraceMinutes'] = {
  type: 'int',
  default: 3,
  min: 0,
  max: 60,
  help:
    'At 100% used, how long busy Desktop sessions may defer the restart before it proceeds anyway ' +
    '(0 = restart at once). Below 100% the busy deferral stays unbounded.',
};
SCHEMA['desktop.idleQuietSeconds'] = {
  type: 'int',
  default: 60,
  min: 10,
  max: 3600,
  help: 'Claude Desktop counts as idle only if no agent session wrote anything for this long.',
};
SCHEMA['desktop.pendingMaxHours'] = {
  type: 'int',
  default: 12,
  min: 0,
  max: 168,
  help: 'A pending Claude Desktop restart older than this is dropped instead of applied (0 = never expires).',
};
SCHEMA['desktop.cpuBusyPercent'] = {
  type: 'int',
  default: 20,
  min: 1,
  max: 800,
  help: 'Claude Desktop above this much CPU counts as busy (a reply is probably streaming).',
};
SCHEMA['agent.endpoint'] = {
  type: 'string',
  default: 'http://127.0.0.1:8787',
  help: 'Local gateway endpoint used by the embedded agent when calling a decision model (agent.decisionProvider wins).',
};
SCHEMA['agent.decisionModel'] = {
  type: 'string',
  default: '',
  help: 'Optional decision model identifier for K1-K4 agent judgment calls (empty = rules only).',
};
SCHEMA['agent.decisionProvider'] = {
  type: 'string',
  default: '',
  help: 'The keyflip provider profile (its address and its key, so the account that pays) that agent.decisionModel is asked through, e.g. the one in agent.apiProvider. Empty: agent.endpoint, with the key of agent.provider when that profile has the same address. Never a subscription login.',
};
SCHEMA['agent.decisionTimeoutMs'] = {
  type: 'int',
  default: 2000,
  min: 100,
  max: 30000,
  help: 'Timeout in milliseconds for embedded agent model decision calls before falling back to rules.',
};
SCHEMA['agent.shadow'] = {
  type: 'bool',
  default: true,
  help: 'Run the agent decision model in shadow mode (record only; rules still decide).',
};
SCHEMA['refresh.leadMinutes'] = {
  type: 'int',
  default: 60,
  min: 5,
  max: 240,
  help: 'Refresh stored OAuth access tokens this many minutes before they expire (5..240).',
};
// P4: API failover through keysmith when every Claude account is over the threshold.
SCHEMA['failover.enabled'] = {
  type: 'bool',
  default: true,
  help: 'When every account is over the threshold, move Claude Code/Desktop onto the keysmith API failover (needs `keyflip failover setup`).',
};
SCHEMA['failover.gatewayUrl'] = {
  type: 'string',
  default: 'http://127.0.0.1:8787',
  help: 'The keysmith gateway the failover uses.',
};
SCHEMA['failover.alias'] = {
  type: 'string',
  default: 'claude-failover',
  help: 'The keysmith alias (model name) the failover routes to. keysmith defines it and its legs; keyflip never creates or edits it.',
};
SCHEMA['failover.capUsd'] = {
  type: 'int',
  default: 25,
  min: 0,
  max: 10000,
  help: "The largest USD spend cap on the alias's first (paid API) leg the failover accepts. keysmith sets and enforces the cap (limits.spend, monthly or over a window); the failover engages only once the running gateway reports one at or below this.",
};
SCHEMA['failover.provider'] = {
  type: 'string',
  default: 'keysmith-failover',
  help: 'The keyflip provider profile that points at the gateway.',
};
SCHEMA['failover.limitSignalMinutes'] = {
  type: 'int',
  default: 15,
  min: 1,
  max: 120,
  help: 'How far back (in minutes) to scan Claude Code transcripts for a subscription rate-limit hit.',
};
SCHEMA['failover.lostGraceSeconds'] = {
  type: 'int',
  default: 300,
  min: 30,
  max: 1800,
  help: 'How long (in seconds) to hold an engaged failover when the gateway stops answering before releasing it.',
};
SCHEMA['failover.cliTarget'] = {
  type: 'enum',
  values: ['launcher', 'settings'],
  default: 'launcher',
  help: 'Which CLI surface engage uses.',
};
SCHEMA['failover.modelIds'] = {
  type: 'string',
  default: 'claude-opus-5-6,claude-sonnet-5-6,claude-haiku-5-5',
  help: 'Comma-separated real model IDs the gateway must serve for cli-settings.',
};
SCHEMA['failover.probeModels'] = {
  type: 'string',
  default: 'sonnet',
  help: 'Comma-separated model aliases the probe passes with --model in addition to the default-model probe.',
};
SCHEMA['failover.probeTimeoutSeconds'] = {
  type: 'int',
  default: 90,
  min: 10,
  max: 600,
  help: 'Kill the failover probe child after this many seconds; timeout counts as failure.',
};
SCHEMA['failover.probeEnabled'] = {
  type: 'bool',
  default: true,
  help: 'Require a passing CLI inference probe before keeping a failover surface.',
};
SCHEMA['failover.mcpConfig'] = {
  type: 'string',
  default: '',
  help: 'When set, failover launcher/probe adds --strict-mcp-config --mcp-config <path> (avoids >128 tools rejection).',
};
SCHEMA['failover.desktopLeakGuard'] = {
  type: 'bool',
  default: true,
  help: 'While cli-settings is engaged, roll back to cli-launcher if a Claude Desktop session picks up gateway env.',
};
SCHEMA['failover.keysmithUsageLog'] = {
  type: 'string',
  default: '~/.local/share/keysmith/usage.jsonl',
  help: 'Read-only path to keysmith usage.jsonl for per-leg health checks.',
};
SCHEMA['autoswitch.group'] = {
  type: 'string',
  default: '',
  help: 'Restrict autoswitch/rotation to accounts in this group tag (empty = all accounts).',
};
SCHEMA['notify.desktop'] = { type: 'bool', default: false, help: 'Show desktop banners on notable events (macOS).' };
// #35 threads. A thread is normally just POINTERS (session ids, chat uuids) — non-secret metadata that
// is git-versioned like the rest of keyflip's state. `threads.mirror` is the one switch that puts
// CONVERSATION TEXT on disk, which is why it defaults to off and why the mirror directory is
// registered in secretpaths.SECRET_DIRS (0600, never versioned, never backed up, never synced).
SCHEMA['threads.mirror'] = {
  type: 'bool',
  default: false,
  help: 'Let `keyflip threads mirror` write the merged conversation text to disk (off = pointers only).',
};
// Merging is the expensive part: real transcripts here run to 24 MB and a thread reads several at
// once, so the per-member read is capped. Bounded, because a "just read it all" knob invites an
// out-of-memory on a 2 GB paste.
SCHEMA['threads.mergeMaxMiB'] = {
  type: 'int',
  default: 8,
  min: 1,
  max: 512,
  help: 'Per-member transcript read cap (MiB) when merging a thread into one timeline.',
};
SCHEMA['conv.imageMaxBytes'] = {
  type: 'int',
  default: 20971520,
  min: 1,
  max: 1073741824,
  help: 'Per-conversation cap (bytes) on images carried by an export, a handoff bundle or the thread mirror; images over it are reported as "not carried (cap)".',
};
SCHEMA['conv.writes.enabled'] = {
  type: 'bool',
  default: false,
  help: 'Index file-writing tool inputs from Claude Code sessions under conv-index/writes/ (off by default).',
};
SCHEMA['conv.writes.exclude'] = {
  type: 'string',
  default: '',
  help: 'Comma-separated project paths or names excluded from the conversation write-input index.',
};
SCHEMA['conv.embedPauseMs'] = {
  type: 'int',
  default: 500,
  min: 0,
  max: 60000,
  help: 'Milliseconds to pause after each embedding batch so a shared GPU is not starved (0 = no pause).',
};
SCHEMA['conv.embedCheckpointSources'] = {
  type: 'int',
  default: 200,
  min: 1,
  max: 100000,
  help: 'Embedded conversations between two meta.json checkpoints of an embedding run (the end of a run always writes).',
};
SCHEMA['conv.embedCheckpointSec'] = {
  type: 'int',
  default: 300,
  min: 1,
  max: 3600,
  help: 'Seconds between two meta.json checkpoints of an embedding run, counted from the end of the last write. A killed run re-embeds at most this much.',
};
SCHEMA['conv.rawWaitsForMain'] = {
  type: 'bool',
  default: true,
  help: 'Raw-layer embedding waits until the main layer has no pending chunks (off = both layers embed at the same time).',
};
SCHEMA['conv.embedBatch'] = {
  type: 'int',
  default: 8,
  min: 1,
  max: 512,
  help: 'Chunks sent per embedding request in CLI and scheduled runs.',
};
SCHEMA['conv.maxEmbed'] = {
  type: 'int',
  default: 300,
  min: 0,
  max: 100000,
  help: 'Maximum conversations embedded per scheduled tick (0 = unlimited).',
};
SCHEMA['conv.maxRssMb'] = {
  type: 'int',
  default: 2048,
  min: 0,
  max: 262144,
  help: 'Memory guard for `conv index`: when the process uses more than this many MB it saves its progress and exits cleanly; the next run resumes (0 = no limit).',
};
SCHEMA['conv.maxRunMinutes'] = {
  type: 'int',
  default: 120,
  min: 0,
  max: 10080,
  help: 'Wall-clock limit for one `conv index` run in minutes: it saves its progress and exits cleanly, the next run resumes (0 = no limit).',
};
SCHEMA['conv.liveSkipMb'] = {
  type: 'int',
  default: 100,
  min: 0,
  max: 1048576,
  help: 'A transcript bigger than this many MB that was written in the last conv.liveSkipMinutes counts as live in `conv index` and `conv verify`: it is indexed up to its last complete line, never deferred (0 = do not mark sources as live).',
};
SCHEMA['conv.liveSkipMinutes'] = {
  type: 'int',
  default: 10,
  min: 0,
  max: 1440,
  help: 'How recently a big transcript must have been written to count as live for conv.liveSkipMb reporting in `conv index` and `conv verify` (minutes).',
};
SCHEMA['conv.maxSourceMinutes'] = {
  type: 'int',
  default: 10,
  min: 0,
  max: 1440,
  help: 'Time budget for one conversation inside `conv index`: a source still being classified after this many minutes is deferred, its finished part is kept on disk, and the next run continues it (0 = no budget).',
};
SCHEMA['conv.maxSourceMb'] = {
  type: 'int',
  default: 16384,
  min: 0,
  max: 1048576,
  help: 'The biggest transcript `conv index` reads line by line (.jsonl), in MB. One above it keeps what the index already has of it, and `conv index`, `conv status` and `conv verify` name it (0 = no limit).',
};
SCHEMA['conv.sourceBudget'] = {
  type: 'int',
  default: 0,
  min: 0,
  max: 10000000,
  help: 'Maximum conversation sources kept per discovery pass (0 = no cap).',
};
SCHEMA['conv.extraOpencodeDbs'] = {
  type: 'stringArray',
  pathOnly: true,
  default: [],
  help: 'opencode databases outside the known folders, to index as well: absolute paths (a file, or the folder that holds opencode.db), separated by commas or as a JSON array.',
};
SCHEMA['conv.slackDir'] = {
  type: 'string',
  default: '',
  help: 'Folder with Slack days to index as conversations of the app "slack": <folder>/<channel>/YYYY-MM-DD.json (Slack\'s own export) or .jsonl (one message per line). Absolute path; empty = off. keyflip only reads it. After a change of names in its users.json run `keyflip conv index --force`.',
};
SCHEMA['conv.slackMe'] = {
  type: 'string',
  default: '',
  help: "Your name or user id in the files of conv.slackDir, comma-separated when there are several: those messages count as typed by you (--mine), the others carry their author's name. After a change run `keyflip conv index --force`.",
};
SCHEMA['conv.maxLoadFactor'] = {
  type: 'float',
  default: 0,
  min: 0,
  max: 64,
  help:
    'Load brake for `conv index --embed`: above this many times the CPU core count (1-minute load average) each embedding batch is preceded by a growing back-off sleep (0 = off). ' +
    'The 1-minute load average counts every runnable process, so on a machine running many agents it does not measure what the GPU embedding costs; the memory guard (conv.maxRssMb) and the embedding pause stay.',
};
SCHEMA['conv.maxBackoffMs'] = {
  type: 'int',
  default: 60000,
  min: 0,
  max: 3600000,
  help: 'Longest single back-off sleep (ms) of the load brake; the sleep starts at twice the embedding pause and doubles per batch up to this.',
};
SCHEMA['conv.loadGiveUpMin'] = {
  type: 'int',
  default: 10,
  min: 0,
  max: 1440,
  help: 'When the load stays above twice the load limit for this many minutes, `conv index --embed` saves its progress and exits 0; the next scheduled run resumes (0 = never give up on load).',
};
SCHEMA['conv.minUptimeMin'] = {
  type: 'int',
  default: 5,
  min: 0,
  max: 10080,
  help: 'A `conv index --embed` run that starts less than this many minutes after the machine booted exits 0 without embedding (a boot storm); the next scheduled run resumes (0 = no check).',
};
SCHEMA['conv.embedGateCmd'] = {
  type: 'string',
  default: '',
  help: 'Shell command run before embedding work: exit 0 = go, exit 1 = wait and ask again, any other result = go (noted once). Empty = off.',
};
SCHEMA['conv.embedGateEveryS'] = {
  type: 'int',
  default: 60,
  min: 10,
  max: 3600,
  help: 'How often (seconds) conv.embedGateCmd is asked during an embedding pass and while waiting.',
};
SCHEMA['conv.profanityFilter'] = {
  type: 'bool',
  default: true,
  help: 'Mask profanity with […] in indexed conversation chunks and embeddings (off = keep raw text).',
};
SCHEMA['conv.profanityModel'] = {
  type: 'string',
  default: 'off',
  help: 'Optional local offensive-language model id run after the word list (off = word list only; install with `keyflip conv profanity-model install <id>`).',
};
SCHEMA['conv.profanityThreshold'] = {
  type: 'float',
  default: 0.8,
  min: 0,
  max: 1,
  help: 'Score threshold (0..1) at/above which the local profanity model masks a sentence with […] (default 0.8).',
};
SCHEMA['conv.raw'] = {
  type: 'bool',
  default: true,
  help: 'Keep the raw layer (conv-index/raw/): tool inputs and outputs, thinking text and other content the conversation index leaves out, scrubbed of secrets and personal data, each item stored once. Searched only with `conv search --raw` (MCP raw: true). Off = `conv index` leaves it as it is.',
};
SCHEMA['conv.backupDir'] = {
  type: 'string',
  default: '',
  help: 'Folder for backups of the conversation index, its pictures and files, pulled chats and archived sessions (empty = off). Absolute path, best on another disk; it is plain text there too, so not a folder that a cloud service copies. `conv index` makes one when the last is older than conv.backupEveryHours; `keyflip conv backup` makes one now.',
};
SCHEMA['conv.backupEveryHours'] = {
  type: 'int',
  default: 24,
  min: 1,
  max: 720,
  help: 'How old the last backup in conv.backupDir may be before an index run makes the next one (hours).',
};
SCHEMA['conv.backupKeep'] = {
  type: 'int',
  default: 7,
  min: 1,
  max: 365,
  help: 'How many backups stay in conv.backupDir. Unchanged files are shared between them; on a disk without hard links only two are kept.',
};
SCHEMA['conv.keepDeleted'] = {
  type: 'bool',
  default: true,
  help: 'Keep a conversation in the index after its source file is deleted (off = remove it from the next full build on). Remove one on purpose with: keyflip conv forget <id> --confirm.',
};
SCHEMA['conv.embedUrl'] = {
  type: 'string',
  default: '',
  help: 'Embedding endpoint URL for conversation RAG (empty = Ollama default http://localhost:11434/api/embed). Overridden by KEYFLIP_EMBED_URL.',
};
SCHEMA['conv.embedModel'] = {
  type: 'string',
  default: '',
  help: 'Embedding model id for conversation RAG (empty = bge-m3). Overridden by KEYFLIP_EMBED_MODEL.',
};
SCHEMA['conv.embedDims'] = {
  type: 'int',
  default: 0,
  min: 32,
  max: 4096,
  allowZero: true,
  help: 'Embedding vector size sent as `dimensions` (0 = model native size, else 32..4096). Changing it starts a separate vector space.',
};
SCHEMA['conv.searchSpace'] = {
  type: 'enum',
  values: ['auto', 'build', 'legacy'],
  default: 'auto',
  help: 'Which vector space answers semantic/hybrid search: auto (most embedded main-layer chunks, ties to legacy; when the server of that one gives no answer, the other one may), build, or legacy.',
};
SCHEMA['conv.bitsCandidates'] = {
  type: 'int',
  default: 0,
  min: 0,
  max: 20000,
  allowZero: true,
  help: 'Sign-bit prefilter candidates rescored exactly before ranking semantic search (0 = 0.5% of vectors, at least 3000). Higher keeps more of the full scan, lower is faster.',
};
SCHEMA['conv.imageEmbedUrl'] = {
  type: 'string',
  default: 'http://127.0.0.1:11435/api/embed',
  help: 'Qwen3-VL image embedding endpoint for `conv index --embed-images` and `conv search --images`. Must be loopback; images are never sent off this machine.',
};
SCHEMA['conv.imageEmbedModel'] = {
  type: 'string',
  default: 'Qwen/Qwen3-VL-Embedding-8B',
  help: 'Image embedding model id for `conv index --embed-images` (the vector space is keyed by it and the vector size).',
};
SCHEMA['conv.rerankUrl'] = {
  type: 'string',
  default: '',
  help: 'Reranker endpoint for `conv context` and `conv search --rerank`, such as http://127.0.0.1:11435/api/rerank of contrib/qwen3-vl/server.py (empty = off). Any server that scores each document for the query fits, a classifier too; the result is the fusion of its order and the search order. Must be loopback; chunk text is never sent off this machine.',
};
SCHEMA['conv.rerankModel'] = {
  type: 'string',
  default: '',
  help: 'Model id sent to conv.rerankUrl (empty = the model the server loaded).',
};
SCHEMA['conv.rerankCandidates'] = {
  type: 'int',
  default: 15,
  min: 5,
  max: 200,
  help: 'How many of the best search hits the reranker reads (5..200). 15 took about 4 seconds with Qwen3-VL-Reranker-8B on a Mac.',
};
SCHEMA['conv.rerankTimeoutMs'] = {
  type: 'int',
  default: 20000,
  min: 1000,
  max: 120000,
  help: 'How long one rerank request may take, in milliseconds. After that the search order is kept.',
};
SCHEMA['conv.queryInstruction'] = {
  type: 'string',
  default: '',
  help: 'Instruction sent with query embeddings only (never with documents). Empty uses the Qwen3-VL retrieval prompt when the model id contains Qwen3-VL-Embedding, otherwise none.',
};
SCHEMA['conv.embedMaskPii'] = {
  type: 'enum',
  values: ['auto', 'on', 'off'],
  default: 'auto',
  help: 'Mask personal data in text sent to an embedding endpoint: auto (on for non-loopback endpoints, off for loopback), on, or off.',
};
SCHEMA['conv.embedPiiCategories'] = {
  type: 'string',
  default: PII_DEFAULT_CATEGORIES.concat(['address']).join(','),
  help: 'Comma-separated PII categories masked before embedding when conv.embedMaskPii is active (default: all pii.DEFAULT_CATEGORIES plus address).',
};
SCHEMA['conv.piiCustom'] = {
  type: 'string',
  default: '',
  help: 'Comma-separated extra terms (such as person or company names) masked whole-word, case-insensitively before embedding when personal-data masking is active (empty = none). Person and company names are only masked when listed here.',
};
SCHEMA['ui.color'] = { type: 'bool', default: true, help: 'Colorize CLI output.' };
SCHEMA['usage.cacheTtlSeconds'] = {
  type: 'int',
  default: 60,
  min: 0,
  max: 3600,
  help: 'How long to cache per-account usage before refetching.',
};
SCHEMA['daemon.claudeUsageMinutes'] = {
  type: 'int',
  default: 5,
  min: 1,
  max: 120,
  help: 'keyflipd: how often every real Claude account is read through the usage ladder.',
};
SCHEMA['agent.switchTools'] = {
  type: 'string',
  default: 'kiro,codex,copilot,antigravity,qoder',
  help: 'Tools the keyflip agent moves to the next saved account when a fresh reading says the active one is spent (toolswitch.js). Empty = none.',
};
SCHEMA['qoder.authPaths'] = {
  type: 'string',
  default: '',
  help: 'Qoder provider slot (qoder.js): comma-separated files, relative to the home folder, that hold the Qoder login. Empty = a capture saves the account name and e-mail only and a switch is refused until this is set.',
};
SCHEMA['usage.sources'] = {
  type: 'bool',
  default: true,
  help: 'Read a Claude account the OAuth usage endpoint refuses from its saved claude.ai session, then from the rate-limit headers of one tiny call (claudesources.js).',
};
// The pacing model (`keyflip pace`, `keyflip run --account auto`, the keyflip agent).
SCHEMA['pace.hardStopPct'] = {
  type: 'int',
  default: 98,
  min: 50,
  max: 100,
  help: 'New jobs move off an account once its 5 h, weekly or (with --model) model pool is at this % (the account rests).',
};
SCHEMA['pace.reservePct'] = {
  type: 'int',
  default: 5,
  min: 0,
  max: 50,
  help: 'Weekly % kept back on every account; an account with this much or less left rests.',
};
SCHEMA['pace.switchOnLimit'] = {
  type: 'bool',
  default: false,
  help: 'Run every account to its real usage limit: no % threshold, reserve or safe-rate job cap (an account rests only at 100 %), and a usage-limit answer switches (headless jobs resume on the next account; the daemon and the StopFailure hook swap the CLI login). KEYFLIP_SWITCH_ON_LIMIT=1|0 overrides.',
};
SCHEMA['pace.resumeAfterSwitch'] = {
  type: 'bool',
  default: false,
  help: 'A terminal session of Claude Code that stopped at a usage limit goes on by itself after keyflip moved the login to another account (needs the Claude Code plugin; at most twice in 5 hours for a session, never back on an account it stopped on).',
};
SCHEMA['pace.jobBurnPctPerHour'] = {
  type: 'int',
  default: 2,
  min: 1,
  max: 50,
  help: 'Weekly % one headless job is expected to burn per hour; an account takes as many concurrent jobs as its safe rate carries (at least one).',
};
SCHEMA['pace.takeMorePct'] = {
  type: 'int',
  default: 20,
  min: 0,
  max: 100,
  help: 'Recommend "take more" when at least this much weekly % would be left unused at the reset at the current rate.',
};
SCHEMA['pace.urgencyHours'] = {
  type: 'int',
  default: 48,
  min: 1,
  max: 168,
  help: 'Within this many hours of the reset, quota that would expire unused gets a ranking boost.',
};
SCHEMA['pace.burnWindowHours'] = {
  type: 'int',
  default: 24,
  min: 1,
  max: 168,
  help: 'The burn rate is measured over the usage history of the last this many hours.',
};
SCHEMA['pace.startHoldSeconds'] = {
  type: 'int',
  default: 120,
  min: 10,
  max: 3600,
  help: 'A just-picked account counts as running one more job for this long, until the runner records the job.',
};
SCHEMA['pace.rateBackoffSeconds'] = {
  type: 'int',
  default: 120,
  min: 10,
  max: 3600,
  help: 'After a per-minute rate-limit 429, no new job starts on that account for this long (pacing on the same account).',
};
SCHEMA['pace.probeMinutes'] = {
  type: 'int',
  default: 15,
  min: 1,
  max: 1440,
  help: 'A spent-quota mark that a newer reading contradicts (every pool the job needs below the stop) rests the account only this long, doubling for each further such hit inside pace.probeResetHours, never past the mark itself.',
};
SCHEMA['pace.probeResetHours'] = {
  type: 'int',
  default: 6,
  min: 1,
  max: 168,
  help: 'Spent-quota hits on one account inside this many hours double the probe window of the next one.',
};
SCHEMA['pace.strategy'] = {
  type: 'enum',
  values: ['pace', 'use-it-or-lose-it'],
  default: 'pace',
  help:
    'How `keyflip run --account auto` picks: pace (safe rate with an urgency boost) or use-it-or-lose-it (the account ' +
    "whose weekly window resets soonest, among those with headroom; never the desktop app's account if another fits).",
};
// keyflip's own supervision agent (`keyflip agent run`). Its model runs on keysmith, never on a
// subscription login. agent.provider names a keyflip provider profile (base URL + key in the store).
SCHEMA['agent.intervalMinutes'] = {
  type: 'int',
  default: 10,
  min: 1,
  max: 240,
  help: 'How often the keyflip agent loop runs (health, renewals, quota, pace, desktop advice).',
};
SCHEMA['agent.model'] = {
  type: 'string',
  default: 'cheap',
  help: 'The keysmith alias (model name) the keyflip agent asks for its short advice. A cheap or free one.',
};
SCHEMA['agent.provider'] = {
  type: 'string',
  default: 'keysmith-agent',
  help: 'The keyflip provider profile (keyflip provider add) holding the keysmith gateway URL and a keysmith key, or a Claude API key. Never a subscription login.',
};
SCHEMA['agent.useModel'] = {
  type: 'bool',
  default: true,
  help: 'Ask the model for a one-line advice each tick. Off: the agent runs only its deterministic parts.',
};
SCHEMA['agent.models'] = {
  type: 'string',
  default: 'keysmith,ollama,claude-api',
  help: 'The order the agent tries its model sources: keysmith (agent.provider + agent.model), ollama (agent.ollamaModel), claude-api (agent.apiProvider + agent.apiModel). Never a subscription login.',
};
SCHEMA['agent.ollamaUrl'] = {
  type: 'string',
  default: 'http://127.0.0.1:11434/v1',
  help: 'The local Ollama (or any local OpenAI-compatible server) the agent falls back to.',
};
SCHEMA['agent.ollamaModel'] = {
  type: 'string',
  default: '',
  help: 'The local model the agent falls back to (e.g. qwen3:8b). Empty: the Ollama fallback is off.',
};
SCHEMA['agent.apiProvider'] = {
  type: 'string',
  default: 'claude-api',
  help: 'The keyflip provider profile holding a Claude API key (or a keysmith key for its claude-api sources): the last fallback.',
};
SCHEMA['agent.apiModel'] = {
  type: 'string',
  default: 'claude-haiku-5-5',
  help: 'The model asked through agent.apiProvider.',
};
SCHEMA['agent.summaryHour'] = {
  type: 'int',
  default: 21,
  min: 0,
  max: 23,
  help: 'Local hour after which the agent writes the daily summary (once a day; the model wording waits for a reachable model).',
};
SCHEMA['daemon.parts'] = {
  type: 'string',
  default: 'refresh,refresh-due,runner,agent,usage,claude-usage,limit-watch,compute',
  help: 'The parts keyflipd (dev.keyflip.daemon) runs: refresh, refresh-due, runner, agent, usage, limit-watch, compute, conv-index. compute (macOS only) samples the GPU once a minute. limit-watch only acts while pace.switchOnLimit is on. conv-index is added at `keyflip daemon start` when its own job was installed.',
};
SCHEMA['runner.processType'] = {
  type: 'enum',
  values: ['interactive', 'standard', 'background'],
  default: 'interactive',
  help: 'launchd ProcessType of the job that carries the runner (dev.keyflip.daemon, or dev.keyflip.runner on its own); every runner job inherits it. standard/background run jobs at a lower priority (PRI 20 or less). Takes effect at the next `keyflip daemon start` / `keyflip run install` (both refuse while runner jobs are running unless --force); any job that survives keeps its old class until it ends.',
};
SCHEMA['runner.maxRunHours'] = {
  type: 'float',
  default: null,
  min: 0,
  help: 'Default wall-clock ceiling (hours) for runner jobs before flagging over-ceiling (0 = no ceiling; null = per-tool table).',
};
SCHEMA['runner.keepDoneHours'] = {
  type: 'float',
  default: 12,
  min: 0,
  help: 'Hours a finished runner job record stays in `keyflip run list` before it moves to jobs-done/ (0 = archive at once).',
};
SCHEMA['runner.archiveDays'] = {
  type: 'float',
  default: 7,
  min: 0,
  help: 'Days after a job ends before the runner moves its jobs-done record to jobs-archive/; nothing is deleted (0 = archive at once).',
};
SCHEMA['log.slowCommandMs'] = {
  type: 'int',
  default: 5000,
  min: 0,
  max: 2147483647,
  help: 'Log one timing-only line for a command still running after this many milliseconds (0 = off); retain the newest 1000 lines.',
};
SCHEMA['runner.maxJobs'] = {
  type: 'int',
  default: 0,
  min: 0,
  max: 512,
  help: "Maximum concurrent top-level runner jobs (0 = no ceiling; max 512). Counts running jobs that are neither nested (submitted with KEYFLIP_JOB_ID of a live job) nor --light; excess jobs wait for a slot. Takes effect on the runner's next pass, no restart.",
};
SCHEMA['runner.idleMinutes'] = {
  type: 'float',
  default: 15,
  min: 0.01,
  max: 1440,
  help: 'Minutes over which a running job process group must use less than runner.idleCpuSec CPU seconds to become light. Takes effect on the next scheduling pass; never stops a job.',
};
SCHEMA['runner.idleCpuSec'] = {
  type: 'float',
  default: 2,
  min: 0,
  max: 86400,
  help: 'CPU seconds used by a whole running job process group during runner.idleMinutes: below this it becomes light (lightBy idle); above this an idle-light job counts against runner.maxJobs again.',
};
SCHEMA['runner.lightPatterns'] = {
  type: 'string',
  default: '',
  help: 'Comma-separated patterns; a job whose command matches one is light (does not count against runner.maxJobs) even without --light. Takes effect for jobs submitted after the change.',
};
SCHEMA['runner.orphanIdleMin'] = {
  type: 'int',
  default: 120,
  min: 0,
  max: 10080,
  help: 'Minutes an owner-gone runner job may stay silent (unchanged log and <5 s group CPU, outside a critical section) before scheduling an idle stop (0 = feature off).',
};
SCHEMA['runner.orphanGraceMin'] = {
  type: 'int',
  default: 10,
  min: 1,
  max: 240,
  help: 'Grace minutes after an owner-gone job is noticed idle before the runner stops its process group if no activity returns.',
};
SCHEMA['runner.slowPassSec'] = {
  type: 'float',
  default: 30,
  min: 0,
  max: 3600,
  help: "A runner idle or flag pass longer than this many seconds is written to the ledger as runner.slow, at most once in 10 minutes (0 = never). Takes effect on the runner's next stats write, within a minute.",
};
SCHEMA['runner.slowLoopMs'] = {
  type: 'int',
  default: 2000,
  min: 0,
  max: 600000,
  help: "A runner event loop that fires a timer more than this many milliseconds late is written to the ledger as runner.slow, at most once in 10 minutes (0 = never). Takes effect on the runner's next stats write, within a minute.",
};
SCHEMA['daemon.usageMinutes'] = {
  type: 'int',
  default: 30,
  min: 5,
  max: 1440,
  help: 'How often keyflipd reads every provider usage (keyflip quota --live).',
};
SCHEMA['daemon.convMinutes'] = {
  type: 'int',
  default: 30,
  min: 5,
  max: 1440,
  help: 'How often keyflipd refreshes the conversation index (part conv-index).',
};
SCHEMA['panel.codexbarProviders'] = {
  type: 'string',
  default: 'gemini,qoder,cursor,copilot,opencode,openrouter,groq,mistral,kilo',
  help: "CodexBar provider ids `keyflip quota --all --live` reads through CodexBar's CLI (when installed). Claude, Codex and Kiro are left out by default: keyflip manages their logins and CodexBar may refresh them.",
};
SCHEMA['panel.codexbarPath'] = {
  type: 'string',
  default: '',
  help: "Path to CodexBar's CLI. Empty: codexbar on PATH, else /Applications/CodexBar.app/Contents/Helpers/CodexBarCLI.",
};
SCHEMA['daemon.port'] = {
  type: 'int',
  default: 47821,
  min: 0,
  max: 65535,
  help: 'The loopback port of the keyflipd data endpoint and page (keyflip daemon ui). 0: no UI server.',
};
// Where the BACKGROUND chores (dream / distill / recall --answer) compute their summaries. The
// default keeps `claude -p`, i.e. the subscription; the point of these keys is that a chore does NOT
// have to be paid for with plan quota. llm.key_env is the NAME of an env var, never a secret value.
SCHEMA['llm.provider'] = {
  type: 'enum',
  values: ['claude', 'ollama', 'openai'],
  default: 'claude',
  help: 'What runs headless summaries: claude -p (subscription quota), ollama (local), openai (any OpenAI-compatible endpoint).',
};
SCHEMA['llm.model'] = {
  type: 'string',
  default: '',
  help: 'Model name for llm.provider (empty = the provider default).',
};
SCHEMA['llm.base_url'] = {
  type: 'string',
  default: '',
  help: 'Endpoint base URL for llm.provider, e.g. http://127.0.0.1:11434/v1 or https://gateway/v1 (empty = provider default).',
};
SCHEMA['llm.key_env'] = {
  type: 'string',
  default: '',
  help: 'NAME of the environment variable holding the endpoint API key. keyflip stores the name only — never the key.',
};
// llm.key_file is a PATH (FAB-5439): the key stays in that 0600 file and is read at every request.
// Only an absolute or ~/ path is accepted, so a key pasted where the path belongs is refused instead
// of being stored (and printed by `config get`) as if it were a path.
SCHEMA['llm.key_file'] = {
  type: 'string',
  pathOnly: true,
  default: '',
  help: 'PATH of a 0600 file holding the endpoint API key (absolute or ~/…). Read at every request; keyflip stores the path only — never the key. Wins over llm.key_env.',
};
// Failover proxy routing (#9/#10/#11). Cooldowns are per error KIND, so a brief
// overload parks an account for seconds while a billing block parks it for
// minutes; 0 disables that kind's cooldown. priority is a comma-separated list
// of account names tried before the LRU order.
SCHEMA['proxy.priority'] = {
  type: 'string',
  default: '',
  help: 'Comma-separated account names to try first in the failover proxy (empty = active, then least-recently-used).',
};
SCHEMA['proxy.maxWaitSeconds'] = {
  type: 'int',
  default: 10,
  min: 0,
  max: 120,
  help: 'Longest Retry-After the proxy will WAIT out and retry the same account before failing over (0 = always fail over).',
};
SCHEMA['proxy.maxParkSeconds'] = {
  type: 'int',
  default: 1800,
  min: 0,
  max: 86400,
  help: 'Maximum seconds an upstream Retry-After may park an account for non-auth/non-billing errors (0 = no cap beyond the 24 h limit).',
};
SCHEMA['proxy.parkProbeMinutes'] = {
  type: 'int',
  default: 15,
  min: 1,
  max: 1440,
  help: 'Minutes a quota or throttled proxy park must age before a newer cached usage reading with room releases it early.',
};
SCHEMA['proxy.debugHeaders'] = {
  type: 'bool',
  default: true,
  help: 'Add x-keyflip-account / x-keyflip-attempts / x-keyflip-failover headers to proxied responses.',
};
SCHEMA['proxy.tierFilter'] = {
  type: 'bool',
  default: true,
  help: 'Skip accounts whose plan cannot serve the requested model (e.g. a Free plan for an Opus request). Unknown tiers never block.',
};
SCHEMA['proxy.guard'] = {
  type: 'enum',
  values: ['off', 'report', 'mask', 'block'],
  default: 'off',
  help: 'What the failover proxy does with personal data and secrets in a request body before it leaves this machine: off, report (record labels and counts only), mask (replace each with [REDACTED:<label>]) or block (refuse the request). Images and files are not inspected.',
};
SCHEMA['proxy.guardCategories'] = {
  type: 'string',
  default: 'secret,email,phone,tckn,creditCard,iban',
  help: 'Comma-separated PII categories proxy.guard looks for (also known: passport, ipv4, ipv6, address). Patterns in pii-patterns.json always apply.',
};
SCHEMA['proxy.requireVirtualKey'] = {
  type: 'bool',
  default: false,
  help: 'Refuse every proxy request that carries no virtual key (`keyflip budget key create`), so a spend cap cannot be skipped by leaving the key out.',
};
SCHEMA['proxy.usdTryRate'] = {
  type: 'float',
  default: 0,
  min: 0,
  max: 1000000,
  help: 'Your own exchange rate, TRY for 1 USD, for TRY spend caps and amounts of the proxy (0 = not set; keyflip never fetches a rate).',
};
SCHEMA['proxy.translate'] = {
  type: 'bool',
  default: false,
  help: 'Let the proxy translate between OpenAI chat/completions or responses and Anthropic messages, in both directions, when the client and the active provider speak different ones. API-key and local providers only.',
};
SCHEMA['proxy.cache'] = {
  type: 'bool',
  default: false,
  help: 'Let the proxy answer a repeated request from <configDir>/cache instead of asking the provider again. Only the same request matches (key order, line endings and outer blanks aside). API-key and local providers only; answers that hold personal data or a secret are never stored.',
};
SCHEMA['proxy.cacheTtlSeconds'] = {
  type: 'int',
  default: 86400,
  min: 1,
  max: 2592000,
  help: 'How long a stored answer may be used, in seconds; older ones are deleted.',
};
SCHEMA['proxy.cacheMaxMegabytes'] = {
  type: 'int',
  default: 50,
  min: 1,
  max: 10000,
  help: 'Most disk space the stored answers may take, in megabytes; the oldest go first (at most 500 answers in any case).',
};
SCHEMA['cost.pricesSha256'] = {
  type: 'string',
  default: '',
  help: 'Expected sha-256 of the live price table. A refresh that does not match is refused (no auto-pinning).',
};
SCHEMA['cost.pricesUrl'] = {
  type: 'string',
  default: '',
  help: 'URL of the live price table (empty = the bundled LiteLLM list). Overridden by KEYFLIP_PRICES_URL.',
};
SCHEMA['proxy.cooldownQuotaSeconds'] = {
  type: 'int',
  default: 300,
  min: 0,
  max: 86400,
  help: 'Park a billing/quota-blocked account this long (seconds; 0 = no cooldown).',
};
SCHEMA['proxy.cooldownThrottledSeconds'] = {
  type: 'int',
  default: 60,
  min: 0,
  max: 3600,
  help: 'Park a rate-limited (429) account this long when upstream sends no Retry-After.',
};
SCHEMA['proxy.cooldownOverloadedSeconds'] = {
  type: 'int',
  default: 30,
  min: 0,
  max: 3600,
  help: 'Park an account after a 529 overloaded response this long.',
};
SCHEMA['proxy.cooldownAuthSeconds'] = {
  type: 'int',
  default: 900,
  min: 0,
  max: 86400,
  help: 'Park an account after a 401/403 auth failure this long (it needs a re-login).',
};
SCHEMA['proxy.cooldownServerSeconds'] = {
  type: 'int',
  default: 60,
  min: 0,
  max: 3600,
  help: 'Park an account after a 5xx server error this long.',
};
SCHEMA['backups.keep'] = {
  type: 'int',
  default: 3,
  min: 1,
  max: 100,
  help: 'Newest backups kept per kind before older copies become eligible for the Trash.',
};
SCHEMA['backups.trashAfterDays'] = {
  type: 'float',
  default: 7,
  min: 0,
  max: 365,
  help: 'Days an extra backup beyond backups.keep waits before moving to the Trash (0 = move immediately).',
};
SCHEMA['mcp.accountSwitch'] = {
  type: 'enum',
  values: ['off', 'agent', 'local'],
  default: 'off',
  ownerOnly: true,
  help:
    'Who may change the account over MCP (keyflip_switch and the other switching tools): off (nobody), agent (only ' +
    "keyflip's own agent, which then also leaves an account that is over its threshold), or local (every program " +
    'connected on this machine too, together three times in five hours). Never over HTTP. Can only be changed in a ' +
    'terminal, and undo, restore or a backup never bring an older value back.',
};
SCHEMA['mcp.staleCode'] = {
  type: 'enum',
  values: ['delegate', 'refuse', 'warn', 'off'],
  default: 'delegate',
  help: 'How `keyflip mcp` handles code changes on disk after server start: delegate (run each tool call through the current code on disk via `keyflip mcp call`), refuse (warn on all tools and refuse conversation-text tools), warn (warn on all tools, still run), or off (disable the check).',
};
SCHEMA['mcp.staleDelegateTimeoutSec'] = {
  type: 'int',
  default: 120,
  min: 5,
  max: 900,
  help: 'Seconds a stale `keyflip mcp` server waits for a delegated `keyflip mcp call` child before killing it and returning a retry error.',
};
SCHEMA['pools.copilotMonthlyLimit'] = {
  type: 'int',
  default: 0,
  min: 0,
  max: 100000,
  help: 'Monthly GitHub Copilot premium request limit for keyflip pools (0 = unknown, range 0..100000).',
};
SCHEMA['pools.kaggleCommand'] = {
  type: 'stringArray',
  default: [],
  help: 'argv that prints the weekly Kaggle GPU/TPU quota as one JSON line (ship: ["python3", "<keyflip>/scripts/kaggle-quota.py"]); empty = no Kaggle rows in `keyflip pools`.',
};
SCHEMA['pools.colabCommand'] = {
  type: 'stringArray',
  default: [],
  help: 'argv that prints one JSON line per Google account with its Colab units ({"account","unitsLeft","unitsUsed","expiresAt"} or {"account","error"}); empty = only readings entered with `keyflip pools record --source colab`.',
};
SCHEMA['pools.localIdlePct'] = {
  type: 'float',
  default: 10,
  min: 0,
  max: 100,
  help: "This Mac's GPU or Neural Engine counts as idle when it was busy less than this percent on average (default 10).",
};
SCHEMA['pools.localIdleMinutes'] = {
  type: 'int',
  default: 15,
  min: 3,
  max: 120,
  help: 'Minutes the average behind pools.localIdlePct covers (default 15).',
};
SCHEMA['pools.paceMinElapsed'] = {
  type: 'float',
  default: 0.25,
  min: 0,
  max: 1,
  help: 'Share of a weekly or monthly pool cycle that must have passed before `keyflip pools` judges its pace (default 0.25).',
};
SCHEMA['pools.paceAlarmUnusedPct'] = {
  type: 'float',
  default: 20,
  min: 0,
  max: 100,
  help: 'A resetting pool is a burn risk when at its current pace at least this percent would reset unused (default 20).',
};
SCHEMA['pools.parkPatterns'] = {
  type: 'patternMap',
  default: {},
  help: 'Extra limit patterns per pool source (pools.parkPatterns.<source>, JSON string array) that trigger `keyflip pools park --detect`: a bare number such as "429" matches only as a status token of its own (not inside 14290, an id, a path or a timestamp); any other text is a case-insensitive literal substring. Timeouts, connection errors and 502/503/504 never count as a limit, whatever the patterns say.',
};
SCHEMA['pools.kiroOrder'] = {
  type: 'string',
  default: '',
  help: 'Order in which `keyflip pools pick kiro` tries the Kiro API key accounts after the kiro-cli login: names separated by commas (empty, and the names left out: by name).',
};
SCHEMA['pools.allocations'] = {
  type: 'textMap',
  default: {},
  help: 'What each quota account is for, as a JSON object {"<source>" or "<source>:<account>": "text"}: `keyflip pools` shows the text on every row of the account, and an account named here that no reader knows gets a row saying so.',
};
SCHEMA['pools.reuseSeconds'] = {
  type: 'int',
  default: 300,
  min: 0,
  max: 86400,
  help: 'A recorded pool reading newer than this many seconds answers `keyflip pools` without starting the source command again (0 = always read).',
};
SCHEMA['pools.budgetSeconds'] = {
  type: 'int',
  default: 10,
  min: 1,
  max: 600,
  help: 'Seconds `keyflip pools` may spend reading each source before it answers from the last recorded reading (marked stale) instead.',
};

const PARK_PATTERNS_PREFIX = 'pools.parkPatterns.';
const PARK_SOURCE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const PROTO_KEYS = ['__proto__', 'constructor', 'prototype'];
const MAX_PARK_PATTERNS = 50;

function parkPatternSource(key) {
  if (typeof key !== 'string' || !key.startsWith(PARK_PATTERNS_PREFIX)) return null;
  const src = key.slice(PARK_PATTERNS_PREFIX.length);
  if (!PARK_SOURCE_RE.test(src) || PROTO_KEYS.indexOf(src) !== -1) return null;
  return src;
}

function validateStringArray(arr) {
  if (!Array.isArray(arr) || arr.length > MAX_PARK_PATTERNS) return false;
  for (let i = 0; i < arr.length; i++) {
    const s = arr[i];
    if (typeof s !== 'string' || s.length === 0 || s.length > MAX_STRING || CTRL.test(s)) return false;
  }
  return true;
}

function coerceStringArray(raw) {
  let arr;
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (typeof raw === 'string') {
    try {
      arr = JSON.parse(raw);
    } catch {
      throw new Error('expected a JSON array of strings');
    }
    if (!Array.isArray(arr)) throw new Error('expected a JSON array of strings');
  } else {
    throw new Error('expected an array of strings');
  }
  if (arr.length > MAX_PARK_PATTERNS) throw new Error('too many patterns (max ' + MAX_PARK_PATTERNS + ')');
  const out = [];
  for (let i = 0; i < arr.length; i++) {
    const s = arr[i];
    if (typeof s !== 'string' || s.length === 0) throw new Error('patterns must be non-empty strings');
    if (s.length > MAX_STRING) throw new Error('pattern too long (max ' + MAX_STRING + ' chars)');
    if (CTRL.test(s)) throw new Error('value contains control characters');
    out.push(s);
  }
  return out;
}

function clonePatternMap(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  Object.keys(obj)
    .sort()
    .forEach(function (k) {
      if (PROTO_KEYS.indexOf(k) !== -1) return;
      if (Array.isArray(obj[k])) out[k] = obj[k].slice();
    });
  return out;
}

function coercePatternMap(raw) {
  let obj;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    obj = raw;
  } else if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      throw new Error('expected a JSON object mapping source names to string arrays');
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error('expected a JSON object mapping source names to string arrays');
    }
  } else {
    throw new Error('expected a JSON object mapping source names to string arrays');
  }
  const out = {};
  Object.keys(obj)
    .sort()
    .forEach(function (k) {
      if (!PARK_SOURCE_RE.test(k) || PROTO_KEYS.indexOf(k) !== -1) {
        throw new Error("invalid pool source name: '" + k + "'");
      }
      out[k] = coerceStringArray(obj[k]);
    });
  return out;
}

// A text per pool account: {"<source>" or "<source>:<account>": "text"}. Same key shape as a pool key without its model.
const TEXT_MAP_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,31}(?::[^\s:]{1,80})?$/;
const MAX_TEXT_MAP = 100;
const MAX_TEXT_MAP_VALUE = 200;

function textMapProblem(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return 'expected a JSON object mapping accounts to texts';
  const keys = Object.keys(obj);
  if (keys.length > MAX_TEXT_MAP) return 'too many accounts (max ' + MAX_TEXT_MAP + ')';
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const v = obj[k];
    if (!TEXT_MAP_KEY_RE.test(k) || CTRL.test(k) || k.split(':').some((part) => PROTO_KEYS.indexOf(part) !== -1))
      return "invalid pool account: '" + k + "' (expected <source> or <source>:<account>)";
    if (typeof v !== 'string' || !v.trim()) return 'every account needs a non-empty text';
    if (v.length > MAX_TEXT_MAP_VALUE) return 'text too long (max ' + MAX_TEXT_MAP_VALUE + ' chars)';
    if (CTRL.test(v)) return 'value contains control characters';
  }
  return null;
}

function coerceTextMap(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      obj = null;
    }
  }
  const problem = textMapProblem(obj);
  if (problem) throw new Error(problem);
  return cloneTextMap(obj);
}

function cloneTextMap(obj) {
  const out = {};
  Object.keys(obj)
    .sort()
    .forEach(function (k) {
      out[k] = obj[k];
    });
  return out;
}

// A stored or default value handed out: a map is copied, so nobody changes the schema's default through it.
function cloneValue(schema, value) {
  if (schema.type === 'patternMap') return clonePatternMap(value);
  if (schema.type === 'textMap') return cloneTextMap(value);
  return value;
}

function configPath(ctx) {
  return path.join(ctx.configDir, NAME + '.json');
}
function hasKey(key) {
  return (
    (typeof key === 'string' && Object.prototype.hasOwnProperty.call(SCHEMA, key)) || parkPatternSource(key) !== null
  );
}
function schemaFor(key) {
  if (typeof key === 'string' && Object.prototype.hasOwnProperty.call(SCHEMA, key)) return SCHEMA[key];
  if (parkPatternSource(key) !== null) {
    return { type: 'stringArray', default: [], help: SCHEMA['pools.parkPatterns'].help };
  }
  throw new Error("unknown config key: '" + key + "' (see: keyflip config list)");
}

// Coerce a raw CLI STRING (or a native scalar) to the schema's typed value, or
// throw a human message. This is the single validation gate every write passes.
function coerce(schema, raw) {
  if (raw === null || raw === undefined) throw new Error('a value is required');
  if (schema.type === 'stringArray') return schema.pathOnly ? coercePathList(raw) : coerceStringArray(raw);
  if (schema.type === 'patternMap') return coercePatternMap(raw);
  if (schema.type === 'textMap') return coerceTextMap(raw);
  const s = String(raw);
  if (schema.type === 'bool') {
    const t = s.trim().toLowerCase();
    if (t === 'true' || t === '1' || t === 'yes' || t === 'on') return true;
    if (t === 'false' || t === '0' || t === 'no' || t === 'off') return false;
    throw new Error("expected a boolean (true/false), got '" + s + "'");
  }
  if (schema.type === 'int') {
    const t = s.trim();
    if (!/^-?\d+$/.test(t)) throw new Error("expected an integer, got '" + s + "'");
    const n = parseInt(t, 10);
    if (!Number.isSafeInteger(n)) throw new Error("integer out of range: '" + s + "'");
    if (typeof schema.min === 'number' && n < schema.min && !(schema.allowZero && n === 0))
      throw new Error((schema.allowZero ? 'must be 0 or >= ' : 'must be >= ') + schema.min + ' (got ' + n + ')');
    if (typeof schema.max === 'number' && n > schema.max)
      throw new Error('must be <= ' + schema.max + ' (got ' + n + ')');
    return n;
  }
  if (schema.type === 'float') {
    const t = s.trim();
    if (!/^-?(?:\d+\.?\d*|\.\d+)$/.test(t)) throw new Error("expected a number, got '" + s + "'");
    const n = Number(t);
    if (!Number.isFinite(n)) throw new Error("number out of range: '" + s + "'");
    if (typeof schema.min === 'number' && n < schema.min && !(schema.allowZero && n === 0))
      throw new Error((schema.allowZero ? 'must be 0 or >= ' : 'must be >= ') + schema.min + ' (got ' + n + ')');
    if (typeof schema.max === 'number' && n > schema.max)
      throw new Error('must be <= ' + schema.max + ' (got ' + n + ')');
    return n;
  }
  if (schema.type === 'enum') {
    const vals = schema.values || [];
    if (vals.indexOf(s) === -1) throw new Error('must be one of: ' + vals.join(', '));
    return s;
  }
  // string
  if (s.length > MAX_STRING) throw new Error('value too long (max ' + MAX_STRING + ' chars)');
  if (CTRL.test(s)) throw new Error('value contains control characters');
  // The value is NOT echoed: a key pasted where a path belongs must not reach the terminal either.
  if (schema.pathOnly && s && !isPathShaped(s))
    throw new Error('expected an absolute path (/… or ~/…); the value was not stored');
  return s;
}

// A list of paths: a JSON array, or plain text with commas between the paths. Every entry must be absolute.
function coercePathList(raw) {
  const plain = typeof raw === 'string' && raw.trim()[0] !== '[';
  const list = plain
    ? raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : raw;
  const out = coerceStringArray(list);
  if (!out.every(isPathShaped)) throw new Error('expected absolute paths (/… or ~/…); nothing was stored');
  return Array.from(new Set(out));
}

// The closed set of path shapes a pathOnly key accepts (the same rule as src/keyfile.js).
function isPathShaped(s) {
  return s === '~' || s.indexOf('~/') === 0 || path.isAbsolute(s);
}

// Is a NATIVE value read back from a (possibly tampered/hand-edited) file valid
// for its schema? Used by normalize() to DROP any stored override that no longer
// matches — so an out-of-range or wrong-typed value silently falls back to the
// default rather than poisoning a read.
function isValidStored(schema, value) {
  if (schema.type === 'bool') return typeof value === 'boolean';
  if (schema.type === 'int') {
    if (typeof value !== 'number' || !Number.isInteger(value)) return false;
    if (schema.allowZero && value === 0) return true;
    if (typeof schema.min === 'number' && value < schema.min) return false;
    if (typeof schema.max === 'number' && value > schema.max) return false;
    return true;
  }
  if (schema.type === 'float') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return false;
    if (typeof schema.min === 'number' && value < schema.min) return false;
    if (typeof schema.max === 'number' && value > schema.max) return false;
    return true;
  }
  if (schema.type === 'enum') return typeof value === 'string' && (schema.values || []).indexOf(value) !== -1;
  if (schema.type === 'stringArray')
    return validateStringArray(value) && (!schema.pathOnly || value.every(isPathShaped));
  if (schema.type === 'textMap') return textMapProblem(value) === null;
  if (schema.type === 'patternMap') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    return Object.keys(value).every(function (k) {
      return PARK_SOURCE_RE.test(k) && PROTO_KEYS.indexOf(k) === -1 && validateStringArray(value[k]);
    });
  }
  if (schema.pathOnly && typeof value === 'string' && value && !isPathShaped(value)) return false;
  return typeof value === 'string' && value.length <= MAX_STRING && !CTRL.test(value);
}

// Coerce parsed JSON into a null-prototype { knownKey: validValue } map: unknown
// keys ('__proto__', typos, files' stray keys) and invalid values are dropped.
function normalize(parsed) {
  const out = Object.create(null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
  Object.keys(parsed).forEach(function (key) {
    if (Object.prototype.hasOwnProperty.call(SCHEMA, key)) {
      if (isValidStored(SCHEMA[key], parsed[key])) {
        out[key] = cloneValue(SCHEMA[key], parsed[key]);
      }
      return;
    }
    const src = parkPatternSource(key);
    if (src !== null && validateStringArray(parsed[key])) {
      const merged = clonePatternMap(out['pools.parkPatterns']);
      merged[src] = parsed[key].slice();
      out['pools.parkPatterns'] = merged;
    }
  });
  return out;
}

const OWNER_FILE = '.config-owner.json';
const isOwnerOnly = (key) => !!(hasKey(key) && SCHEMA[key] && SCHEMA[key].ownerOnly);
const fileFor = (ctx, ownerOnly) => (ownerOnly ? path.join(ctx.configDir, OWNER_FILE) : configPath(ctx));

// The stored settings of one of the two files. A MISSING file is empty, a CORRUPT one THROWS, so a
// read-modify-write never silently clobbers the user's real config.
function load(ctx, ownerOnly) {
  const map = normalize(readJsonForWrite(fileFor(ctx, ownerOnly)));
  Object.keys(map).forEach(function (k) {
    if (isOwnerOnly(k) !== ownerOnly) delete map[k];
  });
  return map;
}

// Guarded read (never throws): missing OR corrupt -> empty overrides. Returns the
// null-prototype map of STORED overrides only (not merged with defaults).
function readAll(ctx) {
  const out = Object.create(null);
  [false, true].forEach(function (ownerOnly) {
    try {
      Object.assign(out, load(ctx, ownerOnly));
    } catch {
      /* the settings of that file have their defaults */
    }
  });
  return out;
}

function save(ctx, map, ownerOnly) {
  const out = {}; // key-sorted for stable diffs
  Object.keys(map)
    .sort()
    .forEach(function (k) {
      out[k] = map[k];
    });
  atomicWrite(fileFor(ctx, ownerOnly), JSON.stringify(out, null, 2), 0o600);
}

// get(ctx, key) -> the stored value if present (and valid), else the schema default.
function get(ctx, key) {
  const src = parkPatternSource(key);
  if (src !== null) {
    const map = readAll(ctx);
    const pm = map['pools.parkPatterns'];
    return pm && Object.prototype.hasOwnProperty.call(pm, src) ? pm[src].slice() : [];
  }
  const schema = schemaFor(key);
  const map = readAll(ctx);
  return cloneValue(schema, Object.prototype.hasOwnProperty.call(map, key) ? map[key] : schema.default);
}

// getAll(ctx) -> the merged EFFECTIVE map: every known key with its stored value
// or its default. Null-prototype.
function getAll(ctx) {
  const map = readAll(ctx);
  const out = Object.create(null);
  Object.keys(SCHEMA).forEach(function (key) {
    const s = SCHEMA[key];
    out[key] = cloneValue(s, Object.prototype.hasOwnProperty.call(map, key) ? map[key] : s.default);
  });
  return out;
}

// set(ctx, key, rawValue) -> validate + coerce against the SCHEMA, persist, and
// return the coerced typed value. Rejects unknown key / bad type / out-of-range.
function set(ctx, key, rawValue) {
  const src = parkPatternSource(key);
  if (src !== null) {
    const value = coerceStringArray(rawValue);
    const map = load(ctx, false); // throws (no write) if the file is corrupt
    const next = clonePatternMap(map['pools.parkPatterns']);
    next[src] = value.slice();
    map['pools.parkPatterns'] = clonePatternMap(next);
    save(ctx, map, false);
    return value.slice();
  }
  const schema = schemaFor(key);
  const value = coerce(schema, rawValue);
  const map = load(ctx, isOwnerOnly(key)); // throws (no write) if the file is corrupt
  map[key] = cloneValue(schema, value);
  save(ctx, map, isOwnerOnly(key));
  return cloneValue(schema, value);
}

// unset(ctx, key) -> remove the override so the key reverts to its default.
// Returns whether an override was actually present. Rejects unknown key.
function unset(ctx, key) {
  const src = parkPatternSource(key);
  if (src !== null) {
    const map = load(ctx, false);
    const pm = map['pools.parkPatterns'];
    const had = !!(pm && Object.prototype.hasOwnProperty.call(pm, src));
    if (had) {
      const next = clonePatternMap(pm);
      delete next[src];
      if (Object.keys(next).length) map['pools.parkPatterns'] = next;
      else delete map['pools.parkPatterns'];
      save(ctx, map, false);
    }
    return had;
  }
  schemaFor(key);
  const map = load(ctx, isOwnerOnly(key));
  const had = Object.prototype.hasOwnProperty.call(map, key);
  if (had) {
    delete map[key];
    save(ctx, map, isOwnerOnly(key));
  }
  return had;
}

// describe() -> a fresh, safe COPY of the schema for help/introspection (mutating
// the result never touches the live SCHEMA). Null-prototype.
function describe() {
  const out = Object.create(null);
  Object.keys(SCHEMA).forEach(function (key) {
    const s = SCHEMA[key];
    const d = {
      type: s.type,
      default: cloneValue(s, s.default),
      help: s.help,
    };
    if (typeof s.min === 'number') d.min = s.min;
    if (typeof s.max === 'number') d.max = s.max;
    if (s.allowZero) d.allowZero = true;
    if (s.values) d.values = s.values.slice();
    out[key] = d;
  });
  return out;
}

export { NAME, STRATEGIES, configPath, hasKey, coerce, get, getAll, set, unset, describe, readAll };
