# keyflip — open work (actionable backlog)

The historical "what shipped" record lives in [roadmap.md](roadmap.md). Every open item below sits
in one of three buckets with its reason; completed items live under [Done](#done).

---

## Open, needs a device or account

- [ ] **Linux app-auth live test** (`secret-tool`/libsecret cookie path; shared v10 blob) — no Linux host available here to test against a real install.
- [ ] **Windows app-auth live test** (`Local State` + token-cache paths) — no Windows host available here to confirm exact paths on a real install.
- [ ] **Linux tray** (GNOME Argos / KDE kargos render/click) — no Linux desktop available here to verify live rendering and click actions.
- [ ] **SSO org-login live round-trip** (`claude auth login --sso`) — needs a real enterprise SSO/2FA organization to validate end-to-end.
- [ ] **Gemini brain live round-trip** (`keyflip brain`) — needs a real `GEMINI_API_KEY` (none is exported or stored on this machine).
- [ ] **JetBrains plugin live `runIde` click-through and Marketplace publishing** (`jetbrains-keyflip` v0.3.0 already builds and passes 16/16 tests) — needs a human at the IntelliJ GUI and Marketplace publisher step.
- [ ] **`provusage` live-API provider shapes** (Gemini, opencode, Copilot; Codex and Claude are live-verified) — those providers' live tokens/keys are not readable here to verify response shapes.
- [ ] **Windsurf session import** (Kiro is already read natively by `conv`) — Windsurf is not installed on this machine, so its store stays unverified.
- [ ] **Kiro automatic rotation** (`kiro-otomatik-gecis`) — not landed yet; waits for the owner to sign in to the Kiro accounts first.
- [ ] **Antigravity account captures** — needs the owner to sign in once per Antigravity account before capturing.

## Owner steps

- [ ] **Issuer activation** (code, Ed25519 keypair, embedded `PUBKEY_B64` in `src/license.js`, and external key backup are done; runbook in [`issuer/README.md`](issuer/README.md#turning-the-switch-on--the-activation-runbook)) — needs payment-provider sign-ups (iyzico, PayTR, Lemon Squeezy, Stripe), real product/price IDs in `issuer/issuer.config.json`, checkout/portal URLs in `website/src/checkout.config.json`, `salesOpen: true`, and `KEYFLIP_LICENSING=1`.
- [ ] **Second Command Code account sign-in** — needs the owner to sign in to a second account on this machine, run `keyflip commandcode capture`, and verify a live `switch`.
- [ ] **Secondary personal desktop capture after the weekly reset** — waits for the weekly quota reset so the owner can sign in and capture that desktop session cleanly.
- [ ] **Sale / commercialization track** — deferred as a later project pending owner timing and launch priorities.
- [ ] **Public-repo vs. closed-source decision** — needs an owner decision on repository visibility and distribution model.

## Not planned

- [ ] **Launcher extensions (Alfred / Raycast)** — neither Alfred nor Raycast is installed and there is no user.
- [ ] **VS Code sessions tree view** (G2 remaining) — no user demand; the status bar, accounts tree, mismatch indicator, and rebind command cover daily use.
- [ ] **Subscription-to-API bridge and request-level pooling proxy (E2)** — ruled out due to terms-of-service risk to subscription accounts.
- [ ] **Headroom heatmap and cross-machine topology map (G5 remaining)** — headroom heatmap is redundant with quota bars, and topology mapping needs a multi-machine fleet that does not exist.
- [ ] **Raw chat archive** — `keyflip retention fix` and the local conversation/vector store (`conv.keepDeleted`) already preserve what matters.

---

## Done

### December 2026 chain (landed on `main`, after v1.7.3)

- [x] **`keyflipd` (`dev.keyflip.daemon`)** — one user-owned launchd supervisor started/stopped by command (`src/keyflipd.js`, `src/daemoncli.js`, `src/agentmodel.js`, `src/needshuman.js`, `src/kfagent/skills.js`, `src/kfagent/toolloop.js`, `skills/agent/`, `docs/agent-harness.md`), supervising refresh, runner, agent loop, usage readers, and scheduled `conv index`.
- [x] **Runner and ledger** — `keyflip run --owner <tool>:<name> -- <cmd>`, `keyflip state`, and `keyflip ledger` (`src/runner.js`, `src/ledger.js`, `src/kfstate.js`) keep long jobs alive outside agent apps.
- [x] **Pacing and quota rotation** — `keyflip pace`, `keyflip run --account auto`, `--strategy use-it-or-lose-it`, `--attach` stdio mode, and `keyflip pools history` (`src/pace.js`, `src/accountdir.js`, `src/pools.js`).
- [x] **Unified quota and provider usage panel** — `keyflip quota --all [--live] [--json|--xbar]`, `keyflipd` `/v1/usage` & `/v1/pace`, SwiftBar/xbar menu-bar plugin (`menubar/keyflip.2m.sh`, `docs/panel.md`), CodexBar CLI reader, and keysmith + EVREN `x-ratelimit-*` readers (`src/quotatable.js`, `src/usagepanel.js`).
- [x] **Login health and capture protection** — `keyflip health`, `keyflip renew --long-lived`, and `keyflip restore-capture` (`src/loginhealth.js`, `src/capturekeep.js`) keep working captures from being overwritten.
- [x] **Switch gate and autonomous desktop switches** — `src/switchgate.js` waits for critical jobs on app-quitting switches and wakes owners afterwards; `--only app` switches, `autoswitch.appThreshold`, `platform.quitClaude`, and desktop-only process checks (`isDesktopAppUp`) keep CLI sessions from blocking desktop steps.
- [x] **Conversation writes, retention, plugin, skill split, and reliability fixes** — `keyflip conv writes` / `conv file` (`src/convwrites.js`), `keyflip retention` (`src/retention.js`), Claude Code plugin (`plugin/keyflip`), split bundled skill (`skills/keyflip/`), `.nvmrc` Node 22, Dependabot bumps, `txn.withRollback` unreadable-file safety, `atomicWrite` / `HybridStore` write-fault protection, `failover` cleanup retry state, malformed login code fallback, and Antigravity safe account slugs & numbered `--force` remove.

### Productization (code & site shipped)

- [x] **Website** — marketing/landing + EN/TR docs + checkout config (`website/src/checkout.config.json`) + `/license` activation docs shipped.
- [x] **Admin panel** — `issuer/admin.js` + `issuer/store.js` (`/admin` + `/admin/api/*` behind constant-time bearer auth, fail-closed when unset) shipped.

### RoleCraft integration — cross-agent skill/role + MCP distribution

- [x] RoleCraft target surface audit against `agents.js` REGISTRY + `surface.js` SURFACES.
- [x] `src/skillsync.js`: install skills to N detected agents with SHA-256 tracking (`installed-skills.json`) and `secretscan.js` checks.
- [x] CLI: `keyflip skill add|sync|list|remove|agents` + `install-skill` + bilingual docs.
- [x] MCP tools: `keyflip_skill_agents` (RO) and confirm-gated `keyflip_skill_add`/`_sync`/`_remove`.
- [x] Adversarial review regressions fixed and pinned in `test/skillsync.test.js` (hidden files, symlinks, target validation, v2 fingerprints, TTY/non-TTY confirm).
- [x] Multi-agent MCP-server distribution (`src/mcpreg.js`, `test/mcpreg.test.js`, `test/mcp.test.js`) across Claude Code/Desktop, Cursor, Kiro, Gemini CLI, Devin/Windsurf, opencode, Command Code, and Antigravity.

### Command Code — one login for the CLI and the VS Code extension

- [x] Credential adapter `src/commandcode.js` + `keyflip commandcode status|list|capture|switch|backups|restore|remove` (mode `0600`, atomic verified writes, 10-backup retention, `--force` remove).
- [x] Conversations: `foreign`/`conv` read `~/.commandcode/projects/<slug>/*.jsonl` in both v1 and v3 formats.
- [x] `surface.js` / `agents.js` detection, `mcpreg` projection to `~/.commandcode/mcp.json`, 4 MCP tools, docs, and tests.
- [x] Live login capture and `keyflip mcpreg enable keyflip --surface command-code` verified locally (`switch --dry-run` verified).

### Builds & release

- [x] **JetBrains plugin builds and its tests pass** on IDEA Community 2023.2 (build 232), JDK 17, Gradle 8.9: `./gradlew test` = 16/16 and `./gradlew buildPlugin` → `build/distributions/jetbrains-keyflip-0.3.0.zip`.
- [x] **Push** — `main` tracks `origin/main` and is in sync; work is committed and pushed per feature.
- [x] **CI green on ubuntu / macos / windows × node 20 / 22** + Dependabot bumps (astro 7, eslint, prettier, `@types/node`) merged and site deploy succeeded.
