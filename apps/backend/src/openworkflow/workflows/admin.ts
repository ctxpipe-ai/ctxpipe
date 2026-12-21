import { z } from "zod"

import { banUser, revokeUserSessions, unbanUser } from "../../auth/ban.js"
import { revokeInvite } from "../../auth/early-access.js"
import { ACCOUNT_CLASSIFICATIONS } from "../../db/schema/account_classifications.js"
import { changeAccountLink } from "../../domain/account-links.js"
import { type AdminRequest, adminRequest } from "../../domain/admin-request.js"
import {
  AdminRefusal,
  deleteOrganization,
  organizationExists,
  removeMember,
  setMemberRole,
} from "../../domain/organization-admin.js"
import { deleteFencedUser, fenceUserDeletion } from "../../domain/user-admin.js"
import { classifyAccounts } from "../../models/account-classifications.js"
import { isKnownOrgFeature, setOrgFeature } from "../../models/org-features.js"
import { getLogger } from "../../observability/logger.js"
import { defineWorkflow } from "../defineObservedWorkflow.js"

/*
 * The operator jobs. The operator console enqueues them by name: it has
 * INSERT on `openworkflow.workflow_runs` only for `admin.*` runs
 * (`db/provision-console-role.ts`), with `requestId` as the idempotency key.
 * Each input names who asked and who approved. The output and the logs hold
 * ids only, never a name or an email of a user. Only the audit entry
 * `org_features.set` names the operator who asked and approved.
 */

const id = z.string().min(1)
/** The ids that the console and the CRM intake accept for an account. */
const accountId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, "is not an id")

/**
 * `run` is a step. A step retries a failure, which suits a lost database
 * connection. An {@link AdminRefusal} (a rule of the job) does not retry:
 * the step ends, and the run fails with its message.
 */
function defineAdminWorkflow<P extends z.ZodRawShape, Output>(
  name: string,
  params: P,
  fn: (
    params: z.output<z.ZodObject<P>>,
    run: <T>(step: string, work: () => Promise<T>) => Promise<T>,
    request: AdminRequest,
  ) => Promise<Output>,
  options: { strict?: boolean; logParams?: boolean } = {},
) {
  const schema = adminRequest.extend({
    params: options.strict ? z.strictObject(params) : z.object(params),
  })
  return defineWorkflow(
    {
      name,
      schema,
      // The console enqueues by name. Parse before building the log so an
      // unknown parameter cannot inject fields or replace the request ID.
      logFields: (input) => {
        const parsed = schema.parse(input)
        if (options.logParams === false) return { requestId: parsed.requestId }
        const fields = Object.entries(parsed.params).filter(([key]) =>
          key.endsWith("Id"),
        )
        return { ...Object.fromEntries(fields), requestId: parsed.requestId }
      },
    },
    async ({ input, step }) => {
      // The worker does not check the input of a run that it did not
      // enqueue, and the console enqueues without this schema.
      const { params: parsed, ...request } = schema.parse(input)
      return fn(
        parsed,
        async (stepName, work) => {
          const outcome = await step.run({ name: stepName }, async () => {
            try {
              return { done: await work() }
            } catch (error) {
              if (error instanceof AdminRefusal)
                return { refused: error.message }
              throw error
            }
          })
          if ("refused" in outcome) throw new AdminRefusal(outcome.refused)
          return outcome.done
        },
        request,
      )
    },
  )
}

export const adminBanUser = defineAdminWorkflow(
  "admin.ban-user",
  {
    userId: id,
    // Free text of the operator: kept on the user, never logged.
    reason: z.string().min(1),
    expiresAt: z.iso.datetime({ offset: true }).optional(),
    // Also the organization keys with no known maker (made before the maker
    // was recorded) of each organization of the user.
    disableUnattributedOrgApiKeys: z.boolean().optional(),
  },
  async ({ userId, reason, expiresAt, disableUnattributedOrgApiKeys }, run) => {
    const until = expiresAt ? new Date(expiresAt) : null
    const found = await run("ban", async () => {
      if (until && until.getTime() <= Date.now())
        throw new AdminRefusal("The ban must end in the future")
      return banUser({
        userId,
        reason,
        expiresAt: until,
        disableUnattributedOrgApiKeys,
      })
    })
    if (!found) throw new Error(`User ${userId} not found`)
    return { ok: true as const, userId, ...found }
  },
)

export const adminUnbanUser = defineAdminWorkflow(
  "admin.unban-user",
  { userId: id },
  async ({ userId }, run) => {
    if (!(await run("unban", () => unbanUser(userId))))
      throw new Error(`User ${userId} not found`)
    return { ok: true as const, userId }
  },
)

export const adminRevokeSessions = defineAdminWorkflow(
  "admin.revoke-sessions",
  { userId: id },
  async ({ userId }, run) => {
    const revokedSessions = await run("revoke", () =>
      revokeUserSessions(userId),
    )
    return { ok: true as const, userId, revokedSessions }
  },
)

export const adminRemoveMember = defineAdminWorkflow(
  "admin.remove-member",
  {
    organizationId: id,
    memberId: id,
    // Also the organization keys of the organization with no known maker.
    disableUnattributedOrgApiKeys: z.boolean().optional(),
  },
  async (params, run) => {
    const removed = await run("remove", () => removeMember(params))
    return {
      ok: true as const,
      organizationId: params.organizationId,
      memberId: params.memberId,
      ...removed,
    }
  },
)

export const adminSetMemberRole = defineAdminWorkflow(
  "admin.set-member-role",
  {
    organizationId: id,
    memberId: id,
    role: z.enum(["owner", "admin", "member"]),
  },
  async (params, run) => {
    const { previousRole } = await run("set-role", () => setMemberRole(params))
    return { ok: true as const, ...params, previousRole }
  },
)

export const adminDeleteOrganization = defineAdminWorkflow(
  "admin.delete-organization",
  { organizationId: id },
  async ({ organizationId }, run) => {
    // Its own step: a delete that runs again after a crash finds no row.
    if (!(await run("find", () => organizationExists(organizationId))))
      throw new AdminRefusal(`Organization ${organizationId} not found`)
    await run("delete", () => deleteOrganization(organizationId))
    return { ok: true as const, organizationId }
  },
)

/**
 * Delete a user: for test clean-up and erasure requests (CTX-1990). The first
 * step bans the user and marks each organization where the user is the only
 * member, so that nobody can join it. The job deletes each of these
 * organizations as `admin.delete-organization` deletes one. Then it deletes
 * the user. An organization with other members stays, and it must keep an
 * owner.
 */
export const adminDeleteUser = defineAdminWorkflow(
  "admin.delete-user",
  { userId: id },
  async ({ userId }, run) => {
    // Its own step: the purge list stays the same when a run goes on after a
    // crash.
    const deletedOrganizationIds = await run("fence", () =>
      fenceUserDeletion(userId),
    )
    if (!deletedOrganizationIds)
      throw new AdminRefusal(`User ${userId} not found`)
    for (const organizationId of deletedOrganizationIds)
      await run(`delete-organization-${organizationId}`, async () => {
        // After a crash, the run can find that this step deleted the
        // organization already.
        if (await organizationExists(organizationId))
          await deleteOrganization(organizationId)
      })
    await run("delete", () => deleteFencedUser(userId))
    return {
      ok: true as const,
      userId,
      deletedOrganizationIds,
    }
  },
)

/**
 * Revoke an early-access invite that the CRM sent (CTX-2160): its link makes
 * no account. The id is the "Invite id" of the CRM.
 */
export const adminRevokeInvite = defineAdminWorkflow(
  "admin.revoke-invite",
  // The CRM signs each id in lower case, and the gate compares the text.
  { inviteId: z.uuid().toLowerCase() },
  async ({ inviteId }, run) => {
    await run("revoke", async () => {
      // The refusal does not name the account: the console role cannot read
      // it (ADR-074).
      if (!(await revokeInvite(inviteId)))
        throw new AdminRefusal(`Invite ${inviteId} already made an account`)
    })
    return { ok: true as const, inviteId }
  },
)

/**
 * The fast path to `off` of an org feature (ADR-069 decision 9, CTX-1646).
 * The value holds against the hosted config until the config names `off`
 * too. The job sets only `off`: a value that enables a feature goes through
 * the reviewed config. The input refuses a feature that is not known: no
 * feature is known now (CTX-1712).
 */
export const adminSetOrgFeature = defineAdminWorkflow(
  "admin.set-org-feature",
  {
    organizationId: id,
    feature: z.string().refine(isKnownOrgFeature, {
      message: "is not a known feature",
    }),
    value: z.literal("off"),
  },
  async ({ organizationId, feature, value }, run, request) => {
    const { previous, changed } = await run("set", async () => {
      if (!(await organizationExists(organizationId)))
        throw new AdminRefusal(`Organization ${organizationId} not found`)
      return setOrgFeature(organizationId, feature, value, request)
    })
    return {
      ok: true as const,
      organizationId,
      feature,
      previous,
      value,
      changed,
    }
  },
)

/**
 * Set the reporting classification of users or of organizations (ADR-074
 * decision 7): `customer`, `internal` or `test` overrides the automatic
 * classification, and `auto` removes the override. It changes only the
 * classification: no sign-in, membership, permission or bill. The run
 * changes each id or none: an id that is not an account of `target` refuses
 * the run.
 */
export const adminClassifyAccounts = defineAdminWorkflow(
  "admin.classify-accounts",
  {
    target: z.enum(["user", "organization"]),
    ids: z
      .array(accountId)
      .min(1)
      .max(50)
      .refine((ids) => new Set(ids).size === ids.length, {
        message: "has an id more than once",
      }),
    classification: z.enum([...ACCOUNT_CLASSIFICATIONS, "auto"] as const),
  },
  async ({ target, ids, classification }, run) => {
    const { previous } = await run("classify", async () => {
      const result = await classifyAccounts({ target, ids, classification })
      if ("missing" in result)
        throw new AdminRefusal(
          `${target === "user" ? "User" : "Organization"} not found. No classifications changed.`,
        )
      return result
    })
    // Keep the detailed audit in the restricted run. General telemetry
    // gets only a link to that run via the request ID, the type and count.
    getLogger().set({
      step: "admin.classify-accounts",
      target,
      count: ids.length,
    })
    return {
      ok: true as const,
      target,
      ids,
      classification,
      previousOverrides: previous,
    }
  },
)

/**
 * Link a secondary account to the group of a primary account, or unlink it
 * (ADR-074 decision 8): the separate verified logins of one person. The
 * console always sends the primary of the group, also when the operator
 * starts from a secondary. Only an operator asks for it, never an agent. A
 * link changes no sign-in, email verification, access, membership,
 * permission, bill or classification. The CRM sender then sends the new
 * group of each account of the group.
 */
export const adminLinkAccounts = defineAdminWorkflow(
  "admin.link-accounts",
  {
    operation: z.enum(["link", "unlink"]),
    primaryUserId: accountId,
    userId: accountId,
  },
  async (params, run, request) => {
    if (request.requestedBy.kind !== "operator")
      throw new AdminRefusal("Only an operator can link accounts")
    await run(params.operation, () => changeAccountLink(params))
    return { ok: true as const, ...params }
  },
  { strict: true, logParams: false },
)
