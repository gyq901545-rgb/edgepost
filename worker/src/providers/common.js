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

export function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(String(text || ""));
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

/** RFC 2047 encode a header value when it contains non-ASCII. */
export function encodeHeaderValue(value) {
  const s = String(value || "");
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
