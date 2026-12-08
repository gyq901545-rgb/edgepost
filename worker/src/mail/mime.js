/**
 * MIME parsing, decoding and selector helpers (pure functions, no DB/network).
 * Extracted from the original single-file Worker so it can be unit tested with
 * real-world .eml fixtures (see tests/mime.test.mjs).
 */

export function decodeBytesWithCharset(bytes, charset = "utf-8") {
  const cs = String(charset || "utf-8").trim().replace(/^["']|["']$/g, "").toLowerCase();
  const tryOrder = [cs, "utf-8", "gb18030", "iso-8859-1"];
  for (const enc of tryOrder) {
    if (!enc) continue;
    try {
      return new TextDecoder(enc, { fatal: false }).decode(bytes);
    } catch {
      continue;
    }
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

export function decodeBase64ToBytes(str) {
  const clean = str.replace(/[^A-Za-z0-9+/=]/g, "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function encodeBytesToBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function decodeQuotedPrintableToBytes(str) {
  const unfolded = str.replace(/=\r?\n/g, "");
  const bytes = [];
  for (let i = 0; i < unfolded.length; i++) {
    if (
      unfolded[i] === "=" &&
      i + 2 < unfolded.length &&
      /^[0-9A-Fa-f]{2}$/.test(unfolded.slice(i + 1, i + 3))
    ) {
      bytes.push(parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(unfolded.charCodeAt(i) & 0xff);
    }
  }
  return new Uint8Array(bytes);
}

export function decodeQuotedPrintable(str, charset = "utf-8") {
  return decodeBytesWithCharset(decodeQuotedPrintableToBytes(str), charset);
}

export function decodeMimeWord(str) {
  if (!str) return "";
  // Collapse whitespace between adjacent encoded words per RFC 2047
  const merged = str.replace(/\?=\s+=\?/g, "?==?");
  return merged.replace(/=\?([^?]+)\?([BbQq])\?([^?]+)\?=/g, (_, cs, enc, txt) => {
    try {
      if (enc.toUpperCase() === "B") {
        return decodeBytesWithCharset(decodeBase64ToBytes(txt), cs);
      }
      return decodeQuotedPrintable(txt.replace(/_/g, " "), cs);
    } catch {
      return txt;
    }
  });
}

export function decodeHtmlEntities(str) {
  if (!str) return "";
  return str
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      try {
        return String.fromCodePoint(parseInt(hex, 16));
      } catch {
        return "";
      }
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      try {
        return String.fromCodePoint(parseInt(dec, 10));
      } catch {
        return "";
      }
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/&mdash;/gi, "—")
    .replace(/&ndash;/gi, "–")
    .replace(/&hellip;/gi, "…")
    .replace(/&copy;/gi, "©")
    .replace(/&reg;/gi, "®")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

export function cleanLabel(raw) {
  return decodeHtmlEntities(String(raw || "").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

export function sanitizeUrl(raw) {
  const decoded = decodeHtmlEntities(String(raw || "").trim())
    .replace(/[\r\n\t]+/g, "")
    .replace(/[.,;)>\]"']+$/g, "");
  if (!/^https?:\/\//i.test(decoded)) return "";
  if (decoded.length > 2048) return "";
  return decoded;
}

export function stripHtmlPreservingLinks(html) {
  if (!html) return "";
  const withLinks = html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<head[\s\S]*?<\/head>/gi, " ")
    .replace(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi, (_, h1, h2, h3, inner) => {
      const url = sanitizeUrl(h1 || h2 || h3 || "");
      const label = cleanLabel(inner);
      if (!url) return label ? ` ${label} ` : " ";
      if (!label || label === url) return ` ${url} `;
      return ` ${label} (${url}) `;
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6]|table|section)>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  return decodeHtmlEntities(withLinks)
    .replace(/[\u00a0\u2007\u200b-\u200f\u034f\u00ad\ufeff]+/g, " ")
    .replace(/\r/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function scoreLink(url, label) {
  const u = url.toLowerCase();
  const l = (label || "").toLowerCase();
  const combined = `${l} ${u}`;

  let score = 10;
  let isAction = false;

  const strongActionLabel =
    /(sign\s*in|log\s*in|verify|confirm|activate|accept|continue|authorize|authenticate|reset\s*password|magic\s*link|open\s*in|complete|redeem|claim|登录|登入|验证|确认|激活|接受|转发|重置密码|立即前往|点击这里|点此|继续|授权)/i;
  const strongActionUrl =
    /(\/verify|\/confirm|\/auth|\/login|\/signin|\/sign-in|\/magic|\/activate|\/accept|\/reset|\/oauth|\/callback|\/sso|\/invitation|\/invite|\/redeem|token=|code=|oobcode=|action=|ticket=|signature=|verify_email|forward)/i;
  const lowValuePattern =
    /(unsubscribe|opt[-_]?out|privacy|terms|policy|legal|help\.|support\.|status\.|twitter\.com|x\.com|facebook\.com|instagram\.com|linkedin\.com|youtube\.com|tiktok\.com|discord\.gg|github\.com\/[^/]+$|mailto:|#|\.(png|jpg|jpeg|gif|svg|webp|ico|css|woff2?)(\?|$))/i;

  if (strongActionLabel.test(l)) {
    score += 55;
    isAction = true;
  }
  if (strongActionUrl.test(u)) {
    score += 45;
    isAction = true;
  }
  if (u.includes("?") && u.length > 45) {
    score += 10;
  }
  if (lowValuePattern.test(combined)) {
    score -= 60;
    isAction = false;
  }
  if (/unsubscribe|退订|取消订阅|隐私政策|服务条款/i.test(l)) {
    score -= 80;
    isAction = false;
  }

  return { score, isAction };
}

export function extractLinks(html, text) {
  const byUrl = new Map();

  const register = (rawUrl, rawLabel) => {
    const url = sanitizeUrl(rawUrl);
    if (!url) return;
    const label = cleanLabel(rawLabel);
    const { score, isAction } = scoreLink(url, label);
    const prev = byUrl.get(url);
    if (!prev || score > prev.score || (!prev.label && label)) {
      byUrl.set(url, {
        url,
        label: label || prev?.label || "",
        is_action: isAction || Boolean(prev?.is_action && score >= prev.score),
        score: Math.max(score, prev?.score ?? -999),
      });
    }
  };

  if (html) {
    const anchorRe = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = anchorRe.exec(html)) !== null) {
      const href = m[1] || m[2] || m[3] || "";
      const inner = m[4] || "";
      let lbl = cleanLabel(inner);
      if (!lbl) {
        const altM = inner.match(/\balt\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
        if (altM) lbl = cleanLabel(altM[1] || altM[2] || "");
      }
      register(href, lbl);
    }
  }

  if (text) {
    const urlRe = /https?:\/\/[^\s<>"')\]}]+/gi;
    let m;
    while ((m = urlRe.exec(text)) !== null) {
      register(m[0], "");
    }
  }

  const list = [...byUrl.values()].sort((a, b) => b.score - a.score);
  return list.slice(0, 40);
}

export function parseHeaders(headerBlock) {
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, " ");
  const map = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx > 0) {
      const k = line.slice(0, idx).trim().toLowerCase();
      const v = line.slice(idx + 1).trim();
      map[k] = v;
    }
  }
  return map;
}

export function extractCharset(contentType) {
  const m = String(contentType || "").match(/charset=(?:"([^"]+)"|([^;\s]+))/i);
  return (m && (m[1] || m[2])) || "utf-8";
}

export function decodeBodyPart(headers, body) {
  const cte = (headers["content-transfer-encoding"] || "").toLowerCase();
  const charset = extractCharset(headers["content-type"]);
  if (cte.includes("base64")) {
    try {
      return decodeBytesWithCharset(decodeBase64ToBytes(body), charset);
    } catch {
      return body;
    }
  }
  if (cte.includes("quoted-printable")) {
    return decodeQuotedPrintable(body, charset);
  }
  return body;
}

export const MAX_ATTACHMENTS_PER_EMAIL = 12;

export const MAX_STORED_ATTACHMENT_BYTES = 12 * 1024 * 1024; // 12MB via D1 chunks (or R2 when bound)

export const MAX_TOTAL_ATTACHMENT_BYTES = 18 * 1024 * 1024; // 18MB total per email

export const MAX_INLINE_CID_EMBED_BYTES = 400 * 1024;

export function extractMimeParam(headerVal, paramName) {
  const h = String(headerVal || "");
  if (!h) return "";
  // RFC 5987 extended parameter: filename*=UTF-8''...
  const extRe = new RegExp(`${paramName}\\*\\s*=\\s*(?:"([^"]+)"|([^;\\r\\n]+))`, "i");
  const em = h.match(extRe);
  if (em) {
    const raw = (em[1] || em[2] || "").trim();
    const parts = raw.split("''");
    if (parts.length >= 2) {
      const cs = parts[0] || "utf-8";
      const encVal = parts.slice(1).join("''");
      try {
        const bytes = [];
        for (let i = 0; i < encVal.length; i++) {
          if (encVal[i] === "%" && i + 2 < encVal.length && /^[0-9A-Fa-f]{2}$/.test(encVal.slice(i + 1, i + 3))) {
            bytes.push(parseInt(encVal.slice(i + 1, i + 3), 16));
            i += 2;
          } else {
            bytes.push(encVal.charCodeAt(i) & 0xff);
          }
        }
        return decodeBytesWithCharset(new Uint8Array(bytes), cs).trim();
      } catch {
        // fallback below
      }
    }
  }
  const stdRe = new RegExp(`(?:^|[;\\s])${paramName}\\s*=\\s*(?:"((?:\\\\.|[^"])*)"|([^;\\r\\n]+))`, "i");
  const sm = h.match(stdRe);
  if (sm) {
    const val = (sm[1] !== undefined ? sm[1].replace(/\\(.)/g, "$1") : sm[2] || "").trim();
    return decodeMimeWord(val).trim();
  }
  return "";
}

export function normalizeContentId(val) {
  return String(val || "").trim().replace(/^<|>$/g, "").trim();
}

export function normalizeMessageId(val) {
  const raw = String(val || "").trim();
  if (!raw) return "";
  const m = raw.match(/<[^>]+>/);
  if (m) return m[0].trim();
  return raw.includes("@") ? `<${raw}>` : raw;
}

export function extractMessageIds(val) {
  const raw = String(val || "");
  const matches = raw.match(/<[^>]+>/g) || [];
  return [...new Set(matches.map((x) => x.trim()).filter(Boolean))];
}

export function extractEmailAddress(raw) {
  const s = String(raw || "").trim();
  const m = s.match(/<([^>]+)>/);
  const addr = (m ? m[1] : s).trim().toLowerCase();
  return addr.includes("@") ? addr : "";
}

export function normalizeEmailList(val) {
  const arr = Array.isArray(val) ? val : val ? String(val).split(/[,;\n]+/) : [];
  return [...new Set(arr.map((x) => String(x || "").trim()).filter(Boolean))];
}

export function normalizeThreadSubject(subject) {
  let s = String(subject || "").trim();
  for (let i = 0; i < 6; i++) {
    const next = s.replace(/^(?:(?:re|fwd|fw|回复|答复|转发)\s*[:：]\s*)+/i, "").trim();
    if (next === s) break;
    s = next;
  }
  return s.replace(/\s+/g, " ").toLowerCase().slice(0, 180);
}

export function computeThreadKey(subject, messageId, inReplyTo, references) {
  const refs = extractMessageIds(references);
  if (refs.length) return `mid:${refs[0].toLowerCase()}`;
  const irt = normalizeMessageId(inReplyTo);
  if (irt) return `mid:${irt.toLowerCase()}`;
  const normSubj = normalizeThreadSubject(subject);
  if (normSubj && normSubj !== "(no subject)") return `subj:${normSubj}`;
  const mid = normalizeMessageId(messageId);
  return mid ? `mid:${mid.toLowerCase()}` : "";
}

export function guessExtFromMime(mime) {
  const m = String(mime || "").toLowerCase().split(";")[0].trim();
  const map = {
    "application/pdf": "pdf",
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/svg+xml": "svg",
    "text/csv": "csv",
    "text/calendar": "ics",
    "text/plain": "txt",
    "application/zip": "zip",
    "application/json": "json",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  };
  return map[m] || "bin";
}

export function sanitizeFilename(name, fallbackMime, idx = 1) {
  const cleaned = String(name || "")
    .replace(/[\r\n\t\0/\\:*?"<>|]+/g, "_")
    .replace(/\.{2,}/g, "_")
    .replace(/^[._]+|[._]+$/g, "")
    .trim()
    .slice(0, 160);
  if (cleaned) return cleaned;
  return `attachment-${idx}.${guessExtFromMime(fallbackMime)}`;
}

export function extractAttachmentData(headers, body, state) {
  const cte = (headers["content-transfer-encoding"] || "").toLowerCase();
  const rawBody = String(body || "");
  let b64 = "";
  let sizeBytes = 0;

  const maxAtt = Number(state.maxStoredBytes || MAX_STORED_ATTACHMENT_BYTES);
  const maxTotal = Number(state.maxTotalBytes || MAX_TOTAL_ATTACHMENT_BYTES);
  const fits = (n) => n <= maxAtt && state.totalStoredBytes + n <= maxTotal;

  if (cte.includes("base64")) {
    const clean = rawBody.replace(/[^A-Za-z0-9+/=]/g, "");
    const pad = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
    sizeBytes = Math.max(0, Math.floor((clean.length * 3) / 4) - pad);
    if (fits(sizeBytes)) b64 = clean;
  } else if (cte.includes("quoted-printable")) {
    const bytes = decodeQuotedPrintableToBytes(rawBody);
    sizeBytes = bytes.length;
    if (fits(sizeBytes)) b64 = encodeBytesToBase64(bytes);
  } else {
    const trimmed = rawBody.replace(/\r?\n$/, "");
    const bytes = new Uint8Array(trimmed.length);
    for (let i = 0; i < trimmed.length; i++) bytes[i] = trimmed.charCodeAt(i) & 0xff;
    sizeBytes = bytes.length;
    if (fits(sizeBytes)) b64 = encodeBytesToBase64(bytes);
  }

  const stored = Boolean(b64) && sizeBytes > 0 ? 1 : 0;
  if (stored) state.totalStoredBytes += sizeBytes;
  return { data_base64: b64, size_bytes: sizeBytes, stored };
}

export function extractFromMime(raw, state = { totalStoredBytes: 0, count: 0 }) {
  if (!state.maxStoredBytes) state.maxStoredBytes = MAX_STORED_ATTACHMENT_BYTES;
  if (!state.maxTotalBytes) state.maxTotalBytes = MAX_TOTAL_ATTACHMENT_BYTES;
  const splitIdx = raw.search(/\r?\n\r?\n/);
  if (splitIdx === -1) return { headers: {}, text: raw.trim(), html: "", attachments: [] };
  const headerBlock = raw.slice(0, splitIdx);
  const body = raw.slice(splitIdx).replace(/^\r?\n\r?\n/, "");
  const headers = parseHeaders(headerBlock);
  const ct = headers["content-type"] || "text/plain";
  const mimeType = ct.split(";")[0].trim().toLowerCase() || "text/plain";
  const dispRaw = headers["content-disposition"] || "";
  const disp = dispRaw.toLowerCase().trim();
  const contentId = normalizeContentId(headers["content-id"]);

  const bMatch = ct.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (bMatch && /multipart\//i.test(ct)) {
    const boundary = bMatch[1] || bMatch[2];
    const parts = body.split(`--${boundary}`).slice(1);
    let plainText = "";
    let htmlBody = "";
    const attachments = [];
    for (const part of parts) {
      if (part.startsWith("--")) break;
      const cleaned = part.replace(/^\r?\n/, "");
      const sub = extractFromMime(cleaned, state);
      if (sub.text && !plainText) plainText = sub.text;
      if (sub.html && !htmlBody) htmlBody = sub.html;
      if (sub.attachments && sub.attachments.length) {
        for (const att of sub.attachments) {
          if (attachments.length < MAX_ATTACHMENTS_PER_EMAIL) attachments.push(att);
        }
      }
    }
    return { headers, text: plainText.trim(), html: htmlBody.trim(), attachments };
  }

  const rawFilename = extractMimeParam(dispRaw, "filename") || extractMimeParam(ct, "name");
  const isTextBody = (mimeType === "text/plain" || mimeType === "text/html" || !mimeType.includes("/"))
    && !disp.startsWith("attachment")
    && !rawFilename;

  if (!isTextBody) {
    if (state.count >= MAX_ATTACHMENTS_PER_EMAIL) {
      return { headers, text: "", html: "", attachments: [] };
    }
    state.count += 1;
    const isInline = !disp.startsWith("attachment") && (Boolean(contentId) || (disp.startsWith("inline") && /^image\//i.test(mimeType)));
    const filename = sanitizeFilename(rawFilename, mimeType, state.count);
    const { data_base64, size_bytes, stored } = extractAttachmentData(headers, body, state);
    if (size_bytes === 0 && !rawFilename) {
      return { headers, text: "", html: "", attachments: [] };
    }
    return {
      headers,
      text: "",
      html: "",
      attachments: [
        {
          filename,
          content_type: mimeType || "application/octet-stream",
          content_disposition: disp.startsWith("attachment") ? "attachment" : (isInline ? "inline" : "attachment"),
          content_id: contentId,
          size_bytes,
          is_inline: isInline ? 1 : 0,
          stored,
          data_base64,
        },
      ],
    };
  }

  const decoded = decodeBodyPart(headers, body);
  if (/text\/html/i.test(mimeType)) {
    return { headers, text: "", html: decoded.trim(), attachments: [] };
  }
  return { headers, text: decoded.trim(), html: "", attachments: [] };
}

export function extractOtp(subject, text) {
  const combined = `${subject || ""}\n${text || ""}`;
  const cleaned = combined.replace(/https?:\/\/\S+/g, " ");
  // 1. Hyphenated 3+3 numeric OTP near verification wording (e.g. 123-456 -> 123456)
  const hyphenPatterns = [
    /(?:验证码|校验码|动态码|确认码|安全码|一次性密码|登录码)[^\dA-Za-z]{0,16}([0-9]{3}-[0-9]{3})(?![\d-])/i,
    /(?:verification\s+code|security\s+code|login\s+code|sign[- ]?in\s+code|confirmation\s+code|one[- ]time\s+(?:code|passcode|password)|passcode|otp|pin|code)[\s:：#is为是-]{1,20}([0-9]{3}-[0-9]{3})(?![\d-])/i,
    /(?<![\d-])([0-9]{3}-[0-9]{3})(?![\d-])(?=[^\n]{0,30}(?:code|otp|verify|verification|验证|有效|分钟|minutes))/i,
  ];
  for (const re of hyphenPatterns) {
    const m = cleaned.match(re);
    if (m && m[1]) return m[1].replace(/-/g, "");
  }
  // 2. Pure numeric 4-8 digit OTP near verification wording
  const kwPatterns = [
    /(?:验证码|校验码|动态码|确认码|安全码|一次性密码|登录码)[^\dA-Za-z]{0,16}([0-9]{4,8})(?![\d-])/i,
    /(?:verification\s+code|security\s+code|login\s+code|sign[- ]?in\s+code|confirmation\s+code|one[- ]time\s+(?:code|passcode|password)|passcode|otp|pin|code)[\s:：#is为是-]{1,20}([0-9]{4,8})(?![\d-])\b/i,
    /\b([0-9]{6})\b(?=[^\n]{0,30}(?:code|otp|verify|verification|验证|有效|分钟|minutes))/i,
  ];
  for (const re of kwPatterns) {
    const m = cleaned.match(re);
    if (m && m[1]) return m[1];
  }
  // 3. Uppercase 6-8 char mixed alphanumeric OTP (must contain both A-Z and 0-9) near verification wording
  const alnumPatterns = [
    /(?:验证码|校验码|动态码|确认码|安全码|一次性密码|登录码)[^\dA-Za-z]{0,16}((?=[A-Z0-9]*[A-Z])(?=[A-Z0-9]*\d)[A-Z0-9]{6,8})\b/,
    /(?:[Vv]erification\s+[Cc]ode|[Ss]ecurity\s+[Cc]ode|[Ll]ogin\s+[Cc]ode|[Ss]ign[- ]?[Ii]n\s+[Cc]ode|[Cc]onfirmation\s+[Cc]ode|[Oo]ne[- ][Tt]ime\s+(?:[Cc]ode|[Pp]asscode|[Pp]assword)|[Pp]asscode|OTP|otp|PIN|pin|[Cc]ode)[\s:：#is为是-]{1,20}((?=[A-Z0-9]*[A-Z])(?=[A-Z0-9]*\d)[A-Z0-9]{6,8})\b/,
    /\b((?=[A-Z0-9]*[A-Z])(?=[A-Z0-9]*\d)[A-Z0-9]{6,8})\b(?=[^\n]{0,30}(?:code|otp|verify|verification|验证|有效|分钟|minutes))/i,
  ];
  for (const re of alnumPatterns) {
    const m = cleaned.match(re);
    if (m && m[1]) return m[1];
  }
  // 4. Fallback standalone 6-digit code
  const m6 = cleaned.match(/(?<![\d-])([0-9]{6})(?![\d-])/);
  if (m6 && m6[1]) return m6[1];
  return "";
}

export function parseLinksJson(raw) {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

export function shouldSkipForward(recipient, sender, parsedHeaders, messageHeaders, targets) {
  const localPart = recipient.split("@")[0] || "";
  if (/^(fwd|relay|nofwd|noloop|bot|auto)([-.+_].*)?$/i.test(localPart)) {
    return "recipient_nofwd_prefix";
  }
  const lowerSender = sender.toLowerCase();
  const returnPath = String(messageHeaders?.get("return-path") || parsedHeaders["return-path"] || "").toLowerCase();
  const resentFrom = String(messageHeaders?.get("resent-from") || parsedHeaders["resent-from"] || "").toLowerCase();
  const xForwarded = String(messageHeaders?.get("x-forwarded-for") || parsedHeaders["x-forwarded-for"] || "").toLowerCase();
  const xOriginalTo = String(messageHeaders?.get("x-original-to") || parsedHeaders["x-original-to"] || "").toLowerCase();

  for (const t of targets) {
    const lt = t.toLowerCase();
    if (
      lowerSender.includes(lt) ||
      returnPath.includes(lt) ||
      resentFrom.includes(lt) ||
      xForwarded.includes(lt) ||
      xOriginalTo.includes(lt)
    ) {
      return `origin_matches_target:${lt}`;
    }
  }
  return "";
}

export function escapeHtmlText(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
