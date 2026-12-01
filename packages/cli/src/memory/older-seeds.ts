/**
 * Seed texts of the memory files that CLI 0.3.0 to 0.4.0 wrote. Init replaces
 * a file that still holds one of them, unchanged, with the current seed; a
 * file that a person changed stays.
 */

export const MEMORY_README_SEED_0_3 = `# Project memory (\`.ai/memory\`)

Canonical durable knowledge for coding agents in this repo. Navigate via
[\`index.md\`](./index.md). Candidate observations from host hooks land in
gitignored [\`events/\`](./events/) and are promoted by agents using capture skills.

## Default read order

1. This README (routing only).
2. [\`index.md\`](./index.md) — top-level map of durable stores.
3. [\`lessons-learned.md\`](./lessons-learned.md) — highest-priority confirmed rules.
4. [\`decisions/index.md\`](./decisions/index.md) — ADR index (not every ADR).
5. [\`product-context.md\`](./product-context.md) — overview/architecture as needed.
6. Open **one** ADR or glossary entry when the task touches that area.

## Write rules

| Change | Where |
|--------|--------|
| Confirmed convention / correction | \`lessons-learned.md\` + update root \`index.md\` if needed |
| Architecture decision | \`decisions/ADR-NNN-*.md\` + \`decisions/index.md\` |
| Term | \`glossary.md\` |
| Product/PRD fact | \`PRDs/\` + \`PRDs/index.md\` or \`product-context.md\` |
| Session wrap-up | \`sessions/YYYY-MM-DD-*.md\` + \`sessions/index.md\` |

Hooks never write durable ADRs. Promote from \`events/\` via capture skills.
Recall with \`index.md\` routers and \`rg\` (see the \`memory-search\` skill) —
no local memory search daemon.
`

export const MEMORY_INDEX_SEED_0_3 = `# Memory index

| Store | Path | Notes |
|-------|------|--------|
| Lessons | [lessons-learned.md](./lessons-learned.md) | User-confirmed rules |
| Glossary | [glossary.md](./glossary.md) | Domain terms |
| Product context | [product-context.md](./product-context.md) | Overview / architecture |
| ADRs | [decisions/index.md](./decisions/index.md) | Architecture decisions |
| PRDs | [PRDs/index.md](./PRDs/index.md) | Living product requirements |
| Sessions | [sessions/index.md](./sessions/index.md) | Episodic summaries |
| Events (local) | [events/](./events/) | Gitignored candidate inbox |

Update this file when adding a new top-level durable store.
`

export const SESSIONS_INDEX_SEED_0_3 = `# Sessions

Episodic session summaries. Naming: \`YYYY-MM-DD-topic.md\`.

## Index

| Date | Topic | File |
|------|-------|------|
`
