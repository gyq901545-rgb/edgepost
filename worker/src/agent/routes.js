/**
 * Agent API — the differentiating piece.
 *
 * Route prefix: /agent/*
 * Auth: `Authorization: Bearer ep_<keyId>_<secret>` (scoped) OR the admin
 * cookie / MAIL_API_TOKEN for token management.
 *
 * Endpoints
 *   GET  /agent/openapi.json      machine-readable OpenAPI 3.1 schema (public)
 *   GET  /agent/me                token self-check (scope + perms + domains)
 *   GET  /agent/latest            newest mails in scope (subject/otp/links/safe text)
 *   GET  /agent/otp               newest OTP (supports wait_ms long-poll + safety flags)
 *   GET  /agent/links             newest action links (supports wait_ms long-poll + safety flags)
 *   GET  /agent/wait              combined long-poll waiting for newest OTP or action link
 *   POST /agent/send              send / thread-reply with optional Idempotency-Key (perm: send)
 *   GET  /agent/tokens            list tokens            [admin]
 *   POST /agent/tokens            create token           [admin]
 *   POST /agent/tokens/revoke     revoke token           [admin]
 */
import { verifyToken, createToken, listTokens, revokeToken, canReadPrefix, hasPerm, buildPrefixSqlClause, ALL_PERMS } from "./tokens.js";
import { sanitizeForLLMAsync } from "./sanitize.js";
import { buildOpenApiSpec } from "./openapi.js";
import { extractEmailAddress, normalizeMessageId } from "../mail/mime.js";
import { readJsonBody, clampInt, parsePositiveInt } from "../validate.js";

const _enc = new TextEncoder();

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", _enc.encode(String(str || "")));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function json(data, status = 200, extraHeaders = {}) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store", ...extraHeaders } });
}

function resolveRequestedPrefixes(identity, queryPrefix) {
  const q = String(queryPrefix || "").trim().toLowerCase();
  const scope = Array.isArray(identity.prefixes) && identity.prefixes.length ? identity.prefixes : ["*"];
  if (!q || q === "*") {
    return { ok: true, prefixes: scope };
  }
  if (!scope.includes("*") && !canReadPrefix(identity, q)) {
    return { ok: false, status: 403, error: "requested prefix outside this token's scope" };
  }
  return { ok: true, prefixes: [q] };
}

function sinceMs(url, fallbackMinutes = 30) {
  const raw = url.searchParams.get("since_ms");
  if (raw && /^\d+$/.test(raw)) return Number(raw);
  const min = Number(url.searchParams.get("since_minutes") || fallbackMinutes);
  return Date.now() - Math.max(1, Math.min(min, 10080)) * 60000;
}

/**
 * @param {import("../types.js").D1Database} db
 * @param {{ prefixes: string[], since: number, limit?: number, onlyOtp?: boolean, onlyAction?: boolean, onlyOtpOrAction?: boolean }} opts
 */
async function latestRows(db, { prefixes, since, limit = 5, onlyOtp = false, onlyAction = false, onlyOtpOrAction = false }) {
  const lim = Math.max(1, Math.min(Number(limit) || 5, 50));
  const where = ["received_at >= ?", "folder != 'trash'"];
  const binds = [since];
  const clause = buildPrefixSqlClause(prefixes, "recipient");
  if (clause.sql) {
    where.push(clause.sql);
    binds.push(...clause.binds);
  }
  if (onlyOtp) where.push("otp_code != ''");
  if (onlyAction) where.push("links_json LIKE '%\"is_action\":true%'");
  if (onlyOtpOrAction) where.push("(otp_code != '' OR links_json LIKE '%\"is_action\":true%')");
  const sql = `SELECT id, recipient, sender, subject, subject_zh, text_body, text_zh, html_body, otp_code, links_json,
                      is_read, folder, attachment_count, received_at, message_id, auth_status
               FROM inbound_emails WHERE ${where.join(" AND ")} ORDER BY received_at DESC LIMIT ${lim}`;
  const res = await db.prepare(sql).bind(...binds).all();
  return res.results || [];
}

function parseJsonArray(raw) {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

async function mapAgentMail(row, { includeBody = true, sanitize = true } = {}) {
  const links = parseJsonArray(row.links_json);
  const actionLinks = links.filter((l) => l && l.is_action).slice(0, 8);
  const primary = actionLinks[0]?.url || links[0]?.url || "";
  const subject = String(row.subject || "");
  const rawBody = String(row.text_body || "");
  const clean = sanitize
    ? await sanitizeForLLMAsync({ subject, text: rawBody, html: row.html_body })
    : { text: rawBody, flags: [], safe: true };
  return {
    id: row.id,
    to: row.recipient,
    from: row.sender,
    subject,
    subject_zh: row.subject_zh || "",
    received_at: row.received_at,
    otp: row.otp_code || "",
    primary_link: primary,
    action_links: actionLinks.map((l) => ({ label: l.label || "", url: l.url })),
    links: links.slice(0, 20).map((l) => ({ label: l.label || "", url: l.url, is_action: Boolean(l.is_action) })),
    attachment_count: Number(row.attachment_count || 0),
    message_id: row.message_id || "",
    safe: clean.safe,
    safety_flags: clean.flags,
    ...(includeBody ? { text: clean.text } : {}),
  };
}

/**
 * Shared agent query & send operations reused by both REST `/agent/*` and Hosted MCP `/mcp`.
 */
export async function queryAgentLatest(db, identity, cfg, opts = {}) {
  if (!hasPerm(identity, "read")) return { status: 403, body: { ok: false, error: "token lacks 'read' permission" } };
  const scope = resolveRequestedPrefixes(identity, opts.prefix);
  if (!scope.ok) return { status: scope.status, body: { ok: false, error: scope.error } };
  const since = Number.isFinite(Number(opts.since))
    ? Number(opts.since)
    : Date.now() - Math.max(1, Math.min(Number(opts.since_minutes || 30), 10080)) * 60000;
  const rows = await latestRows(db, {
    prefixes: scope.prefixes,
    since,
    limit: clampInt(opts.limit, 5, 1, 50),
    onlyOtp: Boolean(opts.onlyOtp),
    onlyAction: Boolean(opts.onlyAction),
  });
  const scopedRows = rows.filter((r) => canReadPrefix(identity, r.recipient));
  const items = await Promise.all(scopedRows.map((r) => mapAgentMail(r, { sanitize: cfg.agent.sanitizeForLLM })));
  return { status: 200, body: { ok: true, count: items.length, items } };
}

export async function queryAgentOtp(db, identity, opts = {}, cfg = null) {
  if (!hasPerm(identity, "otp")) return { status: 403, body: { ok: false, error: "token lacks 'otp' permission" } };
  const scope = resolveRequestedPrefixes(identity, opts.prefix);
  if (!scope.ok) return { status: scope.status, body: { ok: false, error: scope.error } };
  const since = Number.isFinite(Number(opts.since))
    ? Number(opts.since)
    : Date.now() - Math.max(1, Math.min(Number(opts.since_minutes || 10), 10080)) * 60000;
  const waitMs = Math.max(0, Math.min(Number(opts.wait_ms || 0), 25000));
  const deadline = Date.now() + waitMs;
  const sanitize = cfg?.agent?.sanitizeForLLM ?? true;
  for (;;) {
    const rows = await latestRows(db, { prefixes: scope.prefixes, since, limit: 10, onlyOtp: true });
    const hit = rows.find((r) => canReadPrefix(identity, r.recipient) && r.otp_code);
    if (hit) {
      const m = await mapAgentMail(hit, { includeBody: false, sanitize });
      return {
        status: 200,
        body: {
          ok: true,
          found: true,
          otp: hit.otp_code,
          to: hit.recipient,
          from: hit.sender,
          subject: hit.subject,
          received_at: hit.received_at,
          id: hit.id,
          primary_link: m.primary_link,
          action_links: m.action_links,
          safe: m.safe,
          safety_flags: m.safety_flags,
        },
      };
    }
    if (Date.now() >= deadline) return { status: 200, body: { ok: true, found: false, otp: "", waited_ms: waitMs } };
    await new Promise((r) => setTimeout(r, 1200));
  }
}

export async function queryAgentLinks(db, identity, cfg, opts = {}) {
  if (!hasPerm(identity, "links")) return { status: 403, body: { ok: false, error: "token lacks 'links' permission" } };
  const scope = resolveRequestedPrefixes(identity, opts.prefix);
  if (!scope.ok) return { status: scope.status, body: { ok: false, error: scope.error } };
  const since = Number.isFinite(Number(opts.since))
    ? Number(opts.since)
    : Date.now() - Math.max(1, Math.min(Number(opts.since_minutes || 30), 10080)) * 60000;
  const waitMs = Math.max(0, Math.min(Number(opts.wait_ms || 0), 25000));
  const deadline = Date.now() + waitMs;
  for (;;) {
    const rows = await latestRows(db, { prefixes: scope.prefixes, since, limit: 10, onlyAction: true });
    const scopedRows = rows.filter((r) => canReadPrefix(identity, r.recipient));
    if (scopedRows.length || Date.now() >= deadline) {
      const items = await Promise.all(
        scopedRows.map(async (r) => {
          const m = await mapAgentMail(r, { includeBody: false, sanitize: cfg.agent.sanitizeForLLM });
          return {
            id: m.id,
            to: m.to,
            from: m.from,
            subject: m.subject,
            received_at: m.received_at,
            primary_link: m.primary_link,
            action_links: m.action_links,
            safe: m.safe,
            safety_flags: m.safety_flags,
          };
        })
      );
      return { status: 200, body: { ok: true, count: items.length, items, ...(waitMs > 0 ? { waited_ms: waitMs } : {}) } };
    }
    await new Promise((r) => setTimeout(r, 1200));
  }
}

export async function queryAgentWait(db, identity, cfg, opts = {}) {
  const allowOtp = hasPerm(identity, "otp");
  const allowLinks = hasPerm(identity, "links");
  if (!allowOtp && !allowLinks) {
    return { status: 403, body: { ok: false, error: "token lacks 'otp' or 'links' permission" } };
  }
  const scope = resolveRequestedPrefixes(identity, opts.prefix);
  if (!scope.ok) return { status: scope.status, body: { ok: false, error: scope.error } };
  const since = Number.isFinite(Number(opts.since))
    ? Number(opts.since)
    : Date.now() - Math.max(1, Math.min(Number(opts.since_minutes || 10), 10080)) * 60000;
  const waitMs = Math.max(0, Math.min(Number(opts.wait_ms || 0), 25000));
  const deadline = Date.now() + waitMs;
  for (;;) {
    const rows = await latestRows(db, {
      prefixes: scope.prefixes,
      since,
      limit: 10,
      onlyOtp: allowOtp && !allowLinks,
      onlyAction: !allowOtp && allowLinks,
      onlyOtpOrAction: allowOtp && allowLinks,
    });
    const hit = rows.find((r) => canReadPrefix(identity, r.recipient));
    if (hit) {
      const m = await mapAgentMail(hit, { includeBody: false, sanitize: cfg.agent.sanitizeForLLM });
      const otpVal = allowOtp ? m.otp : "";
      const primaryLink = allowLinks ? m.primary_link : "";
      const actionLinks = allowLinks ? m.action_links : [];
      if (otpVal || primaryLink) {
        const kind = otpVal && primaryLink ? "both" : otpVal ? "otp" : "link";
        return {
          status: 200,
          body: {
            ok: true,
            found: true,
            kind,
            otp: otpVal,
            primary_link: primaryLink,
            action_links: actionLinks,
            to: m.to,
            from: m.from,
            subject: m.subject,
            received_at: m.received_at,
            id: m.id,
            safe: m.safe,
            safety_flags: m.safety_flags,
          },
        };
      }
    }
    if (Date.now() >= deadline) {
      return { status: 200, body: { ok: true, found: false, kind: "none", otp: "", primary_link: "", action_links: [], waited_ms: waitMs } };
    }
    await new Promise((r) => setTimeout(r, 1200));
  }
}

export async function readAgentMessage(db, identity, cfg, rawId) {
  if (!hasPerm(identity, "read")) return { status: 403, body: { ok: false, error: "token lacks 'read' permission" } };
  const id = parsePositiveInt(rawId);
  if (id === null) return { status: 400, body: { ok: false, error: "invalid message id" } };
  const row = await db
    .prepare(
      `SELECT id, recipient, sender, subject, subject_zh, text_body, text_zh, html_body, otp_code, links_json,
              is_read, folder, attachment_count, received_at, message_id, auth_status
       FROM inbound_emails WHERE id = ? AND folder != 'trash'`
    )
    .bind(id)
    .first();
  if (!row) return { status: 404, body: { ok: false, error: `message ${id} not found` } };
  if (!canReadPrefix(identity, row.recipient)) {
    return { status: 403, body: { ok: false, error: "message outside this token's prefix scope" } };
  }
  const item = await mapAgentMail(row, { sanitize: cfg.agent.sanitizeForLLM });
  return { status: 200, body: { ok: true, item } };
}

/**
 * @param {import("../types.js").D1Database} db
 * @param {import("../types.js").AgentIdentity} identity
 * @param {import("../types.js").EdgePostConfig} cfg
 * @param {Record<string, any>} body
 * @param {{ idempotencyKey?: string, sendMail?: (msg: import("../types.js").OutboundMessage) => Promise<import("../types.js").OutboundResult> }} [opts]
 */
export async function executeAgentSend(db, identity, cfg, body, opts = {}) {
  const { idempotencyKey = "", sendMail } = opts;
  if (!hasPerm(identity, "send")) return { status: 403, body: { ok: false, error: "token lacks 'send' permission" } };

  /** @type {Record<string, any> | null} */
  let replyRow = null;
  if (body.reply_to_id !== undefined && body.reply_to_id !== null && String(body.reply_to_id).trim() !== "") {
    const rid = parsePositiveInt(body.reply_to_id);
    if (rid === null) return { status: 400, body: { ok: false, error: "invalid reply_to_id" } };
    replyRow = await db
      .prepare(`SELECT id, recipient, sender, subject, message_id, references_hdr FROM inbound_emails WHERE id = ? AND folder != 'trash'`)
      .bind(rid)
      .first();
    if (!replyRow) return { status: 404, body: { ok: false, error: `reply_to_id ${rid} not found` } };
    if (!canReadPrefix(identity, replyRow.recipient)) {
      return { status: 403, body: { ok: false, error: "reply_to_id outside this token's prefix scope" } };
    }
  }

  const allowedDomains = Array.isArray(cfg.domains) && cfg.domains.length ? cfg.domains : [cfg.domain];
  const fromAddress = String(body.from || replyRow?.recipient || "").trim().toLowerCase();
  const atIdx = fromAddress.lastIndexOf("@");
  const fromDomain = atIdx > 0 ? fromAddress.slice(atIdx + 1) : "";
  if (!fromAddress.includes("@") || !allowedDomains.includes(fromDomain)) {
    return {
      status: 400,
      body: { ok: false, error: `from must be an address on allowed domain (${allowedDomains.map((d) => `@${d}`).join(", ")})` },
    };
  }
  if (!canReadPrefix(identity, fromAddress)) {
    return { status: 403, body: { ok: false, error: "from address outside this token's prefix scope" } };
  }

  const rawTo = body.to !== undefined && body.to !== null && String(body.to).trim() !== ""
    ? body.to
    : (replyRow ? extractEmailAddress(replyRow.sender) : "");
  const toList = (Array.isArray(rawTo) ? rawTo : [String(rawTo || "")])
    .map((x) => String(x || "").trim())
    .filter(Boolean);
  const ccList = Array.isArray(body.cc) ? body.cc.map((x) => String(x || "").trim()).filter(Boolean) : [];
  const bccList = Array.isArray(body.bcc) ? body.bcc.map((x) => String(x || "").trim()).filter(Boolean) : [];
  const rawSubject = String(body.subject || "").trim();
  const subject = rawSubject || (replyRow ? (/^re:/i.test(replyRow.subject || "") ? replyRow.subject : `Re: ${replyRow.subject || ""}`) : "");
  const text = String(body.text || "");
  const html = String(body.html || "");
  if (!toList.length || !subject || (!text && !html)) {
    return { status: 400, body: { ok: false, error: "require to, subject, and text/html" } };
  }

  const inReplyTo = normalizeMessageId(body.in_reply_to || replyRow?.message_id || "");
  const references = String(body.references || [replyRow?.references_hdr || "", inReplyTo].filter(Boolean).join(" ")).trim().slice(0, 1000);
  /** @type {Record<string, string>} */
  const headers = {};
  if (inReplyTo) headers["In-Reply-To"] = inReplyTo;
  if (references) headers["References"] = references;

  const rawIdem = String(idempotencyKey || body.idempotency_key || "").trim().slice(0, 128);
  const scopedIdemKey = rawIdem ? `${identity.tokenId}:${rawIdem}` : "";
  const IDEM_TTL_MS = 86400 * 1000;
  const IDEM_INFLIGHT_STALE_MS = 60 * 1000;
  let payloadHash = "";
  let claimedLock = false;

  if (scopedIdemKey) {
    const now = Date.now();
    payloadHash = await sha256Hex(JSON.stringify({ fromAddress, toList, ccList, bccList, subject, text, html, inReplyTo }));
    // Reclaim expired completed entries (>24h) or abandoned in-flight locks (>60s) atomically before claiming.
    await db
      .prepare(
        `DELETE FROM send_idempotency
         WHERE idem_key = ?
           AND (created_at < ? OR (status_code = 0 AND created_at < ?))`
      )
      .bind(scopedIdemKey, now - IDEM_TTL_MS, now - IDEM_INFLIGHT_STALE_MS)
      .run();

    const claim = await db
      .prepare(
        `INSERT OR IGNORE INTO send_idempotency (idem_key, token_id, payload_hash, status_code, response_json, created_at)
         VALUES (?, ?, ?, 0, '{"in_flight":true}', ?)`
      )
      .bind(scopedIdemKey, Number(identity.tokenId || 0), payloadHash, now)
      .run();

    if (Number(claim.meta?.changes || 0) === 0) {
      const existing = await db
        .prepare(`SELECT payload_hash, status_code, response_json, created_at FROM send_idempotency WHERE idem_key = ?`)
        .bind(scopedIdemKey)
        .first();
      if (!existing) {
        return {
          status: 409,
          body: { ok: false, error: "idempotency lock contention, please retry" },
          headers: { "Retry-After": "1" },
        };
      }
      if (existing.payload_hash !== payloadHash) {
        return { status: 409, body: { ok: false, error: "idempotency key reused with different payload" } };
      }
      if (Number(existing.status_code) === 0) {
        return {
          status: 409,
          body: { ok: false, error: "request with this idempotency key is already in progress" },
          headers: { "Retry-After": "2" },
        };
      }
      const cached = JSON.parse(existing.response_json || "{}");
      return {
        status: Number(existing.status_code || 200),
        body: { ...cached, idempotent_replay: true },
        headers: { "X-Idempotency-Replayed": "true" },
      };
    }
    claimedLock = true;
  }

  const releaseInflightLock = async () => {
    if (!claimedLock || !scopedIdemKey) return;
    try {
      await db.prepare(`DELETE FROM send_idempotency WHERE idem_key = ? AND status_code = 0`).bind(scopedIdemKey).run();
    } catch {}
  };

  if (!sendMail) {
    await releaseInflightLock();
    return { status: 500, body: { ok: false, error: "send bridge unavailable" } };
  }

  /** @type {import("../types.js").OutboundResult} */
  let r;
  try {
    r = await sendMail({
      from: body.from_name ? `${body.from_name} <${fromAddress}>` : fromAddress,
      to: toList,
      cc: ccList,
      bcc: bccList,
      subject,
      text,
      html,
      replyTo: fromAddress,
      headers,
    });
  } catch (err) {
    await releaseInflightLock();
    throw err;
  }

  const respBody = {
    ok: r.ok,
    provider: r.provider,
    id: r.id || "",
    error: r.error || "",
    ...(inReplyTo ? { in_reply_to: inReplyTo } : {}),
    ...(replyRow ? { reply_to_id: replyRow.id } : {}),
  };
  const status = r.ok ? 200 : r.status || 502;
  if (claimedLock && scopedIdemKey) {
    if (r.ok) {
      try {
        await db
          .prepare(`UPDATE send_idempotency SET status_code = ?, response_json = ?, created_at = ? WHERE idem_key = ?`)
          .bind(status, JSON.stringify(respBody), Date.now(), scopedIdemKey)
          .run();
      } catch {}
    } else {
      await releaseInflightLock();
    }
  }
  return { status, body: respBody };
}

/**
 * Handle `/agent/*` endpoints (admin token management + scoped agent access).
 * @param {Request} request
 * @param {import("../types.js").EdgePostEnv} env
 * @param {import("../types.js").EdgePostConfig} cfg
 * @param {URL} url
 * @param {{ db: import("../types.js").D1Database, ensureSchema: (db: import("../types.js").D1Database) => Promise<void>, authorizedAdmin: (req: Request) => Promise<boolean | { ok: boolean, status?: number, error?: string }>, sendMail?: (msg: import("../types.js").OutboundMessage) => Promise<import("../types.js").OutboundResult> }} deps
 * @returns {Promise<Response | null>}
 */
export async function handleAgentRoute(request, env, cfg, url, deps) {
  const { ensureSchema, authorizedAdmin, db } = deps;
  const path = url.pathname;
  if (!path.startsWith("/agent/")) return null;
  if (!cfg.agent.enabled) return json({ ok: false, error: "agent api disabled (set ENABLE_AGENT_API=1)" }, 403);

  if (path === "/agent/openapi.json" && request.method === "GET") {
    return Response.json(buildOpenApiSpec(cfg, url.origin), {
      headers: { "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*" },
    });
  }

  await ensureSchema(db);

  // ── token management (admin) ────────────────────────────────────────────
  async function requireAdmin() {
    const res = await authorizedAdmin(request);
    if (res === true) return null;
    if (res && typeof res === "object" && res.ok) return null;
    const status = res && typeof res === "object" && res.status ? res.status : 401;
    const err = res && typeof res === "object" && res.error ? res.error : "unauthorized";
    return json({ ok: false, error: err }, status);
  }
  if (path === "/agent/tokens" && request.method === "GET") {
    const denied = await requireAdmin();
    if (denied) return denied;
    return json({ ok: true, items: await listTokens(db) });
  }
  if (path === "/agent/tokens" && request.method === "POST") {
    const denied = await requireAdmin();
    if (denied) return denied;
    const body = await readJsonBody(request);
    if (body.perms !== undefined) {
      if (!Array.isArray(body.perms) || !body.perms.length) {
        return json({ ok: false, error: "perms must be a non-empty array" }, 400);
      }
      const badPerm = body.perms.find((p) => !ALL_PERMS.includes(String(p)));
      if (badPerm !== undefined) {
        return json({ ok: false, error: `unknown permission: ${String(badPerm)}` }, 400);
      }
    }
    if (body.expires_in_days !== undefined && (!Number.isFinite(Number(body.expires_in_days)) || Number(body.expires_in_days) <= 0)) {
      return json({ ok: false, error: "expires_in_days must be a positive number" }, 400);
    }
    if (body.expires_at !== undefined && (!Number.isFinite(Number(body.expires_at)) || Number(body.expires_at) <= Date.now())) {
      return json({ ok: false, error: "expires_at must be a future timestamp in ms" }, 400);
    }
    const created = await createToken(db, {
      name: body.name,
      prefixes: body.prefixes,
      perms: body.perms,
      expiresInDays: body.expires_in_days !== undefined ? Number(body.expires_in_days) : undefined,
      expiresAt: body.expires_at !== undefined ? Number(body.expires_at) : undefined,
    });
    return json({ ok: true, ...created, warning: "store this token now; it is not recoverable" });
  }
  if (path === "/agent/tokens/revoke" && request.method === "POST") {
    const denied = await requireAdmin();
    if (denied) return denied;
    const body = await readJsonBody(request);
    const changed = await revokeToken(db, body.id || body.key_id);
    return json({ ok: changed > 0, revoked: changed });
  }

  // ── everything below requires a scoped agent token ──────────────────────
  const identity = await verifyToken(db, request, { rateLimitPerMin: cfg.agent.rateLimitPerMin });
  if (identity.ok === false) {
    const failed = /** @type {import("../types.js").AgentAuthFailure} */ (identity);
    return json({ ok: false, error: failed.error }, failed.status || 401);
  }

  if (path === "/agent/me") {
    return json({
      ok: true,
      name: identity.name,
      prefixes: identity.prefixes,
      perms: identity.perms,
      expires_at: identity.expiresAt || 0,
      domain: cfg.domain,
      domains: cfg.domains,
    });
  }

  if (path === "/agent/latest" && request.method === "GET") {
    const out = await queryAgentLatest(db, identity, cfg, {
      prefix: url.searchParams.get("prefix"),
      since: sinceMs(url),
      limit: url.searchParams.get("limit"),
      onlyOtp: url.searchParams.get("has_otp") === "1",
      onlyAction: url.searchParams.get("has_action") === "1",
    });
    return json(out.body, out.status);
  }

  if (path === "/agent/otp" && request.method === "GET") {
    const out = await queryAgentOtp(
      db,
      identity,
      {
        prefix: url.searchParams.get("prefix"),
        since: sinceMs(url, 10),
        wait_ms: url.searchParams.get("wait_ms"),
      },
      cfg
    );
    return json(out.body, out.status);
  }

  if (path === "/agent/links" && request.method === "GET") {
    const out = await queryAgentLinks(db, identity, cfg, {
      prefix: url.searchParams.get("prefix"),
      since: sinceMs(url, 30),
      wait_ms: url.searchParams.get("wait_ms"),
    });
    return json(out.body, out.status);
  }

  if (path === "/agent/wait" && request.method === "GET") {
    const out = await queryAgentWait(db, identity, cfg, {
      prefix: url.searchParams.get("prefix"),
      since: sinceMs(url, 10),
      wait_ms: url.searchParams.get("wait_ms"),
    });
    return json(out.body, out.status);
  }

  if (path === "/agent/send" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const out = await executeAgentSend(db, identity, cfg, body, {
      idempotencyKey: request.headers.get("Idempotency-Key") || "",
      sendMail: deps.sendMail,
    });
    return json(out.body, out.status, out.headers || {});
  }

  return json({ ok: false, error: "unknown agent endpoint" }, 404);
}
