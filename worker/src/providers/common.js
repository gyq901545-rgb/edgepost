/** Shared helpers for outbound provider adapters. */

const RESERVED_MIME_HEADERS = new Set([
  "from",
  "to",
  "cc",
  "bcc",
  "sender",
  "return-path",
  "reply-to",
  "date",
  "subject",
  "message-id",
  "mime-version",
  "content-type",
  "content-transfer-encoding",
  "content-disposition",
  "dkim-signature",
  "domainkey-signature",
  "received",
  "authentication-results",
  "arc-seal",
  "arc-message-signature",
  "arc-authentication-results",
  "delivered-to",
  "x-original-to",
]);

/** Strip CR/LF/NUL characters to prevent SMTP/MIME header injection. */
export function sanitizeHeaderValue(value, maxLen = 1000) {
  return String(value ?? "")
    .replace(/[\r\n\0]+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/** Validate a custom header name (RFC 5322 token, non-reserved). */
export function isSafeCustomHeaderName(name) {
  const k = String(name || "").trim();
  if (!k || k.length > 64) return false;
  if (!/^[A-Za-z0-9-]+$/.test(k)) return false;
  return !RESERVED_MIME_HEADERS.has(k.toLowerCase());
}

export function parseAddress(raw) {
  const s = sanitizeHeaderValue(raw, 320);
  const m = s.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  if (m) return { name: m[1].replace(/^"|"$/g, "").trim(), email: m[2].trim() };
  return { name: "", email: s };
}

export function formatAddress({ name, email }) {
  const cleanEmail = sanitizeHeaderValue(email, 256);
  const cleanName = sanitizeHeaderValue(name, 160);
  return cleanName ? `${cleanName} <${cleanEmail}>` : cleanEmail;
}

export function base64ToBytes(b64) {
  const bin = atob(String(b64 || ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function headersToObject(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const key = String(k || "").trim();
    if (!key || v == null || v === "") continue;
    if (!/^[A-Za-z0-9-]+$/.test(key) || RESERVED_MIME_HEADERS.has(key.toLowerCase())) continue;
    const val = sanitizeHeaderValue(v, 1000);
    if (val) out[key] = val;
  }
  return out;
}

export function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(String(text || ""));
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

/** RFC 2047 encode a header value when it contains non-ASCII (always strips CR/LF/NUL). */
export function encodeHeaderValue(value) {
  const s = sanitizeHeaderValue(value, 2000);
  // eslint-disable-next-line no-control-regex
  if (!/[^\x00-\x7F]/.test(s)) return s;
  return `=?UTF-8?B?${utf8ToBase64(s)}?=`;
}

/** RFC 2047 encode the display name of an address while preserving <email>. */
export function encodeAddressHeader(raw) {
  const { name, email } = parseAddress(raw);
  if (!email) return encodeHeaderValue(raw);
  return name ? `${encodeHeaderValue(name)} <${email}>` : email;
}

/** Normalize a provider-specific attachment list into {filename, content, content_type}. */
export function normalizeAttachments(list) {
  return (Array.isArray(list) ? list : [])
    .filter((a) => a && a.content)
    .map((a) => ({
      filename: String(a.filename || "attachment.bin").slice(0, 200),
      content: String(a.content),
      content_type: String(a.content_type || "application/octet-stream").slice(0, 120),
    }));
}
