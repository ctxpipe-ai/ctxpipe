import { type SQLWrapper, sql } from "drizzle-orm"
import { boolean, check, pgTable, text, timestamp } from "drizzle-orm/pg-core"

import { organizations, users } from "./auth.js"

/*
 * The reporting classification of users and organizations (ADR-074
 * decision 7). It tells the reports whose use to count. It changes no
 * sign-in, membership, permission or bill. Only the operator job
 * `admin.classify-accounts` changes an override. The operator console reads
 * the classification in `console_read.users` and
 * `console_read.organizations`, and app code reads it with the SQL of
 * `src/domain/account-classification.ts`. Better Auth does not know these
 * tables, so no API of the app returns them.
 */

export const ACCOUNT_CLASSIFICATIONS = ["customer", "internal", "test"] as const
export type AccountClassification = (typeof ACCOUNT_CLASSIFICATIONS)[number]

const override = (column: SQLWrapper) =>
  sql`${column} in (${sql.raw(ACCOUNT_CLASSIFICATIONS.map((value) => `'${value}'`).join(", "))})`

/**
 * The override of a user's classification. A user with no row has the
 * classification of the domain of the email.
 */
export const userClassifications = pgTable(
  "user_classifications",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    override: text("override").$type<AccountClassification>().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull(),
  },
  (t) => [check("user_classifications_override", override(t.override))],
)

/**
 * The classification state of an organization. An organization with no row
 * is a `customer`, whatever its members and its name are.
 */
export const organizationClassifications = pgTable(
  "organization_classifications",
  {
    organizationId: text("organization_id")
      .primaryKey()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The eval hydrate made the organization for a benchmark: it is `test`. */
    benchmark: boolean("benchmark").notNull().default(false),
    /** Null: the classification follows `benchmark`. */
    override: text("override").$type<AccountClassification>(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .defaultNow()
      .notNull(),
  },
  (t) => [check("organization_classifications_override", override(t.override))],
)
