import { and, eq, isNotNull } from "drizzle-orm"

import { parseEnv } from "../../config/env.js"
import { withOrgDbContext } from "../../db/client.js"
import { repositories } from "../../db/schema/repositories.js"
import { resolveRepoReadCoverage } from "../../models/github-installation.js"
import { normalizeWorkspaceRepositoryUrl } from "../workspaces/slug.js"
import { githubRepoFullNameFromWorkspaceUrl } from "../workspaces/write-status.js"

/** The detail of a source whose Workspace repository is not covered. */
export const WORKSPACE_NOT_COVERED =
  "ctxpipe uses this connection only for a Workspace whose repository the GitHub App of your organization covers. Give the App access to the Workspace repository, then commit a change to it."

export const COVERAGE_UNKNOWN =
  "GitHub did not confirm the access to the Workspace repository. Try again."

/**
 * What GitHub says now about the Workspace repository `url`: `covers` when the
 * GitHub connection on its row reads it (ADR-085). Each member can make a
 * Workspace from a repository of their own, so only a covered one proves that
 * a person with write access to a repository of the org merged its sources.
 * `unknown`: GitHub did not answer, so the caller must try again.
 */
export async function workspaceRepositoryCoverage(input: {
  orgId: string
  url: string
}): Promise<"covers" | "foreign" | "unknown"> {
  const url = normalizeWorkspaceRepositoryUrl(input.url)
  const repoFullName = githubRepoFullNameFromWorkspaceUrl(url)
  const bound = await withOrgDbContext(input.orgId, (db) =>
    db
      .select({
        gitUrl: repositories.gitUrl,
        githubConnectionId: repositories.githubConnectionId,
      })
      .from(repositories)
      .where(
        and(
          eq(repositories.orgId, input.orgId),
          isNotNull(repositories.githubConnectionId),
        ),
      ),
  )
  const githubConnectionId = bound.find(
    ({ gitUrl }) => normalizeWorkspaceRepositoryUrl(gitUrl) === url,
  )?.githubConnectionId
  if (!githubConnectionId || !repoFullName) return "foreign"
  return resolveRepoReadCoverage(
    input.orgId,
    parseEnv(process.env as Record<string, string | undefined>),
    { githubConnectionId, repoFullName },
  )
}
