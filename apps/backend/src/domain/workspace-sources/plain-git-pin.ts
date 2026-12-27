import { and, eq, isNotNull } from "drizzle-orm"

import { withOrgDbContext } from "../../db/client.js"
import { repositories } from "../../db/schema/repositories.js"
import { workspaceSources } from "../../db/schema/workspace_sources.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { log } from "../../observability/logger.js"
import { normalizeWorkspaceRepositoryUrl } from "../workspaces/slug.js"
import { gitSourceScopeCommit, gitSourceScopeUrl } from "./providers/git.js"

const okPlainGitSource = (orgId: string) =>
  and(
    eq(workspaceSources.orgId, orgId),
    eq(workspaceSources.provider, "git"),
    eq(workspaceSources.status, "ok"),
  )

function scopeNames(scope: unknown, gitUrl: string): boolean {
  const named = gitSourceScopeUrl(scope)
  return (
    named !== null &&
    normalizeWorkspaceRepositoryUrl(named) ===
      normalizeWorkspaceRepositoryUrl(gitUrl)
  )
}

/** The scopes of the `ok` plain git sources of the org that name `gitUrl`. */
async function plainGitSourceScopes(
  orgId: string,
  gitUrl: string,
): Promise<unknown[]> {
  const rows = await withOrgDbContext(orgId, (db) =>
    db
      .select({ scope: workspaceSources.scope })
      .from(workspaceSources)
      .where(okPlainGitSource(orgId)),
  )
  return rows
    .map((row) => row.scope)
    .filter((scope) => scopeNames(scope, gitUrl))
}

/**
 * True when a person with write access to a repository of the org's GitHub App
 * merged a plain git source that names the repository `gitUrl`. Each member
 * can make a Workspace from a public repository of their own, so an `ok`
 * source counts only when GitHub confirmed that a connection of the org covers
 * the Workspace repository. `ensureOrgRepositoryForGitUrl` stores that on the
 * repository row. The connection id on the Workspace is not that proof: the
 * API takes it from the member.
 */
export async function isApprovedPlainGitSource(input: {
  orgId: string
  gitUrl: string
}): Promise<boolean> {
  const { rows, bound } = await withOrgDbContext(input.orgId, async (db) => ({
    rows: await db
      .select({
        scope: workspaceSources.scope,
        workspaceUrl: workspaces.workspaceRepositoryUrl,
      })
      .from(workspaceSources)
      .innerJoin(workspaces, eq(workspaces.id, workspaceSources.workspaceId))
      .where(okPlainGitSource(input.orgId)),
    bound: await db
      .select({ gitUrl: repositories.gitUrl })
      .from(repositories)
      .where(
        and(
          eq(repositories.orgId, input.orgId),
          isNotNull(repositories.githubConnectionId),
        ),
      ),
  }))
  const covered = new Set(
    bound.map((row) => normalizeWorkspaceRepositoryUrl(row.gitUrl)),
  )
  return rows.some(
    (row) =>
      covered.has(normalizeWorkspaceRepositoryUrl(row.workspaceUrl)) &&
      scopeNames(row.scope, input.gitUrl),
  )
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
