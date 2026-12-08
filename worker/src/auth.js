/**
 * Authentication & multi-user scope enforcement for EdgePost.
 *
 * - Single-user mode (default, USERS_JSON unset): password-only admin login via WEB_PASSWORD.
 * - Multi-user mode (MULTI_USER=1 or USERS_JSON set): email + password login against USERS_JSON,
 *   with admin vs prefix-scoped user isolation enforced on every mailbox route.
 * - Admin API Bearer token (MAIL_API_TOKEN): always resolves to admin identity.
 */
import { canReadPrefix, buildPrefixSqlClause } from "./agent/tokens.js";

export const COOKIE_NAME = "edgepost_session";
export const DEFAULT_LOGIN_MAX_FAILURES_PER_MIN = 5;

const enc = new TextEncoder();

/**
 * Extract client IP for brute-force protection (prefers Cloudflare's authoritative header).
 * @param {Request} request
 * @returns {string}
 */
export function getClientIp(request) {
  const cfIp = (request.headers.get("CF-Connecting-IP") || "").trim();
  if (cfIp) return cfIp.slice(0, 64);
  const xff = (request.headers.get("X-Forwarded-For") || "").split(",")[0].trim();
  if (xff) return xff.slice(0, 64);
  return "unknown";
}

/**
 * Check whether an IP has exceeded the per-minute failed login threshold.
 * @param {import("./types.js").D1Database} db
 * @param {string} ip
 * @param {number} [maxFailures=5]
 * @param {number} [nowMs=Date.now()]
 * @returns {Promise<{ allowed: boolean, failures: number, retryAfterSec: number }>}
 */
export async function checkLoginRateLimit(db, ip, maxFailures = DEFAULT_LOGIN_MAX_FAILURES_PER_MIN, nowMs = Date.now()) {
  const limit = Math.max(1, Math.trunc(Number(maxFailures) || DEFAULT_LOGIN_MAX_FAILURES_PER_MIN));
  const minute = Math.floor(nowMs / 60000);
  const retryAfterSec = Math.max(1, 60 - Math.floor((nowMs % 60000) / 1000));
  const row = await db
    .prepare(`SELECT failures FROM login_attempts WHERE ip = ? AND minute = ?`)
    .bind(ip, minute)
    .first();
  const failures = Number(row?.failures || 0);
  return { allowed: failures < limit, failures, retryAfterSec };
}

/**
 * Record a failed login attempt for the given IP in the current minute bucket.
 * @param {import("./types.js").D1Database} db
 * @param {string} ip
 * @param {number} [nowMs=Date.now()]
 */
export async function recordLoginFailure(db, ip, nowMs = Date.now()) {
  const minute = Math.floor(nowMs / 60000);
  await db
    .prepare(
      `INSERT INTO login_attempts (ip, minute, failures) VALUES (?, ?, 1)
       ON CONFLICT(ip, minute) DO UPDATE SET failures = failures + 1`
    )
    .bind(ip, minute)
    .run();
}

/**
 * Clear failed login attempts for the given IP in the current minute bucket after a valid login.
 * @param {import("./types.js").D1Database} db
 * @param {string} ip
 * @param {number} [nowMs=Date.now()]
 */
export async function clearLoginFailures(db, ip, nowMs = Date.now()) {
  const minute = Math.floor(nowMs / 60000);
  await db.prepare(`DELETE FROM login_attempts WHERE ip = ? AND minute = ?`).bind(ip, minute).run();
}

export function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = enc.encode(a);
  const bb = enc.encode(b);
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function toBase64Url(text) {
  const bytes = enc.encode(String(text || ""));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(b64u) {
  try {
    const pad = "=".repeat((4 - (b64u.length % 4)) % 4);
    const bin = atob(b64u.replace(/-/g, "+").replace(/_/g, "/") + pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return "";
  }
}

/**
 * Normalize a user config entry into an AuthUser shape.
 * @param {Partial<import("./types.js").UserConfigEntry>} u
 * @returns {import("./types.js").AuthUser}
 */
function normalizeUserRecord(u) {
  /** @type {"admin" | "user"} */
  const role = u.role === "admin" ? "admin" : "user";
  const email = String(u.email || "").trim().toLowerCase();
  const local = email.includes("@") ? email.split("@")[0] : email;
  /** @type {string[]} */
  let prefixes;
  if (Array.isArray(u.prefixes) && u.prefixes.length) {
    prefixes = u.prefixes.map((p) => String(p || "").trim().toLowerCase()).filter(Boolean);
  } else if (role === "admin") {
    prefixes = ["*"];
  } else {
    prefixes = local ? [local] : [];
  }
  return { email, role, prefixes };
}

/**
 * @param {import("./types.js").EdgePostConfig} cfg
 * @returns {boolean}
 */
export function isMultiUserEnabled(cfg) {
  return Boolean(cfg && cfg.multiUser && Array.isArray(cfg.users) && cfg.users.length > 0);
}

/**
 * Authenticate a webmail login request (single-user or multi-user mode).
 * @param {import("./types.js").EdgePostConfig} cfg
 * @param {import("./types.js").EdgePostEnv} env
 * @param {{ email?: string, password?: string }} [creds]
 * @returns {{ ok: boolean, user?: import("./types.js").AuthUser, error?: string }}
 */
export function authenticateLogin(cfg, env, { email = "", password = "" } = {}) {
  const pw = String(password || "").trim();
  if (!pw) return { ok: false, error: "请输入密码" };

  if (isMultiUserEnabled(cfg)) {
    const rawEmail = String(email || "").trim().toLowerCase();
    if (!rawEmail) return { ok: false, error: "请输入登录邮箱" };
    const matched = cfg.users.find((u) => {
      const ue = String(u.email || "").toLowerCase();
      return ue === rawEmail || (ue.includes("@") && ue.split("@")[0] === rawEmail);
    });
    if (!matched || !matched.password || !timingSafeEqual(pw, matched.password)) {
      return { ok: false, error: "邮箱或密码不正确" };
    }
    return { ok: true, user: normalizeUserRecord(matched) };
  }

  const expected = String(env.WEB_PASSWORD || "").trim();
  if (!expected || !timingSafeEqual(pw, expected)) {
    return { ok: false, error: "密码不正确" };
  }
  return { ok: true, user: { email: "admin", role: "admin", prefixes: ["*"] } };
}

async function sha256Short(text) {
  const buf = await crypto.subtle.digest("SHA-256", enc.encode(String(text || "")));
  return [...new Uint8Array(buf)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function resolveUserPassword(cfg, env, email) {
  const lower = String(email || "").trim().toLowerCase();
  if (cfg && isMultiUserEnabled(cfg)) {
    const found = cfg.users.find((u) => String(u.email || "").toLowerCase() === lower);
    return found ? String(found.password || "") : "";
  }
  return lower === "admin" ? String(env?.WEB_PASSWORD || "").trim() : "";
}

export async function signSessionCookie(user, env, ts = Math.floor(Date.now() / 1000), cfg = null) {
  const secret = env.SESSION_SECRET || env.MAIL_API_TOKEN || "";
  const email = String(user?.email || "admin").toLowerCase();
  const b64Email = toBase64Url(email);
  const currentPw = resolveUserPassword(cfg, env, email);
  const pwFp = await sha256Short(currentPw);
  const sig = await hmacHex(secret, `edgepost:v3:${ts}:${email}:${pwFp}`);
  return `v3.${ts}.${b64Email}.${sig}`;
}

/**
 * Verify HMAC-signed session cookie (bound to current password fingerprint so rotating
 * WEB_PASSWORD or USERS_JSON immediately revokes old sessions) and resolve the current user.
 * @param {Request} request
 * @param {import("./types.js").EdgePostEnv} env
 * @param {import("./types.js").EdgePostConfig} cfg
 * @returns {Promise<import("./types.js").AuthUser | null>}
 */
export async function verifySessionCookie(request, env, cfg) {
  const secret = env.SESSION_SECRET || env.MAIL_API_TOKEN || "";
  if (!secret) return null;
  const raw = request.headers.get("Cookie") || "";
  const parts = raw.split(";").map((s) => s.trim());
  let val = "";
  for (const p of parts) {
    if (p.startsWith(`${COOKIE_NAME}=`)) {
      val = p.slice(COOKIE_NAME.length + 1);
      break;
    }
  }
  if (!val) return null;

  const segs = val.split(".");
  if (segs.length !== 4 || segs[0] !== "v3") return null;
  const [, tsStr, b64Email, sig] = segs;
  if (!/^\d+$/.test(tsStr)) return null;
  const ts = Number(tsStr);
  if (Math.abs(Math.floor(Date.now() / 1000) - ts) > 35 * 86400) return null;
  const email = fromBase64Url(b64Email).toLowerCase();
  if (!email) return null;

  const currentPw = resolveUserPassword(cfg, env, email);
  if (!currentPw) return null;
  const pwFp = await sha256Short(currentPw);
  const expected = await hmacHex(secret, `edgepost:v3:${ts}:${email}:${pwFp}`);
  if (!timingSafeEqual(sig, expected)) return null;

  if (isMultiUserEnabled(cfg)) {
    const found = cfg.users.find((u) => String(u.email || "").toLowerCase() === email);
    if (!found) return null;
    return { ...normalizeUserRecord(found), via: "cookie" };
  }
  if (email !== "admin") return null;
  return { email: "admin", role: "admin", prefixes: ["*"], via: "cookie" };
}

/**
 * Resolve authenticated user from admin Bearer token or session cookie.
 * @param {Request} request
 * @param {import("./types.js").EdgePostEnv} env
 * @param {import("./types.js").EdgePostConfig} cfg
 * @returns {Promise<import("./types.js").AuthUser | null>}
 */
export async function resolveAuthUser(request, env, cfg) {
  const secret = env.MAIL_API_TOKEN;
  const auth = request.headers.get("Authorization") || "";
  if (secret && auth.startsWith("Bearer ") && timingSafeEqual(auth.slice(7).trim(), secret)) {
    return { email: "api-admin", role: "admin", prefixes: ["*"], via: "bearer" };
  }
  return await verifySessionCookie(request, env, cfg);
}

export function isAdmin(user) {
  return Boolean(user && user.role === "admin");
}

export function isUnrestricted(user) {
  return Boolean(user && user.role === "admin" && (!user.prefixes || user.prefixes.includes("*")));
}

export function userCanAccessAddress(user, address) {
  if (!user) return false;
  if (isUnrestricted(user)) return true;
  return canReadPrefix({ prefixes: user.prefixes || [] }, address);
}

export function userRecipientSql(user, col = "recipient") {
  if (isUnrestricted(user)) return { sql: "", binds: [] };
  const list = Array.isArray(user?.prefixes) ? user.prefixes : [];
  if (!list.length) return { sql: "1 = 0", binds: [] };
  return buildPrefixSqlClause(list, col);
}
