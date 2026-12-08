/**
 * EdgePost runtime configuration.
 *
 * Every deployment-specific value (domain, brand, forwarding, provider) lives
 * here and comes from Worker env vars / secrets — never hard-coded in routes.
 * Self-hosters only need to set MAIL_DOMAIN + one provider key to get going.
 */

export const EDGEPOST_VERSION = "1.2.0";

const DEFAULT_ATTACH_LIMITS = { maxPerEmail: 12, maxBytesPerAtt: 12 * 1024 * 1024, maxBytesPerEmail: 18 * 1024 * 1024 };
// Cloudflare Email Routing enforces a 25 MiB raw MIME message ceiling (~18 MiB binary payload after ~33% Base64 overhead).
const R2_DEFAULT_MAX_ATT_BYTES = 18 * 1024 * 1024;

/**
 * Parse a comma-separated string into lowercase tokens.
 * @param {unknown} raw
 * @returns {string[]}
 */
function csv(raw) {
  return String(raw || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Parse a non-negative integer retention setting with a safe fallback.
 * @param {unknown} raw
 * @param {number} fallback
 * @returns {number}
 */
function parseRetentionDays(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(Math.trunc(n), 3650);
}

/**
 * Load EdgePost runtime configuration from Worker environment bindings.
 * @param {Partial<import("./types.js").EdgePostEnv>} [env={}]
 * @returns {import("./types.js").EdgePostConfig}
 */
export function loadConfig(env = {}) {
  const retention = {
    trashDays: parseRetentionDays(env.TRASH_RETENTION_DAYS, 30),
    spamDays: parseRetentionDays(env.SPAM_RETENTION_DAYS, 30),
    usageWindowMinutes: 60,
  };
  const allowGoogleTranslateFallback = String(env.ALLOW_GOOGLE_TRANSLATE_FALLBACK || "0") === "1";
  const translateEnabled = String(env.ENABLE_TRANSLATE || "1") !== "0" && Boolean(env.AI || allowGoogleTranslateFallback);

  const rawDomainList = [
    ...csv(env.MAIL_DOMAIN),
    ...csv(env.MAIL_DOMAINS),
  ];
  const domainRe = /^[a-z0-9.-]+\.[a-z]{2,}$/;
  const domains = [...new Set(rawDomainList.filter((d) => domainRe.test(d)))];
  const domain = domains[0] || "";
  if (!domain) {
    // Fail loudly in /health and routes rather than silently using someone else's domain.
    return {
      invalid: true,
      error: "MAIL_DOMAIN is missing or invalid (set it to the domain you routed to this Worker, e.g. mail.example.com)",
      domain: "",
      domains: [],
      brandTitle: "EdgePost",
      brandShort: "EdgePost",
      brandTagline: "",
      defaultFrom: "",
      defaultFromName: "",
      forwardTargets: [],
      publicBaseUrl: "",
      provider: "resend",
      r2: Boolean(env.ATTACH_BUCKET),
      translateEnabled,
      allowGoogleTranslateFallback,
      multiUser: String(env.MULTI_USER || "0") === "1" || Boolean(env.USERS_JSON),
      users: parseUsers(env),
      agent: parseAgent(env, ""),
      retention,
      limits: DEFAULT_ATTACH_LIMITS,
      features: baseFeatures(env),
    };
  }

  const brandTitle = String(env.BRAND_TITLE || "").trim() || `${domain} Webmail`;
  const brandShort = String(env.BRAND_SHORT || "").trim() || "EdgePost";
  const brandTagline =
    String(env.BRAND_TAGLINE || "").trim() ||
    "Cloudflare-edge personal mail domain: aliases, folders, attachments, filter rules, IMAP-free AI access.";
  const defaultFromName = String(env.DEFAULT_FROM_NAME || "").trim();
  const defaultFromRaw = String(env.DEFAULT_FROM || "").trim();
  const defaultFrom = defaultFromRaw || (defaultFromName ? `${defaultFromName} <hello@${domain}>` : `EdgePost <hello@${domain}>`);

  return {
    invalid: false,
    domain,
    domains,
    brandTitle,
    brandShort,
    brandTagline,
    defaultFrom,
    defaultFromName,
    forwardTargets: csv(env.FORWARD_TARGETS),
    publicBaseUrl: String(env.PUBLIC_BASE_URL || "").replace(/\/$/, ""),
    provider: String(env.MAIL_PROVIDER || "resend").toLowerCase(),
    r2: Boolean(env.ATTACH_BUCKET),
    translateEnabled,
    allowGoogleTranslateFallback,
    multiUser: String(env.MULTI_USER || "0") === "1" || Boolean(env.USERS_JSON),
    users: parseUsers(env),
    agent: parseAgent(env, domain),
    retention,
    limits: {
      maxPerEmail: Number(env.MAX_ATTACHMENTS_PER_EMAIL || DEFAULT_ATTACH_LIMITS.maxPerEmail),
      maxBytesPerAtt: Number(env.MAX_ATTACHMENT_BYTES || (Boolean(env.ATTACH_BUCKET) ? R2_DEFAULT_MAX_ATT_BYTES : DEFAULT_ATTACH_LIMITS.maxBytesPerAtt)),
      maxBytesPerEmail: Number(env.MAX_EMAIL_ATTACHMENT_BYTES || DEFAULT_ATTACH_LIMITS.maxBytesPerEmail),
    },
    features: baseFeatures(env),
  };
}

/**
 * Optional multi-user table: USERS_JSON=[{"email":"a@x.com","password":"..","role":"admin"}]
 * @param {Partial<import("./types.js").EdgePostEnv>} env
 * @returns {import("./types.js").UserConfigEntry[]}
 */
function parseUsers(env) {
  const raw = String(env.USERS_JSON || "").trim();
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((u) => u && typeof u.email === "string")
      .map((u) => ({
        email: u.email.toLowerCase(),
        password: String(u.password || ""),
        role: u.role === "admin" ? "admin" : "user",
        prefixes: Array.isArray(u.prefixes) ? u.prefixes.map((p) => String(p).toLowerCase()) : null,
      }));
  } catch {
    return [];
  }
}

function parseAgent(env, domain) {
  return {
    enabled: String(env.ENABLE_AGENT_API || "1") !== "0",
    // Max OTP/link lookups a scoped token may perform per minute (soft guard).
    rateLimitPerMin: Number(env.AGENT_RATE_LIMIT_PER_MIN || 60),
    // Strip prompt-injection bait / hidden text before handing mail to an LLM.
    sanitizeForLLM: String(env.AGENT_SANITIZE || "1") !== "0",
    webhookUrl: String(env.AGENT_WEBHOOK_URL || "").trim(),
    webhookSecret: String(env.AGENT_WEBHOOK_SECRET || "").trim(),
    defaultPrefixScope: String(env.AGENT_DEFAULT_PREFIX_SCOPE || "*"),
    domain,
  };
}

function baseFeatures(env) {
  return [
    "catch-all-email-worker",
    "d1-storage",
    Boolean(env.ATTACH_BUCKET) ? "r2-attachments" : "d1-chunked-attachments",
    "folders-star-archive-spam-trash",
    "drafts-forward-markdown-signature-undo-schedule",
    "alias-ledger-and-block",
    "labels-and-filter-rules",
    "webhook-push-notifications",
    "spf-dkim-dmarc-verify-and-eml-export",
    "advanced-search-and-thread-grouping",
    "contacts-autocomplete",
    "html-sandbox-viewer",
    "cid-inline-images",
    "remote-image-privacy-blocker",
    String(env.ENABLE_TRANSLATE || "1") !== "0" && Boolean(env.AI || String(env.ALLOW_GOOGLE_TRANSLATE_FALLBACK || "0") === "1")
      ? "auto-translate-multilang-zh"
      : "translate-disabled",
    "pwa-dark-mode-shortcuts",
    "agent-api-scoped-tokens",
    "agent-webhook-events",
    "cron-retention-cleanup",
    "mcp-server-remote-http",
    "openapi-spec",
    "idempotent-send",
    "multi-domain",
    ...(Boolean(env.AI) ? ["ai-summarize-and-draft"] : []),
  ];
}

/** Provider credentials required by each outbound adapter (for /health + init wizard). */
export const PROVIDER_ENV_MAP = {
  resend: ["RESEND_API_KEY"],
  cloudflare: ["SEND_EMAIL"],
  brevo: ["BREVO_API_KEY"],
  mailgun: ["MAILGUN_API_KEY", "MAILGUN_DOMAIN"],
  ses: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION"],
  smtp2go: ["SMTP2GO_API_KEY"],
};
