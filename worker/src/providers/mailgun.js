/** Mailgun (https://mailgun.com) — POST /v3/{domain}/messages (multipart) */
import { base64ToBytes, normalizeAttachments, headersToObject } from "./common.js";

export const name = "mailgun";
export const requiredEnv = ["MAILGUN_API_KEY", "MAILGUN_DOMAIN"];

export async function send(env, msg) {
  const domain = String(env.MAILGUN_DOMAIN || "").trim();
  const region = String(env.MAILGUN_REGION || "").trim().toLowerCase(); // "" = US, "eu" = EU
  const host = region === "eu" ? "api.eu.mailgun.net" : "api.mailgun.net";
  if (!domain) return { ok: false, status: 400, error: "MAILGUN_DOMAIN not configured" };

  const form = new FormData();
  form.set("from", msg.from);
  for (const to of msg.to) form.append("to", to);
  for (const cc of msg.cc || []) form.append("cc", cc);
  for (const bcc of msg.bcc || []) form.append("bcc", bcc);
  form.set("subject", msg.subject);
  if (msg.text) form.set("text", msg.text);
  if (msg.html) form.set("html", msg.html);
  const headers = headersToObject(msg.headers);
  if (msg.replyTo && !headers["Reply-To"]) headers["Reply-To"] = msg.replyTo;
  for (const [k, v] of Object.entries(headers)) form.set(`h:${k}`, v);
  if (msg.scheduledAt) {
    // Mailgun accepts RFC 2822 dates for o:deliverytime
    form.set("o:deliverytime", new Date(msg.scheduledAt).toUTCString());
  }
  for (const a of normalizeAttachments(msg.attachments)) {
    const bytes = base64ToBytes(a.content);
    form.append("attachment", new Blob([bytes], { type: a.content_type }), a.filename);
  }

  const auth = btoa(`api:${env.MAILGUN_API_KEY}`);
  const r = await fetch(`https://${host}/v3/${encodeURIComponent(domain)}/messages`, {
    method: "POST",
    headers: { Authorization: `Basic ${auth}` },
    body: form,
  });
  const j = await r.json().catch(() => ({}));
  return {
    ok: r.ok,
    status: r.status,
    id: String(j?.id || ""),
    error: r.ok ? "" : String(j?.message || `HTTP ${r.status}`),
    raw: j,
  };
}
