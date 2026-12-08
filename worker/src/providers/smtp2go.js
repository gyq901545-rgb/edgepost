/** SMTP2GO (https://smtp2go.com) — POST /v3/email/send */
import { parseAddress, normalizeAttachments, headersToObject } from "./common.js";

export const name = "smtp2go";
export const requiredEnv = ["SMTP2GO_API_KEY"];

export async function send(env, msg) {
  const sender = parseAddress(msg.from);
  const payload = {
    api_key: env.SMTP2GO_API_KEY,
    sender: msg.from,
    to: msg.to,
    subject: msg.subject,
  };
  if (msg.cc?.length) payload.cc = msg.cc;
  if (msg.bcc?.length) payload.bcc = msg.bcc;
  if (msg.text) payload.text_body = msg.text;
  if (msg.html) payload.html_body = msg.html;
  if (msg.replyTo) payload.custom_headers = [{ header: "Reply-To", value: msg.replyTo }];
  const headers = headersToObject(msg.headers);
  const custom = Object.entries(headers).map(([header, value]) => ({ header, value }));
  if (custom.length) payload.custom_headers = [...(payload.custom_headers || []), ...custom];
  const atts = normalizeAttachments(msg.attachments);
  if (atts.length) {
    payload.attachments = atts.map((a) => ({ filename: a.filename, fileblob: a.content, mimetype: a.content_type }));
  }
  if (!sender.email) return { ok: false, status: 400, error: "invalid from address" };

  const r = await fetch("https://api.smtp2go.com/v3/email/send", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(payload),
  });
  const j = await r.json().catch(() => ({}));
  const data = j?.data || {};
  const ok = r.ok && Number(data.succeeded || 0) > 0;
  return {
    ok,
    status: r.status,
    id: String((data.email_id || (Array.isArray(data.emails) ? data.emails[0] : "")) || ""),
    error: ok ? "" : String(data.error || j?.error || `HTTP ${r.status}`),
    raw: j,
  };
}
