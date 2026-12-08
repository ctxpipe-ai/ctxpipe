import { pgTable, text, timestamp } from "drizzle-orm/pg-core"

/**
 * The CRM invites that made an account (CTX-1989, `src/auth/early-access.ts`).
 * The primary key makes each invite good for one account: of two sign-ups
 * with one invite, one insert wins. The gate writes the row before Better
 * Auth writes the user, with the id that the user gets, so `user_id` has no
 * foreign key. The row stays when the user is deleted: the invite stays used.
 * Like `crm_intake_outbox`, it holds no organization data: the gate reads and
 * writes it with the system connection, before any user or organization
 * exists.
 */
export const earlyAccessInviteRedemptions = pgTable(
  "early_access_invite_redemptions",
  {
    inviteId: text("invite_id").primaryKey(),
    userId: text("user_id").notNull().unique(),
    redeemedAt: timestamp("redeemed_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
)
