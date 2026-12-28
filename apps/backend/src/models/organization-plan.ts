import { eq, sql } from "drizzle-orm"

import { withOrgDbContext } from "../db/client.js"
import { organizations } from "../db/schema/auth.js"
import { organizationPlans } from "../db/schema/organization-plans.js"

type OrganizationPlanRow = typeof organizationPlans.$inferSelect

type StoredOrganizationPlan = {
  ref: string | null
  plan: {
    name: string
    sourceLimit: number | null
    state: NonNullable<OrganizationPlanRow["state"]>
  } | null
  asOf: Date
}

/**
 * Store the plan of an organization, and give what is stored after it. An
 * older `asOf` than the stored one changes no plan. The first `ref` stays:
 * a request with an older `asOf` can also set it. One statement does both, so
 * two requests at the same time get the same `ref`. Null when the
 * organization does not exist.
 */
export async function storeOrganizationPlan(
  organizationId: string,
  input: StoredOrganizationPlan,
): Promise<StoredOrganizationPlan | null> {
  const t = organizationPlans
  const newest = (
    column:
      | typeof t.name
      | typeof t.sourceLimit
      | typeof t.state
      | typeof t.asOf,
  ) =>
    sql`CASE WHEN excluded."as_of" >= ${t.asOf} THEN excluded.${sql.identifier(column.name)} ELSE ${column} END`
  const row = await withOrgDbContext(organizationId, async (db) => {
    // The lock keeps the organization until the row is in.
    const [organization] = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .for("key share")
    if (!organization) return undefined
    const [stored] = await db
      .insert(t)
      .values({
        organizationId,
        billingRef: input.ref,
        name: input.plan?.name ?? null,
        sourceLimit: input.plan?.sourceLimit ?? null,
        state: input.plan?.state ?? null,
        asOf: input.asOf,
      })
      .onConflictDoUpdate({
        target: t.organizationId,
        set: {
          billingRef: sql`coalesce(${t.billingRef}, excluded."billing_ref")`,
          name: newest(t.name),
          sourceLimit: newest(t.sourceLimit),
          state: newest(t.state),
          asOf: newest(t.asOf),
        },
      })
      .returning()
    return stored
  })
  if (!row) return null
  return {
    ref: row.billingRef,
    plan:
      row.name !== null && row.state !== null
        ? { name: row.name, sourceLimit: row.sourceLimit, state: row.state }
        : null,
    asOf: row.asOf,
  }
}
