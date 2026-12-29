import { and, eq } from "drizzle-orm"

import { withOrgDbContext } from "../../db/client.js"
import { repositories } from "../../db/schema/repositories.js"
import { workspaceSources } from "../../db/schema/workspace_sources.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { log } from "../../observability/logger.js"
import { plainGitHostOf } from "../../services/git/plain-git-hosts.js"
import { normalizeWorkspaceRepositoryUrl } from "../workspaces/slug.js"
import { gitSourceScopeCommit, gitSourceScopeUrl } from "./providers/git.js"
import { sourceApproval } from "./workspace-approval.js"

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
 * The scopes of the `ok` plain git sources of the org that name `gitUrl` and
 * that a person with write access to a repository of the org's GitHub App
 * merged ({@link sourceApproval}).
 *
 * Throws, so that the caller tries again, when only an update of the
 * Workspace in progress or an outage of GitHub hides an approval.
 */
export async function approvedPlainGitScopes(input: {
  orgId: string
  gitUrl: string
}): Promise<unknown[]> {
  const rows = await withOrgDbContext(input.orgId, (db) =>
    db
      .select({
        scope: workspaceSources.scope,
        revision: workspaceSources.revision,
        workspaceUrl: workspaces.workspaceRepositoryUrl,
        activeUrl: workspaces.activeProjectionUrl,
        activeSha: workspaces.activeProjectionSha,
      })
      .from(workspaceSources)
      .innerJoin(workspaces, eq(workspaces.id, workspaceSources.workspaceId))
      .where(okPlainGitSource(input.orgId)),
  )
  const approved: unknown[] = []
  let retry: string | undefined
  for (const row of rows) {
    if (!scopeNames(row.scope, input.gitUrl)) continue
    const answer = await sourceApproval(input.orgId, row)
    if (answer.approved) approved.push(row.scope)
    retry = answer.retry ?? retry
  }
  if (!approved.length && retry) throw new Error(retry)
  return approved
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
 *
 * `approved` tells if {@link approvedPlainGitScopes} found a source. Give it to
 * the read that follows at once, which then does not ask GitHub again.
 */
export async function plainGitPins(input: {
  orgId: string
  gitUrl: string
  githubConnectionId?: string | null
}): Promise<{
  pin: string | null
  pinned: ReadonlySet<string>
  approved?: boolean
}> {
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
  // The token of a connection can read this repository, so a source that no
  // such person merged cannot change the commit that ctxpipe reads.
  const approved = (await plainGitHostOf(url)?.connections(input.orgId))?.length
    ? await approvedPlainGitScopes(input)
    : undefined
  const scopes = approved?.length
    ? approved
    : await plainGitSourceScopes(input.orgId, input.gitUrl)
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
    ...(approved ? { approved: approved.length > 0 } : {}),
  }
}
