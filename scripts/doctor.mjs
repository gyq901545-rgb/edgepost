#!/usr/bin/env node
/**
 * EdgePost zero-write preflight doctor (`npm run doctor`).
 *
 * Verifies local runtime, Cloudflare API Token permissions, Email Routing
 * master switch status, DNS/SPF/Catch-all conflicts, and Resend domain quota
 * BEFORE making any writes — so humans and AI agents fix everything in one shot.
 *
 * Usage:
 *   CLOUDFLARE_API_TOKEN=... [RESEND_API_KEY=...] \
 *     npm run doctor -- --domain example.com --worker edgepost --custom-domain mail.example.com [--json]
 */
import { pathToFileURL } from "node:url";
import { matchZoneForDomain, unquoteTxt } from "./provision.mjs";

const CF_API = "https://api.cloudflare.com/client/v4";
const RESEND_API = "https://api.resend.com";
const MIN_NODE = [22, 12, 0];

/**
 * Parse a semver string like "v22.23.5" or "22.12.0" into [major, minor, patch].
 * @param {string} raw
 * @returns {[number, number, number]}
 */
export function parseSemver(raw) {
  const m = String(raw || "").trim().replace(/^v/i, "").match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return [0, 0, 0];
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/**
 * Compare two [major, minor, patch] tuples; returns true if current >= min.
 * @param {[number, number, number]} cur
 * @param {[number, number, number]} min
 */
export function semverGte(cur, min) {
  for (let i = 0; i < 3; i++) {
    if (cur[i] !== min[i]) return cur[i] > min[i];
  }
  return true;
}

/**
 * Run zero-write preflight diagnostics for EdgePost deployment & provisioning.
 * @param {{
 *   nodeVersion?: string,
 *   cfToken?: string,
 *   domain?: string,
 *   workerName?: string,
 *   customDomain?: string,
 *   accountId?: string,
 *   resendApiKey?: string,
 *   fetchImpl?: typeof fetch
 * }} [opts]
 */
export async function runDoctor(opts = {}) {
  const {
    nodeVersion = process.version,
    cfToken = "",
    domain = "",
    workerName = "edgepost",
    customDomain = "",
    accountId: explicitAccountId = "",
    resendApiKey = "",
    fetchImpl = globalThis.fetch,
  } = opts;

  /** @type {Array<{ id: string, status: "pass" | "warn" | "fail", summary: string, detail?: string, fix?: string }>} */
  const checks = [];
  const add = (id, status, summary, detail = "", fix = "") => {
    /** @type {{ id: string, status: "pass" | "warn" | "fail", summary: string, detail?: string, fix?: string }} */
    const item = { id, status, summary };
    if (detail) item.detail = detail;
    if (fix) item.fix = fix;
    checks.push(item);
  };

  // 1. Node.js runtime check
  const parsedNode = parseSemver(nodeVersion);
  if (semverGte(parsedNode, MIN_NODE)) {
    add("node_version", "pass", `Node.js ${nodeVersion} satisfies >=22.12.0`);
  } else {
    add(
      "node_version",
      "fail",
      `Node.js ${nodeVersion} is too old (requires >=22.12.0 for node:sqlite tests and wrangler@4)`,
      "",
      "Install Node.js 22.12+ (e.g. via nvm or NodeSource 22.x)"
    );
  }

  const cleanDomain = String(domain || "").trim().toLowerCase().replace(/\.$/, "");
  const cleanCustom = String(customDomain || "").trim().toLowerCase().replace(/\.$/, "");

  async function cfGet(path) {
    const res = await fetchImpl(`${CF_API}${path}`, {
      headers: {
        Authorization: `Bearer ${cfToken}`,
        "Content-Type": "application/json",
      },
    });
    const json = await res.json().catch(() => ({ success: false, errors: [{ message: `HTTP ${res.status}` }] }));
    return {
      status: res.status,
      ok: res.ok && json.success !== false,
      result: json.result,
      errors: json.errors || [],
    };
  }

  // 2. Cloudflare API Token & Zone discovery
  let zone = null;
  let accountId = explicitAccountId || "";
  /** @type {any[]} */
  let zones = [];
  if (!cfToken) {
    add(
      "cf_token",
      "warn",
      "CLOUDFLARE_API_TOKEN not set — skipped live Cloudflare permission checks",
      "",
      "Export CLOUDFLARE_API_TOKEN and re-run `npm run doctor -- --domain yourdomain.com` before provisioning"
    );
  } else {
    const zRes = await cfGet("/zones?per_page=50");
    if (!zRes.ok) {
      const msg = (zRes.errors || []).map((e) => `${e.code || zRes.status}: ${e.message}`).join("; ");
      add(
        "cf_token",
        "fail",
        `Cloudflare API token cannot list zones (HTTP ${zRes.status})`,
        msg,
        "Ensure token is valid and includes Zone → Zone → Read (All zones)"
      );
    } else {
      zones = Array.isArray(zRes.result) ? zRes.result : [];
      add("cf_token", "pass", `Cloudflare API token active (${zones.length} zone(s) visible)`);

      if (!cleanDomain) {
        add("cf_zone", "warn", "No --domain specified — pass --domain <yourdomain.com> for full zone checks");
      } else {
        zone = matchZoneForDomain(zones, cleanDomain);
        if (!zone) {
          add(
            "cf_zone",
            "fail",
            `Domain "${cleanDomain}" not found in this Cloudflare account`,
            `Visible zones: ${zones.map((z) => z.name).join(", ") || "(none)"}`,
            "Add the domain to Cloudflare DNS first (note: free subdomains must be on the Public Suffix List and support NS delegation)"
          );
        } else {
          accountId = accountId || zone.account?.id || "";
          add("cf_zone", "pass", `Matched Cloudflare zone "${zone.name}" (${zone.id})`);
        }
      }
    }
  }

  // 3. Zone-level DNS, Email Routing Settings (Zone Settings Write), and Catch-all checks
  if (cfToken && zone) {
    // 3a. DNS records read + SPF redirect / MX conflict inspection
    const dnsRes = await cfGet(`/zones/${zone.id}/dns_records?per_page=200`);
    let hasCfMx = false;
    if (!dnsRes.ok) {
      add(
        "cf_dns",
        "fail",
        `Cannot read DNS records for "${zone.name}" (HTTP ${dnsRes.status})`,
        "",
        "Add Zone → DNS → Edit to your Cloudflare API token"
      );
    } else {
      const records = Array.isArray(dnsRes.result) ? dnsRes.result : [];
      const mxRecs = records.filter(
        (r) => String(r.type).toUpperCase() === "MX" && String(r.name).toLowerCase().replace(/\.$/, "") === cleanDomain
      );
      hasCfMx = mxRecs.some((r) => /\.mx\.cloudflare\.net\.?$/i.test(String(r.content || "")));
      const nonCfMx = mxRecs.filter((r) => !/\.mx\.cloudflare\.net\.?$/i.test(String(r.content || "")));
      if (nonCfMx.length) {
        add(
          "cf_dns_mx",
          "warn",
          `Existing non-Cloudflare MX record(s) found on "${cleanDomain}"`,
          nonCfMx.map((r) => `${r.priority ?? ""} ${r.content}`).join(", "),
          "Remove conflicting third-party MX records before enabling Cloudflare Email Routing"
        );
      } else if (hasCfMx) {
        add("cf_dns_mx", "pass", `Cloudflare Email Routing MX records already present on "${cleanDomain}"`);
      } else {
        add("cf_dns_mx", "pass", `DNS readable (${records.length} record(s)); no conflicting MX on "${cleanDomain}"`);
      }

      const spfRec = records.find(
        (r) =>
          String(r.type).toUpperCase() === "TXT" &&
          String(r.name).toLowerCase().replace(/\.$/, "") === cleanDomain &&
          /^v=spf1\b/i.test(unquoteTxt(r.content))
      );
      if (spfRec && /\bredirect=/i.test(unquoteTxt(spfRec.content))) {
        add(
          "cf_dns_spf",
          "warn",
          `Existing SPF on "${cleanDomain}" uses redirect= (RFC 7208 conflict risk)`,
          unquoteTxt(spfRec.content),
          "Review and merge include:_spf.mx.cloudflare.net manually; provision.mjs will skip auto-rewriting redirect= records"
        );
      }
    }

    // 3b. Email Routing master switch check (requires Zone → Zone Settings → Read/Edit)
    const erRes = await cfGet(`/zones/${zone.id}/email/routing`);
    if (!erRes.ok) {
      add(
        "cf_email_routing_settings",
        "fail",
        `Cannot read/enable Email Routing master switch on "${zone.name}" (HTTP ${erRes.status})`,
        "Cloudflare requires Zone Settings permission to turn on Email Routing on a new zone; raw MX records alone bounce inbound mail.",
        'Add "Zone → Zone Settings → Edit" to your Cloudflare API token (or click "Enable Email Routing" once in Cloudflare Dashboard)'
      );
    } else {
      const enabled = Boolean(erRes.result?.enabled);
      const status = String(erRes.result?.status || "");
      if (enabled && status === "ready") {
        add("cf_email_routing_settings", "pass", `Email Routing enabled and ready on "${zone.name}"`);
      } else if (enabled) {
        add(
          "cf_email_routing_settings",
          "warn",
          `Email Routing enabled on "${zone.name}" (status: ${status || "pending"})`,
          "",
          "Run `npm run provision` to ensure MX/SPF records and Catch-all rule are complete"
        );
      } else {
        add(
          "cf_email_routing_settings",
          "warn",
          `Email Routing is currently disabled on "${zone.name}" (token has permission to enable it)`,
          "",
          "Run `npm run provision` to enable Email Routing automatically"
        );
      }
    }

    // 3c. Email Routing Catch-all rule check (requires Zone → Email Routing Rules → Edit)
    const caRes = await cfGet(`/zones/${zone.id}/email/routing/rules/catch_all`);
    if (!caRes.ok) {
      add(
        "cf_email_routing_catch_all",
        "fail",
        `Cannot read Email Routing Catch-all rule (HTTP ${caRes.status})`,
        "",
        'Add "Zone → Email Routing Rules → Edit" to your Cloudflare API token'
      );
    } else {
      const cur = caRes.result || {};
      const act = Array.isArray(cur.actions) ? cur.actions[0] : null;
      const curWorker = act?.type === "worker" && Array.isArray(act.value) ? act.value[0] : "";
      if (cur.enabled && curWorker === workerName) {
        add("cf_email_routing_catch_all", "pass", `Catch-all already routed to worker "${workerName}"`);
      } else if (cur.enabled && curWorker && curWorker !== workerName) {
        add(
          "cf_email_routing_catch_all",
          "warn",
          `Catch-all is active on another worker ("${curWorker}")`,
          "",
          `Pass --force-catch-all only if you intentionally want to replace "${curWorker}" with "${workerName}"`
        );
      } else {
        add("cf_email_routing_catch_all", "pass", `Catch-all rule readable and free to bind to "${workerName}"`);
      }
    }
  }

  // 4. Account-level Workers & D1 & optional Custom Domain checks
  if (cfToken && accountId) {
    const [wRes, d1Res] = await Promise.all([
      cfGet(`/accounts/${accountId}/workers/scripts`),
      cfGet(`/accounts/${accountId}/d1/database`),
    ]);
    if (!wRes.ok) {
      add(
        "cf_workers",
        "fail",
        `Cannot access Workers Scripts on account ${accountId} (HTTP ${wRes.status})`,
        "",
        'Add "Account → Workers Scripts → Edit" to your Cloudflare API token'
      );
    } else {
      const scripts = Array.isArray(wRes.result) ? wRes.result : [];
      const exists = scripts.some((s) => s?.id === workerName || s?.name === workerName);
      add(
        "cf_workers",
        "pass",
        exists
          ? `Workers access OK (worker "${workerName}" already deployed)`
          : `Workers access OK (${scripts.length} script(s); "${workerName}" ready to deploy)`
      );
    }

    if (!d1Res.ok) {
      add(
        "cf_d1",
        "fail",
        `Cannot access D1 databases on account ${accountId} (HTTP ${d1Res.status})`,
        "",
        'Add "Account → D1 → Edit" to your Cloudflare API token'
      );
    } else {
      const dbs = Array.isArray(d1Res.result) ? d1Res.result : [];
      add("cf_d1", "pass", `D1 access OK (${dbs.length} database(s))`);
    }

    if (cleanCustom) {
      const customZone = matchZoneForDomain(zones, cleanCustom);
      if (!customZone) {
        add(
          "cf_custom_domain",
          "fail",
          `Custom domain "${cleanCustom}" does not belong to any Cloudflare zone in this account`,
          "",
          "Use a hostname under one of your Cloudflare zones"
        );
      } else {
        const cdRes = await cfGet(`/accounts/${accountId}/workers/domains?zone_id=${customZone.id}`);
        if (!cdRes.ok) {
          add(
            "cf_custom_domain",
            "fail",
            `Cannot read Workers Custom Domains for "${customZone.name}" (HTTP ${cdRes.status})`,
            "",
            'Add "Account → Workers Scripts → Edit" and "Zone → Workers Routes → Edit" to your token'
          );
        } else {
          const doms = Array.isArray(cdRes.result) ? cdRes.result : [];
          const existing = doms.find((d) => String(d.hostname || "").toLowerCase() === cleanCustom);
          if (existing && existing.service !== workerName) {
            add(
              "cf_custom_domain",
              "warn",
              `Custom domain "${cleanCustom}" is already attached to worker "${existing.service}"`,
              "",
              "Choose another subdomain or confirm overwriting the existing attachment"
            );
          } else {
            add(
              "cf_custom_domain",
              "pass",
              existing
                ? `Custom domain "${cleanCustom}" already attached to "${workerName}"`
                : `Custom domain "${cleanCustom}" ready to attach to "${workerName}"`
            );
          }
        }
      }
    }
  }

  // 5. Optional Resend API key & domain quota check
  if (resendApiKey) {
    const rRes = await fetchImpl(`${RESEND_API}/domains`, {
      headers: { Authorization: `Bearer ${resendApiKey}` },
    });
    const rJson = await rRes.json().catch(() => ({ message: `HTTP ${rRes.status}` }));
    if (!rRes.ok) {
      add(
        "resend_api",
        "fail",
        `Resend API key check failed (HTTP ${rRes.status})`,
        String(rJson?.message || ""),
        "Verify RESEND_API_KEY has full access (or Sending + Domains access)"
      );
    } else {
      const doms = Array.isArray(rJson?.data) ? rJson.data : [];
      const match = cleanDomain ? doms.find((d) => String(d.name || "").toLowerCase() === cleanDomain) : null;
      if (match) {
        add("resend_api", "pass", `Resend domain "${cleanDomain}" found (status: ${match.status})`);
      } else if (cleanDomain && doms.length >= 1) {
        add(
          "resend_api",
          "warn",
          `Resend account already has ${doms.length} domain(s) (${doms.map((d) => d.name).join(", ")})`,
          `Resend Free tier only allows 1 custom domain; creating "${cleanDomain}" will fail unless you are on a paid plan.`,
          "Upgrade Resend, reuse an existing verified domain, or configure Brevo / Mailgun / Amazon SES / SMTP2GO for outbound mail"
        );
      } else {
        add("resend_api", "pass", `Resend API key valid (${doms.length} existing domain(s))`);
      }
    }
  }

  const blockers = checks.filter((c) => c.status === "fail");
  const warnings = checks.filter((c) => c.status === "warn");

  return {
    ok: blockers.length === 0,
    ready: blockers.length === 0,
    domain: cleanDomain || null,
    worker: workerName,
    custom_domain: cleanCustom || null,
    summary: {
      pass: checks.filter((c) => c.status === "pass").length,
      warn: warnings.length,
      fail: blockers.length,
    },
    blockers,
    warnings,
    checks,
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
  const asJson = Boolean(args.json);
  runDoctor({
    cfToken: String(args["cf-token"] || process.env.CLOUDFLARE_API_TOKEN || ""),
    domain: String(args.domain || process.env.MAIL_DOMAIN || ""),
    workerName: String(args.worker || process.env.WORKER_NAME || "edgepost"),
    customDomain: String(args["custom-domain"] || process.env.CUSTOM_DOMAIN || ""),
    accountId: String(args["account-id"] || process.env.CLOUDFLARE_ACCOUNT_ID || ""),
    resendApiKey: String(args["resend-key"] || process.env.RESEND_API_KEY || ""),
  })
    .then((report) => {
      if (asJson) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(
          `\nEdgePost Doctor — ${report.domain || "(no domain)"} → worker "${report.worker}"`
        );
        console.log("─".repeat(64));
        const icons = { pass: "✅", warn: "⚠️ ", fail: "❌" };
        for (const c of report.checks) {
          console.log(`${icons[c.status]} [${c.id}] ${c.summary}`);
          if (c.detail) console.log(`     detail: ${c.detail}`);
          if (c.fix) console.log(`     fix:    ${c.fix}`);
        }
        console.log("─".repeat(64));
        console.log(
          `Result: ${report.ok ? "READY" : "BLOCKED"} (${report.summary.pass} pass, ${report.summary.warn} warn, ${report.summary.fail} fail)\n`
        );
      }
      if (!report.ok) process.exit(1);
    })
    .catch((err) => {
      console.error(asJson ? JSON.stringify({ ok: false, error: String(err?.message || err) }) : `❌ ${err?.message || err}`);
      process.exit(1);
    });
}
