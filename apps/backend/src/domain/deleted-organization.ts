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
import { openWorkflowNamespaceId } from "../openworkflow/namespace.js"
import { cancelRun } from "../openworkflow/run-ended.js"
import { organizationExists } from "./organization-admin.js"
import { deleteOrgRepositories } from "./repositoryDeletion.js"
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
  workspaceSandboxGitTokens,
  connectionDirectory,
]

/**
 * The Better Auth tables whose `reference_id` can be an organization: an
 * organization API key, and an OAuth grant from before the grants for more
 * than one organization (ADR-051). Such a newer grant has an id of its own,
 * and `oauth_grant_organizations` names its organizations.
 */
const REFERENCE_TABLES = [
  apikeys,
  oauthRefreshTokens,
  oauthAccessTokens,
  oauthConsents,
  oauthClients,
]

/**
 * The workflow runs of an organization. The purge that runs now stays, and
 * the runs of the operator jobs: they are an audit record (ADR-074).
 */
const runsOfOrgs = () => sql`
  namespace_id = ${openWorkflowNamespaceId()}
  and workflow_name <> 'knowledge-purge'
  and workflow_name not like 'admin.%'
  and input->>'orgId' is not null`

/**
 * Deletes each row that a deleted organization left in Postgres, with its
 * sandboxes and the code index of its repositories. Call it after the delete
 * of the organization row: then no request can write a row again. It refuses
 * an organization that exists. Each step can run again, and a failure
 * throws, so that the caller runs it again.
 *
 * 1. It cancels the workflow runs of the organization, which can still write.
 * 2. It revokes the GitHub tokens and destroys the sandboxes. Their rows are
 *    the only record of them, so a sandbox that is left stops the delete.
 * 3. It deletes the repositories, and then the rows of {@link ORG_TABLES}.
 * 4. It deletes the workflow runs: their inputs and step outputs hold content.
 *
 * The audit log and the runs of the operator jobs stay: they hold ids only.
 */
export async function deleteRowsOfDeletedOrg(orgId: string): Promise<void> {
  if (await organizationExists(orgId))
    throw new Error("The organization exists: its rows stay")
  const db = getSystemDb()

  const runs = await db.execute<{ id: string; active: boolean }>(sql`
    select id, status in ('pending', 'running', 'sleeping') as active
    from openworkflow.workflow_runs
    where ${runsOfOrgs()} and input->>'orgId' = ${orgId}
  `)
  for (const run of runs.rows) if (run.active) await cancelRun(run.id)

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
  const { nextSweepAt } = await sweepConversationSandboxes(orgId)
  if (nextSweepAt)
    throw new Error("A sandbox or a GitHub token of the organization is left")

  await deleteOrgRepositories(orgId)
  await withOrgDbContext(orgId, async (tx) => {
    for (const table of ORG_TABLES)
      await tx.delete(table).where(eq(table.orgId, orgId))
  })
  for (const table of REFERENCE_TABLES)
    await db.delete(table).where(eq(table.referenceId, orgId))
  await db
    .update(sessions)
    .set({ activeOrganizationId: null })
    .where(eq(sessions.activeOrganizationId, orgId))

  // One statement for each run: the step outputs of one run can be large.
  for (const run of runs.rows)
    await db.execute(sql`
      delete from openworkflow.workflow_runs
      where namespace_id = ${openWorkflowNamespaceId()} and id = ${run.id}
    `)
}

/**
 * The organizations with no organization row that left a row. A
 * `reference_id` that is a user names no organization. Only the owner
 * of the tables gets an answer: row-level security hides the rows from the
 * app role.
 */
export async function deletedOrgsWithRows(): Promise<string[]> {
  const rows = [repositories, ...ORG_TABLES].map(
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
    where org_id is not null and not exists (
      select 1 from ${organizations} where ${organizations.id} = found.org_id
    ) and not exists (
      select 1 from ${users} where ${users.id} = found.org_id
    )
  `)
  return result.rows.map((row) => row.orgId)
}
