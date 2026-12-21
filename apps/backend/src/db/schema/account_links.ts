import { sql } from "drizzle-orm"
import { check, index, pgTable, text, timestamp } from "drizzle-orm/pg-core"

import { users } from "./auth.js"

/*
 * The account links of one person (ADR-074 decision 8). An operator links
 * separate verified logins of one human, so that the CRM shows one person.
 * A link changes no sign-in, email verification, access, membership,
 * permission, bill or classification: each account stays its own account.
 * Only the operator job `admin.link-accounts` writes a row. The operator
 * console reads the rows in `console_read.account_links`.
 *
 * A group is one primary account and 1 to 9 secondary accounts. Each row is
 * one secondary: the primary has no row of its own. `user_id` is the key, so
 * an account is a secondary of one group at most. The job refuses a primary
 * that is a secondary, and a secondary that is a primary, so no link is
 * transitive. The delete of a secondary deletes its row. The delete of the
 * primary deletes the group.
 */
export const accountLinks = pgTable(
  "account_links",
  {
    /** The secondary account. */
    userId: text("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The canonical account of the group. */
    primaryUserId: text("primary_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    linkedAt: timestamp("linked_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("account_links_primary_user_id_idx").on(t.primaryUserId),
    check("account_links_not_self", sql`${t.userId} <> ${t.primaryUserId}`),
  ],
)
