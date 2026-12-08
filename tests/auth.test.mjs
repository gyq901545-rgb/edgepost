import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/src/index.js";
import { createMockD1, seedInboundEmail } from "./_helpers.mjs";

function makeMultiUserEnv() {
  return {
    MAIL_DB: createMockD1(),
    MAIL_DOMAIN: "example.com",
    SESSION_SECRET: "multi-user-test-secret",
    MAIL_API_TOKEN: "master-admin-token",
    MAIL_PROVIDER: "resend",
    RESEND_API_KEY: "re_test_key",
    MULTI_USER: "1",
    USERS_JSON: JSON.stringify([
      { email: "admin@example.com", password: "admin-pw", role: "admin" },
      { email: "alice@example.com", password: "alice-pw", role: "user", prefixes: ["alice"] },
      { email: "bob@example.com", password: "bob-pw", role: "user" },
    ]),
  };
}

async function loginCookie(env, email, password) {
  const res = await worker.fetch(
    new Request("https://mail.example.com/ui/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    }),
    env
  );
  const data = await res.json();
  const setCookie = res.headers.get("set-cookie") || "";
  const cookie = setCookie.split(";")[0];
  return { status: res.status, data, cookie };
}

async function req(env, path, { method = "GET", cookie, body } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await worker.fetch(
    new Request(`https://mail.example.com${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
    env
  );
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

test("multi-user login isolates inbox, messages, send, aliases, and admin routes", async () => {
  const env = makeMultiUserEnv();

  // Unauthenticated /ui/me advertises multi_user: true
  const meAnon = await req(env, "/ui/me");
  assert.equal(meAnon.data.authenticated, false);
  assert.equal(meAnon.data.multi_user, true);

  // Wrong password rejected
  const bad = await loginCookie(env, "alice@example.com", "wrong");
  assert.equal(bad.status, 401);

  // Login as alice, bob, and admin
  const alice = await loginCookie(env, "alice@example.com", "alice-pw");
  const bob = await loginCookie(env, "bob", "bob-pw"); // local-part login works too
  const admin = await loginCookie(env, "admin@example.com", "admin-pw");
  assert.equal(alice.status, 200);
  assert.equal(bob.status, 200);
  assert.equal(admin.status, 200);

  // Trigger schema init & seed emails for alice and bob
  await req(env, "/inbox", { cookie: admin.cookie });
  const aliceId1 = await seedInboundEmail(env.MAIL_DB, { recipient: "alice@example.com", subject: "Alice Main" });
  const aliceId2 = await seedInboundEmail(env.MAIL_DB, { recipient: "alice-shop@example.com", subject: "Alice Alias" });
  const bobId = await seedInboundEmail(env.MAIL_DB, { recipient: "bob@example.com", subject: "Bob Secret" });

  // Alice only sees her own emails and counts
  const aliceInbox = await req(env, "/inbox", { cookie: alice.cookie });
  assert.equal(aliceInbox.status, 200);
  assert.deepEqual(aliceInbox.data.items.map((x) => x.id).sort(), [aliceId1, aliceId2].sort());
  assert.equal(aliceInbox.data.counts.inbox, 2);

  // Bob only sees his own email
  const bobInbox = await req(env, "/inbox", { cookie: bob.cookie });
  assert.deepEqual(bobInbox.data.items.map((x) => x.id), [bobId]);
  assert.equal(bobInbox.data.counts.inbox, 1);

  // Admin sees all 3
  const adminInbox = await req(env, "/inbox", { cookie: admin.cookie });
  assert.equal(adminInbox.data.items.length, 3);

  // Cross-user access blocked with 403 / 0 updates
  assert.equal((await req(env, `/message/${bobId}`, { cookie: alice.cookie })).status, 403);
  assert.equal((await req(env, `/message/${bobId}/eml`, { cookie: alice.cookie })).status, 403);
  assert.equal((await req(env, `/message/${bobId}`, { method: "DELETE", cookie: alice.cookie })).status, 403);
  const moveBob = await req(env, "/messages/move", {
    method: "POST",
    cookie: alice.cookie,
    body: { ids: [bobId], folder: "trash" },
  });
  assert.equal(moveBob.data.updated, 0);

  // Alice cannot send from bob@example.com
  const spoofSend = await req(env, "/send", {
    method: "POST",
    cookie: alice.cookie,
    body: { from_prefix: "bob", to: "someone@test.com", subject: "hi", text: "spoof" },
  });
  assert.equal(spoofSend.status, 403);

  // Alice cannot create alias under bob, can create under alice-foo
  assert.equal(
    (await req(env, "/aliases", { method: "POST", cookie: alice.cookie, body: { address: "bob-1@example.com" } })).status,
    403
  );
  assert.equal(
    (await req(env, "/aliases", { method: "POST", cookie: alice.cookie, body: { address: "alice-1@example.com", note: "shop" } })).status,
    200
  );

  // Admin-only routes blocked for non-admin, allowed for admin
  assert.equal((await req(env, "/rules", { cookie: alice.cookie })).status, 403);
  assert.equal((await req(env, "/settings", { method: "POST", cookie: alice.cookie, body: { signature: "x" } })).status, 403);
  assert.equal((await req(env, "/agent/tokens", { cookie: alice.cookie })).status, 403);

  assert.equal((await req(env, "/rules", { cookie: admin.cookie })).status, 200);
  assert.equal((await req(env, "/agent/tokens", { cookie: admin.cookie })).status, 200);
  env.MAIL_DB.close();
});
