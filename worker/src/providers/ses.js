/** Amazon SES — SigV4-signed SendRawEmail (v1 action, supports attachments). */
import { buildRawMime } from "./mimebuild.js";
import { normalizeAttachments, headersToObject, utf8ToBase64, parseAddress } from "./common.js";

export const name = "ses";
export const requiredEnv = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION"];

const enc = new TextEncoder();

function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(data) {
  const buf = typeof data === "string" ? enc.encode(data) : data;
  return toHex(await crypto.subtle.digest("SHA-256", buf));
}

async function hmac(keyBytes, msg) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}

export async function send(env, msg) {
  const region = String(env.AWS_REGION || "us-east-1").trim();
  const host = `email.${region}.amazonaws.com`;
  const raw = buildRawMime({
    from: msg.from,
    to: msg.to,
    cc: msg.cc,
    subject: msg.subject,
    text: msg.text,
    html: msg.html,
    replyTo: msg.replyTo,
    headers: headersToObject(msg.headers),
    attachments: normalizeAttachments(msg.attachments),
  });
  const rawB64 = utf8ToBase64(raw);
  const allDest = [...(msg.to || []), ...(msg.cc || []), ...(msg.bcc || [])]
    .map((x) => parseAddress(x).email)
    .filter(Boolean);
  const destParams = msg.bcc?.length
    ? allDest.map((addr, idx) => `&Destinations.member.${idx + 1}=${encodeURIComponent(addr)}`).join("")
    : "";
  const body =
    "Action=SendRawEmail&Version=2010-12-01" +
    `&RawMessage.Data=${encodeURIComponent(rawB64)}` +
    (msg.from ? `&Source=${encodeURIComponent(parseAddress(msg.from).email || msg.from)}` : "") +
    destParams;

  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const contentType = "application/x-www-form-urlencoded";

  const canonicalHeaders = `content-type:${contentType}\nhost:${host}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = "content-type;host;x-amz-date";
  const canonicalRequest = [
    "POST",
    "/",
    "",
    canonicalHeaders,
    signedHeaders,
    await sha256Hex(body),
  ].join("\n");

  const scope = `${dateStamp}/${region}/ses/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256Hex(canonicalRequest)].join("\n");

  let k = await hmac(enc.encode(`AWS4${env.AWS_SECRET_ACCESS_KEY}`), dateStamp);
  k = await hmac(k, region);
  k = await hmac(k, "ses");
  k = await hmac(k, "aws4_request");
  const signature = toHex(await hmac(k, stringToSign));

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${env.AWS_ACCESS_KEY_ID}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const r = await fetch(`https://${host}/`, {
    method: "POST",
    headers: {
      "Content-Type": contentType,
      "X-Amz-Date": amzDate,
      Authorization: authorization,
    },
    body,
  });
  const text = await r.text().catch(() => "");
  const idMatch = text.match(/<MessageId>([^<]+)<\/MessageId>/);
  return {
    ok: r.ok,
    status: r.status,
    id: idMatch ? idMatch[1] : "",
    error: r.ok ? "" : String(text.slice(0, 400) || `HTTP ${r.status}`),
    raw: text.slice(0, 2000),
  };
}
