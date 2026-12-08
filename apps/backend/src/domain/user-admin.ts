import { and, eq, inArray } from "drizzle-orm"

import { banUser, orgApiKeysMadeBy } from "../auth/ban.js"
import { type Db, getSystemDb, withOrgDbContext } from "../db/client.js"
import {
  apikeys,
  deviceCodes,
  invitations,
  members,
  organizations,
  users,
} from "../db/schema/auth.js"
import { organizationDeletions } from "../db/schema/organization_deletions.js"
import { orgMemberPreferences } from "../db/schema/workspaces.js"
import { AdminRefusal, hasOwnerRole } from "./organization-admin.js"

/*
 * The delete of a user by an operator job (`admin.delete-user` in
 * `openworkflow/workflows/admin.ts`). An organization with other members
 * stays, and it always keeps an owner.
 */

/** The organizations of a user, as a delete of the user treats them. */
type UserDeletionPlan = {
  /** Each organization where the user is the only member: it is deleted. */
  soleMemberOrganizationIds: string[]
  /** Each organization with other members: it stays. */
  sharedOrganizationIds: string[]
}

/**
 * The organizations of the user. The function locks the organization rows,
 * and then their member rows. A new member locks the organization row too
 * (`refuse_member_of_deleted_organization`), so the plan cannot miss one. A
 * change of a role or a removal locks the member rows (`withLockedMember`),
 * so no other owner can go while the plan holds. It refuses the only owner
 * of a shared organization.
 */
async function lockUserDeletionPlan(
  db: Db,
  userId: string,
): Promise<UserDeletionPlan> {
  const organizationIds = (
    await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(
        inArray(
          organizations.id,
          db
            .select({ id: members.organizationId })
            .from(members)
            .where(eq(members.userId, userId)),
        ),
      )
      .for("update")
  ).map((row) => row.id)
  const rows =
    organizationIds.length > 0
      ? await db
          .select({
            organizationId: members.organizationId,
            userId: members.userId,
            role: members.role,
          })
          .from(members)
          .where(inArray(members.organizationId, organizationIds))
          .for("update")
      : []
  const plan: UserDeletionPlan = {
    soleMemberOrganizationIds: [],
    sharedOrganizationIds: [],
  }
  for (const organizationId of organizationIds) {
    const ofOrganization = rows.filter(
      (row) => row.organizationId === organizationId,
    )
    const others = ofOrganization.filter((row) => row.userId !== userId)
    if (others.length === 0) {
      plan.soleMemberOrganizationIds.push(organizationId)
      continue
    }
    const isOwner = ofOrganization.some(
      (row) => row.userId === userId && hasOwnerRole(row.role),
    )
    if (isOwner && !others.some((row) => hasOwnerRole(row.role)))
      throw new AdminRefusal(
        `User ${userId} is the only owner of organization ${organizationId}`,
      )
    plan.sharedOrganizationIds.push(organizationId)
  }
  return plan
}

/**
 * The first part of a delete of the user. One transaction does these steps:
 *
 * 1. It makes the plan. It refuses the only owner of a shared organization,
 *    and then it changes nothing.
 * 2. It bans the user. The ban ends each session and credential of the user,
 *    and the user cannot get a new one.
 * 3. It marks each organization where the user is the only member
 *    (`organization_deletions`). Then nobody can join such an organization.
 *
 * It returns these organizations. Null: no such user.
 */
export async function fenceUserDeletion(
  userId: string,
): Promise<string[] | null> {
  return getSystemDb().transaction(async (tx) => {
    const [user] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, userId))
      .for("update")
    if (!user) return null
    const plan = await lockUserDeletionPlan(tx, userId)
    await banUser(
      { userId, reason: "The user is being deleted", expiresAt: null },
      tx,
    )
    if (plan.soleMemberOrganizationIds.length > 0)
      await tx
        .insert(organizationDeletions)
        .values(
          plan.soleMemberOrganizationIds.map((organizationId) => ({
            organizationId,
          })),
        )
        .onConflictDoNothing()
    return plan.soleMemberOrganizationIds
  })
}

/**
 * The last part of a delete of the user, after the delete of each
 * organization where the user was the only member.
 *
 * 1. It deletes the workspace preferences of the user in each organization
 *    of the user. These are tenant rows, so they are not in the transaction
 *    of the user row. The ban of the fence stops the user from joining an
 *    organization, so a run after a crash finds the same organizations or
 *    fewer.
 * 2. In one transaction that locks the user row, it deletes the rows that no
 *    foreign key holds: the personal API keys, the organization API keys that
 *    the user made, the device logins, and the pending invitations to the
 *    email of the user. Then it deletes the user row. Its foreign keys delete
 *    the sessions, the accounts, the memberships, the passkeys and the OAuth
 *    tokens.
 *
 * Each part can run again after a crash. A refusal of the second part keeps
 * the user, banned and with no workspace preferences.
 */
export async function deleteUser(userId: string): Promise<void> {
  const memberships = await getSystemDb()
    .select({ organizationId: members.organizationId })
    .from(members)
    .where(eq(members.userId, userId))
  for (const { organizationId } of memberships)
    await withOrgDbContext(organizationId, (db) =>
      db
        .delete(orgMemberPreferences)
        .where(
          and(
            eq(orgMemberPreferences.orgId, organizationId),
            eq(orgMemberPreferences.userId, userId),
          ),
        ),
    )
  await getSystemDb().transaction(async (tx) => {
    const [user] = await tx
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, userId))
      .for("update")
    if (!user) return
    // A member can leave a shared organization during the delete. The user
    // must not leave an organization with no member or with no owner.
    const { soleMemberOrganizationIds } = await lockUserDeletionPlan(tx, userId)
    if (soleMemberOrganizationIds.length > 0)
      throw new AdminRefusal(
        `User ${userId} is now the only member of organization ${soleMemberOrganizationIds[0]}`,
      )
    // Deleted, not disabled: with no maker row, a key that a late update
    // enabled again would count as a key with no known maker.
    await tx
      .delete(apikeys)
      .where(inArray(apikeys.id, orgApiKeysMadeBy(tx, userId)))
    await tx
      .delete(apikeys)
      .where(
        and(eq(apikeys.referenceId, userId), eq(apikeys.configId, "default")),
      )
    await tx.delete(deviceCodes).where(eq(deviceCodes.userId, userId))
    await tx
      .delete(invitations)
      .where(
        and(
          eq(invitations.email, user.email),
          eq(invitations.status, "pending"),
        ),
      )
    await tx.delete(users).where(eq(users.id, userId))
  })
}
