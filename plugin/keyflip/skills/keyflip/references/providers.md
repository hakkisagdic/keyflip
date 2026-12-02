## Third-party endpoints (providers) — relays, gateways, Bedrock, OpenRouter

Accounts are OAuth subscriptions; **providers** point Claude Code at a different
API endpoint by patching `~/.claude/settings.json` env (Claude hot-reloads it —
no restart). Use when the user wants a relay/gateway/custom base URL, or is out of
subscription quota but has an API key.

```bash
keyflip provider catalog      # 19 presets (Z.AI, Zhipu, Kimi, DeepSeek, MiniMax, Qwen, Ark,
                              # OpenRouter, OpenAI, Gemini, xAI, Mistral, Groq, Together,
                              # Fireworks, Anthropic, local Ollama / LM Studio / llama.cpp)
keyflip provider add <id> --key-file -        # a preset needs only the key — URL/models come from it
keyflip provider add <name> --from <id> --key-file -   # preset under the user's own name
keyflip provider add <name> --base-url <url> --key-file <file|->  # key via stdin, never argv
keyflip provider fork <src> <new> [--no-key]  # duplicate a provider config (copies key unless --no-key)
keyflip provider models <id|name>   # GET /v1/models: what does it actually serve? (key never printed)
keyflip use <name>            # route Claude Code to it (no restart)
keyflip provider off          # back to the subscription (OAuth)
keyflip provider list         # which providers exist / which is active
keyflip speedtest <name>      # pick the fastest of a provider's endpoints
keyflip test <name>           # one real request → auth ok? (auth/network/4xx/5xx)
keyflip test --all [--json]   # test every saved provider in parallel (max 4; non-zero exit if any fail)
keyflip doctor                # health check: secrets-in-git, orphaned sessions, versioning, config, login, endpoints, desktop app session, live auto-update state of the app + clones, and the BACKGROUND-SERVICE INVENTORY — per job: installed / actually held by launchd or cron / when it last wrote output (MCP: keyflip_doctor, `services[]`)
keyflip doctor --history      # + scan every blob the state repo ever committed: a secret in an OLD commit (MCP: keyflip_history_audit)
keyflip scrub-history [--apply]  # remove them from history (dry run by default; git-filter-repo + bundle backup)
keyflip secrets [list [--alarms]] | tolerate <path> [--kind K] [--note "..."] | untolerate <path>   # which findings the user has declared EXPECTED: mutes the alarm + rotation nag, never the scrub (MCP: keyflip_secrets_policy / _tolerate)
keyflip chains [account] [--tighten [--apply]]   # what each login is MADE of: which store each capture came from, who can renew each part, what is stale / shares one store / is world-readable (MCP: keyflip_chains)
keyflip refresh [account|--all] [--json]   # revive stored OAuth tokens; REFUSES (changed:false) while a Claude session holds one
keyflip refresh --schedule [--at 04:30] | --unschedule | --schedule-status   # the same revival nightly, unattended (launchd/cron) — calls no model, spends no quota
keyflip freshness [--json]    # (alias: age) how old each saved login is: cli token (renewable) + app/browser claude.ai sign-in (fixed 28 days, human-only) + any "Sign in again" (session_stale_relogin) refusal — learns the refused age, reads timestamps never cookie values
```

`status` shows the active provider. Switching a provider does NOT change the OAuth
account; `keyflip provider off` restores it. Never put an API key in argv — use
`--key-file -` (stdin) or a file. A provider's `compat` matters: `anthropic`
endpoints can back Claude Code directly; `openai` ones (OpenAI/Gemini/Groq/local
servers) need an Anthropic-compatible shim — `provider use` warns for those, so
relay the warning to the user instead of promising it will work. MCP:
`keyflip_provider_catalog` (read-only), `keyflip_provider_models` (read-only
network), `keyflip_provider_add` with `catalog_id` (confirm-gated, key never
crosses MCP).
