import { defineRequestState } from "@better-auth/core/context"
import { APIError } from "better-auth/api"
import { sql } from "drizzle-orm"

import { getSystemDb } from "../db/client.js"
import { invitationEmailDays } from "../db/schema/invitation_email_days.js"
import { log } from "../observability/logger.js"

/*
 * The daily limit of invitation emails of hosted ctxpipe (CTX-2159). Each
 * email counts, also a resend and an invitation that was canceled later, so
 * the count is of emails and not of `invitations` rows. Self-host has no
 * limit.
 *
 * Better Auth has a hook before a new invitation, and the count is there: a
 * refused invitation makes no row. It has no hook before a resend, and it
 * ignores an error of `sendInvitationEmail`. Thus a resend counts at the send,
 * and the after hook gives its refusal to the client.
 */

/** The invitation emails of one organization in one UTC day. The CRM sends the same number of early-access invites in a day. */
export const INVITATION_EMAILS_PER_DAY = 50

/** The count of this request's email: done before the send, or refused at the send. */
const emailOfRequest = defineRequestState<"counted" | "refused" | undefined>(
  () => undefined,
)

/**
 * Counts one email of the organization in the current UTC day, or returns
 * false when the day is full. One upsert counts and checks, so concurrent
 * requests of all backend tasks cannot go above the limit. The day only moves
 * forward: a task with a late clock counts in the newer day.
 */
async function countInvitationEmail(organizationId: string): Promise<boolean> {
  const t = invitationEmailDays
  const newDay = sql`${t.day} < excluded.day`
  const [counted] = await getSystemDb()
    .insert(t)
    .values({
      organizationId,
      day: new Date().toISOString().slice(0, 10),
      emailCount: 1,
    })
    .onConflictDoUpdate({
      target: t.organizationId,
      set: {
        day: sql`greatest(${t.day}, excluded.day)`,
        emailCount: sql`CASE WHEN ${newDay} THEN 1 ELSE ${t.emailCount} + 1 END`,
      },
      setWhere: sql`${newDay} OR ${t.emailCount} < ${INVITATION_EMAILS_PER_DAY}`,
    })
    .returning({ organizationId: t.organizationId })
  if (counted) return true
  log.warn({
    step: "auth.invitation_email_limit",
    message: "An organization is at its daily limit of invitation emails",
    organizationId,
  })
  return false
}

function refusal(): APIError {
  return new APIError("TOO_MANY_REQUESTS", {
    message: `Your organization has reached the limit of ${INVITATION_EMAILS_PER_DAY} invitation emails a day. Try again after midnight UTC.`,
  })
}

/** `beforeCreateInvitation`: counts the email of a new invitation, or refuses the invitation. */
export async function countNewInvitation(
  organizationId: string,
): Promise<void> {
  if (!(await countInvitationEmail(organizationId))) throw refusal()
  await emailOfRequest.set("counted")
}

/** At the send: true when the email can go out. It counts the email of a resend. */
export async function invitationEmailAllowed(
  organizationId: string,
): Promise<boolean> {
  if ((await emailOfRequest.get()) === "counted") return true
  if (await countInvitationEmail(organizationId)) return true
  await emailOfRequest.set("refused")
  return false
}

/** The after hook: refuses the request when its resend was over the limit. */
export async function refuseResendOverLimit(): Promise<void> {
  if ((await emailOfRequest.get()) === "refused") throw refusal()
}
