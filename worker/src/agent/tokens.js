/**
 * Scoped agent tokens.
 *
 * A token looks like `ep_<keyId>_<secret>` and is stored as SHA-256(hash) only.
 * Each token carries a prefix scope (which aliases it may read) and a permission
 * set, so a "signup bot" can never read the human's private mailbox.
 */

const encoder = new TextEncoder();

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomHex(bytes) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return [...arr].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const ALL_PERMS = ["read", "otp", "links", "send", "delete"];

/** @type {WeakSet<object>} */
const _agentSchemaReady = new WeakSet();

/**
 * Escape SQLite LIKE wildcards (`\`, `%`, `_`) so literal prefixes cannot match unintended addresses.
 * Always pair with `ESCAPE '\\'`.
 * @param {string} str
 * @returns {string}
 */
export function escapeSqlLike(str) {
  return String(str || "").replace(/[\\%_]/g, "\\$&");
}

/**
 * Ensure agent token and rate-limit tables exist (including additive migrations).
 * Cached per D1 handle in a WeakSet so warm Worker isolates skip DDL round-trips.
 * @param {import("../types.js").D1Database} db
 */
export async function ensureAgentSchema(db) {
  if (_agentSchemaReady.has(db)) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS agent_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL DEFAULT '',
      key_id TEXT NOT NULL UNIQUE,
      token_hash TEXT NOT NULL,
      prefixes_json TEXT NOT NULL DEFAULT '[]',
      perms_json TEXT NOT NULL DEFAULT '["read","otp","links"]',
      created_at INTEGER NOT NULL,
      last_used_at INTEGER NOT NULL DEFAULT 0,
      revoked_at INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL DEFAULT 0,
      request_count INTEGER NOT NULL DEFAULT 0
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS agent_usage (
      token_id INTEGER NOT NULL,
      minute INTEGER NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (token_id, minute)
    )`),
  ]);
  try {
    await db.prepare(`ALTER TABLE agent_tokens ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0`).run();
  } catch {
    // Column already exists
  }
  _agentSchemaReady.add(db);
}

/**
 * Create a scoped agent token (returns plaintext once; only SHA-256 is stored).
 * @param {import("../types.js").D1Database} db
 * @param {{ name?: string, prefixes?: string[], perms?: string[], expiresInDays?: number, expiresAt?: number }} [opts]
 */
export async function createToken(db, { name, prefixes, perms, expiresInDays, expiresAt } = {}) {
  await ensureAgentSchema(db);
  const now = Date.now();
  const keyId = randomHex(6);
  const secret = randomHex(24);
  const token = `ep_${keyId}_${secret}`;
  const scope = Array.isArray(prefixes) && prefixes.length ? prefixes.map((p) => String(p).toLowerCase()) : ["*"];
  const allowed = Array.isArray(perms) && perms.length ? perms.filter((p) => ALL_PERMS.includes(p)) : ["read", "otp", "links"];
  let resolvedExpiresAt = 0;
  if (Number.isFinite(expiresAt) && Number(expiresAt) > now) {
    resolvedExpiresAt = Math.trunc(Number(expiresAt));
  } else if (Number.isFinite(expiresInDays) && Number(expiresInDays) > 0) {
    const cappedDays = Math.min(Number(expiresInDays), 3650);
    resolvedExpiresAt = now + Math.trunc(cappedDays * 86400 * 1000);
  }
  await db
    .prepare(
      `INSERT INTO agent_tokens (name, key_id, token_hash, prefixes_json, perms_json, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      String(name || "").slice(0, 80),
      keyId,
      await sha256Hex(token),
      JSON.stringify(scope),
      JSON.stringify(allowed),
      now,
      resolvedExpiresAt
    )
    .run();
  return { token, keyId, prefixes: scope, perms: allowed, expires_at: resolvedExpiresAt };
}

/**
 * List up to 100 agent tokens (metadata only — never returns hashes or secrets).
 * @param {import("../types.js").D1Database} db
 */
export async function listTokens(db) {
  await ensureAgentSchema(db);
  const now = Date.now();
  const res = await db
    .prepare(
      `SELECT id, name, key_id, prefixes_json, perms_json, created_at, last_used_at, revoked_at, expires_at, request_count
       FROM agent_tokens ORDER BY id DESC LIMIT 100`
    )
    .all();
  return (res.results || []).map((r) => {
    const exp = Number(r.expires_at || 0);
    return {
      id: r.id,
      name: r.name,
      key_id: r.key_id,
      prefixes: safeJson(r.prefixes_json, []),
      perms: safeJson(r.perms_json, []),
      created_at: r.created_at,
      last_used_at: r.last_used_at,
      revoked: Boolean(r.revoked_at),
      expires_at: exp,
      expired: Boolean(exp > 0 && exp <= now),
      request_count: r.request_count,
    };
  });
}

/**
 * Revoke an agent token by numeric id or key_id.
 * @param {import("../types.js").D1Database} db
 * @param {string | number} idOrKeyId
 * @returns {Promise<number>}
 */
export async function revokeToken(db, idOrKeyId) {
  await ensureAgentSchema(db);
  const raw = String(idOrKeyId || "").trim();
  if (!raw) return 0;
  const res = await db
    .prepare(`UPDATE agent_tokens SET revoked_at = ? WHERE (id = ? OR key_id = ?) AND revoked_at = 0`)
    .bind(Date.now(), Number(raw) || 0, raw)
    .run();
  return Number(res.meta?.changes || 0);
}

/**
 * Atomically charge `units` against a token's per-minute rate limit in a single D1 batch.
 * Only updates `agent_tokens.request_count` / `last_used_at` when within quota.
 * Stale `agent_usage` buckets are pruned by the scheduled maintenance Cron (`db/maintenance.js`).
 * @param {import("../types.js").D1Database} db
 * @param {number} tokenId
 * @param {number} units
 * @param {number} rateLimitPerMin
 * @param {number} [nowMs=Date.now()]
 * @returns {Promise<{ ok: boolean, used: number, limit: number }>}
 */
export async function consumeTokenQuota(db, tokenId, units = 1, rateLimitPerMin = 60, nowMs = Date.now()) {
  const cost = Math.max(1, Math.min(Math.trunc(Number(units) || 1), 100));
  const limit = Math.max(1, Math.trunc(Number(rateLimitPerMin) || 60));
  const minute = Math.floor(nowMs / 60000);
  const batchRes = await db.batch([
    db
      .prepare(
        `INSERT INTO agent_usage (token_id, minute, count) VALUES (?, ?, ?)
         ON CONFLICT(token_id, minute) DO UPDATE SET count = count + excluded.count`
      )
      .bind(tokenId, minute, cost),
    db.prepare(`SELECT count FROM agent_usage WHERE token_id = ? AND minute = ?`).bind(tokenId, minute),
    db
      .prepare(
        `UPDATE agent_tokens
         SET last_used_at = ?, request_count = request_count + ?
         WHERE id = ?
           AND COALESCE((SELECT count FROM agent_usage WHERE token_id = ? AND minute = ?), 0) <= ?`
      )
      .bind(nowMs, cost, tokenId, tokenId, minute, limit),
  ]);
  const used = Number(batchRes?.[1]?.results?.[0]?.count || 0);
  return { ok: used <= limit, used, limit };
}

/**
 * Verify a scoped agent Bearer token and enforce expiry + per-minute rate limit.
 * Warm requests require only 2 D1 round-trips (token lookup + batched quota/stats update).
 * @param {import("../types.js").D1Database} db
 * @param {Request} request
 * @param {{ rateLimitPerMin?: number, cost?: number }} [opts]
 * @returns {Promise<import("../types.js").AgentIdentity | import("../types.js").AgentAuthFailure>}
 */
export async function verifyToken(db, request, { rateLimitPerMin = 60, cost = 1 } = {}) {
  const auth = request.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return { ok: false, status: 401, error: "missing bearer token" };
  const token = auth.slice(7).trim();
  if (!token.startsWith("ep_")) return { ok: false, status: 401, error: "not an agent token" };

  await ensureAgentSchema(db);
  const hash = await sha256Hex(token);
  const row = await db
    .prepare(`SELECT id, name, prefixes_json, perms_json, revoked_at, expires_at FROM agent_tokens WHERE token_hash = ?`)
    .bind(hash)
    .first();
  if (!row || row.revoked_at) return { ok: false, status: 401, error: "invalid or revoked token" };
  const now = Date.now();
  const expiresAt = Number(row.expires_at || 0);
  if (expiresAt > 0 && expiresAt <= now) {
    return { ok: false, status: 401, error: "token expired" };
  }

  const quota = await consumeTokenQuota(db, Number(row.id), cost, rateLimitPerMin, now);
  if (!quota.ok) {
    return { ok: false, status: 429, error: `rate limit exceeded (${rateLimitPerMin}/min)`, tokenId: Number(row.id) };
  }

  return {
    ok: true,
    tokenId: Number(row.id),
    name: String(row.name || ""),
    prefixes: safeJson(row.prefixes_json, ["*"]),
    perms: safeJson(row.perms_json, []),
    expiresAt,
  };
}

export function canReadPrefix(identity, recipient) {
  const addr = String(recipient || "").trim().toLowerCase();
  if (!addr) return false;
  const local = addr.includes("@") ? addr.split("@")[0] : addr;
  return (identity.prefixes || ["*"]).some((raw) => {
    const p = String(raw || "").trim().toLowerCase();
    if (!p) return false;
    if (p === "*") return true;
    if (p.includes("@")) return addr === p;
    return local === p || local.startsWith(`${p}-`) || local.startsWith(`${p}+`);
  });
}

export function buildPrefixSqlClause(prefixes, col = "recipient") {
  const list = (Array.isArray(prefixes) ? prefixes : [])
    .map((p) => String(p || "").trim().toLowerCase())
    .filter(Boolean);
  if (!list.length || list.includes("*")) return { sql: "", binds: [] };
  const parts = [];
  const binds = [];
  for (const p of list) {
    if (p.includes("@")) {
      parts.push(`lower(${col}) = ?`);
      binds.push(p);
    } else {
      const esc = escapeSqlLike(p);
      parts.push(`(lower(${col}) LIKE ? ESCAPE '\\' OR lower(${col}) LIKE ? ESCAPE '\\' OR lower(${col}) LIKE ? ESCAPE '\\')`);
      binds.push(`${esc}@%`, `${esc}-%`, `${esc}+%`);
    }
  }
  return { sql: `(${parts.join(" OR ")})`, binds };
}

export function hasPerm(identity, perm) {
  return Array.isArray(identity.perms) && identity.perms.includes(perm);
}

function safeJson(raw, fallback) {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : fallback;
  } catch {
    return fallback;
  }
}
