import { defineRequestState } from "@better-auth/core/context"
import { APIError } from "better-auth/api"
import { sql } from "drizzle-orm"

import {
  INVITATION_EMAIL_LIMIT_MESSAGE,
  INVITATION_EMAILS_PER_DAY,
} from "../../../../shared/invitation-email-limit.js"
import { getSystemDb } from "../db/client.js"
import { invitationEmailDays } from "../db/schema/invitation_email_days.js"
import { log } from "../observability/logger.js"
import { getAuth } from "./config.js"

/*
 * The daily limit of invitation emails of hosted ctxpipe (CTX-2159). Each
 * email counts, also a resend and an invitation that was canceled later, so
 * the count is of emails and not of `invitations` rows. Self-host has no
 * limit.
 *
 * A new invitation counts in `beforeCreateInvitation`, after all checks of
 * Better Auth. Better Auth has no such hook for a resend: it extends the
 * invitation and sends the email. Thus a resend counts in the before hook of
 * the endpoint, and a refused resend changes nothing.
 */

/** True when the before hook counted the email of this request. */
const countedAsResend = defineRequestState(() => false)

/**
 * Counts one email of the organization in the current UTC day, or refuses the
 * request when the day is full. One upsert counts and checks, so concurrent
 * requests of all backend tasks cannot go above the limit. The day only moves
 * forward: a task with a late clock counts in the newer day.
 */
async function countInvitationEmail(organizationId: string): Promise<void> {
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
  if (counted) return
  log.warn({
    step: "auth.invitation_email_limit",
    message: "An organization is at its daily limit of invitation emails",
    organizationId,
  })
  throw new APIError("TOO_MANY_REQUESTS", {
    message: INVITATION_EMAIL_LIMIT_MESSAGE,
  })
}

/** `beforeCreateInvitation`: counts the email of a new invitation. */
export async function countNewInvitation(
  organizationId: string,
): Promise<void> {
  if (await countedAsResend.get()) return
  await countInvitationEmail(organizationId)
}

/**
 * The part of the before hook for an invitation with `resend`. It counts only
 * for a user who may invite to the organization, so nobody else can use up
 * the day of an organization. Better Auth then checks the rest of the request.
 * A resend that it refuses for another reason keeps its count.
 */
export async function countResentInvitation(ctx: {
  path?: string
  body?: { organizationId?: string; resend?: boolean }
  headers?: Headers
}): Promise<void> {
  if (ctx.path !== "/organization/invite-member" || !ctx.body?.resend) return
  const { organizationId } = ctx.body
  // Better Auth then uses the active organization of the session. It reads the
  // session again, and the organization can be another one by then.
  if (!organizationId)
    throw new APIError("BAD_REQUEST", {
      message: "A resend of an invitation needs the organizationId.",
    })
  const { success } = await getAuth().api.hasPermission({
    headers: ctx.headers ?? new Headers(),
    body: { organizationId, permissions: { invitation: ["create"] } },
  })
  if (!success) return
  await countInvitationEmail(organizationId)
  await countedAsResend.set(true)
}
