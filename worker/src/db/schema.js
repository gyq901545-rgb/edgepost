/**
 * Idempotent D1 database schema bootstrap & additive migrations.
 * Uses a WeakSet per D1 handle so repeated requests in the same Worker isolate
 * skip DDL while isolated test databases always initialize cleanly.
 */

/** @type {WeakSet<object>} */
const _readyDbs = new WeakSet();

/**
 * Ensure all EdgePost mailbox tables, columns, and indexes exist in D1.
 * @param {import("../types.js").D1Database} db
 * @returns {Promise<void>}
 */
export async function ensureSchema(db) {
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
    try {
      await db.prepare(alterSql).run();
    } catch {}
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
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_att_chunks_aid ON email_attachment_chunks(attachment_id, chunk_index)`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_inbound_folder_time ON inbound_emails(folder, received_at DESC)`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_inbound_starred ON inbound_emails(is_starred, received_at DESC)`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_inbound_recipient_time ON inbound_emails(recipient, received_at DESC)`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_inbound_is_read ON inbound_emails(is_read, received_at DESC)`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_inbound_thread_key ON inbound_emails(thread_key, received_at DESC)`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_attachments_email_id ON email_attachments(email_id)`).run();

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
    .prepare(
      `CREATE TABLE IF NOT EXISTS mailbox_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL DEFAULT 0
      )`
    )
    .run();
  await db.prepare(`INSERT OR IGNORE INTO mailbox_state (id, version, updated_at) VALUES (1, 1, 0)`).run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS send_idempotency (
        idem_key TEXT PRIMARY KEY,
        token_id INTEGER NOT NULL DEFAULT 0,
        payload_hash TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        response_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`
    )
    .run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_send_idem_time ON send_idempotency(created_at)`).run();

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS login_attempts (
        ip TEXT NOT NULL,
        minute INTEGER NOT NULL,
        failures INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (ip, minute)
      )`
    )
    .run();

  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_sent_time ON sent_emails(sent_at DESC)`).run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_sent_thread_key ON sent_emails(thread_key, sent_at DESC)`).run();

  _readyDbs.add(db);
}

/**
 * Read the monotonic mailbox state version (single primary-key row lookup).
 * @param {import("../types.js").D1Database} db
 * @returns {Promise<number>}
 */
export async function getMailboxVersion(db) {
  try {
    const row = await db.prepare(`SELECT version FROM mailbox_state WHERE id = 1`).first();
    const v = Number(row?.version || 1);
    return Number.isFinite(v) && v >= 1 ? v : 1;
  } catch {
    return 1;
  }
}

/**
 * Atomically increment the mailbox state version so conditional `/inbox`
 * polls (`If-None-Match`) invalidate cleanly on the next refresh tick.
 * @param {import("../types.js").D1Database} db
 * @returns {Promise<void>}
 */
export async function bumpMailboxVersion(db) {
  try {
    await db
      .prepare(
        `INSERT INTO mailbox_state (id, version, updated_at) VALUES (1, 2, ?)
         ON CONFLICT(id) DO UPDATE SET version = version + 1, updated_at = excluded.updated_at`
      )
      .bind(Date.now())
      .run();
  } catch {
    // Non-fatal in minimal test mocks without mailbox_state
  }
}
