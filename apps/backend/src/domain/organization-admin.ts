import { getOrgAdapter } from "better-auth/plugins"
import { and, eq, inArray } from "drizzle-orm"

import {
  disableOrgApiKeysMadeBy,
  disableUnattributedOrgApiKeys,
} from "../auth/ban.js"
import { getAuth } from "../auth/config.js"
import { type Db, getSystemDb, withOrgDbContext } from "../db/client.js"
import {
  apikeys,
  deviceCodes,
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
 * What a delete of the user does to organizations: it purges each where the
 * user is the only member, and only takes the user out of each shared one.
 * Null: no such user.
 */
export async function planUserDeletion(
  userId: string,
): Promise<UserDeletionPlan | null> {
  return getSystemDb().transaction(async (tx) => {
    const [user] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, userId))
    return user ? lockUserDeletionPlan(tx, userId) : null
  })
}

/**
 * Delete the user after {@link planUserDeletion} and the purge of each
 * organization where the user was the only member. First the workspace
 * preferences of the user in each shared organization (a tenant row, so not
 * in the transaction of the user row). The delete of the user row cascades
 * to the sessions, the accounts, the memberships, the passkeys, the OAuth
 * tokens and the other rows that reference the user. No foreign key holds
 * the personal API keys and the device logins, so they go first. An
 * organization API key that the user made is disabled, not deleted: the
 * other members still see it. Each part can run again after a crash; a user
 * that is gone gives 0.
 */
export async function deleteUser(
  userId: string,
  sharedOrganizationIds: string[],
): Promise<{ disabledOrgApiKeys: number }> {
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
  return getSystemDb().transaction(async (tx) => {
    // FOR UPDATE conflicts with the key share lock of a session insert, as in
    // a ban, so a sign-in cannot add a session during the delete.
    const [user] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, userId))
      .for("update")
    if (!user) return { disabledOrgApiKeys: 0 }
    // A member can leave or join after the plan. The user must not leave an
    // organization with no member or with no owner.
    const { soleMemberOrganizationIds } = await lockUserDeletionPlan(tx, userId)
    if (soleMemberOrganizationIds.length > 0)
      throw new AdminRefusal(
        `User ${userId} is now the only member of organization ${soleMemberOrganizationIds[0]}`,
      )
    const disabledOrgApiKeys = await disableOrgApiKeysMadeBy(tx, userId)
    await tx
      .delete(apikeys)
      .where(
        and(eq(apikeys.referenceId, userId), eq(apikeys.configId, "default")),
      )
    await tx.delete(deviceCodes).where(eq(deviceCodes.userId, userId))
    await tx.delete(users).where(eq(users.id, userId))
    return { disabledOrgApiKeys }
  })
}
