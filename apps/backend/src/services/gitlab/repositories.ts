import { and, eq, ilike, isNull } from "drizzle-orm"

import { withOrgDbContext } from "../../db/client.js"
import { repositories } from "../../db/schema/repositories.js"
import { GITLAB_ORIGIN } from "../../domain/workspace-sources/providers/git.js"
import { enqueueRepositoryIngestionWorkflow } from "../../openworkflow/enqueue-repository-ingestion.js"

type IngestionLog = Parameters<typeof enqueueRepositoryIngestionWorkflow>[1]

async function gitlabRepositories(orgId: string) {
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
          ilike(repositories.gitUrl, `${GITLAB_ORIGIN}/%`),
        ),
      ),
  )
}

/** Ingest the repository of a project after a push to its default branch. */
export async function ingestGitlabProject(
  orgId: string,
  projectPath: string,
  log: IngestionLog,
): Promise<void> {
  const url = `${GITLAB_ORIGIN}/${projectPath}`.toLowerCase()
  // Two Workspaces can write the path with another case: each has its own row.
  for (const repository of await gitlabRepositories(orgId))
    if (repository.gitUrl.toLowerCase().replace(/\.git$/, "") === url)
      await enqueueRepositoryIngestionWorkflow(
        { orgId, repositoryId: repository.id },
        log,
      )
}

/**
 * Ingest again each GitLab repository whose last ingestion failed: a new
 * token can read a private one now. A repository that no token can read fails
 * again with the same message.
 */
export async function retryFailedGitlabRepositories(
  orgId: string,
  log: IngestionLog,
): Promise<void> {
  for (const repository of await gitlabRepositories(orgId))
    if (repository.indexingStatus === "failed")
      await enqueueRepositoryIngestionWorkflow(
        { orgId, repositoryId: repository.id },
        log,
      )
}
