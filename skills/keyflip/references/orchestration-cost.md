## Orchestration, cost, teams, policy, routing (strategic layer)

- **Orchestrator (job queue)** — `keyflip run-job "<prompt>" [--group g]` runs a prompt HEADLESS on the
  best-headroom account in an isolated config dir; `keyflip jobs [list|run|clear]`; `keyflip fanout
  "<prompt>" --accounts a,b,c` runs the same prompt across N accounts. This is authorized distributed
  execution on YOUR OWN accounts/machines — respect each account's ToS + rate limits. (MCP: `keyflip_jobs`
  (read), `keyflip_job_enqueue` / `keyflip_job_run` / `keyflip_fanout` need `confirm`; run/fanout spend quota.)
- **Cost intelligence** — `keyflip cost status` (utilization + $ where token totals are known — never
  inferred from a %), `keyflip cost predict <acct>` (time-to-limit), `keyflip cost by-project` (per-repo
  token/cost, priced per transcript line too), `keyflip cost rates [model]` (the billable card: cache read
  0.025x to 0.1x by model / 5m write 1.25x / 1h write 2x, a long-context tier only where the model has
  one, fast mode 2x on 5.x and 6x on 4.x), `keyflip cost prices [--refresh|--clear|--pin <sha256>]` (which price table
  the estimates use; `--refresh` is the ONLY command that touches the network). (MCP: `keyflip_cost_status`
  / `_cost_predict` / `_cost_by_project` / `_cost_rates` / `_cost_prices`, all read-only;
  `keyflip_cost_prices_refresh` needs `confirm`.)
- **Subscription tiers** — `keyflip tier` shows each account's plan (free/pro/max/max5x/max20x/team/
  enterprise) and where it came from; `keyflip tier <acct> <tier|auto>` pins or clears an override. The
  failover proxy skips an account whose plan cannot serve the requested model (only a KNOWN lower plan
  blocks; unknown tiers, non-Claude models and provider mode are permissive) and answers 503 before
  sending anything when every account refuses. `proxy.tierFilter=false` disables it. (MCP: `keyflip_tiers`
  read, `keyflip_tier_set` needs `confirm`.)
- **Team pool** — `keyflip team publish/pull --dir <shared> --pool <n> --passphrase-file <f>`: an ENCRYPTED
  shared credential pool with roles (owner sees all; member sees member-tagged). (MCP: `keyflip_team_members`
  (read), `keyflip_team_publish` / `_team_pull` / `_team_member_add` / `_team_member_remove` need `confirm`.)
- **Policy engine** — `keyflip policy allow|deny --cwd <dir> --account <a> [--group g]` constrains which
  account a directory/repo may use; ENFORCED on `keyflip <switch>` (override with `--force`). (MCP:
  `keyflip_policy_list` / `_policy_check` (read), `_policy_add` / `_policy_remove` need `confirm`.)
- **Vault backend** — `keyflip vault use op|bw|vault` stores credentials in 1Password / Bitwarden /
  HashiCorp Vault instead of the OS keychain. (MCP: `keyflip_vault_status` (read), `_vault_use` / `_vault_off`.)
- **Routing + cache** — `keyflip route set <model> <provider>` / `route arbitrage on` picks the cheapest
  provider per model; `keyflip cache status|purge` manages the response cache. (MCP: `keyflip_route_list` /
  `_cache_status` (read), `_route_set` / `_route_clear` / `_cache_purge` need `confirm`.)
- **Chat integrations** — `keyflip post --to <webhook> --status` posts a non-secret status to Slack/Discord.
  (MCP: `keyflip_post_status` needs `confirm`.)
- **Swarm** — `keyflip swarm run "<cmd>" --passphrase-file <f>` queues a command onto YOUR OWN enrolled
  fleet machines. Exec is defence-in-depth gated: it runs ONLY when the target operator (1) drains WITH
  CONSENT (`keyflip swarm drain --allow-exec`, off by default) AND (2) has EXEC-TRUSTED the sender
  (`keyflip swarm trust <machine>` — a curated allowlist; TOFU-pinning alone never grants exec, so a
  leaked passphrase can't enroll a rogue machine into RCE). Commands are an argv array (no shell),
  origin-authenticated (fail-closed). Authorized distributed ops on machines you enrolled — NOT a tool
  for third-party targets. `keyflip swarm ping <your-url>` = reachability. (MCP:
  `keyflip_swarm_run`/`_swarm_ping` need `confirm`, `keyflip_swarm_results` (read); the consent-gated
  exec drain + exec-trust are CLI-only.)
- **Settings (E4)** — `keyflip config set <key> <value>` is the one validated home for toggles.
  (MCP: `keyflip_config_list`/`_config_get` (read), `_config_set`/`_config_unset` need `confirm`.)
- **TUI (E5)** — `keyflip ui` is a full-screen dashboard: accounts, provider usage (`u`, from provusage —
  the multi-provider CodexBar-style monitor), fleet (`f`), and a searchable **command palette** (`p`) over
  the whole CLI surface so the user never has to memorize commands (safe read-only ones run on Enter; the
  rest are printed ready to paste). Interactive, CLI-only.
- **CodexBar bridge** — `keyflip codexbar` detects a locally-installed CodexBar (the menu-bar usage monitor)
  and aligns its tracked providers with what keyflip can read. Complementary (CodexBar monitors, keyflip
  manages); reads only CodexBar's non-secret provider list, never its stored tokens.
- **Brain (opt-in)** — `keyflip brain "<intent>"` turns plain-language intent into a PROPOSED plan of
  keyflip commands (via Gemini) that the human approves one step at a time. It is PROPOSE-ONLY (never
  executes; approved steps go through normal dispatch, so destructive ones still re-confirm) and OFF
  unless `KEYFLIP_BRAIN=1` + `GEMINI_API_KEY` are set. Outbound context is secret-scrubbed; only real
  catalog commands survive validation, and any step carrying args is treated as mutating. MCP:
  `keyflip_brain_propose` (read-only — returns the plan, runs nothing).
- **Surfaces (E1)** — `keyflip surfaces` detects other AI tools (Cursor/Gemini/Codex/Copilot/opencode/
  Aider) and their active account where readable — DETECTION ONLY, never reads/moves a secret. (MCP:
  `keyflip_surfaces` (read).)
- **License** — `keyflip license status|activate <file>` is offline plan management (Ed25519-signed,
  verified locally, no phone-home). The paywall is wired but **env-gated**: it enforces nothing
  unless `KEYFLIP_LICENSING=1` is set, so `keyflip license status` also reports whether it is
  enforcing (`paywall: on|off`) — a valid pro plan with the paywall off is normal, not broken.
  (MCP: `keyflip_license_status` (read), `keyflip_license_activate` needs `confirm`.)
