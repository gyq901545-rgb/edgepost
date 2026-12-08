# EdgePost MCP server

A zero-dependency stdio MCP server so any AI client (Claude Desktop, Cursor,
Cline, Antigravity, your own agent) can read verification codes and sign-in
links straight from your EdgePost mailbox.

## Tools

| Tool | What it does |
| :--- | :--- |
| `list_recent_mail` | Recent mail in the token's alias scope (subject, sender, OTP, links, sanitized body) |
| `get_otp` | Newest verification code, optional long-poll (`wait_ms`) |
| `get_action_links` | Login / verify / magic-link URLs |
| `read_message` | One message by id |
| `send_mail` | Send from an alias inside the token scope |

## Setup

1. Create a scoped token (never use your main `MAIL_API_TOKEN` for agents):

```bash
curl -X POST https://<your-worker>/agent/tokens \
  -H "Authorization: Bearer <MAIL_API_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"name":"signup-bot","prefixes":["aws"],"perms":["read","otp","links"]}'
```

2. Add to your MCP client config:

```json
{
  "mcpServers": {
    "edgepost": {
      "command": "node",
      "args": ["/abs/path/to/edgepost/mcp/server.mjs"],
      "env": {
        "EDGEPOST_URL": "https://edgepost.example.workers.dev",
        "EDGEPOST_TOKEN": "ep_xxxxxxxx_yyyyyyyyyyyyyyyy"
      }
    }
  }
}
```

3. Restart the client, then ask: *"check the signup bot's inbox and give me the OTP for aws"*.

## Security notes

- Tokens are stored hashed (SHA-256) in D1 and can be revoked instantly.
- `prefixes` limits which aliases a token can read — a `signup-bot` token scoped to
  `["aws"]` cannot see `bank-*@` mail.
- Inbound bodies are sanitized before reaching the model: invisible characters,
  HTML comments, CSS-hidden nodes are stripped and prompt-injection attempts are
  flagged (`safety_flags: ["prompt_injection_suspected"]`) and quoted as data.
