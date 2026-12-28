import { bigint, pgTable, text, timestamp } from "drizzle-orm/pg-core"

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
    sourceLimit: bigint("source_limit", { mode: "number" }),
    state: text("state", { enum: ["active", "ingestion_paused"] }),
    /** When the billing service read the plan. The newest one stays. */
    asOf: timestamp("as_of", { withTimezone: true, mode: "date" }).notNull(),
  },
  (t) => [orgIsolationPolicy(t.organizationId)],
)
