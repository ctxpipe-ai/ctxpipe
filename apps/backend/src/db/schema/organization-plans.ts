import { sql } from "drizzle-orm"
import { check, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core"

import { organizations } from "./auth.js"
import { orgIsolationPolicy } from "./org-rls.js"

/**
 * The plan of an organization (ADR-083). Only the billing service writes it,
 * through `PUT /api/v1/webhook/billing/organizations/<id>`. An organization
 * with no row, or with a null `name`, has no plan and thus no limit.
 */
export const organizationPlans = pgTable.withRLS(
  "organization_plans",
  {
    organizationId: text("organization_id")
      .primaryKey()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The opaque reference of the billing service. The first value stays. */
    billingRef: text("billing_ref"),
    name: text("name"),
    /** The number of sources, or null for no limit. */
    sourceLimit: integer("source_limit"),
    state: text("state", { enum: ["active", "ingestion_paused"] }),
    /** When the billing service read the plan. The newest one stays. */
    asOf: timestamp("as_of", { withTimezone: true, mode: "date" }).notNull(),
  },
  (t) => [
    check(
      "organization_plans_name_and_state",
      sql`(${t.name} IS NULL) = (${t.state} IS NULL)`,
    ),
    orgIsolationPolicy(t.organizationId),
  ],
)
