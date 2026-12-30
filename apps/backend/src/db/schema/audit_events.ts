import { sql } from "drizzle-orm"
import { index, pgPolicy, pgTable, text, timestamp } from "drizzle-orm/pg-core"

import { orgCondition } from "./org-rls.js"

/**
 * True for an event that is older than the retention period: 12 months, and
 * time to read them.
 */
export const auditEventExpired = sql`occurred_at < now() - interval '400 days'`

/** Only the transaction of the retention job sets this. */
const inRetentionJob = sql.raw(
  "current_setting('app.audit_retention', true) = 'on'",
)

export const AUDIT_ACTIONS = [
  "sign_in",
  "organization.create",
  "organization.delete",
  "invitation.send",
  "invitation.accept",
  "invitation.reject",
  "invitation.cancel",
  "member.set_role",
  "member.remove",
  "member.leave",
  "api_key.create",
  "api_key.update",
  "api_key.delete",
  "api_key.organizations.set",
] as const

/**
 * The audit log of sign-ins, memberships, roles and API keys (ADR-084).
 * `src/auth/audit-events.ts` writes it. It holds ids and fixed values only.
 *
 * It has no foreign key: an event stays after the delete of its user or its
 * organization. The policies let the app role add an event and read the
 * events of the organization of the transaction. The retention job can read
 * and delete the expired events: a DELETE with a condition must read its rows.
 * There is no policy for UPDATE, so the app role cannot change an event.
 */
export const auditEvents = pgTable.withRLS(
  "audit_events",
  {
    id: text("id").primaryKey(),
    occurredAt: timestamp("occurred_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    action: text("action", { enum: AUDIT_ACTIONS }).notNull(),
    outcome: text("outcome", { enum: ["success", "failure"] }).notNull(),
    /** The user who acted. */
    actorId: text("actor_id").notNull(),
    /** Null for a sign-in and a personal API key: they belong to no organization. */
    organizationId: text("organization_id"),
    /**
     * The id of the user, API key or organization that changed. Null for an
     * invitation: its id gives the email of the invited person to anyone.
     */
    targetId: text("target_id"),
    /** The role of the changed member or invitation. */
    role: text("role"),
  },
  (t) => [
    index("audit_events_occurred_idx").on(t.occurredAt),
    pgPolicy("audit_events_insert", { for: "insert", withCheck: sql`true` }),
    pgPolicy("audit_events_select", {
      for: "select",
      using: sql`${orgCondition(t.organizationId)} OR (${auditEventExpired} AND ${inRetentionJob})`,
    }),
    pgPolicy("audit_events_delete", {
      for: "delete",
      using: sql`${auditEventExpired} AND ${inRetentionJob}`,
    }),
  ],
)
