import { and, eq, ilike, isNull } from "drizzle-orm"

import { withOrgDbContext } from "../../db/client.js"
import { repositories } from "../../db/schema/repositories.js"
import { enqueueRepositoryIngestionWorkflow } from "../../openworkflow/enqueue-repository-ingestion.js"

type IngestionLog = Parameters<typeof enqueueRepositoryIngestionWorkflow>[1]

/** The repositories of the organization on the host `origin`. */
async function hostRepositories(orgId: string, origin: string) {
  return withOrgDbContext(orgId, (db) =>
    db
      .select({
        id: repositories.id,
        gitUrl: repositories.gitUrl,
        indexingStatus: repositories.indexingStatus,
      })
      .from(repositories)
      .where(
        and(
          eq(repositories.orgId, orgId),
          isNull(repositories.githubConnectionId),
          ilike(repositories.gitUrl, `${origin}/%`),
        ),
      ),
  )
}

/**
 * The repositories at `path` on the host `origin`. Two Workspaces can write
 * the path with another case: each has its own row.
 */
export async function hostRepositoriesAt(
  orgId: string,
  origin: string,
  path: string,
) {
  const url = `${origin}/${path}`.toLowerCase()
  return (await hostRepositories(orgId, origin)).filter(
    ({ gitUrl }) => gitUrl.toLowerCase().replace(/\.git$/, "") === url,
  )
}

/** Ingest each of these repositories after a push to its default branch. */
export async function ingestHostRepositories(
  orgId: string,
  pushed: ReadonlyArray<{ id: string }>,
  log: IngestionLog,
): Promise<void> {
  for (const { id } of pushed)
    await enqueueRepositoryIngestionWorkflow({ orgId, repositoryId: id }, log)
}

/**
 * Ingest again each repository on the host `origin` whose last ingestion
 * failed: a new token can read a private one now. A repository that no token
 * can read fails again with the same message.
 */
export async function retryFailedHostRepositories(
  orgId: string,
  origin: string,
  log: IngestionLog,
): Promise<void> {
  await ingestHostRepositories(
    orgId,
    (await hostRepositories(orgId, origin)).filter(
      ({ indexingStatus }) => indexingStatus === "failed",
    ),
    log,
  )
}
