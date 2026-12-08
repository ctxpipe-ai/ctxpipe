import { pgTable, text, timestamp } from "drizzle-orm/pg-core"

import { organizations } from "./auth.js"

/**
 * An organization that an operator job deletes (`admin.delete-user`). The
 * trigger `refuse_member_of_deleted_organization` refuses a new member of
 * such an organization. Thus nobody joins it while its data is purged. The
 * delete of the organization deletes its row. A row that stays shows a purge
 * that failed, and `created_at` shows when it started.
 */
export const organizationDeletions = pgTable("organization_deletions", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
    .defaultNow()
    .notNull(),
})
