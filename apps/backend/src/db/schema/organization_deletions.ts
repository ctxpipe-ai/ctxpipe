import { pgTable, text, timestamp } from "drizzle-orm/pg-core"

import { organizations } from "./auth.js"

/**
 * An organization that an operator job deletes (`admin.delete-user`). The
 * trigger `refuse_member_of_deleted_organization` refuses a new member of
 * such an organization. Thus nobody joins it until its row is gone, and the
 * worker purges its data after that. The delete of the organization deletes
 * its row here. A row that stays shows a delete that did not end, and
 * `created_at` shows when it started.
 */
export const organizationDeletions = pgTable("organization_deletions", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
    .defaultNow()
    .notNull(),
})
