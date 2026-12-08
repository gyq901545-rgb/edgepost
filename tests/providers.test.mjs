import test from "node:test";
import assert from "node:assert/strict";
import * as resend from "../worker/src/providers/resend.js";
import * as brevo from "../worker/src/providers/brevo.js";
import * as mailgun from "../worker/src/providers/mailgun.js";
import * as ses from "../worker/src/providers/ses.js";
import * as smtp2go from "../worker/src/providers/smtp2go.js";
import { sendEmail } from "../worker/src/providers/index.js";
import { buildRawMime } from "../worker/src/providers/mimebuild.js";

const baseMsg = {
  from: "EdgePost <hello@mail.example.org>",
  to: ["user@dest.test"],
  cc: [],
  bcc: [],
  subject: "Test subject",
  text: "hello",
  html: "<p>hello</p>",
  attachments: [],
  headers: {},
};

function mockFetch(handler) {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  };
  return { calls, restore: () => (globalThis.fetch = orig) };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

test("resend adapter posts payload with bearer auth and maps id", async () => {
  const m = mockFetch(() => jsonResponse({ id: "re_123" }));
  const out = await resend.send({ RESEND_API_KEY: "rk" }, baseMsg);
  m.restore();
  assert.equal(out.ok, true);
  assert.equal(out.id, "re_123");
  const body = JSON.parse(m.calls[0].init.body);
  assert.equal(body.from, baseMsg.from);
  assert.deepEqual(body.to, ["user@dest.test"]);
  assert.equal(m.calls[0].init.headers.Authorization, "Bearer rk");
});

test("brevo adapter maps sender object and api-key header", async () => {
  const m = mockFetch(() => jsonResponse({ messageId: "br_1" }));
  const out = await brevo.send({ BREVO_API_KEY: "bk" }, baseMsg);
  m.restore();
  assert.equal(out.ok, true);
  const body = JSON.parse(m.calls[0].init.body);
  assert.equal(body.sender.email, "hello@mail.example.org");
  assert.equal(body.sender.name, "EdgePost");
  assert.equal(m.calls[0].init.headers["api-key"], "bk");
});

test("smtp2go adapter treats succeeded=0 as failure", async () => {
  const m = mockFetch(() => jsonResponse({ data: { succeeded: 0, failed: 1, error: "sender not verified" } }));
  const out = await smtp2go.send({ SMTP2GO_API_KEY: "sk" }, baseMsg);
  m.restore();
  assert.equal(out.ok, false);
  assert.match(out.error, /sender not verified/);
});

test("sendEmail falls back to the next configured provider", async () => {
  const m = mockFetch((url) => {
    if (url.includes("resend.com")) return jsonResponse({ message: "boom" }, 500);
    return jsonResponse({ messageId: "brevo-ok" });
  });
  const env = { RESEND_API_KEY: "rk", BREVO_API_KEY: "bk", MAIL_PROVIDER_FALLBACK: "brevo" };
  const cfg = { provider: "resend" };
  const out = await sendEmail(env, cfg, baseMsg);
  m.restore();
  assert.equal(out.ok, true);
  assert.equal(out.provider, "brevo");
  assert.equal(out.attempts.length, 1);
});

test("sendEmail stops on 4xx (does not retry a bad request elsewhere)", async () => {
  const m = mockFetch(() => jsonResponse({ message: "invalid from" }, 422));
  const env = { RESEND_API_KEY: "rk", BREVO_API_KEY: "bk", MAIL_PROVIDER_FALLBACK: "brevo" };
  const out = await sendEmail(env, { provider: "resend" }, baseMsg);
  m.restore();
  assert.equal(out.ok, false);
  assert.equal(m.calls.length, 1, "should not fall through on 4xx");
});

test("sendEmail reports missing credentials clearly", async () => {
  const out = await sendEmail({}, { provider: "ses" }, baseMsg);
  assert.equal(out.ok, false);
  assert.match(out.error, /missing env|not configured/i);
});

test("buildRawMime produces multipart with attachment and encoded subject", () => {
  const raw = buildRawMime({
    ...baseMsg,
    from: "测试发件人 <hello@mail.example.org>",
    subject: "月度账单",
    attachments: [{ filename: "账单.pdf", content: Buffer.from("x").toString("base64"), content_type: "application/pdf" }],
  });
  assert.match(raw, /Content-Type: multipart\/mixed/);
  assert.match(raw, /Content-Disposition: attachment/);
  assert.match(raw, /From: =\?UTF-8\?B\?.+\?= <hello@mail\.example\.org>/);
  assert.ok(!/[^\x00-\x7F]/.test(raw), "raw MIME should be pure 7-bit ASCII safe");
  assert.match(raw, /\r\n/);
});

test("ses adapter handles UTF-8 display name, Chinese filename, and BCC without btoa crash", async () => {
  const m = mockFetch(() =>
    new Response("<SendRawEmailResponse><SendRawEmailResult><MessageId>ses-msg-99</MessageId></SendRawEmailResult></SendRawEmailResponse>", {
      status: 200,
    })
  );
  const out = await ses.send(
    { AWS_ACCESS_KEY_ID: "AKIA_TEST", AWS_SECRET_ACCESS_KEY: "SECRET_TEST", AWS_REGION: "us-east-1" },
    {
      ...baseMsg,
      from: "中文发件人 <hello@mail.example.org>",
      bcc: ["audit@dest.test"],
      subject: "中文主题测试",
      text: "正文内容包含中文",
      attachments: [{ filename: "财务报表.pdf", content: Buffer.from("pdf").toString("base64"), content_type: "application/pdf" }],
    }
  );
  m.restore();
  assert.equal(out.ok, true);
  assert.equal(out.id, "ses-msg-99");
  assert.equal(m.calls[0].url, "https://email.us-east-1.amazonaws.com/");
  assert.match(m.calls[0].init.headers.Authorization, /^AWS4-HMAC-SHA256 /);
  assert.match(m.calls[0].init.body, /Destinations\.member\.2=audit%40dest\.test/);
});

test("mailgun adapter sends Basic Auth multipart request to EU host when MAILGUN_REGION=eu", async () => {
  const m = mockFetch(() => jsonResponse({ id: "<mg-1@mail.example.org>" }));
  const out = await mailgun.send(
    { MAILGUN_API_KEY: "key-test", MAILGUN_DOMAIN: "mail.example.org", MAILGUN_REGION: "eu" },
    baseMsg
  );
  m.restore();
  assert.equal(out.ok, true);
  assert.equal(out.id, "<mg-1@mail.example.org>");
  assert.equal(m.calls[0].url, "https://api.eu.mailgun.net/v3/mail.example.org/messages");
  assert.ok(m.calls[0].init.headers.Authorization.startsWith("Basic "));
});
