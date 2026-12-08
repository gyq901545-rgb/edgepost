/**
 * Authenticated management routes:
 *   GET/POST/PATCH/DELETE /aliases[/:id]
 *   GET/POST/PATCH/DELETE /rules[/:id]      (admin only)
 *   GET                   /contacts
 *   GET/POST              /settings
 *   POST                  /settings/test-notify (admin only)
 */
import { isAdmin, userCanAccessAddress } from "../auth.js";
import { extractEmailAddress } from "../mail/mime.js";
import { dispatchNotifications, loadSettingsMap, sanitizeSettingsForClient, saveSettingsMap } from "../helpers.js";
import { boundedString, parsePositiveInt, readJsonBody } from "../validate.js";

/**
 * Handle aliases, filter rules, contacts, and settings routes. Returns `null` if unmatched.
 * @param {import("../types.js").RouteContext} ctx
 * @returns {Promise<Response | null>}
 */
export async function handleManageRoutes(ctx) {
  const { request, env, cfg, url, path, user, scopeSql, scopeWhere } = ctx;

  // === Alias Ledger & One-Click Block ===
  if (request.method === "GET" && path === "/aliases") {
    const res = await env.MAIL_DB.prepare(`SELECT * FROM mail_aliases ORDER BY created_at DESC LIMIT 200`).all();
    const items = (res.results || [])
      .filter((r) => userCanAccessAddress(user, r.address))
      .map((r) => ({ ...r, is_blocked: Boolean(r.is_blocked) }));
    return Response.json({ ok: true, items });
  }

  if (request.method === "POST" && path === "/aliases") {
    const b = await readJsonBody(request);
    const rawAddr = boundedString(b.address, 256).toLowerCase();
    const allowedDomains = Array.isArray(cfg.domains) && cfg.domains.length ? cfg.domains : [cfg.domain];
    const reqDomain = boundedString(b.domain, 120).toLowerCase();
    const fallbackDomain = reqDomain && allowedDomains.includes(reqDomain) ? reqDomain : cfg.domain;
    const address = rawAddr.includes("@") ? rawAddr : rawAddr ? `${rawAddr}@${fallbackDomain}` : "";
    const atIdx = address.lastIndexOf("@");
    const localPart = atIdx > 0 ? address.slice(0, atIdx) : "";
    const addrDomain = atIdx > 0 ? address.slice(atIdx + 1) : "";
    if (!address || !allowedDomains.includes(addrDomain) || !/^[a-z0-9._+-]+$/.test(localPart)) {
      return Response.json({ ok: false, error: `请输入合法的别名地址（支持域名：${allowedDomains.map((d) => `@${d}`).join(" / ")}）` }, { status: 400 });
    }
    if (!userCanAccessAddress(user, address)) {
      return Response.json({ ok: false, error: "当前账号无权管理该别名范围" }, { status: 403 });
    }
    const note = boundedString(b.note, 120);
    const now = Date.now();
    await env.MAIL_DB.prepare(
      `INSERT INTO mail_aliases (address, note, is_blocked, hit_count, last_received_at, created_at)
       VALUES (?, ?, 0, 0, 0, ?)
       ON CONFLICT(address) DO UPDATE SET note = CASE WHEN excluded.note != '' THEN excluded.note ELSE mail_aliases.note END`
    )
      .bind(address, note, now)
      .run();
    const row = await env.MAIL_DB.prepare(`SELECT * FROM mail_aliases WHERE address = ?`).bind(address).first();
    return Response.json({ ok: true, item: row ? { ...row, is_blocked: Boolean(row.is_blocked) } : null });
  }

  if ((request.method === "PATCH" || request.method === "POST") && path.startsWith("/aliases/")) {
    const aid = parsePositiveInt(path.slice("/aliases/".length));
    if (aid === null) return Response.json({ ok: false, error: "invalid alias id" }, { status: 400 });
    const existing = await env.MAIL_DB.prepare(`SELECT address FROM mail_aliases WHERE id = ?`).bind(aid).first();
    if (!existing) return Response.json({ ok: false, error: "not found" }, { status: 404 });
    if (!userCanAccessAddress(user, existing.address)) return Response.json({ ok: false, error: "forbidden" }, { status: 403 });
    const b = await readJsonBody(request);
    if (b.is_blocked !== undefined) {
      await env.MAIL_DB.prepare(`UPDATE mail_aliases SET is_blocked = ? WHERE id = ?`).bind(b.is_blocked ? 1 : 0, aid).run();
    }
    if (b.note !== undefined) {
      await env.MAIL_DB.prepare(`UPDATE mail_aliases SET note = ? WHERE id = ?`).bind(boundedString(b.note, 120), aid).run();
    }
    const row = await env.MAIL_DB.prepare(`SELECT * FROM mail_aliases WHERE id = ?`).bind(aid).first();
    return Response.json({ ok: true, item: row ? { ...row, is_blocked: Boolean(row.is_blocked) } : null });
  }

  if (request.method === "DELETE" && path.startsWith("/aliases/")) {
    const aid = parsePositiveInt(path.slice("/aliases/".length));
    if (aid === null) return Response.json({ ok: false, error: "invalid alias id" }, { status: 400 });
    const existing = await env.MAIL_DB.prepare(`SELECT address FROM mail_aliases WHERE id = ?`).bind(aid).first();
    if (existing && !userCanAccessAddress(user, existing.address)) {
      return Response.json({ ok: false, error: "forbidden" }, { status: 403 });
    }
    await env.MAIL_DB.prepare(`DELETE FROM mail_aliases WHERE id = ?`).bind(aid).run();
    return Response.json({ ok: true, deleted: aid });
  }

  // === Filter Rules (Admin only) ===
  if (request.method === "GET" && path === "/rules") {
    if (!isAdmin(user)) return Response.json({ ok: false, error: "admin role required" }, { status: 403 });
    const res = await env.MAIL_DB.prepare(`SELECT * FROM mail_rules ORDER BY id DESC LIMIT 100`).all();
    return Response.json({ ok: true, items: (res.results || []).map((r) => ({ ...r, enabled: Boolean(r.enabled) })) });
  }

  if (request.method === "POST" && path === "/rules") {
    if (!isAdmin(user)) return Response.json({ ok: false, error: "admin role required" }, { status: 403 });
    const b = await readJsonBody(request);
    const matchField = ["sender", "recipient", "subject", "any"].includes(b.match_field) ? b.match_field : "sender";
    const matchValue = boundedString(b.match_value, 200);
    const actionType = ["label", "archive", "spam", "trash", "star", "skip_forward", "block"].includes(b.action_type)
      ? b.action_type
      : "label";
    const actionValue = boundedString(b.action_value, 64);
    const name = boundedString(b.name || `${matchField} 包含 ${matchValue}`, 120);
    if (!matchValue) return Response.json({ ok: false, error: "匹配条件不能为空" }, { status: 400 });
    const ins = await env.MAIL_DB.prepare(
      `INSERT INTO mail_rules (name, match_field, match_value, action_type, action_value, enabled, hit_count, created_at)
       VALUES (?, ?, ?, ?, ?, 1, 0, ?)`
    )
      .bind(name, matchField, matchValue, actionType, actionValue, Date.now())
      .run();
    const row = await env.MAIL_DB.prepare(`SELECT * FROM mail_rules WHERE id = ?`).bind(Number(ins.meta?.last_row_id || 0)).first();
    return Response.json({ ok: true, item: row ? { ...row, enabled: Boolean(row.enabled) } : null });
  }

  if ((request.method === "PATCH" || request.method === "POST") && path.startsWith("/rules/")) {
    if (!isAdmin(user)) return Response.json({ ok: false, error: "admin role required" }, { status: 403 });
    const rid = parsePositiveInt(path.slice("/rules/".length));
    if (rid === null) return Response.json({ ok: false, error: "invalid rule id" }, { status: 400 });
    const b = await readJsonBody(request);
    if (b.enabled !== undefined) {
      await env.MAIL_DB.prepare(`UPDATE mail_rules SET enabled = ? WHERE id = ?`).bind(b.enabled ? 1 : 0, rid).run();
    }
    const row = await env.MAIL_DB.prepare(`SELECT * FROM mail_rules WHERE id = ?`).bind(rid).first();
    return Response.json({ ok: true, item: row ? { ...row, enabled: Boolean(row.enabled) } : null });
  }

  if (request.method === "DELETE" && path.startsWith("/rules/")) {
    if (!isAdmin(user)) return Response.json({ ok: false, error: "admin role required" }, { status: 403 });
    const rid = parsePositiveInt(path.slice("/rules/".length));
    if (rid === null) return Response.json({ ok: false, error: "invalid rule id" }, { status: 400 });
    await env.MAIL_DB.prepare(`DELETE FROM mail_rules WHERE id = ?`).bind(rid).run();
    return Response.json({ ok: true, deleted: rid });
  }

  // === Contacts Autocomplete ===
  if (request.method === "GET" && path === "/contacts") {
    const [inR, sentR] = await Promise.all([
      env.MAIL_DB.prepare(
        `SELECT sender, MAX(received_at) AS ts, COUNT(*) AS cnt FROM inbound_emails ${scopeWhere} GROUP BY sender ORDER BY ts DESC LIMIT 80`
      )
        .bind(...scopeSql.binds)
        .all(),
      env.MAIL_DB.prepare(
        `SELECT sender, recipients, cc, MAX(sent_at) AS ts, COUNT(*) AS cnt FROM sent_emails GROUP BY sender, recipients, cc ORDER BY ts DESC LIMIT 120`
      ).all(),
    ]);
    /** @type {Map<string, { email: string, label: string, count: number }>} */
    const map = new Map();
    const addContact = (/** @type {unknown} */ raw, weight = 1) => {
      for (const piece of String(raw || "").split(/[,;]+/)) {
        const email = extractEmailAddress(piece);
        if (!email || email.includes("bounces+")) continue;
        const prev = map.get(email) || { email, label: piece.trim(), count: 0 };
        prev.count += weight;
        map.set(email, prev);
      }
    };
    for (const r of sentR.results || []) {
      if (!userCanAccessAddress(user, extractEmailAddress(r.sender))) continue;
      addContact(r.recipients, Number(r.cnt || 1) * 2);
      addContact(r.cc, Number(r.cnt || 1));
    }
    for (const r of inR.results || []) {
      addContact(r.sender, Number(r.cnt || 1));
    }
    const items = [...map.values()].sort((a, b) => b.count - a.count).slice(0, 60);
    return Response.json({ ok: true, items });
  }

  // === Settings & Push Notifications ===
  if (request.method === "GET" && path === "/settings") {
    const map = await loadSettingsMap(env.MAIL_DB);
    if (!isAdmin(user)) {
      const defPrefix = user.prefixes?.[0] && user.prefixes[0] !== "*" ? user.prefixes[0] : "dev";
      return Response.json({
        ok: true,
        settings: {
          default_from_prefix: defPrefix,
          default_from_name: "",
          signature: "",
          undo_send_seconds: Number(map.undo_send_seconds ?? 5),
          notify_tg_enabled: false,
          has_tg_token: false,
          notify_tg_chat_id: "",
          notify_webhook_enabled: false,
          has_webhook_url: false,
          webhook_url_preview: "",
        },
      });
    }
    return Response.json({ ok: true, settings: sanitizeSettingsForClient(map) });
  }

  if (request.method === "POST" && path === "/settings") {
    if (!isAdmin(user)) return Response.json({ ok: false, error: "admin role required" }, { status: 403 });
    const b = await readJsonBody(request);
    await saveSettingsMap(env.MAIL_DB, b);
    const map = await loadSettingsMap(env.MAIL_DB);
    return Response.json({ ok: true, settings: sanitizeSettingsForClient(map) });
  }

  if (request.method === "POST" && path === "/settings/test-notify") {
    if (!isAdmin(user)) return Response.json({ ok: false, error: "admin role required" }, { status: 403 });
    const map = await loadSettingsMap(env.MAIL_DB);
    if (map.notify_tg_enabled !== "1" && map.notify_webhook_enabled !== "1") {
      return Response.json({ ok: false, error: "请先开启并保存 Telegram 或 Webhook 推送配置" }, { status: 400 });
    }
    const res = await dispatchNotifications(map, {
      id: 0,
      recipient: `test@${cfg.domain}`,
      sender: `${cfg.brandShort} 通知测试`,
      subject: "Push Notification Connectivity Check",
      subject_zh: "实时推送连通性测试成功",
      otp_code: "888666",
      primary_link: cfg.publicBaseUrl || url.origin,
      attachment_count: 0,
      received_at: Date.now(),
    });
    return Response.json({ ok: res.some((x) => x.ok), results: res });
  }

  return null;
}
