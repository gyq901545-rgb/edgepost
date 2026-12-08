/** Brevo (https://brevo.com) — POST /v3/smtp/email */
import { parseAddress, normalizeAttachments, headersToObject } from "./common.js";

export const name = "brevo";
export const requiredEnv = ["BREVO_API_KEY"];

export async function send(env, msg) {
  const from = parseAddress(msg.from);
  if (!from.email) return { ok: false, status: 400, error: "invalid from address" };

  const payload = {
    sender: from.name ? { email: from.email, name: from.name } : { email: from.email },
    to: msg.to.map((e) => ({ email: e })),
    subject: msg.subject,
  };
  if (msg.cc?.length) payload.cc = msg.cc.map((e) => ({ email: e }));
  if (msg.bcc?.length) payload.bcc = msg.bcc.map((e) => ({ email: e }));
  if (msg.text) payload.textContent = msg.text;
  if (msg.html) payload.htmlContent = msg.html;
  if (msg.replyTo) payload.replyTo = { email: parseAddress(msg.replyTo).email };
  if (msg.scheduledAt) payload.scheduledAt = new Date(msg.scheduledAt).toISOString();
  const headers = headersToObject(msg.headers);
  if (Object.keys(headers).length) payload.headers = headers;
  const atts = normalizeAttachments(msg.attachments);
  if (atts.length) payload.attachment = atts.map((a) => ({ name: a.filename, content: a.content }));

  const r = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": env.BREVO_API_KEY, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(payload),
  });
  const j = await r.json().catch(() => ({}));
  return {
    ok: r.ok,
    status: r.status,
    id: String(j?.messageId || ""),
    error: r.ok ? "" : String(j?.message || j?.code || `HTTP ${r.status}`),
    raw: j,
  };
}
