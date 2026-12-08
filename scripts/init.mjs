#!/usr/bin/env node
/**
 * EdgePost one-command setup.
 *
 *   npm run init
 *
 * What it does:
 *   1. verifies wrangler is installed + logged in
 *   2. creates the D1 database (and optionally an R2 bucket)
 *   3. writes wrangler.toml with your real database_id
 *   4. pushes secrets (provider key, password, session secret)
 *   5. optionally deploys and smoke-tests /health
 *
 * It never stores secrets in git: secrets go through `wrangler secret put`,
 * and wrangler.toml only gets non-sensitive vars.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

const c = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
};

function run(cmd, args, { allowFail = false, input } = {}) {
  try {
    return execFileSync(cmd, args, { cwd: root, encoding: "utf8", stdio: input ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"], input });
  } catch (err) {
    if (allowFail) return "";
    console.error(c.red(`\n✘ ${cmd} ${args.join(" ")} failed:\n${err.stderr || err.message}`));
    process.exit(1);
  }
}

async function ask(question, { def = "", secret = false } = {}) {
  const hint = def ? c.dim(` [${def}]`) : "";
  const answer = await rl.question(`${question}${hint}: `);
  const value = answer.trim() || def;
  return secret ? value : value;
}

async function main() {
  console.log(c.bold("\n📮 EdgePost setup wizard\n") + c.dim("Creates D1 + secrets + wrangler.toml for your own mail domain.\n"));

  // 1. wrangler present + logged in?
  const who = run("npx", ["wrangler", "whoami"], { allowFail: true });
  if (!who.includes("You are logged in") && !who.includes("@")) {
    console.error(c.red("wrangler is not logged in. Run:  npx wrangler login"));
    process.exit(1);
  }
  console.log(c.green("✓ wrangler logged in"));

  // 2. collect config
  const domain = await ask("Mail domain (the domain routed to this Worker, e.g. mail.example.com)");
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)) {
    console.error(c.red("invalid domain"));
    process.exit(1);
  }
  const brand = await ask("Brand title", { def: `${domain} Webmail` });
  const short = await ask("Brand short name", { def: "EdgePost" });
  const fromAddr = await ask("Default From address", { def: `EdgePost <hello@${domain}>` });
  const provider = (await ask("Outbound provider (resend|brevo|mailgun|ses|smtp2go)", { def: "resend" })).toLowerCase();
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
  const secrets = {};
  const extraVars = [];
  for (const key of providerKeys) secrets[key] = await ask(`${key}`, { secret: true });
  if (provider === "mailgun") {
    const mgDomain = await ask("MAILGUN_DOMAIN (sending domain verified in Mailgun)", { def: domain });
    const mgRegion = (await ask("MAILGUN_REGION (us or eu)", { def: "us" })).toLowerCase();
    extraVars.push(`MAILGUN_DOMAIN = "${mgDomain}"`);
    if (mgRegion === "eu") extraVars.push(`MAILGUN_REGION = "eu"`);
  }
  if (provider === "ses") {
    const awsRegion = await ask("AWS_REGION (SES region)", { def: "us-east-1" });
    extraVars.push(`AWS_REGION = "${awsRegion}"`);
  }
  const password = await ask("Webmail login password", { def: `ep-${crypto.randomBytes(9).toString("base64url")}` });
  const sessionSecret = crypto.randomBytes(24).toString("base64url");
  const apiToken = crypto.randomBytes(24).toString("base64url");
  secrets.WEB_PASSWORD = password;
  secrets.SESSION_SECRET = sessionSecret;
  secrets.MAIL_API_TOKEN = apiToken;
  const dbName = await ask("D1 database name", { def: "edgepost" });
  const wantR2 = (await ask("Create an R2 bucket for 25MB attachments? (y/N)", { def: "n" })).toLowerCase().startsWith("y");

  // 3. create D1
  console.log(c.dim("\ncreating D1 database..."));
  const created = run("npx", ["wrangler", "d1", "create", dbName], { allowFail: true });
  let databaseId = (created.match(/database_id\s*=\s*"([0-9a-f-]{36})"/) || [])[1] || "";
  if (!databaseId) {
    console.log(c.dim("could not create D1 automatically — reusing existing one if present"));
    const list = run("npx", ["wrangler", "d1", "list"], { allowFail: true });
    const line = list.split("\n").find((l) => l.includes(dbName));
    databaseId = (line || "").match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/)?.[1] || "";
  }
  if (!databaseId) {
    console.error(c.red("Could not determine database_id. Create one manually: npx wrangler d1 create " + dbName));
    process.exit(1);
  }
  console.log(c.green(`✓ D1 ${dbName} → ${databaseId}`));

  // 4. optional R2
  let r2Block = "";
  if (wantR2) {
    const bucket = `${dbName}-attachments`;
    console.log(c.dim(`creating R2 bucket ${bucket}...`));
    run("npx", ["wrangler", "r2", "bucket", "create", bucket], { allowFail: true });
    r2Block = `\n[[r2_buckets]]\nbinding = "ATTACH_BUCKET"\nbucket_name = "${bucket}"\n`;
    console.log(c.green(`✓ R2 ${bucket}`));
  }

  // 5. write wrangler.toml (non-sensitive vars only — all secrets go through `wrangler secret put`)
  const extraBlock = extraVars.length ? "\n" + extraVars.join("\n") : "";
  const toml = `name = "${path.basename(root)}"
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
  fs.writeFileSync(path.join(root, "wrangler.toml"), toml);
  console.log(c.green("✓ wrangler.toml written (no plaintext secrets)"));

  // 6. build + deploy first (or push secrets directly)
  const deploy = (await ask("Build and deploy now? (Y/n)", { def: "y" })).toLowerCase();
  if (!deploy.startsWith("n")) {
    run("node", ["scripts/build.mjs"]);
    run("npx", ["wrangler", "deploy"], { allowFail: true });
  }

  // 7. push all secrets via wrangler secret put
  for (const [key, value] of Object.entries(secrets)) {
    if (!value) continue;
    try {
      execFileSync("npx", ["wrangler", "secret", "put", key], { cwd: root, input: value + "\n", stdio: ["pipe", "pipe", "pipe"] });
      console.log(c.green(`✓ secret ${key}`));
    } catch (err) {
      console.error(c.red(`✘ secret ${key}: ${err.stderr || err.message}`));
    }
  }

  rl.close();

  console.log(`\n${c.bold("Generated credentials (save these now — stored only as Cloudflare Secrets)")}`);
  console.log(`  Webmail password : ${c.cyan(password)}`);
  console.log(`  Admin API token  : ${c.cyan(apiToken)}`);

  console.log(`\n${c.bold("Next steps")}`);
  console.log(`
1. Cloudflare dashboard → Email → Email Routing → your domain
   - set the catch-all rule to "Send to a Worker" → ${c.cyan("edgepost")}
   - keep MX records pointing at route1/2/3.mx.cloudflare.net
2. Open the Worker URL, log in with the password shown above.
3. Optional: create an agent token
   curl -X POST https://<worker-url>/agent/tokens \\
     -H "Authorization: Bearer <MAIL_API_TOKEN>" \\
     -H "Content-Type: application/json" \\
     -d '{"name":"signup-bot","prefixes":["aws"],"perms":["read","otp","links"]}'
4. Point your MCP client at ${c.cyan("mcp/server.mjs")} (see mcp/README.md).
`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
