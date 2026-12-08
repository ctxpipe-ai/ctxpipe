import { getOrgAdapter } from "better-auth/plugins"
import { and, eq, inArray, ne } from "drizzle-orm"

import {
  banUser,
  disableOrgApiKeysMadeBy,
  disableUnattributedOrgApiKeys,
} from "../auth/ban.js"
import { getAuth } from "../auth/config.js"
import { type Db, getSystemDb, withOrgDbContext } from "../db/client.js"
import {
  apikeys,
  deviceCodes,
  invitations,
  members,
  organizations,
  sessions,
  users,
} from "../db/schema/auth.js"
import { orgMemberPreferences } from "../db/schema/workspaces.js"
import { purgeOrgDataBeforeAuthDelete } from "./repositoryDeletion.js"

/*
 * Operator changes to an organization or a user, run by the worker
 * (`openworkflow/workflows/admin.ts`). There is no acting member, so the
 * rules that protect the organization stay: it always keeps an owner.
 */

/** A rule of an operator job refused the change. A retry gives the same answer. */
export class AdminRefusal extends Error {}

/** The role list holds `owner`, the plugin's `creatorRole`. */
const hasOwnerRole = (role: string) =>
  role
    .split(",")
    .map((value) => value.trim())
    .includes("owner")

/**
 * In one transaction that locks the members of the organization: the member,
 * and the number of owners. Two jobs on one organization thus cannot both
 * take away its last owner.
 */
async function withLockedMember<T>(
  organizationId: string,
  memberId: string,
  change: (
    tx: Db,
    member: { userId: string; role: string; owners: number },
  ) => Promise<T>,
): Promise<T> {
  return getSystemDb().transaction(async (tx) => {
    const rows = await tx
      .select({ id: members.id, userId: members.userId, role: members.role })
      .from(members)
      .where(eq(members.organizationId, organizationId))
      .for("update")
    const member = rows.find((row) => row.id === memberId)
    if (!member)
      throw new AdminRefusal(
        `Member ${memberId} is not in organization ${organizationId}`,
      )
    const owners = rows.filter((row) => hasOwnerRole(row.role)).length
    return change(tx, { ...member, owners })
  })
}

export async function removeMember(input: {
  organizationId: string
  memberId: string
  disableUnattributedOrgApiKeys?: boolean
}): Promise<{
  userId: string
  disabledOrgApiKeys: number
  disabledUnattributedOrgApiKeys: number
}> {
  return withLockedMember(
    input.organizationId,
    input.memberId,
    async (tx, member) => {
      if (hasOwnerRole(member.role) && member.owners <= 1)
        throw new AdminRefusal(
          `Member ${input.memberId} is the only owner of organization ${input.organizationId}`,
        )
      await tx.delete(members).where(eq(members.id, input.memberId))
      // The plugin does this for the session of the member that leaves.
      await tx
        .update(sessions)
        .set({ activeOrganizationId: null })
        .where(
          and(
            eq(sessions.userId, member.userId),
            eq(sessions.activeOrganizationId, input.organizationId),
          ),
        )
      // The member does not keep the organization's access through a key.
      const disabledOrgApiKeys = await disableOrgApiKeysMadeBy(
        tx,
        member.userId,
        input.organizationId,
      )
      const disabledUnattributedOrgApiKeys = input.disableUnattributedOrgApiKeys
        ? await disableUnattributedOrgApiKeys(tx, [input.organizationId])
        : 0
      return {
        userId: member.userId,
        disabledOrgApiKeys,
        disabledUnattributedOrgApiKeys,
      }
    },
  )
}

export async function setMemberRole(input: {
  organizationId: string
  memberId: string
  role: string
}): Promise<{ previousRole: string }> {
  return withLockedMember(
    input.organizationId,
    input.memberId,
    async (tx, member) => {
      if (
        hasOwnerRole(member.role) &&
        !hasOwnerRole(input.role) &&
        member.owners <= 1
      )
        throw new AdminRefusal(
          `Member ${input.memberId} is the only owner of organization ${input.organizationId}`,
        )
      await tx
        .update(members)
        .set({ role: input.role })
        .where(eq(members.id, input.memberId))
      return { previousRole: member.role }
    },
  )
}

export async function organizationExists(
  organizationId: string,
): Promise<boolean> {
  const [organization] = await getSystemDb()
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1)
  return Boolean(organization)
}

/**
 * The deletion of Better Auth's `/organization/delete`: its
 * `beforeDeleteOrganization` hook (in `auth/config.ts`, the purge of the
 * organization's data), then the plugin's own delete of the members, the
 * invitations and the organization, in its transaction. Each step can run
 * again after a crash.
 */
export async function deleteOrganization(
  organizationId: string,
): Promise<void> {
  await purgeOrgDataBeforeAuthDelete(organizationId)
  // The context type of our options is not assignable to the plain one.
  const context = (await getAuth().$context) as unknown as Parameters<
    typeof getOrgAdapter
  >[0]
  await getOrgAdapter(context).deleteOrganization(organizationId)
}

/** The organizations of a user, as a delete of the user treats them. */
type UserDeletionPlan = {
  /** Each organization where the user is the only member: it is deleted. */
  soleMemberOrganizationIds: string[]
  /** Each organization with other members: it stays. */
  sharedOrganizationIds: string[]
}

/**
 * The organizations of the user, with the member rows of each locked.
 * Refuses when the user is the only owner of a shared organization: it must
 * keep an owner.
 */
async function lockUserDeletionPlan(
  db: Db,
  userId: string,
): Promise<UserDeletionPlan> {
  const rows = await db
    .select({
      organizationId: members.organizationId,
      userId: members.userId,
      role: members.role,
    })
    .from(members)
    .where(
      inArray(
        members.organizationId,
        db
          .select({ id: members.organizationId })
          .from(members)
          .where(eq(members.userId, userId)),
      ),
    )
    .for("update")
  const soleMemberOrganizationIds: string[] = []
  const sharedOrganizationIds: string[] = []
  for (const organizationId of new Set(rows.map((row) => row.organizationId))) {
    const ofOrganization = rows.filter(
      (row) => row.organizationId === organizationId,
    )
    const others = ofOrganization.filter((row) => row.userId !== userId)
    if (others.length === 0) {
      soleMemberOrganizationIds.push(organizationId)
      continue
    }
    const isOwner = ofOrganization.some(
      (row) => row.userId === userId && hasOwnerRole(row.role),
    )
    if (isOwner && !others.some((row) => hasOwnerRole(row.role)))
      throw new AdminRefusal(
        `User ${userId} is the only owner of organization ${organizationId}`,
      )
    sharedOrganizationIds.push(organizationId)
  }
  return { soleMemberOrganizationIds, sharedOrganizationIds }
}

/**
 * The first part of a delete of the user, in one transaction: the plan of
 * what the delete does to organizations, then a fence around it. The fence
 * is a ban (no session and no credential of the user stays, and none can be
 * made), and no pending invitation into an organization where the user is the
 * only member. Then nobody can add a member to such an organization while
 * the delete runs. A refusal (the only owner of a shared organization)
 * changes nothing. Null: no such user.
 */
export async function fenceUserDeletion(
  userId: string,
): Promise<UserDeletionPlan | null> {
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
        .delete(invitations)
        .where(
          inArray(invitations.organizationId, plan.soleMemberOrganizationIds),
        )
    return plan
  })
}

/**
 * Purge an organization of the plan of {@link fenceUserDeletion}, as
 * {@link deleteOrganization} does. A member who joined before the fence
 * keeps it: the check under the lock of the member rows refuses.
 */
export async function deleteSoleMemberOrganization(
  organizationId: string,
  userId: string,
): Promise<void> {
  const exists = await getSystemDb().transaction(async (tx) => {
    const [organization] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .for("update")
    if (!organization) return false
    const others = await tx
      .select({ id: members.id })
      .from(members)
      .where(
        and(
          eq(members.organizationId, organizationId),
          ne(members.userId, userId),
        ),
      )
      .for("update")
    if (others.length > 0)
      throw new AdminRefusal(
        `Organization ${organizationId} has other members now`,
      )
    return true
  })
  // Gone: a run that goes on after a crash.
  if (exists) await deleteOrganization(organizationId)
}

/**
 * The last part of a delete of the user, after the purge of each
 * organization where the user was the only member. The delete of the user
 * row cascades to the sessions, the accounts, the memberships, the passkeys,
 * the OAuth tokens and the other rows that reference the user. No foreign key
 * holds the personal API keys, the device logins and the pending invitations
 * sent to the email of the user, so they go first. The ban of the fence
 * disabled the organization API keys that the user made: the other members
 * still see them. Then the workspace preferences of the user in each shared
 * organization (a tenant row, so not in the transaction of the user row).
 * Each part can run again after a crash.
 */
export async function deleteUser(
  userId: string,
  sharedOrganizationIds: string[],
): Promise<void> {
  await getSystemDb().transaction(async (tx) => {
    // FOR UPDATE conflicts with the key share lock of a session insert, as in
    // a ban.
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
  for (const organizationId of sharedOrganizationIds)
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
}
