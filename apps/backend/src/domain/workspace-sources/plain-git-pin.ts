import { and, eq } from "drizzle-orm"

import { withOrgDbContext } from "../../db/client.js"
import { repositories } from "../../db/schema/repositories.js"
import { workspaceSources } from "../../db/schema/workspace_sources.js"
import { log } from "../../observability/logger.js"
import { normalizeWorkspaceRepositoryUrl } from "../workspaces/slug.js"
import { gitSourceScopeCommit, gitSourceScopeUrl } from "./providers/git.js"

/** The scopes of the `ok` plain git sources of the org that name `gitUrl`. */
async function plainGitSourceScopes(
  orgId: string,
  gitUrl: string,
): Promise<unknown[]> {
  const url = normalizeWorkspaceRepositoryUrl(gitUrl)
  const rows = await withOrgDbContext(orgId, (db) =>
    db
      .select({ scope: workspaceSources.scope })
      .from(workspaceSources)
      .where(
        and(
          eq(workspaceSources.orgId, orgId),
          eq(workspaceSources.provider, "git"),
          eq(workspaceSources.status, "ok"),
        ),
      ),
  )
  return rows
    .map((row) => row.scope)
    .filter((scope) => {
      const named = gitSourceScopeUrl(scope)
      return named !== null && normalizeWorkspaceRepositoryUrl(named) === url
    })
}

/**
 * True when an `ok` plain git source of a Workspace of the org names the
 * repository `gitUrl`: a person merged the source file that selects it.
 */
export async function isPlainGitSource(input: {
  orgId: string
  gitUrl: string
}): Promise<boolean> {
  return (await plainGitSourceScopes(input.orgId, input.gitUrl)).length > 0
}

/**
 * The pins of the plain git repository `gitUrl` in the org (CTX-1661).
 * `pin` is the commit that each ingestion of the repository reads
 * (`resolveRepositoryRef`, and the re-ingestion), or null when the
 * repository follows its branch. `pinned` holds each commit that an `ok`
 * plain git source of the org pins for the repository.
 *
 * A repository that a GitHub connection reads has no pins. Give the
 * `githubConnectionId` of its org repository row when the caller has it;
 * without it, the function reads the row. The org has one index of each
 * repository, so the pin applies
 * only when each `ok` plain git source of the org that names the
 * repository pins the same commit. When they do not agree, the repository
 * follows its branch, and the disagreement is logged.
 */
export async function plainGitPins(input: {
  orgId: string
  gitUrl: string
  githubConnectionId?: string | null
}): Promise<{ pin: string | null; pinned: ReadonlySet<string> }> {
  const url = normalizeWorkspaceRepositoryUrl(input.gitUrl)
  const bound =
    input.githubConnectionId !== undefined
      ? input.githubConnectionId !== null
      : (
          await withOrgDbContext(input.orgId, (db) =>
            db
              .select({
                gitUrl: repositories.gitUrl,
                githubConnectionId: repositories.githubConnectionId,
              })
              .from(repositories)
              .where(eq(repositories.orgId, input.orgId)),
          )
        ).some(
          (row) =>
            row.githubConnectionId !== null &&
            normalizeWorkspaceRepositoryUrl(row.gitUrl) === url,
        )
  if (bound) return { pin: null, pinned: new Set() }
  const scopes = await plainGitSourceScopes(input.orgId, input.gitUrl)
  const commits = new Set(scopes.map(gitSourceScopeCommit))
  if (commits.size > 1)
    log.warn({
      step: "workspace_sources.git.pin_conflict",
      message:
        "The plain git sources of the repository do not pin the same commit; it follows its branch",
      repositoryUrl: url,
      pins: commits.size,
    })
  const [commit = null] = commits
  return {
    pin: commits.size === 1 ? commit : null,
    pinned: new Set([...commits].filter((item) => item !== null)),
  }
}
