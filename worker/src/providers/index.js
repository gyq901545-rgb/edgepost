/**
 * Provider registry: pick an outbound adapter from MAIL_PROVIDER.
 * Falls back through MAIL_PROVIDER_FALLBACK (comma separated) when the primary
 * is missing credentials or returns a transport-level failure.
 */
import * as resend from "./resend.js";
import * as cloudflare from "./cloudflare.js";
import * as brevo from "./brevo.js";
import * as mailgun from "./mailgun.js";
import * as smtp2go from "./smtp2go.js";
import * as ses from "./ses.js";

export const PROVIDERS = { resend, cloudflare, brevo, mailgun, smtp2go, ses };

export function listProviders() {
  return Object.entries(PROVIDERS).map(([key, mod]) => ({ key, requiredEnv: mod.requiredEnv }));
}

/**
 * Report configuration readiness for each outbound mail provider.
 * @param {Partial<import("../types.js").EdgePostEnv>} env
 */
export function providerStatus(env) {
  return Object.entries(PROVIDERS).map(([key, mod]) => ({
    key,
    configured: mod.requiredEnv.every((k) => Boolean(env[k])),
    missing: mod.requiredEnv.filter((k) => !env[k]),
  }));
}

function resolveChain(env, cfg) {
  const primary = String(cfg.provider || "resend").toLowerCase();
  const fallback = String(env.MAIL_PROVIDER_FALLBACK || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set([primary, ...fallback])];
}

/**
 * Send an email through the primary configured provider with server-error fallback chain.
 * @param {import("../types.js").EdgePostEnv} env
 * @param {import("../types.js").EdgePostConfig} cfg
 * @param {import("../types.js").OutboundMessage} msg
 * @returns {Promise<import("../types.js").OutboundResult>}
 */
export async function sendEmail(env, cfg, msg) {
  const chain = resolveChain(env, cfg);
  const attempts = [];
  for (const key of chain) {
    const mod = PROVIDERS[key];
    if (!mod) {
      attempts.push({ provider: key, ok: false, error: "unknown provider" });
      continue;
    }
    const missing = mod.requiredEnv.filter((k) => !env[k]);
    if (missing.length) {
      attempts.push({ provider: key, ok: false, error: `missing env: ${missing.join(", ")}` });
      continue;
    }
    try {
      const res = await mod.send(env, msg, cfg);
      if (res.ok) return { ...res, provider: key, attempts };
      attempts.push({ provider: key, ok: false, status: res.status, error: res.error });
      // Only fall through on transport/server errors, not on user errors (4xx).
      if (res.status && res.status >= 400 && res.status < 500) break;
    } catch (err) {
      attempts.push({ provider: key, ok: false, error: String(err?.message || err) });
    }
  }
  const last = attempts[attempts.length - 1] || {};
  return {
    ok: false,
    status: last.status || 502,
    provider: last.provider || cfg.provider,
    error: last.error || "no provider configured",
    attempts,
  };
}
