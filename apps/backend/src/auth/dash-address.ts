import { and, eq, like } from "drizzle-orm"

import { getSystemDb } from "../db/client.js"
import { users, verifications } from "../db/schema/auth.js"

/**
 * Part of `databaseHooks.user.update.before` on hosted production (CTX-2187).
 * The dashboard of Better Auth's infra plugin (`/dash/update-user`) writes an
 * address and keeps `emailVerified` as its form sends it, so a new address
 * would stay verified although nobody proved it. The CRM then mails it. When
 * this path writes an address that is not the target user's address now, the
 * write also takes the verification away. The owner verifies again through the
 * link that a sign-in sends. The target is the user of the dashboard's
 * verified token (`payload.userId`), which the endpoint updates, not the
 * operator. Without a target user, it fails closed. An explicit verification
 * of the unchanged address stays. Each other path and field is not changed.
 *
 * A password reset link is bound to the user, not to the address, and a reset
 * verifies the address (`onPasswordReset`). So a change of the address also
 * deletes the target user's open reset links: a link that went to the old
 * address can then neither set a password nor verify the new one. This
 * deployment keeps them in Postgres, as it has no secondary storage.
 */
export async function unverifyChangedDashAddress(
  data: Partial<{ email: string; emailVerified: boolean; name: string }>,
  context: { path?: string; context?: object } | null,
): Promise<{ data: { emailVerified: false } } | undefined> {
  if (context?.path !== "/dash/update-user" || typeof data.email !== "string")
    return undefined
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
  if (stored?.email.toLowerCase() === data.email.trim().toLowerCase())
    return undefined
  if (typeof target === "string")
    await getSystemDb()
      .delete(verifications)
      .where(
        and(
          like(verifications.identifier, "reset-password:%"),
          eq(verifications.value, target),
        ),
      )
  return { data: { emailVerified: false } }
}
