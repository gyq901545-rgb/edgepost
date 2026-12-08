/**
 * Outbound agent event webhook.
 *
 * Fires `mail.received` to AGENT_WEBHOOK_URL so external agents (n8n, Dify,
 * a VPS bot, your own scheduler) can be woken immediately instead of polling.
 * Payload is signed with HMAC-SHA256 in `X-EdgePost-Signature: sha256=<hex>`.
 */
import { sanitizeForLLMAsync } from "./sanitize.js";

const enc = new TextEncoder();

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function dispatchAgentWebhook(cfg, mail) {
  const url = cfg?.agent?.webhookUrl;
  if (!url) return { ok: false, skipped: true };

  const clean = cfg.agent.sanitizeForLLM
    ? await sanitizeForLLMAsync({ subject: mail.subject, text: mail.text_body || "", html: mail.html_body || "" })
    : { text: String(mail.text_body || ""), flags: [], safe: true };

  const payload = {
    event: "mail.received",
    domain: cfg.domain,
    mail: {
      id: mail.id,
      to: mail.recipient,
      from: mail.sender,
      subject: mail.subject || "",
      subject_zh: mail.subject_zh || "",
      otp: mail.otp_code || "",
      primary_link: mail.primary_link || "",
      action_links: mail.action_links || [],
      attachment_count: Number(mail.attachment_count || 0),
      received_at: mail.received_at,
      safe: clean.safe,
      safety_flags: clean.flags,
      text: clean.text,
    },
  };
  const body = JSON.stringify(payload);

  const headers = { "Content-Type": "application/json", "User-Agent": "edgepost-webhook/1.0" };
  if (cfg.agent.webhookSecret) {
    headers["X-EdgePost-Signature"] = `sha256=${await hmacHex(cfg.agent.webhookSecret, body)}`;
  }

  try {
    const r = await fetch(url, { method: "POST", headers, body });
    return { ok: r.ok, status: r.status };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}
