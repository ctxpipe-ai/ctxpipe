import { assertNotInOrgDbContext } from "../db/client.js"
import { formatUnknownError } from "../db/transientDbRetry.js"
import { deletedOrgsWithRows } from "../domain/deleted-organization.js"
import type { PurgeScope } from "../knowledge-store/knowledge-store.js"
import { log } from "../observability/logger.js"
import { enqueueWorkflow } from "./client.js"
import { knowledgePurge } from "./workflows/knowledge-purge.js"

/**
 * Queues the purge of the knowledge plane rows of a deleted org, or of a
 * deleted Workspace (CTX-1642). Queue the purge of a Workspace before the
 * transaction that deletes the Workspace row, and the purge of an org in the
 * hook before the delete of the organization row (see `knowledgePurge`).
 */
export async function enqueueKnowledgePurge(scope: PurgeScope): Promise<void> {
  assertNotInOrgDbContext()
  await enqueueWorkflow(knowledgePurge.spec, scope)
}

/**
 * Queues the purge of each deleted organization that still has a row. Each
 * deploy calls it on the owner URL, so that a purge that did not end runs
 * again. With no such organization it queues nothing. A failure of one does
 * not stop the others. Only a test gives `find`: it shares its database with
 * other tests, so it limits the search to its own organizations.
 */
export async function queueDeletedOrgPurges(
  find: () => Promise<string[]> = deletedOrgsWithRows,
): Promise<void> {
  for (const orgId of await find())
    try {
      await enqueueKnowledgePurge({ orgId, workspaceId: null })
    } catch (error) {
      log.error({
        step: "migrate.queue_org_purge_failed",
        message:
          "[migrate] queueing the purge of a deleted organization failed",
        orgId,
        error: formatUnknownError(error),
      })
    }
}
