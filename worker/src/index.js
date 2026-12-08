/**
 * EdgePost Cloudflare Worker entry point.
 *
 * Exports:
 *   - `email()`     Inbound Email Routing pipeline (`mail/inbound.js`)
 *   - `fetch()`     Public UI/auth + `/agent/*` + modular Webmail API (`routes/*`)
 *   - `scheduled()` Cron Trigger retention & maintenance (`db/maintenance.js`)
 */
import { renderIndexHtml } from "./generated/web.js";
import { EDGEPOST_VERSION, loadConfig } from "./config.js";
import { sendEmail, providerStatus } from "./providers/index.js";
import { handleAgentRoute } from "./agent/routes.js";
import { handleHostedMcpRequest } from "./agent/mcp.js";
import { ensureSchema } from "./db/schema.js";
import { runScheduledMaintenance } from "./db/maintenance.js";
import { handleInboundEmail } from "./mail/inbound.js";
import { computeThreadKey } from "./mail/mime.js";
import {
  COOKIE_NAME,
  DEFAULT_LOGIN_MAX_FAILURES_PER_MIN,
  authenticateLogin,
  signSessionCookie,
  verifySessionCookie,
  resolveAuthUser,
  isAdmin,
  isMultiUserEnabled,
  userRecipientSql,
  getClientIp,
  checkLoginRateLimit,
  recordLoginFailure,
  clearLoginFailures,
} from "./auth.js";
import { readJsonBody } from "./validate.js";
import { handleMessageRoutes } from "./routes/messages.js";
import { handleComposeRoutes } from "./routes/compose.js";
import { handleManageRoutes } from "./routes/manage.js";

export default {
  /**
   * Inbound Cloudflare Email Routing handler.
   * @param {import("./types.js").ForwardableEmailMessage} message
   * @param {import("./types.js").EdgePostEnv} env
   * @param {import("./types.js").ExecutionContext} [ctx]
   */
  async email(message, env, ctx) {
    const cfg = loadConfig(env);
    await handleInboundEmail(message, env, ctx, cfg);
  },

  /**
   * Cloudflare Cron Trigger handler for retention cleanup & housekeeping.
   * @param {import("./types.js").ScheduledController} event
   * @param {import("./types.js").EdgePostEnv} env
   * @param {import("./types.js").ExecutionContext} [ctx]
   */
  async scheduled(event, env, ctx) {
    const cfg = loadConfig(env);
    const nowMs = Number(event?.scheduledTime || Date.now());
    const task = runScheduledMaintenance(env, cfg, nowMs);
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(task);
      return undefined;
    }
    return await task;
  },

  /**
   * HTTP fetch router (Webmail UI, auth, Agent API, authenticated mailbox API).
   * @param {Request} request
   * @param {import("./types.js").EdgePostEnv} env
   * @returns {Promise<Response>}
   */
  async fetch(request, env) {
    const cfg = loadConfig(env);
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "GET" && (path === "/" || path === "/index.html")) {
      return new Response(
        renderIndexHtml({
          title: cfg.brandTitle,
          short: cfg.brandShort,
          domain: cfg.domain,
          domains: cfg.domains,
          defaultFromName: cfg.defaultFromName,
          provider: cfg.provider,
          maxAttachmentMb: Math.round(cfg.limits.maxBytesPerAtt / 1024 / 1024),
          aiEnabled: Boolean(env.AI),
          translateEnabled: cfg.translateEnabled,
        }),
        { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } }
      );
    }

    if (request.method === "GET" && path === "/manifest.webmanifest") {
      return Response.json(
        {
          name: cfg.brandTitle,
          short_name: cfg.brandShort,
          start_url: "/",
          display: "standalone",
          background_color: "#f6f7f9",
          theme_color: "#0f766e",
          icons: [],
        },
        { headers: { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "public, max-age=3600" } }
      );
    }

    if (request.method === "GET" && path === "/health") {
      const caller = await resolveAuthUser(request, env, cfg);
      if (isAdmin(caller)) {
        return Response.json(
          {
            ok: !cfg.invalid,
            service: "edgepost",
            version: EDGEPOST_VERSION,
            domain: cfg.domain || null,
            domains: cfg.domains,
            error: cfg.invalid ? cfg.error : undefined,
            provider: cfg.provider,
            providers: providerStatus(env),
            r2_enabled: cfg.r2,
            max_attachment_mb: Math.round(cfg.limits.maxBytesPerAtt / 1024 / 1024),
            multi_user: cfg.multiUser,
            agent_api: cfg.agent.enabled,
            mcp_endpoint: cfg.agent.enabled ? "/mcp" : null,
            openapi_endpoint: cfg.agent.enabled ? "/agent/openapi.json" : null,
            ai_enabled: Boolean(env.AI),
            retention: cfg.retention,
            features: cfg.features,
          },
          { headers: { "Cache-Control": "no-store" } }
        );
      }
      return Response.json(
        {
          ok: !cfg.invalid,
          service: "edgepost",
          version: EDGEPOST_VERSION,
          ...(cfg.invalid ? { error: "misconfigured" } : {}),
        },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    if (request.method === "GET" && path === "/ui/me") {
      const sessionUser = await verifySessionCookie(request, env, cfg);
      return Response.json(
        {
          authenticated: Boolean(sessionUser),
          multi_user: isMultiUserEnabled(cfg),
          user: sessionUser ? { email: sessionUser.email, role: sessionUser.role, prefixes: sessionUser.prefixes } : null,
        },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    if (request.method === "POST" && path === "/ui/login") {
      const clientIp = getClientIp(request);
      const maxLoginFailures = Number(env.LOGIN_MAX_FAILURES_PER_MIN || DEFAULT_LOGIN_MAX_FAILURES_PER_MIN);
      if (env.MAIL_DB) {
        await ensureSchema(env.MAIL_DB);
        const rl = await checkLoginRateLimit(env.MAIL_DB, clientIp, maxLoginFailures);
        if (!rl.allowed) {
          return Response.json(
            { ok: false, error: "登录尝试过于频繁，请稍后再试" },
            {
              status: 429,
              headers: {
                "Retry-After": String(rl.retryAfterSec),
                "Cache-Control": "no-store",
              },
            }
          );
        }
      }
      const body = await readJsonBody(request);
      const authRes = authenticateLogin(cfg, env, { email: body.email, password: body.password });
      if (!authRes.ok) {
        if (env.MAIL_DB) {
          await recordLoginFailure(env.MAIL_DB, clientIp);
        }
        return Response.json(
          { ok: false, error: authRes.error },
          { status: 401, headers: { "Cache-Control": "no-store" } }
        );
      }
      if (env.MAIL_DB) {
        await clearLoginFailures(env.MAIL_DB, clientIp);
      }
      const tok = await signSessionCookie(authRes.user, env, undefined, cfg);
      return Response.json(
        { ok: true, user: authRes.user },
        {
          headers: {
            "Set-Cookie": `${COOKIE_NAME}=${tok}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000; Secure`,
            "Cache-Control": "no-store",
          },
        }
      );
    }

    if (request.method === "POST" && path === "/ui/logout") {
      return Response.json(
        { ok: true },
        {
          headers: {
            "Set-Cookie": `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Secure`,
          },
        }
      );
    }

    const sendAgentMailBridge = async (msg) => {
      const out = await sendEmail(env, cfg, msg);
      if (out.ok) {
        try {
          const threadKey = computeThreadKey(msg.subject, "", msg.headers?.["In-Reply-To"] || "", msg.headers?.References || "");
          await env.MAIL_DB.prepare(
            `INSERT INTO sent_emails (sender, recipients, cc, bcc, subject, text_body, html_body, scheduled_at, in_reply_to, references_hdr, thread_key, attachments_json, receipt_id, sent_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, '[]', ?, ?)`
          )
            .bind(
              msg.from,
              (msg.to || []).join(", "),
              (msg.cc || []).join(", "),
              (msg.bcc || []).join(", "),
              msg.subject,
              String(msg.text || "").slice(0, 16000),
              String(msg.html || "").slice(0, 60000),
              String(msg.headers?.["In-Reply-To"] || "").slice(0, 300),
              String(msg.headers?.References || "").slice(0, 1000),
              threadKey.slice(0, 300),
              out.id || "",
              Date.now()
            )
            .run();
        } catch {}
      }
      return out;
    };

    // === Hosted Remote MCP (Streamable HTTP JSON-RPC 2.0, scoped ep_ tokens) ===
    if (path === "/mcp") {
      return handleHostedMcpRequest(request, cfg, {
        db: env.MAIL_DB,
        ensureSchema,
        sendMail: sendAgentMailBridge,
      });
    }

    // === Agent API (scoped tokens, no cookie required) ===
    if (path.startsWith("/agent/")) {
      const agentRes = await handleAgentRoute(request, env, cfg, url, {
        db: env.MAIL_DB,
        ensureSchema,
        authorizedAdmin: async (req) => {
          const u = await resolveAuthUser(req, env, cfg);
          if (!u) return { ok: false, status: 401, error: "unauthorized" };
          if (!isAdmin(u)) return { ok: false, status: 403, error: "admin role required" };
          return { ok: true, user: u };
        },
        sendMail: sendAgentMailBridge,
      });
      if (agentRes) return agentRes;
    }

    const user = await resolveAuthUser(request, env, cfg);
    if (!user) {
      return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
    }
    const scopeSql = userRecipientSql(user, "recipient");
    const scopeWhere = scopeSql.sql ? `WHERE ${scopeSql.sql}` : "";
    const scopeAnd = scopeSql.sql ? `AND ${scopeSql.sql}` : "";

    await ensureSchema(env.MAIL_DB);

    /** @type {import("./types.js").RouteContext} */
    const routeCtx = { request, env, cfg, url, path, user, scopeSql, scopeWhere, scopeAnd };

    const msgRes = await handleMessageRoutes(routeCtx);
    if (msgRes) return msgRes;

    const composeRes = await handleComposeRoutes(routeCtx);
    if (composeRes) return composeRes;

    const manageRes = await handleManageRoutes(routeCtx);
    if (manageRes) return manageRes;

    return Response.json({ ok: false, error: "not found" }, { status: 404 });
  },
};
