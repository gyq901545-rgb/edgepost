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
import { buildEmlFromRow } from "../worker/src/helpers.js";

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
  assert.equal(extractOtp("2026 年度账单 订单号 20261209", "订单号 20261209 已发货"), "");
});

test("extractOtp supports hyphenated (123-456) and uppercase alphanumeric (A7K9P2) codes", () => {
  assert.equal(extractOtp("Your sign-in code", "Use code 123-456 to finish signing in."), "123456");
  assert.equal(extractOtp("登录提醒", "您的验证码：789-012，5分钟内有效。"), "789012");
  assert.equal(extractOtp("Security verification", "Your verification code is A7K9P2."), "A7K9P2");
  assert.equal(extractOtp("安全验证", "安全码：9X4K2M8（10分钟内有效）"), "9X4K2M8");
  assert.equal(extractOtp("Verify link", "Click https://example.com/verify/A7K9P2 to continue"), "");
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

test("decodes GBK base64 Chinese email body cleanly", () => {
  // GBK bytes for "验证码：654321"
  const gbkBytes = Buffer.from([0xd1, 0xe9, 0xd6, 0xa4, 0xc2, 0xeb, 0xa3, 0xba, 0x36, 0x35, 0x34, 0x33, 0x32, 0x31]);
  const raw = mime([
    "From: notice@bank.cn",
    "To: finance@example.com",
    "Subject: GBK Test",
    'Content-Type: text/plain; charset="gbk"',
    "Content-Transfer-Encoding: base64",
    "",
    gbkBytes.toString("base64"),
  ]);
  const out = extractFromMime(raw);
  assert.match(out.text, /验证码：654321/);
  assert.equal(extractOtp(out.headers.subject, out.text), "654321");
});

test("parses nested multipart/mixed -> multipart/related -> multipart/alternative with CID image + RFC2231 filename", () => {
  const pngB64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64");
  const pdfB64 = Buffer.from("%PDF-1.4 test").toString("base64");
  const raw = mime([
    "From: billing@vendor.test",
    "To: ops@example.com",
    "Subject: Nested invoice",
    'Content-Type: multipart/mixed; boundary="OUTER"',
    "",
    "--OUTER",
    'Content-Type: multipart/related; boundary="REL"',
    "",
    "--REL",
    'Content-Type: multipart/alternative; boundary="ALT"',
    "",
    "--ALT",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Plain fallback",
    "--ALT",
    "Content-Type: text/html; charset=utf-8",
    "",
    '<p>Logo: <img src="cid:logo1@vendor.test" /></p><a href="https://vendor.test/pay?inv=99">Pay Invoice</a>',
    "--ALT--",
    "--REL",
    'Content-Type: image/png; name="logo.png"',
    "Content-Disposition: inline; filename=\"logo.png\"",
    "Content-ID: <logo1@vendor.test>",
    "Content-Transfer-Encoding: base64",
    "",
    pngB64,
    "--REL--",
    "--OUTER",
    "Content-Type: application/pdf",
    "Content-Disposition: attachment; filename*=UTF-8''%E8%B4%A6%E5%8D%95.pdf",
    "Content-Transfer-Encoding: base64",
    "",
    pdfB64,
    "--OUTER--",
  ]);
  const out = extractFromMime(raw);
  assert.equal(out.text.trim(), "Plain fallback");
  assert.match(out.html, /cid:logo1@vendor\.test/);
  assert.equal(out.attachments.length, 2);
  const inlineImg = out.attachments.find((a) => a.is_inline === 1);
  const regularPdf = out.attachments.find((a) => a.is_inline === 0);
  assert.ok(inlineImg, "inline cid image extracted");
  assert.equal(inlineImg.content_id, "logo1@vendor.test");
  assert.ok(regularPdf, "regular pdf extracted");
  assert.equal(regularPdf.filename, "账单.pdf");
});

test("buildEmlFromRow uses configured domain and clean EdgePost boundary", () => {
  const eml = buildEmlFromRow(
    { id: 42, sender: "a@b.com", recipient: "u@mydomain.org", subject: "Hello", text_body: "hi", html_body: "<p>hi</p>", received_at: 1700000000000 },
    [],
    "mydomain.org"
  );
  assert.match(eml, /Message-ID: <edgepost-42@mydomain\.org>/);
  assert.match(eml, /EdgePostAlt_42/);
  assert.ok(!/qsafe/i.test(eml));
});
