/**
 * Agent API — the differentiating piece.
 *
 * Route prefix: /agent/*
 * Auth: `Authorization: Bearer ep_<keyId>_<secret>` (scoped) OR the admin
 * cookie / MAIL_API_TOKEN for token management.
 *
 * Endpoints
 *   GET  /agent/me                token self-check (scope + perms)
 *   GET  /agent/latest            newest mails in scope (subject/otp/links/safe text)
 *   GET  /agent/otp               newest OTP (supports wait_ms long-poll)
 *   GET  /agent/links             newest action links (login / verify)
 *   POST /agent/send              send mail from an in-scope alias (perm: send)
 *   GET  /agent/tokens            list tokens            [admin]
 *   POST /agent/tokens            create token           [admin]
 *   POST /agent/tokens/revoke     revoke token           [admin]
 */
import { verifyToken, createToken, listTokens, revokeToken, canReadPrefix, hasPerm, buildPrefixSqlClause } from "./tokens.js";
import { sanitizeForLLM } from "./sanitize.js";

function json(data, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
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

async function latestRows(db, { prefixes, since, limit, onlyOtp, onlyAction }) {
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

function mapAgentMail(row, { includeBody = true, sanitize = true } = {}) {
  const links = parseJsonArray(row.links_json);
  const actionLinks = links.filter((l) => l && l.is_action).slice(0, 8);
  const primary = actionLinks[0]?.url || links[0]?.url || "";
  const subject = String(row.subject || "");
  const rawBody = String(row.text_body || "");
  const clean = sanitize ? sanitizeForLLM({ subject, text: rawBody, html: row.html_body }) : { text: rawBody, flags: [], safe: true };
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

export async function handleAgentRoute(request, env, cfg, url, deps) {
  const { ensureSchema, authorizedAdmin, db } = deps;
  const path = url.pathname;
  if (!path.startsWith("/agent/")) return null;
  if (!cfg.agent.enabled) return json({ ok: false, error: "agent api disabled (set ENABLE_AGENT_API=1)" }, 403);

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
    const body = await request.json().catch(() => ({}));
    const created = await createToken(db, { name: body.name, prefixes: body.prefixes, perms: body.perms });
    return json({ ok: true, ...created, warning: "store this token now; it is not recoverable" });
  }
  if (path === "/agent/tokens/revoke" && request.method === "POST") {
    const denied = await requireAdmin();
    if (denied) return denied;
    const body = await request.json().catch(() => ({}));
    const changed = await revokeToken(db, body.id || body.key_id);
    return json({ ok: changed > 0, revoked: changed });
  }

  // ── everything below requires a scoped agent token ──────────────────────
  const identity = await verifyToken(db, request, { rateLimitPerMin: cfg.agent.rateLimitPerMin });
  if (!identity.ok) return json({ ok: false, error: identity.error }, identity.status || 401);

  if (path === "/agent/me") {
    return json({ ok: true, name: identity.name, prefixes: identity.prefixes, perms: identity.perms, domain: cfg.domain });
  }

  if (path === "/agent/latest" && request.method === "GET") {
    if (!hasPerm(identity, "read")) return json({ ok: false, error: "token lacks 'read' permission" }, 403);
    const scope = resolveRequestedPrefixes(identity, url.searchParams.get("prefix"));
    if (!scope.ok) return json({ ok: false, error: scope.error }, scope.status);
    const rows = await latestRows(db, {
      prefixes: scope.prefixes,
      since: sinceMs(url),
      limit: url.searchParams.get("limit"),
      onlyOtp: url.searchParams.get("has_otp") === "1",
      onlyAction: url.searchParams.get("has_action") === "1",
    });
    const items = rows.filter((r) => canReadPrefix(identity, r.recipient)).map((r) => mapAgentMail(r, { sanitize: cfg.agent.sanitizeForLLM }));
    return json({ ok: true, count: items.length, items });
  }

  if (path === "/agent/otp" && request.method === "GET") {
    if (!hasPerm(identity, "otp")) return json({ ok: false, error: "token lacks 'otp' permission" }, 403);
    const scope = resolveRequestedPrefixes(identity, url.searchParams.get("prefix"));
    if (!scope.ok) return json({ ok: false, error: scope.error }, scope.status);
    const since = sinceMs(url, 10);
    // Optional long-poll: wait up to `wait_ms` for a fresh OTP.
    const waitMs = Math.max(0, Math.min(Number(url.searchParams.get("wait_ms") || 0), 25000));
    const deadline = Date.now() + waitMs;
    for (;;) {
      const rows = await latestRows(db, { prefixes: scope.prefixes, since, limit: 10, onlyOtp: true });
      const hit = rows.find((r) => canReadPrefix(identity, r.recipient) && r.otp_code);
      if (hit) {
        return json({
          ok: true,
          found: true,
          otp: hit.otp_code,
          to: hit.recipient,
          from: hit.sender,
          subject: hit.subject,
          received_at: hit.received_at,
          id: hit.id,
        });
      }
      if (Date.now() >= deadline) return json({ ok: true, found: false, otp: "", waited_ms: waitMs });
      await new Promise((r) => setTimeout(r, 1200));
    }
  }

  if (path === "/agent/links" && request.method === "GET") {
    if (!hasPerm(identity, "links")) return json({ ok: false, error: "token lacks 'links' permission" }, 403);
    const scope = resolveRequestedPrefixes(identity, url.searchParams.get("prefix"));
    if (!scope.ok) return json({ ok: false, error: scope.error }, scope.status);
    const rows = await latestRows(db, { prefixes: scope.prefixes, since: sinceMs(url, 30), limit: 10, onlyAction: true });
    const items = rows
      .filter((r) => canReadPrefix(identity, r.recipient))
      .map((r) => {
        const m = mapAgentMail(r, { includeBody: false, sanitize: cfg.agent.sanitizeForLLM });
        return { id: m.id, to: m.to, from: m.from, subject: m.subject, received_at: m.received_at, primary_link: m.primary_link, action_links: m.action_links };
      });
    return json({ ok: true, count: items.length, items });
  }

  if (path === "/agent/send" && request.method === "POST") {
    if (!hasPerm(identity, "send")) return json({ ok: false, error: "token lacks 'send' permission" }, 403);
    const body = await request.json().catch(() => ({}));
    const fromAddress = String(body.from || "").trim().toLowerCase();
    if (!fromAddress.includes("@") || !fromAddress.endsWith(`@${cfg.domain}`)) {
      return json({ ok: false, error: `from must be an @${cfg.domain} address` }, 400);
    }
    if (!canReadPrefix(identity, fromAddress)) {
      return json({ ok: false, error: "from address outside this token's prefix scope" }, 403);
    }
    const toList = (Array.isArray(body.to) ? body.to : [String(body.to || "")])
      .map((x) => String(x || "").trim())
      .filter(Boolean);
    const subject = String(body.subject || "").trim();
    const text = String(body.text || "");
    const html = String(body.html || "");
    if (!toList.length || !subject || (!text && !html)) {
      return json({ ok: false, error: "require to, subject, and text/html" }, 400);
    }
    if (deps.sendMail) {
      const r = await deps.sendMail({
        from: body.from_name ? `${body.from_name} <${fromAddress}>` : fromAddress,
        to: toList,
        cc: Array.isArray(body.cc) ? body.cc : [],
        bcc: Array.isArray(body.bcc) ? body.bcc : [],
        subject,
        text,
        html,
        replyTo: fromAddress,
        headers: body.in_reply_to ? { "In-Reply-To": String(body.in_reply_to) } : {},
      });
      return json({ ok: r.ok, provider: r.provider, id: r.id || "", error: r.error || "" }, r.ok ? 200 : r.status || 502);
    }
    return json({ ok: false, error: "send bridge unavailable" }, 500);
  }

  return json({ ok: false, error: "unknown agent endpoint" }, 404);
}
