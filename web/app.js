    // Deployment identity injected by the Worker (see renderIndexHtml).
    const EP = window.__EDGEPOST__ || {};
    const EP_DOMAIN = EP.domain || "example.com";
    const EP_DOMAINS = Array.isArray(EP.domains) && EP.domains.length ? EP.domains : [EP_DOMAIN];
    const EP_FROM_NAME = EP.defaultFromName || "";
    const BASE_TITLE = EP.brandTitle || document.title || "EdgePost";
    const PAGE_SIZE = 30;
    const POLL_MS = 1000;
    const POLL_BACKOFF_TIERS = [
      { afterMs: 0, intervalMs: POLL_MS },
      { afterMs: 60000, intervalMs: 5000 },
      { afterMs: 300000, intervalMs: 15000 },
      { afterMs: 900000, intervalMs: 30000 },
    ];
    const EP_TRANSLATE_ENABLED = EP.translateEnabled !== false;
    const TAB_ID = "t-" + Math.random().toString(36).slice(2, 10);
    const POLL_LEADER_KEY = "edgepost_poll_leader_v1";
    const SYNC_CHANNEL = typeof BroadcastChannel === "function" ? new BroadcastChannel("edgepost_sync_v1") : null;

    let activeTab = "inbox"; // inbox | starred | archive | spam | trash | sent | drafts
    let currentDetail = null;
    let currentSentDetail = null;
    let currentViewMode = "html";
    let currentLangMode = "orig";
    let allowRemoteImages = false;
    let pendingSendFiles = [];
    let forwardAttachments = []; // [{ id, filename, size_bytes, content_type }]
    let replyContext = null;
    let activeDraftId = 0;
    let draftAutoTimer = null;
    let undoTimer = null;
    let undoCountdown = 0;
    let undoPayload = null;

    let inboxItemsCache = [];
    let inboxTotal = 0;
    let inboxHasMore = false;
    let allLabelsCache = [];
    let activeLabelFilter = "";
    let unreadOnly = false;
    let hasAttOnly = false;
    let groupedView = (() => { try { return localStorage.getItem("edgepost_grouped") === "1"; } catch { return false; } })();
    let selectedIds = new Set();
    let focusedIdx = -1;
    let lastKnownMaxId = 0;
    let lastInboxSig = "";
    let lastInboxEtag = "";
    let lastInboxQueryKey = "";
    let lastGeneratedAlias = "";
    let pollTimer = null;
    let pollInFlight = false;
    let lastPollAt = 0;
    let lastActivityAt = Date.now();
    let scheduledPollIntervalMs = POLL_MS;

    let userSettings = {
      default_from_prefix: "dev",
      default_from_name: EP_FROM_NAME,
      signature: "",
      undo_send_seconds: 5,
    };

    let autoTranslate = (() => { try { return localStorage.getItem("edgepost_auto_translate") !== "0"; } catch { return true; } })();
    let autoRefresh = (() => { try { return localStorage.getItem("edgepost_auto_refresh") !== "0"; } catch { return true; } })();
    let desktopNotif = (() => { try { return localStorage.getItem("edgepost_desktop_notif") === "1"; } catch { return false; } })();
    let darkTheme = (() => { try { return localStorage.getItem("edgepost_theme") === "dark"; } catch { return false; } })();
    const $ = (id) => document.getElementById(id);

    function applyTheme() {
      document.documentElement.setAttribute("data-theme", darkTheme ? "dark" : "light");
      $("themeBtn").textContent = darkTheme ? "☀️" : "🌙";
    }
    applyTheme();

    function getSelectedDomain(selectId) {
      if (EP_DOMAINS.length <= 1) return EP_DOMAIN;
      const sel = $(selectId);
      const val = sel && sel.value ? String(sel.value).trim().toLowerCase() : "";
      return EP_DOMAINS.includes(val) ? val : EP_DOMAIN;
    }

    function initDomainSelectors() {
      if (EP_DOMAINS.length <= 1) return;
      const optsHtml = EP_DOMAINS.map((d) => '<option value="' + esc(d) + '">@' + esc(d) + "</option>").join("");
      const fromSel = $("fromDomainSelect");
      const aliasSel = $("aliasDomainSelect");
      if (fromSel) {
        fromSel.innerHTML = optsHtml;
        fromSel.value = EP_DOMAIN;
        fromSel.classList.remove("hidden");
        $("fromDomainStatic")?.classList.add("hidden");
      }
      if (aliasSel) {
        aliasSel.innerHTML = optsHtml;
        aliasSel.value = EP_DOMAIN;
        aliasSel.classList.remove("hidden");
      }
    }
    initDomainSelectors();

    function releasePollLeadership() {
      try {
        const cur = JSON.parse(localStorage.getItem(POLL_LEADER_KEY) || "null");
        if (cur && cur.id === TAB_ID) localStorage.removeItem(POLL_LEADER_KEY);
      } catch {}
    }

    function getCurrentPollIntervalMs() {
      const idleMs = Math.max(0, Date.now() - lastActivityAt);
      let interval = POLL_MS;
      for (const tier of POLL_BACKOFF_TIERS) {
        if (idleMs >= tier.afterMs) interval = tier.intervalMs;
      }
      return interval;
    }

    function markUserActive() {
      const prev = scheduledPollIntervalMs;
      lastActivityAt = Date.now();
      if (autoRefresh && pollTimer && prev > POLL_MS) {
        startAutoPoll();
      }
    }

    function claimOrYieldPollLeader(queryStr) {
      if (!SYNC_CHANNEL) return true;
      try {
        const now = Date.now();
        const leaseMs = Math.max(3200, getCurrentPollIntervalMs() + 2200);
        const cur = JSON.parse(localStorage.getItem(POLL_LEADER_KEY) || "null");
        if (cur && cur.id !== TAB_ID && cur.queryKey === queryStr && now - Number(cur.ts || 0) < leaseMs) {
          return false;
        }
        localStorage.setItem(POLL_LEADER_KEY, JSON.stringify({ id: TAB_ID, queryKey: queryStr, ts: now }));
      } catch {}
      return true;
    }

    window.addEventListener("beforeunload", releasePollLeadership);

    function showToast(msg, ms = 2600) {
      const t = $("toast");
      t.textContent = msg;
      t.classList.remove("hidden");
      clearTimeout(t._timer);
      t._timer = setTimeout(() => t.classList.add("hidden"), ms);
    }

    function esc(s) {
      return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }

    function cleanDisplayText(txt) {
      return String(txt || "")
        .replace(/&mdash;/gi, "—")
        .replace(/&ndash;/gi, "–")
        .replace(/&nbsp;/gi, " ")
        .replace(/&#x27;|&#39;|&apos;/gi, "'")
        .replace(/&quot;/gi, '"')
        .replace(/&amp;/gi, "&")
        .replace(/[\u00a0\u2007\u200b-\u200f\u034f\u00ad\ufeff]+/g, " ")
        .replace(/\r/g, "")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n[ \t]+/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    }

    function linkifyText(txt) {
      const safe = esc(cleanDisplayText(txt));
      return safe.replace(/(https?:\/\/[^\s<>"')\]}]+)/gi, (m) => {
        const clean = m.replace(/[.,;]+$/, "");
        const tail = m.slice(clean.length);
        return '<a href="' + clean + '" target="_blank" rel="noopener noreferrer">' + clean + '</a>' + tail;
      });
    }

    function fmtBytes(n) {
      const b = Number(n || 0);
      if (b < 1024) return b + " B";
      if (b < 1024 * 1024) return (b / 1024).toFixed(1) + " KB";
      return (b / (1024 * 1024)).toFixed(2) + " MB";
    }

    function fileIcon(mime, name) {
      const m = String(mime || "").toLowerCase();
      const fn = String(name || "").toLowerCase();
      if (m.includes("pdf") || fn.endsWith(".pdf")) return "📄";
      if (m.startsWith("image/")) return "🖼";
      if (m.includes("zip") || m.includes("tar") || m.includes("rar") || fn.endsWith(".zip")) return "🗜";
      if (m.includes("sheet") || m.includes("excel") || fn.endsWith(".csv") || fn.endsWith(".xlsx")) return "📊";
      if (m.includes("word") || fn.endsWith(".docx") || fn.endsWith(".doc")) return "📝";
      return "📎";
    }

    function canInlinePreview(mime) {
      const m = String(mime || "").toLowerCase().split(";")[0].trim();
      return m === "application/pdf" || m === "text/plain" || (m.startsWith("image/") && m !== "image/svg+xml");
    }

    function resolveCidImages(rawHtml, inlineCidMap) {
      let html = String(rawHtml || "");
      if (!inlineCidMap || typeof inlineCidMap !== "object") return html;
      const keys = Object.keys(inlineCidMap);
      if (!keys.length) return html;
      return html.replace(/(["']?)cid:([^"'\s)>]+)\1/gi, (full, quote, rawCid) => {
        const key = String(rawCid || "").replace(/^<|>$/g, "").trim().toLowerCase();
        const dataUri = inlineCidMap[key];
        if (!dataUri) return full;
        return quote ? (quote + dataUri + quote) : ('"' + dataUri + '"');
      });
    }

    function wrapHtmlForIframe(rawHtml, allowRemote = false) {
      let cleaned = String(rawHtml || "").replace(/<script[\s\S]*?<\/script>/gi, "");
      let blockedCount = 0;
      const transparentPx = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
      if (!allowRemote) {
        cleaned = cleaned.replace(/(<img\b[^>]*?\s)src\s*=\s*(?:"(https?:\/\/[^"]+)"|'(https?:\/\/[^']+)'|(https?:\/\/[^\s>]+))/gi, (m, pre, u1, u2, u3) => {
          blockedCount += 1;
          const orig = u1 || u2 || u3 || "";
          return pre + 'src="' + transparentPx + '" data-blocked-src="' + esc(orig) + '"';
        });
        cleaned = cleaned.replace(/(<(?:img|source)\b[^>]*?\s)srcset\s*=\s*(?:"([^"]*https?:\/\/[^"]*)"|'([^']*https?:\/\/[^']*)')/gi, (m, pre) => {
          blockedCount += 1;
          return pre + 'data-blocked-srcset="1"';
        });
        cleaned = cleaned.replace(/(<source\b[^>]*?\s)src\s*=\s*(?:"(https?:\/\/[^"]+)"|'(https?:\/\/[^']+)')/gi, (m, pre) => {
          blockedCount += 1;
          return pre + 'data-blocked-src="1"';
        });
        cleaned = cleaned.replace(/(\sbackground\s*=\s*)(?:"(https?:\/\/[^"]+)"|'(https?:\/\/[^']+)')/gi, () => {
          blockedCount += 1;
          return ' data-blocked-bg="1"';
        });
        cleaned = cleaned.replace(/url\(\s*(['"]?)(https?:\/\/[^)'"]+)\1\s*\)/gi, () => {
          blockedCount += 1;
          return "none";
        });
        cleaned = cleaned.replace(/<link\b[^>]*href\s*=\s*(?:"https?:\/\/[^"]+"|'https?:\/\/[^']+')[^>]*>/gi, () => {
          blockedCount += 1;
          return "";
        });
      }
      const csp = allowRemote
        ? "default-src 'none'; img-src https: http: data: blob:; style-src 'unsafe-inline' https: http:; font-src https: http: data:; media-src 'none'; connect-src 'none'; frame-src 'none';"
        : "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:; media-src 'none'; connect-src 'none'; frame-src 'none';";
      const blockedImgCss = allowRemote ? "" : "img[data-blocked-src]{display:inline-block;max-width:100%;background:#f3f4f6;border:1px dashed #d1d5db;min-width:1px;min-height:1px;}";
      const injectHead =
        '<meta http-equiv="Content-Security-Policy" content="' + csp + '" />' +
        '<meta name="referrer" content="no-referrer" />' +
        '<base target="_blank" />' +
        '<style>html,body{margin:0;padding:14px;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Noto Sans SC",sans-serif;font-size:14px;line-height:1.6;color:#111827;background:#ffffff;word-break:break-word;}img{max-width:100%;height:auto;}table{max-width:100%;}a{color:#1d4ed8;}' + blockedImgCss + '</style>';
      const srcdoc = /<head[\s>]/i.test(cleaned)
        ? cleaned.replace(/<head([^>]*)>/i, "<head$1>" + injectHead)
        : "<!doctype html><html><head><meta charset=\"utf-8\" />" + injectHead + "</head><body>" + cleaned + "</body></html>";
      return { srcdoc, blockedCount };
    }

    function fmtTime(ms) {
      if (!ms) return "";
      const d = new Date(Number(ms));
      const pad = (n) => String(n).padStart(2, "0");
      return d.getMonth() + 1 + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
    }

    async function api(path, opts = {}) {
      const res = await fetch(path, {
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
        ...opts,
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        stopAutoPoll();
        $("appView").classList.add("hidden");
        $("loginView").classList.remove("hidden");
        throw new Error("unauthorized");
      }
      if (!res.ok) throw new Error(data.error || (data.result && data.result.message) || ("HTTP " + res.status));
      return data;
    }

    async function copyText(txt, label = "已复制") {
      try {
        await navigator.clipboard.writeText(txt);
        showToast(label + "：" + (txt.length > 48 ? txt.slice(0, 48) + "..." : txt));
      } catch {
        const ta = document.createElement("textarea");
        ta.value = txt;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
        showToast(label);
      }
    }

    async function generateRandomAlias() {
      const rawNoteInput = ($("aliasNoteInput").value || "").trim();
      const rawNote = rawNoteInput.toLowerCase().replace(/[^a-z0-9._-]+/g, "").slice(0, 16);
      const words = ["alex", "nova", "ryan", "luna", "echo", "zen", "kai", "milo", "sage", "iris", "leo", "aria"];
      const chars = "abcdefghjkmnpqrstuvwxyz23456789";
      const randStr = (n) => {
        let s = "";
        for (let i = 0; i < n; i++) s += chars[Math.floor(Math.random() * chars.length)];
        return s;
      };
      const base = rawNote || words[Math.floor(Math.random() * words.length)];
      const chosenDomain = getSelectedDomain("aliasDomainSelect");
      const addr = base + "-" + randStr(5) + "@" + chosenDomain;
      lastGeneratedAlias = addr;
      $("aliasAddrText").textContent = addr;
      $("aliasResultWrap").classList.remove("hidden");
      copyText(addr, "新邮箱已生成入账并复制");
      try {
        await api("/aliases", { method: "POST", body: JSON.stringify({ address: addr, domain: chosenDomain, note: rawNoteInput || "快速生成" }) });
      } catch {}
    }

    function syncTopToggles() {
      $("autoTransBtn").textContent = autoTranslate ? "🌐 自动译：开" : "🌐 自动译：关";
      $("autoTransBtn").classList.toggle("btn-toggle-on", autoTranslate);
      const curSec = Math.round(getCurrentPollIntervalMs() / 1000);
      $("autoRefreshBtn").textContent = autoRefresh ? ("⚡ " + curSec + "s智能刷新") : "⚡ 刷新：关";
      $("autoRefreshBtn").classList.toggle("btn-toggle-on", autoRefresh);
      $("desktopNotifBtn").textContent = desktopNotif ? "🔔 通知：开" : "🔔 通知：关";
      $("desktopNotifBtn").classList.toggle("btn-toggle-on", desktopNotif);
      $("groupedToggleBtn").classList.toggle("active", groupedView);
      $("hasAttOnlyBtn").classList.toggle("active", hasAttOnly);
      $("unreadOnlyBtn").classList.toggle("active", unreadOnly);
    }

    function fireDesktopNotification(mail) {
      if (!desktopNotif || typeof Notification === "undefined" || Notification.permission !== "granted") return;
      try {
        const subj = (autoTranslate && mail.subject_zh) ? mail.subject_zh : (mail.subject || "新邮件");
        const body = (mail.otp_code ? ("验证码: " + mail.otp_code + " · ") : "") + "发件: " + (mail.sender || "");
        const n = new Notification("📩 " + subj.slice(0, 60), { body, tag: "edgepost-" + mail.id });
        n.onclick = () => { window.focus(); openDetail(mail.id); n.close(); };
      } catch {}
    }

    function isFolderTab(tab) {
      return ["inbox", "starred", "archive", "spam", "trash"].includes(tab);
    }

    function updateFolderCounts(counts = {}) {
      const setCnt = (id, n) => {
        const el = $(id);
        if (!el) return;
        const v = Number(n || 0);
        if (v > 0) { el.textContent = String(v); el.classList.remove("hidden"); }
        else { el.classList.add("hidden"); }
      };
      setCnt("unreadBadge", counts.inbox_unread);
      setCnt("cntStarred", counts.starred);
      setCnt("cntArchive", counts.archive);
      setCnt("cntSpam", counts.spam);
      setCnt("cntTrash", counts.trash);
      setCnt("cntDrafts", counts.drafts);
      $("unreadOnlyBtn").textContent = unreadOnly ? "✓ 只看未读" : ("只看未读" + (counts.inbox_unread > 0 ? " (" + counts.inbox_unread + ")" : ""));
    }

    function renderLabelFilterChips() {
      const wrap = $("labelChipsWrap");
      if (!allLabelsCache.length) { wrap.innerHTML = ""; return; }
      wrap.innerHTML = allLabelsCache.map((lb) => (
        '<button type="button" class="chip' + (activeLabelFilter === lb ? ' active' : '') + '" data-label-filter="' + esc(lb) + '">🏷️ ' + esc(lb) + '</button>'
      )).join("");
      wrap.querySelectorAll("[data-label-filter]").forEach((b) => {
        b.addEventListener("click", () => {
          const lb = b.dataset.labelFilter;
          activeLabelFilter = activeLabelFilter === lb ? "" : lb;
          inboxItemsCache = [];
          lastInboxSig = "";
          loadInbox();
        });
      });
    }

    function syncBatchButtons() {
      const visibleIds = inboxItemsCache.map((x) => x.id);
      selectedIds = new Set([...selectedIds].filter((id) => visibleIds.includes(id)));
      const cnt = selectedIds.size;
      $("selCountText").textContent = "已选 " + cnt;
      $("selectAllChk").checked = visibleIds.length > 0 && cnt === visibleIds.length;
      const inTrash = activeTab === "trash";
      const inSpam = activeTab === "spam";
      const inArchive = activeTab === "archive";
      $("batchReadBtn").disabled = cnt === 0;
      $("batchStarBtn").disabled = cnt === 0;
      $("batchArchiveBtn").disabled = cnt === 0;
      $("batchLabelBtn").disabled = cnt === 0;
      $("batchRestoreBtn").disabled = cnt === 0;
      $("batchDelBtn").disabled = cnt === 0;

      $("batchArchiveBtn").classList.toggle("hidden", inTrash || inArchive);
      $("batchRestoreBtn").classList.toggle("hidden", !(inTrash || inSpam || inArchive));
      $("batchRestoreBtn").textContent = inTrash ? "♻️ 还原" : "📥 移回收件箱";
      $("batchDelBtn").textContent = inTrash ? "❌ 彻底删除" : "🗑️ 移回收站";
      $("emptyTrashBtn").classList.toggle("hidden", !inTrash);
      $("cleanOldBtn").classList.toggle("hidden", inTrash);
      $("markAllReadBtn").classList.toggle("hidden", inTrash);
    }

    function buildInboxSig(items, total, unreadCount, counts) {
      return activeTab + "|" + total + "|" + unreadCount + "|" + JSON.stringify(counts || {}) + "|" +
        items.map((x) => [x.id, x.is_read ? 1 : 0, x.is_starred ? 1 : 0, x.folder || "", (x.labels || []).join(";"), x.attachment_count || 0, x.thread_count || 1, x.subject_zh || "", x.snippet_zh || ""].join(":")).join(",");
    }

    function renderInboxCards(items) {
      const box = $("mailList");
      if (!items.length) {
        const emptyHints = {
          inbox: "收件箱暂无匹配邮件（发到任意 xxx@" + EP_DOMAIN + " 都会自动入库）",
          starred: "暂无标星邮件（点击邮件左侧 ☆ 即可收藏）",
          archive: "归档区暂无邮件",
          spam: "垃圾箱空空如也",
          trash: "回收站为空",
        };
        box.innerHTML = '<div class="empty-state">' + (emptyHints[activeTab] || "暂无邮件") + '</div>';
        syncBatchButtons();
        return;
      }
      box.innerHTML = items.map((it, idx) => {
        const pills = [];
        if (it.otp_code) {
          pills.push('<button type="button" class="otp-pill" data-otp="' + esc(it.otp_code) + '">验证码 ' + esc(it.otp_code) + ' · 复制</button>');
        }
        if (it.action_link && it.action_link.url) {
          const lbl = (autoTranslate && it.action_link.label_zh) ? it.action_link.label_zh : (it.action_link.label || "打开操作链接");
          pills.push('<a class="link-pill" href="' + esc(it.action_link.url) + '" target="_blank" rel="noopener noreferrer" data-stop="1">🔗 ' + esc(lbl) + ' ↗</a>');
        }
        const useZhSubj = autoTranslate && it.subject_zh && it.subject_zh.trim() && it.subject_zh.trim() !== (it.subject || "").trim();
        const showSubj = useZhSubj ? it.subject_zh : (it.subject || "(无主题)");
        const showSnip = (autoTranslate && it.snippet_zh && it.snippet_zh.trim()) ? it.snippet_zh : (it.snippet || "");
        const checked = selectedIds.has(it.id) ? " checked" : "";
        const labelsHtml = (it.labels || []).map((lb) => '<span class="label-pill">🏷️ ' + esc(lb) + '</span>').join("");
        const authBadge = it.auth_verdict === "fail" ? '<span class="auth-badge-warn">⚠️ 发件验证异常</span>' : "";
        return (
          '<article class="mail-item' + (it.is_read ? '' : ' unread') + (idx === focusedIdx ? ' focused' : '') + '" data-id="' + it.id + '" data-idx="' + idx + '">' +
            '<div class="mail-left-col">' +
              '<input type="checkbox" class="mail-check" data-id="' + it.id + '"' + checked + ' aria-label="选中" />' +
              '<button type="button" class="star-btn' + (it.is_starred ? ' starred' : '') + '" data-star-id="' + it.id + '" data-starred="' + (it.is_starred ? '1' : '0') + '" title="标星/取消">' + (it.is_starred ? '★' : '☆') + '</button>' +
            '</div>' +
            '<div class="mail-content">' +
              '<div class="mail-top">' +
                '<span class="mail-badges">' +
                  (it.is_read ? '' : '<span class="unread-dot">未读</span>') +
                  '<span class="mail-to">' + esc(it.recipient) + '</span>' +
                  (it.thread_count > 1 ? '<span class="thread-badge">💬 ' + it.thread_count + ' 封</span>' : '') +
                  (it.has_html ? '<span class="html-badge">HTML</span>' : '') +
                  (it.attachment_count > 0 ? '<span class="att-badge">📎 ' + it.attachment_count + '</span>' : '') +
                  (useZhSubj ? '<span class="trans-badge">译</span>' : '') +
                  authBadge +
                  labelsHtml +
                '</span>' +
                '<span class="mail-time">' + fmtTime(it.received_at) + '</span>' +
              '</div>' +
              '<div class="mail-subj">' + esc(showSubj) + '</div>' +
              (useZhSubj ? '<div class="mail-subj-orig">原题：' + esc(it.subject) + '</div>' : '') +
              '<div class="mail-from">发件：' + esc(it.sender) + '</div>' +
              (pills.length ? '<div class="otp-bar">' + pills.join("") + '</div>' : '') +
              (showSnip ? '<div class="mail-snippet">' + esc(showSnip) + '</div>' : '') +
            '</div>' +
          '</article>'
        );
      }).join("");

      box.querySelectorAll(".mail-check").forEach((chk) => {
        chk.addEventListener("click", (e) => e.stopPropagation());
        chk.addEventListener("change", () => {
          const id = Number(chk.dataset.id);
          if (chk.checked) selectedIds.add(id); else selectedIds.delete(id);
          syncBatchButtons();
        });
      });
      box.querySelectorAll("[data-star-id]").forEach((btn) => {
        btn.addEventListener("click", async (e) => {
          e.stopPropagation();
          const id = Number(btn.dataset.starId);
          const next = btn.dataset.starred !== "1";
          await toggleStar([id], next);
        });
      });
      box.querySelectorAll(".otp-pill").forEach((btn) => {
        btn.addEventListener("click", (e) => { e.stopPropagation(); copyText(btn.dataset.otp, "验证码已复制"); });
      });
      box.querySelectorAll("[data-stop]").forEach((el) => {
        el.addEventListener("click", (e) => e.stopPropagation());
      });
      box.querySelectorAll(".mail-item").forEach((el) => {
        el.addEventListener("click", () => {
          focusedIdx = Number(el.dataset.idx);
          openDetail(el.dataset.id);
        });
      });
      syncBatchButtons();
    }

    async function toggleStar(ids, isStarred) {
      try {
        await api("/messages/star", { method: "POST", body: JSON.stringify({ ids, is_starred: isStarred }) });
        for (const it of inboxItemsCache) {
          if (ids.includes(it.id)) it.is_starred = isStarred;
        }
        if (currentDetail && ids.includes(currentDetail.id)) {
          currentDetail.is_starred = isStarred;
          $("mStarBtn").textContent = isStarred ? "★ 已标星" : "☆ 标星";
        }
        lastInboxSig = "";
        renderInboxCards(inboxItemsCache);
        loadInbox({ silent: true });
      } catch (err) {
        showToast("标星失败：" + err.message);
      }
    }

    async function moveMessages(ids, folder) {
      try {
        await api("/messages/move", { method: "POST", body: JSON.stringify({ ids, folder }) });
        selectedIds.clear();
        inboxItemsCache = [];
        lastInboxSig = "";
        const names = { inbox: "收件箱", archive: "归档", spam: "垃圾箱", trash: "回收站" };
        showToast("已移动 " + ids.length + " 封邮件至" + (names[folder] || folder));
        loadInbox();
      } catch (err) {
        showToast("移动失败：" + err.message);
      }
    }

    async function backfillInboxTranslations(items) {
      if (!autoTranslate || !EP_TRANSLATE_ENABLED) return;
      const missingIds = items
        .filter((it) => it.needs_translation && (!it.subject_zh || !it.snippet_zh || (it.action_link && it.action_link.label && !it.action_link.label_zh)))
        .slice(0, 8)
        .map((it) => it.id);
      if (!missingIds.length) return;
      try {
        const res = await api("/translate-batch", { method: "POST", body: JSON.stringify({ ids: missingIds }) });
        const map = res.results || {};
        let changed = false;
        for (const it of inboxItemsCache) {
          const hit = map[it.id] || map[String(it.id)];
          if (hit) {
            if (hit.subject_zh) it.subject_zh = hit.subject_zh;
            if (hit.snippet_zh) it.snippet_zh = hit.snippet_zh;
            if (hit.action_label_zh && it.action_link) it.action_link.label_zh = hit.action_label_zh;
            if (hit.detected_lang) it.detected_lang = hit.detected_lang;
            changed = true;
          }
        }
        if (changed && isFolderTab(activeTab)) renderInboxCards(inboxItemsCache);
      } catch {}
    }

    function updatePaginationUI() {
      const wrap = $("loadMoreWrap");
      const remain = Math.max(inboxTotal - inboxItemsCache.length, 0);
      if (isFolderTab(activeTab) && inboxHasMore && remain > 0) {
        $("loadMoreBtn").textContent = "加载更多（已显示 " + inboxItemsCache.length + " / 共 " + inboxTotal + " 封）";
        wrap.classList.remove("hidden");
      } else {
        wrap.classList.add("hidden");
      }
    }

    function applyInboxData(data, opts = {}) {
      const silent = Boolean(opts.silent);
      const append = Boolean(opts.append);
      const items = data.items || [];
      const total = Number(data.total ?? items.length);
      const unreadCount = Number(data.unread_count ?? 0);
      inboxTotal = total;
      inboxHasMore = Boolean(data.has_more);
      if (Array.isArray(data.all_labels)) {
        allLabelsCache = data.all_labels;
        renderLabelFilterChips();
      }
      updateFolderCounts(data.counts || { inbox_unread: unreadCount });
      $("listCount").textContent = "共 " + total + " 封" + (activeTab === "inbox" && unreadCount > 0 ? "（" + unreadCount + " 未读）" : "");

      if (append) {
        const existing = new Set(inboxItemsCache.map((x) => x.id));
        for (const it of items) { if (!existing.has(it.id)) inboxItemsCache.push(it); }
        lastInboxSig = buildInboxSig(inboxItemsCache, total, unreadCount, data.counts);
        renderInboxCards(inboxItemsCache);
        updatePaginationUI();
        backfillInboxTranslations(items);
        return;
      }

      const newestId = (activeTab === "inbox" && items.length) ? Math.max(...items.map((x) => x.id)) : 0;
      const isBrandNew = activeTab === "inbox" && silent && lastKnownMaxId > 0 && newestId > lastKnownMaxId;
      if (newestId > lastKnownMaxId) lastKnownMaxId = newestId;

      const sig = buildInboxSig(items, total, unreadCount, data.counts);
      if (silent && sig === lastInboxSig) {
        updatePaginationUI();
        return;
      }
      lastInboxSig = sig;
      inboxItemsCache = items;
      if (focusedIdx >= items.length) focusedIdx = items.length - 1;
      renderInboxCards(items);
      updatePaginationUI();
      backfillInboxTranslations(items);

      if (isBrandNew) {
        markUserActive();
        const topMail = items[0];
        const subj = (autoTranslate && topMail.subject_zh) ? topMail.subject_zh : (topMail.subject || "新邮件");
        const otpHint = topMail.otp_code ? (" · 验证码 " + topMail.otp_code) : "";
        showToast("📩 收到新邮件：" + subj.slice(0, 32) + otpHint, 4500);
        document.title = "[新邮件" + (topMail.otp_code ? " " + topMail.otp_code : "") + "] " + BASE_TITLE;
        fireDesktopNotification(topMail);
      }
    }

    function buildCurrentInboxQueryStr(append = false) {
      const q = $("searchInput").value.trim();
      const limit = append ? PAGE_SIZE : Math.max(PAGE_SIZE, inboxItemsCache.length || PAGE_SIZE);
      const offset = append ? inboxItemsCache.length : 0;
      const params = new URLSearchParams({ folder: activeTab, limit: String(limit), offset: String(offset) });
      if (q) params.set("q", q);
      if (unreadOnly) params.set("unread", "1");
      if (hasAttOnly) params.set("has_attachment", "1");
      if (activeLabelFilter) params.set("label", activeLabelFilter);
      if (groupedView) params.set("grouped", "1");
      return params.toString();
    }

    if (SYNC_CHANNEL) {
      SYNC_CHANNEL.onmessage = (ev) => {
        const msg = ev && ev.data;
        if (!msg || msg.sender === TAB_ID || msg.type !== "inbox_data") return;
        if (!isFolderTab(activeTab) || $("appView").classList.contains("hidden")) return;
        const myQuery = buildCurrentInboxQueryStr(false);
        if (msg.queryKey !== myQuery) return;
        lastInboxEtag = msg.etag || "";
        lastInboxQueryKey = msg.queryKey;
        lastPollAt = Date.now();
        applyInboxData(msg.data, { silent: true, append: false });
      };
    }

    async function loadInbox(opts = {}) {
      const silent = Boolean(opts.silent);
      const append = Boolean(opts.append);
      if (silent && pollInFlight) return;
      if (!isFolderTab(activeTab)) return;
      const q = $("searchInput").value.trim();
      const queryStr = buildCurrentInboxQueryStr(append);
      // Coalesce silent 1-second polls across sibling browser tabs via BroadcastChannel leader lease
      if (silent && !append && !claimOrYieldPollLeader(queryStr)) {
        lastPollAt = Date.now();
        return;
      }
      pollInFlight = true;
      lastPollAt = Date.now();
      const box = $("mailList");
      $("clearSearchBtn").classList.toggle("hidden", !q && !unreadOnly && !hasAttOnly && !activeLabelFilter);
      if (!silent && !append) {
        box.innerHTML = '<div class="empty-state">正在读取云端邮件...</div>';
      }
      try {
        const reqHeaders = { "Content-Type": "application/json" };
        if (silent && !append && lastInboxEtag && lastInboxQueryKey === queryStr) {
          reqHeaders["If-None-Match"] = lastInboxEtag;
        }
        const res = await fetch("/inbox?" + queryStr, {
          credentials: "same-origin",
          headers: reqHeaders,
        });
        if (res.status === 401) {
          stopAutoPoll();
          releasePollLeadership();
          lastInboxEtag = "";
          lastInboxQueryKey = "";
          $("appView").classList.add("hidden");
          $("loginView").classList.remove("hidden");
          throw new Error("unauthorized");
        }
        if (res.status === 304) {
          return;
        }
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || (data.result && data.result.message) || ("HTTP " + res.status));
        if (!append) {
          lastInboxEtag = res.headers.get("ETag") || "";
          lastInboxQueryKey = queryStr;
          if (SYNC_CHANNEL) {
            try {
              SYNC_CHANNEL.postMessage({ type: "inbox_data", sender: TAB_ID, queryKey: queryStr, etag: lastInboxEtag, data });
            } catch {}
          }
        }
        applyInboxData(data, { silent, append });
      } catch (err) {
        if (!silent && err.message !== "unauthorized") {
          box.innerHTML = '<div class="empty-state" style="color:var(--err)">加载失败：' + esc(err.message) + '</div>';
        }
      } finally {
        pollInFlight = false;
      }
    }

    function scheduleNextPoll() {
      stopAutoPoll();
      if (!autoRefresh) return;
      const interval = getCurrentPollIntervalMs();
      scheduledPollIntervalMs = interval;
      if ($("autoRefreshBtn")) {
        $("autoRefreshBtn").textContent = "⚡ " + Math.round(interval / 1000) + "s智能刷新";
      }
      pollTimer = setTimeout(async () => {
        pollTimer = null;
        if (!autoRefresh) return;
        if (!document.hidden && isFolderTab(activeTab) && !$("appView").classList.contains("hidden")) {
          await loadInbox({ silent: true });
        }
        scheduleNextPoll();
      }, interval);
    }
    function startAutoPoll() {
      scheduleNextPoll();
    }
    function stopAutoPoll() {
      if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    }

    async function loadSent() {
      const box = $("mailList");
      $("loadMoreWrap").classList.add("hidden");
      box.innerHTML = '<div class="empty-state">正在读取云端已发送记录...</div>';
      try {
        const data = await api("/sent");
        const items = data.items || [];
        $("listCount").textContent = "共 " + items.length + " 封";
        if (!items.length) {
          box.innerHTML = '<div class="empty-state">云端暂无已发送记录</div>';
          return;
        }
        box.innerHTML = items.map((it) => {
          const toStr = Array.isArray(it.to) ? it.to.join(", ") : (it.recipients || "");
          const ccStr = Array.isArray(it.cc) ? it.cc.join(", ") : (it.cc || "");
          const bccStr = Array.isArray(it.bcc) ? it.bcc.join(", ") : (it.bcc || "");
          const atts = Array.isArray(it.attachments) ? it.attachments : [];
          return (
            '<article class="mail-item" data-sent-id="' + (it.id || 0) + '">' +
              '<div class="mail-content">' +
                '<div class="mail-top">' +
                  '<span class="mail-badges">' +
                    '<span class="mail-to">发自：' + esc(it.from || it.sender) + '</span>' +
                    (it.scheduled_at ? '<span class="thread-badge">⏰ 定时 ' + esc(it.scheduled_at) + '</span>' : '') +
                    (it.in_reply_to ? '<span class="thread-badge">↩️ 回复</span>' : '') +
                    (it.has_html ? '<span class="html-badge">HTML</span>' : '') +
                    (atts.length ? '<span class="att-badge">📎 ' + atts.length + '</span>' : '') +
                  '</span>' +
                  '<span class="mail-time">' + fmtTime(it.sent_at) + '</span>' +
                '</div>' +
                '<div class="mail-subj">' + esc(it.subject) + '</div>' +
                '<div class="mail-from">发给：' + esc(toStr) +
                  (ccStr ? ' · CC：' + esc(ccStr) : '') +
                  (bccStr ? ' · BCC：' + esc(bccStr) : '') +
                  ' · 回执：' + esc(it.receipt_id || "-") +
                '</div>' +
                (atts.length ? '<div class="otp-bar">' + atts.map((a) => '<span class="att-badge">' + fileIcon(a.content_type, a.filename) + ' ' + esc(a.filename) + (a.size_bytes ? ' (' + fmtBytes(a.size_bytes) + ')' : '') + '</span>').join("") + '</div>' : '') +
                '<div class="mail-snippet">' + esc(it.text || it.text_body || "") + '</div>' +
              '</div>' +
            '</article>'
          );
        }).join("");
        box.querySelectorAll("[data-sent-id]").forEach((el) => {
          const sid = Number(el.dataset.sentId);
          if (sid > 0) el.addEventListener("click", () => openSentDetail(sid));
        });
      } catch (err) {
        if (err.message !== "unauthorized") {
          box.innerHTML = '<div class="empty-state" style="color:var(--err)">加载失败：' + esc(err.message) + '</div>';
        }
      }
    }

    async function openSentDetail(sid) {
      try {
        const res = await api("/sent/" + sid);
        const it = res.item;
        currentSentDetail = it;
        $("smSubject").textContent = it.subject || "(无主题)";
        $("smMeta").innerHTML =
          "<div><strong>发件人：</strong>" + esc(it.sender) + "</div>" +
          "<div><strong>收件人：</strong>" + esc(it.recipients) + "</div>" +
          (it.cc ? "<div><strong>抄送 CC：</strong>" + esc(it.cc) + "</div>" : "") +
          (it.bcc ? "<div><strong>密送 BCC：</strong>" + esc(it.bcc) + "</div>" : "") +
          (it.scheduled_at ? "<div><strong>定时发送：</strong>⏰ " + esc(it.scheduled_at) + "</div>" : "") +
          "<div><strong>时间：</strong>" + new Date(Number(it.sent_at)).toLocaleString() + " · <strong>回执：</strong>" + esc(it.receipt_id || "-") + "</div>";
        const atts = Array.isArray(it.attachments) ? it.attachments : [];
        if (atts.length) {
          $("smAttachWrap").innerHTML =
            '<div class="attach-title">📎 已发附件清单（共 ' + atts.length + ' 个）</div>' +
            '<div class="attach-grid">' + atts.map((a) => '<div class="attach-card"><span>' + fileIcon(a.content_type, a.filename) + '</span><div class="attach-info"><div class="attach-fname">' + esc(a.filename) + '</div><div class="attach-meta">' + fmtBytes(a.size_bytes) + '</div></div></div>').join("") + '</div>';
          $("smAttachWrap").classList.remove("hidden");
        } else {
          $("smAttachWrap").classList.add("hidden");
        }
        if (it.html_body && String(it.html_body).trim()) {
          $("smHtmlFrame").srcdoc = wrapHtmlForIframe(it.html_body, false).srcdoc;
          $("smHtmlFrame").classList.remove("hidden");
          $("smBody").classList.add("hidden");
        } else {
          $("smHtmlFrame").classList.add("hidden");
          $("smBody").innerHTML = linkifyText(it.text_body || "");
          $("smBody").classList.remove("hidden");
        }
        $("sentDetailModal").classList.remove("hidden");
      } catch (err) {
        showToast("加载已发详情失败：" + err.message);
      }
    }

    async function loadDrafts() {
      const box = $("mailList");
      $("loadMoreWrap").classList.add("hidden");
      box.innerHTML = '<div class="empty-state">正在加载云端草稿箱...</div>';
      try {
        const data = await api("/drafts");
        const items = data.items || [];
        $("listCount").textContent = "共 " + items.length + " 份草稿";
        if (!items.length) {
          box.innerHTML = '<div class="empty-state">草稿箱为空（写信时点击「存草稿」或自动保存会出现在这里）</div>';
          return;
        }
        box.innerHTML = items.map((d) => (
          '<article class="mail-item" data-draft-id="' + d.id + '">' +
            '<div class="mail-content">' +
              '<div class="mail-top">' +
                '<span class="mail-badges">' +
                  '<span class="thread-badge">📝 草稿</span>' +
                  '<span class="mail-to">' + esc(d.from_prefix || "dev") + "@" + esc(EP_DOMAIN) + '</span>' +
                  (d.scheduled_at ? '<span class="att-badge">⏰ ' + esc(d.scheduled_at) + '</span>' : '') +
                '</span>' +
                '<div style="display:flex;align-items:center;gap:6px">' +
                  '<span class="mail-time">' + fmtTime(d.updated_at) + '</span>' +
                  '<button type="button" class="btn btn-sm btn-danger" data-del-draft="' + d.id + '">删除</button>' +
                '</div>' +
              '</div>' +
              '<div class="mail-subj">' + esc(d.subject || "(无主题草稿)") + '</div>' +
              '<div class="mail-from">收件：' + esc(d.to_text || "(未填)") + (d.cc_text ? ' · CC：' + esc(d.cc_text) : '') + '</div>' +
              '<div class="mail-snippet">' + esc((d.body_text || "").slice(0, 200)) + '</div>' +
            '</div>' +
          '</article>'
        )).join("");
        box.querySelectorAll("[data-del-draft]").forEach((btn) => {
          btn.addEventListener("click", async (e) => {
            e.stopPropagation();
            const did = Number(btn.dataset.delDraft);
            await api("/drafts/" + did, { method: "DELETE" });
            if (activeDraftId === did) activeDraftId = 0;
            showToast("草稿已删除");
            loadDrafts();
          });
        });
        box.querySelectorAll("[data-draft-id]").forEach((el) => {
          const did = Number(el.dataset.draftId);
          const d = items.find((x) => x.id === did);
          if (!d) return;
          el.addEventListener("click", () => {
            activeDraftId = d.id;
            $("fromPrefix").value = d.from_prefix || "dev";
            $("fromName").value = d.from_name || "";
            $("toInput").value = d.to_text || "";
            $("ccInput").value = d.cc_text || "";
            $("bccInput").value = d.bcc_text || "";
            if (d.cc_text || d.bcc_text) $("ccBccWrap").classList.remove("hidden");
            $("subjectInput").value = d.subject || "";
            $("textInput").value = d.body_text || "";
            $("mdModeChk").checked = Boolean(d.is_markdown);
            if (d.scheduled_at) {
              $("scheduleWrap").classList.remove("hidden");
              $("scheduleInput").value = d.scheduled_at.slice(0, 16);
            }
            if (d.in_reply_to) {
              replyContext = { in_reply_to: d.in_reply_to, references: d.references_hdr || "", subject: d.subject || "" };
              syncReplyBanner();
            }
            $("draftSaveHint").textContent = "已载入草稿 #" + d.id;
            $("composeCard")?.scrollTo({ top: 0, behavior: "smooth" });
            window.scrollTo({ top: 0, behavior: "smooth" });
            $("textInput").focus();
            showToast("草稿已载入左侧写信区");
          });
        });
      } catch (err) {
        box.innerHTML = '<div class="empty-state" style="color:var(--err)">加载草稿失败：' + esc(err.message) + '</div>';
      }
    }

    async function saveDraft(silent = false) {
      const toText = $("toInput").value.trim();
      const subj = $("subjectInput").value.trim();
      const bodyText = $("textInput").value.trim();
      if (!toText && !subj && !bodyText) {
        if (!silent) showToast("草稿为空，无需保存");
        return;
      }
      try {
        const res = await api("/drafts", {
          method: "POST",
          body: JSON.stringify({
            id: activeDraftId || 0,
            from_prefix: $("fromPrefix").value.trim() || "dev",
            from_name: $("fromName").value.trim(),
            to_text: toText,
            cc_text: $("ccInput").value.trim(),
            bcc_text: $("bccInput").value.trim(),
            subject: subj,
            body_text: bodyText,
            is_markdown: $("mdModeChk").checked,
            in_reply_to: replyContext ? replyContext.in_reply_to : "",
            references_hdr: replyContext ? replyContext.references : "",
            scheduled_at: $("scheduleInput").value ? new Date($("scheduleInput").value).toISOString() : "",
          }),
        });
        if (res.id) activeDraftId = res.id;
        $("draftSaveHint").textContent = "已存草稿 " + fmtTime(Date.now());
        if (!silent) showToast("草稿已保存至云端");
        if (activeTab === "drafts") loadDrafts();
      } catch (err) {
        if (!silent) showToast("保存草稿失败：" + err.message);
      }
    }

    function scheduleAutoDraft() {
      clearTimeout(draftAutoTimer);
      draftAutoTimer = setTimeout(() => {
        if ($("subjectInput").value.trim() || $("textInput").value.trim()) {
          saveDraft(true);
        }
      }, 3500);
    }

    function renderDetailLabels() {
      const it = currentDetail;
      const box = $("mLabelsList");
      const lbs = Array.isArray(it && it.labels) ? it.labels : [];
      box.innerHTML = lbs.length
        ? lbs.map((lb) => '<span class="label-pill">🏷️ ' + esc(lb) + ' <button type="button" data-rm-label="' + esc(lb) + '" title="移除标签">×</button></span>').join("")
        : '<span style="font-size:0.76rem;color:var(--text-muted)">无</span>';
      box.querySelectorAll("[data-rm-label]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const lb = btn.dataset.rmLabel;
          await api("/messages/labels", { method: "POST", body: JSON.stringify({ ids: [it.id], remove: lb }) });
          it.labels = (it.labels || []).filter((x) => x !== lb);
          renderDetailLabels();
          lastInboxSig = "";
          loadInbox({ silent: true });
        });
      });
    }

    function renderDetailAuth() {
      const it = currentDetail;
      const strip = $("mAuthStrip");
      const a = it && it.auth;
      if (!a || (!a.raw && a.verdict === "unknown")) {
        strip.classList.add("hidden");
        return;
      }
      strip.classList.remove("hidden", "safe", "danger");
      const parts = "SPF: " + a.spf.toUpperCase() + " · DKIM: " + a.dkim.toUpperCase() + " · DMARC: " + a.dmarc.toUpperCase();
      if (a.verdict === "fail") {
        strip.classList.add("danger");
        strip.innerHTML = '<span>⚠️ <strong>安全警告：发件人认证未通过，疑似伪造/钓鱼邮件！</strong></span><span>' + esc(parts) + '</span>';
      } else if (a.verdict === "pass") {
        strip.classList.add("safe");
        strip.innerHTML = '<span>🛡️ <strong>发件人域名安全验证通过</strong></span><span>' + esc(parts) + '</span>';
      } else {
        strip.innerHTML = '<span>ℹ️ 发件人安全头信息</span><span>' + esc(parts) + '</span>';
      }
    }

    function renderDetailActionLinks() {
      const it = currentDetail;
      const actionLinks = Array.isArray(it && it.action_links) ? it.action_links : [];
      const actBox = $("mActionLinks");
      if (!actionLinks.length) { actBox.classList.add("hidden"); actBox.innerHTML = ""; return; }
      const useZh = currentLangMode === "zh";
      actBox.classList.remove("hidden");
      actBox.innerHTML =
        '<div class="action-links-title">识别到验证 / 登录快捷按钮</div>' +
        actionLinks.slice(0, 6).map((lk, idx) => {
          const origLbl = lk.label || ("操作链接 #" + (idx + 1));
          const btnText = (useZh && lk.label_zh && lk.label_zh !== origLbl) ? (lk.label_zh + " (" + origLbl + ")") : origLbl;
          return (
            '<div class="action-link-row">' +
              '<a class="action-link-open" href="' + esc(lk.url) + '" target="_blank" rel="noopener noreferrer">' + esc(btnText) + ' ↗</a>' +
              '<button type="button" class="btn btn-sm copy-link-btn" data-url="' + esc(lk.url) + '">复制链接</button>' +
              '<span class="action-link-url">' + esc(lk.url) + '</span>' +
            '</div>'
          );
        }).join("");
      actBox.querySelectorAll(".copy-link-btn").forEach((b) => {
        b.addEventListener("click", () => copyText(b.dataset.url, "链接已复制"));
      });
    }

    function renderDetailAttachments() {
      const it = currentDetail;
      const box = $("mAttachWrap");
      const allAtts = Array.isArray(it && it.attachments) ? it.attachments : [];
      if (!allAtts.length) { box.classList.add("hidden"); box.innerHTML = ""; return; }
      const regular = allAtts.filter((a) => !a.is_inline);
      const inlines = allAtts.filter((a) => a.is_inline);
      const renderCard = (a) => {
        const dlUrl = "/attachment/" + a.id;
        const previewUrl = dlUrl + "?inline=1";
        const btns = a.stored
          ? (
              (canInlinePreview(a.content_type)
                ? '<a class="btn btn-sm" href="' + esc(previewUrl) + '" target="_blank" rel="noopener noreferrer">预览</a>'
                : '') +
              '<a class="btn btn-sm btn-primary" href="' + esc(dlUrl) + '" download="' + esc(a.filename) + '">下载</a>'
            )
          : '<span style="font-size:0.73rem;color:var(--text-muted)">>12MB 未直存，请查转发邮箱</span>';
        return (
          '<div class="attach-card">' +
            '<span style="font-size:1.1rem">' + fileIcon(a.content_type, a.filename) + '</span>' +
            '<div class="attach-info">' +
              '<div class="attach-fname" title="' + esc(a.filename) + '">' + esc(a.filename) + '</div>' +
              '<div class="attach-meta">' + fmtBytes(a.size_bytes) + ' · ' + esc(a.content_type || "file") + '</div>' +
            '</div>' +
            '<div class="attach-btns">' + btns + '</div>' +
          '</div>'
        );
      };
      let html = "";
      if (regular.length) {
        html += '<div class="attach-title">📎 邮件附件（共 ' + regular.length + ' 个，支持最高 12MB 云端直下）</div>';
        html += '<div class="attach-grid">' + regular.map(renderCard).join("") + '</div>';
      }
      if (inlines.length) {
        html += '<details class="inline-att-details"' + (regular.length ? '' : ' open') + '>';
        html += '<summary>🖼 内嵌图片 / 二维码（共 ' + inlines.length + ' 张，正文已渲染，点此可单独下载）</summary>';
        html += '<div class="attach-grid" style="margin-top:7px">' + inlines.map(renderCard).join("") + '</div>';
        html += '</details>';
      }
      box.innerHTML = html;
      box.classList.remove("hidden");
    }

    function renderDetailThread() {
      const it = currentDetail;
      const wrap = $("mThreadWrap");
      const list = $("mThreadList");
      const msgs = Array.isArray(it && it.thread_messages) ? it.thread_messages : [];
      if (msgs.length <= 1) { wrap.classList.add("hidden"); list.innerHTML = ""; return; }
      $("mThreadSummary").textContent = "💬 同会话往来记录（共 " + msgs.length + " 封）";
      list.innerHTML = msgs.map((m) => {
        const isCur = Boolean(m.is_current);
        const clickable = m.kind === "inbound" && !isCur;
        const snip = (autoTranslate && m.snippet_zh) ? m.snippet_zh : (m.snippet || "");
        return (
          '<div class="thread-row' + (isCur ? ' current' : '') + (clickable ? ' clickable' : '') + '"' + (clickable ? ' data-inbound-id="' + m.id + '"' : '') + '>' +
            '<div style="min-width:0;flex:1">' +
              '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">' +
                '<span class="thread-kind ' + (m.kind === "inbound" ? 'in' : 'out') + '">' + (m.kind === "inbound" ? '收件' : '已发') + (isCur ? ' · 当前' : '') + '</span>' +
                '<strong style="font-size:0.78rem;word-break:break-all">' + esc(m.from) + '</strong>' +
                (m.cc ? '<span style="font-size:0.72rem;color:var(--text-muted)">CC: ' + esc(m.cc) + '</span>' : '') +
                (m.attachment_count > 0 ? '<span class="att-badge">📎 ' + m.attachment_count + '</span>' : '') +
              '</div>' +
              (snip ? '<div style="font-size:0.76rem;color:var(--text-muted);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(snip) + '</div>' : '') +
            '</div>' +
            '<span style="font-size:0.73rem;color:var(--text-muted);flex-shrink:0">' + fmtTime(m.time) + '</span>' +
          '</div>'
        );
      }).join("");
      list.querySelectorAll("[data-inbound-id]").forEach((rowEl) => {
        rowEl.addEventListener("click", () => openDetail(rowEl.dataset.inboundId));
      });
      wrap.classList.remove("hidden");
    }

    function renderDetailContent() {
      if (!currentDetail) return;
      const it = currentDetail;
      const hasHtml = Boolean(it.html_body && String(it.html_body).trim());
      const useZh = currentLangMode === "zh";
      const subj = (useZh && it.subject_zh && it.subject_zh.trim()) ? it.subject_zh : (it.subject || "(无主题)");
      $("mSubject").textContent = subj;

      renderDetailAuth();
      renderDetailLabels();
      renderDetailActionLinks();
      renderDetailAttachments();
      renderDetailThread();

      const textToShow = (useZh && it.text_zh && it.text_zh.trim()) ? it.text_zh : (it.text_body || "(空正文)");
      $("mBody").innerHTML = linkifyText(textToShow);
      $("mBody").scrollTop = 0;

      const htmlRaw = (useZh && it.html_zh && it.html_zh.trim()) ? it.html_zh : (it.html_body || "");
      const htmlWithCid = hasHtml ? resolveCidImages(htmlRaw, it.inline_cid_map) : "";
      const wrapped = hasHtml ? wrapHtmlForIframe(htmlWithCid, allowRemoteImages) : { srcdoc: "", blockedCount: 0 };
      $("mHtmlFrame").srcdoc = wrapped.srcdoc;

      $("lZhBtn").classList.toggle("active", useZh);
      $("lOrigBtn").classList.toggle("active", !useZh);
      const useHtml = currentViewMode === "html" && hasHtml;
      $("vHtmlBtn").classList.toggle("active", useHtml);
      $("vTextBtn").classList.toggle("active", !useHtml);
      $("vHtmlBtn").disabled = !hasHtml;
      $("mHtmlFrame").classList.toggle("hidden", !useHtml);
      $("mBody").classList.toggle("hidden", useHtml);

      const pBanner = $("remoteImgBanner");
      if (useHtml && (wrapped.blockedCount > 0 || allowRemoteImages)) {
        pBanner.classList.remove("hidden");
        pBanner.classList.toggle("loaded", allowRemoteImages);
        if (allowRemoteImages) {
          $("remoteImgText").textContent = "🖼 已加载本封邮件远程图片（已隐藏 Referrer，禁用脚本）";
          $("toggleRemoteImgBtn").textContent = "重新拦截";
          $("toggleRemoteImgBtn").className = "btn btn-sm";
        } else {
          $("remoteImgText").textContent = "🛡️ 已拦截 " + wrapped.blockedCount + " 处远程图片与追踪像素，防止暴露真实 IP";
          $("toggleRemoteImgBtn").textContent = "加载远程图片";
          $("toggleRemoteImgBtn").className = "btn btn-sm btn-primary";
        }
      } else {
        pBanner.classList.add("hidden");
      }

      $("vHint").textContent = useHtml
        ? (allowRemoteImages ? "沙箱安全渲染 · 禁用脚本 · 已允许本封远程图片" : "沙箱安全渲染 · 禁用脚本 · 默认拦截远程追踪图")
        : (hasHtml ? "纯文本视图（网址可点）" : "该邮件无 HTML 正文，已展示纯文本");
    }

    async function setDetailLang(langMode) {
      if (!currentDetail) return;
      currentLangMode = langMode;
      const it = currentDetail;
      const hasHtml = Boolean(it.html_body && String(it.html_body).trim());
      const missingActZh = Array.isArray(it.action_links) && it.action_links.some((lk) => lk && lk.label && !lk.label_zh);
      const hasReadyZh = Boolean((it.text_zh && it.text_zh.trim()) && (!hasHtml || (it.html_zh && it.html_zh.trim())) && !missingActZh);

      if (langMode === "zh" && !hasReadyZh && it.needs_translation) {
        $("lZhBtn").classList.add("active");
        $("lOrigBtn").classList.remove("active");
        $("transStatus").textContent = "正在翻译为中文...";
        const reqId = it.id;
        try {
          const res = await api("/translate/" + reqId, { method: "POST", body: JSON.stringify({}) });
          if (!currentDetail || currentDetail.id !== reqId) return;
          if (res.item) {
            currentDetail = res.item;
            const cached = inboxItemsCache.find((x) => x.id === reqId);
            if (cached) {
              if (res.item.subject_zh) cached.subject_zh = res.item.subject_zh;
              if (res.item.snippet_zh) cached.snippet_zh = res.item.snippet_zh;
              if (isFolderTab(activeTab)) renderInboxCards(inboxItemsCache);
            }
          }
          $("transStatus").textContent = "已译为中文 (" + (currentDetail.detected_lang || "外文").toUpperCase() + " → 中文)";
        } catch {
          if (!currentDetail || currentDetail.id !== reqId) return;
          $("transStatus").textContent = "翻译暂不可用（显示原文）";
          currentLangMode = "orig";
        }
      } else if (langMode === "zh") {
        $("transStatus").textContent = it.needs_translation ? "已译为中文" : "原文已是中文";
      } else {
        $("transStatus").textContent = "";
      }
      renderDetailContent();
    }

    async function openDetail(id) {
      document.title = BASE_TITLE;
      const aiBox = $("mAiSummaryBox");
      if (aiBox) { aiBox.classList.add("hidden"); aiBox.innerHTML = ""; }
      try {
        const data = await api("/message/" + id);
        const it = data.item;
        currentDetail = it;
        const cached = inboxItemsCache.find((x) => x.id === Number(id));
        if (cached && !cached.is_read) {
          cached.is_read = true;
          renderInboxCards(inboxItemsCache);
          loadInbox({ silent: true });
        }

        const fwd = it.forwarded_to ? (" · 转发：" + it.forwarded_to) : (it.forward_error ? (" · 转发异常：" + it.forward_error) : "");
        $("mMeta").innerHTML =
          "<div><strong>发件人：</strong>" + esc(it.sender) + "</div>" +
          "<div><strong>收件人：</strong>" + esc(it.recipient) + "</div>" +
          "<div><strong>时间：</strong>" + new Date(Number(it.received_at)).toLocaleString() + esc(fwd) + "</div>";
        $("mEmlBtn").href = "/message/" + it.id + "/eml";
        $("mEmlBtn").setAttribute("download", "email-" + it.id + ".eml");

        const otpWrap = $("mOtpWrap");
        if (it.otp_code) {
          otpWrap.classList.remove("hidden");
          otpWrap.innerHTML = '<button type="button" class="otp-pill" id="mOtpBtn">验证码 ' + esc(it.otp_code) + ' · 点击复制</button>';
          $("mOtpBtn").onclick = () => copyText(it.otp_code, "验证码已复制");
        } else {
          otpWrap.classList.add("hidden");
        }

        const allLinks = Array.isArray(it.links) ? it.links : [];
        if (allLinks.length) {
          $("mAllLinksWrap").classList.remove("hidden");
          $("mAllLinksWrap").open = false;
          $("mAllLinksSummary").textContent = "查看本邮件全部链接（共 " + allLinks.length + " 条）";
          $("mAllLinksList").innerHTML = allLinks.map((lk) => (
            '<li>' + (lk.label ? '<strong>' + esc(lk.label) + '：</strong>' : '') +
              '<a href="' + esc(lk.url) + '" target="_blank" rel="noopener noreferrer">' + esc(lk.url) + '</a>' +
              '<button type="button" class="btn btn-sm copy-all-btn" data-url="' + esc(lk.url) + '">复制</button></li>'
          )).join("");
          $("mAllLinksList").querySelectorAll(".copy-all-btn").forEach((b) => {
            b.addEventListener("click", () => copyText(b.dataset.url, "链接已复制"));
          });
        } else {
          $("mAllLinksWrap").classList.add("hidden");
        }

        if (it.raw_headers && String(it.raw_headers).trim()) {
          $("mRawHeadersWrap").classList.remove("hidden");
          $("mRawHeadersWrap").open = false;
          $("mRawHeadersPre").textContent = it.raw_headers;
        } else {
          $("mRawHeadersWrap").classList.add("hidden");
        }

        $("mStarBtn").textContent = it.is_starred ? "★ 已标星" : "☆ 标星";
        const inTrash = it.folder === "trash";
        const inArchive = it.folder === "archive";
        const inSpam = it.folder === "spam";
        $("mArchiveBtn").classList.toggle("hidden", inTrash || inArchive);
        $("mRestoreBtn").classList.toggle("hidden", !(inTrash || inArchive || inSpam));
        $("mDelete").textContent = inTrash ? "❌ 彻底删除" : "🗑️ 移入回收站";

        const hasHtml = Boolean(it.html_body && String(it.html_body).trim());
        allowRemoteImages = false;
        currentViewMode = hasHtml ? "html" : "text";
        currentLangMode = (autoTranslate && it.needs_translation) ? "zh" : "orig";
        $("transStatus").textContent = "";
        renderDetailContent();
        $("detailModal").classList.remove("hidden");
        const card = $("detailModal").querySelector(".modal-card");
        if (card) card.scrollTop = 0;
        if (currentLangMode === "zh") setDetailLang("zh");
      } catch (err) {
        showToast("打开详情失败：" + err.message);
      }
    }

    function setTab(tab) {
      activeTab = tab;
      focusedIdx = -1;
      selectedIds.clear();
      document.querySelectorAll("#folderTabs .tab-btn").forEach((b) => {
        b.classList.toggle("active", b.dataset.tab === tab);
      });
      const showControls = isFolderTab(tab);
      $("inboxControls").classList.toggle("hidden", !showControls);
      if ($("mailScroll")) $("mailScroll").scrollTop = 0;
      inboxItemsCache = [];
      lastInboxSig = "";
      if (showControls) loadInbox();
      else if (tab === "sent") loadSent();
      else if (tab === "drafts") loadDrafts();
    }

    function renderPendingSendFiles() {
      const list = $("sendFileList");
      const sum = $("sendFilesSummary");
      const totalCnt = forwardAttachments.length + pendingSendFiles.length;
      if (!totalCnt) {
        list.classList.add("hidden");
        list.innerHTML = "";
        sum.textContent = "";
        return;
      }
      const totalBytes = forwardAttachments.reduce((a, f) => a + Number(f.size_bytes || 0), 0)
        + pendingSendFiles.reduce((a, f) => a + f.size, 0);
      sum.textContent = "共 " + totalCnt + " 个（" + fmtBytes(totalBytes) + "）";
      list.classList.remove("hidden");
      const fwdHtml = forwardAttachments.map((f, idx) => (
        '<div class="compose-att-item">' +
          '<span class="compose-att-name">↪️ ' + fileIcon(f.content_type, f.filename) + ' ' + esc(f.filename) + ' <span style="color:var(--text-muted)">(原附件 ' + fmtBytes(f.size_bytes) + ')</span></span>' +
          '<button type="button" class="btn btn-sm" data-rm-fwd="' + idx + '">移除</button>' +
        '</div>'
      )).join("");
      const upHtml = pendingSendFiles.map((f, idx) => (
        '<div class="compose-att-item">' +
          '<span class="compose-att-name">' + fileIcon(f.type, f.name) + ' ' + esc(f.name) + ' <span style="color:var(--text-muted)">(' + fmtBytes(f.size) + ')</span></span>' +
          '<button type="button" class="btn btn-sm" data-rm-file="' + idx + '">移除</button>' +
        '</div>'
      )).join("");
      list.innerHTML = fwdHtml + upHtml;
      list.querySelectorAll("[data-rm-fwd]").forEach((btn) => {
        btn.addEventListener("click", () => { forwardAttachments.splice(Number(btn.dataset.rmFwd), 1); renderPendingSendFiles(); });
      });
      list.querySelectorAll("[data-rm-file]").forEach((btn) => {
        btn.addEventListener("click", () => { pendingSendFiles.splice(Number(btn.dataset.rmFile), 1); renderPendingSendFiles(); });
      });
    }

    function addSendFiles(fileList) {
      const incoming = Array.from(fileList || []);
      let totalBytes = pendingSendFiles.reduce((acc, f) => acc + f.size, 0);
      for (const f of incoming) {
        if (forwardAttachments.length + pendingSendFiles.length >= 10) { showToast("最多添加 10 个附件"); break; }
        if (f.size > 10 * 1024 * 1024) { showToast("单个附件超过 10MB：" + f.name); continue; }
        if (totalBytes + f.size > 15 * 1024 * 1024) { showToast("附件总大小超出 15MB 上限"); break; }
        pendingSendFiles.push(f);
        totalBytes += f.size;
      }
      renderPendingSendFiles();
    }

    function readFileAsBase64(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const res = String(reader.result || "");
          const idx = res.indexOf(",");
          resolve(idx >= 0 ? res.slice(idx + 1) : res);
        };
        reader.onerror = () => reject(new Error("读取附件失败：" + file.name));
        reader.readAsDataURL(file);
      });
    }

    function syncReplyBanner() {
      const banner = $("replyBanner");
      if (!replyContext) { banner.classList.add("hidden"); return; }
      $("replyBannerText").textContent = "↩️ 正在回复会话：" + (replyContext.subject || "(无主题)").slice(0, 32) + "（自动携带线程头）";
      banner.classList.remove("hidden");
    }

    async function loadContactsAndSettings() {
      try {
        const [cRes, sRes] = await Promise.all([
          api("/contacts").catch(() => ({ items: [] })),
          api("/settings").catch(() => ({ settings: null })),
        ]);
        const dl = $("contactsDatalist");
        dl.innerHTML = (cRes.items || []).map((c) => '<option value="' + esc(c.email) + '">' + esc(c.label) + '</option>').join("");
        if (sRes && sRes.settings) {
          userSettings = sRes.settings;
          if (!$("fromPrefix").value || $("fromPrefix").value === "dev") {
            $("fromPrefix").value = userSettings.default_from_prefix || "dev";
          }
          if (!$("fromName").value || (EP_FROM_NAME && $("fromName").value === EP_FROM_NAME)) {
            $("fromName").value = userSettings.default_from_name || "";
          }
        }
      } catch {}
    }

    // === Management Center (Aliases / Rules / Settings) ===
    let activeMgmtTab = "aliases";
    function setMgmtTab(tab) {
      activeMgmtTab = tab;
      document.querySelectorAll("#mgmtTabs .tab-btn").forEach((b) => b.classList.toggle("active", b.dataset.mtab === tab));
      $("mgmtPaneAliases").classList.toggle("hidden", tab !== "aliases");
      $("mgmtPaneRules").classList.toggle("hidden", tab !== "rules");
      $("mgmtPaneSettings").classList.toggle("hidden", tab !== "settings");
      if (tab === "aliases") loadAliasesMgmt();
      else if (tab === "rules") loadRulesMgmt();
      else if (tab === "settings") loadSettingsMgmt();
    }

    async function loadAliasesMgmt() {
      const list = $("aliasMgmtList");
      list.innerHTML = '<div class="empty-state">加载中...</div>';
      try {
        const res = await api("/aliases");
        const items = res.items || [];
        if (!items.length) {
          list.innerHTML = '<div class="empty-state">暂无登记别名（点「生成新邮箱」会自动入账）</div>';
          return;
        }
        list.innerHTML = items.map((a) => (
          '<div class="mgmt-row' + (a.is_blocked ? ' blocked' : '') + '">' +
            '<div style="min-width:0;flex:1">' +
              '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">' +
                '<strong style="font-family:monospace;cursor:pointer" data-copy-alias="' + esc(a.address) + '">' + esc(a.address) + '</strong>' +
                (a.is_blocked ? '<span class="auth-badge-warn">已屏蔽拒收</span>' : '<span class="auth-badge-ok">正常收信</span>') +
                '<span style="font-size:0.75rem;color:var(--text-muted)">已收 ' + (a.hit_count || 0) + ' 封</span>' +
              '</div>' +
              '<div style="font-size:0.77rem;color:var(--text-muted);margin-top:2px">备注：' + esc(a.note || "无") + (a.last_received_at ? (' · 最近收信 ' + fmtTime(a.last_received_at)) : '') + '</div>' +
            '</div>' +
            '<div style="display:flex;gap:5px;flex-wrap:wrap">' +
              '<button type="button" class="btn btn-sm" data-filter-alias="' + esc(a.address) + '">看信</button>' +
              '<button type="button" class="btn btn-sm' + (a.is_blocked ? ' btn-primary' : ' btn-danger') + '" data-toggle-alias="' + a.id + '" data-blocked="' + (a.is_blocked ? '1' : '0') + '">' + (a.is_blocked ? '恢复收信' : '🚫 停用屏蔽') + '</button>' +
              '<button type="button" class="btn btn-sm" data-del-alias="' + a.id + '">删</button>' +
            '</div>' +
          '</div>'
        )).join("");
        list.querySelectorAll("[data-copy-alias]").forEach((el) => el.addEventListener("click", () => copyText(el.dataset.copyAlias, "已复制别名")));
        list.querySelectorAll("[data-filter-alias]").forEach((b) => {
          b.addEventListener("click", () => {
            $("mgmtModal").classList.add("hidden");
            $("searchInput").value = "to:" + b.dataset.filterAlias;
            setTab("inbox");
          });
        });
        list.querySelectorAll("[data-toggle-alias]").forEach((b) => {
          b.addEventListener("click", async () => {
            const aid = Number(b.dataset.toggleAlias);
            const nextBlock = b.dataset.blocked !== "1";
            await api("/aliases/" + aid, { method: "PATCH", body: JSON.stringify({ is_blocked: nextBlock }) });
            showToast(nextBlock ? "已停用并屏蔽该别名" : "已恢复该别名正常收信");
            loadAliasesMgmt();
          });
        });
        list.querySelectorAll("[data-del-alias]").forEach((b) => {
          b.addEventListener("click", async () => {
            await api("/aliases/" + b.dataset.delAlias, { method: "DELETE" });
            loadAliasesMgmt();
          });
        });
      } catch (err) {
        list.innerHTML = '<div class="empty-state" style="color:var(--err)">' + esc(err.message) + '</div>';
      }
    }

    async function loadRulesMgmt() {
      const list = $("rulesMgmtList");
      list.innerHTML = '<div class="empty-state">加载中...</div>';
      try {
        const res = await api("/rules");
        const items = res.items || [];
        if (!items.length) {
          list.innerHTML = '<div class="empty-state">暂无过滤规则，上方可添加自动贴标签或屏蔽规则</div>';
          return;
        }
        const fMap = { sender: "发件人", recipient: "收件别名", subject: "主题", any: "任意字段" };
        const aMap = { label: "打标签", archive: "自动归档", star: "自动标星", spam: "移入垃圾箱", trash: "进回收站", skip_forward: "仅入库不转发", block: "拦截屏蔽" };
        list.innerHTML = items.map((r) => (
          '<div class="mgmt-row">' +
            '<div style="min-width:0;flex:1">' +
              '<div><strong>' + esc(fMap[r.match_field] || r.match_field) + '</strong> 匹配 <code>' + esc(r.match_value) + '</code> → <span class="thread-badge">' + esc(aMap[r.action_type] || r.action_type) + (r.action_value ? (': ' + esc(r.action_value)) : '') + '</span></div>' +
              '<div style="font-size:0.75rem;color:var(--text-muted);margin-top:2px">命中 ' + (r.hit_count || 0) + ' 次 · 状态：' + (r.enabled ? '已启用' : '已暂停') + '</div>' +
            '</div>' +
            '<div style="display:flex;gap:5px">' +
              '<button type="button" class="btn btn-sm" data-toggle-rule="' + r.id + '" data-en="' + (r.enabled ? '1' : '0') + '">' + (r.enabled ? '暂停' : '启用') + '</button>' +
              '<button type="button" class="btn btn-sm btn-danger" data-del-rule="' + r.id + '">删除</button>' +
            '</div>' +
          '</div>'
        )).join("");
        list.querySelectorAll("[data-toggle-rule]").forEach((b) => {
          b.addEventListener("click", async () => {
            await api("/rules/" + b.dataset.toggleRule, { method: "PATCH", body: JSON.stringify({ enabled: b.dataset.en !== "1" }) });
            loadRulesMgmt();
          });
        });
        list.querySelectorAll("[data-del-rule]").forEach((b) => {
          b.addEventListener("click", async () => {
            await api("/rules/" + b.dataset.delRule, { method: "DELETE" });
            loadRulesMgmt();
          });
        });
      } catch (err) {
        list.innerHTML = '<div class="empty-state" style="color:var(--err)">' + esc(err.message) + '</div>';
      }
    }

    async function loadSettingsMgmt() {
      $("settingsStatus").classList.add("hidden");
      try {
        const res = await api("/settings");
        const s = res.settings || {};
        userSettings = s;
        $("setFromPrefix").value = s.default_from_prefix || "dev";
        $("setFromName").value = s.default_from_name || "";
        $("setUndoSec").value = String(s.undo_send_seconds ?? 5);
        $("setSignature").value = s.signature || "";
        $("setTgEnabled").checked = Boolean(s.notify_tg_enabled);
        $("setTgToken").value = "";
        $("tgTokenHint").textContent = s.has_tg_token ? "（已配置）" : "（未配置）";
        $("setTgChat").value = s.notify_tg_chat_id || "";
        $("setWhEnabled").checked = Boolean(s.notify_webhook_enabled);
        $("setWhUrl").value = "";
        $("whUrlHint").textContent = s.has_webhook_url ? ("（已配置：" + s.webhook_url_preview + "）") : "（未配置）";
      } catch (err) {
        showToast("加载设置失败：" + err.message);
      }
    }

    // === Real Send Execution (invoked after undo countdown) ===
    async function executeSendNow(payload) {
      const st = $("sendStatus");
      $("undoSendBar").classList.add("hidden");
      $("sendBtn").disabled = true;
      $("sendBtn").textContent = "发送中...";
      try {
        const res = await api("/send", { method: "POST", body: JSON.stringify(payload) });
        const rid = (res.result && res.result.id) || res.receipt_id || "OK";
        const extra = [];
        if (payload.cc && payload.cc.length) extra.push("CC " + payload.cc.length);
        if (payload.bcc && payload.bcc.length) extra.push("BCC " + payload.bcc.length);
        const attCnt = (payload.attachments ? payload.attachments.length : 0) + (payload.forward_attachment_ids ? payload.forward_attachment_ids.length : 0);
        if (attCnt) extra.push("附件 " + attCnt);
        if (payload.is_markdown) extra.push("Markdown");
        if (payload.scheduled_at) extra.push("⏰ 定时发送");
        if (payload.in_reply_to) extra.push("会话归并");
        st.textContent = (payload.scheduled_at ? "定时任务已创建 ✅" : "发送成功 ✅") + "（发自 " + (res.from || (payload.from_prefix + "@" + EP_DOMAIN)) + (extra.length ? " · " + extra.join("/") : "") + " · 回执 " + rid + "）";
        st.className = "status-msg status-ok";
        $("subjectInput").value = "";
        $("textInput").value = "";
        $("ccInput").value = "";
        $("bccInput").value = "";
        $("scheduleInput").value = "";
        $("scheduleWrap").classList.add("hidden");
        pendingSendFiles = [];
        forwardAttachments = [];
        renderPendingSendFiles();
        replyContext = null;
        activeDraftId = 0;
        $("draftSaveHint").textContent = "";
        syncReplyBanner();
        if (activeTab === "sent") loadSent();
        else if (activeTab === "drafts") loadDrafts();
        loadContactsAndSettings();
      } catch (err) {
        st.textContent = "发送失败：" + err.message;
        st.className = "status-msg status-err";
      } finally {
        $("sendBtn").disabled = false;
        $("sendBtn").textContent = "发送邮件";
        undoPayload = null;
      }
    }

    function cancelUndoSend() {
      clearInterval(undoTimer);
      undoTimer = null;
      undoPayload = null;
      $("undoSendBar").classList.add("hidden");
      $("sendBtn").disabled = false;
      $("sendBtn").textContent = "发送邮件";
      showToast("↩️ 已撤回发送，内容完整保留");
    }

    // === Event Bindings ===
    document.querySelectorAll(".from-chip").forEach((c) => c.addEventListener("click", () => { $("fromPrefix").value = c.dataset.prefix; }));
    document.querySelectorAll("#folderTabs .tab-btn").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));
    document.querySelectorAll("#mgmtTabs .tab-btn").forEach((b) => b.addEventListener("click", () => setMgmtTab(b.dataset.mtab)));

    $("themeBtn").onclick = () => {
      darkTheme = !darkTheme;
      try { localStorage.setItem("edgepost_theme", darkTheme ? "dark" : "light"); } catch {}
      applyTheme();
    };
    $("shortcutBtn").onclick = () => $("shortcutModal").classList.remove("hidden");
    $("shortcutClose").onclick = () => $("shortcutModal").classList.add("hidden");
    $("shortcutModal").addEventListener("click", (e) => { if (e.target === $("shortcutModal")) $("shortcutModal").classList.add("hidden"); });

    $("openMgmtBtn").onclick = () => { $("mgmtModal").classList.remove("hidden"); setMgmtTab(activeMgmtTab); };
    $("mgmtClose").onclick = () => $("mgmtModal").classList.add("hidden");
    $("mgmtModal").addEventListener("click", (e) => { if (e.target === $("mgmtModal")) $("mgmtModal").classList.add("hidden"); });

    $("addAliasBtn").onclick = async () => {
      const addr = $("newAliasAddr").value.trim();
      const note = $("newAliasNote").value.trim();
      if (!addr) { showToast("请输入前缀或完整邮箱"); return; }
      try {
        await api("/aliases", { method: "POST", body: JSON.stringify({ address: addr, note }) });
        $("newAliasAddr").value = "";
        $("newAliasNote").value = "";
        showToast("已登记别名");
        loadAliasesMgmt();
      } catch (err) { showToast(err.message); }
    };

    $("addRuleBtn").onclick = async () => {
      const match_field = $("ruleField").value;
      const match_value = $("ruleValue").value.trim();
      const action_type = $("ruleAction").value;
      const action_value = $("ruleActionVal").value.trim();
      if (!match_value) { showToast("请填写匹配关键词"); return; }
      if (action_type === "label" && !action_value) { showToast("请填写要打的标签名"); return; }
      try {
        await api("/rules", { method: "POST", body: JSON.stringify({ match_field, match_value, action_type, action_value }) });
        $("ruleValue").value = "";
        $("ruleActionVal").value = "";
        showToast("自动规则已生效");
        loadRulesMgmt();
      } catch (err) { showToast(err.message); }
    };

    $("saveSettingsBtn").onclick = async () => {
      const st = $("settingsStatus");
      st.classList.add("hidden");
      const body = {
        default_from_prefix: $("setFromPrefix").value.trim() || "dev",
        default_from_name: $("setFromName").value.trim(),
        undo_send_seconds: $("setUndoSec").value,
        signature: $("setSignature").value,
        notify_tg_enabled: $("setTgEnabled").checked,
        notify_tg_bot_token: $("setTgToken").value.trim() || "__KEEP__",
        notify_tg_chat_id: $("setTgChat").value.trim(),
        notify_webhook_enabled: $("setWhEnabled").checked,
        notify_webhook_url: $("setWhUrl").value.trim() || "__KEEP__",
      };
      try {
        const res = await api("/settings", { method: "POST", body: JSON.stringify(body) });
        userSettings = res.settings || userSettings;
        st.textContent = "✅ 设置已保存至云端";
        st.className = "status-msg status-ok";
        loadSettingsMgmt();
      } catch (err) {
        st.textContent = "保存失败：" + err.message;
        st.className = "status-msg status-err";
      }
    };

    $("testNotifyBtn").onclick = async () => {
      const st = $("settingsStatus");
      st.classList.add("hidden");
      try {
        const res = await api("/settings/test-notify", { method: "POST", body: JSON.stringify({}) });
        const summary = Array.isArray(res.results)
          ? res.results.map((r) => (r.channel === "webhook" && r.platform ? `webhook:${r.platform}` : r.channel) + (r.ok ? "✓" : "✗")).join(" / ")
          : "";
        st.textContent = res.ok
          ? ("🚀 测试推送发送成功" + (summary ? "（" + summary + "）" : "") + "，请检查手机通知！")
          : ("推送失败：" + JSON.stringify(res.results));
        st.className = "status-msg " + (res.ok ? "status-ok" : "status-err");
      } catch (err) {
        st.textContent = "测试失败：" + err.message;
        st.className = "status-msg status-err";
      }
    };

    $("desktopNotifBtn").onclick = async () => {
      if (typeof Notification === "undefined") { showToast("当前浏览器不支持桌面通知"); return; }
      if (!desktopNotif) {
        const perm = await Notification.requestPermission();
        if (perm !== "granted") { showToast("未获得通知权限，请在浏览器地址栏允许通知"); return; }
        desktopNotif = true;
      } else {
        desktopNotif = false;
      }
      try { localStorage.setItem("edgepost_desktop_notif", desktopNotif ? "1" : "0"); } catch {}
      syncTopToggles();
      showToast(desktopNotif ? "🔔 已开启新邮件桌面弹窗提醒" : "已关闭桌面通知");
    };

    $("vHtmlBtn").onclick = () => { currentViewMode = "html"; renderDetailContent(); };
    $("vTextBtn").onclick = () => { currentViewMode = "text"; renderDetailContent(); };
    $("lZhBtn").onclick = () => setDetailLang("zh");
    $("lOrigBtn").onclick = () => setDetailLang("orig");
    $("toggleRemoteImgBtn").onclick = () => {
      allowRemoteImages = !allowRemoteImages;
      renderDetailContent();
      showToast(allowRemoteImages ? "已加载本封邮件远程图片" : "已重新拦截远程图片与追踪像素");
    };

    $("mNewLabelInput").addEventListener("keydown", async (e) => {
      if (e.key !== "Enter" || !currentDetail) return;
      e.preventDefault();
      const lb = $("mNewLabelInput").value.trim().slice(0, 24);
      if (!lb) return;
      await api("/messages/labels", { method: "POST", body: JSON.stringify({ ids: [currentDetail.id], add: lb }) });
      if (!currentDetail.labels.includes(lb)) currentDetail.labels.push(lb);
      $("mNewLabelInput").value = "";
      renderDetailLabels();
      lastInboxSig = "";
      loadInbox({ silent: true });
      showToast("已添加标签：" + lb);
    });

    $("clearReplyBtn").onclick = () => { replyContext = null; syncReplyBanner(); showToast("已清除回复关联"); };
    $("toggleCcBccBtn").onclick = () => {
      const wrap = $("ccBccWrap");
      const show = wrap.classList.contains("hidden");
      wrap.classList.toggle("hidden", !show);
      $("toggleCcBccBtn").textContent = show ? "− 收起 CC/BCC" : "+ CC / BCC";
    };
    $("toggleScheduleBtn").onclick = () => $("scheduleWrap").classList.toggle("hidden");
    $("clearScheduleBtn").onclick = () => { $("scheduleInput").value = ""; $("scheduleWrap").classList.add("hidden"); };
    $("insertSigBtn").onclick = () => {
      const sig = (userSettings && userSettings.signature) ? userSettings.signature : "-- \nBest regards,\n" + ($("fromName").value.trim() || EP_FROM_NAME);
      $("textInput").value = ($("textInput").value ? ($("textInput").value + "\n\n") : "") + sig;
      $("textInput").focus();
      showToast("已插入邮件签名");
    };
    $("saveDraftBtn").onclick = () => saveDraft(false);
    ["toInput", "subjectInput", "textInput"].forEach((id) => $(id).addEventListener("input", scheduleAutoDraft));

    $("pickFilesBtn").onclick = () => $("sendFilesInput").click();
    $("sendFilesInput").addEventListener("change", () => { addSendFiles($("sendFilesInput").files); $("sendFilesInput").value = ""; });
    const attDropBox = $("composeAttBox");
    attDropBox.addEventListener("dragover", (e) => { e.preventDefault(); attDropBox.classList.add("drag-over"); });
    attDropBox.addEventListener("dragleave", () => attDropBox.classList.remove("drag-over"));
    attDropBox.addEventListener("drop", (e) => {
      e.preventDefault();
      attDropBox.classList.remove("drag-over");
      if (e.dataTransfer && e.dataTransfer.files) addSendFiles(e.dataTransfer.files);
    });

    $("genAliasBtn").onclick = generateRandomAlias;
    $("topGenAliasBtn").onclick = generateRandomAlias;
    $("aliasNoteInput").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); generateRandomAlias(); } });
    $("aliasAddrText").onclick = () => { if (lastGeneratedAlias) copyText(lastGeneratedAlias, "邮箱地址已复制"); };
    $("watchAliasBtn").onclick = () => {
      if (!lastGeneratedAlias) return;
      $("searchInput").value = "to:" + lastGeneratedAlias;
      setTab("inbox");
      showToast("已筛选收件箱：" + lastGeneratedAlias);
    };

    $("searchBtn").onclick = () => { inboxItemsCache = []; lastInboxSig = ""; loadInbox(); };
    $("searchInput").addEventListener("keydown", (e) => { if (e.key === "Enter") { inboxItemsCache = []; lastInboxSig = ""; loadInbox(); } });
    $("clearSearchBtn").onclick = () => {
      $("searchInput").value = "";
      unreadOnly = false;
      hasAttOnly = false;
      activeLabelFilter = "";
      syncTopToggles();
      inboxItemsCache = [];
      lastInboxSig = "";
      loadInbox();
    };
    $("unreadOnlyBtn").onclick = () => { unreadOnly = !unreadOnly; syncTopToggles(); inboxItemsCache = []; lastInboxSig = ""; loadInbox(); };
    $("hasAttOnlyBtn").onclick = () => { hasAttOnly = !hasAttOnly; syncTopToggles(); inboxItemsCache = []; lastInboxSig = ""; loadInbox(); };
    $("groupedToggleBtn").onclick = () => {
      groupedView = !groupedView;
      try { localStorage.setItem("edgepost_grouped", groupedView ? "1" : "0"); } catch {}
      syncTopToggles();
      inboxItemsCache = [];
      lastInboxSig = "";
      loadInbox();
    };
    $("loadMoreBtn").onclick = () => loadInbox({ append: true });

    $("selectAllChk").addEventListener("change", () => {
      if ($("selectAllChk").checked) inboxItemsCache.forEach((x) => selectedIds.add(x.id));
      else selectedIds.clear();
      renderInboxCards(inboxItemsCache);
    });
    $("batchReadBtn").onclick = async () => {
      const ids = [...selectedIds];
      if (!ids.length) return;
      await api("/messages/read", { method: "POST", body: JSON.stringify({ ids, is_read: true }) });
      selectedIds.clear(); lastInboxSig = ""; showToast("已将 " + ids.length + " 封标为已读"); loadInbox();
    };
    $("batchStarBtn").onclick = () => { const ids = [...selectedIds]; if (ids.length) toggleStar(ids, true); };
    $("batchArchiveBtn").onclick = () => { const ids = [...selectedIds]; if (ids.length) moveMessages(ids, "archive"); };
    $("batchRestoreBtn").onclick = () => { const ids = [...selectedIds]; if (ids.length) moveMessages(ids, "inbox"); };
    $("batchLabelBtn").onclick = async () => {
      const ids = [...selectedIds];
      if (!ids.length) return;
      const lb = prompt("为选中的 " + ids.length + " 封邮件添加标签（如 账单 / 服务器）：");
      if (!lb || !lb.trim()) return;
      await api("/messages/labels", { method: "POST", body: JSON.stringify({ ids, add: lb.trim() }) });
      selectedIds.clear(); lastInboxSig = ""; showToast("已批量打标签：" + lb.trim()); loadInbox();
    };
    $("batchDelBtn").onclick = async () => {
      const ids = [...selectedIds];
      if (!ids.length) return;
      const hard = activeTab === "trash";
      if (hard && !confirm("确定永久彻底删除选中的 " + ids.length + " 封邮件（含附件）？不可恢复！")) return;
      await api("/messages/batch-delete", { method: "POST", body: JSON.stringify({ ids, hard }) });
      selectedIds.clear(); inboxItemsCache = []; lastInboxSig = "";
      showToast(hard ? ("已永久删除 " + ids.length + " 封") : ("已移入回收站 " + ids.length + " 封（可恢复）"));
      loadInbox();
    };
    $("emptyTrashBtn").onclick = async () => {
      if (!confirm("确定清空整个回收站？彻底删除后无法找回！")) return;
      const res = await api("/messages/batch-delete", { method: "POST", body: JSON.stringify({ empty_trash: true, hard: true }) });
      inboxItemsCache = []; lastInboxSig = ""; showToast("回收站已清空（删除 " + (res.deleted || 0) + " 封）"); loadInbox();
    };
    $("markAllReadBtn").onclick = async () => {
      const res = await api("/messages/read", { method: "POST", body: JSON.stringify({ all: true, is_read: true }) });
      lastInboxSig = ""; showToast("已全部标为已读（" + (res.updated || 0) + " 封）"); loadInbox();
    };
    $("cleanOldBtn").onclick = async () => {
      if (!confirm("确定将 30 天前的邮件移入回收站？")) return;
      const res = await api("/messages/batch-delete", { method: "POST", body: JSON.stringify({ older_than_days: 30, hard: false }) });
      inboxItemsCache = []; lastInboxSig = ""; showToast("已将 " + (res.deleted || 0) + " 封 30 天前邮件移入回收站"); loadInbox();
    };

    $("autoTransBtn").onclick = () => {
      autoTranslate = !autoTranslate;
      try { localStorage.setItem("edgepost_auto_translate", autoTranslate ? "1" : "0"); } catch {}
      syncTopToggles();
      showToast(autoTranslate ? "已开启自动翻译为中文" : "已关闭自动翻译");
      if (isFolderTab(activeTab) && inboxItemsCache.length) {
        renderInboxCards(inboxItemsCache);
        if (autoTranslate) backfillInboxTranslations(inboxItemsCache);
      }
    };
    $("autoRefreshBtn").onclick = () => {
      autoRefresh = !autoRefresh;
      try { localStorage.setItem("edgepost_auto_refresh", autoRefresh ? "1" : "0"); } catch {}
      syncTopToggles();
      if (autoRefresh) { lastActivityAt = Date.now(); startAutoPoll(); loadInbox({ silent: true }); showToast("已开启自适应增量刷新（活跃 1s，空闲自动退避）"); }
      else { stopAutoPoll(); showToast("已关闭自动刷新"); }
    };

    let lastActivityTrackAt = 0;
    const onUserInteract = () => {
      const now = Date.now();
      if (now - lastActivityTrackAt < 2000) return;
      lastActivityTrackAt = now;
      markUserActive();
    };
    window.addEventListener("pointerdown", onUserInteract, { passive: true });
    window.addEventListener("keydown", onUserInteract, { passive: true });

    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        releasePollLeadership();
      } else {
        document.title = BASE_TITLE;
        markUserActive();
        if (autoRefresh && isFolderTab(activeTab) && !$("appView").classList.contains("hidden") && Date.now() - lastPollAt > 400) loadInbox({ silent: true });
      }
    });
    window.addEventListener("focus", () => {
      document.title = BASE_TITLE;
      markUserActive();
      if (autoRefresh && isFolderTab(activeTab) && !$("appView").classList.contains("hidden") && Date.now() - lastPollAt > 400) loadInbox({ silent: true });
    });

    $("refreshBtn").onclick = () => {
      document.title = BASE_TITLE;
      lastInboxSig = "";
      lastInboxEtag = "";
      lastInboxQueryKey = "";
      if (isFolderTab(activeTab)) loadInbox();
      else if (activeTab === "sent") loadSent();
      else loadDrafts();
    };
    $("mClose").onclick = () => $("detailModal").classList.add("hidden");
    $("detailModal").addEventListener("click", (e) => { if (e.target === $("detailModal")) $("detailModal").classList.add("hidden"); });
    $("smClose").onclick = () => $("sentDetailModal").classList.add("hidden");
    $("smClose2").onclick = () => $("sentDetailModal").classList.add("hidden");
    $("sentDetailModal").addEventListener("click", (e) => { if (e.target === $("sentDetailModal")) $("sentDetailModal").classList.add("hidden"); });

    $("smForwardBtn").onclick = () => {
      if (!currentSentDetail) return;
      const it = currentSentDetail;
      $("subjectInput").value = /^fwd:/i.test(it.subject || "") ? it.subject : ("Fwd: " + (it.subject || ""));
      $("textInput").value = "\n\n--- 转发已发邮件 ---\n收件人: " + (it.recipients || "") + "\n\n" + (it.text_body || "");
      $("sentDetailModal").classList.add("hidden");
      $("toInput").focus();
      $("composeCard")?.scrollTo({ top: 0, behavior: "smooth" });
      window.scrollTo({ top: 0, behavior: "smooth" });
      showToast("已填入转发内容，请填写收件人");
    };

    function fillReplyFromCurrent() {
      if (!currentDetail) return;
      const m = String(currentDetail.sender || "").match(/<([^>]+)>/);
      const replyAddr = m ? m[1] : currentDetail.sender;
      const recParts = String(currentDetail.recipient || ("dev@" + EP_DOMAIN)).split("@");
      const recPrefix = recParts[0];
      const recDomain = (recParts[1] || "").toLowerCase();
      $("fromPrefix").value = recPrefix || "dev";
      if (EP_DOMAINS.length > 1 && EP_DOMAINS.includes(recDomain) && $("fromDomainSelect")) {
        $("fromDomainSelect").value = recDomain;
      }
      $("toInput").value = replyAddr;
      const subj = currentDetail.subject || "";
      $("subjectInput").value = /^re:/i.test(subj) ? subj : ("Re: " + subj);
      $("textInput").value = "\n\n--- 原邮件 ---\n" + (currentDetail.text_body || "").slice(0, 800);
      const origMid = String(currentDetail.message_id || "").trim();
      const origRefs = String(currentDetail.references_hdr || "").trim();
      replyContext = { email_id: currentDetail.id, subject: subj, in_reply_to: origMid, references: [origRefs, origMid].filter(Boolean).join(" ").trim() };
      syncReplyBanner();
      $("detailModal").classList.add("hidden");
      $("textInput").focus();
      $("textInput").setSelectionRange(0, 0);
      $("composeCard")?.scrollTo({ top: 0, behavior: "smooth" });
      window.scrollTo({ top: 0, behavior: "smooth" });
      showToast(origMid ? "已填入回复信息并绑定线程头" : "已填入回复信息");
    }

    function fillForwardFromCurrent() {
      if (!currentDetail) return;
      const it = currentDetail;
      const recParts = String(it.recipient || ("dev@" + EP_DOMAIN)).split("@");
      const recPrefix = recParts[0];
      const recDomain = (recParts[1] || "").toLowerCase();
      $("fromPrefix").value = recPrefix || "dev";
      if (EP_DOMAINS.length > 1 && EP_DOMAINS.includes(recDomain) && $("fromDomainSelect")) {
        $("fromDomainSelect").value = recDomain;
      }
      $("toInput").value = "";
      const subj = it.subject || "";
      $("subjectInput").value = /^fwd:/i.test(subj) ? subj : ("Fwd: " + subj);
      $("textInput").value =
        "\n\n---------- 转发的邮件 ----------\n" +
        "发件人: " + (it.sender || "") + "\n" +
        "收件人: " + (it.recipient || "") + "\n" +
        "日期: " + new Date(Number(it.received_at)).toLocaleString() + "\n" +
        "主题: " + subj + "\n\n" +
        (it.text_body || "").slice(0, 4000);
      replyContext = null;
      syncReplyBanner();
      forwardAttachments = (it.attachments || []).filter((a) => !a.is_inline && a.stored).map((a) => ({
        id: a.id, filename: a.filename, size_bytes: a.size_bytes, content_type: a.content_type,
      }));
      renderPendingSendFiles();
      $("detailModal").classList.add("hidden");
      $("toInput").focus();
      $("composeCard")?.scrollTo({ top: 0, behavior: "smooth" });
      window.scrollTo({ top: 0, behavior: "smooth" });
      showToast(forwardAttachments.length ? ("已载入转发正文与 " + forwardAttachments.length + " 个原附件") : "已填入转发内容，请填写收件人");
    }

    $("mReply").onclick = fillReplyFromCurrent;
    $("mAiSumBtn").onclick = async () => {
      if (!currentDetail) return;
      const btn = $("mAiSumBtn");
      const box = $("mAiSummaryBox");
      btn.disabled = true;
      btn.textContent = "✨ 总结中...";
      try {
        const res = await api("/ai/assist/" + currentDetail.id, {
          method: "POST",
          body: JSON.stringify({ mode: "summarize" }),
        });
        const urgMap = { high: "🔴 高优先级", normal: "🟡 普通", low: "🟢 低优先级" };
        const itemsHtml = Array.isArray(res.action_items) && res.action_items.length
          ? '<ul style="margin:4px 0 0 18px;padding:0;font-size:0.82rem">' + res.action_items.map((x) => "<li>" + esc(x) + "</li>").join("") + "</ul>"
          : "";
        const warnHtml = res.safe === false
          ? '<div style="font-size:0.75rem;color:var(--err)">⚠️ 检测到可疑隐藏注入文本，已自动剥离后总结</div>'
          : "";
        box.innerHTML =
          '<div style="display:flex;justify-content:space-between;width:100%;align-items:center;gap:8px">' +
            '<strong>✨ AI 要点摘要 · ' + esc(urgMap[res.urgency] || "普通") + "</strong>" +
            '<span style="font-size:0.72rem;color:var(--text-muted)">' + esc(res.model || "") + "</span>" +
          "</div>" +
          '<div style="font-size:0.84rem;line-height:1.5">' + esc(res.summary || "") + "</div>" +
          itemsHtml + warnHtml;
        box.classList.remove("hidden");
      } catch (err) {
        showToast("AI 摘要失败：" + err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = "✨ AI 摘要";
      }
    };
    $("mAiDraftBtn").onclick = async () => {
      if (!currentDetail) return;
      const btn = $("mAiDraftBtn");
      btn.disabled = true;
      btn.textContent = "✍️ 拟稿中...";
      try {
        const res = await api("/ai/assist/" + currentDetail.id, {
          method: "POST",
          body: JSON.stringify({ mode: "draft_reply", tone: "concise" }),
        });
        fillReplyFromCurrent();
        if (res.draft_reply && res.draft_reply.subject) $("subjectInput").value = res.draft_reply.subject;
        if (res.draft_reply && res.draft_reply.text) {
          $("textInput").value = res.draft_reply.text + "\n\n--- 原邮件 ---\n" + (currentDetail.text_body || "").slice(0, 800);
        }
        showToast("✍️ AI 回复草稿已填入，请确认后再点击发送", 4000);
      } catch (err) {
        showToast("AI 拟回复失败：" + err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = "✍️ AI 拟回复";
      }
    };
    $("mForward").onclick = fillForwardFromCurrent;
    $("mStarBtn").onclick = () => { if (currentDetail) toggleStar([currentDetail.id], !currentDetail.is_starred); };
    $("mArchiveBtn").onclick = async () => {
      if (!currentDetail) return;
      $("detailModal").classList.add("hidden");
      await moveMessages([currentDetail.id], "archive");
    };
    $("mRestoreBtn").onclick = async () => {
      if (!currentDetail) return;
      $("detailModal").classList.add("hidden");
      await moveMessages([currentDetail.id], "inbox");
    };
    $("mMarkUnread").onclick = async () => {
      if (!currentDetail) return;
      await api("/messages/read", { method: "POST", body: JSON.stringify({ ids: [currentDetail.id], is_read: false }) });
      $("detailModal").classList.add("hidden");
      lastInboxSig = "";
      showToast("已标为未读");
      loadInbox();
    };
    $("mBlockSender").onclick = async () => {
      if (!currentDetail) return;
      const m = String(currentDetail.sender || "").match(/<([^>]+)>/);
      const addr = (m ? m[1] : currentDetail.sender || "").trim();
      if (!addr || !confirm("确定屏蔽发件人「" + addr + "」？以后 TA 的邮件将自动进垃圾箱且不转发。")) return;
      await api("/rules", { method: "POST", body: JSON.stringify({ name: "屏蔽 " + addr, match_field: "sender", match_value: addr, action_type: "spam" }) });
      $("detailModal").classList.add("hidden");
      await moveMessages([currentDetail.id], "spam");
      showToast("🚫 已屏蔽该发件人并将邮件移入垃圾箱");
    };
    $("mDelete").onclick = async () => {
      if (!currentDetail) return;
      const hard = currentDetail.folder === "trash";
      if (hard && !confirm("确定永久彻底删除此邮件？不可恢复！")) return;
      await api("/message/" + currentDetail.id + (hard ? "?hard=1" : ""), { method: "DELETE" });
      $("detailModal").classList.add("hidden");
      inboxItemsCache = [];
      lastInboxSig = "";
      showToast(hard ? "已永久删除" : "已移入回收站（可随时还原）");
      loadInbox();
    };

    $("undoSendCancelBtn").onclick = cancelUndoSend;
    $("undoSendNowBtn").onclick = () => {
      if (!undoPayload) return;
      const p = undoPayload;
      clearInterval(undoTimer);
      undoTimer = null;
      executeSendNow(p);
    };

    $("sendForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (undoTimer) return;
      const prefix = $("fromPrefix").value.trim();
      const name = $("fromName").value.trim();
      const parseAddrs = (v) => String(v || "").trim().split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean);
      const toList = parseAddrs($("toInput").value);
      const ccList = parseAddrs($("ccInput").value);
      const bccList = parseAddrs($("bccInput").value);
      const subject = $("subjectInput").value.trim();
      const text = $("textInput").value.trim();
      const st = $("sendStatus");
      st.classList.add("hidden");
      if (!toList.length) {
        st.textContent = "请填写至少一个收件人邮箱";
        st.className = "status-msg status-err";
        return;
      }
      $("sendBtn").disabled = true;
      $("sendBtn").textContent = pendingSendFiles.length ? "编码附件中..." : "准备发送...";
      try {
        const attachments = [];
        for (const f of pendingSendFiles) {
          const b64 = await readFileAsBase64(f);
          attachments.push({ filename: f.name, content: b64, content_type: f.type || "application/octet-stream" });
        }
        const payload = { from_prefix: prefix, from_domain: getSelectedDomain("fromDomainSelect"), from_name: name, to: toList, subject, text };
        if (ccList.length) payload.cc = ccList;
        if (bccList.length) payload.bcc = bccList;
        if ($("mdModeChk").checked) payload.is_markdown = true;
        if (attachments.length) payload.attachments = attachments;
        if (forwardAttachments.length) payload.forward_attachment_ids = forwardAttachments.map((a) => a.id);
        if (replyContext && replyContext.in_reply_to) {
          payload.in_reply_to = replyContext.in_reply_to;
          if (replyContext.references) payload.references = replyContext.references;
        }
        if ($("scheduleInput").value) {
          const dt = new Date($("scheduleInput").value);
          if (dt.getTime() <= Date.now() + 30000) {
            throw new Error("定时发送时间必须晚于当前时间至少 1 分钟");
          }
          payload.scheduled_at = dt.toISOString();
        }
        if (activeDraftId) payload.draft_id = activeDraftId;

        const undoSec = Number(userSettings?.undo_send_seconds ?? 5);
        if (undoSec > 0 && !payload.scheduled_at) {
          undoPayload = payload;
          undoCountdown = undoSec;
          $("undoSendText").textContent = "⏳ 邮件将在 " + undoCountdown + " 秒后发出...";
          $("undoSendBar").classList.remove("hidden");
          $("sendBtn").textContent = "等待撤回缓冲...";
          undoTimer = setInterval(() => {
            undoCountdown -= 1;
            if (undoCountdown <= 0) {
              clearInterval(undoTimer);
              undoTimer = null;
              const p = undoPayload;
              if (p) executeSendNow(p);
            } else {
              $("undoSendText").textContent = "⏳ 邮件将在 " + undoCountdown + " 秒后发出...";
            }
          }, 1000);
        } else {
          await executeSendNow(payload);
        }
      } catch (err) {
        st.textContent = "发送失败：" + err.message;
        st.className = "status-msg status-err";
        $("sendBtn").disabled = false;
        $("sendBtn").textContent = "发送邮件";
      }
    });

    // === Gmail-like Keyboard Shortcuts ===
    document.addEventListener("keydown", (e) => {
      if ($("appView").classList.contains("hidden")) return;
      const tag = (document.activeElement?.tagName || "").toLowerCase();
      const inInput = tag === "input" || tag === "textarea" || tag === "select";
      if (e.key === "Escape") {
        $("detailModal").classList.add("hidden");
        $("sentDetailModal").classList.add("hidden");
        $("mgmtModal").classList.add("hidden");
        $("shortcutModal").classList.add("hidden");
        return;
      }
      if (inInput || e.metaKey || e.ctrlKey || e.altKey) return;
      const detailOpen = !$("detailModal").classList.contains("hidden");
      if (e.key === "?") { e.preventDefault(); $("shortcutModal").classList.remove("hidden"); return; }
      if (e.key === "/") { e.preventDefault(); $("searchInput").focus(); return; }
      if (e.key === "c") { e.preventDefault(); $("toInput").focus(); $("composeCard")?.scrollTo({ top: 0, behavior: "smooth" }); window.scrollTo({ top: 0, behavior: "smooth" }); return; }
      if (detailOpen && currentDetail) {
        if (e.key === "r") { e.preventDefault(); fillReplyFromCurrent(); return; }
        if (e.key === "f") { e.preventDefault(); fillForwardFromCurrent(); return; }
        if (e.key === "s") { e.preventDefault(); toggleStar([currentDetail.id], !currentDetail.is_starred); return; }
        if (e.key === "e") { e.preventDefault(); $("detailModal").classList.add("hidden"); moveMessages([currentDetail.id], "archive"); return; }
        if (e.key === "#") { e.preventDefault(); $("mDelete").click(); return; }
        return;
      }
      if (isFolderTab(activeTab) && inboxItemsCache.length) {
        if (e.key === "j") { e.preventDefault(); focusedIdx = Math.min(focusedIdx + 1, inboxItemsCache.length - 1); renderInboxCards(inboxItemsCache); document.querySelector(".mail-item.focused")?.scrollIntoView({ block: "nearest", behavior: "smooth" }); return; }
        if (e.key === "k") { e.preventDefault(); focusedIdx = Math.max(focusedIdx - 1, 0); renderInboxCards(inboxItemsCache); document.querySelector(".mail-item.focused")?.scrollIntoView({ block: "nearest", behavior: "smooth" }); return; }
        const cur = inboxItemsCache[focusedIdx];
        if (!cur) return;
        if (e.key === "Enter") { e.preventDefault(); openDetail(cur.id); return; }
        if (e.key === "s") { e.preventDefault(); toggleStar([cur.id], !cur.is_starred); return; }
        if (e.key === "e") { e.preventDefault(); moveMessages([cur.id], "archive"); return; }
        if (e.key === "#") { e.preventDefault(); moveMessages([cur.id], "trash"); return; }
      }
    });

    let isMultiUser = false;
    let currentUser = null;

    function applyUserSessionUi(multiUser, user) {
      isMultiUser = Boolean(multiUser);
      currentUser = user || null;
      const emailWrap = $("emailFieldWrap");
      const emailInput = $("emailInput");
      if (emailWrap && emailInput) {
        emailWrap.classList.toggle("hidden", !isMultiUser);
        emailInput.required = isMultiUser;
      }
      const badge = $("userBadge");
      if (badge) {
        if (isMultiUser && currentUser && currentUser.email) {
          badge.textContent = (currentUser.role === "admin" ? "👑 " : "👤 ") + currentUser.email;
          badge.classList.remove("hidden");
        } else {
          badge.classList.add("hidden");
        }
      }
      const adminOnly = !currentUser || currentUser.role === "admin";
      document.querySelectorAll('#mgmtTabs [data-mtab="rules"], #mgmtTabs [data-mtab="settings"]').forEach((btn) => {
        btn.classList.toggle("hidden", !adminOnly);
      });
      if (!adminOnly && currentUser && Array.isArray(currentUser.prefixes) && currentUser.prefixes[0] && currentUser.prefixes[0] !== "*") {
        const fp = $("fromPrefix");
        if (fp && (!fp.value || fp.value === "dev")) fp.value = currentUser.prefixes[0];
      }
    }

    $("loginForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      $("loginErr").classList.add("hidden");
      try {
        const payload = { password: $("pwInput").value };
        if (isMultiUser && $("emailInput")) payload.email = $("emailInput").value.trim();
        const res = await fetch("/ui/login", {
          method: "POST", credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "密码错误");
        $("pwInput").value = "";
        applyUserSessionUi(isMultiUser, data.user || currentUser);
        $("loginView").classList.add("hidden");
        $("appView").classList.remove("hidden");
        loadContactsAndSettings();
        loadInbox();
        startAutoPoll();
      } catch (err) {
        $("loginErr").textContent = err.message;
        $("loginErr").classList.remove("hidden");
      }
    });

    $("logoutBtn").onclick = async () => {
      stopAutoPoll();
      await fetch("/ui/logout", { method: "POST", credentials: "same-origin" });
      currentUser = null;
      applyUserSessionUi(isMultiUser, null);
      $("appView").classList.add("hidden");
      $("loginView").classList.remove("hidden");
    };

    syncTopToggles();
    (async () => {
      try {
        const res = await fetch("/ui/me", { credentials: "same-origin" });
        const d = await res.json();
        applyUserSessionUi(d.multi_user, d.user);
        if (d.authenticated) {
          $("appView").classList.remove("hidden");
          loadContactsAndSettings();
          loadInbox();
          startAutoPoll();
        } else {
          $("loginView").classList.remove("hidden");
        }
      } catch {
        $("loginView").classList.remove("hidden");
      }
    })();