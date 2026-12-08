/**
 * Scheduled maintenance tasks executed by Cloudflare Workers Cron Triggers (`scheduled()`).
 *
 * Responsibilities:
 *   1. Permanently purge trash emails older than `TRASH_RETENTION_DAYS` (default 30d),
 *      cascading attachment deletion across D1 chunks and R2 objects.
 *   2. Permanently purge spam emails older than `SPAM_RETENTION_DAYS` (default 30d)
 *      with cascading attachment cleanup.
 *   3. Prune stale per-minute `agent_usage` rate-limit buckets.
 *   4. Sweep any orphaned `email_attachment_chunks` rows whose parent attachment was deleted.
 *   5. Report count of expired (non-revoked) agent tokens for operational visibility.
 */
import { bumpMailboxVersion, ensureSchema } from "./schema.js";
import { ensureAgentSchema } from "../agent/tokens.js";
import { deleteAttachmentsForEmailIds } from "../helpers.js";

const DAY_MS = 86400 * 1000;

/**
 * Run all scheduled maintenance chores.
 * @param {import("../types.js").EdgePostEnv} env
 * @param {import("../types.js").EdgePostConfig} cfg
 * @param {number} [nowMs=Date.now()]
 * @returns {Promise<import("../types.js").MaintenanceSummary>}
 */
export async function runScheduledMaintenance(env, cfg, nowMs = Date.now()) {
  const db = env.MAIL_DB;
  await ensureSchema(db);
  await ensureAgentSchema(db);

  let purgedTrash = 0;
  let purgedSpam = 0;

  const trashDays = Number(cfg.retention?.trashDays ?? 30);
  if (Number.isFinite(trashDays) && trashDays > 0) {
    const trashCutoff = nowMs - trashDays * DAY_MS;
    const oldTrash = await db
      .prepare(
        `SELECT id FROM inbound_emails
         WHERE folder = 'trash'
           AND ((trashed_at > 0 AND trashed_at < ?) OR (trashed_at = 0 AND received_at < ?))
         LIMIT 500`
      )
      .bind(trashCutoff, trashCutoff)
      .all();
    const ids = (oldTrash.results || []).map((r) => Number(r.id)).filter((id) => id > 0);
    if (ids.length) {
      await deleteAttachmentsForEmailIds(db, env, ids);
      const ph = ids.map(() => "?").join(",");
      const del = await db.prepare(`DELETE FROM inbound_emails WHERE id IN (${ph})`).bind(...ids).run();
      purgedTrash = Number(del.meta?.changes || 0);
    }
  }

  const spamDays = Number(cfg.retention?.spamDays ?? 30);
  if (Number.isFinite(spamDays) && spamDays > 0) {
    const spamCutoff = nowMs - spamDays * DAY_MS;
    const oldSpam = await db
      .prepare(`SELECT id FROM inbound_emails WHERE folder = 'spam' AND received_at < ? LIMIT 500`)
      .bind(spamCutoff)
      .all();
    const ids = (oldSpam.results || []).map((r) => Number(r.id)).filter((id) => id > 0);
    if (ids.length) {
      await deleteAttachmentsForEmailIds(db, env, ids);
      const ph = ids.map(() => "?").join(",");
      const del = await db.prepare(`DELETE FROM inbound_emails WHERE id IN (${ph})`).bind(...ids).run();
      purgedSpam = Number(del.meta?.changes || 0);
    }
  }

  if (purgedTrash > 0 || purgedSpam > 0) {
    await bumpMailboxVersion(db);
  }

  const usageWindowMin = Math.max(10, Number(cfg.retention?.usageWindowMinutes ?? 60));
  const cutoffMinute = Math.floor(nowMs / 60000) - usageWindowMin;
  const usageDel = await db.prepare(`DELETE FROM agent_usage WHERE minute < ?`).bind(cutoffMinute).run();
  const cleanedUsageRows = Number(usageDel.meta?.changes || 0);

  const loginDel = await db.prepare(`DELETE FROM login_attempts WHERE minute < ?`).bind(cutoffMinute).run();
  const cleanedLoginAttemptRows = Number(loginDel.meta?.changes || 0);

  const orphanDel = await db
    .prepare(`DELETE FROM email_attachment_chunks WHERE attachment_id NOT IN (SELECT id FROM email_attachments)`)
    .run();
  const cleanedOrphanChunks = Number(orphanDel.meta?.changes || 0);

  const idemCutoff = nowMs - DAY_MS;
  const idemDel = await db.prepare(`DELETE FROM send_idempotency WHERE created_at < ?`).bind(idemCutoff).run();
  const cleanedIdempotencyRows = Number(idemDel.meta?.changes || 0);

  const expRow = await db
    .prepare(`SELECT COUNT(*) AS cnt FROM agent_tokens WHERE expires_at > 0 AND expires_at <= ? AND revoked_at = 0`)
    .bind(nowMs)
    .first();
  const expiredTokens = Number(expRow?.cnt || 0);

  return {
    ok: true,
    ran_at: nowMs,
    purged_trash: purgedTrash,
    purged_spam: purgedSpam,
    cleaned_usage_rows: cleanedUsageRows,
    cleaned_login_attempt_rows: cleanedLoginAttemptRows,
    cleaned_orphan_chunks: cleanedOrphanChunks,
    cleaned_idempotency_rows: cleanedIdempotencyRows,
    expired_tokens: expiredTokens,
  };
}
