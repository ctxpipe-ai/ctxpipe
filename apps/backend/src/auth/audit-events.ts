import type { BetterAuthPlugin, GenericEndpointContext } from "better-auth"
import { createAuthMiddleware, getSessionFromCtx } from "better-auth/api"
import { and, eq } from "drizzle-orm"

import { getSystemDb } from "../db/client.js"
import { auditEventExpired, auditEvents } from "../db/schema/audit_events.js"
import { members, users } from "../db/schema/auth.js"
import { generateObjectId } from "../lib/id.js"
import { sqlState } from "../observability/dbTrace.js"
import { log } from "../observability/logger.js"

/*
 * The writer of the audit log (`audit_events`, ADR-084). An event holds ids
 * and fixed values only: never a name, an email, a key, a token or a request.
 */

type AuditEvent = {
  action: string
  failed: boolean
  actorId: string
  /** An organization that Better Auth or our own query checked. */
  organizationId?: string
  /**
   * The organization that a refused request names. The event keeps it only
   * when the actor is a member, so nobody can write into the log of another
   * organization.
   */
  requestedOrganizationId?: string
  targetId?: string
  role?: string
}

/** Adds one event. A failure is logged and does not fail the action. */
export async function recordAuditEvent(event: AuditEvent): Promise<void> {
  try {
    const db = getSystemDb()
    let organizationId = event.organizationId
    if (!organizationId && event.requestedOrganizationId) {
      const [member] = await db
        .select({ organizationId: members.organizationId })
        .from(members)
        .where(
          and(
            eq(members.organizationId, event.requestedOrganizationId),
            eq(members.userId, event.actorId),
          ),
        )
        .limit(1)
      organizationId = member?.organizationId
    }
    await db.insert(auditEvents).values({
      id: generateObjectId("aud"),
      action: event.action,
      outcome: event.failed ? "failure" : "success",
      actorId: event.actorId,
      organizationId,
      targetId: event.targetId,
      role: event.role,
    })
  } catch (error) {
    log.error({
      step: "audit.record",
      message: "Audit log: recording an event failed",
      action: event.action,
      userId: event.actorId,
      sqlState: sqlState(error),
    })
  }
}

/** Deletes the events that are older than the retention period. */
export async function deleteExpiredAuditEvents(): Promise<void> {
  try {
    await getSystemDb().delete(auditEvents).where(auditEventExpired)
  } catch (error) {
    log.error({
      step: "audit.retention",
      message: "Audit log: deleting the expired events failed",
      sqlState: sqlState(error),
    })
  }
}

const ORGANIZATION_ACTIONS: Record<string, string> = {
  "/organization/create": "organization.create",
  "/organization/delete": "organization.delete",
  "/organization/invite-member": "invitation.create",
  "/organization/accept-invitation": "invitation.accept",
  "/organization/reject-invitation": "invitation.reject",
  "/organization/cancel-invitation": "invitation.cancel",
  "/organization/remove-member": "member.remove",
  "/organization/leave": "member.leave",
  "/organization/update-member-role": "member.set_role",
}

/** Better Auth uses the active organization when these requests name none. */
const ACTIVE_ORGANIZATION_ACTIONS = new Set([
  "invitation.create",
  "member.remove",
  "member.set_role",
])

type Fields = Record<string, unknown>
const fields = (value: unknown): Fields =>
  value && typeof value === "object" ? (value as Fields) : {}
const text = (value: unknown) => (typeof value === "string" ? value : undefined)

/** The call context of an after hook: `returned` is the answer or the error. */
type AfterContext = GenericEndpointContext & {
  context: { returned?: unknown }
}

async function recordOrganizationAction(
  ctx: AfterContext,
  action: string,
): Promise<void> {
  // The session of an endpoint's own middleware does not reach this hook.
  const session = await getSessionFromCtx(ctx)
  if (!session) return
  const actorId = session.user.id
  const { returned } = ctx.context
  if (returned instanceof Error) {
    await recordAuditEvent({
      action,
      failed: true,
      actorId,
      requestedOrganizationId:
        text(fields(ctx.body).organizationId) ??
        (ACTIVE_ORGANIZATION_ACTIONS.has(action)
          ? text(session.session.activeOrganizationId)
          : undefined),
    })
    return
  }
  // An answer is the organization, the invitation or the member, or an object
  // that holds the invitation or the member under its name.
  const answer = fields(returned)
  const changed = fields(answer.invitation ?? answer.member ?? answer)
  await recordAuditEvent({
    action,
    failed: false,
    actorId,
    organizationId: action.startsWith("organization.")
      ? text(changed.id)
      : text(changed.organizationId),
    targetId: action.startsWith("member.")
      ? text(changed.userId)
      : text(changed.id),
    role: text(changed.role),
  })
}

/** The user of a sign-in that waits for the second factor. */
async function secondFactorUserId(
  ctx: GenericEndpointContext,
): Promise<string | undefined> {
  const challenge = await ctx.getSignedCookie(
    ctx.context.createAuthCookie("two_factor").name,
    ctx.context.secret,
  )
  if (!challenge) return undefined
  const pending =
    await ctx.context.internalAdapter.findVerificationValue(challenge)
  return pending?.value
}

/** Records a refused password for an account that exists. */
async function recordRefusedPassword(email: string): Promise<void> {
  const [user] = await getSystemDb()
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email.toLowerCase()))
    .limit(1)
  if (user)
    await recordAuditEvent({
      action: "sign_in",
      failed: true,
      actorId: user.id,
    })
}

async function recordSignIn(ctx: AfterContext): Promise<void> {
  const { newSession, returned } = ctx.context
  if (newSession) {
    if (createdSessions.get(ctx.context) === newSession.session.id)
      await recordAuditEvent({
        action: "sign_in",
        failed: false,
        actorId: newSession.user.id,
      })
    return
  }
  if (!(returned instanceof Error)) return
  if (ctx.path === "/sign-in/email") {
    const email = text(fields(ctx.body).email)
    // Not awaited: the time of the answer must not show if the account exists.
    if (email)
      void recordRefusedPassword(email).catch((error: unknown) =>
        log.error({
          step: "audit.record",
          message: "Audit log: recording a refused sign-in failed",
          sqlState: sqlState(error),
        }),
      )
  } else if (ctx.path?.startsWith("/two-factor/verify-")) {
    const userId = await secondFactorUserId(ctx)
    if (userId)
      await recordAuditEvent({
        action: "sign_in",
        failed: true,
        actorId: userId,
      })
  }
}

/**
 * The session that a sign-in made in each Better Auth call. `newSession`
 * alone does not show a sign-in: Better Auth also sets it when it extends a
 * session. The key is the call context, so the entry goes away with the call.
 */
const createdSessions = new WeakMap<object, string>()

/**
 * For Better Auth `databaseHooks.session.create.after`. A session that a
 * signed-in user gets is no sign-in: a new password, for example, replaces
 * the session.
 */
export function noteCreatedSession(
  session: { id: string },
  context: GenericEndpointContext | null,
): void {
  if (context && !context.context.session)
    createdSessions.set(context.context, session.id)
}

/**
 * Better Auth hooks that write the audit log. Put this plugin after
 * `twoFactor()`: that plugin takes the session of a password away until the
 * second factor is correct, and only then the user is signed in.
 */
export function auditEventHooks(): BetterAuthPlugin {
  return {
    id: "audit-events",
    hooks: {
      after: [
        {
          matcher: () => true,
          handler: createAuthMiddleware(async (ctx) => {
            // An observer error must not fail the action.
            try {
              const action = ORGANIZATION_ACTIONS[ctx.path]
              if (action) await recordOrganizationAction(ctx, action)
              else await recordSignIn(ctx)
            } catch (error) {
              log.error({
                step: "audit.record",
                message: "Audit log: reading an action failed",
                error: error instanceof Error ? error.name : "unknown",
              })
            }
          }),
        },
      ],
    },
  }
}
