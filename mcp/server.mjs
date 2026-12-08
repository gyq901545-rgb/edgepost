#!/usr/bin/env node
/**
 * EdgePost MCP server (stdio, zero dependencies).
 *
 * Env:
 *   EDGEPOST_URL    e.g. https://edgepost.example.workers.dev
 *   EDGEPOST_TOKEN  a scoped agent token (ep_...)
 *
 * Claude Desktop / Cursor / any MCP client config:
 *   {
 *     "mcpServers": {
 *       "edgepost": {
 *         "command": "node",
 *         "args": ["/abs/path/to/edgepost/mcp/server.mjs"],
 *         "env": { "EDGEPOST_URL": "...", "EDGEPOST_TOKEN": "ep_..." }
 *       }
 *     }
 *   }
 */
import readline from "node:readline";

const BASE = String(process.env.EDGEPOST_URL || "").replace(/\/$/, "");
const TOKEN = String(process.env.EDGEPOST_TOKEN || "");

const TOOLS = [
  {
    name: "list_recent_mail",
    description: "List recent inbound mail for this token's alias scope (subject, sender, OTP, action links, sanitized body).",
    inputSchema: {
      type: "object",
      properties: {
        prefix: { type: "string", description: "Alias prefix to look at (omit for token default)" },
        limit: { type: "number", description: "How many messages (1-20)", default: 5 },
        since_minutes: { type: "number", description: "Look back N minutes", default: 30 },
      },
    },
  },
  {
    name: "get_otp",
    description: "Return the newest verification code (OTP) for the alias scope. Supports long-poll waiting.",
    inputSchema: {
      type: "object",
      properties: {
        prefix: { type: "string" },
        wait_ms: { type: "number", description: "Wait up to N ms for a fresh code (max 25000)", default: 0 },
      },
    },
  },
  {
    name: "get_action_links",
    description: "Return login / verify / magic-link URLs extracted from recent mail (supports wait_ms long-poll).",
    inputSchema: {
      type: "object",
      properties: {
        prefix: { type: "string" },
        since_minutes: { type: "number", default: 30 },
        wait_ms: { type: "number", description: "Wait up to N ms for a fresh link (max 25000)", default: 0 },
      },
    },
  },
  {
    name: "wait_for_verification",
    description: "Combined long-poll helper returning the newest OTP code and/or verification link matching token perms.",
    inputSchema: {
      type: "object",
      properties: {
        prefix: { type: "string" },
        since_minutes: { type: "number", default: 30 },
        wait_ms: { type: "number", description: "Wait up to N ms for verification mail (max 25000)", default: 0 },
      },
    },
  },
  {
    name: "read_message",
    description: "Read one message by id (sanitized text + links + OTP).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "number" }, prefix: { type: "string" } },
      required: ["id"],
    },
  },
  {
    name: "send_mail",
    description: "Send mail from an alias inside this token's scope (supports idempotency_key and optional reply_to_id).",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "full address, e.g. bot-1@mail.example.com" },
        to: { type: "string" },
        subject: { type: "string" },
        text: { type: "string" },
        reply_to_id: { type: "number", description: "optional inbound email id to thread-reply to" },
        idempotency_key: { type: "string", description: "optional key to prevent duplicate delivery on retry" },
      },
      required: ["text"],
    },
  },
  {
    name: "reply_mail",
    description: "Reply to an existing inbound email id with automatic In-Reply-To/References threading and idempotency.",
    inputSchema: {
      type: "object",
      properties: {
        reply_to_id: { type: "number" },
        text: { type: "string" },
        subject: { type: "string" },
        idempotency_key: { type: "string" },
      },
      required: ["reply_to_id", "text"],
    },
  },
];

async function api(pathname, { method = "GET", body, headers = {} } = {}) {
  if (!BASE) throw new Error("EDGEPOST_URL is not set");
  if (!TOKEN) throw new Error("EDGEPOST_TOKEN is not set");
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function callTool(name, args = {}) {
  const qs = (obj) =>
    Object.entries(obj)
      .filter(([, v]) => v !== undefined && v !== null && v !== "")
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join("&");

  switch (name) {
    case "list_recent_mail":
      return api(`/agent/latest?${qs({ prefix: args.prefix, limit: args.limit, since_minutes: args.since_minutes })}`);
    case "get_otp":
      return api(`/agent/otp?${qs({ prefix: args.prefix, wait_ms: args.wait_ms })}`);
    case "get_action_links":
      return api(`/agent/links?${qs({ prefix: args.prefix, since_minutes: args.since_minutes, wait_ms: args.wait_ms })}`);
    case "wait_for_verification":
      return api(`/agent/wait?${qs({ prefix: args.prefix, since_minutes: args.since_minutes, wait_ms: args.wait_ms })}`);
    case "read_message": {
      const data = await api(`/agent/latest?${qs({ prefix: args.prefix, limit: 20, since_minutes: 10080 })}`);
      const hit = (data.items || []).find((m) => Number(m.id) === Number(args.id));
      if (!hit) throw new Error(`message ${args.id} not found in scope`);
      return { ok: true, item: hit };
    }
    case "send_mail":
    case "reply_mail": {
      const headers = args.idempotency_key ? { "Idempotency-Key": String(args.idempotency_key) } : {};
      const body = {
        ...(args.from ? { from: args.from } : {}),
        ...(args.to ? { to: [args.to] } : {}),
        ...(args.subject ? { subject: args.subject } : {}),
        ...(args.reply_to_id ? { reply_to_id: args.reply_to_id } : {}),
        ...(args.idempotency_key ? { idempotency_key: args.idempotency_key } : {}),
        text: args.text,
      };
      return api("/agent/send", { method: "POST", body, headers });
    }
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
  }
  const { id, method, params } = req;

  if (method === "initialize") {
    return send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "edgepost", version: "1.0.0" },
      },
    });
  }
  if (method === "notifications/initialized" || method === "initialized") return; // no response
  if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
  if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });

  if (method === "tools/call") {
    const { name, arguments: args } = params || {};
    try {
      const out = await callTool(name, args || {});
      return send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(out, null, 2) }], isError: false },
      });
    } catch (err) {
      return send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: String(err.message || err) }], isError: true },
      });
    }
  }

  send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
});
