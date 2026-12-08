import { renderIndexHtml } from "./generated/web.js";
import { loadConfig } from "./config.js";
import { sendEmail, providerStatus } from "./providers/index.js";
import { handleAgentRoute } from "./agent/routes.js";
import { dispatchAgentWebhook } from "./agent/webhook.js";
import {
  COOKIE_NAME,
  authenticateLogin,
  signSessionCookie,
  verifySessionCookie,
  resolveAuthUser,
  isAdmin,
  isUnrestricted,
  isMultiUserEnabled,
  userCanAccessAddress,
  userRecipientSql,
} from "./auth.js";
import {
  MAX_INLINE_CID_EMBED_BYTES,
  computeThreadKey,
  decodeHtmlEntities,
  decodeMimeWord,
  escapeHtmlText,
  extractEmailAddress,
  extractFromMime,
  extractLinks,
  extractMessageIds,
  extractOtp,
  normalizeEmailList,
  normalizeMessageId,
  normalizeThreadSubject,
  parseLinksJson,
  sanitizeFilename,
  shouldSkipForward,
  stripHtmlPreservingLinks,
} from "./mail/mime.js";
import {
  MAX_CHUNKED_ATT_BYTES,
  MAX_TOTAL_EMAIL_ATT_BYTES,
  parseAuthResults,
  formatImportantHeaders,
  buildEmlFromRow,
  parseSearchQuery,
  markdownToEmailHtml,
  storeAttachmentRecord,
  loadAttachmentBase64,
  loadAttachmentBytes,
  deleteAttachmentsForEmailIds,
  matchMailRule,
  loadSettingsMap,
  sanitizeSettingsForClient,
  saveSettingsMap,
  dispatchNotifications,
} from "./helpers.js";

const _readyDbs = new WeakSet();

































function needsTranslation(str) {
  const cleaned = String(str || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, " ");
  const cjk = (cleaned.match(/[\u4e00-\u9fff]/g) || []).length;
  const nonCjk = (cleaned.match(/[A-Za-z\u00C0-\u024F\u0400-\u04FF\u3040-\u30FF\uAC00-\uD7AF]/g) || []).length;
  if (nonCjk < 4) return false;
  if (cjk >= 6 && cjk / (cjk + nonCjk) >= 0.35) return false;
  return true;
}

function detectSourceLang(str) {
  const s = String(str || "")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, " ");
  if (/[\u3040-\u30ff]/.test(s)) return { aiLang: "japanese", code: "ja" };
  if (/[\uac00-\ud7af\u1100-\u11ff]/.test(s)) return { aiLang: "korean", code: "ko" };
  if (/[\u0400-\u04ff]/.test(s)) return { aiLang: "russian", code: "ru" };
  if (/[\u0600-\u06ff]/.test(s)) return { aiLang: "arabic", code: "ar" };
  if (/[\u0e00-\u0e7f]/.test(s)) return { aiLang: "thai", code: "th" };
  if (/[\u0370-\u03ff]/.test(s)) return { aiLang: "greek", code: "el" };

  const low = ` ${s.toLowerCase()} `;
  const score = (re) => (low.match(re) || []).length;
  const candidates = [
    { aiLang: "german", code: "de", pts: score(/[äöüß]/g) * 2 + score(/\b(der|die|das|und|ist|nicht|bitte|ihre|ihr|für|mit|von|sie|ein|eine|konto|bestätigen)\b/g) },
    { aiLang: "french", code: "fr", pts: score(/[àâçéèêëîïôùûüœ]/g) * 2 + score(/\b(bonjour|merci|votre|vous|pour|avec|dans|est|les|des|une|compte|confirmer|cliquez)\b/g) },
    { aiLang: "spanish", code: "es", pts: score(/[ñ¡¿áíóú]/g) * 2 + score(/\b(hola|gracias|para|usted|correo|cuenta|confirmar|código|por|con|los|las|una|este)\b/g) },
    { aiLang: "portuguese", code: "pt", pts: score(/[ãõçêáéíóú]/g) * 2 + score(/\b(olá|obrigado|você|para|não|conta|confirmar|código|seu|sua|com|uma|este)\b/g) },
    { aiLang: "italian", code: "it", pts: score(/[àèéìòù]/g) * 2 + score(/\b(ciao|grazie|per|vostro|questa|questo|account|conferma|codice|con|una|degli)\b/g) },
  ];
  candidates.sort((a, b) => b.pts - a.pts);
  if (candidates[0].pts >= 3) return { aiLang: candidates[0].aiLang, code: candidates[0].code };
  return { aiLang: "english", code: "en" };
}

async function googleTranslateRaw(text, targetLang = "zh-CN", env = null, hintLang = null) {
  let lastErr = null;
  const cleanText = String(text || "").replace(/[\u00a0\u2007\u200b-\u200f\u034f\u00ad\ufeff]+/g, " ").trim();
  if (!cleanText) return { text: "", lang: "" };
  const det = hintLang || detectSourceLang(cleanText);

  // 1) Primary: Cloudflare Workers AI (@cf/meta/m2m100-1.2b) — native edge, multi-lang, zero blocking
  if (env && env.AI) {
    try {
      const aiRes = await env.AI.run("@cf/meta/m2m100-1.2b", {
        text: cleanText.slice(0, 1800),
        source_lang: det.aiLang,
        target_lang: "chinese",
      });
      const out = String(aiRes?.translated_text || "").trim();
      if (out) return { text: out, lang: det.code };
    } catch (aiErr) {
      lastErr = aiErr;
    }
  }

  // 2) Fallback: Google Translate free endpoint via GET (fast timeout)
  try {
    const qs = new URLSearchParams({
      client: "gtx",
      sl: "auto",
      tl: targetLang,
      dt: "t",
      q: cleanText.slice(0, 1200),
    }).toString();
    const res = await fetch(`https://translate.googleapis.com/translate_a/single?${qs}`, {
      method: "GET",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125.0.0.0 Safari/537.36",
      },
      signal: AbortSignal.timeout(3500),
    });
    if (!res.ok) throw new Error(`google translate HTTP ${res.status}`);
    const data = await res.json();
    const translated = Array.isArray(data?.[0])
      ? data[0].map((seg) => (Array.isArray(seg) && typeof seg[0] === "string" ? seg[0] : "")).join("")
      : "";
    const lang = typeof data?.[2] === "string" ? data[2] : det.code;
    if (translated) return { text: translated, lang };
    throw new Error("google translate empty output");
  } catch (err) {
    lastErr = lastErr ? new Error(`CF-AI: ${String(lastErr?.message || lastErr)} | G: ${String(err?.message || err)}`) : err;
  }
  throw lastErr || new Error("translation failed");
}

async function translatePlainText(text, targetLang = "zh-CN", env = null, hintLang = null) {
  const src = String(text || "").replace(/[\u00a0\u2007\u200b-\u200f\u034f\u00ad\ufeff]+/g, " ").trim();
  if (!src || !needsTranslation(src)) {
    return { text: src, lang: src ? "zh" : "" };
  }
  const det = hintLang || detectSourceLang(src);
  const maxChunk = 1200;
  const chunks = [];
  let cur = "";
  for (const line of src.split("\n")) {
    if (cur.length + line.length + 1 > maxChunk && cur) {
      chunks.push(cur);
      cur = line;
    } else {
      cur = cur ? `${cur}\n${line}` : line;
    }
  }
  if (cur) chunks.push(cur);

  const limited = chunks.slice(0, 5);
  let detectedLang = det.code;
  const out = await Promise.all(
    limited.map(async (chunk) => {
      const r = await googleTranslateRaw(chunk, targetLang, env, det);
      if (r.lang) detectedLang = r.lang;
      return r.text || chunk;
    })
  );
  if (chunks.length > 5) {
    out.push("\n\n[其余过长正文保留原文]\n" + chunks.slice(5).join("\n"));
  }
  return { text: out.join("\n"), lang: detectedLang || "en" };
}

async function translateLineList(lines, targetLang = "zh-CN", env = null, hintLang = null) {
  const sanitized = lines.map((l) =>
    String(l || "")
      .replace(/[\u00a0\u2007\u200b-\u200f\u034f\u00ad\ufeff]+/g, " ")
      .replace(/[\r\n]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
  );
  const result = [...sanitized];
  const det = hintLang || detectSourceLang(sanitized.join(" "));
  let detectedLang = det.code;
  let translatedCount = 0;

  // Deduplicate identical strings so repeated buttons/labels only translate once
  const uniqueMap = new Map();
  for (let i = 0; i < sanitized.length; i++) {
    const s = sanitized[i];
    if (!needsTranslation(s)) continue;
    const key = s.slice(0, 500);
    if (!uniqueMap.has(key)) uniqueMap.set(key, []);
    uniqueMap.get(key).push(i);
  }

  const entries = [...uniqueMap.entries()].slice(0, 28);
  const concurrency = 6;
  for (let i = 0; i < entries.length; i += concurrency) {
    const slice = entries.slice(i, i + concurrency);
    await Promise.all(
      slice.map(async ([srcText, idxs]) => {
        try {
          const lineHint = hintLang || detectSourceLang(srcText);
          const r = await googleTranslateRaw(srcText, targetLang, env, lineHint);
          if (r.lang) detectedLang = r.lang;
          const out = String(r.text || "").trim();
          if (out) {
            for (const idx of idxs) result[idx] = out;
            translatedCount += idxs.length;
          }
        } catch {
          // keep original
        }
      })
    );
  }
  return { lines: result, lang: detectedLang || "en", translatedCount };
}

async function translateActionLinkLabels(links, env = null, hintLang = null) {
  if (!Array.isArray(links) || !links.length) return { links, changed: false };
  const targets = [];
  for (let i = 0; i < links.length; i++) {
    const lk = links[i];
    if (lk && lk.is_action && lk.label && !lk.label_zh && needsTranslation(lk.label)) {
      targets.push({ idx: i, label: lk.label });
    }
  }
  if (!targets.length) return { links, changed: false };
  const { lines, translatedCount } = await translateLineList(
    targets.map((t) => t.label),
    "zh-CN",
    env,
    hintLang
  );
  if (!translatedCount) return { links, changed: false };
  const cloned = links.map((lk) => ({ ...lk }));
  for (let k = 0; k < targets.length; k++) {
    const zh = lines[k];
    if (zh && zh !== targets[k].label) {
      cloned[targets[k].idx].label_zh = zh;
    }
  }
  return { links: cloned, changed: true };
}

async function translateHtmlPreservingStructure(rawHtml, targetLang = "zh-CN", env = null, hintLang = null) {
  const html = String(rawHtml || "");
  const plain = stripHtmlPreservingLinks(html);
  if (!html || !needsTranslation(plain)) {
    return { html, lang: html ? "zh" : "" };
  }
  const det = hintLang || detectSourceLang(plain);
  const tokenRe = /(<!--[\s\S]*?-->|<style\b[^>]*>[\s\S]*?<\/style>|<script\b[^>]*>[\s\S]*?<\/script>|<head\b[^>]*>[\s\S]*?<\/head>|<title\b[^>]*>[\s\S]*?<\/title>|<[^>]+>)/gi;
  const parts = html.split(tokenRe);
  const textSlots = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    if (i % 2 === 1) continue;
    const decoded = decodeHtmlEntities(part);
    const trimmed = decoded.replace(/\s+/g, " ").trim();
    if (!trimmed || !needsTranslation(trimmed)) continue;
    if (/^https?:\/\/\S+$/i.test(trimmed)) continue;
    const leadSpace = /^\s/.test(part) ? " " : "";
    const tailSpace = /\s$/.test(part) ? " " : "";
    textSlots.push({ idx: i, text: trimmed, leadSpace, tailSpace });
  }
  if (!textSlots.length) {
    return { html, lang: "zh" };
  }
  const { lines, lang } = await translateLineList(
    textSlots.map((s) => s.text),
    targetLang,
    env,
    det
  );
  for (let k = 0; k < textSlots.length; k++) {
    const slot = textSlots[k];
    const translated = lines[k];
    if (translated && translated !== slot.text) {
      parts[slot.idx] = slot.leadSpace + escapeHtmlText(translated) + slot.tailSpace;
    }
  }
  return { html: parts.join(""), lang };
}

async function ensureSchema(db) {
  if (_readyDbs.has(db)) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS inbound_emails (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        recipient TEXT NOT NULL,
        sender TEXT NOT NULL,
        subject TEXT NOT NULL,
        text_body TEXT NOT NULL,
        html_body TEXT NOT NULL DEFAULT '',
        links_json TEXT NOT NULL DEFAULT '[]',
        otp_code TEXT NOT NULL DEFAULT '',
        subject_zh TEXT NOT NULL DEFAULT '',
        snippet_zh TEXT NOT NULL DEFAULT '',
        text_zh TEXT NOT NULL DEFAULT '',
        html_zh TEXT NOT NULL DEFAULT '',
        detected_lang TEXT NOT NULL DEFAULT '',
        is_read INTEGER NOT NULL DEFAULT 0,
        is_starred INTEGER NOT NULL DEFAULT 0,
        folder TEXT NOT NULL DEFAULT 'inbox',
        trashed_at INTEGER NOT NULL DEFAULT 0,
        labels_json TEXT NOT NULL DEFAULT '[]',
        auth_status TEXT NOT NULL DEFAULT '',
        raw_headers TEXT NOT NULL DEFAULT '',
        message_id TEXT NOT NULL DEFAULT '',
        in_reply_to TEXT NOT NULL DEFAULT '',
        references_hdr TEXT NOT NULL DEFAULT '',
        thread_key TEXT NOT NULL DEFAULT '',
        attachment_count INTEGER NOT NULL DEFAULT 0,
        forwarded_to TEXT NOT NULL DEFAULT '',
        forward_error TEXT NOT NULL DEFAULT '',
        received_at INTEGER NOT NULL
      )`
    )
    .run();

  for (const alterSql of [
    `ALTER TABLE inbound_emails ADD COLUMN html_body TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE inbound_emails ADD COLUMN links_json TEXT NOT NULL DEFAULT '[]'`,
    `ALTER TABLE inbound_emails ADD COLUMN subject_zh TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE inbound_emails ADD COLUMN snippet_zh TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE inbound_emails ADD COLUMN text_zh TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE inbound_emails ADD COLUMN html_zh TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE inbound_emails ADD COLUMN detected_lang TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE inbound_emails ADD COLUMN is_read INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE inbound_emails ADD COLUMN is_starred INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE inbound_emails ADD COLUMN folder TEXT NOT NULL DEFAULT 'inbox'`,
    `ALTER TABLE inbound_emails ADD COLUMN trashed_at INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE inbound_emails ADD COLUMN labels_json TEXT NOT NULL DEFAULT '[]'`,
    `ALTER TABLE inbound_emails ADD COLUMN auth_status TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE inbound_emails ADD COLUMN raw_headers TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE inbound_emails ADD COLUMN message_id TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE inbound_emails ADD COLUMN in_reply_to TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE inbound_emails ADD COLUMN references_hdr TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE inbound_emails ADD COLUMN thread_key TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE inbound_emails ADD COLUMN attachment_count INTEGER NOT NULL DEFAULT 0`,
  ]) {
    try {
      await db.prepare(alterSql).run();
    } catch {
      // Column already exists
    }
  }

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS email_attachments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email_id INTEGER NOT NULL,
        filename TEXT NOT NULL,
        content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
        content_disposition TEXT NOT NULL DEFAULT 'attachment',
        content_id TEXT NOT NULL DEFAULT '',
        size_bytes INTEGER NOT NULL DEFAULT 0,
        is_inline INTEGER NOT NULL DEFAULT 0,
        stored INTEGER NOT NULL DEFAULT 1,
        storage_mode TEXT NOT NULL DEFAULT 'inline',
        storage_key TEXT NOT NULL DEFAULT '',
        data_base64 TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      )`
    )
    .run();

  for (const alterSql of [
    `ALTER TABLE email_attachments ADD COLUMN storage_mode TEXT NOT NULL DEFAULT 'inline'`,
    `ALTER TABLE email_attachments ADD COLUMN storage_key TEXT NOT NULL DEFAULT ''`,
  ]) {
    try { await db.prepare(alterSql).run(); } catch {}
  }

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS email_attachment_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        attachment_id INTEGER NOT NULL,
        chunk_index INTEGER NOT NULL,
        data_base64 TEXT NOT NULL
      )`
    )
    .run();
  await db
    .prepare(`CREATE INDEX IF NOT EXISTS idx_att_chunks_aid ON email_attachment_chunks(attachment_id, chunk_index)`)
    .run();
  await db
    .prepare(`CREATE INDEX IF NOT EXISTS idx_inbound_folder_time ON inbound_emails(folder, received_at DESC)`)
    .run();
  await db
    .prepare(`CREATE INDEX IF NOT EXISTS idx_inbound_starred ON inbound_emails(is_starred, received_at DESC)`)
    .run();

  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_inbound_recipient_time ON inbound_emails(recipient, received_at DESC)`
    )
    .run();
  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_inbound_is_read ON inbound_emails(is_read, received_at DESC)`
    )
    .run();
  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_inbound_thread_key ON inbound_emails(thread_key, received_at DESC)`
    )
    .run();
  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_attachments_email_id ON email_attachments(email_id)`
    )
    .run();
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS sent_emails (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sender TEXT NOT NULL,
        recipients TEXT NOT NULL,
        cc TEXT NOT NULL DEFAULT '',
        bcc TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL,
        text_body TEXT NOT NULL,
        in_reply_to TEXT NOT NULL DEFAULT '',
        references_hdr TEXT NOT NULL DEFAULT '',
        thread_key TEXT NOT NULL DEFAULT '',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        receipt_id TEXT NOT NULL DEFAULT '',
        sent_at INTEGER NOT NULL
      )`
    )
    .run();

  for (const alterSql of [
    `ALTER TABLE sent_emails ADD COLUMN cc TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE sent_emails ADD COLUMN bcc TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE sent_emails ADD COLUMN in_reply_to TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE sent_emails ADD COLUMN references_hdr TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE sent_emails ADD COLUMN thread_key TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE sent_emails ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'`,
    `ALTER TABLE sent_emails ADD COLUMN html_body TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE sent_emails ADD COLUMN scheduled_at TEXT NOT NULL DEFAULT ''`,
  ]) {
    try {
      await db.prepare(alterSql).run();
    } catch {
      // Column already exists
    }
  }

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS mail_drafts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        from_prefix TEXT NOT NULL DEFAULT 'dev',
        from_name TEXT NOT NULL DEFAULT '',
        to_text TEXT NOT NULL DEFAULT '',
        cc_text TEXT NOT NULL DEFAULT '',
        bcc_text TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL DEFAULT '',
        body_text TEXT NOT NULL DEFAULT '',
        is_markdown INTEGER NOT NULL DEFAULT 0,
        in_reply_to TEXT NOT NULL DEFAULT '',
        references_hdr TEXT NOT NULL DEFAULT '',
        scheduled_at TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      )`
    )
    .run();
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS mail_aliases (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        address TEXT NOT NULL UNIQUE,
        note TEXT NOT NULL DEFAULT '',
        is_blocked INTEGER NOT NULL DEFAULT 0,
        hit_count INTEGER NOT NULL DEFAULT 0,
        last_received_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      )`
    )
    .run();
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS mail_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL DEFAULT '',
        match_field TEXT NOT NULL DEFAULT 'sender',
        match_value TEXT NOT NULL,
        action_type TEXT NOT NULL DEFAULT 'label',
        action_value TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        hit_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      )`
    )
    .run();
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS mail_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      )`
    )
    .run();

  await db
    .prepare(`CREATE INDEX IF NOT EXISTS idx_sent_time ON sent_emails(sent_at DESC)`)
    .run();
  await db
    .prepare(`CREATE INDEX IF NOT EXISTS idx_sent_thread_key ON sent_emails(thread_key, sent_at DESC)`)
    .run();
  _readyDbs.add(db);
}

async function fetchEmailAttachmentsPayload(db, emailId) {
  const res = await db
    .prepare(
      `SELECT id, email_id, filename, content_type, content_disposition, content_id, size_bytes, is_inline, stored, data_base64
       FROM email_attachments WHERE email_id = ? ORDER BY id ASC`
    )
    .bind(emailId)
    .all();
  const rows = res.results || [];
  const attachments = [];
  const inlineCidMap = {};
  for (const r of rows) {
    attachments.push({
      id: r.id,
      email_id: r.email_id,
      filename: r.filename,
      content_type: r.content_type,
      content_disposition: r.content_disposition,
      content_id: r.content_id || "",
      size_bytes: Number(r.size_bytes || 0),
      is_inline: Boolean(r.is_inline),
      stored: Boolean(r.stored),
    });
    if (
      r.stored &&
      r.content_id &&
      r.data_base64 &&
      /^image\//i.test(String(r.content_type || "")) &&
      !/svg/i.test(String(r.content_type || "")) &&
      Number(r.size_bytes || 0) <= MAX_INLINE_CID_EMBED_BYTES
    ) {
      inlineCidMap[String(r.content_id).toLowerCase()] = `data:${r.content_type};base64,${r.data_base64}`;
    }
  }
  return { attachments, inlineCidMap };
}

async function fetchThreadMessages(db, row) {
  try {
    const normSubj = normalizeThreadSubject(row.subject || "");
    const tKey = row.thread_key || computeThreadKey(row.subject, row.message_id, row.in_reply_to, row.references_hdr);
    const selfMids = new Set([
      ...extractMessageIds(row.message_id),
      ...extractMessageIds(row.in_reply_to),
      ...extractMessageIds(row.references_hdr),
    ].map((x) => x.toLowerCase()));
    const counterparty = extractEmailAddress(row.sender);
    const partyNeedle = counterparty || "__none__";
    const keyNeedle = tKey || "__none__";

    const [inRes, sentRes] = await Promise.all([
      db
        .prepare(
          `SELECT id, recipient, sender, subject, subject_zh, substr(text_body, 1, 240) AS snippet, snippet_zh,
                  message_id, in_reply_to, references_hdr, thread_key, attachment_count, received_at
           FROM inbound_emails
           WHERE id = ? OR (thread_key != '' AND thread_key = ?) OR instr(lower(sender), ?) > 0
           ORDER BY received_at DESC LIMIT 60`
        )
        .bind(row.id, keyNeedle, partyNeedle)
        .all(),
      db
        .prepare(
          `SELECT id, sender, recipients, cc, subject, substr(text_body, 1, 240) AS snippet,
                  in_reply_to, references_hdr, thread_key, attachments_json, receipt_id, sent_at
           FROM sent_emails
           WHERE (thread_key != '' AND thread_key = ?) OR instr(lower(recipients), ?) > 0 OR instr(lower(cc), ?) > 0
           ORDER BY sent_at DESC LIMIT 60`
        )
        .bind(keyNeedle, partyNeedle, partyNeedle)
        .all(),
    ]);

    const matchesThread = (itemMids, itemThreadKey, itemSubj, sameCounterparty) => {
      for (const mid of itemMids) {
        if (selfMids.has(mid)) return true;
      }
      if (tKey && tKey.startsWith("mid:") && itemThreadKey && itemThreadKey === tKey) return true;
      if (normSubj && normSubj.length >= 2 && sameCounterparty && normalizeThreadSubject(itemSubj) === normSubj) {
        return true;
      }
      return false;
    };

    const timeline = [];
    for (const r of inRes.results || []) {
      const mids = [
        ...extractMessageIds(r.message_id),
        ...extractMessageIds(r.in_reply_to),
        ...extractMessageIds(r.references_hdr),
      ].map((x) => x.toLowerCase());
      const sameParty = Boolean(counterparty && extractEmailAddress(r.sender) === counterparty);
      if (r.id === row.id || matchesThread(mids, r.thread_key, r.subject, sameParty)) {
        timeline.push({
          kind: "inbound",
          id: r.id,
          from: r.sender,
          to: r.recipient,
          cc: "",
          subject: r.subject,
          subject_zh: r.subject_zh || "",
          snippet: r.snippet || "",
          snippet_zh: r.snippet_zh || "",
          time: Number(r.received_at || 0),
          is_current: r.id === row.id,
          attachment_count: Number(r.attachment_count || 0),
        });
      }
    }
    for (const s of sentRes.results || []) {
      const mids = [
        ...extractMessageIds(s.in_reply_to),
        ...extractMessageIds(s.references_hdr),
      ].map((x) => x.toLowerCase());
      const allRecip = `${s.recipients || ""},${s.cc || ""}`.toLowerCase();
      const sameParty = Boolean(counterparty && allRecip.includes(counterparty));
      if (matchesThread(mids, s.thread_key, s.subject, sameParty)) {
        const atts = parseLinksJson(s.attachments_json);
        timeline.push({
          kind: "sent",
          id: s.id,
          from: s.sender,
          to: s.recipients,
          cc: s.cc || "",
          subject: s.subject,
          subject_zh: "",
          snippet: s.snippet || "",
          snippet_zh: "",
          time: Number(s.sent_at || 0),
          is_current: false,
          attachment_count: atts.length,
          attachments: atts,
        });
      }
    }
    timeline.sort((a, b) => a.time - b.time);
    return timeline;
  } catch {
    return [];
  }
}

function parseJsonObj(raw, fallback = null) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function enrichRow(row) {
  if (!row) return row;
  const links = parseLinksJson(row.links_json);
  const actionLinks = links.filter((l) => l && l.is_action);
  const primaryLink = actionLinks[0]?.url || links[0]?.url || "";
  const needsTrans = needsTranslation(`${row.subject || ""}\n${(row.text_body || "").slice(0, 1000)}`);
  const labels = parseLinksJson(row.labels_json).filter((x) => typeof x === "string" && x.trim());
  const auth = parseJsonObj(row.auth_status, null);
  return {
    ...row,
    links,
    action_links: actionLinks,
    primary_link: primaryLink,
    has_html: Boolean(row.html_body && String(row.html_body).trim()),
    is_read: Boolean(row.is_read),
    is_starred: Boolean(row.is_starred),
    folder: row.folder || "inbox",
    trashed_at: Number(row.trashed_at || 0),
    labels,
    auth,
    raw_headers: row.raw_headers || "",
    attachment_count: Number(row.attachment_count || 0),
    message_id: row.message_id || "",
    in_reply_to: row.in_reply_to || "",
    references_hdr: row.references_hdr || "",
    thread_key: row.thread_key || "",
    needs_translation: needsTrans,
    has_translation: Boolean((row.text_zh && String(row.text_zh).trim()) || (row.html_zh && String(row.html_zh).trim())),
  };
}

async function translateAndPersistRow(db, row, force = false, env = null) {
  if (!row) return null;
  const hasHtml = Boolean(row.html_body && String(row.html_body).trim());
  const existingLinks = parseLinksJson(row.links_json);
  const hasUntranslatedActionLink = existingLinks.some((lk) => lk && lk.is_action && lk.label && !lk.label_zh && needsTranslation(lk.label));
  const alreadyHasBody = Boolean(row.text_zh && String(row.text_zh).trim());
  const alreadyHasHtml = !hasHtml || Boolean(row.html_zh && String(row.html_zh).trim());
  const alreadyHasSubj = Boolean(row.subject_zh && String(row.subject_zh).trim()) || !needsTranslation(row.subject || "");

  if (!force && alreadyHasBody && alreadyHasHtml && alreadyHasSubj && !hasUntranslatedActionLink) {
    return enrichRow(row);
  }

  const docHint = detectSourceLang(`${row.subject || ""}\n${(row.text_body || "").slice(0, 1200)}`);
  let subjectZh = row.subject_zh || "";
  let textZh = row.text_zh || "";
  let htmlZh = row.html_zh || "";
  let detectedLang = row.detected_lang || "";
  let linksJson = row.links_json || "[]";

  if (force || !subjectZh || subjectZh === row.subject) {
    if (needsTranslation(row.subject || "")) {
      const r = await translatePlainText(row.subject || "", "zh-CN", env, docHint);
      subjectZh = r.text || "";
      if (!detectedLang && r.lang) detectedLang = r.lang;
    } else {
      subjectZh = row.subject || "";
      if (!detectedLang) detectedLang = "zh";
    }
  }

  if (force || !textZh) {
    if (needsTranslation(row.text_body || "")) {
      const r = await translatePlainText(row.text_body || "", "zh-CN", env, docHint);
      textZh = r.text || "";
      if (!detectedLang && r.lang) detectedLang = r.lang;
    } else {
      textZh = row.text_body || "";
      if (!detectedLang) detectedLang = "zh";
    }
  }

  if (hasHtml && (force || !htmlZh)) {
    const r = await translateHtmlPreservingStructure(row.html_body || "", "zh-CN", env, docHint);
    htmlZh = r.html || "";
    if (!detectedLang && r.lang) detectedLang = r.lang;
  }

  if (force || hasUntranslatedActionLink) {
    const lr = await translateActionLinkLabels(existingLinks, env, docHint);
    if (lr.changed) {
      linksJson = JSON.stringify(lr.links).slice(0, 24000);
    }
  }

  const snippetZh = (textZh || "").slice(0, 500);
  await db
    .prepare(
      `UPDATE inbound_emails
       SET subject_zh = ?, snippet_zh = ?, text_zh = ?, html_zh = ?, links_json = ?, detected_lang = ?
       WHERE id = ?`
    )
    .bind(
      subjectZh.slice(0, 500),
      snippetZh,
      textZh.slice(0, 36000),
      htmlZh.slice(0, 200000),
      linksJson,
      detectedLang.slice(0, 24),
      row.id
    )
    .run();

  return enrichRow({
    ...row,
    subject_zh: subjectZh.slice(0, 500),
    snippet_zh: snippetZh,
    text_zh: textZh.slice(0, 36000),
    html_zh: htmlZh.slice(0, 200000),
    links_json: linksJson,
    detected_lang: detectedLang.slice(0, 24),
  });
}

export default {
  async email(message, env, ctx) {
    const cfg = loadConfig(env);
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
    let labelsSet = new Set();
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

    let forwardedTo = "";
    let forwardError = "";
    const targets = cfg.forwardTargets;

    const skipReason = ruleSkipForward || shouldSkipForward(recipient, sender, parsed.headers, message.headers, targets);
    if (skipReason) {
      forwardedTo = `skip:${skipReason}`;
    } else {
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
    }

    let subjectZh = "";
    let snippetZh = "";
    let textZh = "";
    let htmlZh = "";
    let detectedLang = "";
    const docHint = detectSourceLang(`${subject}\n${textBody.slice(0, 1200)}`);
    if (!aliasBlocked && folder !== "spam") {
      try {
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
      } catch {
        // Never block inbound email storage if translation service is transiently unavailable
      }
    }
    const linksJson = JSON.stringify(links).slice(0, 24000);
    const labelsJson = JSON.stringify([...labelsSet]).slice(0, 1000);
    const trashedAt = folder === "trash" ? nowMs : 0;

    const insertRes = await env.MAIL_DB.prepare(
      `INSERT INTO inbound_emails (recipient, sender, subject, text_body, html_body, links_json, otp_code, subject_zh, snippet_zh, text_zh, html_zh, detected_lang, is_starred, folder, trashed_at, labels_json, auth_status, raw_headers, message_id, in_reply_to, references_hdr, thread_key, attachment_count, forwarded_to, forward_error, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        recipient,
        sender,
        subject,
        textBody,
        htmlBody,
        linksJson,
        otpCode,
        subjectZh,
        snippetZh,
        textZh,
        htmlZh,
        detectedLang.slice(0, 24),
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
        forwardError,
        nowMs
      )
      .run();

    const insertedEmailId = Number(insertRes.meta?.last_row_id || 0);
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

    // Async push notification (Telegram / Webhook) for non-spam, non-trash inbound mail
    if (insertedEmailId > 0 && folder !== "spam" && folder !== "trash" && !aliasBlocked) {
      const actionLinks = links.filter((l) => l && l.is_action);
      const primaryLink = actionLinks[0]?.url || links[0]?.url || "";
      const notifyTask = (async () => {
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
      })();
      if (ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(notifyTask);
      } else {
        await notifyTask;
      }
    }

    // Agent event webhook: wake external agents immediately instead of polling.
    if (cfg.agent.webhookUrl && insertedEmailId > 0 && folder !== "spam" && folder !== "trash" && !aliasBlocked) {
      const actionLinks = links.filter((l) => l && l.is_action);
      const evtTask = dispatchAgentWebhook(cfg, {
        id: insertedEmailId,
        recipient,
        sender,
        subject,
        subject_zh: subjectZh,
        otp_code: otpCode,
        primary_link: actionLinks[0]?.url || links[0]?.url || "",
        action_links: actionLinks.slice(0, 8),
        attachment_count: regularAttachmentCount,
        received_at: nowMs,
      }).catch(() => {});
      if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(evtTask);
      else await evtTask;
    }
  },

  async fetch(request, env) {
    const cfg = loadConfig(env);
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "GET" && (path === "/" || path === "/index.html")) {
      return new Response(
        renderIndexHtml({
          title: cfg.brandTitle,
          short: cfg.brandShort,
          domain: cfg.domain,
          defaultFromName: cfg.defaultFromName,
          provider: cfg.provider,
          maxAttachmentMb: Math.round(cfg.limits.maxBytesPerAtt / 1024 / 1024),
        }),
        { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } }
      );
    }

    if (request.method === "GET" && path === "/manifest.webmanifest") {
      return Response.json(
        {
          name: cfg.brandTitle,
          short_name: cfg.brandShort,
          start_url: "/",
          display: "standalone",
          background_color: "#f6f7f9",
          theme_color: "#0f766e",
          icons: [],
        },
        { headers: { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "public, max-age=3600" } }
      );
    }

    if (request.method === "GET" && path === "/health") {
      return Response.json({
        ok: !cfg.invalid,
        service: "edgepost",
        version: "1.0.0",
        domain: cfg.domain || null,
        error: cfg.invalid ? cfg.error : undefined,
        provider: cfg.provider,
        providers: providerStatus(env),
        r2_enabled: cfg.r2,
        max_attachment_mb: Math.round(cfg.limits.maxBytesPerAtt / 1024 / 1024),
        multi_user: cfg.multiUser,
        agent_api: cfg.agent.enabled,
        features: cfg.features,
      });
    }

    if (request.method === "GET" && path === "/ui/me") {
      const sessionUser = await verifySessionCookie(request, env, cfg);
      return Response.json(
        {
          authenticated: Boolean(sessionUser),
          multi_user: isMultiUserEnabled(cfg),
          user: sessionUser ? { email: sessionUser.email, role: sessionUser.role, prefixes: sessionUser.prefixes } : null,
        },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    if (request.method === "POST" && path === "/ui/login") {
      const body = await request.json().catch(() => ({}));
      const authRes = authenticateLogin(cfg, env, { email: body.email, password: body.password });
      if (!authRes.ok) {
        return Response.json({ ok: false, error: authRes.error }, { status: 401 });
      }
      const tok = await signSessionCookie(authRes.user, env);
      return Response.json(
        { ok: true, user: authRes.user },
        {
          headers: {
            "Set-Cookie": `${COOKIE_NAME}=${tok}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000; Secure`,
            "Cache-Control": "no-store",
          },
        }
      );
    }

    if (request.method === "POST" && path === "/ui/logout") {
      return Response.json(
        { ok: true },
        {
          headers: {
            "Set-Cookie": `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Secure`,
          },
        }
      );
    }

    // === Agent API (scoped tokens, no cookie required) ===
    if (path.startsWith("/agent/")) {
      const agentRes = await handleAgentRoute(request, env, cfg, url, {
        db: env.MAIL_DB,
        ensureSchema,
        authorizedAdmin: async (req) => {
          const u = await resolveAuthUser(req, env, cfg);
          if (!u) return { ok: false, status: 401, error: "unauthorized" };
          if (!isAdmin(u)) return { ok: false, status: 403, error: "admin role required" };
          return { ok: true, user: u };
        },
        sendMail: async (msg) => {
          const out = await sendEmail(env, cfg, msg);
          if (out.ok) {
            try {
              const threadKey = computeThreadKey(msg.subject, "", msg.headers?.["In-Reply-To"] || "", msg.headers?.References || "");
              await env.MAIL_DB.prepare(
                `INSERT INTO sent_emails (sender, recipients, cc, bcc, subject, text_body, html_body, scheduled_at, in_reply_to, references_hdr, thread_key, attachments_json, receipt_id, sent_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, '[]', ?, ?)`
              )
                .bind(
                  msg.from,
                  (msg.to || []).join(", "),
                  (msg.cc || []).join(", "),
                  (msg.bcc || []).join(", "),
                  msg.subject,
                  String(msg.text || "").slice(0, 16000),
                  String(msg.html || "").slice(0, 60000),
                  String(msg.headers?.["In-Reply-To"] || "").slice(0, 300),
                  String(msg.headers?.References || "").slice(0, 1000),
                  threadKey.slice(0, 300),
                  out.id || "",
                  Date.now()
                )
                .run();
            } catch {}
          }
          return out;
        },
      });
      if (agentRes) return agentRes;
    }

    const user = await resolveAuthUser(request, env, cfg);
    if (!user) {
      return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
    }
    const scopeSql = userRecipientSql(user, "recipient");
    const scopeWhere = scopeSql.sql ? `WHERE ${scopeSql.sql}` : "";
    const scopeAnd = scopeSql.sql ? `AND ${scopeSql.sql}` : "";

    await ensureSchema(env.MAIL_DB);

    if (request.method === "GET" && path === "/inbox") {
      const folderParam = (url.searchParams.get("folder") || "inbox").trim().toLowerCase();
      const toFilter = (url.searchParams.get("to") || "").trim().toLowerCase();
      const labelFilter = (url.searchParams.get("label") || "").trim();
      const qFilter = (url.searchParams.get("q") || "").trim();
      const unreadOnly = url.searchParams.get("unread") === "1" || url.searchParams.get("unread") === "true";
      const hasAttOnly = url.searchParams.get("has_attachment") === "1" || url.searchParams.get("has_attachment") === "true";
      const grouped = url.searchParams.get("grouped") === "1" || url.searchParams.get("grouped") === "true";
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 30), 1), 100);
      const offset = Math.max(Number(url.searchParams.get("offset") || 0), 0);

      const parsedQ = parseSearchQuery(qFilter);
      const whereClauses = [];
      const binds = [];
      if (scopeSql.sql) {
        whereClauses.push(scopeSql.sql);
        binds.push(...scopeSql.binds);
      }

      // Folder scoping (if searching across all or specific folder)
      if (folderParam === "starred") {
        whereClauses.push(`is_starred = 1 AND folder != 'trash'`);
      } else if (folderParam === "archive" || folderParam === "spam" || folderParam === "trash") {
        whereClauses.push(`folder = ?`);
        binds.push(folderParam);
      } else if (folderParam === "all") {
        whereClauses.push(`folder != 'trash' AND folder != 'spam'`);
      } else {
        // default inbox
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
        env.MAIL_DB.prepare(`SELECT COUNT(*) AS cnt FROM inbound_emails ${whereSql}`)
          .bind(...binds)
          .first(),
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

      return Response.json({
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
      });
    }

    if (request.method === "POST" && path === "/messages/star") {
      const body = await request.json().catch(() => ({}));
      const val = body.is_starred === false || body.is_starred === 0 ? 0 : 1;
      const rawIds = Array.isArray(body.ids) ? body.ids : body.id ? [body.id] : [];
      const ids = [...new Set(rawIds.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0))].slice(0, 100);
      if (!ids.length) return Response.json({ ok: false, error: "require ids" }, { status: 400 });
      const ph = ids.map(() => "?").join(",");
      const res = await env.MAIL_DB.prepare(`UPDATE inbound_emails SET is_starred = ? WHERE id IN (${ph}) ${scopeAnd}`)
        .bind(val, ...ids, ...scopeSql.binds)
        .run();
      return Response.json({ ok: true, updated: Number(res.meta?.changes || 0), is_starred: Boolean(val) });
    }

    if (request.method === "POST" && path === "/messages/move") {
      const body = await request.json().catch(() => ({}));
      const target = String(body.folder || "inbox").trim().toLowerCase();
      if (!["inbox", "archive", "spam", "trash"].includes(target)) {
        return Response.json({ ok: false, error: "invalid folder" }, { status: 400 });
      }
      const rawIds = Array.isArray(body.ids) ? body.ids : body.id ? [body.id] : [];
      const ids = [...new Set(rawIds.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0))].slice(0, 100);
      if (!ids.length) return Response.json({ ok: false, error: "require ids" }, { status: 400 });
      const ph = ids.map(() => "?").join(",");
      const trashedAt = target === "trash" ? Date.now() : 0;
      const res = await env.MAIL_DB.prepare(`UPDATE inbound_emails SET folder = ?, trashed_at = ? WHERE id IN (${ph}) ${scopeAnd}`)
        .bind(target, trashedAt, ...ids, ...scopeSql.binds)
        .run();
      return Response.json({ ok: true, updated: Number(res.meta?.changes || 0), folder: target });
    }

    if (request.method === "POST" && path === "/messages/labels") {
      const body = await request.json().catch(() => ({}));
      const rawIds = Array.isArray(body.ids) ? body.ids : body.id ? [body.id] : [];
      const ids = [...new Set(rawIds.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0))].slice(0, 100);
      if (!ids.length) return Response.json({ ok: false, error: "require ids" }, { status: 400 });
      const addLabel = String(body.add || "").trim().slice(0, 32);
      const removeLabel = String(body.remove || "").trim().slice(0, 32);
      const replaceLabels = Array.isArray(body.labels)
        ? [...new Set(body.labels.map((x) => String(x || "").trim().slice(0, 32)).filter(Boolean))].slice(0, 10)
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
      return Response.json({ ok: true, updated });
    }

    if (request.method === "POST" && path === "/messages/read") {
      const body = await request.json().catch(() => ({}));
      const isReadVal = body.is_read === false || body.is_read === 0 ? 0 : 1;
      if (body.all) {
        const res = await env.MAIL_DB.prepare(`UPDATE inbound_emails SET is_read = ? ${scopeWhere}`)
          .bind(isReadVal, ...scopeSql.binds)
          .run();
        return Response.json({ ok: true, updated: Number(res.meta?.changes || 0), is_read: Boolean(isReadVal) });
      }
      const rawIds = Array.isArray(body.ids) ? body.ids : [];
      const ids = [...new Set(rawIds.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0))].slice(0, 100);
      if (!ids.length) return Response.json({ ok: false, error: "require ids or all:true" }, { status: 400 });
      const ph = ids.map(() => "?").join(",");
      const res = await env.MAIL_DB.prepare(`UPDATE inbound_emails SET is_read = ? WHERE id IN (${ph}) ${scopeAnd}`)
        .bind(isReadVal, ...ids, ...scopeSql.binds)
        .run();
      return Response.json({ ok: true, updated: Number(res.meta?.changes || 0), is_read: Boolean(isReadVal) });
    }

    if (request.method === "POST" && path === "/messages/batch-delete") {
      const body = await request.json().catch(() => ({}));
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
        return Response.json({ ok: true, deleted: Number(res.meta?.changes || 0), hard: true });
      }
      if (body.older_than_days !== undefined) {
        const days = Math.max(Number(body.older_than_days || 30), 1);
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
          return Response.json({ ok: true, deleted: Number(res.meta?.changes || 0), hard: true });
        }
        const res = await env.MAIL_DB.prepare(
          `UPDATE inbound_emails SET folder = 'trash', trashed_at = ? WHERE received_at < ? AND folder != 'trash' ${scopeAnd}`
        )
          .bind(Date.now(), cutoff, ...scopeSql.binds)
          .run();
        return Response.json({ ok: true, deleted: Number(res.meta?.changes || 0), hard: false });
      }
      const rawIds = Array.isArray(body.ids) ? body.ids : [];
      const ids = [...new Set(rawIds.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0))].slice(0, 100);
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
        return Response.json({ ok: true, deleted: Number(res.meta?.changes || 0), hard: true });
      }
      const res = await env.MAIL_DB.prepare(`UPDATE inbound_emails SET folder = 'trash', trashed_at = ? WHERE id IN (${ph}) ${scopeAnd}`)
        .bind(Date.now(), ...ids, ...scopeSql.binds)
        .run();
      return Response.json({ ok: true, deleted: Number(res.meta?.changes || 0), hard: false });
    }

    if (request.method === "POST" && path.startsWith("/translate/")) {
      const id = Number(path.slice("/translate/".length));
      if (!Number.isInteger(id)) return Response.json({ ok: false, error: "invalid id" }, { status: 400 });
      const body = await request.json().catch(() => ({}));
      const force = Boolean(body && body.force);
      const row = await env.MAIL_DB.prepare(`SELECT * FROM inbound_emails WHERE id = ?`).bind(id).first();
      if (!row) return Response.json({ ok: false, error: "not found" }, { status: 404 });
      if (!userCanAccessAddress(user, row.recipient)) return Response.json({ ok: false, error: "forbidden" }, { status: 403 });
      try {
        const item = await translateAndPersistRow(env.MAIL_DB, row, force, env);
        const [{ attachments, inlineCidMap }, threadMessages] = await Promise.all([
          fetchEmailAttachmentsPayload(env.MAIL_DB, id),
          fetchThreadMessages(env.MAIL_DB, row),
        ]);
        item.attachments = attachments;
        item.inline_cid_map = inlineCidMap;
        item.thread_messages = threadMessages;
        return Response.json({ ok: true, item });
      } catch (err) {
        return Response.json({ ok: false, error: `翻译失败：${String(err?.message || err)}` }, { status: 502 });
      }
    }

    if (request.method === "POST" && path === "/translate-batch") {
      const body = await request.json().catch(() => ({}));
      const rawIds = Array.isArray(body?.ids) ? body.ids : [];
      const force = Boolean(body && body.force);
      const ids = [...new Set(rawIds.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0))].slice(0, 15);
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
              const sZh = m.subjIdx >= 0 ? (lines[m.subjIdx] || m.fallbackSubj) : m.fallbackSubj;
              const snZh = m.snipIdx >= 0 ? (lines[m.snipIdx] || m.fallbackSnip) : m.fallbackSnip;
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
          }
        } catch (err) {
          return Response.json({ ok: false, error: `批量翻译失败：${String(err?.message || err)}`, results }, { status: 502 });
        }
      }
      return Response.json({ ok: true, results });
    }

    if (request.method === "GET" && path.startsWith("/message/") && path.endsWith("/eml")) {
      const id = Number(path.slice("/message/".length, -"/eml".length));
      if (!Number.isInteger(id)) return Response.json({ ok: false, error: "invalid id" }, { status: 400 });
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
      const id = Number(path.slice("/message/".length));
      if (!Number.isInteger(id)) return Response.json({ ok: false, error: "invalid id" }, { status: 400 });
      const row = await env.MAIL_DB.prepare(`SELECT * FROM inbound_emails WHERE id = ?`).bind(id).first();
      if (!row) return Response.json({ ok: false, error: "not found" }, { status: 404 });
      if (!userCanAccessAddress(user, row.recipient)) return Response.json({ ok: false, error: "forbidden" }, { status: 403 });
      const peek = url.searchParams.get("peek") === "1" || url.searchParams.get("peek") === "true";
      if (!peek && !row.is_read) {
        await env.MAIL_DB.prepare(`UPDATE inbound_emails SET is_read = 1 WHERE id = ?`).bind(id).run();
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

    if (request.method === "GET" && path.startsWith("/attachment/")) {
      const attId = Number(path.slice("/attachment/".length));
      if (!Number.isInteger(attId) || attId <= 0) {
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
        mime === "application/pdf" ||
        mime === "text/plain" ||
        (mime.startsWith("image/") && mime !== "image/svg+xml");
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
        const pattern = toFilter.includes("@") ? toFilter : `${toFilter}@%`;
        conds.push(`lower(recipient) LIKE ?`);
        b.push(pattern);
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
        const pattern = toFilter.includes("@") ? toFilter : `${toFilter}@%`;
        conds.push(`lower(recipient) LIKE ?`);
        b.push(pattern);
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

    if (request.method === "GET" && path.startsWith("/sent/")) {
      const sid = Number(path.slice("/sent/".length));
      if (!Number.isInteger(sid) || sid <= 0) return Response.json({ ok: false, error: "invalid sent id" }, { status: 400 });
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
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 50), 1), 100);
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
      const body = await request.json().catch(() => ({}));
      const to = normalizeEmailList(body.to);
      const cc = normalizeEmailList(body.cc);
      const bcc = normalizeEmailList(body.bcc);
      const subject = String(body.subject || "").trim();
      const text = body.text ? String(body.text) : "";
      const isMarkdown = Boolean(body.is_markdown);
      let html = body.html ? String(body.html) : "";
      if (!html && isMarkdown && text) {
        html = markdownToEmailHtml(text);
      }
      const scheduledAt = String(body.scheduled_at || "").trim().slice(0, 64);
      const inReplyTo = normalizeMessageId(body.in_reply_to || "");
      const referencesHdr = String(body.references || "").trim().slice(0, 1000);
      let from = String(body.from || "").trim();
      let replyTo = body.reply_to ? String(body.reply_to).trim() : "";
      if (!from && body.from_prefix) {
        const prefix = String(body.from_prefix).trim();
        if (!/^[A-Za-z0-9._+-]+$/.test(prefix)) {
          return Response.json({ ok: false, error: "发件前缀仅允许字母、数字及 . _ + -" }, { status: 400 });
        }
        const addr = `${prefix}@${cfg.domain}`;
        const fname = String(body.from_name || "").trim();
        from = fname ? `${fname} <${addr}>` : addr;
        if (!replyTo) replyTo = addr;
      }
      if (!from) from = cfg.defaultFrom;
      if (!userCanAccessAddress(user, extractEmailAddress(from))) {
        return Response.json({ ok: false, error: "当前账号无权使用该发件人前缀" }, { status: 403 });
      }
      if (!to.length || !subject || (!text && !html)) {
        return Response.json({ ok: false, error: "require to, subject, and text/html" }, { status: 400 });
      }

      const rawAtts = Array.isArray(body.attachments) ? body.attachments : [];
      const forwardAttIds = Array.isArray(body.forward_attachment_ids)
        ? [...new Set(body.forward_attachment_ids.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0))].slice(0, 10)
        : [];
      if (rawAtts.length + forwardAttIds.length > 10) {
        return Response.json({ ok: false, error: "单封邮件最多添加 10 个附件" }, { status: 400 });
      }
      const resendAttachments = [];
      const savedAttMeta = [];
      let totalAttB64Len = 0;

      // Load forwarded original attachments directly from D1/chunks/R2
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
        const item = { filename: attRow.filename, content: b64 };
        if (attRow.content_type) item.content_type = String(attRow.content_type).slice(0, 120);
        resendAttachments.push(item);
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
        const item = { filename: fname, content };
        if (a.content_type) item.content_type = String(a.content_type).slice(0, 120);
        resendAttachments.push(item);
        savedAttMeta.push({
          filename: fname,
          content_type: String(a.content_type || "application/octet-stream").slice(0, 120),
          size_bytes: sizeBytes,
        });
      }

      const payload = { from, to, subject };
      if (cc.length) payload.cc = cc;
      if (bcc.length) payload.bcc = bcc;
      if (text) payload.text = text;
      if (html) payload.html = html;
      if (replyTo) payload.reply_to = replyTo;
      if (scheduledAt) payload.scheduled_at = scheduledAt;
      if (resendAttachments.length) payload.attachments = resendAttachments;
      const customHeaders = {};
      if (inReplyTo) customHeaders["In-Reply-To"] = inReplyTo;
      if (referencesHdr) customHeaders["References"] = referencesHdr;
      else if (inReplyTo) customHeaders["References"] = inReplyTo;
      if (body.headers && typeof body.headers === "object") {
        for (const [k, v] of Object.entries(body.headers)) {
          if (k && v) customHeaders[String(k)] = String(v);
        }
      }
      if (Object.keys(customHeaders).length) payload.headers = customHeaders;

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
        attachments: resendAttachments,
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
        if (body.draft_id && Number.isInteger(Number(body.draft_id))) {
          try { await env.MAIL_DB.prepare(`DELETE FROM mail_drafts WHERE id = ?`).bind(Number(body.draft_id)).run(); } catch {}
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

    if (request.method === "DELETE" && path.startsWith("/message/")) {
      const id = Number(path.slice("/message/".length));
      if (!Number.isInteger(id)) return Response.json({ ok: false, error: "invalid id" }, { status: 400 });
      const row = await env.MAIL_DB.prepare(`SELECT recipient FROM inbound_emails WHERE id = ?`).bind(id).first();
      if (!row) return Response.json({ ok: false, error: "not found" }, { status: 404 });
      if (!userCanAccessAddress(user, row.recipient)) return Response.json({ ok: false, error: "forbidden" }, { status: 403 });
      const hard = url.searchParams.get("hard") === "1" || url.searchParams.get("hard") === "true";
      if (hard) {
        await deleteAttachmentsForEmailIds(env.MAIL_DB, env, [id]);
        await env.MAIL_DB.prepare(`DELETE FROM inbound_emails WHERE id = ?`).bind(id).run();
        return Response.json({ ok: true, deleted: id, hard: true });
      }
      await env.MAIL_DB.prepare(`UPDATE inbound_emails SET folder = 'trash', trashed_at = ? WHERE id = ?`).bind(Date.now(), id).run();
      return Response.json({ ok: true, deleted: id, hard: false, folder: "trash" });
    }

    // === Drafts ===
    if (request.method === "GET" && path === "/drafts") {
      const res = await env.MAIL_DB.prepare(`SELECT * FROM mail_drafts ORDER BY updated_at DESC LIMIT 100`).all();
      const items = (res.results || []).filter((d) => userCanAccessAddress(user, d.from_prefix)).slice(0, 50);
      return Response.json({ ok: true, items });
    }
    if (request.method === "POST" && path === "/drafts") {
      const b = await request.json().catch(() => ({}));
      const now = Date.now();
      const id = Number(b.id || 0);
      const fromPrefix = String(b.from_prefix || (user.prefixes?.[0] && user.prefixes[0] !== "*" ? user.prefixes[0] : "dev")).slice(0, 64);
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
            String(b.from_name || "").slice(0, 120),
            String(b.to_text || "").slice(0, 1000),
            String(b.cc_text || "").slice(0, 1000),
            String(b.bcc_text || "").slice(0, 1000),
            String(b.subject || "").slice(0, 300),
            String(b.body_text || "").slice(0, 20000),
            b.is_markdown ? 1 : 0,
            String(b.in_reply_to || "").slice(0, 300),
            String(b.references_hdr || "").slice(0, 1000),
            String(b.scheduled_at || "").slice(0, 64),
            now,
            id
          )
          .run();
        return Response.json({ ok: true, id, updated_at: now });
      }
      const ins = await env.MAIL_DB.prepare(
        `INSERT INTO mail_drafts (from_prefix, from_name, to_text, cc_text, bcc_text, subject, body_text, is_markdown, in_reply_to, references_hdr, scheduled_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          fromPrefix,
          String(b.from_name || "").slice(0, 120),
          String(b.to_text || "").slice(0, 1000),
          String(b.cc_text || "").slice(0, 1000),
          String(b.bcc_text || "").slice(0, 1000),
          String(b.subject || "").slice(0, 300),
          String(b.body_text || "").slice(0, 20000),
          b.is_markdown ? 1 : 0,
          String(b.in_reply_to || "").slice(0, 300),
          String(b.references_hdr || "").slice(0, 1000),
          String(b.scheduled_at || "").slice(0, 64),
          now
        )
        .run();
      return Response.json({ ok: true, id: Number(ins.meta?.last_row_id || 0), updated_at: now });
    }
    if (request.method === "DELETE" && path.startsWith("/drafts/")) {
      const did = Number(path.slice("/drafts/".length));
      if (!Number.isInteger(did)) return Response.json({ ok: false, error: "invalid draft id" }, { status: 400 });
      const existing = await env.MAIL_DB.prepare(`SELECT from_prefix FROM mail_drafts WHERE id = ?`).bind(did).first();
      if (existing && !userCanAccessAddress(user, existing.from_prefix)) {
        return Response.json({ ok: false, error: "forbidden" }, { status: 403 });
      }
      await env.MAIL_DB.prepare(`DELETE FROM mail_drafts WHERE id = ?`).bind(did).run();
      return Response.json({ ok: true, deleted: did });
    }

    // === Alias Ledger & One-Click Block ===
    if (request.method === "GET" && path === "/aliases") {
      const res = await env.MAIL_DB.prepare(`SELECT * FROM mail_aliases ORDER BY created_at DESC LIMIT 200`).all();
      const items = (res.results || [])
        .filter((r) => userCanAccessAddress(user, r.address))
        .map((r) => ({ ...r, is_blocked: Boolean(r.is_blocked) }));
      return Response.json({ ok: true, items });
    }
    if (request.method === "POST" && path === "/aliases") {
      const b = await request.json().catch(() => ({}));
      const rawAddr = String(b.address || "").trim().toLowerCase();
      const address = rawAddr.includes("@") ? rawAddr : (rawAddr ? `${rawAddr}@${cfg.domain}` : "");
      const atIdx = address.lastIndexOf("@");
      const localPart = atIdx > 0 ? address.slice(0, atIdx) : "";
      const addrDomain = atIdx > 0 ? address.slice(atIdx + 1) : "";
      if (!address || addrDomain !== cfg.domain || !/^[a-z0-9._+-]+$/.test(localPart)) {
        return Response.json({ ok: false, error: `请输入合法的 @${cfg.domain} 别名地址` }, { status: 400 });
      }
      if (!userCanAccessAddress(user, address)) {
        return Response.json({ ok: false, error: "当前账号无权管理该别名范围" }, { status: 403 });
      }
      const note = String(b.note || "").trim().slice(0, 120);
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
      const aid = Number(path.slice("/aliases/".length));
      if (!Number.isInteger(aid)) return Response.json({ ok: false, error: "invalid alias id" }, { status: 400 });
      const existing = await env.MAIL_DB.prepare(`SELECT address FROM mail_aliases WHERE id = ?`).bind(aid).first();
      if (!existing) return Response.json({ ok: false, error: "not found" }, { status: 404 });
      if (!userCanAccessAddress(user, existing.address)) return Response.json({ ok: false, error: "forbidden" }, { status: 403 });
      const b = await request.json().catch(() => ({}));
      if (b.is_blocked !== undefined) {
        await env.MAIL_DB.prepare(`UPDATE mail_aliases SET is_blocked = ? WHERE id = ?`).bind(b.is_blocked ? 1 : 0, aid).run();
      }
      if (b.note !== undefined) {
        await env.MAIL_DB.prepare(`UPDATE mail_aliases SET note = ? WHERE id = ?`).bind(String(b.note || "").trim().slice(0, 120), aid).run();
      }
      const row = await env.MAIL_DB.prepare(`SELECT * FROM mail_aliases WHERE id = ?`).bind(aid).first();
      return Response.json({ ok: true, item: row ? { ...row, is_blocked: Boolean(row.is_blocked) } : null });
    }
    if (request.method === "DELETE" && path.startsWith("/aliases/")) {
      const aid = Number(path.slice("/aliases/".length));
      if (!Number.isInteger(aid)) return Response.json({ ok: false, error: "invalid alias id" }, { status: 400 });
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
      const b = await request.json().catch(() => ({}));
      const matchField = ["sender", "recipient", "subject", "any"].includes(b.match_field) ? b.match_field : "sender";
      const matchValue = String(b.match_value || "").trim().slice(0, 200);
      const actionType = ["label", "archive", "spam", "trash", "star", "skip_forward", "block"].includes(b.action_type) ? b.action_type : "label";
      const actionValue = String(b.action_value || "").trim().slice(0, 64);
      const name = String(b.name || `${matchField} 包含 ${matchValue}`).trim().slice(0, 120);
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
      const rid = Number(path.slice("/rules/".length));
      if (!Number.isInteger(rid)) return Response.json({ ok: false, error: "invalid rule id" }, { status: 400 });
      const b = await request.json().catch(() => ({}));
      if (b.enabled !== undefined) {
        await env.MAIL_DB.prepare(`UPDATE mail_rules SET enabled = ? WHERE id = ?`).bind(b.enabled ? 1 : 0, rid).run();
      }
      const row = await env.MAIL_DB.prepare(`SELECT * FROM mail_rules WHERE id = ?`).bind(rid).first();
      return Response.json({ ok: true, item: row ? { ...row, enabled: Boolean(row.enabled) } : null });
    }
    if (request.method === "DELETE" && path.startsWith("/rules/")) {
      if (!isAdmin(user)) return Response.json({ ok: false, error: "admin role required" }, { status: 403 });
      const rid = Number(path.slice("/rules/".length));
      if (!Number.isInteger(rid)) return Response.json({ ok: false, error: "invalid rule id" }, { status: 400 });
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
        env.MAIL_DB.prepare(`SELECT sender, recipients, cc, MAX(sent_at) AS ts, COUNT(*) AS cnt FROM sent_emails GROUP BY sender, recipients, cc ORDER BY ts DESC LIMIT 120`).all(),
      ]);
      const map = new Map();
      const addContact = (raw, weight = 1) => {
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

    // === Settings & Push Notifications (Admin only for writes; read returns safe subset) ===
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
      const b = await request.json().catch(() => ({}));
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

    return Response.json({ ok: false, error: "not found" }, { status: 404 });
  },
};
