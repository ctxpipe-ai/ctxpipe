import type { BetterAuthPlugin, GenericEndpointContext } from "better-auth"
import { createAuthMiddleware, isAPIError } from "better-auth/api"
import { and, eq, sql } from "drizzle-orm"

import { getSystemDb } from "../db/client.js"
import { APP_ROLE_NAME } from "../db/provision-app-role.js"
import { type AUDIT_ACTIONS, auditEvents } from "../db/schema/audit_events.js"
import { invitations, members, passkeys, users } from "../db/schema/auth.js"
import { generateObjectId } from "../lib/id.js"
import { sqlState } from "../observability/dbTrace.js"
import { log } from "../observability/logger.js"
import { getAuth } from "./config.js"

/*
 * The writer of the audit log (`audit_events`, ADR-084). An event holds ids
 * and fixed values only: never a name, an email, a key, a token or a request.
 * It uses the system database: a sign-in has no organization, and the
 * retention job deletes the expired events of all organizations.
 */

type AuditAction = (typeof AUDIT_ACTIONS)[number]

type AuditEvent = {
  action: AuditAction
  failed: boolean
  actorId: string
  /**
   * A failed event keeps it only when the actor is a member, so nobody can
   * write into the log of another organization.
   */
  organizationId?: string
  targetId?: string
  role?: string
}

/** Adds one event. A failure is logged and does not fail the action. */
export async function recordAuditEvent(event: AuditEvent): Promise<void> {
  try {
    const db = getSystemDb()
    let organizationId = event.organizationId
    if (event.failed && organizationId) {
      const [member] = await db
        .select({ organizationId: members.organizationId })
        .from(members)
        .where(
          and(
            eq(members.organizationId, organizationId),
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
      sqlState: sqlState(error),
    })
  }
}

/**
 * Deletes the events that are older than the retention period. The DELETE has
 * no condition: the policy of the table limits it to the expired events of all
 * organizations. A condition would need a policy that lets the app role read
 * them. The role makes the policy apply also when the process connects as
 * the owner of the table, which has no policy.
 */
export async function deleteExpiredAuditEvents(): Promise<void> {
  try {
    await getSystemDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL ROLE ${sql.identifier(APP_ROLE_NAME)}`)
      await tx.delete(auditEvents)
    })
  } catch (error) {
    log.error({
      step: "audit.retention",
      message: "Audit log: deleting the expired events failed",
      sqlState: sqlState(error),
    })
  }
}

const ORGANIZATION_ACTIONS: Record<string, AuditAction> = {
  "/organization/create": "organization.create",
  "/organization/delete": "organization.delete",
  "/organization/invite-member": "invitation.send",
  "/organization/accept-invitation": "invitation.accept",
  "/organization/reject-invitation": "invitation.reject",
  "/organization/cancel-invitation": "invitation.cancel",
  "/organization/remove-member": "member.remove",
  "/organization/leave": "member.leave",
  "/organization/update-member-role": "member.set_role",
}

/** Better Auth uses the active organization when these requests name none. */
const ACTIVE_ORGANIZATION_ACTIONS = new Set<AuditAction>([
  "invitation.send",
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

/** The organization of a refused request, as Better Auth reads it. */
async function requestedOrganizationId(
  ctx: AfterContext,
  action: AuditAction,
  activeOrganizationId: unknown,
): Promise<string | undefined> {
  const body = fields(ctx.body)
  const invitationId = text(body.invitationId)
  // These requests name the invitation. Better Auth ignores another field.
  if (action.startsWith("invitation.") && action !== "invitation.send") {
    if (!invitationId) return undefined
    const [invitation] = await getSystemDb()
      .select({ organizationId: invitations.organizationId })
      .from(invitations)
      .where(eq(invitations.id, invitationId))
      .limit(1)
    return invitation?.organizationId
  }
  // A create has no organization yet. Better Auth ignores the field.
  if (action === "organization.create") return undefined
  return (
    text(body.organizationId) ||
    (ACTIVE_ORGANIZATION_ACTIONS.has(action)
      ? text(activeOrganizationId)
      : undefined)
  )
}

/**
 * The caller of each organization action, by call context. A before hook reads
 * it, because the caller can sign out before the action ends.
 */
const callers = new WeakMap<
  object,
  { userId: string; activeOrganizationId: unknown }
>()

/** The session of a request, also of one with a bearer token. */
function sessionOf(ctx: GenericEndpointContext) {
  // `config.ts` imports this module, so `getAuth` runs only in a request.
  return getAuth().api.getSession({
    headers: ctx.headers ?? new Headers(),
    query: { disableCookieCache: true, disableRefresh: true },
  })
}

async function noteCaller(ctx: GenericEndpointContext): Promise<void> {
  const session = await sessionOf(ctx)
  if (session)
    callers.set(ctx.context, {
      userId: session.user.id,
      activeOrganizationId: session.session.activeOrganizationId,
    })
}

async function recordOrganizationAction(
  ctx: AfterContext,
  action: AuditAction,
): Promise<void> {
  const caller = callers.get(ctx.context)
  if (!caller) return
  const actorId = caller.userId
  const { returned } = ctx.context
  if (returned instanceof Error) {
    await recordAuditEvent({
      action,
      failed: true,
      actorId,
      organizationId: await requestedOrganizationId(
        ctx,
        action,
        caller.activeOrganizationId,
      ),
    })
    return
  }
  // An answer is the organization, the invitation or the member, or an object
  // that holds the invitation or the member under its name. The answer to a
  // delete is the deleted organization, with its id.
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
      : action.startsWith("organization.")
        ? text(changed.id)
        : undefined,
    role: text(changed.role),
  })
}

/**
 * The user of each sign-in that waits for the second factor, by call context.
 * A before hook reads it, because Better Auth deletes the challenge after too
 * many wrong codes. With a session, Better Auth checks the code of its user, and
 * not of the challenge, so there is no entry.
 */
const secondFactorUsers = new WeakMap<object, string>()

async function noteSecondFactorUser(
  ctx: GenericEndpointContext,
): Promise<void> {
  const challenge = await ctx.getSignedCookie(
    ctx.context.createAuthCookie("two_factor").name,
    ctx.context.secret,
  )
  // Other signed cookies name other values of the same table, so check that
  // this is a two-factor challenge and that its value is a user.
  if (!challenge || !challenge.startsWith("2fa-")) return
  const { internalAdapter } = ctx.context
  const pending = await internalAdapter.findVerificationValue(challenge)
  if (!pending || pending.expiresAt <= new Date()) return
  if (await sessionOf(ctx)) return
  const user = await internalAdapter.findUserById(pending.value)
  if (user) secondFactorUsers.set(ctx.context, user.id)
}

/** Records a sign-in that ctxpipe or Better Auth refused for a known user. */
export function recordRefusedSignIn(actorId: string): Promise<void> {
  return recordAuditEvent({ action: "sign_in", failed: true, actorId })
}

/** Records a refused password for an account that exists. */
async function recordRefusedPassword(email: string): Promise<void> {
  const [user] = await getSystemDb()
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email.toLowerCase()))
    .limit(1)
  if (user) await recordRefusedSignIn(user.id)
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
  // The ban hooks record the refusal of a banned user, for each method.
  if (isAPIError(returned) && returned.body?.code === "BANNED_USER") return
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
    const userId = secondFactorUsers.get(ctx.context)
    if (userId) await recordRefusedSignIn(userId)
  } else if (ctx.path === "/passkey/verify-authentication") {
    const credentialId = text(fields(fields(ctx.body).response).id)
    if (!credentialId) return
    const [passkey] = await getSystemDb()
      .select({ userId: passkeys.userId })
      .from(passkeys)
      .where(eq(passkeys.credentialID, credentialId))
      .limit(1)
    if (passkey) await recordRefusedSignIn(passkey.userId)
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
  session: { id: string; userId: string },
  context: GenericEndpointContext | null,
): void {
  if (context && context.context.session?.user.id !== session.userId)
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
      before: [
        {
          matcher: (context) =>
            Boolean(context.path?.startsWith("/two-factor/verify-")),
          handler: createAuthMiddleware(async (ctx) => {
            try {
              await noteSecondFactorUser(ctx)
            } catch {
              // The event is missing; the sign-in goes on.
            }
          }),
        },
        {
          matcher: (context) =>
            Boolean(context.path && context.path in ORGANIZATION_ACTIONS),
          handler: createAuthMiddleware(async (ctx) => {
            try {
              await noteCaller(ctx)
            } catch (error) {
              // The event is missing; the action goes on.
              log.error({
                step: "audit.record",
                message: "Audit log: reading the caller of an action failed",
                sqlState: sqlState(error),
              })
            }
          }),
        },
      ],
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
