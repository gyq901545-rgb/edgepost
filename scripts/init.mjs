#!/usr/bin/env node
/**
 * EdgePost one-command setup (interactive for humans, --yes / env-driven for AI agents).
 *
 *   npm run init
 *   MAIL_DOMAIN=mail.example.com RESEND_API_KEY=re_... CLOUDFLARE_API_TOKEN=... \
 *     npm run init -- --yes --custom-domain webmail.example.com
 *
 * What it does:
 *   1. verifies wrangler is installed + logged in
 *   2. creates the D1 database (and optionally an R2 bucket)
 *   3. writes wrangler.toml with non-sensitive vars only (never plaintext secrets)
 *   4. builds, deploys, and pushes all secrets via `wrangler secret put`
 *   5. (when CLOUDFLARE_API_TOKEN is supplied) automatically configures Cloudflare
 *      Email Routing MX/SPF, Catch-all -> Worker, Resend DKIM/SPF/DMARC + verify,
 *      and optional Workers Custom Domain — zero dashboard clicking
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { provisionDomain } from "./provision.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const c = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
};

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

function run(cmd, args, { allowFail = false, input } = {}) {
  try {
    return execFileSync(cmd, args, {
      cwd: root,
      encoding: "utf8",
      stdio: input ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
      input,
    });
  } catch (err) {
    if (allowFail) return "";
    console.error(c.red(`\n✘ ${cmd} ${args.join(" ")} failed:\n${err.stderr || err.message}`));
    process.exit(1);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const nonInteractive = Boolean(args.yes || args["non-interactive"] || process.env.EDGEPOST_NON_INTERACTIVE === "1");
  const dryRun = Boolean(args["dry-run"]);
  const skipDeploy = Boolean(args["skip-deploy"]);
  const forceCatchAll = Boolean(args["force-catch-all"] || process.env.FORCE_CATCH_ALL === "1");
  const asJson = Boolean(args.json);

  const log = (...msg) => {
    if (!asJson) console.log(...msg);
  };

  const rl = nonInteractive ? null : readline.createInterface({ input: process.stdin, output: process.stdout });

  async function ask(question, { def = "", envKey = "", flagVal = "" } = {}) {
    const preset = String(flagVal || (envKey ? process.env[envKey] || "" : "")).trim();
    if (nonInteractive) {
      return preset || def;
    }
    const hint = preset ? c.dim(` [env/flag]`) : def ? c.dim(` [${def}]`) : "";
    const answer = await rl.question(`${question}${hint}: `);
    return answer.trim() || preset || def;
  }

  log(
    c.bold(`\n📮 EdgePost setup wizard${dryRun ? " (DRY RUN)" : ""}\n`) +
      c.dim("Creates D1 + secrets + wrangler.toml, and optionally auto-provisions Cloudflare Email Routing & DNS.\n")
  );

  // 1. wrangler present + logged in?
  if (!dryRun) {
    const who = run("npx", ["wrangler", "whoami"], { allowFail: true });
    if (!who.includes("You are logged in") && !who.includes("@")) {
      console.error(c.red("wrangler is not logged in. Run:  npx wrangler login (or export CLOUDFLARE_API_TOKEN)"));
      process.exit(1);
    }
    log(c.green("✓ wrangler logged in"));
  }

  // 2. collect config
  const domain = (
    await ask("Mail domain (the domain routed to this Worker, e.g. mail.example.com)", {
      envKey: "MAIL_DOMAIN",
      flagVal: String(args.domain || ""),
    })
  ).toLowerCase();
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)) {
    console.error(c.red("invalid or missing MAIL_DOMAIN (pass --domain or set MAIL_DOMAIN)"));
    process.exit(1);
  }

  const workerName = await ask("Worker name", {
    def: path.basename(root),
    envKey: "WORKER_NAME",
    flagVal: String(args.worker || ""),
  });
  const brand = await ask("Brand title", { def: `${domain} Webmail`, envKey: "BRAND_TITLE", flagVal: String(args.brand || "") });
  const short = await ask("Brand short name", { def: "EdgePost", envKey: "BRAND_SHORT" });
  const fromAddr = await ask("Default From address", { def: `EdgePost <hello@${domain}>`, envKey: "DEFAULT_FROM" });
  const provider = (
    await ask("Outbound provider (resend|brevo|mailgun|ses|smtp2go)", {
      def: "resend",
      envKey: "MAIL_PROVIDER",
      flagVal: String(args.provider || ""),
    })
  ).toLowerCase();

  const providerKeys = {
    resend: ["RESEND_API_KEY"],
    brevo: ["BREVO_API_KEY"],
    mailgun: ["MAILGUN_API_KEY"],
    ses: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
    smtp2go: ["SMTP2GO_API_KEY"],
  }[provider];
  if (!providerKeys) {
    console.error(c.red(`unknown provider: ${provider}`));
    process.exit(1);
  }

  /** @type {Record<string, string>} */
  const secrets = {};
  /** @type {string[]} */
  const extraVars = [];
  for (const key of providerKeys) {
    secrets[key] = await ask(`${key}`, { envKey: key });
  }
  if (provider === "mailgun") {
    const mgDomain = await ask("MAILGUN_DOMAIN (sending domain verified in Mailgun)", { def: domain, envKey: "MAILGUN_DOMAIN" });
    const mgRegion = (await ask("MAILGUN_REGION (us or eu)", { def: "us", envKey: "MAILGUN_REGION" })).toLowerCase();
    extraVars.push(`MAILGUN_DOMAIN = "${mgDomain}"`);
    if (mgRegion === "eu") extraVars.push(`MAILGUN_REGION = "eu"`);
  }
  if (provider === "ses") {
    const awsRegion = await ask("AWS_REGION (SES region)", { def: "us-east-1", envKey: "AWS_REGION" });
    extraVars.push(`AWS_REGION = "${awsRegion}"`);
  }

  const password = await ask("Webmail login password", {
    def: `ep-${crypto.randomBytes(9).toString("base64url")}`,
    envKey: "WEB_PASSWORD",
  });
  const sessionSecret = process.env.SESSION_SECRET || crypto.randomBytes(24).toString("base64url");
  const apiToken = process.env.MAIL_API_TOKEN || crypto.randomBytes(24).toString("base64url");
  secrets.WEB_PASSWORD = password;
  secrets.SESSION_SECRET = sessionSecret;
  secrets.MAIL_API_TOKEN = apiToken;

  const dbName = await ask("D1 database name", { def: workerName, envKey: "D1_DATABASE_NAME" });
  const wantR2Raw = await ask("Create an R2 bucket for 25MB attachments? (y/N)", {
    def: "n",
    envKey: "CREATE_R2",
    flagVal: args.r2 ? "y" : "",
  });
  const wantR2 = /^(y|yes|1|true)$/i.test(wantR2Raw);

  const customDomain = (
    await ask("Optional custom webmail hostname (e.g. mail.example.com, blank to skip)", {
      def: "",
      envKey: "CUSTOM_DOMAIN",
      flagVal: String(args["custom-domain"] || ""),
    })
  ).toLowerCase();

  const cfTokenEnv = String(args["cf-token"] || process.env.CLOUDFLARE_API_TOKEN || "").trim();
  let cfToken = cfTokenEnv;
  let enteredTempToken = false;
  if (!nonInteractive) {
    const promptMsg = cfTokenEnv
      ? "Auto-provision Cloudflare DNS & Email Routing using detected CLOUDFLARE_API_TOKEN? (Y/n)"
      : "Optional temporary CLOUDFLARE_API_TOKEN for zero-click DNS + Email Routing setup (blank to skip)";
    const ans = await ask(promptMsg, { def: cfTokenEnv ? "y" : "" });
    if (cfTokenEnv) {
      if (/^n/i.test(ans)) cfToken = "";
    } else if (ans && ans.length > 10) {
      cfToken = ans;
      enteredTempToken = true;
    }
  }

  // 3. create D1
  let databaseId = dryRun ? "<dry-run-database-id>" : "";
  if (!dryRun) {
    log(c.dim("\ncreating D1 database..."));
    const created = run("npx", ["wrangler", "d1", "create", dbName], { allowFail: true });
    databaseId = (created.match(/database_id\s*=\s*"([0-9a-f-]{36})"/) || [])[1] || "";
    if (!databaseId) {
      log(c.dim("could not create D1 automatically — reusing existing one if present"));
      const list = run("npx", ["wrangler", "d1", "list"], { allowFail: true });
      const line = list.split("\n").find((l) => l.includes(dbName));
      databaseId = (line || "").match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/)?.[1] || "";
    }
    if (!databaseId) {
      console.error(c.red("Could not determine database_id. Create one manually: npx wrangler d1 create " + dbName));
      process.exit(1);
    }
    log(c.green(`✓ D1 ${dbName} → ${databaseId}`));
  }

  // 4. optional R2
  let r2Block = "";
  if (wantR2) {
    const bucket = `${dbName}-attachments`;
    if (!dryRun) {
      log(c.dim(`creating R2 bucket ${bucket}...`));
      run("npx", ["wrangler", "r2", "bucket", "create", bucket], { allowFail: true });
      log(c.green(`✓ R2 ${bucket}`));
    }
    r2Block = `\n[[r2_buckets]]\nbinding = "ATTACH_BUCKET"\nbucket_name = "${bucket}"\n`;
  }

  // 5. write wrangler.toml (non-sensitive vars only — all secrets go through `wrangler secret put`)
  if (customDomain) extraVars.push(`PUBLIC_BASE_URL = "https://${customDomain}"`);
  const extraBlock = extraVars.length ? "\n" + extraVars.join("\n") : "";
  const toml = `name = "${workerName}"
main = "worker/src/index.js"
compatibility_date = "2026-12-01"

[[d1_databases]]
binding = "MAIL_DB"
database_name = "${dbName}"
database_id = "${databaseId}"
${r2Block}
[triggers]
crons = ["0 3 * * *"]

[vars]
MAIL_DOMAIN = "${domain}"
BRAND_TITLE = "${brand}"
BRAND_SHORT = "${short}"
DEFAULT_FROM = "${fromAddr}"
MAIL_PROVIDER = "${provider}"
ENABLE_TRANSLATE = "1"${extraBlock}
`;
  if (!dryRun) {
    fs.writeFileSync(path.join(root, "wrangler.toml"), toml);
    log(c.green("✓ wrangler.toml written (no plaintext secrets)"));
  }

  // 6. build + deploy
  const shouldDeploy =
    !dryRun &&
    !skipDeploy &&
    (nonInteractive || !(await ask("Build and deploy now? (Y/n)", { def: "y" })).toLowerCase().startsWith("n"));
  if (shouldDeploy) {
    run("node", ["scripts/build.mjs"]);
    run("npx", ["wrangler", "deploy"], { allowFail: true });
    log(c.green(`✓ deployed worker "${workerName}"`));
  }

  // 7. push all secrets via wrangler secret put
  if (!dryRun && !skipDeploy) {
    for (const [key, value] of Object.entries(secrets)) {
      if (!value) continue;
      try {
        execFileSync("npx", ["wrangler", "secret", "put", key], {
          cwd: root,
          input: value + "\n",
          stdio: ["pipe", "pipe", "pipe"],
        });
        log(c.green(`✓ secret ${key}`));
      } catch (err) {
        console.error(c.red(`✘ secret ${key}: ${err.stderr || err.message}`));
      }
    }
  }

  // 8. optional zero-click Cloudflare Email Routing + DNS + Resend + Custom Domain provisioning
  let provisionReport = null;
  if (cfToken) {
    log(c.dim(`\nauto-provisioning Cloudflare Email Routing & DNS${dryRun ? " (dry-run)" : ""}...`));
    try {
      provisionReport = await provisionDomain({
        cfToken,
        domain,
        workerName,
        accountId: process.env.CLOUDFLARE_ACCOUNT_ID || "",
        customDomain,
        resendApiKey: provider === "resend" ? secrets.RESEND_API_KEY || "" : "",
        forceCatchAll,
        dryRun,
      });
      for (const s of provisionReport.steps) {
        const detail = [s.type, s.name, s.hostname, s.worker, s.reason].filter(Boolean).join(" ");
        log(c.green(`  ✓ [${s.action}] ${s.step}`) + (detail ? c.dim(` — ${detail}`) : ""));
      }
      for (const w of provisionReport.warnings) {
        log(c.yellow(`  ⚠ ${w}`));
      }
    } catch (err) {
      log(c.yellow(`  ⚠ Auto-provisioning incomplete: ${err.message || err}`));
      provisionReport = { ok: false, error: String(err.message || err) };
    }
  }

  if (rl) rl.close();

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          dryRun,
          domain,
          worker: workerName,
          database: { name: dbName, id: databaseId },
          custom_domain: customDomain || null,
          deployed: shouldDeploy,
          provision: provisionReport,
          credentials_generated: {
            web_password_hint: `${password.slice(0, 4)}...`,
            api_token_hint: `${apiToken.slice(0, 4)}...`,
          },
        },
        null,
        2
      )
    );
    return;
  }

  log(`\n${c.bold("Generated credentials (save these now — stored only as Cloudflare Secrets)")}`);
  log(`  Webmail password : ${c.cyan(password)}`);
  log(`  Admin API token  : ${c.cyan(apiToken)}`);

  if (enteredTempToken) {
    log(c.yellow("\n🔐 Security reminder: delete/revoke your temporary CLOUDFLARE_API_TOKEN once you verify mail delivery."));
  }

  if (provisionReport && provisionReport.ok) {
    log(`\n${c.bold("🎉 Zero-click setup complete")}`);
    if (customDomain) log(`  Webmail URL : ${c.cyan(`https://${customDomain}`)}`);
    log(`  MCP server  : ${c.cyan("mcp/server.mjs")} (see mcp/README.md)`);
  } else {
    log(`\n${c.bold("Next steps (or re-run with CLOUDFLARE_API_TOKEN + npm run provision)")}`);
    log(`
1. Cloudflare dashboard → Email → Email Routing → ${domain}
   - set the catch-all rule to "Send to a Worker" → ${c.cyan(workerName)}
   - keep MX records pointing at route1/2/3.mx.cloudflare.net
2. Verify your sending domain (SPF / DKIM / DMARC) at ${provider}.
3. Open the Worker URL, log in with the password shown above.
4. Point your MCP client at ${c.cyan("mcp/server.mjs")} (see mcp/README.md).
`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
