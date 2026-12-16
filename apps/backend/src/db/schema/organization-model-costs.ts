import {
  doublePrecision,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core"

import { organizations } from "./auth.js"
import { orgIsolationPolicy } from "./org-rls.js"

/**
 * The model cost in USD of each organization, for each hour, stage and
 * process (CTX-2153). The operator console reads the sums of the processes
 * (`console_read.organization_model_costs`). `writeModelCosts` writes the
 * costs of the model call spans, so the sums are the sums of the traces, and
 * they stay after the traces expire. An hour, not a day: the reader groups
 * the hours into days of its own time zone.
 */
export const organizationModelCosts = pgTable.withRLS(
  "organization_model_costs",
  {
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The start of the hour in which the model call started. */
    hour: timestamp("hour", { withTimezone: true }).notNull(),
    /** `ModelCostSpanProcessor` gives the names. */
    stage: text("stage").notNull(),
    /** The process that made the calls. Only it writes the row. */
    writer: text("writer").notNull(),
    costUsd: doublePrecision("cost_usd").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.hour, t.stage, t.writer] }),
    orgIsolationPolicy(t.orgId),
  ],
)
