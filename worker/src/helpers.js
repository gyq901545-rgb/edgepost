// Auxiliary helpers for EdgePost:
// - Attachment chunking & R2-ready storage (up to 12MB per file on D1, unlimited on R2)
// - SPF/DKIM/DMARC authentication parser & RFC 5322 .eml exporter
// - Advanced search query parser (from:, to:, has:attachment, is:unread, is:starred, label:, before:, after:)
// - Markdown-to-Email-HTML renderer
// - Mail filter rule matcher & Telegram/Webhook async notifier
// - Settings persistence helpers

export const INLINE_ATT_LIMIT = 600 * 1024; // <=600KB stored inline in email_attachments
export const CHUNK_RAW_BYTES = 450 * 1024; // 450KB binary -> ~600KB base64 per chunk (<1MB D1 row limit)
export const MAX_CHUNKED_ATT_BYTES = 12 * 1024 * 1024; // 12MB per attachment via D1 chunks
export const MAX_TOTAL_EMAIL_ATT_BYTES = 18 * 1024 * 1024; // 18MB total per email

export function encodeBytesToBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function decodeBase64ToBytes(str) {
  const clean = String(str || "").replace(/[^A-Za-z0-9+/=]/g, "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function parseAuthResults(parsedHeaders, messageHeaders) {
  const getH = (k) => String(messageHeaders?.get(k) || parsedHeaders?.[k] || "").trim();
  const authRes = getH("authentication-results");
  const arcAuth = getH("arc-authentication-results");
  const recSpf = getH("received-spf");
  const dkimSig = getH("dkim-signature");
  const combined = `${authRes}\n${arcAuth}`.toLowerCase();

  const pickStatus = (proto) => {
    const m = combined.match(new RegExp(`\\b${proto}\\s*=\\s*(pass|fail|softfail|neutral|none|temperror|permerror|bestguesspass)`, "i"));
    return m ? m[1].toLowerCase() : "";
  };

  let spf = pickStatus("spf");
  if (!spf && recSpf) {
    const sm = recSpf.toLowerCase().match(/^(pass|fail|softfail|neutral|none|temperror|permerror)\b/);
    if (sm) spf = sm[1];
  }
  let dkim = pickStatus("dkim");
  if (!dkim && dkimSig) dkim = "present";
  const dmarc = pickStatus("dmarc");

  let verdict = "unknown";
  if (dmarc === "fail" || spf === "fail" || dkim === "fail") {
    verdict = "fail";
  } else if (dmarc === "pass" || (spf === "pass" && dkim === "pass")) {
    verdict = "pass";
  } else if (spf === "pass" || dkim === "pass" || dkim === "present") {
    verdict = "partial";
  } else if (spf === "softfail" || dmarc === "none") {
    verdict = "warn";
  }

  return {
    spf: spf || "none",
    dkim: dkim || "none",
    dmarc: dmarc || "none",
    verdict,
    raw: (authRes || recSpf || "").slice(0, 800),
  };
}

export function formatImportantHeaders(parsedHeaders, messageHeaders) {
  const keys = [
    "from",
    "to",
    "cc",
    "reply-to",
    "subject",
    "date",
    "message-id",
    "in-reply-to",
    "references",
    "return-path",
    "authentication-results",
    "received-spf",
    "dkim-signature",
    "list-unsubscribe",
  ];
  const lines = [];
  for (const k of keys) {
    const v = String(messageHeaders?.get(k) || parsedHeaders?.[k] || "").trim();
    if (v) {
      const titleKey = k.replace(/(^|-)([a-z])/g, (_, sep, ch) => sep + ch.toUpperCase());
      lines.push(`${titleKey}: ${v.slice(0, 600)}`);
    }
  }
  return lines.join("\n").slice(0, 6000);
}

export function buildEmlFromRow(row, fullAttachments = [], domain = "") {
  const bMixed = `----=_EdgePostMix_${row.id}_${Date.now().toString(36)}`;
  const bAlt = `----=_EdgePostAlt_${row.id}_${Date.now().toString(36)}`;
  const dateStr = new Date(Number(row.received_at || Date.now())).toUTCString();
  const safeSubj = String(row.subject || "(No Subject)").replace(/\r?\n/g, " ");
  const headers = [
    `From: ${String(row.sender || "").replace(/\r?\n/g, " ")}`,
    `To: ${String(row.recipient || "").replace(/\r?\n/g, " ")}`,
    `Subject: =?UTF-8?B?${encodeBytesToBase64(new TextEncoder().encode(safeSubj))}?=`,
    `Date: ${dateStr}`,
    `Message-ID: ${row.message_id || `<edgepost-${row.id}@${domain || "edgepost.local"}>`}`,
    row.in_reply_to ? `In-Reply-To: ${row.in_reply_to}` : "",
    row.references_hdr ? `References: ${row.references_hdr}` : "",
    `MIME-Version: 1.0`,
    `X-Exported-By: edgepost/1.0`,
  ].filter(Boolean);

  const encText = (s) => encodeBytesToBase64(new TextEncoder().encode(String(s || ""))).replace(/.{1,76}/g, "$&\r\n").trim();
  const wrapB64 = (b64) => String(b64 || "").replace(/[^A-Za-z0-9+/=]/g, "").replace(/.{1,76}/g, "$&\r\n").trim();

  const hasHtml = Boolean(row.html_body && String(row.html_body).trim());
  const storedAtts = fullAttachments.filter((a) => a && a.data_base64);

  if (!hasHtml && !storedAtts.length) {
    headers.push(`Content-Type: text/plain; charset="utf-8"`, `Content-Transfer-Encoding: base64`, ``);
    return headers.join("\r\n") + "\r\n" + encText(row.text_body || "") + "\r\n";
  }

  const altPart = hasHtml
    ? [
        `Content-Type: multipart/alternative; boundary="${bAlt}"`,
        ``,
        `--${bAlt}`,
        `Content-Type: text/plain; charset="utf-8"`,
        `Content-Transfer-Encoding: base64`,
        ``,
        encText(row.text_body || ""),
        `--${bAlt}`,
        `Content-Type: text/html; charset="utf-8"`,
        `Content-Transfer-Encoding: base64`,
        ``,
        encText(row.html_body || ""),
        `--${bAlt}--`,
      ].join("\r\n")
    : [
        `Content-Type: text/plain; charset="utf-8"`,
        `Content-Transfer-Encoding: base64`,
        ``,
        encText(row.text_body || ""),
      ].join("\r\n");

  if (!storedAtts.length) {
    return headers.join("\r\n") + "\r\n" + altPart + "\r\n";
  }

  const parts = [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${bMixed}"`,
    ``,
    `--${bMixed}`,
    altPart,
  ];
  for (const att of storedAtts) {
    const fn = String(att.filename || "attachment.bin").replace(/["\r\n]/g, "_");
    const fnEncoded = encodeURIComponent(fn);
    const disp = att.is_inline ? "inline" : "attachment";
    parts.push(
      `--${bMixed}`,
      `Content-Type: ${att.content_type || "application/octet-stream"}; name*=UTF-8''${fnEncoded}`,
      `Content-Disposition: ${disp}; filename*=UTF-8''${fnEncoded}`,
      att.content_id ? `Content-ID: <${att.content_id}>` : "",
      `Content-Transfer-Encoding: base64`,
      ``,
      wrapB64(att.data_base64)
    );
  }
  parts.push(`--${bMixed}--`, ``);
  return parts.filter((x) => x !== undefined).join("\r\n");
}

export function parseSearchQuery(rawQ) {
  const result = {
    from: "",
    to: "",
    label: "",
    hasAttachment: false,
    isUnread: false,
    isStarred: false,
    beforeMs: 0,
    afterMs: 0,
    freeTerms: [],
  };
  const s = String(rawQ || "").trim();
  if (!s) return result;

  // Tokenize supporting quoted phrases
  const tokens = [];
  const re = /([a-z]+:(?:"[^"]+"|\S+)|"[^"]+"|\S+)/gi;
  let m;
  while ((m = re.exec(s)) !== null) {
    tokens.push(m[1]);
  }

  for (const tok of tokens) {
    const colon = tok.indexOf(":");
    if (colon > 0) {
      const key = tok.slice(0, colon).toLowerCase();
      const val = tok.slice(colon + 1).replace(/^"|"$/g, "").trim();
      if (!val) continue;
      if (key === "from") { result.from = val.toLowerCase(); continue; }
      if (key === "to") { result.to = val.toLowerCase(); continue; }
      if (key === "label" || key === "tag") { result.label = val; continue; }
      if (key === "has" && (val === "attachment" || val === "att" || val === "file")) { result.hasAttachment = true; continue; }
      if (key === "is" && val === "unread") { result.isUnread = true; continue; }
      if (key === "is" && (val === "starred" || val === "star")) { result.isStarred = true; continue; }
      if (key === "before") {
        const ts = Date.parse(val);
        if (!Number.isNaN(ts)) { result.beforeMs = ts; continue; }
      }
      if (key === "after") {
        const ts = Date.parse(val);
        if (!Number.isNaN(ts)) { result.afterMs = ts; continue; }
      }
    }
    result.freeTerms.push(tok.replace(/^"|"$/g, ""));
  }
  return result;
}

export function markdownToEmailHtml(md) {
  const raw = String(md || "").replace(/\r\n/g, "\n");
  const lines = raw.split("\n");
  const out = [];
  let inCode = false;
  let codeBuf = [];
  let inUl = false;
  let inOl = false;

  const closeLists = () => {
    if (inUl) { out.push("</ul>"); inUl = false; }
    if (inOl) { out.push("</ol>"); inOl = false; }
  };

  const inlineFormat = (text) => {
    let s = escapeHtml(text);
    // Inline code
    s = s.replace(/`([^`]+)`/g, '<code style="background:#f3f4f6;padding:1px 5px;border-radius:4px;font-family:monospace;font-size:0.9em">$1</code>');
    // Links [text](https://...)
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" style="color:#1d4ed8;text-decoration:underline">$1</a>');
    // Bold & italic
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, "<em>$1</em>");
    s = s.replace(/~~([^~]+)~~/g, "<del>$1</del>");
    return s;
  };

  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      closeLists();
      if (!inCode) {
        inCode = true;
        codeBuf = [];
      } else {
        inCode = false;
        out.push(`<pre style="background:#f3f4f6;padding:10px 12px;border-radius:6px;overflow-x:auto;font-family:monospace;font-size:13px">${escapeHtml(codeBuf.join("\n"))}</pre>`);
      }
      continue;
    }
    if (inCode) {
      codeBuf.push(line);
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) {
      closeLists();
      continue;
    }

    if (/^---+$/.test(trimmed)) {
      closeLists();
      out.push('<hr style="border:none;border-top:1px solid #e5e7eb;margin:12px 0" />');
      continue;
    }

    const hm = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (hm) {
      closeLists();
      const lvl = hm[1].length;
      const sizes = { 1: "20px", 2: "17px", 3: "15px" };
      out.push(`<h${lvl} style="margin:12px 0 6px;font-size:${sizes[lvl]};color:#111827">${inlineFormat(hm[2])}</h${lvl}>`);
      continue;
    }

    if (trimmed.startsWith("> ")) {
      closeLists();
      out.push(`<blockquote style="margin:8px 0;padding:6px 12px;border-left:3px solid #0f766e;background:#f9fafb;color:#374151">${inlineFormat(trimmed.slice(2))}</blockquote>`);
      continue;
    }

    const ulm = trimmed.match(/^[-*]\s+(.+)$/);
    if (ulm) {
      if (inOl) { out.push("</ol>"); inOl = false; }
      if (!inUl) { out.push('<ul style="margin:6px 0;padding-left:20px">'); inUl = true; }
      out.push(`<li style="margin:2px 0">${inlineFormat(ulm[1])}</li>`);
      continue;
    }

    const olm = trimmed.match(/^\d+\.\s+(.+)$/);
    if (olm) {
      if (inUl) { out.push("</ul>"); inUl = false; }
      if (!inOl) { out.push('<ol style="margin:6px 0;padding-left:20px">'); inOl = true; }
      out.push(`<li style="margin:2px 0">${inlineFormat(olm[1])}</li>`);
      continue;
    }

    closeLists();
    out.push(`<p style="margin:0 0 8px;line-height:1.65">${inlineFormat(line)}</p>`);
  }
  closeLists();
  if (inCode && codeBuf.length) {
    out.push(`<pre style="background:#f3f4f6;padding:10px 12px;border-radius:6px;overflow-x:auto;font-family:monospace;font-size:13px">${escapeHtml(codeBuf.join("\n"))}</pre>`);
  }
  return `<div style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Noto Sans SC',sans-serif;font-size:14px;color:#111827">${out.join("\n")}</div>`;
}

export async function storeAttachmentRecord(db, env, emailId, att, nowMs) {
  const b64 = String(att.data_base64 || "");
  const sizeBytes = Number(att.size_bytes || 0);

  // Case 1: Not stored (too large or empty)
  if (!att.stored || !b64) {
    await db
      .prepare(
        `INSERT INTO email_attachments (email_id, filename, content_type, content_disposition, content_id, size_bytes, is_inline, stored, storage_mode, storage_key, data_base64, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'none', '', '', ?)`
      )
      .bind(emailId, att.filename, att.content_type, att.content_disposition, att.content_id, sizeBytes, att.is_inline, nowMs)
      .run();
    return;
  }

  // Case 2: Optional R2 bucket bound -> use R2 for large attachments (>600KB)
  if (env?.ATTACH_BUCKET && sizeBytes > INLINE_ATT_LIMIT) {
    const key = `att/${emailId}/${nowMs}-${Math.random().toString(36).slice(2, 8)}-${att.filename.slice(0, 40)}`;
    const bytes = decodeBase64ToBytes(b64);
    await env.ATTACH_BUCKET.put(key, bytes, {
      httpMetadata: { contentType: att.content_type || "application/octet-stream" },
    });
    await db
      .prepare(
        `INSERT INTO email_attachments (email_id, filename, content_type, content_disposition, content_id, size_bytes, is_inline, stored, storage_mode, storage_key, data_base64, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'r2', ?, '', ?)`
      )
      .bind(emailId, att.filename, att.content_type, att.content_disposition, att.content_id, sizeBytes, att.is_inline, key, nowMs)
      .run();
    return;
  }

  // Case 3: Small attachment <= 600KB -> single inline D1 row
  if (sizeBytes <= INLINE_ATT_LIMIT) {
    await db
      .prepare(
        `INSERT INTO email_attachments (email_id, filename, content_type, content_disposition, content_id, size_bytes, is_inline, stored, storage_mode, storage_key, data_base64, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'inline', '', ?, ?)`
      )
      .bind(emailId, att.filename, att.content_type, att.content_disposition, att.content_id, sizeBytes, att.is_inline, b64, nowMs)
      .run();
    return;
  }

  // Case 4: Large attachment (600KB .. 12MB) -> chunked D1 storage (450KB raw per chunk, 4-char aligned base64)
  const chunkB64Len = Math.floor((CHUNK_RAW_BYTES * 4) / 3 / 4) * 4; // exact multiple of 4
  const ins = await db
    .prepare(
      `INSERT INTO email_attachments (email_id, filename, content_type, content_disposition, content_id, size_bytes, is_inline, stored, storage_mode, storage_key, data_base64, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'chunked', '', '', ?)`
    )
    .bind(emailId, att.filename, att.content_type, att.content_disposition, att.content_id, sizeBytes, att.is_inline, nowMs)
    .run();
  const attId = Number(ins.meta?.last_row_id || 0);
  if (!attId) return;

  try {
    let idx = 0;
    for (let pos = 0; pos < b64.length; pos += chunkB64Len) {
      const slice = b64.slice(pos, pos + chunkB64Len);
      await db
        .prepare(`INSERT INTO email_attachment_chunks (attachment_id, chunk_index, data_base64) VALUES (?, ?, ?)`)
        .bind(attId, idx, slice)
        .run();
      idx += 1;
    }
  } catch {
    await db.prepare(`DELETE FROM email_attachment_chunks WHERE attachment_id = ?`).bind(attId).run();
    await db.prepare(`UPDATE email_attachments SET stored = 0, storage_mode = 'none' WHERE id = ?`).bind(attId).run();
  }
}

export async function loadAttachmentBase64(db, env, row) {
  if (!row || !row.stored) return "";
  const mode = String(row.storage_mode || "inline");
  if (mode === "r2" && env?.ATTACH_BUCKET && row.storage_key) {
    const obj = await env.ATTACH_BUCKET.get(row.storage_key);
    if (!obj) return "";
    const buf = new Uint8Array(await obj.arrayBuffer());
    return encodeBytesToBase64(buf);
  }
  if (mode === "chunked") {
    const chunks = await db
      .prepare(`SELECT data_base64 FROM email_attachment_chunks WHERE attachment_id = ? ORDER BY chunk_index ASC`)
      .bind(row.id)
      .all();
    return (chunks.results || []).map((c) => c.data_base64 || "").join("");
  }
  return String(row.data_base64 || "");
}

export async function loadAttachmentBytes(db, env, row) {
  if (!row || !row.stored) return null;
  const mode = String(row.storage_mode || "inline");
  if (mode === "r2" && env?.ATTACH_BUCKET && row.storage_key) {
    const obj = await env.ATTACH_BUCKET.get(row.storage_key);
    if (!obj) return null;
    return new Uint8Array(await obj.arrayBuffer());
  }
  const b64 = await loadAttachmentBase64(db, env, row);
  if (!b64) return null;
  return decodeBase64ToBytes(b64);
}

export async function deleteAttachmentsForEmailIds(db, env, emailIds) {
  if (!emailIds || !emailIds.length) return;
  const ph = emailIds.map(() => "?").join(",");
  const rows = await db
    .prepare(`SELECT id, storage_mode, storage_key FROM email_attachments WHERE email_id IN (${ph})`)
    .bind(...emailIds)
    .all();
  const attIds = [];
  for (const r of rows.results || []) {
    attIds.push(r.id);
    if (r.storage_mode === "r2" && r.storage_key && env?.ATTACH_BUCKET) {
      try { await env.ATTACH_BUCKET.delete(r.storage_key); } catch {}
    }
  }
  if (attIds.length) {
    const aph = attIds.map(() => "?").join(",");
    await db.prepare(`DELETE FROM email_attachment_chunks WHERE attachment_id IN (${aph})`).bind(...attIds).run();
  }
  await db.prepare(`DELETE FROM email_attachments WHERE email_id IN (${ph})`).bind(...emailIds).run();
}

export function matchPattern(haystack, pattern) {
  const h = String(haystack || "").toLowerCase();
  const p = String(pattern || "").trim().toLowerCase();
  if (!p) return false;
  if (!p.includes("*")) return h.includes(p);
  const escaped = p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  try {
    return new RegExp(escaped, "i").test(h);
  } catch {
    return h.includes(p.replace(/\*/g, ""));
  }
}

export function matchMailRule(rule, mail) {
  if (!rule || !rule.enabled) return false;
  const field = String(rule.match_field || "any").toLowerCase();
  const pat = String(rule.match_value || "").trim();
  if (!pat) return false;
  if (field === "sender") return matchPattern(mail.sender, pat);
  if (field === "recipient") return matchPattern(mail.recipient, pat);
  if (field === "subject") return matchPattern(`${mail.subject || ""} ${mail.subject_zh || ""}`, pat);
  return matchPattern(`${mail.sender || ""} ${mail.recipient || ""} ${mail.subject || ""} ${mail.text_body || ""}`, pat);
}

const DEFAULT_SETTINGS = {
  default_from_prefix: "dev",
  default_from_name: "",
  signature: "",
  undo_send_seconds: "5",
  notify_tg_enabled: "0",
  notify_tg_bot_token: "",
  notify_tg_chat_id: "",
  notify_webhook_enabled: "0",
  notify_webhook_url: "",
};

export async function loadSettingsMap(db) {
  const res = await db.prepare(`SELECT key, value FROM mail_settings`).all();
  const out = { ...DEFAULT_SETTINGS };
  for (const r of res.results || []) {
    if (r && r.key) out[r.key] = String(r.value ?? "");
  }
  return out;
}

export function sanitizeSettingsForClient(map) {
  return {
    default_from_prefix: map.default_from_prefix || "dev",
    default_from_name: map.default_from_name || "",
    signature: map.signature || "",
    undo_send_seconds: Math.min(Math.max(Number(map.undo_send_seconds ?? 5), 0), 30),
    notify_tg_enabled: map.notify_tg_enabled === "1",
    has_tg_token: Boolean(map.notify_tg_bot_token && map.notify_tg_bot_token.trim()),
    notify_tg_chat_id: map.notify_tg_chat_id || "",
    notify_webhook_enabled: map.notify_webhook_enabled === "1",
    has_webhook_url: Boolean(map.notify_webhook_url && map.notify_webhook_url.trim()),
    webhook_url_preview: map.notify_webhook_url ? map.notify_webhook_url.replace(/(https?:\/\/[^/]+).*/, "$1/...") : "",
  };
}

export async function saveSettingsMap(db, updates) {
  const now = Date.now();
  const allowed = Object.keys(DEFAULT_SETTINGS);
  for (const k of allowed) {
    if (!(k in updates) || updates[k] === undefined) continue;
    let v = updates[k];
    if (typeof v === "boolean") v = v ? "1" : "0";
    v = String(v ?? "");
    // Keep existing secret if client submits empty placeholder unless explicit clear flag
    if ((k === "notify_tg_bot_token" || k === "notify_webhook_url") && v === "__KEEP__") continue;
    await db
      .prepare(`INSERT INTO mail_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
      .bind(k, v.slice(0, 4000), now)
      .run();
  }
}

/**
 * Auto-detect popular notification webhook platforms from the destination URL.
 * @param {string} rawUrl
 * @returns {"feishu" | "dingtalk" | "wecom" | "discord" | "bark" | "ntfy" | "slack" | "generic"}
 */
export function detectWebhookPlatform(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || "").trim());
  } catch {
    return "generic";
  }
  const host = u.hostname.toLowerCase();
  const pathname = u.pathname.toLowerCase();
  if (host === "open.feishu.cn" || host.endsWith(".feishu.cn") || host === "open.larksuite.com" || host.endsWith(".larksuite.com")) {
    return "feishu";
  }
  if (host === "oapi.dingtalk.com" || host.endsWith(".dingtalk.com")) {
    return "dingtalk";
  }
  if (host === "qyapi.weixin.qq.com" && pathname.includes("/webhook/")) {
    return "wecom";
  }
  if ((host === "discord.com" || host === "discordapp.com" || host.endsWith(".discord.com")) && pathname.includes("/api/webhooks/")) {
    return "discord";
  }
  if (host === "hooks.slack.com") {
    return "slack";
  }
  if (host === "api.day.app" || host.endsWith(".day.app") || /(^|\.)bark\./i.test(host)) {
    return "bark";
  }
  if (host === "ntfy.sh" || host.endsWith(".ntfy.sh") || host.startsWith("ntfy.")) {
    return "ntfy";
  }
  return "generic";
}

/**
 * Build a platform-compatible webhook POST payload & headers from a target URL.
 * @param {string} rawUrl
 * @param {Record<string, any>} mail
 * @param {{ title: string, text: string }} msg
 */
export function buildWebhookRequest(rawUrl, mail, { title, text }) {
  const url = String(rawUrl || "").trim();
  const platform = detectWebhookPlatform(url);
  /** @type {Record<string, string>} */
  const headers = { "Content-Type": "application/json", "User-Agent": "edgepost/1.0" };

  if (platform === "feishu") {
    return {
      url,
      platform,
      headers,
      body: JSON.stringify({ msg_type: "text", content: { text } }),
    };
  }
  if (platform === "dingtalk" || platform === "wecom") {
    return {
      url,
      platform,
      headers,
      body: JSON.stringify({ msgtype: "text", text: { content: text } }),
    };
  }
  if (platform === "discord") {
    return {
      url,
      platform,
      headers,
      body: JSON.stringify({ content: text.slice(0, 1990) }),
    };
  }
  if (platform === "slack") {
    return {
      url,
      platform,
      headers,
      body: JSON.stringify({ text }),
    };
  }
  if (platform === "bark") {
    /** @type {Record<string, string>} */
    const barkPayload = {
      title: String(title || "EdgePost").slice(0, 120),
      body: text.slice(0, 1500),
      group: "EdgePost",
    };
    if (mail.primary_link) barkPayload.url = String(mail.primary_link);
    if (mail.otp_code) {
      barkPayload.copy = String(mail.otp_code);
      barkPayload.autoCopy = "1";
    }
    return { url, platform, headers, body: JSON.stringify(barkPayload) };
  }
  if (platform === "ntfy") {
    const safeOtp = String(mail.otp_code || "").replace(/[^\x20-\x7e]/g, "");
    /** @type {Record<string, string>} */
    const ntfyHeaders = {
      "Content-Type": "text/plain; charset=utf-8",
      "User-Agent": "edgepost/1.0",
      Title: safeOtp ? `EdgePost OTP: ${safeOtp}` : "EdgePost New Mail",
      Tags: "envelope",
    };
    if (mail.primary_link && /^https?:\/\/[\x21-\x7e]+$/.test(String(mail.primary_link))) {
      ntfyHeaders.Click = String(mail.primary_link);
    }
    return { url, platform, headers: ntfyHeaders, body: text };
  }

  return {
    url,
    platform: "generic",
    headers,
    body: JSON.stringify({
      event: "mail.received",
      text,
      title,
      ...mail,
    }),
  };
}

export async function dispatchNotifications(settings, mail) {
  const results = [];
  const subjShow = mail.subject_zh && mail.subject_zh !== mail.subject
    ? `${mail.subject_zh}\n(${mail.subject})`
    : (mail.subject || "(无主题)");
  const title = `新邮件: ${mail.subject_zh || mail.subject || "(无主题)"}`;
  const lines = [
    `📩 新邮件 · ${mail.recipient}`,
    `发件：${mail.sender}`,
    `主题：${subjShow}`,
    mail.otp_code ? `🔑 验证码：${mail.otp_code}` : "",
    mail.primary_link ? `🔗 快捷链接：${mail.primary_link}` : "",
    mail.attachment_count > 0 ? `📎 附件：${mail.attachment_count} 个` : "",
  ].filter(Boolean);
  const textMsg = lines.join("\n").slice(0, 3500);

  if (settings.notify_tg_enabled === "1" && settings.notify_tg_bot_token && settings.notify_tg_chat_id) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${settings.notify_tg_bot_token.trim()}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: settings.notify_tg_chat_id.trim(),
          text: textMsg,
          disable_web_page_preview: true,
        }),
      });
      results.push({ channel: "telegram", ok: r.ok, status: r.status });
    } catch (err) {
      results.push({ channel: "telegram", ok: false, error: String(err?.message || err) });
    }
  }

  if (settings.notify_webhook_enabled === "1" && settings.notify_webhook_url) {
    const req = buildWebhookRequest(settings.notify_webhook_url, mail, { title, text: textMsg });
    try {
      const r = await fetch(req.url, {
        method: "POST",
        headers: req.headers,
        body: req.body,
      });
      let ok = r.ok;
      let apiErr = "";
      if (ok && (req.platform === "feishu" || req.platform === "dingtalk" || req.platform === "wecom")) {
        try {
          const rawBody = await r.text();
          if (rawBody) {
            const parsed = JSON.parse(rawBody);
            if (req.platform === "feishu" && typeof parsed?.code === "number" && parsed.code !== 0) {
              ok = false;
              apiErr = String(parsed.msg || `code ${parsed.code}`);
            } else if ((req.platform === "dingtalk" || req.platform === "wecom") && typeof parsed?.errcode === "number" && parsed.errcode !== 0) {
              ok = false;
              apiErr = String(parsed.errmsg || `errcode ${parsed.errcode}`);
            }
          }
        } catch {
          // Non-JSON 2xx response is treated as accepted
        }
      }
      results.push({
        channel: "webhook",
        platform: req.platform,
        ok,
        status: r.status,
        ...(apiErr ? { error: apiErr } : {}),
      });
    } catch (err) {
      results.push({ channel: "webhook", platform: req.platform, ok: false, error: String(err?.message || err) });
    }
  }
  return results;
}
