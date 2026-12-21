---
"ctxpipe": minor
---

feature!: **MCP:** The package exports the target checks of a ctxpipe deploy as `ctxpipe/checks`. `ctxpipe doctor mcp` runs them: the status, the UI, the OAuth metadata, the authorization server, the MCP challenge and the OpenAPI spec, and with `CTXPIPE_API_KEY` an MCP read. Each check in the `--json` output has the fields `id`, `status`, `detail` and an optional `fix`, and the overall `warning` status is gone. The README names the official MCP Inspector for authenticated checks.
