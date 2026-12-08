import test from "node:test";
import assert from "node:assert/strict";
import {
  extractFromMime,
  extractOtp,
  computeThreadKey,
  extractLinks,
  decodeMimeWord,
  stripHtmlPreservingLinks,
  normalizeMessageId,
  sanitizeFilename,
} from "../worker/src/mail/mime.js";

const CRLF = "\r\n";

function mime(parts) {
  return parts.join(CRLF);
}

const PLAIN = mime([
  "From: NVIDIA <noreply@nvidia.com>",
  "To: aws-1234@example.com",
  "Subject: =?UTF-8?B?VmVyaWZ5IHlvdXIgZW1haWw=?=",
  "Message-ID: <abc123@nvidia.com>",
  "Content-Type: text/plain; charset=UTF-8",
  "",
  "Your verification code is 482913.",
  "Verify here: https://example.com/auth/verify?token=xyz",
]);

test("parses a simple text/plain mail with RFC2047 subject", () => {
  const out = extractFromMime(PLAIN);
  assert.equal(out.headers["subject"], "=?UTF-8?B?VmVyaWZ5IHlvdXIgZW1haWw=?=");
  assert.equal(decodeMimeWord(out.headers["subject"]), "Verify your email");
  assert.match(out.text, /482913/);
  assert.equal(out.attachments.length, 0);
});

test("parses multipart/alternative and keeps both html + text", () => {
  const raw = mime([
    "From: a@b.com",
    "To: c@d.com",
    "Subject: hi",
    'Content-Type: multipart/alternative; boundary="BOUND"',
    "",
    "--BOUND",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "plain body",
    "--BOUND",
    "Content-Type: text/html; charset=utf-8",
    "",
    '<p>html body <a href="https://x.test/login?t=1">Login</a></p>',
    "--BOUND--",
  ]);
  const out = extractFromMime(raw);
  assert.equal(out.text.trim(), "plain body");
  assert.match(out.html, /html body/);
});

test("extracts base64 attachment with size and filename", () => {
  const payload = Buffer.from("hello pdf bytes").toString("base64");
  const raw = mime([
    "From: a@b.com",
    "To: c@d.com",
    "Subject: with attachment",
    'Content-Type: multipart/mixed; boundary="MIX"',
    "",
    "--MIX",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "see attached",
    "--MIX",
    'Content-Type: application/pdf; name="月度账单.pdf"',
    'Content-Disposition: attachment; filename="monthly.pdf"',
    "Content-Transfer-Encoding: base64",
    "",
    payload,
    "--MIX--",
  ]);
  const out = extractFromMime(raw);
  assert.equal(out.attachments.length, 1);
  const att = out.attachments[0];
  assert.equal(att.stored, 1);
  assert.equal(Buffer.from(att.data_base64, "base64").toString(), "hello pdf bytes");
  assert.match(att.filename, /pdf$/);
});

test("quoted-printable body decodes to utf-8 text", () => {
  const raw = mime([
    "From: a@b.com",
    "To: c@d.com",
    "Subject: qp",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: quoted-printable",
    "",
    "验证码=EF=BC=9A889900",
  ]);
  const out = extractFromMime(raw);
  assert.match(out.text, /889900/);
});

test("extractOtp prefers a 6-digit code near verification wording", () => {
  assert.equal(extractOtp("Your code is 482913", "Your code is 482913"), "482913");
  assert.equal(extractOtp("Order #2024 shipped", "Order #2024 shipped"), "");
});

test("computeThreadKey groups replies by normalized subject", () => {
  const a = computeThreadKey("Re: Hello World", "<m1@x>", "", "");
  const b = computeThreadKey("Hello World", "<m2@x>", "", "");
  assert.equal(a, b);
});

test("extractLinks keeps href urls and flags action links", () => {
  const links = extractLinks(
    '<a href="https://site.test/verify?token=1">Verify email</a><a href="https://site.test/unsubscribe">Unsubscribe</a>',
    "verify email"
  );
  assert.ok(links.length >= 2);
  const verify = links.find((l) => l.url.includes("/verify"));
  assert.ok(verify, "verify link present");
  assert.equal(verify.is_action, true);
  const unsub = links.find((l) => l.url.includes("unsubscribe"));
  assert.equal(unsub.is_action, false);
});

test("stripHtmlPreservingLinks keeps the url next to its label", () => {
  const text = stripHtmlPreservingLinks('<p>Click <a href="https://a.test/x?t=9">here</a></p>');
  assert.match(text, /https:\/\/a\.test\/x\?t=9/);
});

test("normalizeMessageId keeps canonical angle-bracket header form", () => {
  assert.equal(normalizeMessageId("<abc@def>"), "<abc@def>");
  assert.equal(normalizeMessageId("abc@def"), "<abc@def>");
  assert.equal(normalizeMessageId("  "), "");
});

test("sanitizeFilename removes path traversal characters", () => {
  const name = sanitizeFilename("../../etc/passwd.pdf", "application/pdf", 1);
  assert.ok(!name.includes("/"));
  assert.ok(!name.includes(".."));
});
