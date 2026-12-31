import { defineRequestState } from "@better-auth/core/context"
import { APIError } from "better-auth/api"
import { eq, sql } from "drizzle-orm"

import {
  INVITATION_EMAIL_LIMIT_MESSAGE,
  INVITATION_EMAILS_PER_DAY,
} from "../../../../shared/invitation-email-limit.js"
import { getSystemDb } from "../db/client.js"
import { invitations } from "../db/schema/auth.js"
import { invitationEmailDays } from "../db/schema/invitation_email_days.js"
import { log } from "../observability/logger.js"
import { recordAuditEvent } from "./audit-events.js"
import { getAuth } from "./config.js"

/*
 * The daily limit of invitation emails of hosted ctxpipe (CTX-2159). Each
 * email counts, also a resend and an invitation that was canceled later, so
 * the count is of emails and not of `invitations` rows. Self-host has no
 * limit.
 *
 * `sendInvitationEmail` holds the limit for every path: an email that nothing
 * counted before counts there, or it does not go out. Better Auth ignores an
 * error of that function, so the after hook gives the refusal to the client. The
 * refusal at the send also cancels the invitation, which exists by then.
 *
 * Better Auth makes or extends the invitation before it sends. So that a
 * refusal changes nothing, the count comes earlier where a hook exists: in
 * `beforeCreateInvitation` for a new invitation, and in the before hook of the
 * endpoint for a resend. The Better Auth dashboard has its own resend endpoint
 * with no such hook, so it is off on hosted (`config.ts`).
 */

/** The organization and the UTC day whose email this request counted. */
const countedFor = defineRequestState<string | undefined>(() => undefined)
/** True when this request was over the limit. */
const overLimit = defineRequestState(() => false)

function refusal(): APIError {
  return new APIError("TOO_MANY_REQUESTS", {
    message: INVITATION_EMAIL_LIMIT_MESSAGE,
  })
}

/**
 * Counts the email of this request in the current UTC day of the organization,
 * or refuses the request when the day is full. A second call in the request for
 * the same organization and day counts nothing. One upsert counts and checks,
 * so concurrent requests of all backend tasks cannot go above the limit. The
 * day only moves forward: a task with a late clock counts in the newer day.
 */
export async function countInvitationEmail(
  organizationId: string,
): Promise<void> {
  const day = new Date().toISOString().slice(0, 10)
  const key = `${organizationId} ${day}`
  if ((await countedFor.get()) === key) return
  const t = invitationEmailDays
  const newDay = sql`${t.day} < excluded.day`
  const [counted] = await getSystemDb()
    .insert(t)
    .values({
      organizationId,
      day,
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
  if (counted) {
    await countedFor.set(key)
    return
  }
  await overLimit.set(true)
  log.warn({
    step: "auth.invitation_email_limit",
    message: "An organization is at its daily limit of invitation emails",
    organizationId,
  })
  throw refusal()
}

/** At the send: counts the email when nothing counted it, or cancels its invitation and refuses. */
export async function countAtSend(invitation: {
  id: string
  organizationId: string
}): Promise<void> {
  try {
    await countInvitationEmail(invitation.organizationId)
  } catch (error) {
    await getSystemDb()
      .update(invitations)
      .set({ status: "canceled" })
      .where(eq(invitations.id, invitation.id))
    throw error
  }
}

/** The after hook: gives the refusal of an email that the send did not count. */
export async function refuseOverLimit(): Promise<void> {
  if (await overLimit.get()) throw refusal()
}

/**
 * The part of the before hook for an invitation with `resend`. It counts only
 * for a user who may invite to the organization, so nobody else can use up
 * the day of an organization. Better Auth then checks the rest of the request.
 * A resend that it refuses for another reason keeps its count. The result is
 * the organization that Better Auth must use: it reads the session again, and
 * the active organization can be another one by then.
 */
export async function countResentInvitation(ctx: {
  path?: string
  body?: { organizationId?: string; resend?: boolean }
  headers?: Headers
}): Promise<string | undefined> {
  if (ctx.path !== "/organization/invite-member" || !ctx.body?.resend)
    return undefined
  const headers = ctx.headers ?? new Headers()
  // `config.ts` imports this module, so `getAuth` runs only in a request.
  const auth = getAuth()
  const session = await auth.api.getSession({ headers })
  const organizationId =
    ctx.body.organizationId || session?.session.activeOrganizationId
  // Better Auth refuses a request without an organization itself.
  if (!organizationId) return undefined
  try {
    // This throws for a user who is not a member.
    const { success } = await auth.api.hasPermission({
      headers,
      body: { organizationId, permissions: { invitation: ["create"] } },
    })
    if (success) await countInvitationEmail(organizationId)
  } catch (error) {
    // A refusal in a before hook skips the after hook of the audit log.
    if (session)
      await recordAuditEvent({
        action: "invitation.send",
        failed: true,
        actorId: session.user.id,
        organizationId,
      })
    throw error
  }
  return organizationId
}
