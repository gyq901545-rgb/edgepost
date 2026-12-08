/**
 * Authenticated Webmail message & inbox routes:
 *   GET    /inbox
 *   POST   /messages/{star,move,labels,read,batch-delete}
 *   POST   /translate/:id
 *   POST   /translate-batch
 *   GET    /message/:id/eml
 *   GET    /message/:id
 *   DELETE /message/:id
 *   GET    /attachment/:id
 *   GET    /latest | /links | /otp
 */
import { isUnrestricted, userCanAccessAddress } from "../auth.js";
import { escapeSqlLike } from "../agent/tokens.js";
import { bumpMailboxVersion, getMailboxVersion } from "../db/schema.js";
import { extractEmailAddress, normalizeThreadSubject, parseLinksJson } from "../mail/mime.js";
import { needsTranslation, translateAndPersistRow, translateLineList } from "../mail/translate.js";
import { assistWithEmail } from "../mail/ai_assist.js";
import { enrichRow, fetchEmailAttachmentsPayload, fetchThreadMessages, parseJsonObj } from "../mail/queries.js";
import {
  buildEmlFromRow,
  deleteAttachmentsForEmailIds,
  loadAttachmentBase64,
  loadAttachmentBytes,
  parseSearchQuery,
} from "../helpers.js";
import { boundedString, clampInt, parseIdList, parsePositiveInt, readJsonBody } from "../validate.js";

/**
 * Fast 32-bit FNV-1a hash (hex) for keying inbox query ETags.
 * @param {string} str
 * @returns {string}
 */
function fnv1aHex(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * RFC 9110 weak ETag comparison for `If-None-Match` headers.
 * @param {string | null} headerVal
 * @param {string} currentEtag
 * @returns {boolean}
 */
function matchesIfNoneMatch(headerVal, currentEtag) {
  if (!headerVal) return false;
  const normCurrent = currentEtag.replace(/^W\//i, "").trim();
  for (const rawPart of headerVal.split(",")) {
    const token = rawPart.trim();
    if (!token) continue;
    if (token === "*") return true;
    if (token.replace(/^W\//i, "").trim() === normCurrent) return true;
  }
  return false;
}

/**
 * Handle authenticated inbound-message routes. Returns `null` if unmatched.
 * @param {import("../types.js").RouteContext} ctx
 * @returns {Promise<Response | null>}
 */
export async function handleMessageRoutes(ctx) {
  const { request, env, cfg, url, path, user, scopeSql, scopeWhere, scopeAnd } = ctx;

  if (request.method === "GET" && path === "/inbox") {
    const folderParam = (url.searchParams.get("folder") || "inbox").trim().toLowerCase();
    const toFilter = (url.searchParams.get("to") || "").trim().toLowerCase();
    const labelFilter = (url.searchParams.get("label") || "").trim();
    const qFilter = (url.searchParams.get("q") || "").trim();
    const unreadOnly = url.searchParams.get("unread") === "1" || url.searchParams.get("unread") === "true";
    const hasAttOnly = url.searchParams.get("has_attachment") === "1" || url.searchParams.get("has_attachment") === "true";
    const grouped = url.searchParams.get("grouped") === "1" || url.searchParams.get("grouped") === "true";
    const limit = clampInt(url.searchParams.get("limit"), 30, 1, 100);
    const offset = clampInt(url.searchParams.get("offset"), 0, 0, 100000);

    const stateVersion = await getMailboxVersion(env.MAIL_DB);
    const querySig = [
      user.email || "",
      user.role || "",
      (user.prefixes || []).join(","),
      folderParam,
      toFilter,
      labelFilter,
      qFilter,
      unreadOnly ? "1" : "0",
      hasAttOnly ? "1" : "0",
      grouped ? "1" : "0",
      String(limit),
      String(offset),
    ].join("|");
    const etag = `"m${stateVersion}-${fnv1aHex(querySig)}"`;
    const inboxHeaders = {
      ETag: etag,
      "X-Mailbox-State": String(stateVersion),
      "Cache-Control": "no-cache, private",
      Vary: "Cookie, Authorization",
    };
    if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
      return new Response(null, { status: 304, headers: inboxHeaders });
    }

    const parsedQ = parseSearchQuery(qFilter);
    /** @type {string[]} */
    const whereClauses = [];
    /** @type {any[]} */
    const binds = [];
    if (scopeSql.sql) {
      whereClauses.push(scopeSql.sql);
      binds.push(...scopeSql.binds);
    }

    if (folderParam === "starred") {
      whereClauses.push(`is_starred = 1 AND folder != 'trash'`);
    } else if (folderParam === "archive" || folderParam === "spam" || folderParam === "trash") {
      whereClauses.push(`folder = ?`);
      binds.push(folderParam);
    } else if (folderParam === "all") {
      whereClauses.push(`folder != 'trash' AND folder != 'spam'`);
    } else {
      whereClauses.push(`(folder = 'inbox' OR folder = '')`);
    }

    const effectiveTo = toFilter || parsedQ.to;
    if (effectiveTo) {
      whereClauses.push(`instr(lower(recipient), ?) > 0`);
      binds.push(effectiveTo);
    }
    if (parsedQ.from) {
      whereClauses.push(`instr(lower(sender), ?) > 0`);
      binds.push(parsedQ.from);
    }
    const effectiveLabel = labelFilter || parsedQ.label;
    if (effectiveLabel) {
      whereClauses.push(`instr(lower(labels_json), ?) > 0`);
      binds.push(`"${effectiveLabel.toLowerCase()}"`);
    }
    if (unreadOnly || parsedQ.isUnread) {
      whereClauses.push(`is_read = 0`);
    }
    if (parsedQ.isStarred) {
      whereClauses.push(`is_starred = 1`);
    }
    if (hasAttOnly || parsedQ.hasAttachment) {
      whereClauses.push(`attachment_count > 0`);
    }
    if (parsedQ.beforeMs > 0) {
      whereClauses.push(`received_at <= ?`);
      binds.push(parsedQ.beforeMs + 86400 * 1000);
    }
    if (parsedQ.afterMs > 0) {
      whereClauses.push(`received_at >= ?`);
      binds.push(parsedQ.afterMs);
    }
    for (const term of parsedQ.freeTerms) {
      const needle = term.toLowerCase();
      whereClauses.push(
        `(instr(lower(recipient), ?) > 0 OR instr(lower(sender), ?) > 0 OR instr(lower(subject), ?) > 0 OR instr(lower(subject_zh), ?) > 0 OR instr(lower(text_body), ?) > 0 OR instr(lower(text_zh), ?) > 0 OR instr(lower(otp_code), ?) > 0 OR instr(lower(labels_json), ?) > 0)`
      );
      binds.push(needle, needle, needle, needle, needle, needle, needle, needle);
    }
    const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(" AND ")}` : "";

    const fetchLimit = grouped ? Math.min(limit * 3, 200) : limit;
    const [res, countRow, countsRows, draftsCntRow, labelRows] = await Promise.all([
      env.MAIL_DB.prepare(
        `SELECT id, recipient, sender, subject, subject_zh, snippet_zh, detected_lang, otp_code, links_json, is_read,
                is_starred, folder, trashed_at, labels_json, auth_status,
                attachment_count, message_id, in_reply_to, thread_key,
                (CASE WHEN length(html_body) > 0 THEN 1 ELSE 0 END) AS has_html,
                (CASE WHEN length(text_zh) > 0 OR length(html_zh) > 0 THEN 1 ELSE 0 END) AS has_translation,
                substr(text_body, 1, 500) AS snippet, forwarded_to, forward_error, received_at
         FROM inbound_emails ${whereSql} ORDER BY received_at DESC LIMIT ? OFFSET ?`
      )
        .bind(...binds, fetchLimit, offset)
        .all(),
      env.MAIL_DB.prepare(`SELECT COUNT(*) AS cnt FROM inbound_emails ${whereSql}`).bind(...binds).first(),
      env.MAIL_DB.prepare(
        `SELECT
           SUM(CASE WHEN (folder = 'inbox' OR folder = '') THEN 1 ELSE 0 END) AS inbox_total,
           SUM(CASE WHEN (folder = 'inbox' OR folder = '') AND is_read = 0 THEN 1 ELSE 0 END) AS inbox_unread,
           SUM(CASE WHEN is_starred = 1 AND folder != 'trash' THEN 1 ELSE 0 END) AS starred_total,
           SUM(CASE WHEN folder = 'archive' THEN 1 ELSE 0 END) AS archive_total,
           SUM(CASE WHEN folder = 'spam' THEN 1 ELSE 0 END) AS spam_total,
           SUM(CASE WHEN folder = 'trash' THEN 1 ELSE 0 END) AS trash_total
         FROM inbound_emails ${scopeWhere}`
      )
        .bind(...scopeSql.binds)
        .first(),
      isUnrestricted(user)
        ? env.MAIL_DB.prepare(`SELECT COUNT(*) AS cnt FROM mail_drafts`).first()
        : env.MAIL_DB.prepare(`SELECT from_prefix FROM mail_drafts`).all().then((r) => ({
            cnt: (r.results || []).filter((d) => userCanAccessAddress(user, d.from_prefix)).length,
          })),
      env.MAIL_DB.prepare(
        `SELECT DISTINCT labels_json FROM inbound_emails WHERE labels_json != '[]' AND labels_json != '' ${scopeAnd} LIMIT 200`
      )
        .bind(...scopeSql.binds)
        .all(),
    ]);

    const total = Number(countRow?.cnt || 0);
    const unreadCount = Number(countsRows?.inbox_unread || 0);
    const counts = {
      inbox: Number(countsRows?.inbox_total || 0),
      inbox_unread: unreadCount,
      starred: Number(countsRows?.starred_total || 0),
      archive: Number(countsRows?.archive_total || 0),
      spam: Number(countsRows?.spam_total || 0),
      trash: Number(countsRows?.trash_total || 0),
      drafts: Number(draftsCntRow?.cnt || 0),
    };
    const labelSet = new Set();
    for (const lr of labelRows.results || []) {
      for (const l of parseLinksJson(lr.labels_json)) {
        if (typeof l === "string" && l.trim()) labelSet.add(l.trim());
      }
    }

    let items = (res.results || []).map((r) => {
      const links = parseLinksJson(r.links_json);
      const actionLinks = links.filter((l) => l && l.is_action);
      const needsTrans = needsTranslation(`${r.subject || ""}\n${r.snippet || ""}`);
      const labels = parseLinksJson(r.labels_json).filter((x) => typeof x === "string" && x.trim());
      const auth = parseJsonObj(r.auth_status, null);
      return {
        id: r.id,
        recipient: r.recipient,
        sender: r.sender,
        subject: r.subject,
        subject_zh: r.subject_zh || "",
        snippet_zh: r.snippet_zh || "",
        detected_lang: r.detected_lang || "",
        is_read: Boolean(r.is_read),
        is_starred: Boolean(r.is_starred),
        folder: r.folder || "inbox",
        trashed_at: Number(r.trashed_at || 0),
        labels,
        auth_verdict: auth?.verdict || "",
        needs_translation: needsTrans,
        has_translation: Boolean(r.has_translation),
        otp_code: r.otp_code,
        has_html: Boolean(r.has_html),
        attachment_count: Number(r.attachment_count || 0),
        message_id: r.message_id || "",
        in_reply_to: r.in_reply_to || "",
        thread_key: r.thread_key || "",
        thread_count: 1,
        action_link: actionLinks[0] || null,
        link_count: links.length,
        snippet: r.snippet,
        forwarded_to: r.forwarded_to,
        forward_error: r.forward_error,
        received_at: r.received_at,
      };
    });

    if (grouped) {
      const byThread = new Map();
      const folded = [];
      for (const it of items) {
        const gKey = it.thread_key || `subj:${normalizeThreadSubject(it.subject)}|${extractEmailAddress(it.sender)}`;
        if (byThread.has(gKey)) {
          const lead = byThread.get(gKey);
          lead.thread_count += 1;
          if (!it.is_read) lead.is_read = false;
          if (it.is_starred) lead.is_starred = true;
          lead.attachment_count = Math.max(lead.attachment_count, it.attachment_count);
        } else {
          byThread.set(gKey, it);
          folded.push(it);
        }
      }
      items = folded.slice(0, limit);
    }

    return Response.json(
      {
        ok: true,
        folder: folderParam,
        grouped,
        items,
        total,
        unread_count: unreadCount,
        counts,
        all_labels: [...labelSet].sort(),
        offset,
        limit,
        has_more: offset + (res.results || []).length < total,
        state_version: stateVersion,
      },
      { headers: inboxHeaders }
    );
  }

  if (request.method === "POST" && path === "/messages/star") {
    const body = await readJsonBody(request);
    const val = body.is_starred === false || body.is_starred === 0 ? 0 : 1;
    const ids = parseIdList(body.ids !== undefined ? body.ids : body.id);
    if (!ids.length) return Response.json({ ok: false, error: "require ids" }, { status: 400 });
    const ph = ids.map(() => "?").join(",");
    const res = await env.MAIL_DB.prepare(`UPDATE inbound_emails SET is_starred = ? WHERE id IN (${ph}) ${scopeAnd}`)
      .bind(val, ...ids, ...scopeSql.binds)
      .run();
    const updated = Number(res.meta?.changes || 0);
    if (updated > 0) await bumpMailboxVersion(env.MAIL_DB);
    return Response.json({ ok: true, updated, is_starred: Boolean(val) });
  }

  if (request.method === "POST" && path === "/messages/move") {
    const body = await readJsonBody(request);
    const target = boundedString(body.folder || "inbox", 16).toLowerCase();
    if (!["inbox", "archive", "spam", "trash"].includes(target)) {
      return Response.json({ ok: false, error: "invalid folder" }, { status: 400 });
    }
    const ids = parseIdList(body.ids !== undefined ? body.ids : body.id);
    if (!ids.length) return Response.json({ ok: false, error: "require ids" }, { status: 400 });
    const ph = ids.map(() => "?").join(",");
    const trashedAt = target === "trash" ? Date.now() : 0;
    const res = await env.MAIL_DB.prepare(`UPDATE inbound_emails SET folder = ?, trashed_at = ? WHERE id IN (${ph}) ${scopeAnd}`)
      .bind(target, trashedAt, ...ids, ...scopeSql.binds)
      .run();
    const updated = Number(res.meta?.changes || 0);
    if (updated > 0) await bumpMailboxVersion(env.MAIL_DB);
    return Response.json({ ok: true, updated, folder: target });
  }

  if (request.method === "POST" && path === "/messages/labels") {
    const body = await readJsonBody(request);
    const ids = parseIdList(body.ids !== undefined ? body.ids : body.id);
    if (!ids.length) return Response.json({ ok: false, error: "require ids" }, { status: 400 });
    const addLabel = boundedString(body.add, 32);
    const removeLabel = boundedString(body.remove, 32);
    const replaceLabels = Array.isArray(body.labels)
      ? [...new Set(body.labels.map((x) => boundedString(x, 32)).filter(Boolean))].slice(0, 10)
      : null;
    let updated = 0;
    for (const id of ids) {
      const r = await env.MAIL_DB.prepare(`SELECT recipient, labels_json FROM inbound_emails WHERE id = ?`).bind(id).first();
      if (!r || !userCanAccessAddress(user, r.recipient)) continue;
      let arr = parseLinksJson(r.labels_json).filter((x) => typeof x === "string" && x.trim());
      if (replaceLabels !== null) {
        arr = replaceLabels;
      } else {
        if (addLabel && !arr.includes(addLabel)) arr.push(addLabel);
        if (removeLabel) arr = arr.filter((x) => x !== removeLabel);
      }
      await env.MAIL_DB.prepare(`UPDATE inbound_emails SET labels_json = ? WHERE id = ?`)
        .bind(JSON.stringify(arr.slice(0, 10)), id)
        .run();
      updated += 1;
    }
    if (updated > 0) await bumpMailboxVersion(env.MAIL_DB);
    return Response.json({ ok: true, updated });
  }

  if (request.method === "POST" && path === "/messages/read") {
    const body = await readJsonBody(request);
    const isReadVal = body.is_read === false || body.is_read === 0 ? 0 : 1;
    if (body.all) {
      const res = await env.MAIL_DB.prepare(`UPDATE inbound_emails SET is_read = ? ${scopeWhere}`)
        .bind(isReadVal, ...scopeSql.binds)
        .run();
      const updated = Number(res.meta?.changes || 0);
      if (updated > 0) await bumpMailboxVersion(env.MAIL_DB);
      return Response.json({ ok: true, updated, is_read: Boolean(isReadVal) });
    }
    const ids = parseIdList(body.ids);
    if (!ids.length) return Response.json({ ok: false, error: "require ids or all:true" }, { status: 400 });
    const ph = ids.map(() => "?").join(",");
    const res = await env.MAIL_DB.prepare(`UPDATE inbound_emails SET is_read = ? WHERE id IN (${ph}) ${scopeAnd}`)
      .bind(isReadVal, ...ids, ...scopeSql.binds)
      .run();
    const updated = Number(res.meta?.changes || 0);
    if (updated > 0) await bumpMailboxVersion(env.MAIL_DB);
    return Response.json({ ok: true, updated, is_read: Boolean(isReadVal) });
  }

  if (request.method === "POST" && path === "/messages/batch-delete") {
    const body = await readJsonBody(request);
    const hard = Boolean(body.hard);
    if (body.empty_trash) {
      const trashIdsRes = await env.MAIL_DB.prepare(`SELECT id FROM inbound_emails WHERE folder = 'trash' ${scopeAnd}`)
        .bind(...scopeSql.binds)
        .all();
      const tIds = (trashIdsRes.results || []).map((r) => r.id);
      await deleteAttachmentsForEmailIds(env.MAIL_DB, env, tIds);
      const res = await env.MAIL_DB.prepare(`DELETE FROM inbound_emails WHERE folder = 'trash' ${scopeAnd}`)
        .bind(...scopeSql.binds)
        .run();
      const deleted = Number(res.meta?.changes || 0);
      if (deleted > 0) await bumpMailboxVersion(env.MAIL_DB);
      return Response.json({ ok: true, deleted, hard: true });
    }
    if (body.older_than_days !== undefined) {
      const days = clampInt(body.older_than_days, 30, 1, 3650);
      const cutoff = Date.now() - days * 86400 * 1000;
      const oldIdsRes = await env.MAIL_DB.prepare(`SELECT id FROM inbound_emails WHERE received_at < ? ${scopeAnd}`)
        .bind(cutoff, ...scopeSql.binds)
        .all();
      const oldIds = (oldIdsRes.results || []).map((r) => r.id);
      if (hard) {
        await deleteAttachmentsForEmailIds(env.MAIL_DB, env, oldIds);
        const res = await env.MAIL_DB.prepare(`DELETE FROM inbound_emails WHERE received_at < ? ${scopeAnd}`)
          .bind(cutoff, ...scopeSql.binds)
          .run();
        const deleted = Number(res.meta?.changes || 0);
        if (deleted > 0) await bumpMailboxVersion(env.MAIL_DB);
        return Response.json({ ok: true, deleted, hard: true });
      }
      const res = await env.MAIL_DB.prepare(
        `UPDATE inbound_emails SET folder = 'trash', trashed_at = ? WHERE received_at < ? AND folder != 'trash' ${scopeAnd}`
      )
        .bind(Date.now(), cutoff, ...scopeSql.binds)
        .run();
      const deleted = Number(res.meta?.changes || 0);
      if (deleted > 0) await bumpMailboxVersion(env.MAIL_DB);
      return Response.json({ ok: true, deleted, hard: false });
    }
    const ids = parseIdList(body.ids);
    if (!ids.length) return Response.json({ ok: false, error: "require ids, older_than_days, or empty_trash" }, { status: 400 });
    const ph = ids.map(() => "?").join(",");
    if (hard) {
      const ownedRes = await env.MAIL_DB.prepare(`SELECT id FROM inbound_emails WHERE id IN (${ph}) ${scopeAnd}`)
        .bind(...ids, ...scopeSql.binds)
        .all();
      const ownedIds = (ownedRes.results || []).map((r) => r.id);
      if (!ownedIds.length) return Response.json({ ok: true, deleted: 0, hard: true });
      const oph = ownedIds.map(() => "?").join(",");
      await deleteAttachmentsForEmailIds(env.MAIL_DB, env, ownedIds);
      const res = await env.MAIL_DB.prepare(`DELETE FROM inbound_emails WHERE id IN (${oph})`).bind(...ownedIds).run();
      const deleted = Number(res.meta?.changes || 0);
      if (deleted > 0) await bumpMailboxVersion(env.MAIL_DB);
      return Response.json({ ok: true, deleted, hard: true });
    }
    const res = await env.MAIL_DB.prepare(`UPDATE inbound_emails SET folder = 'trash', trashed_at = ? WHERE id IN (${ph}) ${scopeAnd}`)
      .bind(Date.now(), ...ids, ...scopeSql.binds)
      .run();
    const deleted = Number(res.meta?.changes || 0);
    if (deleted > 0) await bumpMailboxVersion(env.MAIL_DB);
    return Response.json({ ok: true, deleted, hard: false });
  }

  if (request.method === "POST" && path.startsWith("/ai/assist/")) {
    const id = parsePositiveInt(path.slice("/ai/assist/".length));
    if (id === null) return Response.json({ ok: false, error: "invalid id" }, { status: 400 });
    const row = await env.MAIL_DB.prepare(`SELECT * FROM inbound_emails WHERE id = ?`).bind(id).first();
    if (!row) return Response.json({ ok: false, error: "not found" }, { status: 404 });
    if (!userCanAccessAddress(user, row.recipient)) return Response.json({ ok: false, error: "forbidden" }, { status: 403 });
    const body = await readJsonBody(request);
    const mode = body.mode === "draft_reply" ? "draft_reply" : "summarize";
    const result = await assistWithEmail(env, row, {
      mode,
      tone: boundedString(body.tone, 24),
      instruction: boundedString(body.instruction, 300),
    });
    return Response.json(result);
  }

  if (request.method === "POST" && path.startsWith("/translate/")) {
    if (!cfg.translateEnabled) {
      return Response.json(
        { ok: false, error: "翻译功能未启用（请绑定 Workers AI 且勿设置 ENABLE_TRANSLATE=0）" },
        { status: 503 }
      );
    }
    const id = parsePositiveInt(path.slice("/translate/".length));
    if (id === null) return Response.json({ ok: false, error: "invalid id" }, { status: 400 });
    const body = await readJsonBody(request);
    const force = Boolean(body.force);
    const row = await env.MAIL_DB.prepare(`SELECT * FROM inbound_emails WHERE id = ?`).bind(id).first();
    if (!row) return Response.json({ ok: false, error: "not found" }, { status: 404 });
    if (!userCanAccessAddress(user, row.recipient)) return Response.json({ ok: false, error: "forbidden" }, { status: 403 });
    try {
      const item = await translateAndPersistRow(env.MAIL_DB, row, force, env, enrichRow);
      await bumpMailboxVersion(env.MAIL_DB);
      const [{ attachments, inlineCidMap }, threadMessages] = await Promise.all([
        fetchEmailAttachmentsPayload(env.MAIL_DB, id),
        fetchThreadMessages(env.MAIL_DB, row),
      ]);
      if (item) {
        item.attachments = attachments;
        item.inline_cid_map = inlineCidMap;
        item.thread_messages = threadMessages;
      }
      return Response.json({ ok: true, item });
    } catch (err) {
      return Response.json({ ok: false, error: `翻译失败：${String(err?.message || err)}` }, { status: 502 });
    }
  }

  if (request.method === "POST" && path === "/translate-batch") {
    if (!cfg.translateEnabled) {
      return Response.json({ ok: true, disabled: true, results: {} });
    }
    const body = await readJsonBody(request);
    const force = Boolean(body.force);
    const ids = parseIdList(body.ids, 15);
    if (!ids.length) return Response.json({ ok: true, results: {} });
    const placeholders = ids.map(() => "?").join(",");
    const rowsRes = await env.MAIL_DB.prepare(
      `SELECT id, recipient, subject, substr(text_body, 1, 280) AS snippet, subject_zh, snippet_zh, links_json, detected_lang
       FROM inbound_emails WHERE id IN (${placeholders}) ${scopeAnd}`
    )
      .bind(...ids, ...scopeSql.binds)
      .all();
    const rows = rowsRes.results || [];
    const toTranslate = [];
    /** @type {Record<string, any>} */
    const results = {};
    for (const r of rows) {
      const subjNeed = needsTranslation(r.subject || "");
      const snipClean = String(r.snippet || "").replace(/\s+/g, " ").trim().slice(0, 220);
      const snipNeed = needsTranslation(snipClean);
      const links = parseLinksJson(r.links_json);
      const actLink = links.find((l) => l && l.is_action);
      const linkLblNeed = Boolean(actLink && actLink.label && !actLink.label_zh && needsTranslation(actLink.label));
      const hasS = Boolean(r.subject_zh && r.subject_zh.trim() && (!subjNeed || r.subject_zh.trim() !== (r.subject || "").trim()));
      const hasSn = Boolean(r.snippet_zh && r.snippet_zh.trim() && (!snipNeed || r.snippet_zh.trim() !== snipClean));
      if (!force && hasS && hasSn && !linkLblNeed) {
        results[r.id] = {
          subject_zh: r.subject_zh,
          snippet_zh: r.snippet_zh,
          action_label_zh: actLink?.label_zh || "",
          detected_lang: r.detected_lang || "",
        };
        continue;
      }
      if (!subjNeed && !snipNeed && !linkLblNeed) {
        results[r.id] = { subject_zh: r.subject || "", snippet_zh: snipClean, action_label_zh: actLink?.label || "", detected_lang: "zh" };
        continue;
      }
      toTranslate.push({ id: r.id, subject: r.subject || "", snippet: snipClean, subjNeed, snipNeed, links, actLink, linkLblNeed });
    }

    if (toTranslate.length) {
      /** @type {string[]} */
      const lineInputs = [];
      const mapPlan = [];
      for (const t of toTranslate) {
        const entry = {
          id: t.id,
          subjIdx: -1,
          snipIdx: -1,
          linkIdx: -1,
          fallbackSubj: t.subject,
          fallbackSnip: t.snippet,
          links: t.links,
          actLink: t.actLink,
        };
        if (t.subjNeed) {
          entry.subjIdx = lineInputs.length;
          lineInputs.push(t.subject);
        }
        if (t.snipNeed) {
          entry.snipIdx = lineInputs.length;
          lineInputs.push(t.snippet);
        }
        if (t.linkLblNeed && t.actLink) {
          entry.linkIdx = lineInputs.length;
          lineInputs.push(t.actLink.label);
        }
        mapPlan.push(entry);
      }
      try {
        const { lines, lang, translatedCount } = await translateLineList(lineInputs, "zh-CN", env);
        if (translatedCount > 0) {
          for (const m of mapPlan) {
            const sZh = m.subjIdx >= 0 ? lines[m.subjIdx] || m.fallbackSubj : m.fallbackSubj;
            const snZh = m.snipIdx >= 0 ? lines[m.snipIdx] || m.fallbackSnip : m.fallbackSnip;
            let linksJsonNew = null;
            let actLblZh = m.actLink?.label_zh || "";
            if (m.linkIdx >= 0 && lines[m.linkIdx] && m.actLink) {
              actLblZh = lines[m.linkIdx];
              const updatedLinks = m.links.map((lk) =>
                lk && lk.url === m.actLink.url && lk.label === m.actLink.label ? { ...lk, label_zh: actLblZh } : lk
              );
              linksJsonNew = JSON.stringify(updatedLinks).slice(0, 24000);
            }
            const dLang = lang || "en";
            results[m.id] = { subject_zh: sZh, snippet_zh: snZh, action_label_zh: actLblZh, detected_lang: dLang };
            if (linksJsonNew) {
              await env.MAIL_DB.prepare(
                `UPDATE inbound_emails SET subject_zh = ?, snippet_zh = ?, links_json = ?, detected_lang = CASE WHEN detected_lang = '' THEN ? ELSE detected_lang END WHERE id = ?`
              )
                .bind(sZh.slice(0, 500), snZh.slice(0, 500), linksJsonNew, dLang.slice(0, 24), m.id)
                .run();
            } else {
              await env.MAIL_DB.prepare(
                `UPDATE inbound_emails SET subject_zh = ?, snippet_zh = ?, detected_lang = CASE WHEN detected_lang = '' THEN ? ELSE detected_lang END WHERE id = ?`
              )
                .bind(sZh.slice(0, 500), snZh.slice(0, 500), dLang.slice(0, 24), m.id)
                .run();
            }
          }
          await bumpMailboxVersion(env.MAIL_DB);
        }
      } catch (err) {
        return Response.json({ ok: false, error: `批量翻译失败：${String(err?.message || err)}`, results }, { status: 502 });
      }
    }
    return Response.json({ ok: true, results });
  }

  if (request.method === "GET" && path.startsWith("/message/") && path.endsWith("/eml")) {
    const id = parsePositiveInt(path.slice("/message/".length, -"/eml".length));
    if (id === null) return Response.json({ ok: false, error: "invalid id" }, { status: 400 });
    const row = await env.MAIL_DB.prepare(`SELECT * FROM inbound_emails WHERE id = ?`).bind(id).first();
    if (!row) return Response.json({ ok: false, error: "not found" }, { status: 404 });
    if (!userCanAccessAddress(user, row.recipient)) return Response.json({ ok: false, error: "forbidden" }, { status: 403 });
    const attRows = await env.MAIL_DB.prepare(
      `SELECT id, filename, content_type, content_id, is_inline, stored, storage_mode, storage_key, data_base64 FROM email_attachments WHERE email_id = ? ORDER BY id ASC`
    )
      .bind(id)
      .all();
    const fullAtts = [];
    for (const a of attRows.results || []) {
      if (!a.stored) continue;
      const b64 = await loadAttachmentBase64(env.MAIL_DB, env, a);
      if (b64) fullAtts.push({ ...a, data_base64: b64 });
    }
    const eml = buildEmlFromRow(row, fullAtts, cfg.domain);
    const fname = `email-${id}.eml`;
    return new Response(eml, {
      status: 200,
      headers: {
        "Content-Type": "message/rfc822; charset=utf-8",
        "Content-Disposition": `attachment; filename="${fname}"`,
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  if (request.method === "GET" && path.startsWith("/message/")) {
    const id = parsePositiveInt(path.slice("/message/".length));
    if (id === null) return Response.json({ ok: false, error: "invalid id" }, { status: 400 });
    const row = await env.MAIL_DB.prepare(`SELECT * FROM inbound_emails WHERE id = ?`).bind(id).first();
    if (!row) return Response.json({ ok: false, error: "not found" }, { status: 404 });
    if (!userCanAccessAddress(user, row.recipient)) return Response.json({ ok: false, error: "forbidden" }, { status: 403 });
    const peek = url.searchParams.get("peek") === "1" || url.searchParams.get("peek") === "true";
    if (!peek && !row.is_read) {
      await env.MAIL_DB.prepare(`UPDATE inbound_emails SET is_read = 1 WHERE id = ?`).bind(id).run();
      await bumpMailboxVersion(env.MAIL_DB);
      row.is_read = 1;
    }
    const [{ attachments, inlineCidMap }, threadMessages] = await Promise.all([
      fetchEmailAttachmentsPayload(env.MAIL_DB, id),
      fetchThreadMessages(env.MAIL_DB, row),
    ]);
    const item = enrichRow(row);
    item.attachments = attachments;
    item.inline_cid_map = inlineCidMap;
    item.thread_messages = threadMessages;
    return Response.json({ ok: true, item });
  }

  if (request.method === "DELETE" && path.startsWith("/message/")) {
    const id = parsePositiveInt(path.slice("/message/".length));
    if (id === null) return Response.json({ ok: false, error: "invalid id" }, { status: 400 });
    const row = await env.MAIL_DB.prepare(`SELECT recipient FROM inbound_emails WHERE id = ?`).bind(id).first();
    if (!row) return Response.json({ ok: false, error: "not found" }, { status: 404 });
    if (!userCanAccessAddress(user, row.recipient)) return Response.json({ ok: false, error: "forbidden" }, { status: 403 });
    const hard = url.searchParams.get("hard") === "1" || url.searchParams.get("hard") === "true";
    if (hard) {
      await deleteAttachmentsForEmailIds(env.MAIL_DB, env, [id]);
      await env.MAIL_DB.prepare(`DELETE FROM inbound_emails WHERE id = ?`).bind(id).run();
      await bumpMailboxVersion(env.MAIL_DB);
      return Response.json({ ok: true, deleted: id, hard: true });
    }
    await env.MAIL_DB.prepare(`UPDATE inbound_emails SET folder = 'trash', trashed_at = ? WHERE id = ?`).bind(Date.now(), id).run();
    await bumpMailboxVersion(env.MAIL_DB);
    return Response.json({ ok: true, deleted: id, hard: false, folder: "trash" });
  }

  if (request.method === "GET" && path.startsWith("/attachment/")) {
    const attId = parsePositiveInt(path.slice("/attachment/".length));
    if (attId === null) {
      return Response.json({ ok: false, error: "invalid attachment id" }, { status: 400 });
    }
    const row = await env.MAIL_DB.prepare(
      `SELECT id, email_id, filename, content_type, size_bytes, stored, storage_mode, storage_key, data_base64 FROM email_attachments WHERE id = ?`
    )
      .bind(attId)
      .first();
    if (!row) return Response.json({ ok: false, error: "attachment not found" }, { status: 404 });
    if (!isUnrestricted(user)) {
      const parent = await env.MAIL_DB.prepare(`SELECT recipient FROM inbound_emails WHERE id = ?`).bind(row.email_id).first();
      if (!parent || !userCanAccessAddress(user, parent.recipient)) {
        return Response.json({ ok: false, error: "forbidden" }, { status: 403 });
      }
    }
    if (!row.stored) {
      const maxMb = Math.round(cfg.limits.maxBytesPerAtt / 1024 / 1024);
      return Response.json({ ok: false, error: `附件超出云端直存上限（>${maxMb}MB），请前往转发邮箱查看原件` }, { status: 410 });
    }
    const bytes = await loadAttachmentBytes(env.MAIL_DB, env, row);
    if (!bytes) {
      return Response.json({ ok: false, error: "附件数据缺失" }, { status: 410 });
    }
    const mime = String(row.content_type || "application/octet-stream").split(";")[0].trim().toLowerCase();
    const wantInline = url.searchParams.get("inline") === "1" || url.searchParams.get("inline") === "true";
    const safeInlineMime =
      mime === "application/pdf" || mime === "text/plain" || (mime.startsWith("image/") && mime !== "image/svg+xml");
    const dispositionType = wantInline && safeInlineMime ? "inline" : "attachment";
    const safeAsciiName = String(row.filename || "attachment.bin").replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    const encodedName = encodeURIComponent(String(row.filename || "attachment.bin"));
    return new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": safeInlineMime || dispositionType === "attachment" ? mime : "application/octet-stream",
        "Content-Disposition": `${dispositionType}; filename="${safeAsciiName}"; filename*=UTF-8''${encodedName}`,
        "Content-Length": String(bytes.byteLength),
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, max-age=3600",
      },
    });
  }

  if (request.method === "GET" && (path === "/latest" || path === "/links")) {
    const toFilter = (url.searchParams.get("to") || "").trim().toLowerCase();
    const requireLinks = path === "/links";
    const conds = [];
    const b = [];
    if (scopeSql.sql) {
      conds.push(scopeSql.sql);
      b.push(...scopeSql.binds);
    }
    if (toFilter) {
      if (toFilter.includes("@")) {
        conds.push(`lower(recipient) = ?`);
        b.push(toFilter);
      } else {
        conds.push(`lower(recipient) LIKE ? ESCAPE '\\'`);
        b.push(`${escapeSqlLike(toFilter)}@%`);
      }
    }
    if (requireLinks) conds.push(`links_json != '[]' AND links_json != ''`);
    const wSql = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const row = await env.MAIL_DB.prepare(
      `SELECT id, recipient, sender, subject, otp_code, links_json,
              (CASE WHEN length(html_body) > 0 THEN 1 ELSE 0 END) AS has_html,
              substr(text_body, 1, 600) AS snippet, received_at
       FROM inbound_emails ${wSql}
       ORDER BY received_at DESC LIMIT 1`
    )
      .bind(...b)
      .first();
    if (!row) return Response.json({ ok: false, error: "no matching email found" }, { status: 404 });
    const links = parseLinksJson(row.links_json);
    const actionLinks = links.filter((l) => l && l.is_action);
    return Response.json({
      ok: true,
      id: row.id,
      recipient: row.recipient,
      sender: row.sender,
      subject: row.subject,
      otp_code: row.otp_code,
      primary_link: actionLinks[0]?.url || links[0]?.url || "",
      action_links: actionLinks,
      links,
      has_html: Boolean(row.has_html),
      snippet: row.snippet,
      received_at: row.received_at,
    });
  }

  if (request.method === "GET" && path === "/otp") {
    const toFilter = (url.searchParams.get("to") || "").trim().toLowerCase();
    const conds = [`(otp_code != '' OR (links_json != '[]' AND links_json != ''))`];
    const b = [];
    if (scopeSql.sql) {
      conds.push(scopeSql.sql);
      b.push(...scopeSql.binds);
    }
    if (toFilter) {
      if (toFilter.includes("@")) {
        conds.push(`lower(recipient) = ?`);
        b.push(toFilter);
      } else {
        conds.push(`lower(recipient) LIKE ? ESCAPE '\\'`);
        b.push(`${escapeSqlLike(toFilter)}@%`);
      }
    }
    const row = await env.MAIL_DB.prepare(
      `SELECT id, recipient, sender, subject, otp_code, links_json, substr(text_body, 1, 300) AS snippet, received_at
       FROM inbound_emails WHERE ${conds.join(" AND ")}
       ORDER BY received_at DESC LIMIT 1`
    )
      .bind(...b)
      .first();
    if (!row) return Response.json({ ok: false, error: "no otp or link found" }, { status: 404 });
    const links = parseLinksJson(row.links_json);
    const actionLinks = links.filter((l) => l && l.is_action);
    return Response.json({
      ok: true,
      id: row.id,
      recipient: row.recipient,
      sender: row.sender,
      subject: row.subject,
      otp_code: row.otp_code,
      primary_link: actionLinks[0]?.url || links[0]?.url || "",
      action_links: actionLinks,
      links,
      snippet: row.snippet,
      received_at: row.received_at,
    });
  }

  return null;
}
