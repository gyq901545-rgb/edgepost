/**
 * Authenticated outbound mail & drafts routes:
 *   GET    /sent
 *   GET    /sent/:id
 *   POST   /send
 *   GET    /drafts
 *   POST   /drafts
 *   DELETE /drafts/:id
 */
import { isUnrestricted, userCanAccessAddress } from "../auth.js";
import { bumpMailboxVersion } from "../db/schema.js";
import { providerStatus, sendEmail } from "../providers/index.js";
import { isSafeCustomHeaderName, sanitizeHeaderValue } from "../providers/common.js";
import {
  computeThreadKey,
  extractEmailAddress,
  normalizeEmailList,
  normalizeMessageId,
  parseLinksJson,
  sanitizeFilename,
  stripHtmlPreservingLinks,
} from "../mail/mime.js";
import { loadAttachmentBase64, markdownToEmailHtml } from "../helpers.js";
import { boundedString, clampInt, parseIdList, parsePositiveInt, parseScheduledAt, readJsonBody } from "../validate.js";

/**
 * Handle authenticated send/sent/drafts routes. Returns `null` if unmatched.
 * @param {import("../types.js").RouteContext} ctx
 * @returns {Promise<Response | null>}
 */
export async function handleComposeRoutes(ctx) {
  const { request, env, cfg, url, path, user } = ctx;

  if (request.method === "GET" && path.startsWith("/sent/")) {
    const sid = parsePositiveInt(path.slice("/sent/".length));
    if (sid === null) return Response.json({ ok: false, error: "invalid sent id" }, { status: 400 });
    const row = await env.MAIL_DB.prepare(`SELECT * FROM sent_emails WHERE id = ?`).bind(sid).first();
    if (!row) return Response.json({ ok: false, error: "not found" }, { status: 404 });
    if (!userCanAccessAddress(user, extractEmailAddress(row.sender))) {
      return Response.json({ ok: false, error: "forbidden" }, { status: 403 });
    }
    return Response.json({
      ok: true,
      item: {
        ...row,
        cc: row.cc || "",
        bcc: row.bcc || "",
        html_body: row.html_body || "",
        scheduled_at: row.scheduled_at || "",
        attachments: parseLinksJson(row.attachments_json),
      },
    });
  }

  if (request.method === "GET" && path === "/sent") {
    const limit = clampInt(url.searchParams.get("limit"), 50, 1, 100);
    const res = await env.MAIL_DB.prepare(
      `SELECT id, sender, recipients, cc, bcc, subject, substr(text_body, 1, 500) AS text_body,
              (CASE WHEN length(html_body) > 0 THEN 1 ELSE 0 END) AS has_html,
              scheduled_at, in_reply_to, references_hdr, thread_key, attachments_json, receipt_id, sent_at
       FROM sent_emails ORDER BY sent_at DESC LIMIT ?`
    )
      .bind(isUnrestricted(user) ? limit : Math.min(limit * 4, 200))
      .all();
    const filteredSent = (res.results || []).filter((r) => userCanAccessAddress(user, extractEmailAddress(r.sender))).slice(0, limit);
    const items = filteredSent.map((r) => ({
      ...r,
      cc: r.cc || "",
      bcc: r.bcc || "",
      has_html: Boolean(r.has_html),
      scheduled_at: r.scheduled_at || "",
      in_reply_to: r.in_reply_to || "",
      references_hdr: r.references_hdr || "",
      thread_key: r.thread_key || "",
      attachments: parseLinksJson(r.attachments_json),
    }));
    return Response.json({ ok: true, items });
  }

  if (request.method === "POST" && path === "/send") {
    const providerInfo = providerStatus(env).find((x) => x.key === cfg.provider);
    if (providerInfo && !providerInfo.configured) {
      return Response.json(
        { ok: false, error: `outbound provider "${cfg.provider}" is not configured (missing: ${providerInfo.missing.join(", ")})` },
        { status: 500 }
      );
    }
    const body = await readJsonBody(request);
    const to = normalizeEmailList(body.to);
    const cc = normalizeEmailList(body.cc);
    const bcc = normalizeEmailList(body.bcc);
    const subject = sanitizeHeaderValue(boundedString(body.subject, 500), 500);
    const text = body.text ? String(body.text) : "";
    const isMarkdown = Boolean(body.is_markdown);
    let html = body.html ? String(body.html) : "";
    if (!html && isMarkdown && text) {
      html = markdownToEmailHtml(text);
    }
    const scheduledAt = parseScheduledAt(body.scheduled_at);
    if (scheduledAt === null) {
      return Response.json({ ok: false, error: "invalid scheduled_at timestamp (expected ISO-8601)" }, { status: 400 });
    }
    const inReplyTo = sanitizeHeaderValue(normalizeMessageId(body.in_reply_to || ""), 300);
    const referencesHdr = sanitizeHeaderValue(boundedString(body.references, 1000), 1000);
    const allowedDomains = Array.isArray(cfg.domains) && cfg.domains.length ? cfg.domains : [cfg.domain];
    let from = sanitizeHeaderValue(boundedString(body.from, 256), 256);
    let replyTo = body.reply_to ? sanitizeHeaderValue(boundedString(body.reply_to, 256), 256) : "";
    if (!from && body.from_prefix) {
      const prefix = boundedString(body.from_prefix, 64);
      if (!/^[A-Za-z0-9._+-]+$/.test(prefix)) {
        return Response.json({ ok: false, error: "发件前缀仅允许字母、数字及 . _ + -" }, { status: 400 });
      }
      const reqDomain = boundedString(body.from_domain, 120).toLowerCase();
      const chosenDomain = reqDomain ? (allowedDomains.includes(reqDomain) ? reqDomain : "") : cfg.domain;
      if (!chosenDomain) {
        return Response.json({ ok: false, error: `发件域名不在允许列表中（支持：${allowedDomains.join(", ")}）` }, { status: 400 });
      }
      const addr = `${prefix}@${chosenDomain}`;
      const fname = sanitizeHeaderValue(boundedString(body.from_name, 120), 120);
      from = fname ? `${fname} <${addr}>` : addr;
      if (!replyTo) replyTo = addr;
    }
    if (!from) from = cfg.defaultFrom;
    const fromEmail = extractEmailAddress(from).toLowerCase();
    const atIdx = fromEmail.lastIndexOf("@");
    const fromDomain = atIdx > 0 ? fromEmail.slice(atIdx + 1) : "";
    if (!fromEmail || !fromDomain || !allowedDomains.includes(fromDomain)) {
      return Response.json({ ok: false, error: `发件域名不在允许列表中（支持：${allowedDomains.join(", ")}）` }, { status: 400 });
    }
    if (!userCanAccessAddress(user, fromEmail)) {
      return Response.json({ ok: false, error: "当前账号无权使用该发件人前缀" }, { status: 403 });
    }
    if (!to.length || !subject || (!text && !html)) {
      return Response.json({ ok: false, error: "require to, subject, and text/html" }, { status: 400 });
    }

    const rawAtts = Array.isArray(body.attachments) ? body.attachments : [];
    const forwardAttIds = parseIdList(body.forward_attachment_ids, 10);
    if (rawAtts.length + forwardAttIds.length > 10) {
      return Response.json({ ok: false, error: "单封邮件最多添加 10 个附件" }, { status: 400 });
    }
    /** @type {import("../types.js").OutboundAttachment[]} */
    const outboundAttachments = [];
    const savedAttMeta = [];
    let totalAttB64Len = 0;

    for (const fid of forwardAttIds) {
      const attRow = await env.MAIL_DB.prepare(
        `SELECT id, email_id, filename, content_type, size_bytes, stored, storage_mode, storage_key, data_base64 FROM email_attachments WHERE id = ?`
      )
        .bind(fid)
        .first();
      if (!attRow || !attRow.stored) continue;
      if (!isUnrestricted(user)) {
        const parent = await env.MAIL_DB.prepare(`SELECT recipient FROM inbound_emails WHERE id = ?`).bind(attRow.email_id).first();
        if (!parent || !userCanAccessAddress(user, parent.recipient)) {
          return Response.json({ ok: false, error: "无权转发该附件" }, { status: 403 });
        }
      }
      const b64 = await loadAttachmentBase64(env.MAIL_DB, env, attRow);
      if (!b64) continue;
      totalAttB64Len += b64.length;
      if (totalAttB64Len > 24 * 1024 * 1024) {
        return Response.json({ ok: false, error: "附件总大小超限（请控制在 16MB 以内）" }, { status: 400 });
      }
      /** @type {import("../types.js").OutboundAttachment} */
      const item = { filename: attRow.filename, content: b64 };
      if (attRow.content_type) item.content_type = String(attRow.content_type).slice(0, 120);
      outboundAttachments.push(item);
      savedAttMeta.push({
        filename: attRow.filename,
        content_type: String(attRow.content_type || "application/octet-stream").slice(0, 120),
        size_bytes: Number(attRow.size_bytes || 0),
      });
    }

    for (let i = 0; i < rawAtts.length; i++) {
      const a = rawAtts[i] || {};
      const fname = sanitizeFilename(a.filename, a.content_type || "application/octet-stream", i + 1);
      let content = String(a.content || "").trim();
      if (content.startsWith("data:")) {
        const comma = content.indexOf(",");
        if (comma >= 0) content = content.slice(comma + 1);
      }
      content = content.replace(/\s+/g, "");
      if (!content) continue;
      totalAttB64Len += content.length;
      if (totalAttB64Len > 24 * 1024 * 1024) {
        return Response.json({ ok: false, error: "附件总大小超限（请控制在 16MB 以内）" }, { status: 400 });
      }
      const pad = content.endsWith("==") ? 2 : content.endsWith("=") ? 1 : 0;
      const sizeBytes = Math.max(0, Math.floor((content.length * 3) / 4) - pad);
      /** @type {import("../types.js").OutboundAttachment} */
      const item = { filename: fname, content };
      if (a.content_type) item.content_type = String(a.content_type).slice(0, 120);
      outboundAttachments.push(item);
      savedAttMeta.push({
        filename: fname,
        content_type: String(a.content_type || "application/octet-stream").slice(0, 120),
        size_bytes: sizeBytes,
      });
    }

    /** @type {Record<string, string>} */
    const customHeaders = {};
    if (inReplyTo) customHeaders["In-Reply-To"] = inReplyTo;
    if (referencesHdr) customHeaders["References"] = referencesHdr;
    else if (inReplyTo) customHeaders["References"] = inReplyTo;
    if (body.headers && typeof body.headers === "object" && !Array.isArray(body.headers)) {
      let added = 0;
      for (const [k, v] of Object.entries(body.headers)) {
        if (added >= 20) break;
        const key = String(k || "").trim();
        if (!key || !isSafeCustomHeaderName(key)) continue;
        if (["in-reply-to", "references"].includes(key.toLowerCase())) continue;
        const val = sanitizeHeaderValue(v, 1000);
        if (!val) continue;
        customHeaders[key] = val;
        added += 1;
      }
    }

    const r = await sendEmail(env, cfg, {
      from,
      to,
      cc,
      bcc,
      subject,
      text,
      html,
      replyTo,
      scheduledAt,
      attachments: outboundAttachments,
      headers: customHeaders,
    });
    const rj = r.raw && typeof r.raw === "object" ? r.raw : {};
    if (r.ok) {
      const rid = String(r.id || rj?.id || "");
      const threadKey = computeThreadKey(subject, "", inReplyTo, customHeaders["References"] || "");
      await env.MAIL_DB.prepare(
        `INSERT INTO sent_emails (sender, recipients, cc, bcc, subject, text_body, html_body, scheduled_at, in_reply_to, references_hdr, thread_key, attachments_json, receipt_id, sent_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          from,
          to.join(", "),
          cc.join(", "),
          bcc.join(", "),
          subject,
          (text || stripHtmlPreservingLinks(html)).slice(0, 16000),
          html.slice(0, 60000),
          scheduledAt,
          inReplyTo.slice(0, 300),
          String(customHeaders["References"] || "").slice(0, 1000),
          threadKey.slice(0, 300),
          JSON.stringify(savedAttMeta).slice(0, 8000),
          rid,
          Date.now()
        )
        .run();
      const draftId = parsePositiveInt(body.draft_id);
      if (draftId !== null) {
        try {
          const draftRow = await env.MAIL_DB.prepare(`SELECT from_prefix FROM mail_drafts WHERE id = ?`).bind(draftId).first();
          if (draftRow && userCanAccessAddress(user, draftRow.from_prefix)) {
            await env.MAIL_DB.prepare(`DELETE FROM mail_drafts WHERE id = ?`).bind(draftId).run();
            await bumpMailboxVersion(env.MAIL_DB);
          }
        } catch {}
      }
    }
    return Response.json(
      {
        ok: r.ok,
        status: r.status,
        from,
        cc,
        bcc,
        scheduled_at: scheduledAt,
        attachments: savedAttMeta,
        in_reply_to: inReplyTo,
        receipt_id: r.id || rj?.id || "",
        result: rj,
      },
      { status: r.ok ? 200 : r.status }
    );
  }

  // === Drafts ===
  if (request.method === "GET" && path === "/drafts") {
    const res = await env.MAIL_DB.prepare(`SELECT * FROM mail_drafts ORDER BY updated_at DESC LIMIT 100`).all();
    const items = (res.results || []).filter((d) => userCanAccessAddress(user, d.from_prefix)).slice(0, 50);
    return Response.json({ ok: true, items });
  }

  if (request.method === "POST" && path === "/drafts") {
    const b = await readJsonBody(request);
    const now = Date.now();
    const id = parsePositiveInt(b.id) || 0;
    const defaultPrefix = user.prefixes?.[0] && user.prefixes[0] !== "*" ? user.prefixes[0] : "dev";
    const fromPrefix = boundedString(b.from_prefix || defaultPrefix, 64);
    if (!userCanAccessAddress(user, fromPrefix)) {
      return Response.json({ ok: false, error: "当前账号无权使用该发件前缀" }, { status: 403 });
    }
    if (id > 0) {
      const existing = await env.MAIL_DB.prepare(`SELECT from_prefix FROM mail_drafts WHERE id = ?`).bind(id).first();
      if (existing && !userCanAccessAddress(user, existing.from_prefix)) {
        return Response.json({ ok: false, error: "forbidden" }, { status: 403 });
      }
      await env.MAIL_DB.prepare(
        `UPDATE mail_drafts SET from_prefix=?, from_name=?, to_text=?, cc_text=?, bcc_text=?, subject=?, body_text=?, is_markdown=?, in_reply_to=?, references_hdr=?, scheduled_at=?, updated_at=? WHERE id=?`
      )
        .bind(
          fromPrefix,
          boundedString(b.from_name, 120, false),
          boundedString(b.to_text, 1000, false),
          boundedString(b.cc_text, 1000, false),
          boundedString(b.bcc_text, 1000, false),
          boundedString(b.subject, 300, false),
          boundedString(b.body_text, 20000, false),
          b.is_markdown ? 1 : 0,
          boundedString(b.in_reply_to, 300, false),
          boundedString(b.references_hdr, 1000, false),
          boundedString(b.scheduled_at, 64, false),
          now,
          id
        )
        .run();
      await bumpMailboxVersion(env.MAIL_DB);
      return Response.json({ ok: true, id, updated_at: now });
    }
    const ins = await env.MAIL_DB.prepare(
      `INSERT INTO mail_drafts (from_prefix, from_name, to_text, cc_text, bcc_text, subject, body_text, is_markdown, in_reply_to, references_hdr, scheduled_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        fromPrefix,
        boundedString(b.from_name, 120, false),
        boundedString(b.to_text, 1000, false),
        boundedString(b.cc_text, 1000, false),
        boundedString(b.bcc_text, 1000, false),
        boundedString(b.subject, 300, false),
        boundedString(b.body_text, 20000, false),
        b.is_markdown ? 1 : 0,
        boundedString(b.in_reply_to, 300, false),
        boundedString(b.references_hdr, 1000, false),
        boundedString(b.scheduled_at, 64, false),
        now
      )
      .run();
    await bumpMailboxVersion(env.MAIL_DB);
    return Response.json({ ok: true, id: Number(ins.meta?.last_row_id || 0), updated_at: now });
  }

  if (request.method === "DELETE" && path.startsWith("/drafts/")) {
    const did = parsePositiveInt(path.slice("/drafts/".length));
    if (did === null) return Response.json({ ok: false, error: "invalid draft id" }, { status: 400 });
    const existing = await env.MAIL_DB.prepare(`SELECT from_prefix FROM mail_drafts WHERE id = ?`).bind(did).first();
    if (existing && !userCanAccessAddress(user, existing.from_prefix)) {
      return Response.json({ ok: false, error: "forbidden" }, { status: 403 });
    }
    await env.MAIL_DB.prepare(`DELETE FROM mail_drafts WHERE id = ?`).bind(did).run();
    await bumpMailboxVersion(env.MAIL_DB);
    return Response.json({ ok: true, deleted: did });
  }

  return null;
}
