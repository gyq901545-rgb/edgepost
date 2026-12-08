/**
 * Lightweight zero-dependency D1 (real SQLite via node:sqlite) & R2 mocks
 * for running true integration tests against worker/src/index.js.
 */
import { DatabaseSync } from "node:sqlite";

export function createMockD1() {
  const sqlite = new DatabaseSync(":memory:");

  function makeStmt(sql, params = []) {
    return {
      bind(...args) {
        return makeStmt(sql, args);
      },
      async all() {
        const stmt = sqlite.prepare(sql);
        const results = stmt.all(...params);
        return { success: true, results };
      },
      async first(col) {
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...params);
        if (!row) return null;
        return col ? row[col] : row;
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...params);
        return {
          success: true,
          meta: {
            changes: Number(info.changes || 0),
            last_row_id: Number(info.lastInsertRowid || 0),
          },
        };
      },
      _sql: sql,
      _execSync() {
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...params);
        return {
          success: true,
          meta: {
            changes: Number(info.changes || 0),
            last_row_id: Number(info.lastInsertRowid || 0),
          },
        };
      },
    };
  }

  return {
    prepare(sql) {
      return makeStmt(sql);
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) {
        if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(String(s._sql || ""))) {
          out.push(await s.all());
        } else {
          out.push(await s.run());
        }
      }
      return out;
    },
    close() {
      sqlite.close();
    },
  };
}

export function createMockR2() {
  const store = new Map();
  return {
    async put(key, value, opts = {}) {
      const bytes = value instanceof Uint8Array ? new Uint8Array(value) : new TextEncoder().encode(String(value));
      store.set(key, { bytes, opts });
    },
    async get(key) {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        async arrayBuffer() {
          return entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength);
        },
        httpMetadata: entry.opts?.httpMetadata || {},
      };
    },
    async delete(key) {
      store.delete(key);
    },
    keys() {
      return [...store.keys()];
    },
  };
}

export async function seedInboundEmail(db, overrides = {}) {
  const now = overrides.received_at || Date.now();
  const res = await db
    .prepare(
      `INSERT INTO inbound_emails (
        recipient, sender, subject, text_body, html_body, otp_code, links_json,
        is_read, is_starred, folder, labels_json, attachment_count, received_at, message_id, thread_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      overrides.recipient || "bot@example.com",
      overrides.sender || "noreply@service.test",
      overrides.subject || "Verify your account",
      overrides.text_body || "Your code is 482913",
      overrides.html_body || "",
      overrides.otp_code ?? "482913",
      overrides.links_json ?? JSON.stringify([{ label: "Verify Email", url: "https://service.test/verify?t=1", is_action: true }]),
      overrides.is_read ?? 0,
      overrides.is_starred ?? 0,
      overrides.folder || "inbox",
      overrides.labels_json || "[]",
      overrides.attachment_count ?? 0,
      now,
      overrides.message_id || `<msg-${Math.random().toString(36).slice(2)}@service.test>`,
      overrides.thread_key || "subj:verify your account"
    )
    .run();
  return Number(res.meta.last_row_id);
}
