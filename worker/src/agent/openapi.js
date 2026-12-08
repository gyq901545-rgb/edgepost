/**
 * Machine-readable OpenAPI 3.1 specification for EdgePost Agent API & Hosted Remote MCP.
 * Served publicly at `GET /agent/openapi.json` for zero-config import into Dify, n8n,
 * OpenAI Custom GPT Actions, and code generators.
 */

import { EDGEPOST_VERSION } from "../config.js";

/**
 * Build an OpenAPI 3.1.0 document tailored to the active EdgePost deployment.
 * @param {import("../types.js").EdgePostConfig} cfg
 * @param {string} baseUrl
 */
export function buildOpenApiSpec(cfg, baseUrl) {
  const origin = String(baseUrl || cfg.publicBaseUrl || `https://mail.${cfg.domain || "example.com"}`).replace(/\/$/, "");
  const domains = Array.isArray(cfg.domains) && cfg.domains.length ? cfg.domains : (cfg.domain ? [cfg.domain] : ["example.com"]);
  return {
    openapi: "3.1.0",
    info: {
      title: `${cfg.brandShort || "EdgePost"} Agent Mail API`,
      version: EDGEPOST_VERSION,
      description:
        "Prefix-scoped AI agent mailbox API on Cloudflare Workers with prompt-injection sanitization (HTMLRewriter), OTP long-polling, idempotent threaded sending, and hosted Streamable HTTP MCP (/mcp).",
    },
    servers: [{ url: origin, description: `Managed domains: ${domains.join(", ")}` }],
    components: {
      securitySchemes: {
        AgentBearerAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "ep_<keyId>_<secret>",
          description: "Scoped agent token issued via POST /agent/tokens",
        },
        AdminBearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "Admin MAIL_API_TOKEN or Webmail session cookie",
        },
      },
      schemas: {
        AgentMail: {
          type: "object",
          properties: {
            id: { type: "integer" },
            to: { type: "string" },
            from: { type: "string" },
            subject: { type: "string" },
            subject_zh: { type: "string" },
            received_at: { type: "integer" },
            otp: { type: "string" },
            primary_link: { type: "string" },
            action_links: {
              type: "array",
              items: {
                type: "object",
                properties: { label: { type: "string" }, url: { type: "string" } },
              },
            },
            attachment_count: { type: "integer" },
            message_id: { type: "string" },
            safe: { type: "boolean" },
            safety_flags: { type: "array", items: { type: "string" } },
            text: { type: "string" },
          },
        },
        SendMailRequest: {
          type: "object",
          properties: {
            from: { type: "string", description: `Sender address on allowed domain (${domains.join(", ")}). Optional when reply_to_id is set.` },
            from_name: { type: "string" },
            to: { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
            cc: { type: "array", items: { type: "string" } },
            bcc: { type: "array", items: { type: "string" } },
            subject: { type: "string", description: "Optional when reply_to_id is set (defaults to Re: <original subject>)." },
            text: { type: "string" },
            html: { type: "string" },
            reply_to_id: { type: "integer", description: "Inbound email ID to reply to (auto-populates thread headers & recipient)." },
            in_reply_to: { type: "string" },
            references: { type: "string" },
            idempotency_key: { type: "string", description: "Optional idempotency key (or pass Idempotency-Key HTTP header)." },
          },
        },
      },
    },
    paths: {
      "/agent/openapi.json": {
        get: {
          operationId: "getOpenApiSpec",
          summary: "Fetch this OpenAPI 3.1 schema",
          responses: { "200": { description: "OpenAPI JSON" } },
        },
      },
      "/agent/me": {
        get: {
          operationId: "getAgentIdentity",
          summary: "Inspect current scoped token identity, prefix scope, permissions, and managed domains",
          security: [{ AgentBearerAuth: [] }],
          responses: { "200": { description: "Token identity" } },
        },
      },
      "/agent/latest": {
        get: {
          operationId: "listRecentMail",
          summary: "List recent prompt-injection-sanitized emails within token scope",
          security: [{ AgentBearerAuth: [] }],
          parameters: [
            { name: "prefix", in: "query", schema: { type: "string" } },
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 50, default: 5 } },
            { name: "since_minutes", in: "query", schema: { type: "integer", default: 30 } },
            { name: "since_ms", in: "query", schema: { type: "integer" } },
            { name: "has_otp", in: "query", schema: { type: "string", enum: ["1"] } },
            { name: "has_action", in: "query", schema: { type: "string", enum: ["1"] } },
          ],
          responses: { "200": { description: "Recent sanitized messages" } },
        },
      },
      "/agent/otp": {
        get: {
          operationId: "getOtpCode",
          summary: "Extract newest verification code (supports up to 25s long-poll via wait_ms)",
          security: [{ AgentBearerAuth: [] }],
          parameters: [
            { name: "prefix", in: "query", schema: { type: "string" } },
            { name: "since_minutes", in: "query", schema: { type: "integer", default: 10 } },
            { name: "since_ms", in: "query", schema: { type: "integer" } },
            { name: "wait_ms", in: "query", schema: { type: "integer", minimum: 0, maximum: 25000, default: 0 } },
          ],
          responses: { "200": { description: "OTP lookup result (includes primary_link & safety flags)" } },
        },
      },
      "/agent/links": {
        get: {
          operationId: "getActionLinks",
          summary: "Extract ranked sign-in / verification / magic-link URLs (supports up to 25s long-poll via wait_ms)",
          security: [{ AgentBearerAuth: [] }],
          parameters: [
            { name: "prefix", in: "query", schema: { type: "string" } },
            { name: "since_minutes", in: "query", schema: { type: "integer", default: 30 } },
            { name: "since_ms", in: "query", schema: { type: "integer" } },
            { name: "wait_ms", in: "query", schema: { type: "integer", minimum: 0, maximum: 25000, default: 0 } },
          ],
          responses: { "200": { description: "Ranked action links with safety flags" } },
        },
      },
      "/agent/wait": {
        get: {
          operationId: "waitForVerification",
          summary: "Combined long-poll waiting for the newest OTP code or verification/magic link within token scope",
          security: [{ AgentBearerAuth: [] }],
          parameters: [
            { name: "prefix", in: "query", schema: { type: "string" } },
            { name: "since_minutes", in: "query", schema: { type: "integer", default: 10 } },
            { name: "since_ms", in: "query", schema: { type: "integer" } },
            { name: "wait_ms", in: "query", schema: { type: "integer", minimum: 0, maximum: 25000, default: 0 } },
          ],
          responses: { "200": { description: "Verification result (otp, primary_link, action_links, safety flags)" } },
        },
      },
      "/agent/send": {
        post: {
          operationId: "sendAgentMail",
          summary: "Send or thread-reply from an in-scope alias with optional Idempotency-Key protection",
          security: [{ AgentBearerAuth: [] }],
          parameters: [
            {
              name: "Idempotency-Key",
              in: "header",
              required: false,
              schema: { type: "string", maxLength: 128 },
              description: "Prevents duplicate delivery when retrying timed-out requests (24h window).",
            },
          ],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/SendMailRequest" } } },
          },
          responses: {
            "200": { description: "Email sent (or idempotently replayed)" },
            "409": { description: "Idempotency-Key reused with a different payload" },
          },
        },
      },
      "/mcp": {
        post: {
          operationId: "hostedRemoteMcp",
          summary: "Hosted Streamable HTTP MCP JSON-RPC 2.0 endpoint (same scoped Bearer token)",
          security: [{ AgentBearerAuth: [] }],
          responses: { "200": { description: "JSON-RPC 2.0 MCP response" } },
        },
      },
    },
  };
}
