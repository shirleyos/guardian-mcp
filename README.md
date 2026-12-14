# Guardian MCP server

Give your AI agent **durable memory and governed, provable decisions**. This is a
[Model Context Protocol](https://modelcontextprotocol.io) server that exposes
[Guardian](https://useshirley.com) as three tools any MCP client can call:

| Tool | What it does | Side effects |
|---|---|---|
| `guardian_recall` | Ask memory what it already knows — semantic search over your learned precedents | **Read-only** |
| `guardian_signal` | Emit a signal, get a governed decision (action + confidence + provenance) | Writes a signal; counts against quota |
| `guardian_outcome` | Report what happened so the next decision is sharper | Free & unlimited |

The loop is **Signal → Action → Outcome → Learning**: recall what's relevant, act on
the decision, report the outcome. Familiar situations are served from memory; novel
ones route to a reasoning model — and every decision carries a `correlation_id` for
provenance.

## Setup

You need a Guardian API key — get one at **https://portal.useshirley.com**.

The server runs over stdio via `npx`, so there's nothing to install globally.

### Claude Desktop

Add to `claude_desktop_config.json` (Settings → Developer → Edit Config):

```json
{
  "mcpServers": {
    "guardian": {
      "command": "npx",
      "args": ["-y", "@useshirley/guardian-mcp"],
      "env": {
        "GUARDIAN_API_KEY": "sk_grd_live_your_key_here"
      }
    }
  }
}
```

### Cursor / Claude Code / other MCP clients

Same shape — a stdio server. Command `npx -y @useshirley/guardian-mcp`, with `GUARDIAN_API_KEY`
in the environment.

```bash
# Claude Code
claude mcp add guardian -e GUARDIAN_API_KEY=sk_grd_live_your_key_here -- npx -y @useshirley/guardian-mcp
```

## Configuration

| Env var | Required | Default | Purpose |
|---|---|---|---|
| `GUARDIAN_API_KEY` | yes | — | Your Guardian API key (`X-API-Key`). Scopes every call to your tenant. |
| `GUARDIAN_API_URL` | no | `https://guardian.useshirley.com` | Override to point at another environment. |
| `GUARDIAN_DOMAIN` | no | — | Workload domain (e.g. `engineering`). When set, `recall` is scoped to this domain's memory and emitted signals are tagged with it — so one tenant can run an isolated workload (e.g. a coding agent) without recall pulling its other-domain (e.g. sales) memory. |

## Local development

```bash
npm install
npm run build
GUARDIAN_API_KEY=sk_grd_live_... npm start   # speaks MCP over stdio
```

## Notes

- `guardian_recall` is read-only and does not count against quota — a safe default tool.
- `guardian_signal` writes to memory and counts against your signal quota.
- `guardian_outcome` is free; it's the step that makes Guardian learn. Skipping it
  means no learning — just model spend.
- Tool annotations mark read-only vs. mutating so MCP clients can gate side effects.
