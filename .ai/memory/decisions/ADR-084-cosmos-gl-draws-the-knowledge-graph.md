# ADR-084: cosmos.gl draws the knowledge graph

**Status:** Accepted 2026-12-30 | **Date:** 2026-12-30 | **Tags:** ui, knowledge-graph, dependency, license

Ticket: [CTX-2470](https://linear.app/ctxpipe/issue/CTX-2470).

## Context

The canvas of the knowledge graph needs a force layout and a renderer that stay fast at tens of thousands of nodes. `@cosmos.gl/graph` does both on the GPU. It is an OpenJS Foundation project with the MIT license. `@cosmograph/react` is a wrapper of this engine with labels, a timeline and legends. Its license is CC BY-NC 4.0, which does not permit commercial use without a separate license. It also loads DuckDB-Wasm (about 40 MB) from a public CDN when it starts.

## Decision

1. **The canvas uses `@cosmos.gl/graph` directly.** The repository has no `@cosmograph/*` package.
2. **The parts around the engine are our own code** in `apps/ui/src/features/knowledge-graph/`: the arrays that the engine reads, the choice of labels, the timeline and the legends. `@interacta/css-labels` (MIT) places the labels and hides those that overlap.
3. **The arrays are built in memory.** The canvas has no database and no query library.
4. **The graph makes no request to another host.** It works on a self-hosted deployment with no internet access.
5. **The engine version is exact**, because the `@luma.gl/*` overrides in `pnpm-workspace.yaml` must hold the range that it needs (`scripts/ci/pins.json`).

## Consequences

- A new version of the engine can change the layout, so it changes the screenshot baselines of the graph.
- A new function around the graph, for example another histogram, is our own work.
- `randomSeed` and fixed start positions give the same layout for the same data. Thus a screenshot can hold the graph itself.
