/**
 * Automatic multi-language → Chinese email translation (Workers AI primary + Google Translate fallback).
 */
import { decodeHtmlEntities, escapeHtmlText, parseLinksJson, stripHtmlPreservingLinks } from "./mime.js";

/**
 * Check whether text contains enough non-CJK content to warrant Chinese translation.
 * @param {string} str
 * @returns {boolean}
 */
export function needsTranslation(str) {
  const cleaned = String(str || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, " ");
  const cjk = (cleaned.match(/[\u4e00-\u9fff]/g) || []).length;
  const nonCjk = (cleaned.match(/[A-Za-z\u00C0-\u024F\u0400-\u04FF\u3040-\u30FF\uAC00-\uD7AF]/g) || []).length;
  if (nonCjk < 4) return false;
  if (cjk >= 6 && cjk / (cjk + nonCjk) >= 0.35) return false;
  return true;
}

/**
 * Heuristically detect the primary source language for Workers AI m2m100.
 * @param {string} str
 * @returns {{ aiLang: string, code: string }}
 */
export function detectSourceLang(str) {
  const s = String(str || "")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, " ");
  if (/[\u3040-\u30ff]/.test(s)) return { aiLang: "japanese", code: "ja" };
  if (/[\uac00-\ud7af\u1100-\u11ff]/.test(s)) return { aiLang: "korean", code: "ko" };
  if (/[\u0400-\u04ff]/.test(s)) return { aiLang: "russian", code: "ru" };
  if (/[\u0600-\u06ff]/.test(s)) return { aiLang: "arabic", code: "ar" };
  if (/[\u0e00-\u0e7f]/.test(s)) return { aiLang: "thai", code: "th" };
  if (/[\u0370-\u03ff]/.test(s)) return { aiLang: "greek", code: "el" };

  const low = ` ${s.toLowerCase()} `;
  const score = (/** @type {RegExp} */ re) => (low.match(re) || []).length;
  const candidates = [
    { aiLang: "german", code: "de", pts: score(/[äöüß]/g) * 2 + score(/\b(der|die|das|und|ist|nicht|bitte|ihre|ihr|für|mit|von|sie|ein|eine|konto|bestätigen)\b/g) },
    { aiLang: "french", code: "fr", pts: score(/[àâçéèêëîïôùûüœ]/g) * 2 + score(/\b(bonjour|merci|votre|vous|pour|avec|dans|est|les|des|une|compte|confirmer|cliquez)\b/g) },
    { aiLang: "spanish", code: "es", pts: score(/[ñ¡¿áíóú]/g) * 2 + score(/\b(hola|gracias|para|usted|correo|cuenta|confirmar|código|por|con|los|las|una|este)\b/g) },
    { aiLang: "portuguese", code: "pt", pts: score(/[ãõçêáéíóú]/g) * 2 + score(/\b(olá|obrigado|você|para|não|conta|confirmar|código|seu|sua|com|uma|este)\b/g) },
    { aiLang: "italian", code: "it", pts: score(/[àèéìòù]/g) * 2 + score(/\b(ciao|grazie|per|vostro|questa|questo|account|conferma|codice|con|una|degli)\b/g) },
  ];
  candidates.sort((a, b) => b.pts - a.pts);
  if (candidates[0].pts >= 3) return { aiLang: candidates[0].aiLang, code: candidates[0].code };
  return { aiLang: "english", code: "en" };
}

/**
 * Translate a short snippet using Workers AI (primary).
 * External Google Translate fallback is strictly opt-in (`ALLOW_GOOGLE_TRANSLATE_FALLBACK=1`)
 * and never executes when `ENABLE_TRANSLATE=0`.
 * @param {string} text
 * @param {string} [targetLang="zh-CN"]
 * @param {import("../types.js").EdgePostEnv | null} [env=null]
 * @param {{ aiLang: string, code: string } | null} [hintLang=null]
 * @returns {Promise<{ text: string, lang: string }>}
 */
export async function googleTranslateRaw(text, targetLang = "zh-CN", env = null, hintLang = null) {
  let lastErr = null;
  if (env && String(env.ENABLE_TRANSLATE || "1") === "0") {
    throw new Error("translation disabled (ENABLE_TRANSLATE=0)");
  }
  const cleanText = String(text || "").replace(/[\u00a0\u2007\u200b-\u200f\u034f\u00ad\ufeff]+/g, " ").trim();
  if (!cleanText) return { text: "", lang: "" };
  const det = hintLang || detectSourceLang(cleanText);

  // 1) Primary: Cloudflare Workers AI (@cf/meta/m2m100-1.2b) — native edge, zero third-party data transfer
  if (env && env.AI) {
    try {
      const aiRes = await env.AI.run("@cf/meta/m2m100-1.2b", {
        text: cleanText.slice(0, 1800),
        source_lang: det.aiLang,
        target_lang: "chinese",
      });
      const out = String(aiRes?.translated_text || "").trim();
      if (out) return { text: out, lang: det.code };
    } catch (aiErr) {
      lastErr = aiErr;
    }
  }

  // 2) Opt-in external fallback: Google Translate free endpoint (NEVER used unless explicitly opted in)
  const allowExternalFallback = Boolean(env && String(env.ALLOW_GOOGLE_TRANSLATE_FALLBACK || "0") === "1");
  if (!allowExternalFallback) {
    throw lastErr || new Error("Workers AI binding unavailable (set [ai] binding or opt in via ALLOW_GOOGLE_TRANSLATE_FALLBACK=1)");
  }

  try {
    const qs = new URLSearchParams({
      client: "gtx",
      sl: "auto",
      tl: targetLang,
      dt: "t",
      q: cleanText.slice(0, 1200),
    }).toString();
    const res = await fetch(`https://translate.googleapis.com/translate_a/single?${qs}`, {
      method: "GET",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125.0.0.0 Safari/537.36",
      },
      signal: AbortSignal.timeout(3500),
    });
    if (!res.ok) throw new Error(`google translate HTTP ${res.status}`);
    const data = await res.json();
    const translated = Array.isArray(data?.[0])
      ? data[0].map((seg) => (Array.isArray(seg) && typeof seg[0] === "string" ? seg[0] : "")).join("")
      : "";
    const lang = typeof data?.[2] === "string" ? data[2] : det.code;
    if (translated) return { text: translated, lang };
    throw new Error("google translate empty output");
  } catch (err) {
    lastErr = lastErr
      ? new Error(`CF-AI: ${String(lastErr?.message || lastErr)} | G: ${String(err?.message || err)}`)
      : err;
  }
  throw lastErr || new Error("translation failed");
}

/**
 * Translate multi-line plain text in up to 5 chunks.
 * @param {string} text
 * @param {string} [targetLang="zh-CN"]
 * @param {import("../types.js").EdgePostEnv | null} [env=null]
 * @param {{ aiLang: string, code: string } | null} [hintLang=null]
 * @returns {Promise<{ text: string, lang: string }>}
 */
export async function translatePlainText(text, targetLang = "zh-CN", env = null, hintLang = null) {
  const src = String(text || "").replace(/[\u00a0\u2007\u200b-\u200f\u034f\u00ad\ufeff]+/g, " ").trim();
  if (!src || !needsTranslation(src)) {
    return { text: src, lang: src ? "zh" : "" };
  }
  const det = hintLang || detectSourceLang(src);
  const maxChunk = 1200;
  /** @type {string[]} */
  const chunks = [];
  let cur = "";
  for (const line of src.split("\n")) {
    if (cur.length + line.length + 1 > maxChunk && cur) {
      chunks.push(cur);
      cur = line;
    } else {
      cur = cur ? `${cur}\n${line}` : line;
    }
  }
  if (cur) chunks.push(cur);

  const limited = chunks.slice(0, 5);
  let detectedLang = det.code;
  const out = await Promise.all(
    limited.map(async (chunk) => {
      const r = await googleTranslateRaw(chunk, targetLang, env, det);
      if (r.lang) detectedLang = r.lang;
      return r.text || chunk;
    })
  );
  if (chunks.length > 5) {
    out.push("\n\n[其余过长正文保留原文]\n" + chunks.slice(5).join("\n"));
  }
  return { text: out.join("\n"), lang: detectedLang || "en" };
}

/**
 * Deduplicate and batch-translate a list of short text lines.
 * @param {string[]} lines
 * @param {string} [targetLang="zh-CN"]
 * @param {import("../types.js").EdgePostEnv | null} [env=null]
 * @param {{ aiLang: string, code: string } | null} [hintLang=null]
 * @returns {Promise<{ lines: string[], lang: string, translatedCount: number }>}
 */
export async function translateLineList(lines, targetLang = "zh-CN", env = null, hintLang = null) {
  const sanitized = lines.map((l) =>
    String(l || "")
      .replace(/[\u00a0\u2007\u200b-\u200f\u034f\u00ad\ufeff]+/g, " ")
      .replace(/[\r\n]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
  );
  const result = [...sanitized];
  const det = hintLang || detectSourceLang(sanitized.join(" "));
  let detectedLang = det.code;
  let translatedCount = 0;

  /** @type {Map<string, number[]>} */
  const uniqueMap = new Map();
  for (let i = 0; i < sanitized.length; i++) {
    const s = sanitized[i];
    if (!needsTranslation(s)) continue;
    const key = s.slice(0, 500);
    if (!uniqueMap.has(key)) uniqueMap.set(key, []);
    uniqueMap.get(key)?.push(i);
  }

  const entries = [...uniqueMap.entries()].slice(0, 28);
  const concurrency = 6;
  for (let i = 0; i < entries.length; i += concurrency) {
    const slice = entries.slice(i, i + concurrency);
    await Promise.all(
      slice.map(async ([srcText, idxs]) => {
        try {
          const lineHint = hintLang || detectSourceLang(srcText);
          const r = await googleTranslateRaw(srcText, targetLang, env, lineHint);
          if (r.lang) detectedLang = r.lang;
          const out = String(r.text || "").trim();
          if (out) {
            for (const idx of idxs) result[idx] = out;
            translatedCount += idxs.length;
          }
        } catch {
          // keep original
        }
      })
    );
  }
  return { lines: result, lang: detectedLang || "en", translatedCount };
}

/**
 * Translate action link labels into Chinese while preserving URLs.
 * @param {any[]} links
 * @param {import("../types.js").EdgePostEnv | null} [env=null]
 * @param {{ aiLang: string, code: string } | null} [hintLang=null]
 */
export async function translateActionLinkLabels(links, env = null, hintLang = null) {
  if (!Array.isArray(links) || !links.length) return { links, changed: false };
  /** @type {Array<{ idx: number, label: string }>} */
  const targets = [];
  for (let i = 0; i < links.length; i++) {
    const lk = links[i];
    if (lk && lk.is_action && lk.label && !lk.label_zh && needsTranslation(lk.label)) {
      targets.push({ idx: i, label: lk.label });
    }
  }
  if (!targets.length) return { links, changed: false };
  const { lines, translatedCount } = await translateLineList(
    targets.map((t) => t.label),
    "zh-CN",
    env,
    hintLang
  );
  if (!translatedCount) return { links, changed: false };
  const cloned = links.map((lk) => ({ ...lk }));
  for (let k = 0; k < targets.length; k++) {
    const zh = lines[k];
    if (zh && zh !== targets[k].label) {
      cloned[targets[k].idx].label_zh = zh;
    }
  }
  return { links: cloned, changed: true };
}

/**
 * Translate text nodes inside an HTML email while preserving tags, styles, and links.
 * @param {string} rawHtml
 * @param {string} [targetLang="zh-CN"]
 * @param {import("../types.js").EdgePostEnv | null} [env=null]
 * @param {{ aiLang: string, code: string } | null} [hintLang=null]
 */
export async function translateHtmlPreservingStructure(rawHtml, targetLang = "zh-CN", env = null, hintLang = null) {
  const html = String(rawHtml || "");
  const plain = stripHtmlPreservingLinks(html);
  if (!html || !needsTranslation(plain)) {
    return { html, lang: html ? "zh" : "" };
  }
  const det = hintLang || detectSourceLang(plain);
  const tokenRe = /(<!--[\s\S]*?-->|<style\b[^>]*>[\s\S]*?<\/style>|<script\b[^>]*>[\s\S]*?<\/script>|<head\b[^>]*>[\s\S]*?<\/head>|<title\b[^>]*>[\s\S]*?<\/title>|<[^>]+>)/gi;
  const parts = html.split(tokenRe);
  /** @type {Array<{ idx: number, text: string, leadSpace: string, tailSpace: string }>} */
  const textSlots = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    if (i % 2 === 1) continue;
    const decoded = decodeHtmlEntities(part);
    const trimmed = decoded.replace(/\s+/g, " ").trim();
    if (!trimmed || !needsTranslation(trimmed)) continue;
    if (/^https?:\/\/\S+$/i.test(trimmed)) continue;
    const leadSpace = /^\s/.test(part) ? " " : "";
    const tailSpace = /\s$/.test(part) ? " " : "";
    textSlots.push({ idx: i, text: trimmed, leadSpace, tailSpace });
  }
  if (!textSlots.length) {
    return { html, lang: "zh" };
  }
  const { lines, lang } = await translateLineList(
    textSlots.map((s) => s.text),
    targetLang,
    env,
    det
  );
  for (let k = 0; k < textSlots.length; k++) {
    const slot = textSlots[k];
    const translated = lines[k];
    if (translated && translated !== slot.text) {
      parts[slot.idx] = slot.leadSpace + escapeHtmlText(translated) + slot.tailSpace;
    }
  }
  return { html: parts.join(""), lang };
}

/**
 * Translate an inbound email row (subject, text, html, action links) and cache back to D1.
 * @param {import("../types.js").D1Database} db
 * @param {Record<string, any>} row
 * @param {boolean} [force=false]
 * @param {import("../types.js").EdgePostEnv | null} [env=null]
 * @param {(row: Record<string, any>) => Record<string, any>} [enrichFn]
 */
export async function translateAndPersistRow(db, row, force = false, env = null, enrichFn = (r) => r) {
  if (!row) return null;
  const hasHtml = Boolean(row.html_body && String(row.html_body).trim());
  const existingLinks = parseLinksJson(row.links_json);
  const hasUntranslatedActionLink = existingLinks.some((lk) => lk && lk.is_action && lk.label && !lk.label_zh && needsTranslation(lk.label));
  const alreadyHasBody = Boolean(row.text_zh && String(row.text_zh).trim());
  const alreadyHasHtml = !hasHtml || Boolean(row.html_zh && String(row.html_zh).trim());
  const alreadyHasSubj = Boolean(row.subject_zh && String(row.subject_zh).trim()) || !needsTranslation(row.subject || "");

  if (!force && alreadyHasBody && alreadyHasHtml && alreadyHasSubj && !hasUntranslatedActionLink) {
    return enrichFn(row);
  }

  const docHint = detectSourceLang(`${row.subject || ""}\n${(row.text_body || "").slice(0, 1200)}`);
  let subjectZh = row.subject_zh || "";
  let textZh = row.text_zh || "";
  let htmlZh = row.html_zh || "";
  let detectedLang = row.detected_lang || "";
  let linksJson = row.links_json || "[]";

  if (force || !subjectZh || subjectZh === row.subject) {
    if (needsTranslation(row.subject || "")) {
      const r = await translatePlainText(row.subject || "", "zh-CN", env, docHint);
      subjectZh = r.text || "";
      if (!detectedLang && r.lang) detectedLang = r.lang;
    } else {
      subjectZh = row.subject || "";
      if (!detectedLang) detectedLang = "zh";
    }
  }

  if (force || !textZh) {
    if (needsTranslation(row.text_body || "")) {
      const r = await translatePlainText(row.text_body || "", "zh-CN", env, docHint);
      textZh = r.text || "";
      if (!detectedLang && r.lang) detectedLang = r.lang;
    } else {
      textZh = row.text_body || "";
      if (!detectedLang) detectedLang = "zh";
    }
  }

  if (hasHtml && (force || !htmlZh)) {
    const r = await translateHtmlPreservingStructure(row.html_body || "", "zh-CN", env, docHint);
    htmlZh = r.html || "";
    if (!detectedLang && r.lang) detectedLang = r.lang;
  }

  if (force || hasUntranslatedActionLink) {
    const lr = await translateActionLinkLabels(existingLinks, env, docHint);
    if (lr.changed) {
      linksJson = JSON.stringify(lr.links).slice(0, 24000);
    }
  }

  const snippetZh = (textZh || "").slice(0, 500);
  await db
    .prepare(
      `UPDATE inbound_emails
       SET subject_zh = ?, snippet_zh = ?, text_zh = ?, html_zh = ?, links_json = ?, detected_lang = ?
       WHERE id = ?`
    )
    .bind(
      subjectZh.slice(0, 500),
      snippetZh,
      textZh.slice(0, 36000),
      htmlZh.slice(0, 200000),
      linksJson,
      detectedLang.slice(0, 24),
      row.id
    )
    .run();

  return enrichFn({
    ...row,
    subject_zh: subjectZh.slice(0, 500),
    snippet_zh: snippetZh,
    text_zh: textZh.slice(0, 36000),
    html_zh: htmlZh.slice(0, 200000),
    links_json: linksJson,
    detected_lang: detectedLang.slice(0, 24),
  });
}
