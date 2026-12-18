import { APIError } from "better-auth/api"
import { eq } from "drizzle-orm"

import { deploymentEnvironment } from "../../../../shared/deployment-environment.js"
import { getSystemDb } from "../db/client.js"
import { users } from "../db/schema/auth.js"

/** The error code of an address change in the Better Auth dashboard. */
export const DASH_EMAIL_CHANGE_REFUSED = "EMAIL_CHANGE_NOT_SUPPORTED"

/*
 * On hosted production, the dashboard of Better Auth's infra plugin cannot
 * change the address of a user (CTX-2187). Nothing proves a new address that
 * it writes: the dashboard keeps `emailVerified`, and a password reset link,
 * which is bound to the user, verifies whatever address the user has. The
 * dashboard has two paths that can write an address: `/dash/update-user`,
 * which runs the database hooks, and the raw `update` of
 * `/dash/execute-adapter`, which runs none. The first refuses a write whose
 * address is not the stored address of its user; the second refuses each
 * write of `email` to a user. The unchanged address, the verification and
 * each other field stay editable, and so does each other dashboard write.
 * The check does not depend on the CRM settings.
 */

function refuse(): never {
  throw new APIError("BAD_REQUEST", {
    code: DASH_EMAIL_CHANGE_REFUSED,
    message:
      "The dashboard cannot change the address of a user. Keep the current address; the other fields can change.",
  })
}

/** True when `email` is the stored address, without regard to case. */
function sameAddress(stored: string | undefined, email: unknown): boolean {
  return (
    typeof email === "string" &&
    stored?.toLowerCase() === email.trim().toLowerCase()
  )
}

/**
 * Part of `databaseHooks.user.update.before`, for `/dash/update-user`. The
 * target is the user of the dashboard's verified token (`payload.userId`),
 * which the endpoint updates, not the operator. Without a target user, it
 * refuses.
 */
export async function refuseDashAddressChange(
  data: Partial<{ email: string; emailVerified: boolean; name: string }>,
  context: { path?: string; context?: object } | null,
): Promise<void> {
  if (
    deploymentEnvironment(process.env) !== "production" ||
    context?.path !== "/dash/update-user" ||
    data.email === undefined
  )
    return
  const target =
    context.context && "payload" in context.context
      ? (context.context.payload as { userId?: unknown } | undefined)?.userId
      : undefined
  const [stored] =
    typeof target === "string"
      ? await getSystemDb()
          .select({ email: users.email })
          .from(users)
          .where(eq(users.id, target))
      : []
  if (!sameAddress(stored?.email, data.email)) refuse()
}

/**
 * Part of `hooks.before`, for the raw `update` of `/dash/execute-adapter` on
 * the user model: it refuses the write when it has `email`. The hook runs
 * before the endpoint checks the dashboard's token, so it reads no user: an
 * answer that depends on the stored address would tell a caller without a
 * token which addresses have an account. The endpoint checks the body after
 * this hook.
 */
export function refuseDashAdapterAddressChange(ctx: {
  path?: string
  body?: unknown
}): void {
  if (
    deploymentEnvironment(process.env) !== "production" ||
    ctx.path !== "/dash/execute-adapter"
  )
    return
  const body = ctx.body as
    | { action?: unknown; model?: unknown; update?: unknown }
    | undefined
  if (
    body?.action === "update" &&
    (body.model === "user" || body.model === "users") &&
    typeof body.update === "object" &&
    body.update !== null &&
    "email" in body.update
  )
    refuse()
}
