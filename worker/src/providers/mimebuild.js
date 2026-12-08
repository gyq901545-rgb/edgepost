/** Build a standards-compliant raw MIME message (used by Amazon SES SendRawEmail). */
import { encodeHeaderValue, encodeAddressHeader, utf8ToBase64, sanitizeHeaderValue, isSafeCustomHeaderName } from "./common.js";

const CRLF = "\r\n";

function wrap76(b64) {
  const s = String(b64 || "");
  const out = [];
  for (let i = 0; i < s.length; i += 76) out.push(s.slice(i, i + 76));
  return out.join(CRLF);
}

function encodeParamFilename(name) {
  // RFC 2231 for non-ASCII filenames, plain quoting otherwise
  // eslint-disable-next-line no-control-regex
  if (!/[^\x00-\x7F]/.test(name)) return `filename="${name.replace(/"/g, "")}"`;
  return `filename*=UTF-8''${encodeURIComponent(name)}`;
}

export function buildRawMime(msg) {
  const boundaryMixed = `edgepost-mixed-${crypto.randomUUID()}`;
  const boundaryAlt = `edgepost-alt-${crypto.randomUUID()}`;
  const headers = msg.headers || {};
  const date = new Date(msg.date || Date.now()).toUTCString();

  const lines = [];
  lines.push(`From: ${encodeAddressHeader(msg.from)}`);
  lines.push(`To: ${msg.to.map(encodeAddressHeader).join(", ")}`);
  if (msg.cc?.length) lines.push(`Cc: ${msg.cc.map(encodeAddressHeader).join(", ")}`);
  lines.push(`Subject: ${encodeHeaderValue(msg.subject)}`);
  lines.push(`Date: ${date}`);
  if (msg.messageId) lines.push(`Message-ID: ${msg.messageId}`);
  if (headers["In-Reply-To"]) lines.push(`In-Reply-To: ${sanitizeHeaderValue(headers["In-Reply-To"], 300)}`);
  if (headers["References"]) lines.push(`References: ${sanitizeHeaderValue(headers["References"], 1000)}`);
  if (msg.replyTo) lines.push(`Reply-To: ${encodeAddressHeader(msg.replyTo)}`);
  for (const [k, v] of Object.entries(headers)) {
    const key = String(k || "").trim();
    if (!key || !isSafeCustomHeaderName(key)) continue;
    if (["in-reply-to", "references"].includes(key.toLowerCase())) continue;
    const cleanVal = encodeHeaderValue(v);
    if (cleanVal) lines.push(`${key}: ${cleanVal}`);
  }
  lines.push("MIME-Version: 1.0");
  lines.push(`Content-Type: multipart/mixed; boundary="${boundaryMixed}"`);
  lines.push("");
  lines.push(`--${boundaryMixed}`);
  lines.push(`Content-Type: multipart/alternative; boundary="${boundaryAlt}"`);
  lines.push("");
  lines.push(`--${boundaryAlt}`);
  lines.push("Content-Type: text/plain; charset=UTF-8");
  lines.push("Content-Transfer-Encoding: base64");
  lines.push("");
  lines.push(wrap76(utf8ToBase64(msg.text || "")));
  lines.push("");
  lines.push(`--${boundaryAlt}`);
  lines.push("Content-Type: text/html; charset=UTF-8");
  lines.push("Content-Transfer-Encoding: base64");
  lines.push("");
  lines.push(wrap76(utf8ToBase64(msg.html || msg.text || "")));
  lines.push("");
  lines.push(`--${boundaryAlt}--`);

  for (const a of msg.attachments || []) {
    const safeName = encodeHeaderValue(String(a.filename || "attachment.bin").replace(/"/g, ""));
    lines.push("");
    lines.push(`--${boundaryMixed}`);
    lines.push(`Content-Type: ${a.content_type || "application/octet-stream"}; name="${safeName}"`);
    lines.push(`Content-Disposition: attachment; ${encodeParamFilename(a.filename)}`);
    lines.push("Content-Transfer-Encoding: base64");
    lines.push("");
    lines.push(wrap76(a.content));
  }
  lines.push("");
  lines.push(`--${boundaryMixed}--`);
  lines.push("");

  return lines.join(CRLF);
}
