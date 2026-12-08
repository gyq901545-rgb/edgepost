/**
 * Inbound Cloudflare Email Routing pipeline (`email()` event handler).
 *
 * Parses raw MIME, checks alias blocklist & filter rules, forwards copies (with
 * loop protection), optionally translates to Chinese, persists message & attachments
 * to D1/R2, and dispatches async push notifications & agent webhooks.
 */
import { bumpMailboxVersion, ensureSchema } from "../db/schema.js";
import { dispatchAgentWebhook } from "../agent/webhook.js";
import {
  computeThreadKey,
  decodeMimeWord,
  extractFromMime,
  extractLinks,
  extractOtp,
  normalizeMessageId,
  shouldSkipForward,
  stripHtmlPreservingLinks,
} from "./mime.js";
import {
  detectSourceLang,
  needsTranslation,
  translateActionLinkLabels,
  translateHtmlPreservingStructure,
  translatePlainText,
} from "./translate.js";
import {
  dispatchNotifications,
  formatImportantHeaders,
  loadSettingsMap,
  matchMailRule,
  parseAuthResults,
  storeAttachmentRecord,
} from "../helpers.js";

/**
 * Process an inbound Cloudflare Email Routing message.
 * @param {import("../types.js").ForwardableEmailMessage} message
 * @param {import("../types.js").EdgePostEnv} env
 * @param {import("../types.js").ExecutionContext | undefined} ctx
 * @param {import("../types.js").EdgePostConfig} cfg
 */
export async function handleInboundEmail(message, env, ctx, cfg) {
  await ensureSchema(env.MAIL_DB);
  const recipient = String(message.to || "").toLowerCase();
  const sender = String(message.from || "");
  const rawText = await new Response(message.raw).text();
  const parsed = extractFromMime(rawText, {
    totalStoredBytes: 0,
    count: 0,
    maxStoredBytes: cfg.limits.maxBytesPerAtt,
    maxTotalBytes: cfg.limits.maxBytesPerEmail,
  });
  const rawSubj = message.headers?.get("subject") || parsed.headers["subject"] || "(No Subject)";
  const subject = decodeMimeWord(rawSubj);
  const messageId = normalizeMessageId(message.headers?.get("message-id") || parsed.headers["message-id"] || "");
  const inReplyTo = normalizeMessageId(message.headers?.get("in-reply-to") || parsed.headers["in-reply-to"] || "");
  const referencesHdr = String(message.headers?.get("references") || parsed.headers["references"] || "").trim().slice(0, 1000);
  const threadKey = computeThreadKey(subject, messageId, inReplyTo, referencesHdr);
  const parsedAttachments = Array.isArray(parsed.attachments) ? parsed.attachments : [];
  const regularAttachmentCount = parsedAttachments.filter((a) => !a.is_inline).length;
  const authObj = parseAuthResults(parsed.headers, message.headers);
  const authStatusJson = JSON.stringify(authObj).slice(0, 1200);
  const rawHeadersText = formatImportantHeaders(parsed.headers, message.headers);

  const htmlBody = (parsed.html || "").slice(0, 180000);
  const htmlAsText = htmlBody ? stripHtmlPreservingLinks(htmlBody) : "";
  let combinedText = parsed.text || htmlAsText || "";
  if (parsed.text && htmlAsText && !/https?:\/\//i.test(parsed.text) && /https?:\/\//i.test(htmlAsText)) {
    combinedText = `${parsed.text}\n\n--- HTML 内容与链接 ---\n${htmlAsText}`;
  }
  const textBody = combinedText.slice(0, 32000);

  let links = extractLinks(htmlBody, combinedText);
  const otpCode = extractOtp(subject, `${textBody}\n${htmlAsText}`);

  const nowMs = Date.now();
  // Check alias ledger & blocked status
  let folder = "inbox";
  let isStarred = 0;
  const labelsSet = new Set();
  let ruleSkipForward = "";
  let aliasBlocked = false;
  try {
    const aliasRow = await env.MAIL_DB.prepare(`SELECT id, is_blocked FROM mail_aliases WHERE lower(address) = ?`)
      .bind(recipient)
      .first();
    if (aliasRow) {
      await env.MAIL_DB.prepare(`UPDATE mail_aliases SET hit_count = hit_count + 1, last_received_at = ? WHERE id = ?`)
        .bind(nowMs, aliasRow.id)
        .run();
      if (aliasRow.is_blocked) {
        aliasBlocked = true;
        folder = "spam";
        ruleSkipForward = "alias_blocked";
      }
    }
  } catch {}

  // Evaluate custom filter rules
  try {
    const rulesRes = await env.MAIL_DB.prepare(`SELECT * FROM mail_rules WHERE enabled = 1 ORDER BY id ASC`).all();
    const mailProbe = { sender, recipient, subject, subject_zh: "", text_body: textBody };
    for (const rule of rulesRes.results || []) {
      if (!matchMailRule(rule, mailProbe)) continue;
      await env.MAIL_DB.prepare(`UPDATE mail_rules SET hit_count = hit_count + 1 WHERE id = ?`).bind(rule.id).run();
      const act = String(rule.action_type || "").toLowerCase();
      if (act === "label" && rule.action_value) {
        labelsSet.add(String(rule.action_value).trim().slice(0, 32));
      } else if (act === "archive" && folder === "inbox") {
        folder = "archive";
      } else if (act === "spam") {
        folder = "spam";
        ruleSkipForward = ruleSkipForward || `rule:${rule.id}:spam`;
      } else if (act === "trash") {
        folder = "trash";
        ruleSkipForward = ruleSkipForward || `rule:${rule.id}:trash`;
      } else if (act === "star") {
        isStarred = 1;
      } else if (act === "skip_forward") {
        ruleSkipForward = ruleSkipForward || `rule:${rule.id}:skip_forward`;
      } else if (act === "block") {
        folder = "spam";
        ruleSkipForward = ruleSkipForward || `rule:${rule.id}:block`;
      }
    }
  } catch {}

  const targets = cfg.forwardTargets;
  const skipReason = ruleSkipForward || shouldSkipForward(recipient, sender, parsed.headers, message.headers, targets);
  let forwardedTo = skipReason ? `skip:${skipReason}` : "";
  let forwardError = "";

  // Persist raw email + attachments FIRST so downstream forwarding, AI translation,
  // or webhook timeouts can never lose an inbound message.
  const initialLinksJson = JSON.stringify(links).slice(0, 24000);
  const labelsJson = JSON.stringify([...labelsSet]).slice(0, 1000);
  const trashedAt = folder === "trash" ? nowMs : 0;

  const insertRes = await env.MAIL_DB.prepare(
    `INSERT INTO inbound_emails (recipient, sender, subject, text_body, html_body, links_json, otp_code, subject_zh, snippet_zh, text_zh, html_zh, detected_lang, is_starred, folder, trashed_at, labels_json, auth_status, raw_headers, message_id, in_reply_to, references_hdr, thread_key, attachment_count, forwarded_to, forward_error, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '', '', '', '', '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?)`
  )
    .bind(
      recipient,
      sender,
      subject,
      textBody,
      htmlBody,
      initialLinksJson,
      otpCode,
      isStarred,
      folder,
      trashedAt,
      labelsJson,
      authStatusJson,
      rawHeadersText,
      messageId.slice(0, 300),
      inReplyTo.slice(0, 300),
      referencesHdr,
      threadKey.slice(0, 300),
      regularAttachmentCount,
      forwardedTo,
      nowMs
    )
    .run();

  const insertedEmailId = Number(insertRes.meta?.last_row_id || 0);
  if (insertedEmailId > 0) {
    await bumpMailboxVersion(env.MAIL_DB);
  }
  if (insertedEmailId > 0 && parsedAttachments.length > 0) {
    for (const att of parsedAttachments) {
      try {
        await storeAttachmentRecord(env.MAIL_DB, env, insertedEmailId, att, nowMs);
      } catch {
        try {
          await storeAttachmentRecord(env.MAIL_DB, env, insertedEmailId, { ...att, stored: 0, data_base64: "" }, nowMs);
        } catch {}
      }
    }
  }

  // Forward copy AFTER durable persistence (only when not skipped by rules/loop guard)
  if (!skipReason && targets.length) {
    for (const target of targets) {
      try {
        await message.forward(target);
        forwardedTo = target;
        forwardError = "";
        break;
      } catch (err) {
        forwardError = `${target}: ${String(err?.message || err)}`.slice(0, 300);
      }
    }
    if (insertedEmailId > 0 && (forwardedTo || forwardError)) {
      try {
        await env.MAIL_DB.prepare(`UPDATE inbound_emails SET forwarded_to = ?, forward_error = ? WHERE id = ?`)
          .bind(forwardedTo, forwardError, insertedEmailId)
          .run();
      } catch {}
    }
  }

  // Post-persistence enrichment & async fan-out (optional translation, push notifications, Agent Webhook)
  if (insertedEmailId > 0 && folder !== "spam" && folder !== "trash" && !aliasBlocked) {
    const postPersistTask = (async () => {
      let subjectZh = "";
      let snippetZh = "";
      let textZh = "";
      let htmlZh = "";
      let detectedLang = "";

      if (cfg.translateEnabled) {
        try {
          const docHint = detectSourceLang(`${subject}\n${textBody.slice(0, 1200)}`);
          if (needsTranslation(subject)) {
            const sr = await translatePlainText(subject, "zh-CN", env, docHint);
            subjectZh = (sr.text || "").slice(0, 500);
            if (sr.lang) detectedLang = sr.lang;
          }
          if (needsTranslation(textBody)) {
            const tr = await translatePlainText(textBody, "zh-CN", env, docHint);
            textZh = (tr.text || "").slice(0, 36000);
            snippetZh = textZh.slice(0, 500);
            if (!detectedLang && tr.lang) detectedLang = tr.lang;
          }
          if (htmlBody && needsTranslation(htmlAsText || textBody)) {
            const hr = await translateHtmlPreservingStructure(htmlBody, "zh-CN", env, docHint);
            htmlZh = (hr.html || "").slice(0, 200000);
            if (!detectedLang && hr.lang) detectedLang = hr.lang;
          }
          const lr = await translateActionLinkLabels(links, env, docHint);
          if (lr.changed) links = lr.links;

          if (subjectZh || textZh || htmlZh || lr.changed) {
            await env.MAIL_DB.prepare(
              `UPDATE inbound_emails
               SET subject_zh = ?, snippet_zh = ?, text_zh = ?, html_zh = ?, links_json = ?, detected_lang = ?
               WHERE id = ?`
            )
              .bind(
                subjectZh,
                snippetZh,
                textZh,
                htmlZh,
                JSON.stringify(links).slice(0, 24000),
                detectedLang.slice(0, 24),
                insertedEmailId
              )
              .run();
            await bumpMailboxVersion(env.MAIL_DB);
          }
        } catch {
          // Never fail mail ingestion when translation is unavailable
        }
      }

      const actionLinks = links.filter((l) => l && l.is_action);
      const primaryLink = actionLinks[0]?.url || links[0]?.url || "";

      try {
        const settings = await loadSettingsMap(env.MAIL_DB);
        if (settings.notify_tg_enabled === "1" || settings.notify_webhook_enabled === "1") {
          await dispatchNotifications(settings, {
            id: insertedEmailId,
            recipient,
            sender,
            subject,
            subject_zh: subjectZh,
            otp_code: otpCode,
            primary_link: primaryLink,
            attachment_count: regularAttachmentCount,
            received_at: nowMs,
          });
        }
      } catch {}

      if (cfg.agent.webhookUrl) {
        await dispatchAgentWebhook(cfg, {
          id: insertedEmailId,
          recipient,
          sender,
          subject,
          subject_zh: subjectZh,
          text_body: textBody,
          html_body: htmlBody,
          otp_code: otpCode,
          primary_link: primaryLink,
          action_links: actionLinks.slice(0, 8),
          attachment_count: regularAttachmentCount,
          received_at: nowMs,
        }).catch(() => {});
      }
    })();

    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(postPersistTask);
    } else {
      await postPersistTask;
    }
  }
}
