import { and, eq, lt, sql } from "drizzle-orm"

import { OAUTH_GRANT_ID_PREFIX } from "../auth/oauth-organization.js"
import { getSystemDb, withOrgDbContext } from "../db/client.js"
import {
  apikeys,
  oauthAccessTokens,
  oauthClients,
  oauthConsents,
  oauthRefreshTokens,
  organizations,
  sessions,
  users,
} from "../db/schema/auth.js"
import { chatMetadata } from "../db/schema/chat-persistence.js"
import { claims } from "../db/schema/claims.js"
import { connectionDirectory } from "../db/schema/connections.js"
import { conversations } from "../db/schema/conversations.js"
import { objects } from "../db/schema/objects.js"
import { repositories } from "../db/schema/repositories.js"
import {
  orgFirstWorkspaces,
  orgMemberPreferences,
  workspaces,
  workspaceSandboxGitTokens,
} from "../db/schema/workspaces.js"
import { listSandboxInstances } from "../models/workspace-sandboxes.js"
import {
  conversationSandboxSweep,
  scheduleConversationSandboxSweep,
} from "../openworkflow/workflows/conversation-sandbox-sweep.js"
import { organizationExists } from "./organization-admin.js"
import { deleteOrgRepositories } from "./repositoryDeletion.js"
import { OPEN_RUN_STATUSES } from "./workspace-sources/sync-events.js"
import { sweepConversationSandboxes } from "./workspaces/conversation-sandbox-lifecycle.js"
import { TOKEN_LIFETIME_MS } from "./workspaces/run-git-tokens.js"

/**
 * The tables with rows of an organization that no foreign key deletes with
 * the organization row, in the order of the delete. The other tables of an
 * organization hang on one of these or on the organization row.
 * `deleted-organization.integration.test.ts` reads the tables from the
 * database, and it fails for a table that the delete misses.
 */
const ORG_TABLES = [
  // Its foreign key refuses the delete of the Workspace.
  orgFirstWorkspaces,
  workspaces,
  conversations,
  chatMetadata,
  claims,
  objects,
  orgMemberPreferences,
  connectionDirectory,
]

/**
 * The Better Auth tables whose `reference_id` can be an organization: an
 * organization API key, and an OAuth grant from before the grants for more
 * than one organization (ADR-051). Such a newer grant has an id of its own,
 * and `oauth_grant_organizations` names its organizations.
 */
export const REFERENCE_TABLES = [
  apikeys,
  oauthRefreshTokens,
  oauthAccessTokens,
  oauthConsents,
  oauthClients,
]

/** The tables whose `org_id` a deploy reads to find a deleted organization. */
export const SEARCHED_TABLES = [
  repositories,
  workspaceSandboxGitTokens,
  ...ORG_TABLES,
]

/**
 * The workflow runs of an organization, in each namespace. The purge that
 * runs now stays, and the runs of the operator jobs: they are an audit
 * record (ADR-074).
 */
const runsOfOrgs = () => sql`
  workflow_name <> 'knowledge-purge'
  and workflow_name not like 'admin.%'
  and input->>'orgId' is not null`

/**
 * Cuts the access that a deleted organization left: it cancels the workflow
 * runs, which can still write, revokes the GitHub tokens and destroys the
 * sandboxes. It refuses an organization that exists, and it can run again.
 * `left`: a token or a sandbox is left. It does not cancel the sandbox sweep,
 * and it starts one for what is left: the sweep tries again every 5 minutes,
 * and it ends when nothing is left.
 */
export async function cutAccessOfDeletedOrg(
  orgId: string,
): Promise<{ sandboxes: number; left: boolean }> {
  if (await organizationExists(orgId))
    throw new Error("The organization exists: its rows stay")

  // As the cancel of OpenWorkflow, which reaches only its own namespace.
  await getSystemDb().execute(sql`
    update openworkflow.workflow_runs
    set status = 'canceled', worker_id = null, available_at = null,
      finished_at = now(), updated_at = now()
    where ${runsOfOrgs()} and input->>'orgId' = ${orgId}
      and workflow_name <> ${conversationSandboxSweep.spec.name}
      and status in (${sql.join(
        OPEN_RUN_STATUSES.map((status) => sql`${status}`),
        sql`, `,
      )})
  `)
  // An expired token needs no revoke. Its row must not stop the delete, also
  // when the key that encrypted it changed.
  await withOrgDbContext(orgId, (tx) =>
    tx
      .delete(workspaceSandboxGitTokens)
      .where(
        and(
          eq(workspaceSandboxGitTokens.orgId, orgId),
          lt(
            workspaceSandboxGitTokens.mintedAt,
            new Date(Date.now() - TOKEN_LIFETIME_MS),
          ),
        ),
      ),
  )
  const { nextSweepAt, deleted } = await sweepConversationSandboxes(orgId)
  if (nextSweepAt) await scheduleConversationSandboxSweep(orgId, nextSweepAt)
  return { sandboxes: deleted, left: nextSweepAt !== null }
}

/**
 * Deletes each row that a deleted organization left in Postgres, with its
 * sandboxes and the code index of its repositories. Call it after the delete
 * of the organization row: then no request can write a row again. It refuses
 * an organization that exists. Each step can run again, and a failure
 * throws, so that the caller runs it again.
 *
 * 1. It cuts the access ({@link cutAccessOfDeletedOrg}). The rows of the
 *    tokens and of the sandboxes are the only record of them, so one that is
 *    left stops the delete, and only the sweep deletes the row of a token that
 *    is still valid.
 * 2. It stops here while a run was canceled less than one hour ago.
 * 3. It deletes the repositories, and then the rows of {@link ORG_TABLES}.
 * 4. It deletes the workflow runs: their inputs and step outputs hold content.
 *
 * The audit log and the runs of the operator jobs stay: they hold ids only.
 *
 * Returns true when it found something to delete. A step of a canceled run
 * goes on until its end and can write a row again, so the caller runs this
 * again later, until two calls in a row find nothing.
 */
export async function deleteRowsOfDeletedOrg(orgId: string): Promise<boolean> {
  const { sandboxes, left } = await cutAccessOfDeletedOrg(orgId)
  if (left)
    throw new Error("A sandbox or a GitHub token of the organization is left")
  const db = getSystemDb()

  const runs = await db.execute<{
    namespace: string
    id: string
    recent: boolean
  }>(sql`
    select namespace_id as namespace, id,
      status = 'canceled' and finished_at > now() - interval '1 hour' as recent
    from openworkflow.workflow_runs
    where ${runsOfOrgs()} and input->>'orgId' = ${orgId}
  `)

  // A step that was in progress at the cancel can still write. An ingest shard
  // has a limit of 60 minutes; the other steps are not checked. So only the
  // rows of the tokens and of the sandboxes go at once, and the other rows wait
  // for one hour. A later pass, or the purge that the next deploy queues,
  // deletes what a longer step writes.
  if (runs.rows.some((run) => run.recent)) return true

  let found =
    runs.rows.length + sandboxes + (await deleteOrgRepositories(orgId))
  await withOrgDbContext(orgId, async (tx) => {
    // The sandbox rows go with the Workspaces. The lock holds back a new one,
    // and a sandbox that a start recorded after the sweep stops the delete.
    await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.orgId, orgId))
      .for("update")
    if ((await listSandboxInstances({})).length > 0)
      throw new Error("A sandbox of the organization is left")
    for (const table of ORG_TABLES)
      found +=
        (await tx.delete(table).where(eq(table.orgId, orgId))).rowCount ?? 0
  })
  await db.transaction(async (tx) => {
    for (const table of REFERENCE_TABLES)
      found +=
        (await tx.delete(table).where(eq(table.referenceId, orgId))).rowCount ??
        0
    const cleared = await tx
      .update(sessions)
      .set({ activeOrganizationId: null })
      .where(eq(sessions.activeOrganizationId, orgId))
    found += cleared.rowCount ?? 0
  })

  // One statement for each run: the step outputs of one run can be large.
  for (const run of runs.rows)
    await db.execute(sql`
      delete from openworkflow.workflow_runs
      where namespace_id = ${run.namespace} and id = ${run.id}
    `)
  return found > 0
}

/**
 * The organizations with no organization row that left a row. A
 * `reference_id` that is a user names no organization. Only the owner
 * of the tables gets an answer: row-level security hides the rows from the
 * app role.
 */
export async function deletedOrgsWithRows(): Promise<string[]> {
  const rows = SEARCHED_TABLES.map(
    (table) => sql`select ${table.orgId} as org_id from ${table}`,
  )
  const grants = REFERENCE_TABLES.filter((table) => table !== apikeys).map(
    (table) => sql`
      select ${table.referenceId} from ${table}
      where not starts_with(${table.referenceId}, ${`${OAUTH_GRANT_ID_PREFIX}_`})`,
  )
  const result = await getSystemDb().execute<{ orgId: string }>(sql`
    select org_id as "orgId" from (
      ${sql.join(rows, sql` union `)}
      union
      select ${sessions.activeOrganizationId} from ${sessions}
      union
      select ${apikeys.referenceId} from ${apikeys}
      where ${apikeys.configId} = 'organization'
      union
      ${sql.join(grants, sql` union `)}
      union
      select input->>'orgId' from openworkflow.workflow_runs
      where ${runsOfOrgs()}
    ) as found
    where org_id <> '' and not exists (
      select 1 from ${organizations} where ${organizations.id} = found.org_id
    ) and not exists (
      select 1 from ${users} where ${users.id} = found.org_id
    )
  `)
  return result.rows.map((row) => row.orgId)
}
