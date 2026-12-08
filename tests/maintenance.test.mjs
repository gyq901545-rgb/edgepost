import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/src/index.js";
import { ensureSchema } from "../worker/src/db/schema.js";
import { createToken, ensureAgentSchema } from "../worker/src/agent/tokens.js";
import { storeAttachmentRecord } from "../worker/src/helpers.js";
import { createMockD1, createMockR2, seedInboundEmail } from "./_helpers.mjs";

const DAY_MS = 86400 * 1000;

test("scheduled() purges expired trash/spam with R2 + D1 attachment cascade and cleans stale usage", async () => {
  const db = createMockD1();
  const r2 = createMockR2();
  const now = Date.now();
  const env = {
    MAIL_DB: db,
    ATTACH_BUCKET: r2,
    MAIL_DOMAIN: "example.com",
    TRASH_RETENTION_DAYS: "30",
    SPAM_RETENTION_DAYS: "14",
  };

  await ensureSchema(db);
  await ensureAgentSchema(db);

  // 1. Old trashed email (35 days ago) with >600KB R2 attachment -> MUST be purged
  const oldTrashId = await seedInboundEmail(db, {
    recipient: "a@example.com",
    folder: "trash",
    received_at: now - 40 * DAY_MS,
  });
  await db.prepare(`UPDATE inbound_emails SET trashed_at = ? WHERE id = ?`).bind(now - 35 * DAY_MS, oldTrashId).run();
  const bigBuf = Buffer.alloc(650 * 1024, 0x41);
  await storeAttachmentRecord(
    db,
    env,
    oldTrashId,
    {
      filename: "old.pdf",
      content_type: "application/pdf",
      content_disposition: "attachment",
      content_id: "",
      size_bytes: bigBuf.length,
      is_inline: 0,
      stored: 1,
      data_base64: bigBuf.toString("base64"),
    },
    now - 40 * DAY_MS
  );
  assert.equal(r2.keys().length, 1);

  // 2. Recent trashed email (5 days ago) -> MUST survive
  const recentTrashId = await seedInboundEmail(db, {
    recipient: "b@example.com",
    folder: "trash",
    received_at: now - 50 * DAY_MS,
  });
  await db.prepare(`UPDATE inbound_emails SET trashed_at = ? WHERE id = ?`).bind(now - 5 * DAY_MS, recentTrashId).run();

  // 3. Old spam (20 days ago, retention 14d) -> MUST be purged
  const oldSpamId = await seedInboundEmail(db, {
    recipient: "c@example.com",
    folder: "spam",
    received_at: now - 20 * DAY_MS,
  });

  // 4. Old inbox email (90 days ago) -> MUST survive
  const oldInboxId = await seedInboundEmail(db, {
    recipient: "d@example.com",
    folder: "inbox",
    received_at: now - 90 * DAY_MS,
  });

  // 5. Orphaned attachment chunk + stale agent_usage + expired token
  await db
    .prepare(`INSERT INTO email_attachment_chunks (attachment_id, chunk_index, data_base64) VALUES (999999, 0, 'AAAA')`)
    .run();
  const tok = await createToken(db, { name: "old-bot", prefixes: ["bot"], expiresAt: now + 5000 });
  await db.prepare(`UPDATE agent_tokens SET expires_at = ? WHERE key_id = ?`).bind(now - 1000, tok.keyId).run();
  const staleMinute = Math.floor(now / 60000) - 120;
  await db.prepare(`INSERT INTO agent_usage (token_id, minute, count) VALUES (1, ?, 5)`).bind(staleMinute).run();

  // Trigger Worker scheduled() handler directly
  const summary = await worker.scheduled({ cron: "0 3 * * *", scheduledTime: now }, env);
  assert.equal(summary.ok, true);
  assert.equal(summary.purged_trash, 1);
  assert.equal(summary.purged_spam, 1);
  assert.equal(summary.cleaned_usage_rows, 1);
  assert.equal(summary.cleaned_orphan_chunks, 1);
  assert.equal(summary.expired_tokens, 1);

  // Verify surviving vs deleted rows and R2 cascade
  const remaining = await db.prepare(`SELECT id FROM inbound_emails ORDER BY id ASC`).all();
  assert.deepEqual(
    remaining.results.map((r) => r.id),
    [recentTrashId, oldInboxId]
  );
  assert.equal(r2.keys().length, 0, "R2 object for purged trash email should be deleted");
  const attCount = await db.prepare(`SELECT COUNT(*) AS cnt FROM email_attachments WHERE email_id = ?`).bind(oldTrashId).first();
  assert.equal(attCount.cnt, 0);
  const spamCheck = await db.prepare(`SELECT id FROM inbound_emails WHERE id = ?`).bind(oldSpamId).first();
  assert.equal(spamCheck, null);

  db.close();
});

test("scheduled() respects TRASH_RETENTION_DAYS=0 to disable auto-purge", async () => {
  const db = createMockD1();
  const now = Date.now();
  const env = {
    MAIL_DB: db,
    MAIL_DOMAIN: "example.com",
    TRASH_RETENTION_DAYS: "0",
    SPAM_RETENTION_DAYS: "0",
  };
  await ensureSchema(db);
  await seedInboundEmail(db, { folder: "trash", received_at: now - 365 * DAY_MS });
  await seedInboundEmail(db, { folder: "spam", received_at: now - 365 * DAY_MS });

  const summary = await worker.scheduled({ scheduledTime: now }, env);
  assert.equal(summary.purged_trash, 0);
  assert.equal(summary.purged_spam, 0);
  const total = await db.prepare(`SELECT COUNT(*) AS cnt FROM inbound_emails`).first();
  assert.equal(total.cnt, 2);
  db.close();
});
