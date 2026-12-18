import { APIError } from "better-auth/api"
import { eq } from "drizzle-orm"

import { getSystemDb } from "../db/client.js"
import { users } from "../db/schema/auth.js"

/** The error code of an address change in the Better Auth dashboard. */
export const DASH_EMAIL_CHANGE_REFUSED = "EMAIL_CHANGE_NOT_SUPPORTED"

/**
 * Part of `databaseHooks.user.update.before` on hosted production (CTX-2187).
 * The dashboard of Better Auth's infra plugin (`/dash/update-user`) can write
 * a new address, and nothing proves the new address: the dashboard keeps
 * `emailVerified`, and a password reset link, which is bound to the user,
 * verifies whatever address the user has. Hosted ctxpipe has no flow that
 * verifies a new address yet, so this path cannot change an address: it
 * refuses a write whose address is not the target user's address. The target
 * is the user of the dashboard's verified token (`payload.userId`), which the
 * endpoint updates, not the operator. Without a target user, it refuses. The
 * unchanged address, its verification and each other field stay editable.
 */
export async function refuseDashAddressChange(
  data: Partial<{ email: string; emailVerified: boolean; name: string }>,
  context: { path?: string; context?: object } | null,
): Promise<void> {
  if (context?.path !== "/dash/update-user" || typeof data.email !== "string")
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
  if (stored?.email.toLowerCase() === data.email.trim().toLowerCase()) return
  throw new APIError("BAD_REQUEST", {
    code: DASH_EMAIL_CHANGE_REFUSED,
    message:
      "The address of a user cannot change here: no flow verifies a new address yet. Keep the current address; the other fields can change.",
  })
}
