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
 * The count of successful MCP queries of Workspace content of each
 * organization, for each hour (CTX-2167). The operator console reads it
 * (`console_read.organization_queries`) to show which customers ask and which
 * went quiet. It holds no user, no key, no address and no query text. It also
 * holds no place: the console places an organization when it reads, so a place
 * that is recorded later applies to the whole history. Only hosted production
 * writes it (`src/mcp/organization-queries.ts`). An hour, not a day: the
 * reader groups the hours into days of its own time zone.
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
