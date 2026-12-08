import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/src/index.js";
import { storeAttachmentRecord, loadAttachmentBytes, deleteAttachmentsForEmailIds } from "../worker/src/helpers.js";
import { createMockD1, createMockR2, seedInboundEmail } from "./_helpers.mjs";

async function initSchema(db) {
  await worker.fetch(
    new Request("https://mail.example.com/inbox", { headers: { Authorization: "Bearer tok" } }),
    { MAIL_DB: db, MAIL_DOMAIN: "example.com", MAIL_API_TOKEN: "tok" }
  );
}

test("attachments store inline (<=600KB), in R2 (>600KB when bound), and chunked D1 fallback (without R2)", async () => {
  const db = createMockD1();
  await initSchema(db);
  const emailId = await seedInboundEmail(db, { recipient: "alice@example.com" });

  // 1. Small inline attachment
  const smallBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const smallB64 = Buffer.from(smallBytes).toString("base64");
  await storeAttachmentRecord(
    db,
    {},
    emailId,
    { filename: "small.bin", content_type: "application/octet-stream", content_disposition: "attachment", content_id: "", size_bytes: smallBytes.length, is_inline: 0, stored: 1, data_base64: smallB64 },
    Date.now()
  );

  // 2. Large attachment (~700KB) WITH R2
  const r2 = createMockR2();
  const largeBytes = new Uint8Array(700 * 1024);
  for (let i = 0; i < largeBytes.length; i++) largeBytes[i] = i % 251;
  const largeB64 = Buffer.from(largeBytes).toString("base64");
  await storeAttachmentRecord(
    db,
    { ATTACH_BUCKET: r2 },
    emailId,
    { filename: "big-r2.pdf", content_type: "application/pdf", content_disposition: "attachment", content_id: "", size_bytes: largeBytes.length, is_inline: 0, stored: 1, data_base64: largeB64 },
    Date.now()
  );
  assert.equal(r2.keys().length, 1);

  // 3. Large attachment (~700KB) WITHOUT R2 -> chunked D1 fallback
  await storeAttachmentRecord(
    db,
    {},
    emailId,
    { filename: "big-d1.pdf", content_type: "application/pdf", content_disposition: "attachment", content_id: "", size_bytes: largeBytes.length, is_inline: 0, stored: 1, data_base64: largeB64 },
    Date.now()
  );

  const rows = (await db.prepare(`SELECT * FROM email_attachments WHERE email_id = ? ORDER BY id ASC`).bind(emailId).all()).results;
  assert.equal(rows.length, 3);
  assert.equal(rows[0].storage_mode, "inline");
  assert.equal(rows[1].storage_mode, "r2");
  assert.equal(rows[2].storage_mode, "chunked");

  // Verify byte-for-byte roundtrip for all 3 modes
  assert.deepEqual(await loadAttachmentBytes(db, { ATTACH_BUCKET: r2 }, rows[0]), smallBytes);
  assert.deepEqual(await loadAttachmentBytes(db, { ATTACH_BUCKET: r2 }, rows[1]), largeBytes);
  assert.deepEqual(await loadAttachmentBytes(db, {}, rows[2]), largeBytes);

  // Verify chunks table populated for D1 fallback
  const chunkCnt = await db.prepare(`SELECT COUNT(*) AS cnt FROM email_attachment_chunks WHERE attachment_id = ?`).bind(rows[2].id).first();
  assert.ok(chunkCnt.cnt >= 2);

  // Delete cleans D1 rows, D1 chunks, AND R2 objects
  await deleteAttachmentsForEmailIds(db, { ATTACH_BUCKET: r2 }, [emailId]);
  assert.equal(r2.keys().length, 0);
  const leftAtts = await db.prepare(`SELECT COUNT(*) AS cnt FROM email_attachments`).first();
  const leftChunks = await db.prepare(`SELECT COUNT(*) AS cnt FROM email_attachment_chunks`).first();
  assert.equal(leftAtts.cnt, 0);
  assert.equal(leftChunks.cnt, 0);
  db.close();
});
