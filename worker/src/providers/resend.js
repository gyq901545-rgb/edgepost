/** Resend (https://resend.com) — https://resend.com/docs/api-reference/emails/send-email */
import { normalizeAttachments, headersToObject } from "./common.js";

export const name = "resend";
export const requiredEnv = ["RESEND_API_KEY"];

export async function send(env, msg) {
  const payload = { from: msg.from, to: msg.to, subject: msg.subject };
  if (msg.cc?.length) payload.cc = msg.cc;
  if (msg.bcc?.length) payload.bcc = msg.bcc;
  if (msg.text) payload.text = msg.text;
  if (msg.html) payload.html = msg.html;
  if (msg.replyTo) payload.reply_to = msg.replyTo;
  if (msg.scheduledAt) payload.scheduled_at = msg.scheduledAt;
  const atts = normalizeAttachments(msg.attachments);
  if (atts.length) payload.attachments = atts.map((a) => ({ filename: a.filename, content: a.content }));
  const headers = headersToObject(msg.headers);
  if (Object.keys(headers).length) payload.headers = headers;

  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
      "User-Agent": "edgepost-worker",
    },
    body: JSON.stringify(payload),
  });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, id: String(j?.id || ""), error: r.ok ? "" : String(j?.message || j?.error || `HTTP ${r.status}`), raw: j };
}
