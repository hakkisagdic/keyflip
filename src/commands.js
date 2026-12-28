// commands.js — a machine-readable CATALOG of the keyflip CLI surface.
//
// One entry per user-facing command, derived from src/cli.js: the printed help
// lines in usage() and every `case` in the dispatch() switch. A TUI command
// PALETTE consumes this so commands are searchable instead of memorized.
//
// This module is PURE DATA + pure functions — it reads no files, no env, no
// home dir, and never touches (or stores) a secret. That makes it hermetic by
// construction: tests can require it with zero setup. Hidden/internal dispatch
// cases (`menu`, `__proxy-serve`) are intentionally excluded; the bare
// `keyflip <name|number>` account switch is surfaced as the synthetic entry
// "switch".
//
// Entry shape:
//   { name, group, usage, desc, aliases?, safe }
//   safe === true ONLY for read-only / no-arg commands that are safe to run
//   directly from a menu (status, list, usage, doctor, surfaces, sessions, ui…).
//   Anything mutating or requiring args is safe: false.

// Ordered group list. Every entry.group MUST be one of these.
const GROUPS = [
  'accounts',
  'providers',
  'sessions',
  'context',
  'transfer',
  'fleet',
  'orchestration',
  'cost',
  'policy',
  'config',
  'ui',
  'agents',
  'maintenance',
];

const CATALOG = [
  // ---- accounts ----
  {
    name: 'add',
    group: 'accounts',
    safe: false,
    usage: 'keyflip add [name] [--app] [--token <file|->]',
    desc: "Save the account(s) you're logged into — Claude Code and the desktop app.",
  },
  {
    name: 'setup',
    group: 'accounts',
    safe: false,
    usage: 'keyflip setup',
    desc: 'Lighter wizard: log in in Claude and auto-detect/capture each account.',
  },
  {
    name: 'onboard',
    group: 'accounts',
    safe: false,
    usage: 'keyflip onboard [--manual] [--sso] [--console]',
    desc: 'Full first-run: sign in per account, capture, point CLI+browser at it, sync chats.',
  },
  {
    name: 'login',
    group: 'accounts',
    safe: false,
    usage: 'keyflip login [name] [--email x] [--fresh|--manual|--long-lived] [--sso] [--console]',
    desc: 'Sign in via the official flow and capture it (isolated; current login untouched). --long-lived: a one-year CLI token.',
  },
  {
    name: 'logout',
    group: 'accounts',
    safe: false,
    usage: 'keyflip logout [--browser] [--desktop] [--close]',
    desc: 'Sign out of the live session(s); saved accounts are kept.',
  },
  {
    name: 'list',
    group: 'accounts',
    safe: true,
    usage: 'keyflip list [--usage]',
    desc: 'List saved accounts; --usage adds 5h/7d quota per account.',
  },
  {
    name: 'status',
    group: 'accounts',
    safe: true,
    usage: 'keyflip status',
    desc: 'Show which account each surface is on (CLI + desktop app).',
  },
  {
    name: 'switch',
    group: 'accounts',
    safe: false,
    usage:
      'keyflip <name|number> [--restart|--force] [--only cli|app|browser] [--browser] [--dry-run] [--no-verify] [--rollback-on-fail]',
    desc: "Switch every surface to that account (CLI, desktop app, the browser's claude.ai session; --only narrows it); --dry-run plans it, then every switch reads itself back.",
  },
  {
    name: 'next',
    group: 'accounts',
    safe: false,
    usage: 'keyflip next [--strategy best|next-available|soonest-reset] [--group <g>]',
    desc: 'Rotate to the next account — or pick by remaining quota.',
  },
  {
    name: 'remove',
    group: 'accounts',
    safe: false,
    usage: 'keyflip remove <name|number> [--force]',
    desc: 'Delete a saved account: its saved logins (CLI, desktop app, browsers) and their backups are removed for good.',
  },
  {
    name: 'browser',
    group: 'accounts',
    safe: false,
    usage: 'keyflip browser [status|logout|sync]',
    desc: 'Check/reset/restore the browser claude.ai account, which the Claude extension follows by itself.',
  },
  {
    name: 'kiro',
    group: 'accounts',
    safe: false,
    usage: 'keyflip kiro [status|list|capture [name]|switch <name|n>|check|usage|import <slug>|remove <name>]',
    desc: 'Kiro CLI (Keychain) + IDE (~/.aws/sso/cache) sessions: capture both, switch with --dry-run, read IDE usage.',
  },
  {
    name: 'chatgpt',
    group: 'accounts',
    safe: false,
    aliases: ['codex'],
    usage:
      'keyflip chatgpt [status|list|capture [name]|switch <name|n|email>|refresh|backups [restore <n|file>]|remove <name>]',
    desc: 'ChatGPT.app + Codex CLI share one login (~/.codex/auth.json): capture, switch and refresh it.',
  },
  {
    name: 'commandcode',
    group: 'accounts',
    safe: false,
    aliases: ['command-code'],
    usage:
      'keyflip commandcode [status|list|capture [name]|switch <name|n|user>|backups|restore <n|file>|remove <name>]',
    desc: 'Command Code (`cmd`) CLI + VS Code extension share ~/.commandcode/auth.json: capture, switch, and undo a switch from its backups.',
  },
  {
    name: 'qoder',
    group: 'accounts',
    safe: false,
    usage: 'keyflip qoder [status|list|capture|switch]',
    desc: 'Qoder slot: `keyflip qoder capture <name>` saves the signed-in account.',
  },
  {
    name: 'antigravity',
    group: 'accounts',
    safe: false,
    aliases: ['agy'],
    usage: 'keyflip antigravity [status|list|capture|switch|remove]',
    desc: 'Antigravity CLI (Keychain gemini/antigravity): save the current login, switch accounts, list saved ones.',
  },
  {
    name: 'grok',
    group: 'accounts',
    safe: false,
    usage: 'keyflip grok [status|capture [name]|switch <name|n>|restore|remove <name>]',
    desc: 'Grok CLI login: capture it, switch between saved accounts, restore or remove one.',
  },
  {
    name: 'qwen',
    group: 'accounts',
    safe: false,
    usage: 'keyflip qwen [status|capture [name]|switch <name|n>|restore|remove <name>]',
    desc: 'Qwen Code login: capture it, switch between saved accounts, restore or remove one.',
  },
  {
    name: 'kimi',
    group: 'accounts',
    safe: false,
    usage: 'keyflip kimi [status|capture [name]|switch <name|n>|restore|remove <name>]',
    desc: 'Kimi CLI login: capture it, switch between saved accounts, restore or remove one.',
  },
  {
    name: 'hermes',
    group: 'accounts',
    safe: false,
    usage: 'keyflip hermes [status|capture [name]|switch <name|n>|restore|remove <name>]',
    desc: 'Hermes Agent login: capture it, switch between saved accounts, restore or remove one.',
  },
  {
    name: 'droid',
    group: 'accounts',
    safe: false,
    usage: 'keyflip droid [status|capture [name]|switch <name|n>|restore|remove <name>]',
    desc: 'Factory Droid login: capture it, switch between saved accounts, restore or remove one.',
  },
  {
    name: 'amp',
    group: 'accounts',
    safe: false,
    usage: 'keyflip amp [status|capture [name]|switch <name|n>|restore|remove <name>]',
    desc: 'Sourcegraph Amp login: capture it, switch between saved accounts, restore or remove one.',
  },
  {
    name: 'kilocode',
    group: 'accounts',
    safe: false,
    usage: 'keyflip kilocode [status|capture [name]|switch <name|n>|restore|remove <name>]',
    desc: 'Kilo Code login: capture it, switch between saved accounts, restore or remove one.',
  },
  {
    name: 'enable',
    group: 'accounts',
    safe: false,
    usage: 'keyflip enable <name|number>',
    desc: 'Enable a saved account so next, autoswitch and the proxy may use it again.',
  },
  {
    name: 'disable',
    group: 'accounts',
    safe: false,
    usage: 'keyflip disable <name|number>',
    desc: 'Disable a saved account so rotation and failover skip it; the account stays saved.',
  },
  {
    name: 'launch-cmd',
    group: 'accounts',
    safe: false,
    aliases: ['launch-command'],
    usage:
      'keyflip launch-cmd <name|number> [--surface claude|codex|grok|qwen|kimi|hermes|droid|amp|kilocode|command-code] [--shell posix|powershell] [--prepare]',
    desc: 'Print the command that launches a tool as that account.',
  },
  {
    name: 'instance',
    group: 'accounts',
    safe: false,
    aliases: ['inst'],
    usage:
      'keyflip instance list [tool] | create <tool> <account> | launch <tool> <account> | focus <tool> <account> | kill <tool> <account> | harden [tool] [account] | enable-all <tool>',
    desc: 'Isolated per-account instances of an AI tool, so each account keeps its own login.',
  },
  {
    name: 'claude-profiles',
    group: 'accounts',
    safe: false,
    aliases: ['clp'],
    usage: 'keyflip claude-profiles <list|create|launch|focus|kill|enable-all>',
    desc: 'Isolated Claude Desktop instances per account (deprecated: now part of `instance`).',
  },

  // ---- providers ----
  {
    name: 'provider',
    group: 'providers',
    safe: false,
    usage:
      'keyflip provider catalog | add <id|name> [--base-url <url>] [--compat anthropic|openai] [--from <id>] [--key-file <f|->] | fork <src> <new> [--no-key] | list | models <id|name> | off',
    desc: 'Manage 3rd-party endpoints (relay/gateway/Bedrock/OpenRouter); a catalog preset needs only a key.',
  },
  {
    name: 'use',
    group: 'providers',
    safe: false,
    usage: 'keyflip use <name>',
    desc: 'Route Claude Code to that provider (no restart); provider off returns to your subscription.',
  },
  {
    name: 'gateway',
    group: 'providers',
    safe: false,
    usage: 'keyflip gateway status | off',
    desc: 'Show whether the Claude desktop app goes through a provider gateway, or take it back off.',
  },
  {
    name: 'desktop',
    group: 'providers',
    safe: false,
    usage: 'keyflip desktop gateway-experimental <provider>',
    desc: 'Experimental: route the Claude desktop app through a provider gateway.',
  },
  {
    name: 'speedtest',
    group: 'providers',
    safe: false,
    usage: 'keyflip speedtest [name]',
    desc: "Time a provider's endpoints and pick the fastest.",
  },
  {
    name: 'test',
    group: 'providers',
    safe: false,
    usage: 'keyflip test <provider> | --all',
    desc: "Fire one real request to check one or all providers' auth.",
  },
  {
    name: 'import-env',
    group: 'providers',
    safe: false,
    usage: 'keyflip import-env [<file>] [--dry-run] [--env]',
    desc: 'Import provider endpoints from a .env file or the environment.',
  },

  // ---- sessions ----
  {
    name: 'sessions',
    group: 'sessions',
    safe: true,
    usage:
      'keyflip sessions [--search T] [--here] | rebind | archive | export | assign | attribute | distill | compact',
    desc: 'Browse Claude Code conversations across all accounts; `attribute` guesses unassigned ones from the switch log.',
  },
  {
    name: 'threads',
    group: 'sessions',
    safe: true,
    usage:
      'keyflip threads [list] | create <slug> | add <slug> <id> [--chat] | show <slug> [--timeline] | open | where | suggest | mirror | drop',
    desc: 'One name for the sessions that are the same task across accounts (pointers, never copies).',
  },
  {
    name: 'retention',
    group: 'sessions',
    safe: true,
    usage: 'keyflip retention [--json] | fix [--confirm]',
    desc: 'Show which agent apps delete their own chat history and after how long; `fix --confirm` raises Claude Code to 36500 days.',
  },
  {
    name: 'resume',
    group: 'sessions',
    safe: false,
    usage: 'keyflip resume <n|id> [--run] [--as <account>]',
    desc: 'Resume a session in its dir; --as runs it under another account.',
  },
  {
    name: 'send',
    group: 'sessions',
    safe: false,
    usage: 'keyflip send <id> "<message>" [--as <account>] [--fork]',
    desc: 'Inject a message into a session to steer/continue it headlessly.',
  },
  {
    name: 'cowork',
    group: 'sessions',
    safe: true,
    usage: 'keyflip cowork [--search T]',
    desc: 'Browse Claude desktop Cowork sessions across all accounts.',
  },
  {
    name: 'chat',
    group: 'sessions',
    safe: true,
    usage: 'keyflip chat [--limit N | get <id>]',
    desc: 'Read claude.ai Chat of the active account (experimental).',
  },
  {
    name: 'refresh',
    group: 'accounts',
    safe: false,
    usage: 'keyflip refresh [account] [--all] [--json] | --schedule [--at 04:30] | --unschedule | --schedule-status',
    desc: 'Refresh stored OAuth tokens for every idle account before they expire — or put it on a nightly timer.',
  },
  {
    name: 'verify',
    group: 'accounts',
    safe: true,
    usage: 'keyflip verify [account] [--usage] [--live] [--json]',
    desc: 'Read each surface back the way its own app would: would a switch work right now?',
  },
  {
    name: 'health',
    group: 'accounts',
    safe: true,
    usage: 'keyflip health [--json]',
    desc: 'One row per provider, account and surface: login kind, expiry, last renewal, whether it renews without you, and the next action.',
  },
  {
    name: 'state',
    group: 'accounts',
    safe: true,
    usage: 'keyflip state [--json]',
    desc: 'What is going on now: active account per tool, runner jobs and critical sections, a pending switch and why it waits, the last 20 ledger events, and the login-health snapshot.',
  },
  {
    name: 'pace',
    group: 'accounts',
    safe: true,
    usage:
      'keyflip pace [--json] [--cached] [--model M] [--watch [--interval S]] | pace note <account> quota|rate | pace clear <account>|--all | pace hook <event>',
    desc: 'The pacing model: per account used, left, hours to reset, burn per hour, the safe rate and the recommendation (take more, normal, slow down, rest); which account takes the next job, and where the desktop app should be.',
  },
  {
    name: 'renew',
    group: 'accounts',
    safe: false,
    usage: 'keyflip renew --long-lived <account>',
    desc: 'One browser click for a one-year CLI token for that account, so it stops needing a sign-in.',
  },
  {
    name: 'restore-capture',
    group: 'accounts',
    safe: false,
    usage: 'keyflip restore-capture <account> --surface app|cli|browser [--from <date>] [--browser <id>] | --list',
    desc: 'Put back a saved login from its dated backup (the last 5 per account and surface are kept).',
  },
  {
    name: 'handover',
    group: 'accounts',
    safe: false,
    usage: 'keyflip handover <account> [--close-old] [--wait <seconds>]',
    desc: 'Open a second Claude window on that account (macOS clone, open -n) without closing the first; reports what moves and what stays; --close-old closes the old app only when it is idle.',
  },
  {
    name: 'consolidate',
    group: 'sessions',
    safe: false,
    usage: 'keyflip consolidate [--dry-run] [--watch] [--no-instances]',
    desc: "Sync every account's chat index (base app + clone User Data stores) so each shows all conversations; --dry-run prints the plan without writing (MCP: keyflip_consolidate_plan / keyflip_consolidate).",
  },
  {
    name: 'dream',
    group: 'sessions',
    safe: false,
    usage: 'keyflip dream [--older-than 30d] [--archive] [--apply] | schedule',
    desc: 'Consolidate old chats: distill (and optionally archive) them.',
  },
  {
    name: 'recall',
    group: 'sessions',
    safe: false,
    usage: 'keyflip recall "<query>" [--semantic] [--answer]',
    desc: 'Search your chats (BM25; --semantic embeddings; --answer synthesis).',
  },
  {
    name: 'conv',
    group: 'sessions',
    safe: true,
    aliases: ['conversations'],
    usage:
      'keyflip conv [list|search|show|context|status] [--account <name>] | search "<words>" --images | index [--embed|--embed-images] [--watch|--schedule] | export --all [--obsidian] --out <dir> | transfer <id> --to <tool>',
    desc: "Every local AI tool's chats in one shape: browse, search, RAG context, Obsidian/MD/HTML export, handoff.",
  },
  {
    name: 'foreign',
    group: 'sessions',
    safe: false,
    usage: 'keyflip foreign --list | <session-file> [--format md|html|json]',
    desc: "Find/normalize another agent's session (Cursor/opencode/Gemini/Qoder/Command Code/Aider).",
  },

  // ---- context (portable project memory in .keyflip/) ----
  {
    name: 'context',
    group: 'context',
    safe: true,
    aliases: ['ctx'],
    usage: 'keyflip context <init|status|show|decision add|task add|task set <id> <status>|sync ...>',
    desc: 'Tool-independent project memory that travels with the repo.',
  },
  {
    name: 'rules',
    group: 'context',
    safe: false,
    usage: 'keyflip rules <show|import|emit --to claude|cursor|agents|gemini [--write]>',
    desc: "Normalize this project's AI rule files into one model and re-emit per tool.",
  },
  {
    name: 'checkpoint',
    group: 'context',
    safe: true,
    aliases: ['checkpoints'],
    usage: 'keyflip checkpoint <list|create --summary "…"|latest|show <id>>',
    desc: 'Git-bound session-boundary snapshots.',
  },
  {
    name: 'handoff',
    group: 'context',
    safe: true,
    usage: 'keyflip handoff [--to <claude|cursor|kiro|opencode|windsurf|generic>]',
    desc: 'Print a continue-prompt so a new tool can resume this project.',
  },
  {
    name: 'memory',
    group: 'context',
    safe: true,
    usage: 'keyflip memory [show <key>|audit [--apply|--drop-copies]|check-dir <dir> [--near 0.5]]',
    desc: "Browse keyflip's distilled keepsakes, scan them for secrets, or audit a memory directory read-only (MCP: keyflip_memory_audit/_redact/_check_dir).",
  },

  // ---- transfer ----
  {
    name: 'share',
    group: 'transfer',
    safe: false,
    usage: 'keyflip share <name> [--no-secrets]',
    desc: 'Make a keyflip:// link; import it with keyflip import.',
  },
  {
    name: 'sync',
    group: 'transfer',
    safe: false,
    usage: 'keyflip sync [push|pull|test] --url <webdav> --passphrase-file <f>',
    desc: 'Encrypted cross-device sync.',
  },
  {
    name: 'export',
    group: 'transfer',
    safe: false,
    usage: 'keyflip export [file|-]',
    desc: 'Back up saved accounts to a file (contains secrets).',
  },
  {
    name: 'import',
    group: 'transfer',
    safe: false,
    usage: 'keyflip import <file|->',
    desc: 'Restore accounts from an export (--force overwrites).',
  },
  {
    name: 'migrate',
    group: 'transfer',
    safe: false,
    usage: 'keyflip migrate export/import <file> [--passphrase-file <f>] [--agents] [--agent-config]',
    desc: 'Move all accounts+providers+transcripts to a new machine and merge.',
  },
  {
    name: 'transfer',
    group: 'transfer',
    safe: false,
    usage: 'keyflip transfer serve [--receive] [--qr] | pull [<host>] --code X | push <host> --code X',
    desc: 'Live device-to-device account transfer over the LAN.',
  },

  // ---- fleet ----
  {
    name: 'fleet',
    group: 'fleet',
    safe: false,
    usage:
      'keyflip fleet init --dir <f> | discover | invite | join | announce on|off | push | status | switch <machine> <acct> | send-account | collect | keys | trust <machine> | panel',
    desc: 'Manage all your machines from one screen; discover on the LAN; pair with a one-time code.',
  },
  {
    name: 'swarm',
    group: 'fleet',
    safe: false,
    usage: 'keyflip swarm <run|ping|drain --allow-exec|results|trust <machine>>',
    desc: 'Run a command across your own enrolled fleet machines.',
  },
  {
    name: 'team',
    group: 'fleet',
    safe: false,
    usage: 'keyflip team <publish|pull|members|add-member|remove-member> --dir <f> --pool <n> --passphrase-file <f>',
    desc: 'Encrypted team pool with roles.',
  },

  // ---- orchestration / strategic layer ----
  {
    name: 'run-job',
    group: 'orchestration',
    safe: false,
    usage: 'keyflip run-job "<prompt>" [--group g] [--strategy best] [--mcp <set>]',
    desc: 'Run a prompt headless on the best-headroom account (isolated).',
  },
  {
    name: 'jobs',
    group: 'orchestration',
    safe: true,
    usage: 'keyflip jobs [list|run|clear]',
    desc: 'Manage the headless job queue.',
  },
  {
    name: 'fanout',
    group: 'orchestration',
    safe: false,
    aliases: ['fan-out'],
    usage: 'keyflip fanout "<prompt>" --accounts a,b,c',
    desc: 'Run the same prompt across N accounts.',
  },
  {
    name: 'route',
    group: 'orchestration',
    safe: true,
    usage: 'keyflip route <list|explain <model>|set <model> <provider>|clear|arbitrage on|off>',
    desc: 'Model routing/arbitrage across providers.',
  },
  {
    name: 'cache',
    group: 'orchestration',
    safe: true,
    usage: 'keyflip cache <status|purge>',
    desc: 'Response cache of the proxy (`proxy.cache`): status with what it saved in USD/TRY, or purge.',
  },
  {
    name: 'proxy',
    group: 'orchestration',
    safe: false,
    usage: 'keyflip proxy start [--wire] | stop | status | stats | routes [init] | explain [--model M]',
    desc: 'Command-started failover proxy (429/5xx → next account, Retry-After aware; optional proxy-routes.json rules, sticky sessions, model chain).',
  },
  {
    name: 'cooldown',
    group: 'orchestration',
    safe: true,
    usage: 'keyflip cooldown [clear <account>|--all]',
    desc: 'Which accounts are parked (cooldown/breaker) and the order the proxy would try.',
  },
  {
    name: 'tier',
    group: 'orchestration',
    safe: true,
    aliases: ['tiers'],
    usage: 'keyflip tier [<account> <tier|auto>]',
    desc: 'Subscription tier per account (Free≠Opus) and which model families the proxy may route to it; pin an override when auto-detection is wrong.',
  },
  {
    name: 'autoswitch',
    group: 'orchestration',
    safe: false,
    usage:
      'keyflip autoswitch [--threshold 95 --interval 60 --strategy next-available] | install | status | uninstall | --once | plan [--assume name=pct]',
    desc: 'Watch usage and auto-swap the CLI account at a threshold.',
  },
  {
    name: 'failover',
    group: 'orchestration',
    safe: false,
    usage: 'keyflip failover setup [--dry-run] | status | on | off',
    desc: 'API failover through keysmith (gmail API -> agy -> kiro-emu, monthly $ cap) when every Claude account is over the threshold.',
  },
  {
    name: 'run',
    group: 'orchestration',
    safe: false,
    usage:
      'keyflip run <name> [--mcp <set>] [-- args]  ·  keyflip run --owner <tool>:<name> [--critical-lock P] [--critical] [--cwd D] [--log F] [--label L] -- <cmd...>  ·  keyflip run --account auto|<name> [--model M] -- claude -p "…"  ·  keyflip run list|status|logs|wait|stop|critical|orphans-at-risk|install|service',
    desc: 'Parallel session: run Claude as that account in this terminal only. With --owner: run a long job under the keyflip runner (launchd dev.keyflip.runner), outside every agent app, so it survives the app quitting for a switch — for any tool (claude, kiro, agy, qoder, cursor, codex, script…).',
  },
  {
    name: 'pools',
    group: 'orchestration',
    safe: true,
    usage:
      'keyflip pools [--fresh] [--json] | pick <source> [--json] | parked [--json] | park <key> (--until <iso>|--detect) [--reason <text>] --by <who> | unpark <key> --by <who> | history [--weeks N] | watch | record <tool> <account> <pool> --used N',
    desc: 'Every quota pool on the machine in one reading (including GitHub Copilot monthly premium requests and parked pools), used first; park/unpark exhausted pools until reset; history shows burned-unused quota.',
  },
  {
    name: 'limit',
    group: 'orchestration',
    safe: false,
    usage: 'keyflip limit detect|next|switch|watch|status [--file F] [--from <account>]',
    desc: 'Run-to-limit tools: detect a usage-limit answer, pick the next account and move the session to it.',
  },
  {
    name: 'daemon',
    group: 'orchestration',
    safe: false,
    usage: 'keyflip daemon start|stop|status|logs|ui',
    desc: 'keyflipd: one launchd agent runs the refresh daemon, the runner, the agent loop and the usage readers.',
  },
  {
    name: 'agent',
    group: 'orchestration',
    safe: false,
    usage:
      'keyflip agent <status [--json]|rehearse [--to <acct>] [--dry-run]|abort|ab|switch [<account>]|ask "<request>">',
    desc: 'Desktop switch agent control, rehearsal and A/B replay.',
  },
  {
    name: 'hook',
    group: 'orchestration',
    safe: false,
    usage: 'keyflip hook <desktop-notice|install --desktop-notice|uninstall --desktop-notice>',
    desc: 'Claude Code pre-restart warning hook.',
  },
  {
    name: 'brain',
    group: 'orchestration',
    safe: false,
    usage: 'keyflip brain "<intent>"',
    desc: 'Opt-in: turn a plain-language intent into a proposed plan of keyflip steps you approve one by one.',
  },
  {
    name: 'ledger',
    group: 'orchestration',
    safe: true,
    usage:
      'keyflip ledger [query] [--since 2h] [--tool T] [--kind K] [--owner X] [--account A] | calls [--days 30] [--json]',
    desc: 'Query the append-only ledger of what keyflip did: jobs, switch steps, captures, renewals, autoswitch ticks. calls: how often each command and MCP tool was used.',
  },

  // ---- cost ----
  {
    name: 'usage',
    group: 'cost',
    safe: true,
    usage: 'keyflip usage [--history]',
    desc: 'Per-account usage; --history adds trend + autoswitch/failover events.',
  },
  {
    name: 'quota',
    group: 'cost',
    safe: true,
    usage:
      'keyflip quota [--json] [--live] | record <tool> <account> <pool> --used N [--left N] [--resets ISO] --source ui|manual',
    desc: 'Unified quota table across Claude, Codex, Kiro, Antigravity, Gemini, Copilot, Qoder, opencode, keysmith and API credits (used first): every row is a reading with its source and age, or the reason there is none. --live also asks the network and CLI readers.',
  },
  {
    name: 'cost',
    group: 'cost',
    safe: true,
    usage: 'keyflip cost [status|predict <acct>|by-project|rates [model]|prices [--refresh|--clear|--pin <sha256>]]',
    desc: 'Spend/utilization, time-to-limit, per-repo attribution, billable rate cards (cache tiers, long context, fast mode), and the self-updating price table.',
  },
  {
    name: 'api',
    group: 'cost',
    safe: false,
    usage: 'keyflip api <add|set|orgs|status|remove|test>',
    desc: 'The monthly Claude Console API credit a Max/Team plan grants its linked org; an Admin key reads usage, individual orgs track the balance by hand.',
  },
  {
    name: 'codexbar',
    group: 'cost',
    safe: true,
    usage: 'keyflip codexbar',
    desc: 'Bridge to a locally-installed CodexBar usage monitor (aligns tracked providers; reads no secrets).',
  },
  {
    name: 'budget',
    group: 'cost',
    safe: true,
    usage: 'keyflip budget [status|set <acct> --5h N --7d N|clear <acct>|key <list|create|revoke|boost> …]',
    desc: 'Usage ceilings with breach/near-breach alerts; virtual proxy keys with a spend cap (USD/TRY), a request limit and a temporary boost.',
  },
  {
    name: 'llm',
    group: 'cost',
    safe: true,
    usage:
      'keyflip llm [status|set --provider claude|ollama|openai [--model M] [--base-url U] [--key-env NAME]|test [--timeout ms]|off]',
    desc: 'Which model runs the chores (dream/distill/recall) — and whose quota they burn.',
  },

  // ---- policy ----
  {
    name: 'policy',
    group: 'policy',
    safe: true,
    usage: 'keyflip policy <list|allow|deny|remove|default|check> [--cwd D --account A]',
    desc: 'Constrain which account a directory may use.',
  },
  {
    name: 'group',
    group: 'policy',
    safe: true,
    aliases: ['groups'],
    usage: 'keyflip group [list|members <g>|tag <acct> <g…>|untag <acct> <g>]',
    desc: 'Tag accounts into pools; next --group rotates within one.',
  },
  {
    name: 'link',
    group: 'policy',
    safe: false,
    usage: 'keyflip link [name|--remove]',
    desc: 'Map this directory to an account for run.',
  },

  // ---- config ----
  {
    name: 'config',
    group: 'config',
    safe: true,
    usage: 'keyflip config <get <key>|set <key> <val>|list|unset <key>>',
    desc: 'Centralized keyflip settings.',
  },
  {
    name: 'settings',
    group: 'config',
    safe: true,
    usage: 'keyflip settings [show | get <k> | set <k> <v>]',
    desc: 'View/edit ~/.claude/settings.json (rides migrate to other machines).',
  },
  {
    name: 'notify',
    group: 'config',
    safe: true,
    usage: 'keyflip notify [status|set --webhook URL --events a,b,c|test|off]',
    desc: 'Push alerts on quota/switch/fleet-reply.',
  },
  {
    name: 'post',
    group: 'config',
    safe: false,
    usage: 'keyflip post --to <webhook> [--status]',
    desc: 'Post status/events to a Slack/Discord/generic webhook.',
  },
  {
    name: 'vault',
    group: 'config',
    safe: true,
    usage: 'keyflip vault <status|use op|bw|vault|off>',
    desc: 'Store credentials in 1Password / Bitwarden / HashiCorp Vault.',
  },
  {
    name: 'mcpreg',
    group: 'config',
    safe: true,
    usage: 'keyflip mcpreg [add|list|surfaces|enable|disable|import|set]',
    desc: 'Manage MCP servers once, project into every agent keyflip can write.',
  },
  {
    name: 'shell-init',
    group: 'config',
    safe: false,
    usage: 'keyflip shell-init <bash|zsh|fish>',
    desc: 'Print a shell hook so cd auto-activates the pinned account.',
  },

  // ---- ui ----
  {
    name: 'ui',
    group: 'ui',
    safe: true,
    usage: 'keyflip ui',
    desc: 'Full-screen TUI dashboard (accounts + usage + fleet).',
  },
  {
    name: 'panel',
    group: 'ui',
    safe: false,
    usage: 'keyflip panel [--open]',
    desc: 'Open a local web dashboard: accounts, quotas, providers, sessions, keepsakes.',
  },
  {
    name: 'menubar',
    group: 'ui',
    safe: false,
    usage: 'keyflip menubar [--install]',
    desc: 'Menu-bar/tray plugin (macOS xbar/SwiftBar, Linux Argos/kargos): glanceable account+quota.',
  },
  {
    name: 'launcher',
    group: 'ui',
    safe: false,
    usage: 'keyflip launcher alfred [--query <text> | --run <name> | --next]',
    desc: 'Launcher integration (Alfred Script Filter JSON + in-place switch/rotate; never closes apps).',
  },
  {
    name: 'statusline',
    group: 'ui',
    safe: false,
    usage: 'keyflip statusline install|uninstall',
    desc: 'Show the active account + quota in the Claude Code prompt (status line).',
  },

  // ---- agents (other AI tools) ----
  {
    name: 'agents',
    group: 'agents',
    safe: true,
    usage: 'keyflip agents',
    desc: "List other agents' memory + config keyflip can carry (Cursor/Gemini/Codex).",
  },
  {
    name: 'surfaces',
    group: 'agents',
    safe: true,
    usage: 'keyflip surfaces [list]',
    desc: 'Detect which AI tools are present + their active account.',
  },
  {
    name: 'skill',
    group: 'agents',
    safe: false,
    usage: 'keyflip skill add <owner/repo|./dir|file.tgz> | sync | list | remove <name> | agents',
    desc: 'Install/manage skills across every agent on this machine.',
  },
  {
    name: 'mcp',
    group: 'agents',
    safe: false,
    usage: 'keyflip mcp [--setup|--register|call]',
    desc: 'MCP server over stdio for agents (--setup shows the config; call runs one tool from stdin JSON).',
  },
  {
    name: 'install-skill',
    group: 'agents',
    safe: false,
    usage: 'keyflip install-skill [--check]',
    desc: 'Install the keyflip skill into every agent on this machine.',
  },
  {
    name: 'exceptions',
    group: 'agents',
    safe: true,
    usage: 'keyflip exceptions [--open] [--json]',
    desc: 'List recorded agent exceptions (needs-relogin, desktop-pending-long, ui-only-quota, all-exhausted, …).',
  },

  // ---- maintenance ----
  {
    name: 'doctor',
    group: 'maintenance',
    safe: true,
    usage: 'keyflip doctor [--history]',
    desc: 'Diagnose config, login and endpoint reachability (--history also scans old commits).',
  },
  {
    name: 'freshness',
    group: 'maintenance',
    safe: true,
    aliases: ['age'],
    usage: 'keyflip freshness [--json]',
    desc: 'How old every saved login is: CLI token (renewable) and each claude.ai sign-in (28-day, human-only), plus "Sign in again" detection.',
  },
  {
    name: 'scrub-history',
    group: 'maintenance',
    safe: false,
    usage: 'keyflip scrub-history [--apply] [--include-tracked] [--max-blobs N]',
    desc: 'Find secrets still reachable in the state-repo history; --apply removes them after a bundle backup.',
  },
  {
    name: 'secrets',
    group: 'maintenance',
    safe: true,
    usage:
      'keyflip secrets [list [--alarms]] | tolerate <path> [--kind K] [--note "..."] | untolerate <path> [--kind K]',
    desc: 'Decide which history findings are expected: ends the alarm and the rotation nag, never the clean-up.',
  },
  {
    name: 'chains',
    group: 'maintenance',
    safe: true,
    usage: 'keyflip chains [account] [--tighten [--apply]]',
    desc: 'Map what each login is made of: who can renew each part, what is stale, shared or world-readable.',
  },
  {
    name: 'backup',
    group: 'maintenance',
    safe: false,
    usage: 'keyflip backup [now|list|restore <n>|prune]',
    desc: 'Snapshot keyflip metadata (no secrets).',
  },
  {
    name: 'versioning',
    group: 'maintenance',
    safe: true,
    usage: 'keyflip versioning [on|off]',
    desc: 'Toggle auto-versioning of config (on by default; secrets never committed).',
  },
  {
    name: 'history',
    group: 'maintenance',
    safe: true,
    usage: 'keyflip history',
    desc: 'Show the git-versioned config change history.',
  },
  {
    name: 'log',
    group: 'maintenance',
    safe: true,
    aliases: ['auditlog'],
    usage: 'keyflip log [--tail N] [--grep S] [--since ISO]',
    desc: 'View the action/audit log.',
  },
  { name: 'undo', group: 'maintenance', safe: false, usage: 'keyflip undo', desc: 'Undo the last config change.' },
  {
    name: 'restore',
    group: 'maintenance',
    safe: false,
    usage: 'keyflip restore <ref>',
    desc: 'Roll config back to a specific ref.',
  },
  {
    name: 'license',
    group: 'maintenance',
    safe: true,
    usage: 'keyflip license <status|activate <file>>',
    desc: 'Offline license (open-core; paid tiers).',
  },
  {
    name: 'upgrade',
    group: 'maintenance',
    safe: false,
    usage: 'keyflip upgrade',
    desc: 'Update keyflip itself (auto-detects the install method).',
  },
  {
    name: 'reset',
    group: 'maintenance',
    safe: false,
    usage: 'keyflip reset [--soft] [--logout [--no-desktop]]',
    desc: 'Factory reset: delete all keyflip data.',
  },
  {
    name: 'uninstall',
    group: 'maintenance',
    safe: false,
    usage: 'keyflip uninstall [--purge]',
    desc: 'Remove keyflip from this machine (auto-detects the install).',
  },
  {
    name: 'version',
    group: 'maintenance',
    safe: true,
    aliases: ['--version', '-v'],
    usage: 'keyflip version',
    desc: 'Print the keyflip version.',
  },
  {
    name: 'help',
    group: 'maintenance',
    safe: true,
    aliases: ['--help', '-h'],
    usage: 'keyflip help',
    desc: 'Show the full command reference.',
  },
];

// Name -> entry index, on a null-prototype object so inherited keys
// ('__proto__', 'constructor', 'toString', …) can never resolve to an entry.
const INDEX = Object.create(null);
for (let i = 0; i < CATALOG.length; i++) {
  const e = CATALOG[i];
  INDEX[e.name] = e;
  if (Array.isArray(e.aliases)) {
    for (let j = 0; j < e.aliases.length; j++) INDEX[e.aliases[j]] = e;
  }
}

// get(name) -> entry | null. Null-proto safe: unknown names and inherited
// property names (e.g. '__proto__') return null.
function get(name) {
  if (typeof name !== 'string') return null;
  const hit = INDEX[name];
  return hit || null;
}

// search(query) -> filtered CATALOG. Case-insensitive substring match over
// name + aliases + desc. Empty / whitespace-only query returns all entries.
function search(query) {
  const q = (typeof query === 'string' ? query : '').trim().toLowerCase();
  if (!q) return CATALOG.slice();
  return CATALOG.filter(function (e) {
    if (e.name.toLowerCase().indexOf(q) !== -1) return true;
    if (e.desc.toLowerCase().indexOf(q) !== -1) return true;
    if (Array.isArray(e.aliases)) {
      for (let j = 0; j < e.aliases.length; j++) {
        if (String(e.aliases[j]).toLowerCase().indexOf(q) !== -1) return true;
      }
    }
    return false;
  });
}

// byGroup() -> { group: [entries] }, ordered by GROUPS, only groups with entries.
function byGroup() {
  const out = Object.create(null);
  for (let g = 0; g < GROUPS.length; g++) {
    const group = GROUPS[g];
    const entries = CATALOG.filter(function (e) {
      return e.group === group;
    });
    if (entries.length) out[group] = entries;
  }
  return out;
}

export { CATALOG, GROUPS, search, byGroup, get };
