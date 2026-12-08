/** Shared helpers for outbound provider adapters. */

export function parseAddress(raw) {
  const s = String(raw || "").trim();
  const m = s.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  if (m) return { name: m[1].replace(/^"|"$/g, "").trim(), email: m[2].trim() };
  return { name: "", email: s };
}

export function formatAddress({ name, email }) {
  return name ? `${name} <${email}>` : email;
}

export function base64ToBytes(b64) {
  const bin = atob(String(b64 || ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function headersToObject(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) if (k && v != null && v !== "") out[String(k)] = String(v);
  return out;
}

/** RFC 2047 encode a header value when it contains non-ASCII. */
export function encodeHeaderValue(value) {
  const s = String(value || "");
  // eslint-disable-next-line no-control-regex
  if (!/[^\x00-\x7F]/.test(s)) return s;
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return `=?UTF-8?B?${btoa(bin)}?=`;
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
