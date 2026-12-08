/**
 * Shared input parsing & validation helpers for Worker routes.
 */

/**
 * Parse a positive integer from a string/number; returns null if invalid.
 * @param {unknown} raw
 * @returns {number | null}
 */
export function parsePositiveInt(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Deduplicate and bound an array of positive integer IDs.
 * @param {unknown} raw
 * @param {number} [maxCount=100]
 * @returns {number[]}
 */
export function parseIdList(raw, maxCount = 100) {
  const arr = Array.isArray(raw) ? raw : raw !== undefined && raw !== null ? [raw] : [];
  /** @type {number[]} */
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const n = parsePositiveInt(item);
    if (n !== null && !seen.has(n)) {
      seen.add(n);
      out.push(n);
      if (out.length >= maxCount) break;
    }
  }
  return out;
}

/**
 * Clamp an integer query/body parameter into [min, max].
 * @param {unknown} raw
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
export function clampInt(raw, fallback, min, max) {
  if (raw === null || raw === undefined || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

/**
 * Normalize a string and cap its length safely.
 * @param {unknown} raw
 * @param {number} maxLen
 * @param {boolean} [trim=true]
 * @returns {string}
 */
export function boundedString(raw, maxLen, trim = true) {
  const s = String(raw ?? "");
  return (trim ? s.trim() : s).slice(0, maxLen);
}

/**
 * Parse a JSON request body safely; always returns a plain object.
 * @param {Request} request
 * @returns {Promise<Record<string, any>>}
 */
export async function readJsonBody(request) {
  try {
    const data = await request.json();
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

/**
 * Validate an optional ISO-8601 scheduled send timestamp (returns "" if empty, null if invalid).
 * @param {unknown} raw
 * @returns {string | null}
 */
export function parseScheduledAt(raw) {
  const s = boundedString(raw, 64);
  if (!s) return "";
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return null;
  return s;
}
