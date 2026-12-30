import { sql } from "drizzle-orm"
import { index, pgPolicy, pgTable, text, timestamp } from "drizzle-orm/pg-core"

import { orgCondition } from "./org-rls.js"

/** How long an audit event is kept: a period of 12 months, and time to read it. */
const RETENTION = sql.raw("interval '400 days'")

/** True for an event that is older than the retention period. */
export const auditEventExpired = sql`occurred_at < now() - ${RETENTION}`

/**
 * The audit log of sign-ins, memberships, roles and API keys (ADR-084).
 * `src/auth/audit-events.ts` writes it. It holds ids and fixed values only.
 *
 * It has no foreign key: an event stays after the delete of its user or its
 * organization. The policies let the app role add an event, read the events
 * of the organization of the transaction, and delete an expired event. There
 * is no policy for UPDATE, so the app role cannot change an event. An expired
 * event is readable, because a DELETE with a condition must read its rows.
 */
export const auditEvents = pgTable.withRLS(
  "audit_events",
  {
    id: text("id").primaryKey(),
    occurredAt: timestamp("occurred_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    action: text("action").notNull(),
    outcome: text("outcome", { enum: ["success", "failure"] }).notNull(),
    /** The user who acted. */
    actorId: text("actor_id").notNull(),
    /** Null for a sign-in and a personal API key: they belong to no organization. */
    organizationId: text("organization_id"),
    /** The id of the user, invitation, API key or organization that changed. */
    targetId: text("target_id"),
    /** The role of the changed member or invitation. */
    role: text("role"),
  },
  (t) => [
    index("audit_events_organization_occurred_idx").on(
      t.organizationId,
      t.occurredAt,
    ),
    index("audit_events_occurred_idx").on(t.occurredAt),
    pgPolicy("audit_events_insert", { for: "insert", withCheck: sql`true` }),
    pgPolicy("audit_events_select", {
      for: "select",
      using: sql`${orgCondition(t.organizationId)} OR ${auditEventExpired}`,
    }),
    pgPolicy("audit_events_delete", {
      for: "delete",
      using: auditEventExpired,
    }),
  ],
)
