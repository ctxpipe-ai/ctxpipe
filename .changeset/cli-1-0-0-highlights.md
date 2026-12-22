---
"ctxpipe": major
---

release: **ctxpipe CLI 1.0.0.** The `ctxpipe` CLI connects your coding agents to ctxpipe, and it keeps the rules of your team in your repository. `ctxpipe init` sets up the MCP server of ctxpipe in the agent hosts that you use. The memory kit finds the rules and corrections that you give your agents and keeps them as candidates. When you or a review agent accept a candidate, it goes into `.ai/memory` as a normal change that people review. Before a task, the agents in the repository read the rules that fit it. With 1.0, the CLI can also set up, deploy and verify a self-hosted ctxpipe on AWS.

This is the first release on npm after 0.5.1. Version 0.5.2 was not published, so its changes are in this release too.

**Highlights**

- **A small model judges capture, through your own login.** In Claude Code and Codex, a small model judges your messages in the background. It runs through your own `claude` or `codex` command and login, so it needs no API key, and it gets no tools.
- **Only rules and corrections.** Only your own statements of a rule or a correction become candidates. The talk around them, the agent replies and the tool output do not.
- **More agent hosts.** `memory init` installs capture for Gemini CLI, Antigravity and Cline, and capture works on OpenCode 2.x again. Devin captures through the Claude Code hooks. In a host other than Claude Code and Codex, capture looks for fixed phrases and uses no model, so it finds fewer rules.
- **Agents read the rules first.** The memory instructions tell the agent to list the lesson headings before a task, and to read each rule that fits.
- **Old setups upgrade.** A re-run of `memory init` moves a setup from a CLI version between 0.2.0 and 0.5.1 to the current layout.
- **Self-hosting that an agent can run.** `ctxpipe aws init` writes a CDK app for `@ctxpipe/aws-cdk` 4.0.0, `doctor` finds each known blocker, `deploy` deploys the app, and `verify` proves that the deploy works. Each command gives a result that an agent can read.

**Breaking changes**

- The CLI needs Node.js 22.12 or newer.
- `ctxpipe doctor mcp --json`: each check has the fields `id`, `status`, `detail` and an optional `fix`, and the overall `warning` status is gone. The package exports these checks as `ctxpipe/checks`.
- `ctxpipe init` and `ctxpipe mcp add` write the `/mcp` URL without the `?orgSlug=` query. A tool call selects its organization with the argument `org` when the connection reads more than one organization.

**Upgrading from 0.5.1**

1. Install Node.js 22.12 or newer.
2. In each repository that uses the memory kit, run `npx ctxpipe memory init` again. It moves the setup to the current layout and installs the current capture hooks.
3. Optional: run `npx ctxpipe mcp add` again to remove the `?orgSlug=` query from an MCP config that an older CLI wrote.
4. If a script reads `ctxpipe doctor mcp --json`, read the new check fields.
