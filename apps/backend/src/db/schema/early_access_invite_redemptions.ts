import { pgTable, text, timestamp } from "drizzle-orm/pg-core"

/**
 * The CRM invites that can make no more account (CTX-1989,
 * `src/auth/early-access.ts`): an account used the invite, or an operator
 * revoked it (CTX-2160). A revoked invite has no `user_id`,
 * and its `redeemed_at` is the time of the revoke. The primary key
 * makes each invite good for one account: of two sign-ups with one invite, or
 * of a sign-up and a revoke, one insert wins. The gate writes the row before Better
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
    userId: text("user_id").unique(),
    redeemedAt: timestamp("redeemed_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
)
