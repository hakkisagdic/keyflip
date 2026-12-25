# keyflip's own agent: which harness

keyflip runs its background work without a Claude session: `keyflipd` (the launchd agent
`dev.keyflip.daemon`) supervises the refresh daemon, the runner, the agent loop and the usage
readers. The agent loop needs a harness: something that runs a model with tools and skills. This
note compares three options and records the choice. Checked on 2 December 2026.

## What the harness must do

1. Run headless under launchd: no terminal, no browser tab, no person to answer a prompt.
2. Use any OpenAI-compatible endpoint, so keysmith (and through it the free TokenRouter DeepSeek
   model, a local Ollama or a Claude API key) can serve the model.
3. Load skills in the Agent Skills format (a folder with `SKILL.md`).
4. Have a tool permission model: what a model may call is decided outside the model.
5. A license that allows our use.
6. Active maintenance.

## The options

### (a) DeepSeek Harness (`dsh`)

- Source: <https://github.com/deepseek-ai/deepseek-harness>. It exists: a developer preview
  published around 13 August 2026.
- License: MIT.
- Headless: **not verified**. The documented entry point is `npx @deepseek-ai/dsh web`, a web UI
  (with `--no-open`); no non-interactive CLI or daemon mode is documented.
- OpenAI-compatible base URL: **not verified** from the official README (secondary reports list
  Anthropic, OpenAI, Bedrock, Azure, Google and DeepSeek providers).
- Skills: plugin-based skills are reported; `SKILL.md` compatibility **not verified**.
- Permissions: the README points to a SAFETY.md; not verified here.
- macOS: not stated.
- Maintenance: a preview. No releases are published, breaking changes are announced, and external
  pull requests are not accepted.

### (b) Deep Code CLI (`@vegamo/deepcode-cli`)

- Source: <https://github.com/lessweb/deepcode-cli>, linked from DeepSeek's own docs
  (<https://api-docs.deepseek.com/quick_start/agent_integrations/deepcode/>). It is a community
  project, not owned by DeepSeek.
- License: MIT.
- Headless: **not documented**: it is an interactive coding agent.
- OpenAI-compatible base URL: yes (`env.BASE_URL` in `~/.deepcode/settings.json`).
- Skills: yes, `SKILL.md` folders under `.deepcode/skills` and `.agents/skills`.
- Permissions: yes, shell, file and network each allow, ask or deny.
- macOS: needs Node 18+; macOS is not mentioned specifically.
- Maintenance: active commit history; no published releases.

### (c) keyflip's own loop, extended with tool calls

- Source: this repository (`src/kfsupervisor.js`, `src/agentmodel.js`, `src/kfagent/toolloop.js`,
  `src/kfagent/skills.js`). License: MIT (keyflip's).
- Headless: yes. It already ran under launchd as `dev.keyflip.agent`, and now runs as a part of
  `keyflipd`.
- OpenAI-compatible endpoint: yes. A chain of sources (`agent.models`, default
  `keysmith,ollama,claude-api`), each an OpenAI-compatible `/v1/chat/completions` endpoint.
  A subscription OAuth token is refused.
- Skills: yes. `SKILL.md` folders in the same format as (a) and (b): keyflip's own skill as the base,
  the task skills in `skills/agent/`, and the owner's own in `<configDir>/agent-skills/`.
- Permissions: yes, fixed in code. Every tool has a class (`read`, `recommend`, `renew`). A skill can
  only narrow the list with `allowed-tools`. No tool spends money, and a desktop move is only
  recommended (a person or the autoswitch service runs `keyflip switch`, behind its gate).
- macOS: yes; it is keyflip's own runtime (Node ≥ 20, no new dependency).
- Maintenance: ours.

## Choice: (c) keyflip's own loop

(a) is real and MIT-licensed, but it is a preview with no documented headless mode, unverified
OpenAI-compatible endpoints and unverified `SKILL.md` support, and it does not accept outside
changes. (b) meets the endpoint, skills and permission criteria, but it is an interactive coding
agent with no documented headless mode, and it would bring a second runtime and settings file into a
launchd job. Only (c) meets all six criteria today. It also keeps keyflip's rule that the
deterministic work (renew, read, pace) never waits on a model.

The skills are written in the shared `SKILL.md` format, so moving to (a) or (b) later means pointing
that harness at the same folders. Revisit (a) when it publishes a release with a headless mode and
custom base URLs.

## Where the model comes from

| order | source | config |
| --- | --- | --- |
| 1 | keysmith | `agent.provider` (default `keysmith-agent`, a keyflip provider profile with the keysmith URL and a keysmith key), model `agent.model` (default alias `cheap`). keysmith decides what the alias points at: the TokenRouter free DeepSeek model (`deepseek/deepseek-v4.1-flash-1017-free` on `https://api.tokenrouter.com/v1`) once its key is in keysmith. |
| 2 | local Ollama | `agent.ollamaUrl` (default `http://127.0.0.1:11434/v1`), `agent.ollamaModel` (empty = off) |
| 3 | Claude API | `agent.apiProvider` (default `claude-api`), `agent.apiModel` (default `claude-haiku-5-5`) |

The decision model of the desktop flow (`agent.decisionModel`, K1-K4) is asked separately: through the profile in
`agent.decisionProvider`, or through `agent.endpoint` with the key of `agent.provider` when both are the same address. To let the
agent decide on one account's API key, put that key in a provider profile and name it in both places:

```sh
keyflip provider add my-api --base-url https://api.anthropic.com --key-file -
keyflip config set agent.apiProvider my-api        # advice and the daily summary
keyflip config set agent.decisionProvider my-api   # K1-K4
keyflip config set agent.decisionModel claude-haiku-5-5
keyflip config set agent.shadow false              # its answers count; true only records them
```

The profile that paid is in the `agent.tick` line of `keyflip ledger` and in `agent/shadow.jsonl`.

When no source answers, `keyflipd` still renews, reads and paces; the advice and the daily summary's
wording wait for the next tick.

The TokenRouter endpoint answers `401` without a key, so the host exists. The free model id has not
been checked from here, because that needs the key.
