/**
 * Cloudflare native Email Service outbound adapter (`send_email` Worker binding).
 *
 * Configure in wrangler.toml:
 *   send_email = [{ name = "SEND_EMAIL" }]
 *   MAIL_PROVIDER = "cloudflare"
 *
 * Uses the 2026 Cloudflare Email Service structured `send()` API so self-hosters
 * can send directly from Cloudflare without a third-party SMTP/API provider.
 */
import { headersToObject, normalizeAttachments, parseAddress } from "./common.js";

export const name = "cloudflare";
export const requiredEnv = ["SEND_EMAIL"];

const RESERVED_HEADERS = new Set(["from", "to", "cc", "bcc", "subject", "reply-to", "content-type", "mime-version"]);

const CLIENT_ERROR_CODES = new Set([
  "E_VALIDATION_ERROR",
  "E_FIELD_MISSING",
  "E_TOO_MANY_RECIPIENTS",
  "E_TOO_MANY_ATTACHMENTS",
  "E_SENDER_NOT_VERIFIED",
  "E_SENDER_DOMAIN_NOT_AVAILABLE",
  "E_SENDER_DOMAIN_NOT_CONFIGURED",
  "E_RECIPIENT_NOT_ALLOWED",
  "E_RECIPIENT_PLAN_RESTRICTED",
  "E_RECIPIENT_SUPPRESSED",
  "E_CONTENT_TOO_LARGE",
  "E_HEADER_NOT_ALLOWED",
  "E_HEADER_USE_API_FIELD",
  "E_HEADER_VALUE_INVALID",
  "E_HEADER_VALUE_TOO_LONG",
  "E_HEADER_NAME_INVALID",
  "E_HEADERS_TOO_LARGE",
  "E_HEADERS_TOO_MANY",
]);

function mapCloudflareErrorStatus(code) {
  if (!code) return 502;
  if (code === "E_RATE_LIMIT_EXCEEDED" || code === "E_DAILY_LIMIT_EXCEEDED") return 429;
  if (code === "E_ACCOUNT_SUSPENDED") return 403;
  if (CLIENT_ERROR_CODES.has(code)) return 400;
  return 502;
}

/**
 * Send an outbound message through Cloudflare's `SEND_EMAIL` binding.
 * @param {import("../types.js").EdgePostEnv} env
 * @param {import("../types.js").OutboundMessage} msg
 * @returns {Promise<import("../types.js").OutboundResult>}
 */
export async function send(env, msg) {
  const binding = env.SEND_EMAIL;
  if (!binding || typeof binding.send !== "function") {
    return { ok: false, status: 500, error: "SEND_EMAIL binding is not configured in wrangler.toml" };
  }

  const parsedFrom = parseAddress(msg.from);
  const fromField = parsedFrom.name
    ? { email: parsedFrom.email, name: parsedFrom.name }
    : (parsedFrom.email || String(msg.from || ""));

  /** @type {Record<string, any>} */
  const payload = {
    from: fromField,
    to: Array.isArray(msg.to) && msg.to.length === 1 ? msg.to[0] : (msg.to || []),
    subject: String(msg.subject || ""),
  };
  if (msg.cc?.length) payload.cc = msg.cc;
  if (msg.bcc?.length) payload.bcc = msg.bcc;
  if (msg.replyTo) payload.replyTo = msg.replyTo;
  if (msg.text) payload.text = msg.text;
  if (msg.html) payload.html = msg.html;

  const rawHeaders = headersToObject(msg.headers);
  /** @type {Record<string, string>} */
  const customHeaders = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (!RESERVED_HEADERS.has(k.toLowerCase()) && v) {
      customHeaders[k] = v;
    }
  }
  if (Object.keys(customHeaders).length) payload.headers = customHeaders;

  const atts = normalizeAttachments(msg.attachments);
  if (atts.length) {
    payload.attachments = atts.map((a) => ({
      filename: a.filename,
      content: a.content,
      type: a.content_type || "application/octet-stream",
      disposition: "attachment",
    }));
  }

  try {
    const out = await binding.send(payload);
    const id = out && typeof out === "object" && out.messageId ? String(out.messageId) : `cf-${Date.now()}`;
    return { ok: true, status: 200, id, raw: out || { messageId: id } };
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String(err.code || "") : "";
    const status = mapCloudflareErrorStatus(code);
    const errMsg = code ? `${code}: ${String(err?.message || err)}` : String(err?.message || err);
    return { ok: false, status, error: errMsg, raw: { code, message: String(err?.message || err) } };
  }
}
