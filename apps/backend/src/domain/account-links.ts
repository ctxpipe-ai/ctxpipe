import { eq, inArray, or, type SQLWrapper, sql } from "drizzle-orm"

import { getSystemDb } from "../db/client.js"
import { accountLinks } from "../db/schema/account_links.js"
import { users } from "../db/schema/auth.js"
import { AdminRefusal } from "./organization-admin.js"

/*
 * The account links of one person (ADR-074 decision 8): an operator links
 * the separate verified logins of one human. A group is one primary account
 * and its secondary accounts, 2 to 10 accounts. A link changes no sign-in,
 * email verification, access, membership, permission, bill or
 * classification. The app never links accounts by itself.
 */

/**
 * Link `userId` to the group of `primaryUserId`, or unlink it, in one
 * transaction. A rule that the change breaks throws an {@link AdminRefusal}
 * and changes nothing.
 *
 * The transaction locks both user rows in id order before it reads the
 * links. Each change of a group locks its primary and the secondary, and
 * every check reads only the links of these two accounts. Thus two changes
 * that can break a rule together (a nested link, a second group of one
 * account, or more than 10 accounts) share a locked user row and run one
 * after the other. The delete of a user locks its row too, so a link to a
 * deleted user cannot commit.
 */
export async function changeAccountLink(input: {
  operation: "link" | "unlink"
  primaryUserId: string
  userId: string
}): Promise<void> {
  const { operation, primaryUserId, userId } = input
  if (userId === primaryUserId)
    throw new AdminRefusal("An account cannot link to itself")
  const ids = [primaryUserId, userId]
  await getSystemDb().transaction(async (tx) => {
    const found = await tx
      .select({ id: users.id, emailVerified: users.emailVerified })
      .from(users)
      .where(inArray(users.id, ids))
      .orderBy(users.id)
      .for("no key update")
    for (const id of ids)
      if (!found.some((user) => user.id === id))
        throw new AdminRefusal(`User ${id} not found`)
    const links = await tx
      .select()
      .from(accountLinks)
      .where(
        or(
          inArray(accountLinks.userId, ids),
          inArray(accountLinks.primaryUserId, ids),
        ),
      )
    const linkOf = (id: string) => links.find((link) => link.userId === id)
    const current = linkOf(userId)

    if (operation === "unlink") {
      // Also for an account that is not verified now: an unlink only
      // separates accounts.
      if (current?.primaryUserId !== primaryUserId)
        throw new AdminRefusal(
          `User ${userId} is not linked to ${primaryUserId}`,
        )
      await tx.delete(accountLinks).where(eq(accountLinks.userId, userId))
      return
    }

    if (found.some((user) => !user.emailVerified))
      throw new AdminRefusal("Only accounts with a verified email can link")
    if (current)
      throw new AdminRefusal(
        `User ${userId} is already linked to ${current.primaryUserId}`,
      )
    const primaryLink = linkOf(primaryUserId)
    if (primaryLink)
      throw new AdminRefusal(
        `User ${primaryUserId} is linked to ${primaryLink.primaryUserId}: use the primary account of the group`,
      )
    if (links.some((link) => link.primaryUserId === userId))
      throw new AdminRefusal(
        `User ${userId} is the primary account of a group: unlink its accounts first`,
      )
    const secondaries = links.filter(
      (link) => link.primaryUserId === primaryUserId,
    ).length
    if (secondaries + 2 > 10)
      throw new AdminRefusal("A group has at most 10 accounts")
    await tx.insert(accountLinks).values({ userId, primaryUserId })
  })
}

/**
 * SQL of the account group of the user `userId` (a column with its table
 * name) as the CRM gets it: the
 * primary account first, then the other accounts in byte order, with the
 * user. Null when the user is in no group. A group always has 2 accounts or
 * more, because a group with no secondary has no row.
 */
export function accountGroupSql(userId: SQLWrapper) {
  return sql<string[] | null>`(
    select array[g.primary_user_id] || array(
      select m.user_id from public.account_links m
      where m.primary_user_id = g.primary_user_id
      order by m.user_id collate "C")
    from (
      select l.primary_user_id from public.account_links l where l.user_id = ${userId}
      union all
      select ${userId} where exists (
        select 1 from public.account_links l where l.primary_user_id = ${userId})
    ) g)`
}
