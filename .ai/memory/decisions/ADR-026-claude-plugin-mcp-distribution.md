# ADR-026: Claude plugin for hosted MCP distribution

**Status:** Accepted (amended 2026-10-13 by [ADR-051](ADR-051-mcp-read-surface.md): org set per grant, `ctxpipe-context` skill, `?orgSlug=` ignored) | **Date:** 2026-08-28 | **Tags:** mcp, claude, plugins, slack, distribution

## Context

Customers currently install ctx| MCP by pasting a per-organization URL
(`https://app.ctxpipe.ai/mcp?orgSlug=…`) or by writing client config through the
CLI and GitHub PRs. That works for Claude Code on a laptop. It does **not**
work for Claude Tag channels in Slack: those surfaces ignore a repo `.mcp.json`
and ignore a user's personal claude.ai custom connector. They only load plugins
attached to an Access bundle, plus a host credential.

Custom connectors are **not** being removed from claude.ai. The Slack gap is
Tag's admin-governed model, not a global MCP sunset. Cursor, Codex, and
CodeRabbit marketplaces are separate formats and are out of scope.

A marketplace plugin that still embeds `?orgSlug=acme` cannot be one artifact
for every tenant. Claude Tag also does not document `userConfig` substitution,
so `${user_config.org_slug}` in the URL is unsafe for Slack.

Research: [Claude plugins](../research/claude-plugins/index.md).

## Decision

1. **Ship one Claude plugin** at `plugins/ctxpipe` (manifest, `.mcp.json`,
   `ctx-advisor` skill) and list it from the repo marketplace at
   `.claude-plugin/marketplace.json`. Install path:
   `/plugin marketplace add ctxpipe-ai/ctxpipe` then
   `/plugin install ctxpipe@ctxpipe`.
   **Amendment (2026-10-13, [ADR-051](ADR-051-mcp-read-surface.md)):** plugin
   0.2.0 replaces the `ctx-advisor` skill with a `ctxpipe-context` skill,
   because the same release removes the `ctx_advisor` tool.
2. **Point the plugin at** `https://app.ctxpipe.ai/mcp` with `type: "http"`.
   No tokens and no `${user_config.*}` interpolation in the URL. OAuth stays
   DCR/CIMD as today.
3. **Bind organization during OAuth:** Better Auth's post-login step requires
   selection when no valid active membership exists. Consent shows the bound
   organization and lets multi-org users change it while preserving the signed
   OAuth query. The displayed id is submitted with consent, isolated to that
   request, and membership-checked so another browser tab cannot retarget the
   grant. The organization id is stored as the grant `referenceId`, carried
   across refreshes, and added to JWT access tokens as the namespaced
   `https://ctxpipe.ai/organization_id` claim.
   **Amendment (2026-10-13, [ADR-051](ADR-051-mcp-read-surface.md) section 3):** the
   grant binds a **set** of organizations. The user ticks them at consent and
   can change them on the Connected apps page in settings, with no reconnect.
   The set is in `oauth_grant_organizations`; the grant `referenceId` is a
   grant id, and the JWT carries `https://ctxpipe.ai/grant_id`. A legacy grant
   whose `referenceId` is an organization id reads as a one-organization set.
4. **Enforce that binding on `/mcp`:** bound JWT and opaque tokens resolve only
   their selected organization. A query slug cannot override a bound grant.
   Legacy/manual clients may still use `?orgSlug=`; a bare unbound request is
   rejected rather than inferring tenant authority from current membership.
   **Amendment (2026-10-13, [ADR-051](ADR-051-mcp-read-surface.md) section 3):** the
   organization of each request comes from the `org` tool argument, never
   from the query slug or the current session. The server allows it only when
   the organization is in the grant set **and** the membership is active. The
   rule "no tenant authority from current membership alone" stays. The
   `?orgSlug=` URL parameter no longer selects the organization: the server
   accepts it and ignores it, and a later release removes it.
5. **Defer** Connectors Directory submission, `custom_connection`, MCPB desktop
   extensions, and Cursor/Codex/CodeRabbit listings.
   **Amendment (2026-12-11, [CTX-1944](https://linear.app/ctxpipe/issue/CTX-1944)):**
   the claude.ai directory lists both. The server is a Community MCP connector.
   The plugin is a plugin bundle from the read-only mirror
   `ctxpipe-ai/claude-plugin`: the directory refuses a repository whose
   archive is larger than 50 MiB, and the archive of this repository is
   larger. On each push to `main`, the deploy job `plugin_mirror` copies
   `plugins/ctxpipe` and the `LICENSE` to the mirror
   (`scripts/ci/sync-plugin-mirror.mjs`). The automated review of the
   directory refuses a plugin whose files hold install steps, commands,
   package manager names, variables, names of settings or credentials files,
   or web addresses outside the README and the link fields. Thus the plugin
   files hold no setup steps: the README describes the plugin, its tools and
   its data, and links the docs; the skill holds no web address. The install,
   Claude Tag and self-host steps are in the docs (`mcp/claude-plugin`).
   **Amendment (2027-01-01, [CTX-2591](https://linear.app/ctxpipe/issue/CTX-2591)):**
   the official MCP registry lists the hosted server as
   `io.github.ctxpipe-ai/ctxpipe`. Other server lists read that registry. The
   entry is `server.json` in the root of this repository. A change to it on
   `main` publishes it (`.github/workflows/mcp-registry.yaml`), with the
   GitHub identity of the job and no stored key.
6. **Claude Tag customers** attach the plugin on the Access bundle and add an
   MCP Connector credential for `app.ctxpipe.ai`. Document that the agent acts
   as the admin identity.

## Consequences

- Slack Tag becomes a documented install path without a per-company MCP URL.
- Multi-org users choose the grant organization during OAuth. Later browser
  organization switches do not retarget Claude.
- `offline_access` refresh remains valid after browser sign-out; disconnecting
  or revoking the Claude connection is the credential revocation boundary.
- Self-host operators fork `.mcp.json` to their origin.
- Directory listing and Anthropic review remain a later, out-of-band step.
- The plugin is not a substitute for `npx ctxpipe init` on Cursor/Codex/VS Code.

## Alternatives considered

- **Keep requiring `?orgSlug=` and ship per-tenant plugin copies.** Rejected as
  the default; that is the scaling problem. Admins can still bake a slug into a
  fork.
- **`userConfig.org_slug` in the MCP URL.** Fine for Claude Code; undocumented
  on Tag and would send a literal `${user_config.org_slug}` if unsubstituted.
- **MCPB desktop extension.** Wrong shape for a hosted remote MCP.
- **Expand to Cursor/Codex marketplaces in the same change.** Separate review
  queues; do not block Slack.
