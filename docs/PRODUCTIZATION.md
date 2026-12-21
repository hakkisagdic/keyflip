# keyflip — Productization plan

> Status: **plan.** How keyflip goes from an open-source CLI to a paid product **without breaking its
> brand promises** (local-first, zero-telemetry, zero-dependency). The licensing primitive ships as
> `src/license.js` (offline Ed25519 verification, no phone-home); everything else here is the
> business/infra layer around it.

> **Built (2026-10-29).** `src/license.js` (offline verify + tier gate, with the release
> **public key now embedded** — the client verifies a real license out of the box), `issuer/`
> (Ed25519 keygen + signer, the four provider adapters — iyzico / PayTR / Lemon Squeezy / Stripe —
> a `node:http` webhook router with an idempotency ledger, the license store + event log, and the
> **admin panel** at `/admin`), and the website's checkout + activation pages (the paid side of
> the site reads from one file: `website/src/checkout.config.json`). The issuer's product-id slots
> ship as explicit `REPLACE_…` **placeholders**: an unfilled slot is refused (never guessed) and
> the issuer says `{"evt":"config","ready":false}` at startup, so it cannot look ready before it
> is. **Left for the owner** (business steps, not code): back up the private key, the PSP accounts
> and their product/price ids in `issuer/issuer.config.json` **and** the checkout/portal URLs in
> `website/src/checkout.config.json` (then `salesOpen: true`), and finally `KEYFLIP_LICENSING=1`.
>
> The exact step-by-step runbook (with the rotation and backup rules) is in
> [`../issuer/README.md`](../issuer/README.md#turning-the-switch-on--the-activation-runbook).

## 1. Model: open-core + offline signed licenses

keyflip's differentiators are privacy and locality. A phone-home license server would betray that, so:

- **Open core, free forever:** single-machine account switching, providers, proxy, sessions, backup,
  migrate, foreign-session import, the base MCP surface. This stays MIT/open on npm — it's the funnel.
- **Paid tiers unlock advanced features** via an **offline, signed license** — a token
  `{ tier, email, expiry, issued }` signed with an **Ed25519** key (the same crypto the fleet already
  uses for origin auth). keyflip verifies the signature **locally** against an embedded public key.
  No network call, works air-gapped, nothing to leak. (`src/license.js`: `verify` / `activate` /
  `tier` / `requireTier`.)
- **Enforcement:** each paid command handler calls `license.requireTier(ctx, feature)` at the top;
  the same gate guards the corresponding MCP tools. Free users get a clear upgrade message, never a crash.
- **Trial, grace, seats, value (FAB-3368; all inert while `KEYFLIP_LICENSING` is off):**
  `keyflip license trial` opens the pro tier for 14 days, once per machine, from a local file. A genuine license
  keeps its tier for 7 days after its expiry; `status` and a line on stderr say when that ends, then the machine
  is free again. A license may state `seats` (signed; the issuer takes it from the product or the admin form):
  a team pool then takes at most that many members. A client older than this field answers `bad-signature` to a
  license with seats, so sell seats only once this version is out. `keyflip license usage` counts what the paid
  features did (switches at a limit, quota used before its reset, desktop moves, API failovers) per month; it
  names no amount of money, because keyflip measures none.

### Tiers (starting point — tune with data)

| Tier | Price (indicative) | Unlocks |
|---|---|---|
| **Free** | $0 (open source) | switch, providers, proxy, sessions, backup, migrate, foreign import, base MCP |
| **Pro** | ~$8–12/mo | fleet, orchestrator/jobs/fanout, cost intelligence, budgets, notify, autoswitch, router+cache |
| **Team** | ~$6–10/seat/mo | team pool (RBAC), policy engine, vault backend, swarm (own-fleet exec), audit export, SSO |
| **Enterprise** | custom | self-host license issuer, priority support, custom policy, procurement/invoicing |

Feature→tier map lives in `license.FEATURES` so it's one edit to re-slice.

## 2. Payment gateway — Turkey-based seller (researched 2026-07; **re-verify rates before signing up**)

**Hard constraint: Stripe does NOT support Türkiye-registered businesses** — you cannot open a native
Stripe account with a TR entity. (Workarounds: a US LLC via Stripe Atlas — extra cost/complexity — or
use an MoR that pays out to Turkey.) So the realistic choices are a **Merchant of Record (MoR)** for
global sales and/or a **local Turkish PSP** for domestic cards.

### Tax context (big win, decide the structure around it)
- **Service-export exemption raised to 100% from 1 Jan 2026** for digital products "utilized abroad";
  **export VAT is 0%**. Selling to non-TR customers is very tax-efficient for a TR entity.
- **1% withholding** on e-commerce intermediary payouts (since Jan 2025) applies to local PSP flows.
- You need a registered business; a **şahıs şirketi (sole proprietorship) is enough** for PayTR/iyzico.

### Option A — Merchant of Record (global customers; MoR remits all foreign VAT/tax for you)

| Provider | Fee (≈) | All-in @ $300/mo | Payout to TR | TRY? | Subs | Notes |
|---|---|---|---|---|---|---|
| **Lemon Squeezy** | 5% + $0.50, +1% intl payout | **~6.6%** (lowest MoR) | bank/PayPal/Wise | no | yes | Cheapest MoR. Acquired by Stripe (2024) → migrating to "Stripe Managed Payments" (35+ countries, expanding) — **verify TR is live** before committing. |
| **Polar.sh** | 5% + $0.50 (+1.5% intl cards) | ~8% | via Stripe Connect | **yes (TRY)** | yes | Dev/OSS-friendly; can land funds in a TR bank in TRY. Newer. |
| **Paddle** | 5% + $0.50 + $15 SWIFT/payout | ~10% | wire / Payoneer | no (USD/EUR/GBP) | yes | Most established, rock-solid; highest cost; TR sellers supported. |
| **Gumroad** | ~10% flat | ~10% | PayPal | no | limited | Simplest for a first license-key sale; high fee. |

### Option B — Local Turkish PSP (domestic customers; TRY, installments/"taksit", e-fatura)

| Provider | Commission (≈) | Settlement | Subs | Intl cards | Requirement |
|---|---|---|---|---|---|
| **PayTR** | **~1–2.2%** (lowest) | next day | yes (no extra fee) | yes (USD/EUR) | tax reg / şahıs OK |
| **iyzico** | ~2.2–4.3% (+ ~199 TL/mo for subscriptions) | weekly | yes | limited (strict 3DS) | NFC chip-ID KYC |
| **Param / iPara** | ~2.2% (iPara volume-based from ~1%) | varies | yes | yes | company |
| **Shopier** | ~3–5% | Wednesdays | **one-time only** | possible | easiest onboarding |
| **Bank virtual POS** (Garanti/İş/YKB…) via **Craftgate/PayTR** aggregator | **~1.5–2.5%** (negotiable, taksit) | per bank | yes | yes | company + bank agreement (**"POS alarak ilerleriz"** path) |

### Recommendation (my pick — "en uygun / en düşük masraflı")

keyflip's revenue is mostly **international** (a global dev tool), and the founder is TR-based, so:

1. **Primary: a Merchant of Record for the global launch → lowest cost-of-effort.** Pick order:
   **Lemon Squeezy** (cheapest, ~6.6% — *if* TR payout is live post-migration) → else **Polar.sh**
   (pays TRY, dev-friendly) → **Paddle** (fallback, pricier but bulletproof). The MoR's ~5–8% *buys
   you out of registering for VAT in dozens of countries* — for a solo founder that's almost always
   cheaper all-in than a bare gateway. **Zero own-infra to build for cards.**
2. **Add PayTR for Turkish customers** once a şahıs şirketi exists — lowest raw fee (~1–2%), taksit,
   next-day, e-fatura. Route TR cards to PayTR, everyone else to the MoR.
3. **Absolute-lowest-fee path (more build): bank virtual POS via Craftgate/PayTR + our own checkout +
   license-issuer.** Only worth it at real volume. **Never handle raw card data yourself** (PCI-DSS
   scope is enormous) — the bank/PSP tokenizes; you build only the checkout page + webhook →
   license-issuer orchestration. This is the "kendimiz yazarız / POS alarak ilerleriz" option, done
   safely.

**DECISION (owner, 2026-07): support FOUR providers behind one issuer, selectable from a central config.**
- **Global:** Lemon Squeezy (MoR — lowest fee, handles tax) **and** Stripe.
- **Local (Turkey, TRY + taksit):** iyzico **and** PayTR.
- ⚠️ **Stripe caveat:** Stripe does not onboard TR-registered sellers, so its adapter is usable only via a
  foreign entity (e.g. a US LLC / Stripe Atlas). The code adapter can exist regardless; enable it only
  once you have an eligible Stripe entity.

**Central selection ("tercihleri bir yerden yapacağız"):** the issuer reads `issuer.config.json`
(non-secret: which providers are enabled + routing — e.g. route TR customers to iyzico/PayTR, others to
Lemon Squeezy/Stripe) plus per-provider webhook secrets from ENV/KMS (never committed). Each provider is
a small **adapter** implementing one contract:
`verifyWebhook(rawBody, headers, secret) -> { ok, event, email, tier }` (verify the provider's signature,
map its product/price to a keyflip tier). The issuer core is provider-agnostic: adapter verifies →
issuer signs one Ed25519 license → delivers. Adding/removing a provider is one adapter file + a config
flag; the customer-facing keyflip client (`license.js`) never changes.

Build order for the issuer scaffold (`issuer/`, separate from the zero-dep CLI):
`keygen` (Ed25519) → `sign(license)` → adapters `stripe.js` / `lemonsqueezy.js` / `iyzico.js` / `paytr.js`
→ a tiny `node:http` router that dispatches a webhook to the enabled adapter, verifies, signs, delivers.

**Prices and tax (FAB-3369):** the plan catalogue (TRY and USD) is in `issuer/issuer.config.json` with
every price and the VAT rate still `null`, which keeps each product unsold until they are decided. Payments
and refunds go to an append-only invoice ledger, with a monthly VAT report and a check against the
provider's statement: see "Invoices and tax" in `issuer/README.md`. It does not issue the e-Arşiv/e-Fatura.

**Fulfillment flow (provider-agnostic):** `payment succeeded` webhook → a tiny **license-issuer**
service verifies the webhook signature, signs an Ed25519 license for `{tier, email, expiry}`, and
delivers it (email + customer portal). Subscription lifecycle (renew/cancel/refund) re-issues or
shortens `expiry`. The issuer is the ONLY component holding the private key (in a KMS/secret store,
never in git). The SAME issuer serves any provider — MoR or PayTR — so the payment choice is swappable.

Sources (re-verify — rates/eligibility drift): Lemon Squeezy supported countries + getting-paid docs;
Paddle supported-countries + get-paid docs; the Türkiye SaaS-payments cost breakdown at
ceaksan.com/en/saas-payment-infrastructure-turkey; iyzico/PayTR 2026 komisyon comparisons (moyduz,
wionsoft, poskomisyon).

## 3. Components & phased roadmap

**Phase 1 — licensing primitive (in-repo, ships first):**
`src/license.js` (offline verify + tier gate) + `keyflip license status|activate` + MCP tools. Gate the
paid commands. *Deliverable: the product can distinguish free vs paid locally.* ✅ (built in Wave-3)

**Phase 2 — issuer + payment:**
- Pick MoR (Paddle/Lemon Squeezy). Configure products = tiers, monthly/annual.
- **license-issuer**: a serverless function (Cloudflare Workers / small Node) that (a) verifies the
  provider webhook signature, (b) signs a license with the private key (stored in the platform's secret
  store / KMS, never in git), (c) delivers it. Also a `/renew` + `/revoke` path.
- Private key management: generate offline; keep in the issuer's secret manager; publish only the
  public key (embedded in `license.js` at release, and on the website for verification transparency).
  ✅ done locally — the keypair exists at `issuer/private/issuer.key` (`0600`, gitignored) and its
  **public** half is embedded in `src/license.js`. It still needs an **encrypted off-machine
  backup**: lose it and no license can ever be signed again.

**Phase 3 — public website:**
- Static marketing site (Astro / Next static export) — hero, feature tour, pricing, docs, changelog.
- Pricing page → MoR hosted checkout. Docs from the existing README/SKILL (single source).
- Customer portal = the MoR's hosted portal (manage subscription, re-download license) → minimal custom UI.
- Host on Cloudflare Pages / Netlify / Vercel. Domain + TLS. Zero backend for the marketing site.

**Phase 4 — admin panel:**
- v1 = the MoR dashboard (customers, subscriptions, revenue) + the issuer's logs.
- v2 = a thin custom admin: reissue/revoke a license, look up a customer, toggle a feature flag,
  view aggregate (opt-in) metrics. Auth via the MoR or a simple admin SSO. Keep it minimal.

**Phase 5 — distribution & growth:**
- npm (free core), Homebrew tap, Scoop bucket, the existing install scripts.
- `keyflip upgrade` already self-updates; add a release channel.
- **Telemetry stays opt-in only** (brand promise). If added, it's an explicit `keyflip telemetry on`
  with a documented, minimal, non-secret payload — never default-on.
- Support: GitHub issues (free), email/priority (paid). Docs + FAQ on the site.

## 4. Brand-consistency guardrails (non-negotiable)

- **No phone-home** for license checks (offline signature verification only).
- **No secrets leave the machine** — licensing changes nothing here; creds stay in the OS store /
  encrypted files.
- **Free tier stays genuinely useful** (the core switch/manage workflow), so keyflip remains the
  obvious open tool; paid = scale/team/automation.
- **Zero runtime dependencies** preserved — `license.js` uses only `node:crypto`.

## 5. Open questions (decide before Phase 2)

- Perpetual-with-updates vs subscription? (Subscription fits the MoR model + ongoing cost of features.)
- Seat definition for Team (per-user vs per-machine). Built as: members of one team pool.
- Piracy stance: accept that a determined user can patch an open-source binary; optimize for honest
  customers + convenience, not DRM. (The value is the hosted issuer + updates + support, not lock-in.)
