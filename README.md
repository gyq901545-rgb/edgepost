<div align="center">

# 📮 EdgePost

**A self-hosted mail domain on Cloudflare's edge — for humans *and* for AI agents.**

No server, no port 25, no IMAP. One Worker, one D1 database, MIT licensed.

[![CI](https://github.com/gyq901545-rgb/edgepost/actions/workflows/ci.yml/badge.svg)](https://github.com/gyq901545-rgb/edgepost/actions/workflows/ci.yml)
[![Deploy to Cloudflare](https://img.shields.io/badge/deploy-Cloudflare%20Workers-f38020?style=flat-square)](https://workers.cloudflare.com/)
[![License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](./LICENSE)
[![Tests](https://img.shields.io/badge/tests-82%20passing-brightgreen?style=flat-square)](#-development)
[![Glama MCP Server](https://glama.ai/mcp/servers/@gyq901545-rgb/edgepost/badges/score.svg)](https://glama.ai/mcp/servers/@gyq901545-rgb/edgepost)

</div>

---

## Why another mail project?

Traditional self-hosted mail (Mailcow, Stalwart, Postfix+Dovecot) means renting a
VPS, opening port 25, warming up IP reputation, fighting spam and doing your own
backups. Most people give up halfway.

**EdgePost runs entirely on Cloudflare's free tier**: Email Routing receives mail,
a Worker parses it, D1 stores it, R2 (optional) holds attachments, and Resend (or
Brevo / Mailgun / SES / SMTP2GO) sends replies. There is no server to patch, and
inbound mail never touches your own IP.

And because every mailbox is an API, EdgePost is also the **mailbox your agents
have been missing**: scoped tokens, OTP extraction, one-click sign-in links,
prompt-injection sanitizing, and a bundled MCP server.

---

## ✨ Features

**Mailbox (human side)**

- Catch-all **single or multi-domain** (`MAIL_DOMAINS`): unlimited aliases (`aws-7k3m9@yourdomain.com`), one click to create and switch domains
- Webmail with folders, star/archive/spam/trash, drafts, signatures, Markdown compose
- 5-second undo send, scheduled send, forward with original attachments
- Filter rules (wildcard sender / alias / subject → label, archive, spam, drop forward)
- Alias ledger with one-click **block** (kill a leaked alias without touching the rest)
- Attachments up to **12 MB/file** (D1 chunked) or **18 MB/file** with R2 (within Cloudflare Email Routing's **25 MiB raw MIME message limit** after ~33% Base64 overhead), inline `cid:` images
- Privacy: remote tracking pixels blocked by default, sandboxed HTML viewer, **zero silent third-party translation leaks** (`ENABLE_TRANSLATE=0` enforced; Google Translate fallback is opt-in only)
- SPF/DKIM/DMARC verification, raw headers, standard `.eml` export
- Workers AI assistant: multilingual auto-translate to Chinese + **one-click AI summary & human-confirmed reply draft** (pre-sanitized against prompt injection)
- PWA, dark mode, Gmail-style keyboard shortcuts, **adaptive 1-second incremental refresh** (`1s` active → `5s / 15s / 30s` idle backoff + `mailbox_state` / `ETag` / `304 Not Modified` + `BroadcastChannel` cross-tab poll coalescing)
- Outbound via **Cloudflare native `send_email`** or Resend / Brevo / Mailgun / SES / SMTP2GO with automatic fallback
- Instant push notifications: Telegram Bot + **auto-adapted Webhook** (Feishu/Lark, DingTalk, WeCom, Discord, Bark, ntfy, Slack, or generic JSON)
- Optional auto-forward copy to Gmail / Proton (with loop protection)

**Agent side (the differentiator)**

- **Scoped tokens**: `ep_<keyId>_<secret>`, stored hashed, prefix-scoped, optional `expires_in_days` auto-expiry, instantly revocable
- **Hosted Remote MCP (`POST /mcp`)** + local stdio MCP (`mcp/server.mjs`): zero-install Streamable HTTP JSON-RPC 2.0 secured by the same prefix-scoped `ep_` tokens
- **OpenAPI 3.1 (`GET /agent/openapi.json`) + bundled [`SKILL.md`](./skills/edgepost-agent/SKILL.md)** for Dify, n8n, GPT Actions, Claude Code, and Codex
- `GET /agent/otp` — newest verification code + safety flags, supports long-poll (`wait_ms`)
- `GET /agent/links` — login / verify / magic-link URLs, ranked, supports long-poll (`wait_ms`) + safety flags
- `GET /agent/wait` — combined long-poll endpoint returning whichever arrives first (OTP and/or verification link, strictly scoped by token perms)
- `GET /agent/latest` — sanitized mail JSON for LLM consumption
- `POST /agent/send` — send or **thread-reply (`reply_to_id`)** with **`Idempotency-Key`** deduplication (prevents duplicate sends on retries)
- **Prompt-injection sanitizer**: Cloudflare native `HTMLRewriter` (with nesting-aware DOM state-machine fallback) strips zero-width chars, HTML comments, `hidden`/`aria-hidden`, CSS-hidden (`display:none`, `color:transparent`, off-screen, comment-obfuscated) subtrees; flags and quotes injection payloads
- **Scheduled Cron maintenance**: daily `scheduled()` trigger auto-purges expired trash/spam (cascading D1 chunks & R2 objects), stale rate-limit rows, and 24h idempotency records
- **Event webhook** (`mail.received`) with HMAC signature — wake n8n / Dify / your bot instead of polling

---

## 🏗 Architecture

```
        inbound mail                    outbound mail
             │                               ▲
   ┌─────────▼──────────┐          ┌─────────┴──────────┐
   │ Cloudflare Email   │          │ Resend / Brevo /   │
   │ Routing (catch-all)│          │ Mailgun / SES /    │
   └─────────┬──────────┘          │ SMTP2GO (plug-in)  │
             │  email() event      └─────────▲──────────┘
   ┌─────────▼───────────────────────────────┴──────────┐
   │                EdgePost Worker                      │
   │  MIME parse → sanitize → translate → store → notify │
   │  routes: /ui /inbox /send /aliases /settings /agent │
   └─────────┬───────────────────────┬──────────────────┘
             │                       │
        ┌────▼─────┐          ┌──────▼──────┐
        │    D1    │          │  R2 (opt.)  │
        │ mail +   │          │ attachments │
        │ tokens   │          │  up to 25MB │
        └──────────┘          └─────────────┘
```

---

## 🚀 Quick start (≈ 2 minutes, zero dashboard clicking)

> **Requirements**: Node.js `>= 22.12` (for built-in `node:sqlite` tests & `wrangler@4`) and a domain on Cloudflare DNS.

```bash
git clone https://github.com/gyq901545-rgb/edgepost.git && cd edgepost
npm ci
npm run doctor -- --domain example.com --custom-domain mail.example.com   # zero-write preflight check
npm run init         # interactive: D1 (+R2), wrangler.toml, secrets, deploy + optional Cloudflare API auto-setup
```

**Zero-click / AI agent mode (`--yes`)**: pass a temporary `CLOUDFLARE_API_TOKEN` (with `Zone → DNS:Edit`, `Zone → Zone Settings:Edit`, `Zone → Email Routing Rules:Edit`, `Account → Workers Scripts:Edit` + `D1:Edit`) and EdgePost automatically creates D1, deploys the Worker, adds Cloudflare MX/SPF, binds Catch-all → Worker, creates/verifies the Resend domain with DKIM/SPF/DMARC DNS records, and attaches an optional Custom Domain:

```bash
MAIL_DOMAIN=example.com \
RESEND_API_KEY=re_... \
CLOUDFLARE_API_TOKEN=... \
npm run init -- --yes --custom-domain mail.example.com
```

You can also preview or run DNS + Email Routing provisioning standalone at any time:

```bash
npm run provision -- --domain example.com --worker edgepost --custom-domain mail.example.com --dry-run
```

> Without `CLOUDFLARE_API_TOKEN`, `init` falls back to printing the manual Cloudflare Email Routing steps.
> Safety guard: `provision` refuses to overwrite an active Catch-all pointing to another live Worker unless `--force-catch-all` is passed. See [AGENTS.md](./AGENTS.md) for AI-agent deployment instructions.

---

## ⚙️ Configuration

All deployment-specific values are env vars — nothing is hard-coded.

| Var | Required | Meaning |
| :--- | :--- | :--- |
| `MAIL_DOMAIN` | ✅ | Primary domain routed to this Worker (`mail.example.com`) |
| `MAIL_DOMAINS` | — | Optional comma-separated list for multi-domain hosting (`a.com,b.xyz`) |
| `WEB_PASSWORD` | ✅ | Webmail login password (use a secret) |
| `MAIL_API_TOKEN` | ✅ | Admin Bearer token for API + token management |
| `SESSION_SECRET` | ✅ | HMAC key for session cookies |
| `DEFAULT_FROM` | — | `EdgePost <hello@mail.example.com>` |
| `MAIL_PROVIDER` | — | `resend` (default) / `cloudflare` (`SEND_EMAIL` binding) / `brevo` / `mailgun` / `ses` / `smtp2go` |
| `MAIL_PROVIDER_FALLBACK` | — | Comma-separated fallback chain (server errors only) |
| `FORWARD_TARGETS` | — | Keep a copy elsewhere, e.g. `you@gmail.com` |
| `PUBLIC_BASE_URL` | — | Public URL used in notifications |
| `BRAND_TITLE` / `BRAND_SHORT` | — | UI branding |
| `MULTI_USER` + `USERS_JSON` | — | Multi-tenant login (`[{"email":..,"password":..,"role":"admin"}]`) |
| `ENABLE_AGENT_API` | — | `1` (default) enables `/agent/*` |
| `AGENT_SANITIZE` | — | `1` (default) strips injection bait before LLM use |
| `AGENT_WEBHOOK_URL` / `AGENT_WEBHOOK_SECRET` | — | Push `mail.received` with HMAC signature |
| `MAX_ATTACHMENT_BYTES` | — | Override per-attachment cap (12 MB D1 / 25 MB R2) |
| `TRASH_RETENTION_DAYS` / `SPAM_RETENTION_DAYS` | — | Cron auto-purge days (`30` default, `0` disables) |

Secrets (never in `wrangler.toml`): `RESEND_API_KEY`, `BREVO_API_KEY`,
`SMTP2GO_API_KEY`, `MAILGUN_API_KEY` + `MAILGUN_DOMAIN`,
`AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` + `AWS_REGION`.

Bindings: `MAIL_DB` (D1, required), `ATTACH_BUCKET` (R2, optional), `AI` (Workers AI, optional).

---

## 🤖 Agent API

```bash
# 1. create a scoped token (admin)
curl -X POST https://<worker>/agent/tokens \
  -H "Authorization: Bearer $MAIL_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"signup-bot","prefixes":["aws"],"perms":["read","otp","links"]}'
# → {"token":"ep_ab12cd_9f8e...","prefixes":["aws"],"perms":[...]}

# 2. the bot polls for the code (long-poll up to 25s)
curl "https://<worker>/agent/otp?prefix=aws&wait_ms=20000" \
  -H "Authorization: Bearer ep_ab12cd_9f8e..."

# 3. or grabs the one-click login link
curl "https://<worker>/agent/links?prefix=aws" \
  -H "Authorization: Bearer ep_ab12cd_9f8e..."
```

Together with `mcp/`, an agent can do the whole loop: *register → wait for OTP →
open the verification link → confirm*.

---

## 🔐 Security model

- **Domain ownership = account ownership.** Each self-hoster runs their own
  Worker with their own Cloudflare account, so there is no multi-tenant blast radius.
- **Least privilege for agents:** prefix scope + permission set (`read`/`otp`/`links`/`send`/`delete`),
  hashed storage, per-minute rate limit, instant revocation.
- **Untrusted input by default:** mail bodies are stripped of invisible/hidden
  content and flagged for injection before any model sees them.
- **No credential in logs:** provider keys live in Worker secrets; API tokens are
  shown once at creation and stored only as SHA-256.
- **Not a bypass tool:** EdgePost has no CAPTCHA solving, no anti-bot evasion. If a
  site challenges you, a human steps in.

---

## 🧑‍💻 Development

```
web/                  # index.html + styles.css + app.js (source of truth)
worker/src/
  index.js            # thin Worker entry: email(), fetch(), scheduled()
  config.js           # env → config (no hard-coded domain/brand)
  auth.js             # single/multi-user login, HMAC cookie, prefix scoping
  validate.js         # shared route input parsing & bounds validation
  types.d.ts          # TypeScript/JSDoc contracts (`npm run typecheck`)
  helpers.js          # attachments (D1/R2), .eml export, rules, notifications
  db/
    schema.js         # idempotent D1 DDL & additive migrations
    maintenance.js    # Cron Trigger retention purge & orphan cleanup
  mail/
    mime.js           # pure MIME parsing / decoding / link extraction
    translate.js      # Workers AI + fallback multilingual translation
    queries.js        # row enrichment, inline CID payload, thread assembly
    inbound.js        # catch-all email() ingestion & forwarding pipeline
  routes/
    messages.js       # /inbox, /message/*, /messages/*, /attachment/*, /translate*
    compose.js        # /send, /sent/*, /drafts/*
    manage.js         # /aliases/*, /rules/*, /contacts, /settings/*
  providers/          # resend, brevo, mailgun, ses, smtp2go + fallback chain
  agent/              # scoped tokens (with expiry), HTMLRewriter sanitizer, routes, webhook
  generated/web.js    # build output (inlined UI) — do not edit
scripts/build.mjs     # inlines web/ into the Worker
scripts/init.mjs      # interactive + --yes non-interactive setup wizard
scripts/provision.mjs # zero-click Cloudflare Email Routing / DNS / Resend / Custom Domain API
mcp/server.mjs        # MCP stdio server
tests/                # 83 tests: MIME/GBK/CID, sanitizer, persist-first inbound, Cron purge, doctor/provisioner, providers, Remote MCP, idempotent send, 304 sync, webhooks, security hardening, multi-user/R2
```

```bash
npm run build         # inline web/ → worker/src/generated/web.js
npm run dev           # wrangler dev (local D1)
npm run check         # node --check across scripts & worker modules
npm run typecheck     # tsc --noEmit (JSDoc static type check)
npm test              # build + node --test (83 tests)
npm run provision     # standalone Cloudflare DNS + Email Routing + Resend provisioner (--dry-run supported)
npm run deploy        # build + wrangler deploy
```

---

## 🌐 Glama MCP Server Listing

EdgePost is listed on the [Glama MCP Server Directory](https://glama.ai/mcp/servers/@gyq901545-rgb/edgepost), where you can:

- Browse the server's MCP tools and check its quality score
- Test the server online using [MCP Inspector](https://glama.ai/mcp/inspector)

<a href="https://glama.ai/mcp/servers/@gyq901545-rgb/edgepost">
  <img width="380" height="200" src="https://glama.ai/mcp/servers/@gyq901545-rgb/edgepost/badges/card.svg" alt="EdgePost MCP server" />
</a>

---

## 🗺 Roadmap

- [x] **A (this release)** — modular native stack, config-driven deploy, 5 providers,
      R2 attachments, multi-user, scoped tokens, webhook, MCP, tests
- [ ] **B** — TypeScript + Hono + React/Tailwind monorepo rewrite (same API)
- [ ] Conversation view (chat-bubble mail threads)
- [ ] Realtime private rooms (WebSocket/Durable Objects, no provider quota)
- [ ] Contact groups, calendar invites, richer search

---

## License

MIT © contributors. Not affiliated with Cloudflare, Resend or any provider.

---

## ✅ Verification status (this release)

| Area | Evidence |
| :--- | :--- |
| Unit & SQLite integration tests | `npm test` + GitHub Actions CI (Node 22 & 24) → **82/82 pass** (MIME/GBK/CID/RFC2231 fixtures, `HTMLRewriter`/state-machine sanitizer, persist-first inbound + zero-leak translation switch, Cron retention + R2 cascade, doctor/provisioner, 6 providers incl. Cloudflare `send_email` & SES UTF-8, Remote MCP batch/quota, idempotent send race guard, password-bound session invalidation, multi-user isolation, R2 + D1 chunked attachments) |
| Static type & syntax check | `npm run check && npm run typecheck` (`node --check` + `tsc --noEmit` + `checkJs`) → **0 errors** across all scripts and Worker modules |
| Clean-room reproduction | Verified in GitHub Actions `ubuntu-latest` (`npm ci && npm run check && npm run typecheck && npm test`) and fresh Altare Go Debian VM (`npm ci`, 0 runtime deps) |
| Local Worker & live Cloudflare deploy | `wrangler deploy` live on Cloudflare Workers; `/`, `/health` (minimal public / full admin), `/manifest.webmanifest`, `/ui/login` (IP rate-limited), `/inbox` (`ETag`/`304`), `/agent/openapi.json`, and Hosted `/mcp` verified |
| Real outbound mail | `POST /agent/send` → Resend accepted real outbound delivery |
| Inbound email pipeline | Covered by end-to-end `worker.email()` SQLite integration tests; live catch-all delivery requires enabling Email Routing on your own Cloudflare Zone (see `npm run doctor`) |

> **Security note on `safe: true`:** Prompt-injection sanitization (`HTMLRewriter` + hidden-element stripping + instruction-pattern flagging) is defense-in-depth, **not** a trust guarantee. Treat every inbound email as untrusted data and enforce explicit prefix scopes, permissions, and human confirmation for sensitive actions.
>
> UI copy is Chinese-first; `BRAND_TITLE`, `BRAND_SHORT` and `DEFAULT_FROM` are configurable
> per deployment. Full en/zh i18n is planned for a future milestone.
