import {
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core"

import { organizations } from "./auth.js"
import { orgIsolationPolicy } from "./org-rls.js"

/**
 * No code reads or writes this table: the console reads the MCP queries of
 * each organization from HyperDX. A later pull request drops it, after no task
 * of an older build writes to it.
 */
export const organizationMcpQueries = pgTable.withRLS(
  "organization_mcp_queries",
  {
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The start of the hour. */
    hour: timestamp("hour", { withTimezone: true }).notNull(),
    queries: integer("queries").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.hour] }),
    orgIsolationPolicy(t.orgId),
  ],
)
