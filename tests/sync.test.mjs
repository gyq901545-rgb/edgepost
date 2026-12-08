import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/src/index.js";
import { createMockD1 } from "./_helpers.mjs";

const BASE_ENV = {
  MAIL_DOMAIN: "example.com",
  MAIL_API_TOKEN: "admin-tok",
  ENABLE_TRANSLATE: "0",
};

function authReq(path, init = {}) {
  const headers = new Headers(init.headers || {});
  headers.set("Authorization", "Bearer admin-tok");
  return new Request(`https://mail.example.com${path}`, { ...init, headers });
}

test("GET /inbox returns ETag + 304 Not Modified and invalidates on inbound mail and mutations", async () => {
  const db = createMockD1();
  const env = { ...BASE_ENV, MAIL_DB: db };

  // 1. Initial fetch -> 200 with ETag & state_version 1
  const r1 = await worker.fetch(authReq("/inbox?folder=inbox&limit=30&offset=0"), env);
  assert.equal(r1.status, 200);
  const etag1 = r1.headers.get("ETag");
  assert.ok(etag1 && etag1.startsWith('"m1-'), `expected m1 ETag, got ${etag1}`);
  assert.equal(r1.headers.get("X-Mailbox-State"), "1");
  assert.equal(r1.headers.get("Cache-Control"), "no-cache, private");
  const j1 = await r1.json();
  assert.equal(j1.state_version, 1);
  assert.equal(j1.items.length, 0);

  // 2. Conditional poll with matching ETag -> 304 Not Modified (empty body)
  const r2 = await worker.fetch(
    authReq("/inbox?folder=inbox&limit=30&offset=0", { headers: { "If-None-Match": etag1 } }),
    env
  );
  assert.equal(r2.status, 304);
  assert.equal(r2.headers.get("ETag"), etag1);
  assert.equal(await r2.text(), "");

  // 3. Weak ETag match also yields 304
  const rWeak = await worker.fetch(
    authReq("/inbox?folder=inbox&limit=30&offset=0", { headers: { "If-None-Match": `W/${etag1}` } }),
    env
  );
  assert.equal(rWeak.status, 304);

  // 4. Different query parameters with previous ETag must NOT return 304
  const rStarred = await worker.fetch(
    authReq("/inbox?folder=starred&limit=30&offset=0", { headers: { "If-None-Match": etag1 } }),
    env
  );
  assert.equal(rStarred.status, 200);
  assert.notEqual(rStarred.headers.get("ETag"), etag1);

  // 5. Inbound email via worker.email() bumps mailbox_state -> old ETag gets 200
  const rawMime = [
    "From: auth@service.test",
    "To: bot@example.com",
    "Subject: Login code 654321",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Your code is 654321",
  ].join("\r\n");
  await worker.email(
    {
      from: "auth@service.test",
      to: "bot@example.com",
      headers: new Headers({ subject: "Login code 654321" }),
      raw: rawMime,
      async forward() {},
    },
    env
  );

  const r3 = await worker.fetch(
    authReq("/inbox?folder=inbox&limit=30&offset=0", { headers: { "If-None-Match": etag1 } }),
    env
  );
  assert.equal(r3.status, 200);
  const etag2 = r3.headers.get("ETag");
  assert.notEqual(etag2, etag1);
  const j3 = await r3.json();
  assert.equal(j3.state_version, 2);
  assert.equal(j3.items.length, 1);
  const msgId = j3.items[0].id;

  // Subsequent poll with new ETag -> 304
  const r3Cached = await worker.fetch(
    authReq("/inbox?folder=inbox&limit=30&offset=0", { headers: { "If-None-Match": etag2 } }),
    env
  );
  assert.equal(r3Cached.status, 304);

  // 6. Star mutation invalidates ETag
  await worker.fetch(
    authReq("/messages/star", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: [msgId], is_starred: true }),
    }),
    env
  );
  const r4 = await worker.fetch(
    authReq("/inbox?folder=inbox&limit=30&offset=0", { headers: { "If-None-Match": etag2 } }),
    env
  );
  assert.equal(r4.status, 200);
  const etag3 = r4.headers.get("ETag");
  assert.notEqual(etag3, etag2);

  // 7. Opening unread message auto-marks read and invalidates ETag
  await worker.fetch(authReq(`/message/${msgId}`), env);
  const r5 = await worker.fetch(
    authReq("/inbox?folder=inbox&limit=30&offset=0", { headers: { "If-None-Match": etag3 } }),
    env
  );
  assert.equal(r5.status, 200);
  const etag4 = r5.headers.get("ETag");
  assert.notEqual(etag4, etag3);

  // 8. Saving & deleting a draft updates inbox draft counts and invalidates ETag
  const rDraft = await worker.fetch(
    authReq("/drafts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from_prefix: "dev", subject: "Draft", body_text: "Hello" }),
    }),
    env
  );
  const draftJson = await rDraft.json();
  const r6 = await worker.fetch(
    authReq("/inbox?folder=inbox&limit=30&offset=0", { headers: { "If-None-Match": etag4 } }),
    env
  );
  assert.equal(r6.status, 200);
  const j6 = await r6.json();
  assert.equal(j6.counts.drafts, 1);
  const etag5 = r6.headers.get("ETag");

  await worker.fetch(authReq(`/drafts/${draftJson.id}`, { method: "DELETE" }), env);
  const r7 = await worker.fetch(
    authReq("/inbox?folder=inbox&limit=30&offset=0", { headers: { "If-None-Match": etag5 } }),
    env
  );
  assert.equal(r7.status, 200);
  const j7 = await r7.json();
  assert.equal(j7.counts.drafts, 0);

  db.close();
});

test("Rendered Webmail UI ships 1-second incremental ETag polling", async () => {
  const db = createMockD1();
  const env = { ...BASE_ENV, MAIL_DB: db };
  const res = await worker.fetch(new Request("https://mail.example.com/"), env);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /const POLL_MS = 1000;/);
  assert.match(html, /POLL_BACKOFF_TIERS/);
  assert.match(html, /If-None-Match/);
  assert.match(html, /1s智能刷新/);
  db.close();
});
