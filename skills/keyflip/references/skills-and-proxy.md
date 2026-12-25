## Contents

- Skill & proxy CLI commands
- Cross-agent skill install rules & `install-skill`
- Failover proxy rules, retries & cooldowns
- Declarative routing (`proxy-routes.json`) & custom router
- Subscription plans (`tier`) & cost estimation / price table

## Installing skills & the failover proxy

```bash
keyflip skill agents                  # every agent skill dir keyflip can write + which are present (●)
keyflip skill add owner/repo          # install any skill from GitHub (or ./dir, or file.tgz) into every detected agent
keyflip skill add ./dir --agents claude,cursor   # or only the agents the user names
keyflip skill sync                    # re-apply each skill's recorded source; a copy the user edited is LEFT ALONE
keyflip skill list | remove <name>    # per-target state (✓ ok / ✎ edited / ✗ missing); removes only keyflip's copies
keyflip skill remove <name> --yes     # non-interactive: add/remove write into agents' dirs, so they ask first

keyflip proxy start --wire            # command-started localhost proxy; wires Claude Code to it
keyflip proxy status | stats          # is it up? request/token/cache totals + estimated spend + live route order
keyflip proxy stop                    # stops it and unwires
keyflip proxy routes [init]           # declarative proxy-routes.json (rules/sticky/fallback/transforms) + a valid starter
keyflip proxy explain --model M [--tokens N] [--user U]   # where THIS request would go, and why (nothing sent)
keyflip cooldown                      # route order + which accounts are parked (cooldown kind/seconds)
keyflip cooldown clear <acct>|--all   # release parked accounts now
keyflip tier [<acct> <tier|auto>]     # each account's plan + whether a model may route to it
```

Skills are **written into every agent on the machine that reads one** — the target
is the tool's own home (`~/.cursor/skills`, `~/.kiro/skills`, `~/.agents/skills`, …),
so a tool that is not installed is never given a directory. Four rules the agent
must respect when asked to install a skill:

- **Read the skill before installing.** A skill is code the agent will follow.
- **A skill carrying a credential is refused**, not redacted (`refusing to install
  '<name>': it carries a credential (<file>: <kind>)`). Every file is scanned, hidden
  ones included — a `.env` counts. Do not work around it.
- **A skill must be self-contained.** Any symlink refuses the install: a copy would
  leave a link pointing outside the agent's directory. `.git` is never copied, and
  never hashed, so the fingerprint describes exactly what was installed.
- **`sync` never overwrites a copy the user edited** (`left-edited`). If the user
  wants their edit replaced, remove and re-add, or `add --force`.

The manifest is a file on disk and is not trusted: `sync`/`remove` only act on target
dirs keyflip knows, report anything else as `skipped-unknown-target`, and refuse a
name that is not a plain skill name. Both commands ask before writing into an agent's
directory — on a terminal `[y/N]`, otherwise they need `--yes`.

`keyflip install-skill` installs keyflip's own skill into `~/.claude/skills` (with a
backup and a drift check: `--check`) and fans the same directory out to every other
detected agent. MCP equivalents: `keyflip_skills` and `keyflip_skill_agents`
(read-only), `keyflip_skill_add` / `keyflip_skill_sync` / `keyflip_skill_remove`
(confirm-gated, optional `agents` list).

The proxy is **explicitly started/stopped** (never an always-on daemon). While up,
it routes every request to the active account and **fails over to the next healthy
account on 429/5xx** before the client sees a byte — request-level failover that
`autoswitch` (usage-poll based) can't give. Suggest it for long unattended runs
where mid-request rate-limits are likely.

Failover rules worth telling the user, because they explain behaviour that
otherwise looks odd:

- A **billing/credit/org-disabled 429 is returned, not failed over** — another
  account would only hide a payment problem. Rate-limit 429s do fail over.
- A **short `Retry-After` is waited out and the same account retried** (up to
  `proxy.maxWaitSeconds`, default 10 s); a longer one fails over at once and parks
  the account. When the user asks "why didn't it switch instantly?", this is why.
- An account that 429/401/403/529/5xxes is **parked** for a kind-specific TTL; a
  parked account is skipped, so `keyflip cooldown` is the place to look when a
  healthy account seems unused. Clear with `keyflip cooldown clear`.
- Order is `proxy.priority` → active → least-recently-used; responses carry
  `x-keyflip-account/-attempts/-failover/-error-class/-cooldown` unless
  `proxy.debugHeaders=false`.
- MCP: `keyflip_cooldowns` (read-only), `keyflip_cooldown_clear` (confirm-gated),
  `keyflip_proxy_status` (includes the route), `keyflip_proxy_routes` and
  `keyflip_proxy_explain` (read-only; the latter never runs a custom hook).

**Declarative routing** — `~/.config/keyflip/proxy-routes.json` (optional; the
running proxy hot-reloads it on the next request):

- `rules` are first-match. `when` can test `model`, `path`, `header`,
  `tokensGt` (a ~chars/4 estimate), `account`, `user` (glob `*`/`?`); `use` picks
  an `account` and/or `model`. A rule may only name an account that is **usable
  now** — a cooldown/breaker always wins and the reason says so.
- `sticky` keeps a conversation (`metadata.user_id`, or the `x-keyflip-session`
  header) on the account that last succeeded, for `ttlSeconds`.
- `fallback`: `off` (never retry), `retry` (default failover), `model-chain`
  (degrade to the next model on the SAME account before another account; no
  breaker is tripped for that).
- `transforms`: set/remove headers, override the body model, cap `max_tokens`
  (only lowered); a non-JSON body is forwarded untouched.
- `CUSTOM_ROUTER_PATH` / `customRouter` is a helper script fed the request facts
  on stdin; 1.5 s timeout, failure falls back to the rules. Never claim a hook
  ran — `keyflip proxy explain --run-hook` is the only thing that runs it.
- An invalid file is ignored (defaults apply) and its problems are listed by
  `keyflip proxy routes` / `proxy status`. Debug headers add
  `x-keyflip-model` and `x-keyflip-route`.

**Plans and cost** — the proxy reads each account's subscription tier from its
captured login and skips an account whose plan cannot serve the requested model
(Free ↔ Opus). Only a *known* lower plan blocks; unknown tiers, non-Claude models
and provider mode are permissive, and if every account refuses it answers 503
before spending anything. `keyflip tier` shows the plan + source,
`keyflip tier <acct> <tier|auto>` pins/clears an override; `proxy.tierFilter=false`
disables the filter. `keyflip proxy stats` reports cache reads/writes and an
**estimated list-price** cost per account, priced per request (cache read 0.025x to 0.1x,
5m write 1.25x, 1h write 2x, the long-context tier and the fast mode of the model
that answered); `keyflip cost rates [model]` prints the card. The price table itself can
refresh: `keyflip cost prices` shows the source/age/digest, `--refresh` pulls the
public list (the only command that hits the network), `--clear` drops it — and a
sha-256 pin (`cost.pricesSha256`, or `--pin`) refuses a mismatching refresh;
keyflip never pins what it just fetched. A live row may raise a rate or add a
model, never lower one below the bundled snapshot. Treat every dollar figure
as an estimate from a dated snapshot, never a vendor invoice — and never derive
one from a usage percentage.
