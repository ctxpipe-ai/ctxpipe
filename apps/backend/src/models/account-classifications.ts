import { inArray } from "drizzle-orm"

import { getSystemDb } from "../db/client.js"
import {
  type AccountClassification,
  organizationClassifications,
  userClassifications,
} from "../db/schema/account_classifications.js"
import { organizations, users } from "../db/schema/auth.js"

/*
 * The writes of the reporting classification (ADR-074 decision 7). The rule
 * of the effective classification is in `domain/account-classification.ts`.
 */

/**
 * Set the override of each account of `ids` (`classification`), or remove
 * it (`auto`), in one transaction. When an id is not an account of
 * `target`, it changes nothing and returns the ids that are not there.
 * Else it returns the override of each id before the change (null: none).
 */
export async function classifyAccounts(input: {
  target: "user" | "organization"
  ids: string[]
  classification: AccountClassification | "auto"
}): Promise<
  | { missing: string[] }
  | { previous: Record<string, AccountClassification | null> }
> {
  const { target, ids, classification } = input
  const override = classification === "auto" ? null : classification
  return getSystemDb().transaction(async (tx) => {
    // Serialize overlapping edits before reading the old overrides for
    // the audit record. Lock the parent rows in ID order, even when an
    // override does not exist yet and the batches arrive in reverse order.
    const found =
      target === "user"
        ? await tx
            .select({ id: users.id })
            .from(users)
            .where(inArray(users.id, ids))
            .orderBy(users.id)
            .for("no key update")
        : await tx
            .select({ id: organizations.id })
            .from(organizations)
            .where(inArray(organizations.id, ids))
            .orderBy(organizations.id)
            .for("no key update")
    const missing = ids.filter((id) => !found.some((row) => row.id === id))
    if (missing.length > 0) return { missing }

    const updatedAt = new Date()
    let previous: Array<{ id: string; override: AccountClassification | null }>
    if (target === "user") {
      const key = userClassifications.userId
      previous = await tx
        .select({ id: key, override: userClassifications.override })
        .from(userClassifications)
        .where(inArray(key, ids))
      if (override === null)
        await tx.delete(userClassifications).where(inArray(key, ids))
      else
        await tx
          .insert(userClassifications)
          .values(ids.map((userId) => ({ userId, override, updatedAt })))
          .onConflictDoUpdate({ target: key, set: { override, updatedAt } })
    } else {
      const key = organizationClassifications.organizationId
      previous = await tx
        .select({ id: key, override: organizationClassifications.override })
        .from(organizationClassifications)
        .where(inArray(key, ids))
      // `auto` keeps the row: it holds `benchmark`.
      if (override === null)
        await tx
          .update(organizationClassifications)
          .set({ override, updatedAt })
          .where(inArray(key, ids))
      else
        await tx
          .insert(organizationClassifications)
          .values(
            ids.map((organizationId) => ({
              organizationId,
              override,
              updatedAt,
            })),
          )
          .onConflictDoUpdate({ target: key, set: { override, updatedAt } })
    }
    return {
      previous: Object.fromEntries(
        ids.map((id) => [
          id,
          previous.find((row) => row.id === id)?.override ?? null,
        ]),
      ),
    }
  })
}

/**
 * Make the organization of a benchmark run (the eval hydrate,
 * `evals/knowledge/hydrate.ts`) and flag it as a benchmark, in one
 * transaction. An organization that is there already changes nothing: the
 * hydrate flags only an organization that it makes. The migration
 * `benchmark_organizations_backfill` flagged the organizations of earlier
 * hydrates.
 */
export async function createBenchmarkOrganization(org: {
  id: string
  slug: string
  name: string
}): Promise<void> {
  await getSystemDb().transaction(async (tx) => {
    const made = await tx
      .insert(organizations)
      .values({ ...org, createdAt: new Date() })
      .onConflictDoNothing()
      .returning({ id: organizations.id })
    if (made.length > 0)
      await tx
        .insert(organizationClassifications)
        .values({ organizationId: org.id, benchmark: true })
  })
}
