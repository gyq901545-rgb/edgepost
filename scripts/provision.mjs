#!/usr/bin/env node
/**
 * EdgePost zero-click Cloudflare + Resend domain provisioner.
 *
 * Automates the dashboard steps that `wrangler` alone cannot perform:
 *   1. Locate the Cloudflare Zone for MAIL_DOMAIN
 *   2. Ensure inbound Email Routing MX + SPF DNS records exist
 *   3. Bind Email Routing Catch-all → your EdgePost Worker (with live-worker overwrite guard)
 *   4. (If Resend key supplied) Create/read Resend domain, upsert DKIM/SPF/DMARC DNS records, trigger verify
 *   5. (Optional) Attach a Workers Custom Domain (e.g. mail.example.com)
 *
 * Standalone CLI usage:
 *   CLOUDFLARE_API_TOKEN=... RESEND_API_KEY=... \
 *     node scripts/provision.mjs --domain mail.example.com --worker edgepost --custom-domain webmail.example.com --dry-run
 *
 * Required temporary Cloudflare API Token permissions (revoke after setup):
 *   - Zone → DNS → Edit
 *   - Zone → Zone Settings → Edit (required by Cloudflare to enable Email Routing on a new zone)
 *   - Zone → Email Routing Rules → Edit
 *   - Account → Workers Scripts → Edit (for Custom Domain attachment)
 */
import { pathToFileURL } from "node:url";

const CF_API = "https://api.cloudflare.com/client/v4";
const RESEND_API = "https://api.resend.com";

const CLOUDFLARE_EMAIL_MX = [
  { content: "route1.mx.cloudflare.net", priority: 69 },
  { content: "route2.mx.cloudflare.net", priority: 86 },
  { content: "route3.mx.cloudflare.net", priority: 32 },
];

/**
 * Normalize a DNS record name against a mail domain into lowercase FQDN.
 * @param {string} name
 * @param {string} domain
 * @returns {string}
 */
export function normalizeFqdn(name, domain) {
  const dom = String(domain || "").trim().toLowerCase().replace(/\.$/, "");
  const raw = String(name || "").trim().toLowerCase().replace(/\.$/, "");
  if (!raw || raw === "@") return dom;
  if (raw === dom || raw.endsWith(`.${dom}`)) return raw;
  return `${raw}.${dom}`;
}

/**
 * Strip matching outer double-quotes from a DNS TXT content string.
 * @param {string} s
 * @returns {string}
 */
export function unquoteTxt(s) {
  const t = String(s || "").trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) return t.slice(1, -1);
  return t;
}

/**
 * Idempotently merge an SPF mechanism (e.g. `include:_spf.mx.cloudflare.net`) into an existing SPF record.
 * Per RFC 7208 §6.1, refuses to append `~all` onto records using `redirect=` so existing delegation is not broken.
 * @param {string | null | undefined} existingRaw
 * @param {string} mechanism
 * @returns {{ value: string, changed: boolean, conflict?: "spf_redirect" }}
 */
export function mergeSpfValue(existingRaw, mechanism) {
  const mech = String(mechanism || "").trim();
  const cur = unquoteTxt(existingRaw || "");
  if (!cur) {
    return { value: `v=spf1 ${mech} ~all`, changed: true };
  }
  const tokens = cur.split(/\s+/).filter(Boolean);
  if (tokens.some((t) => t.toLowerCase() === mech.toLowerCase())) {
    return { value: cur, changed: false };
  }
  if (tokens.some((t) => /^redirect=/i.test(t))) {
    return { value: cur, changed: false, conflict: "spf_redirect" };
  }
  const allIdx = tokens.findIndex((t) => /^[~?\-+]?all$/i.test(t));
  if (allIdx >= 0) {
    tokens.splice(allIdx, 0, mech);
  } else {
    tokens.push(mech, "~all");
  }
  return { value: tokens.join(" "), changed: true };
}

/**
 * Find the longest matching Cloudflare zone for a hostname/domain.
 * @param {Array<{ id: string, name: string, account?: { id?: string } }>} zones
 * @param {string} hostname
 */
export function matchZoneForDomain(zones, hostname) {
  const target = String(hostname || "").trim().toLowerCase().replace(/\.$/, "");
  const matches = (zones || []).filter((z) => {
    const zn = String(z?.name || "").toLowerCase().replace(/\.$/, "");
    return zn && (target === zn || target.endsWith(`.${zn}`));
  });
  matches.sort((a, b) => b.name.length - a.name.length);
  return matches[0] || null;
}

/**
 * Upsert a single Cloudflare DNS record idempotently.
 * @param {(path: string, init?: RequestInit) => Promise<any>} cfReq
 * @param {string} zoneId
 * @param {any[]} existingRecords
 * @param {{ type: string, name: string, content: string, priority?: number, ttl?: number, proxied?: boolean, matchMode?: "exact" | "spf" | "dmarc" | "singleton" }} desired
 * @param {{ dryRun?: boolean }} [opts]
 */
export async function upsertDnsRecord(cfReq, zoneId, existingRecords, desired, { dryRun = false } = {}) {
  const type = String(desired.type || "TXT").toUpperCase();
  const name = String(desired.name || "").trim().toLowerCase().replace(/\.$/, "");
  const content = String(desired.content || "").trim();
  const ttl = Number(desired.ttl || 1);
  const proxied = Boolean(desired.proxied ?? false);
  const matchMode = desired.matchMode || (type === "CNAME" ? "singleton" : "exact");

  const sameTypeName = existingRecords.filter(
    (r) => String(r.type || "").toUpperCase() === type && String(r.name || "").toLowerCase().replace(/\.$/, "") === name
  );

  if (matchMode === "dmarc") {
    const existingDmarc = sameTypeName.find((r) => /^v=dmarc1\b/i.test(unquoteTxt(r.content)));
    if (existingDmarc) {
      return { action: "skip", reason: "dmarc already configured", type, name, content: unquoteTxt(existingDmarc.content) };
    }
  } else if (matchMode === "spf") {
    const existingSpf = sameTypeName.find((r) => /^v=spf1\b/i.test(unquoteTxt(r.content)));
    if (existingSpf) {
      const merged = mergeSpfValue(existingSpf.content, content);
      if (merged.conflict === "spf_redirect") {
        return {
          action: "skip_conflict",
          reason: "existing SPF uses redirect= (RFC 7208 forbids combining redirect= with ~all); merge manually",
          type,
          name,
          content: merged.value,
          id: existingSpf.id,
        };
      }
      if (!merged.changed) {
        return { action: "skip", reason: "spf already includes mechanism", type, name, content: merged.value };
      }
      if (dryRun) {
        return { action: "would_update", type, name, content: merged.value, id: existingSpf.id };
      }
      const res = await cfReq(`/zones/${zoneId}/dns_records/${existingSpf.id}`, {
        method: "PUT",
        body: JSON.stringify({ type: "TXT", name, content: merged.value, ttl, proxied: false }),
      });
      existingSpf.content = merged.value;
      return { action: "updated", type, name, content: merged.value, id: res.result?.id || existingSpf.id };
    }
    const freshSpf = mergeSpfValue("", content).value;
    if (dryRun) {
      return { action: "would_create", type: "TXT", name, content: freshSpf };
    }
    const res = await cfReq(`/zones/${zoneId}/dns_records`, {
      method: "POST",
      body: JSON.stringify({ type: "TXT", name, content: freshSpf, ttl, proxied: false }),
    });
    if (res.result) existingRecords.push(res.result);
    return { action: "created", type: "TXT", name, content: freshSpf, id: res.result?.id };
  } else if (matchMode === "singleton") {
    const existing = sameTypeName[0];
    if (existing) {
      const curVal = unquoteTxt(existing.content).toLowerCase().replace(/\.$/, "");
      const wantVal = unquoteTxt(content).toLowerCase().replace(/\.$/, "");
      if (curVal === wantVal && Boolean(existing.proxied) === proxied) {
        return { action: "skip", reason: "already matches", type, name, content };
      }
      if (dryRun) {
        return { action: "would_update", type, name, content, id: existing.id };
      }
      const res = await cfReq(`/zones/${zoneId}/dns_records/${existing.id}`, {
        method: "PUT",
        body: JSON.stringify({ type, name, content, ttl, proxied }),
      });
      existing.content = content;
      return { action: "updated", type, name, content, id: res.result?.id || existing.id };
    }
  } else {
    const exact = sameTypeName.find((r) => {
      const cur = unquoteTxt(r.content).replace(/\.$/, "");
      const want = unquoteTxt(content).replace(/\.$/, "");
      if (type === "MX") return cur.toLowerCase() === want.toLowerCase();
      return cur === want;
    });
    if (exact) {
      return { action: "skip", reason: "already exists", type, name, content };
    }
  }

  /** @type {Record<string, any>} */
  const payload = { type, name, content, ttl, proxied };
  if (type === "MX") payload.priority = Number(desired.priority ?? 10);

  if (dryRun) {
    return { action: "would_create", ...payload };
  }
  const res = await cfReq(`/zones/${zoneId}/dns_records`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
  if (res.result) existingRecords.push(res.result);
  return { action: "created", ...payload, id: res.result?.id };
}

/**
 * Full zero-click Cloudflare Email Routing + DNS + Resend + Custom Domain provisioning.
 * @param {{
 *   cfToken: string,
 *   domain: string,
 *   workerName?: string,
 *   accountId?: string,
 *   customDomain?: string,
 *   resendApiKey?: string,
 *   resendRegion?: string,
 *   dmarcPolicy?: "none" | "quarantine" | "reject",
 *   forceCatchAll?: boolean,
 *   dryRun?: boolean,
 *   fetchImpl?: typeof fetch
 * }} opts
 */
export async function provisionDomain(opts) {
  const {
    cfToken,
    domain,
    workerName = "edgepost",
    accountId: explicitAccountId = "",
    customDomain = "",
    resendApiKey = "",
    resendRegion = "us-east-1",
    dmarcPolicy = "quarantine",
    forceCatchAll = false,
    dryRun = false,
    fetchImpl = globalThis.fetch,
  } = opts || {};

  if (!cfToken) throw new Error("CLOUDFLARE_API_TOKEN is required for auto-provisioning");
  const cleanDomain = String(domain || "").trim().toLowerCase().replace(/\.$/, "");
  if (!cleanDomain || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(cleanDomain)) {
    throw new Error(`invalid domain: ${domain}`);
  }

  /** @type {Array<Record<string, any>>} */
  const steps = [];
  /** @type {string[]} */
  const warnings = [];

  async function cfReq(path, init = {}, allowError = false) {
    const res = await fetchImpl(`${CF_API}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${cfToken}`,
        "Content-Type": "application/json",
        ...(init.headers || {}),
      },
    });
    const json = await res.json().catch(() => ({ success: false, errors: [{ message: `HTTP ${res.status}` }] }));
    if (!allowError && (!res.ok || json.success === false)) {
      const msg = (json.errors || []).map((e) => `${e.code || res.status}: ${e.message}`).join("; ") || `HTTP ${res.status}`;
      throw new Error(`Cloudflare API ${init.method || "GET"} ${path} failed: ${msg}`);
    }
    return { status: res.status, ok: res.ok && json.success !== false, result: json.result, errors: json.errors || [] };
  }

  async function resendReq(path, init = {}, allowError = false) {
    const res = await fetchImpl(`${RESEND_API}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${resendApiKey}`,
        "Content-Type": "application/json",
        ...(init.headers || {}),
      },
    });
    const json = await res.json().catch(() => ({ message: `HTTP ${res.status}` }));
    if (!allowError && !res.ok) {
      throw new Error(`Resend API ${init.method || "GET"} ${path} failed: ${json.message || res.status}`);
    }
    return { status: res.status, ok: res.ok, data: json };
  }

  // 1. Locate Cloudflare Zone
  const zonesRes = await cfReq("/zones?per_page=50");
  const zone = matchZoneForDomain(zonesRes.result || [], cleanDomain);
  if (!zone) {
    throw new Error(`Cloudflare zone not found for "${cleanDomain}" (add the domain to Cloudflare first)`);
  }
  const accountId = explicitAccountId || zone.account?.id || "";
  steps.push({ step: "zone", action: "found", zone_id: zone.id, zone_name: zone.name, account_id: accountId });

  // 2. Load existing DNS records
  const dnsList = await cfReq(`/zones/${zone.id}/dns_records?per_page=200`);
  let existingDns = Array.isArray(dnsList.result) ? dnsList.result : [];

  // 3. Ensure inbound Cloudflare Email Routing MX + SPF records
  const hasCfMx = existingDns.some(
    (r) =>
      String(r.type).toUpperCase() === "MX" &&
      String(r.name).toLowerCase() === cleanDomain &&
      /\.mx\.cloudflare\.net\.?$/i.test(String(r.content || ""))
  );
  if (hasCfMx) {
    steps.push({ step: "email_routing_mx", action: "skip", reason: "Cloudflare MX records already present", domain: cleanDomain });
  } else {
    let enabledViaApi = false;
    if (!dryRun) {
      const en = await cfReq(`/zones/${zone.id}/email/routing/dns`, { method: "POST" }, true);
      if (en.ok) {
        enabledViaApi = true;
        steps.push({ step: "email_routing_mx", action: "enabled_via_api", domain: cleanDomain });
        // Refresh DNS snapshot so the SPF record Cloudflare auto-created is not duplicated below.
        const refreshed = await cfReq(`/zones/${zone.id}/dns_records?per_page=200`, {}, true);
        if (refreshed.ok && Array.isArray(refreshed.result)) {
          existingDns = refreshed.result;
        }
      } else {
        warnings.push(
          `Cloudflare Email Routing master switch could not be enabled via API (HTTP ${en.status}). Add "Zone -> Zone Settings -> Edit" to your API token (or click "Enable Email Routing" once in Cloudflare Dashboard) — raw MX records alone will bounce inbound mail until Email Routing is enabled.`
        );
      }
    }
    if (!enabledViaApi) {
      for (const mx of CLOUDFLARE_EMAIL_MX) {
        const r = await upsertDnsRecord(
          cfReq,
          zone.id,
          existingDns,
          { type: "MX", name: cleanDomain, content: mx.content, priority: mx.priority, proxied: false },
          { dryRun }
        );
        steps.push({ step: "email_routing_mx", ...r });
      }
    }
  }
  const spfInbound = await upsertDnsRecord(
    cfReq,
    zone.id,
    existingDns,
    { type: "TXT", name: cleanDomain, content: "include:_spf.mx.cloudflare.net", matchMode: "spf" },
    { dryRun }
  );
  steps.push({ step: "email_routing_spf", ...spfInbound });
  if (spfInbound.action === "skip_conflict") {
    warnings.push(`SPF record on "${cleanDomain}" uses redirect= ("${spfInbound.content}"). Skipped automatic rewrite to avoid violating RFC 7208 — merge "include:_spf.mx.cloudflare.net" manually.`);
  }

  // 4. Bind Email Routing Catch-all -> Worker (with guard against hijacking a different live Worker)
  const caGet = await cfReq(`/zones/${zone.id}/email/routing/rules/catch_all`, {}, true);
  if (!caGet.ok) {
    warnings.push(`Cannot read Email Routing catch-all rule (HTTP ${caGet.status}): ensure token has Zone -> Email Routing Rules -> Edit`);
  } else {
    const cur = caGet.result || {};
    const curAction = Array.isArray(cur.actions) ? cur.actions[0] : null;
    const curWorker = curAction?.type === "worker" && Array.isArray(curAction.value) ? curAction.value[0] : "";
    if (cur.enabled && curWorker === workerName) {
      steps.push({ step: "email_routing_catch_all", action: "skip", reason: `already routed to worker "${workerName}"` });
    } else if (cur.enabled && curWorker && curWorker !== workerName && !forceCatchAll) {
      warnings.push(
        `Catch-all is currently active on another worker ("${curWorker}"). Skipped overwrite for safety — pass --force-catch-all to replace it.`
      );
      steps.push({
        step: "email_routing_catch_all",
        action: "skip_conflict",
        current_worker: curWorker,
        desired_worker: workerName,
      });
    } else if (dryRun) {
      steps.push({
        step: "email_routing_catch_all",
        action: "would_update",
        previous_enabled: Boolean(cur.enabled),
        previous_action: curAction?.type || "none",
        worker: workerName,
      });
    } else {
      await cfReq(`/zones/${zone.id}/email/routing/rules/catch_all`, {
        method: "PUT",
        body: JSON.stringify({
          actions: [{ type: "worker", value: [workerName] }],
          enabled: true,
          matchers: [{ type: "all" }],
          name: `EdgePost catch-all (${workerName})`,
        }),
      });
      steps.push({ step: "email_routing_catch_all", action: "updated", worker: workerName });
    }
  }

  // 5. Resend domain + DKIM / SPF / DMARC auto-provisioning (optional)
  if (resendApiKey) {
    const listRes = await resendReq("/domains");
    const domains = Array.isArray(listRes.data?.data) ? listRes.data.data : [];
    const existing = domains.find((d) => String(d.name || "").toLowerCase() === cleanDomain);
    let domainObj = null;

    if (existing) {
      const det = await resendReq(`/domains/${existing.id}`);
      domainObj = det.data;
      steps.push({ step: "resend_domain", action: "found", id: existing.id, status: domainObj?.status || existing.status });
    } else if (dryRun) {
      steps.push({ step: "resend_domain", action: "would_create", domain: cleanDomain, region: resendRegion });
    } else {
      const created = await resendReq("/domains", {
        method: "POST",
        body: JSON.stringify({ name: cleanDomain, region: resendRegion }),
      });
      domainObj = created.data;
      steps.push({ step: "resend_domain", action: "created", id: domainObj?.id, status: domainObj?.status });
    }

    const resendRecords = Array.isArray(domainObj?.records) ? domainObj.records : [];
    for (const rec of resendRecords) {
      const recType = String(rec.type || "").toUpperCase();
      if (!["TXT", "CNAME", "MX"].includes(recType)) continue;
      const fqdn = normalizeFqdn(rec.name, cleanDomain);
      const isSpfTxt = recType === "TXT" && /^v=spf1\b/i.test(String(rec.value || ""));
      const desired = {
        type: recType,
        name: fqdn,
        content: String(rec.value || "").trim(),
        priority: rec.priority !== undefined ? Number(rec.priority) : undefined,
        proxied: false,
        matchMode: isSpfTxt ? /** @type {"spf"} */ ("spf") : recType === "CNAME" ? /** @type {"singleton"} */ ("singleton") : /** @type {"exact"} */ ("exact"),
      };
      if (isSpfTxt) {
        // Extract include/ip mechanisms if merging into an existing root SPF, else upsert exact record
        const existingSpf = existingDns.find(
          (r) => String(r.type).toUpperCase() === "TXT" && String(r.name).toLowerCase() === fqdn && /^v=spf1\b/i.test(unquoteTxt(r.content))
        );
        if (!existingSpf) desired.matchMode = "exact";
        else {
          const inc = String(rec.value || "").match(/include:\S+/i)?.[0];
          if (inc) desired.content = inc;
          else desired.matchMode = "exact";
        }
      }
      const r = await upsertDnsRecord(cfReq, zone.id, existingDns, desired, { dryRun });
      steps.push({ step: `resend_dns_${String(rec.record || recType).toLowerCase()}`, ...r });
      if (r.action === "skip_conflict") {
        warnings.push(`SPF record on "${fqdn}" uses redirect= ("${r.content}"). Skipped automatic rewrite to avoid violating RFC 7208 — merge manually.`);
      }
    }

    // Ensure DMARC exists without downgrading stricter existing policy (e.g. p=reject)
    const dmarcRes = await upsertDnsRecord(
      cfReq,
      zone.id,
      existingDns,
      {
        type: "TXT",
        name: `_dmarc.${cleanDomain}`,
        content: `v=DMARC1; p=${dmarcPolicy};`,
        matchMode: "dmarc",
      },
      { dryRun }
    );
    steps.push({ step: "dmarc", ...dmarcRes });

    if (domainObj?.id && domainObj.status !== "verified") {
      if (dryRun) {
        steps.push({ step: "resend_verify", action: "would_verify", id: domainObj.id });
      } else {
        const ver = await resendReq(`/domains/${domainObj.id}/verify`, { method: "POST" }, true);
        steps.push({ step: "resend_verify", action: ver.ok ? "triggered" : "failed", id: domainObj.id, status: ver.status });
      }
    } else if (domainObj?.status === "verified") {
      steps.push({ step: "resend_verify", action: "skip", reason: "domain already verified", id: domainObj.id });
    }
  }

  // 6. Optional Workers Custom Domain (e.g. mail.example.com -> edgepost)
  const cleanCustom = String(customDomain || "").trim().toLowerCase().replace(/\.$/, "");
  if (cleanCustom) {
    const customZone = matchZoneForDomain(zonesRes.result || [], cleanCustom);
    if (!customZone) {
      warnings.push(`Custom domain "${cleanCustom}" does not belong to any zone in this Cloudflare account — skipped.`);
    } else if (!accountId) {
      warnings.push(`Missing accountId for Workers Custom Domain "${cleanCustom}" — skipped.`);
    } else {
      const domsRes = await cfReq(`/accounts/${accountId}/workers/domains?zone_id=${customZone.id}`, {}, true);
      const existingDom = (domsRes.result || []).find((d) => String(d.hostname || "").toLowerCase() === cleanCustom);
      if (existingDom && existingDom.service === workerName) {
        steps.push({ step: "custom_domain", action: "skip", hostname: cleanCustom, service: workerName });
      } else if (dryRun) {
        steps.push({
          step: "custom_domain",
          action: "would_attach",
          hostname: cleanCustom,
          service: workerName,
          zone_id: customZone.id,
        });
      } else {
        const putRes = await cfReq(`/accounts/${accountId}/workers/domains`, {
          method: "PUT",
          body: JSON.stringify({
            hostname: cleanCustom,
            service: workerName,
            environment: "production",
            zone_id: customZone.id,
            zone_name: customZone.name,
            enabled: true,
          }),
        });
        steps.push({ step: "custom_domain", action: "attached", hostname: cleanCustom, service: workerName, id: putRes.result?.id });
      }
    }
  }

  return {
    ok: true,
    dryRun,
    domain: cleanDomain,
    worker: workerName,
    zone: { id: zone.id, name: zone.name },
    steps,
    warnings,
  };
}

/**
 * Parse CLI arguments for standalone execution.
 * @param {string[]} argv
 */
function parseArgs(argv) {
  /** @type {Record<string, string | boolean>} */
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq > 0) {
      args[a.slice(2, eq)] = a.slice(eq + 1);
    } else {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        args[a.slice(2)] = next;
        i++;
      } else {
        args[a.slice(2)] = true;
      }
    }
  }
  return args;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2));
  const domain = String(args.domain || process.env.MAIL_DOMAIN || "");
  const workerName = String(args.worker || process.env.WORKER_NAME || "edgepost");
  const customDomain = String(args["custom-domain"] || process.env.CUSTOM_DOMAIN || "");
  const cfToken = String(args["cf-token"] || process.env.CLOUDFLARE_API_TOKEN || "");
  const resendApiKey = String(args["resend-key"] || process.env.RESEND_API_KEY || "");
  const accountId = String(args["account-id"] || process.env.CLOUDFLARE_ACCOUNT_ID || "");
  const dmarcPolicy = /** @type {"none" | "quarantine" | "reject"} */ (String(args["dmarc-policy"] || "quarantine"));
  const dryRun = Boolean(args["dry-run"]);
  const forceCatchAll = Boolean(args["force-catch-all"]);
  const asJson = Boolean(args.json);

  if (!domain || !cfToken) {
    console.error(
      "Usage: CLOUDFLARE_API_TOKEN=... [RESEND_API_KEY=...] node scripts/provision.mjs --domain <domain> [--worker edgepost] [--custom-domain mail.example.com] [--dry-run] [--force-catch-all] [--json]"
    );
    process.exit(1);
  }

  provisionDomain({
    cfToken,
    domain,
    workerName,
    accountId,
    customDomain,
    resendApiKey,
    dmarcPolicy,
    forceCatchAll,
    dryRun,
  })
    .then((report) => {
      if (asJson) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      console.log(`\n📮 EdgePost provision ${report.dryRun ? "(DRY RUN)" : ""}: ${report.domain} → worker ${report.worker}`);
      for (const s of report.steps) {
        const detail = [s.type, s.name, s.hostname, s.worker, s.reason].filter(Boolean).join(" ");
        console.log(`  [${s.action}] ${s.step}${detail ? " — " + detail : ""}`);
      }
      for (const w of report.warnings) {
        console.log(`  ⚠ ${w}`);
      }
    })
    .catch((err) => {
      console.error(`✘ ${err.message || err}`);
      process.exit(1);
    });
}
