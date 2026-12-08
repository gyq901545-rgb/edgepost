/**
 * Hosted Remote MCP Server (Streamable HTTP JSON-RPC 2.0) mounted directly on `/mcp`.
 *
 * Any cloud or desktop MCP client (Claude, Cursor, OpenAI, custom agents) can connect
 * directly to `https://mail.yourdomain.com/mcp` with `Authorization: Bearer ep_<keyId>_<secret>`
 * — zero local Node installation, full per-prefix scope isolation, rate-limiting,
 * prompt-injection sanitization, idempotent send, and threaded reply support.
 */
import { EDGEPOST_VERSION } from "../config.js";
import { verifyToken, consumeTokenQuota } from "./tokens.js";
import { executeAgentSend, queryAgentLatest, queryAgentLinks, queryAgentOtp, queryAgentWait, readAgentMessage } from "./routes.js";

export const MAX_MCP_BATCH_SIZE = 10;
const MAX_MCP_BATCH_WAIT_MS = 25000;

export const MCP_TOOLS = [
  {
    name: "list_recent_mail",
    description: "List recent inbound mail within this token's prefix scope (subject, sender, OTP, action links, sanitized body).",
    inputSchema: {
      type: "object",
      properties: {
        prefix: { type: "string", description: "Alias prefix to filter by (omit for token default scope)" },
        limit: { type: "number", description: "Max messages to return (1-50)", default: 5 },
        since_minutes: { type: "number", description: "Look back N minutes", default: 30 },
        has_otp: { type: "boolean", description: "Only return messages with an extracted OTP" },
      },
    },
  },
  {
    name: "get_otp",
    description: "Return the newest verification code (OTP) in scope. Supports up to 25000ms long-poll waiting.",
    inputSchema: {
      type: "object",
      properties: {
        prefix: { type: "string" },
        since_minutes: { type: "number", default: 10 },
        wait_ms: { type: "number", description: "Long-poll wait time in ms (max 25000)", default: 0 },
      },
    },
  },
  {
    name: "get_action_links",
    description: "Return ranked login / verify / magic-link URLs from recent emails in scope. Supports up to 25000ms long-poll waiting.",
    inputSchema: {
      type: "object",
      properties: {
        prefix: { type: "string" },
        since_minutes: { type: "number", default: 30 },
        wait_ms: { type: "number", description: "Long-poll wait time in ms (max 25000)", default: 0 },
      },
    },
  },
  {
    name: "wait_for_verification",
    description: "Wait (up to 25000ms long-poll) for the newest email containing either a verification OTP code or an action/magic link.",
    inputSchema: {
      type: "object",
      properties: {
        prefix: { type: "string" },
        since_minutes: { type: "number", default: 10 },
        wait_ms: { type: "number", description: "Long-poll wait time in ms (max 25000)", default: 0 },
      },
    },
  },
  {
    name: "read_message",
    description: "Read a specific email by numeric id (prompt-injection sanitized text + links + OTP).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "number" } },
      required: ["id"],
    },
  },
  {
    name: "send_mail",
    description: "Send an email from an in-scope alias. Pass idempotency_key to prevent duplicate sends on retry.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Sender address on a managed domain (optional when reply_to_id is set)" },
        from_name: { type: "string" },
        to: { type: "string", description: "Recipient email address" },
        subject: { type: "string" },
        text: { type: "string" },
        html: { type: "string" },
        reply_to_id: { type: "number", description: "Optional inbound email id to thread-reply to" },
        idempotency_key: { type: "string", description: "Unique key to deduplicate retries within 24h" },
      },
      required: ["text"],
    },
  },
  {
    name: "reply_mail",
    description: "Reply to an existing inbound email id with automatic In-Reply-To / References threading and idempotency.",
    inputSchema: {
      type: "object",
      properties: {
        reply_to_id: { type: "number", description: "Inbound email id to reply to" },
        text: { type: "string", description: "Reply plain-text body" },
        html: { type: "string" },
        subject: { type: "string", description: "Optional override (defaults to Re: <original subject>)" },
        idempotency_key: { type: "string", description: "Unique key to deduplicate retries within 24h" },
      },
      required: ["reply_to_id", "text"],
    },
  },
];

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Session-Id, Idempotency-Key",
  "Cache-Control": "no-store",
};

function rpcJson(payload, status = 200) {
  return Response.json(payload, { status, headers: CORS_HEADERS });
}

async function handleSingleRpc(msg, { db, identity, cfg, sendMail, headerIdemKey, waitBudget = null }) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return { jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" } };
  }
  const { id, method, params } = msg;
  const isNotification = id === undefined;

  if (method === "notifications/initialized" || method === "initialized") {
    return null;
  }
  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "edgepost-remote-mcp", version: EDGEPOST_VERSION },
      },
    };
  }
  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }
  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
  }
  if (method === "tools/call") {
    const toolName = String(params?.name || "");
    const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
    let out;
    if (toolName === "list_recent_mail") {
      out = await queryAgentLatest(db, identity, cfg, {
        prefix: args.prefix,
        limit: args.limit,
        since_minutes: args.since_minutes,
        onlyOtp: Boolean(args.has_otp),
      });
    } else if (toolName === "get_otp") {
      const requestedWait = Math.max(0, Math.min(Number(args.wait_ms || 0), 25000));
      const allowedWait = waitBudget ? Math.min(requestedWait, waitBudget.remaining) : requestedWait;
      const startedAt = Date.now();
      out = await queryAgentOtp(
        db,
        identity,
        {
          prefix: args.prefix,
          since_minutes: args.since_minutes,
          wait_ms: allowedWait,
        },
        cfg
      );
      if (waitBudget) {
        waitBudget.remaining = Math.max(0, waitBudget.remaining - (Date.now() - startedAt));
      }
    } else if (toolName === "get_action_links") {
      const requestedWait = Math.max(0, Math.min(Number(args.wait_ms || 0), 25000));
      const allowedWait = waitBudget ? Math.min(requestedWait, waitBudget.remaining) : requestedWait;
      const startedAt = Date.now();
      out = await queryAgentLinks(db, identity, cfg, {
        prefix: args.prefix,
        since_minutes: args.since_minutes,
        wait_ms: allowedWait,
      });
      if (waitBudget) {
        waitBudget.remaining = Math.max(0, waitBudget.remaining - (Date.now() - startedAt));
      }
    } else if (toolName === "wait_for_verification") {
      const requestedWait = Math.max(0, Math.min(Number(args.wait_ms || 0), 25000));
      const allowedWait = waitBudget ? Math.min(requestedWait, waitBudget.remaining) : requestedWait;
      const startedAt = Date.now();
      out = await queryAgentWait(db, identity, cfg, {
        prefix: args.prefix,
        since_minutes: args.since_minutes,
        wait_ms: allowedWait,
      });
      if (waitBudget) {
        waitBudget.remaining = Math.max(0, waitBudget.remaining - (Date.now() - startedAt));
      }
    } else if (toolName === "read_message") {
      out = await readAgentMessage(db, identity, cfg, args.id);
    } else if (toolName === "send_mail" || toolName === "reply_mail") {
      out = await executeAgentSend(db, identity, cfg, args, {
        idempotencyKey: args.idempotency_key || headerIdemKey || "",
        sendMail,
      });
    } else {
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `unknown tool: ${toolName}` } };
    }
    const isError = out.status >= 400 || out.body?.ok === false;
    return {
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: JSON.stringify(out.body, null, 2) }],
        structuredContent: out.body,
        isError,
      },
    };
  }

  if (isNotification) return null;
  return { jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } };
}

/**
 * Handle Hosted Streamable HTTP MCP requests on `/mcp`.
 * @param {Request} request
 * @param {import("../types.js").EdgePostConfig} cfg
 * @param {{ db: import("../types.js").D1Database, ensureSchema: (db: import("../types.js").D1Database) => Promise<void>, sendMail?: (msg: import("../types.js").OutboundMessage) => Promise<import("../types.js").OutboundResult> }} deps
 * @returns {Promise<Response>}
 */
export async function handleHostedMcpRequest(request, cfg, deps) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (!cfg.agent.enabled) {
    return rpcJson({ jsonrpc: "2.0", id: null, error: { code: -32003, message: "agent api disabled" } }, 403);
  }
  if (request.method === "GET") {
    return Response.json(
      {
        ok: true,
        protocol: "mcp-streamable-http",
        endpoint: "/mcp",
        auth: "Authorization: Bearer ep_<keyId>_<secret>",
        tools: MCP_TOOLS.map((t) => t.name),
        openapi: "/agent/openapi.json",
      },
      { status: 200, headers: { ...CORS_HEADERS, Allow: "POST, GET, OPTIONS" } }
    );
  }
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { ...CORS_HEADERS, Allow: "POST, GET, OPTIONS" } });
  }

  await deps.ensureSchema(deps.db);
  const identity = await verifyToken(deps.db, request, { rateLimitPerMin: cfg.agent.rateLimitPerMin });
  if (identity.ok === false) {
    const failed = /** @type {import("../types.js").AgentAuthFailure} */ (identity);
    return rpcJson(
      { jsonrpc: "2.0", id: null, error: { code: -32001, message: failed.error || "unauthorized" } },
      failed.status || 401
    );
  }

  let parsed;
  try {
    parsed = await request.json();
  } catch {
    return rpcJson({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }

  const ctx = {
    db: deps.db,
    identity,
    cfg,
    sendMail: deps.sendMail,
    headerIdemKey: request.headers.get("Idempotency-Key") || "",
  };

  if (Array.isArray(parsed)) {
    if (parsed.length === 0) {
      return rpcJson({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: empty batch" } }, 400);
    }
    if (parsed.length > MAX_MCP_BATCH_SIZE) {
      return rpcJson(
        { jsonrpc: "2.0", id: null, error: { code: -32600, message: `JSON-RPC batch size exceeds maximum (${MAX_MCP_BATCH_SIZE})` } },
        400
      );
    }
    const extraUnits = parsed.length - 1;
    if (extraUnits > 0) {
      const extraQuota = await consumeTokenQuota(deps.db, identity.tokenId, extraUnits, cfg.agent.rateLimitPerMin);
      if (!extraQuota.ok) {
        return rpcJson(
          { jsonrpc: "2.0", id: null, error: { code: -32001, message: `rate limit exceeded (${cfg.agent.rateLimitPerMin}/min)` } },
          429
        );
      }
    }
    const batchCtx = { ...ctx, waitBudget: { remaining: MAX_MCP_BATCH_WAIT_MS } };
    const replies = [];
    for (const item of parsed) {
      const res = await handleSingleRpc(item, batchCtx);
      if (res !== null) replies.push(res);
    }
    if (!replies.length) return new Response(null, { status: 202, headers: CORS_HEADERS });
    return rpcJson(replies, 200);
  }

  const reply = await handleSingleRpc(parsed, ctx);
  if (reply === null) return new Response(null, { status: 202, headers: CORS_HEADERS });
  return rpcJson(reply, 200);
}
