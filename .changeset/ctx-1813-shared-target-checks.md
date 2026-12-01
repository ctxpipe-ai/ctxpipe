---
"ctxpipe": minor
---

feature!: The package exports the target checks of a ctxpipe deploy as `ctxpipe/checks` (`runTargetChecks`). `ctxpipe doctor mcp` runs these checks: the status, the UI, the OAuth metadata, the authorization server, the MCP challenge and the OpenAPI spec. With `CTXPIPE_API_KEY`, it also reads through MCP (`tools/list` and a `list_workspaces` call). Each check in the `--json` output has the fields `id`, `status`, `detail` and an optional `fix`, and the overall `warning` status is gone. An invalid `--url` stops the command before the first request.
