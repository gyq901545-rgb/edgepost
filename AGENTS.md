# EdgePost — AI Agent Deployment & Operations Guide

EdgePost is designed so an AI coding/ops agent (Claude Code, Codex, Cursor, Antigravity, etc.) can deploy a complete self-hosted mail domain in one non-interactive command — zero Cloudflare Dashboard clicking.

## 1. Zero-Click Non-Interactive Deployment

Set these environment variables and run `npm run init -- --yes --json`:

```bash
export MAIL_DOMAIN="mail.example.com"
export MAIL_PROVIDER="resend"                  # resend | brevo | mailgun | ses | smtp2go
export RESEND_API_KEY="re_..."
export CLOUDFLARE_API_TOKEN="..."              # temporary token with permissions below
export CUSTOM_DOMAIN="webmail.example.com"     # optional Workers Custom Domain

npm ci                                         # requires Node.js >= 22.12
npm run doctor -- --domain "$MAIL_DOMAIN" --custom-domain "$CUSTOM_DOMAIN" --json
npm run init -- --yes --json
```

### Required temporary `CLOUDFLARE_API_TOKEN` permissions
- `Account` → `Workers Scripts` → `Edit` (deploy Worker + attach Custom Domain)
- `Account` → `D1` → `Edit` (create D1 database)
- `Zone` → `DNS` → `Edit` (upsert MX, SPF, DKIM, DMARC)
- `Zone` → `Zone Settings` → `Edit` (enable Cloudflare Email Routing master switch on a new zone)
- `Zone` → `Email Routing Rules` → `Edit` (bind Catch-all → Worker)
- *(Optional)* `Account` → `Email Routing Addresses` → `Edit` (manage forwarding addresses)

> Security: Remind the human owner to revoke/delete any temporary provisioning token after setup. Secrets (`WEB_PASSWORD`, `SESSION_SECRET`, `MAIL_API_TOKEN`, provider keys) are pushed exclusively via `wrangler secret put` and never written into `wrangler.toml`.

## 2. Dry-Run & Standalone DNS/Email Provisioning

Always preview DNS/Catch-all changes before mutating a live domain:

```bash
npm run provision -- --domain example.com --worker edgepost --custom-domain mail.example.com --dry-run --json
```

Safety guard: `scripts/provision.mjs` refuses to overwrite an active Email Routing Catch-all pointing at a **different** Worker unless `--force-catch-all` is explicitly passed.

## 3. Verification Commands

```bash
npm run doctor      # zero-write preflight check (Node >= 22.12, CF token scopes, Email Routing, Resend quota)
npm run check       # Node syntax check across all Worker + script files
npm run typecheck   # tsc --noEmit (JSDoc static type checking)
npm test            # build + full unit/SQLite/R2/provision/doctor test suite
```
