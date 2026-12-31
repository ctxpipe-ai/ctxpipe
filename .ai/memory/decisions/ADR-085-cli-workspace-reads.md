# ADR-085: Read Workspace evidence with the CLI

**Status:** Accepted 2026-12-31 | **Date:** 2026-12-21 | **Tags:** cli, mcp

## Context

[CTX-2209](https://linear.app/ctxpipe/issue/CTX-2209) adds a terminal entry point
for a person, a shell agent or a CI job. The setup CLI already connects agents.
The read tools in [ADR-051](ADR-051-mcp-read-surface.md) already enforce access
and return structured evidence.

## Decision

Use the existing `ctxpipe` package as a client of the eight read tools at
`/mcp`. Keep retrieval, scope checks and ranking on the server. Keep writes in
Git. Give scripts the structured result with `--json`. Keep the CLI read grant
separate from setup credentials. Use an API key for automation. A
command with a key must name its origin, because a key does not say which
deployment made it.

## Consequences

The CLI and an agent can open the same refs. A change to the structured tool
result can affect scripts. A backend integration test runs each read command
against the real app. It fails when a tool changes so that the CLI no longer
prints an expected value. Compare the two entry points on tool spans with the
client name of each call. A client can choose its name, so the name cannot
identify a principal.
