---
name: drizzle-migrations
description: Enforces correct Drizzle migration workflow. Use when adding/changing tables, columns, indexes, or any schema changes, or when existing rows need a data backfill. Schema SQL is always generated with pnpm run db:generate; a data backfill is hand-written SQL in a custom migration.
---

# Drizzle Migrations

## BLOCKER: Never hand-write schema SQL

Do NOT write the SQL of a schema change yourself. Drizzle Kit generates it from schema diffs. Hand-written schema SQL will:

- Break snapshot consistency
- Cause migration conflicts
- Omit metadata drizzle-kit expects

## Correct Workflow

1. Edit schema files in `apps/backend/src/db/schema/`
2. Run: `pnpm run db:generate` from `apps/backend` (or `pnpm --filter @ctxpipe/backend db:generate` from repo root)
3. Review the generated migration in `apps/backend/migrations/`
4. If generation fails, fix the schema — do not fall back to manual SQL

## Data backfills: hand-written SQL in a custom migration

A backfill changes rows, not the schema, so Drizzle Kit cannot generate it. This is the one case where you write the SQL:

1. Generate the schema change first, as above. Keep it in its own migration.
2. Make an empty migration: `pnpm --filter @ctxpipe/backend exec drizzle-kit generate --custom --name <name>`.
3. Write the backfill SQL (`UPDATE` or `INSERT … SELECT`) in its `migration.sql`. Start with a comment that says why the rows need it. Make a second run change no row.
4. Do not start a workflow or a job from a migration to fill product rows (see "Product row backfills are SQL, not OpenWorkflow enqueue" in [database.md](../../../apps/backend/docs/database.md)). Examples: `migrations/20261121030838_knowledge_branch_heads_backfill`, `migrations/20261126233844_cancel_unbound_chat_interrupts`.

## Command Reference

| Action             | Command                | CWD          |
| ------------------ | ---------------------- | ------------ |
| Generate migration | `pnpm run db:generate` | apps/backend |
| Apply migrations   | `pnpm run db:migrate`  | apps/backend |
| Studio             | `pnpm run db:studio`   | apps/backend |

## Schema Locations

- Main schema index: `apps/backend/src/db/schema/index.ts`
- Table definitions: `apps/backend/src/db/schema/*.ts`
- Drizzle config: `apps/backend/drizzle.config.ts`
