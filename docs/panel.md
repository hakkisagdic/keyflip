# The provider usage panel

keyflip shows every AI provider and account in use in one place: one row per provider × account × pool
with what is used, what is left, the unit, the reset time, where the number came from and how old it
is. A row that cannot be read says exactly why (not installed, no session, no key, the provider gives
no usage API). keyflip never shows a guessed number.

```
keyflip quota --all                 # the panel as text, from caches
keyflip quota --all --live          # read now: keyflip's live readers and CodexBar's CLI, then cache
keyflip quota --all --json          # the same as JSON (rows + one summary per provider)
keyflip quota --all --xbar          # the menu-bar text (SwiftBar / xbar format)
```

`keyflip quota` without `--all` is unchanged.

## Providers and readers

| Provider | Reader | Notes |
| --- | --- | --- |
| Claude (every saved account) | keyflip | multi-account; the saved claude.ai session with `--live` |
| Codex / ChatGPT | keyflip | Codex session logs; not handed to CodexBar by default (see below) |
| Gemini CLI | CodexBar | |
| Antigravity (agy) | keyflip | pools from the agy language server (`--live`) |
| Kiro | keyflip | the IDE log (`kiro-ide`), one row per saved account and per API key (`api-key:<name>`; its key is never read, so it shows the figure entered with `keyflip pools record --source kiro --account <name>`, or that there is none); kiro-cli through CodexBar (`kiro-cli`) only when added to `panel.codexbarProviders` |
| Qoder, Cursor, Copilot, opencode | CodexBar | CodexBar reads their sessions or browser cookies |
| TokenRouter, Groq, Mistral, Cloudflare, Kilo | keysmith | one row per keysmith source: its x-ratelimit headers, or why there are none |
| OpenRouter | keysmith, CodexBar | |
| DeepSeek | keysmith | no remaining quota is reported anywhere, so the row is the request count of the last 7 days from keysmith's usage log, per source |
| Claude Console API credits | keyflip | needs an Admin key (`keyflip api add`), or readings taken in with `keyflip pools record --console` |
| Spend caps, compute, hand records | keyflip pools | keysmith's caps, Kaggle and Colab, this Mac's GPU and Neural Engine ([POOL-PACE.md](POOL-PACE.md)); without `--live` Kaggle and Colab answer from their last reading |

Every row has the same shape:

```json
{ "provider": "cursor", "account": "default", "pool": "monthly", "used": 2.12, "left": 97.88,
  "unit": "pct", "resetsAt": "2027-01-01T00:00:00.000Z", "source": "codexbar", "ageSeconds": 275,
  "state": "ok" }
```

`unit` is `pct`, `credits`, `usd`, `requests`, `tokens` or `hours`. A row may carry a `note` (a cap that has ended, what the pool is set aside for). `source` names the reader (`live`,
`last-known`, `web`, `codexbar`, `keysmith`, …). `state` is `ok`, `near` (80 % or more used), `out` or
`unknown` (no reading; the row then has a `reason`). Every string in a row passes keyflip's secret
scanner before it is shown, and e-mail addresses and the home path are masked.

## CodexBar's CLI as a reader

[CodexBar](https://github.com/steipete/CodexBar) (MIT, Peter Steinberger and contributors) is a macOS
menu-bar app with a bundled `codexbar` CLI that covers more than 100 providers. keyflip runs its CLI
as an external program (`codexbar usage --provider <id> --format json`) and reads the JSON; no CodexBar
code is copied into keyflip.

Install the CLI (either one):

```
brew install steipete/tap/codexbar          # the CLI only (macOS and Linux)
brew install --cask codexbar                # the app; then Settings → Advanced → Install CLI
```

keyflip finds it at `panel.codexbarPath`, on `PATH`, or inside `/Applications/CodexBar.app`. Without
it, CodexBar's providers show `codexbar not installed` and everything else works.

CodexBar runs only on a live read (`keyflip quota --all --live`, or keyflipd's `usage` part every
`daemon.usageMinutes`); its answer is kept in `<configDir>/codexbar-usage.json` (`0600`, identities
dropped) for every other read. `panel.codexbarProviders` lists the CodexBar provider ids keyflip asks.
Claude, Codex and Kiro are left out by default: their logins are managed by keyflip, and CodexBar's
readers run their CLIs or OAuth clients, which may refresh a login and write credentials behind
keyflip's back (or race a switch). Add them only if you accept that.

A live read also keeps its rows in `<configDir>/usage-panel.json`, so a cached read still shows what
only a live reader can see (agy's pools, the claude.ai session) for providers with no reading now, with
the age counted from that live read. A pool whose reset time has passed keeps no number.

## The data API

keyflipd (`keyflip daemon start`) serves on loopback (`daemon.port`, default 47821), GET only:

- `GET /v1/usage`: the panel (`at`, `codexbar`, `rows`, `providers`). From caches: it never runs
  CodexBar or a network reader.
- `GET /v1/usage?format=xbar`: the menu-bar text.
- `GET /v1/pace`: per Claude account the recommendation from `keyflip pace` (take more, normal, slow
  down, rest), hours to reset and burn rate, the account for the next job, and the "needs you" items.

The same panel is the read-only MCP tool `keyflip_usage_panel` (optional `provider` filter).

## The menu-bar panel

`menubar/keyflip.2m.sh` is a SwiftBar / xbar plugin. Copy or link it into the plugin folder:

```
brew install --cask swiftbar                 # or xbar
ln -s "$(pwd)/menubar/keyflip.2m.sh" "<SwiftBar plugin folder>/keyflip.2m.sh"
```

It refreshes every two minutes. The title shows the Claude figure, coloured by its state. The menu has
one line per provider with its most critical pool and its reset time, a submenu per account with every
pool (or the reason there is no reading), the pace recommendation per Claude account with the next
job's account, and the "needs you" items. Colours: green ok, amber near the limit, red out, grey
unknown.

The plugin first asks keyflipd (`/v1/usage?format=xbar`); when the daemon is not running it runs
`keyflip quota --all --xbar` itself. It is read-only: no menu line runs a command, so nothing spends
money or switches an account from the panel; a switch still goes through `keyflip` and its gate.

### Why a SwiftBar / xbar plugin

- It needs no new build target or dependency: the menu is plain text that keyflip already renders,
  so the panel is tested with the rest of keyflip (`test/usagepanel.test.js`).
- A Swift menu-bar target would need Xcode, signing and its own release, for a read-only view.
- A Node tray library would add a native dependency and a long-running GUI process to keyflip.
- SwiftBar and xbar are maintained, open-source and installable with Homebrew, and the same script
  works in both.
