import { sql } from "drizzle-orm"
import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core"

import { users } from "./auth.js"

/**
 * The milestones of a user that the CRM records (CTX-1991): the first source
 * connected, the first Workspace ingestion done, the first MCP client
 * connected, and the first successful MCP query.
 */
export const CRM_MILESTONES = [
  "source-connected",
  "workspace-ingested",
  "mcp-connected",
  "first-mcp-query",
] as const
export type CrmMilestone = (typeof CRM_MILESTONES)[number]

/**
 * The kind of an outbox row: a contact or a milestone.
 * `app-signup-change` sends the account again after a change of the user,
 * such as a new address or a verification (CTX-2187).
 */
export type CrmIntakeSource =
  | "app-signup"
  | "app-signup-change"
  | "app-waitlist"
  | CrmMilestone

/** True when the row is a milestone, which goes to the events endpoint. */
export function isCrmMilestone(
  source: CrmIntakeSource,
): source is CrmMilestone {
  return (CRM_MILESTONES as readonly string[]).includes(source)
}

/** The body fields of a contact that the outbox keeps until the send. */
export type CrmIntakePayload = {
  email: string
  name?: string
  occurredAt: string
  /** The user id of an `app-signup` row. */
  externalId?: string
  /** The CRM invite that the user redeemed at sign-up (CTX-1989). */
  inviteId?: string
  /** Added at the first send as verified, when the user has an organization. */
  company?: string
  /** The state of the user's email at the send. The row keeps only `true`. */
  emailVerified?: boolean
}

/**
 * What a user's contact keeps after its send or refusal: only the email state
 * that it sent (CTX-2187).
 */
export type CrmIntakeAnswered = { emailVerified: boolean }

/**
 * The contacts and the events that the worker sends to the CRM intake
 * (CTX-1630, `src/domain/crm-intake.ts`). The Better Auth hook adds one
 * `app-signup` row for each new user. The early-access gate adds one
 * `app-waitlist` row for a refused sign-up (CTX-1989): that row has no user.
 * Each milestone of a user is one row with the milestone as its `source`
 * (CTX-1991): one row for each user and source. The worker sends the row
 * and then clears `payload`, so the table keeps no copy of the email or the
 * name after the CRM accepted it; a user's contact keeps only the email
 * state that it sent. When the user's email state differs from it, the user's
 * one `app-signup-change` row becomes unsent again (CTX-2187). A deleted user
 * deletes its row.
 * `last_status` holds an HTTP status or a fixed error code, never a response
 * body.
 */
export const crmIntakeOutbox = pgTable(
  "crm_intake_outbox",
  {
    id: text("id").primaryKey(),
    source: text("source")
      .$type<CrmIntakeSource>()
      .notNull()
      .default("app-signup"),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    /** A contact's body until the send, then a user's email state only; a milestone row has none. */
    payload: jsonb("payload").$type<CrmIntakePayload | CrmIntakeAnswered>(),
    /**
     * When the sign-up or the milestone happened: the user's sign-up time, the
     * time of the milestone, or for a backfilled row the earliest time that
     * the app's data shows. The send does not clear it, so a read-only view
     * (the console's activation funnel, CTX-1999) reads it, never `payload`.
     * The migration gives each older row a time. It stays nullable, so that
     * a task of the earlier release can still write its row during a
     * rollout: only such a row can be null.
     */
    occurredAt: timestamp("occurred_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
    sentAt: timestamp("sent_at", { withTimezone: true, mode: "date" }),
    /** Set when the intake refused the row (a 4xx other than 429). */
    failedAt: timestamp("failed_at", { withTimezone: true, mode: "date" }),
    lastStatus: text("last_status"),
  },
  (t) => [
    // One sign-up row and one row of each milestone for each user.
    uniqueIndex("crm_intake_outbox_user_id_source_idx").on(t.userId, t.source),
    index("crm_intake_outbox_due_idx")
      .on(t.nextAttemptAt)
      .where(sql`${t.sentAt} is null and ${t.failedAt} is null`),
    // One unsent waitlist row for each email: a person who tries again before
    // the send adds no row.
    uniqueIndex("crm_intake_outbox_waitlist_email_idx")
      .on(sql`(${t.payload}->>'email')`)
      .where(
        sql`${t.source} = 'app-waitlist' and ${t.sentAt} is null and ${t.failedAt} is null`,
      ),
  ],
)
