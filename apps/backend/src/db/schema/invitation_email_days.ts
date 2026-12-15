import { date, integer, pgTable, text } from "drizzle-orm/pg-core"

import { organizations } from "./auth.js"

/**
 * The invitation emails of each organization on its last UTC day with one
 * (CTX-2159). `src/auth/invitation-email-limit.ts` writes it. An organization
 * that sent no invitation email since this table came has no row. A Better
 * Auth hook writes it with no org context, so it has no row-level security, as
 * `invitations`.
 */
export const invitationEmailDays = pgTable("invitation_email_days", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  day: date("day", { mode: "string" }).notNull(),
  emailCount: integer("email_count").notNull(),
})
