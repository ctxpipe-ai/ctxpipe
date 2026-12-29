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

/** The columns of a source row and its Workspace that decide the approval. */
type SourceRevision = {
  /** The repository that the Workspace has now. */
  workspaceUrl: string
  /** The repository and the commit that the active projection came from. */
  activeUrl: string | null
  activeSha: string | null
  /** The commit that the source row came from. */
  revision: string
}

/**
 * Tell if a person with write access to a repository of the org's GitHub App
 * merged this source (ADR-085). Each member can make a Workspace from a
 * repository of their own, and can link a Workspace to another repository. Thus
 * a source counts only in these conditions:
 *
 * - It is of the active revision of the repository that the Workspace has now.
 *   The rows of an earlier repository stay until the next hydrate.
 * - GitHub confirms now that the connection on the row of that repository
 *   covers it. The stored binding can outlive the access, and the API takes
 *   the connection id on the Workspace from the member.
 *
 * `retry`: only an update in progress or an outage of GitHub hides the answer.
 */
export async function sourceApproval(
  orgId: string,
  row: SourceRevision,
): Promise<{ approved: boolean; retry?: string }> {
  if (row.activeUrl !== row.workspaceUrl) return { approved: false }
  const coverage = await workspaceRepositoryCoverage({
    orgId,
    url: row.workspaceUrl,
  })
  if (coverage === "foreign") return { approved: false }
  if (row.revision !== row.activeSha)
    return {
      approved: false,
      retry: "The Workspace is updating its sources. Try again.",
    }
  if (coverage === "unknown")
    return {
      approved: false,
      retry:
        "GitHub did not confirm the access to the Workspace repository. Try again.",
    }
  return { approved: true }
}

/**
 * What GitHub says now about the Workspace repository `url`: `covers` when the
 * GitHub connection on its row reads it. `unknown`: GitHub did not answer.
 */
async function workspaceRepositoryCoverage(input: {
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
