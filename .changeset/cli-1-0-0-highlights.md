---
"ctxpipe": major
---

release: **ctxpipe CLI 1.0.0.** The `ctxpipe` CLI connects your coding agents to ctxpipe, and it keeps the rules of your team in your repository. One command sets up the MCP server of ctxpipe in each agent host that you use. The memory kit captures the rules and corrections that you give your agents, and it puts them in `.ai/memory`, where people review them as normal changes. With 1.0, the CLI can also set up, deploy and verify a self-hosted ctxpipe on AWS.

**Why 1.0 matters**

- **Agents learn the rules of your team.** You state a rule one time, and each agent that works in the repository reads it before a task.
- **Less noise.** The memory kit saves only your own statements of a rule or a correction, not the talk around them.
- **Nine agent hosts.** One setup works in Claude Code, Codex, Gemini CLI, Antigravity, Cline, OpenCode, GitHub Copilot, Cursor and Devin.
- **Self-hosting that an agent can run.** The `ctxpipe aws` commands give each step a result that an agent can read, and they stop before a known blocker.

This is the first release on npm after 0.5.1. Version 0.5.2 was not published, so its changes are in this release too.

**Highlights**

- **Capture judges with a small model of your own login.** In Claude Code and Codex, a small model judges your messages after each turn. It runs through your own `claude` or `codex` command and login, so it needs no API key, and it gets no tools.
- **Only rules and corrections.** In a replay of five weeks of real prompts, 60% of the saved candidates were rules (before: under 1%). Capture saved 80% of the rules (before: 5%).
- **More agent hosts.** `memory init` installs capture for Gemini CLI, Antigravity and Cline, and capture works on OpenCode 2.x again.
- **Agents read the rules first.** The memory instructions tell the agent to list the lesson headings before a task, and to read each rule that fits.
- **Old setups upgrade.** A re-run of `memory init` moves a setup of CLI 0.2.0 to 0.5.1 to the current layout.
- **`ctxpipe aws`.** `init` writes a CDK app for `@ctxpipe/aws-cdk` 4.0.0, `doctor` finds each known blocker, `deploy` deploys the app, and `verify` proves that the deploy works.

**Breaking changes**

- The CLI needs Node.js 22.12 or newer.
- `ctxpipe doctor mcp --json`: each check has the fields `id`, `status`, `detail` and an optional `fix`, and the overall `warning` status is gone. The package exports these checks as `ctxpipe/checks`.
- `ctxpipe init` and `ctxpipe mcp add` write the `/mcp` URL without the `?orgSlug=` query. Each tool call names its organization with the argument `org`.

**Upgrading from 0.5.1**

1. Install Node.js 22.12 or newer.
2. In each repository that uses the memory kit, run `npx ctxpipe memory init` again. It moves the setup to the current layout and installs the current capture hooks.
3. Optional: run `npx ctxpipe mcp add` again to remove the `?orgSlug=` query from an MCP config that an older CLI wrote.
4. If a script reads `ctxpipe doctor mcp --json`, read the new check fields.
