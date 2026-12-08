/**
 * Shared D1 query & row-enrichment helpers for inbound messages, attachments, and threads.
 */
import {
  MAX_INLINE_CID_EMBED_BYTES,
  computeThreadKey,
  extractEmailAddress,
  extractMessageIds,
  normalizeThreadSubject,
  parseLinksJson,
} from "./mime.js";
import { needsTranslation } from "./translate.js";

/**
 * Safely parse a JSON object string with a fallback value.
 * @param {string | null | undefined} raw
 * @param {any} [fallback=null]
 */
export function parseJsonObj(raw, fallback = null) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * Normalize an `inbound_emails` row for API responses.
 * @param {Record<string, any> | null} row
 */
export function enrichRow(row) {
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

/**
 * Fetch attachment metadata and small inline `cid:` data URLs for a single email.
 * @param {import("../types.js").D1Database} db
 * @param {number} emailId
 */
export async function fetchEmailAttachmentsPayload(db, emailId) {
  const res = await db
    .prepare(
      `SELECT id, email_id, filename, content_type, content_disposition, content_id, size_bytes, is_inline, stored, data_base64
       FROM email_attachments WHERE email_id = ? ORDER BY id ASC`
    )
    .bind(emailId)
    .all();
  const rows = res.results || [];
  const attachments = [];
  /** @type {Record<string, string>} */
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

/**
 * Assemble a chronological conversation timeline (inbound + sent) for a message row.
 * @param {import("../types.js").D1Database} db
 * @param {Record<string, any>} row
 */
export async function fetchThreadMessages(db, row) {
  try {
    const normSubj = normalizeThreadSubject(row.subject || "");
    const tKey = row.thread_key || computeThreadKey(row.subject, row.message_id, row.in_reply_to, row.references_hdr);
    const selfMids = new Set(
      [
        ...extractMessageIds(row.message_id),
        ...extractMessageIds(row.in_reply_to),
        ...extractMessageIds(row.references_hdr),
      ].map((x) => x.toLowerCase())
    );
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

    /**
     * @param {string[]} itemMids
     * @param {string} itemThreadKey
     * @param {string} itemSubj
     * @param {boolean} sameCounterparty
     */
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
