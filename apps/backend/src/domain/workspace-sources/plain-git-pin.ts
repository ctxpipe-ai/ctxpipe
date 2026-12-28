import { and, eq, isNotNull } from "drizzle-orm"

import { parseEnv } from "../../config/env.js"
import { withOrgDbContext } from "../../db/client.js"
import { repositories } from "../../db/schema/repositories.js"
import { workspaceSources } from "../../db/schema/workspace_sources.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { resolveRepoReadCoverage } from "../../models/github-installation.js"
import { listInstalledGitlabConnections } from "../../models/gitlab-connector.js"
import { log } from "../../observability/logger.js"
import { normalizeWorkspaceRepositoryUrl } from "../workspaces/slug.js"
import { githubRepoFullNameFromWorkspaceUrl } from "../workspaces/write-status.js"
import {
  GITLAB_ORIGIN,
  gitSourceScopeCommit,
  gitSourceScopeUrl,
} from "./providers/git.js"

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
 * merged (ADR-085). Each member can make a Workspace from a public repository
 * of their own, and can link a Workspace to another repository. Thus a source
 * counts only in these conditions:
 *
 * - It is of the active revision of the repository that the Workspace has now.
 *   The rows of an earlier repository stay until the next hydrate.
 * - GitHub confirms now that the connection on the row of that repository
 *   covers it. The stored binding can outlive the access, and the API takes
 *   the connection id on the Workspace from the member.
 *
 * Throws, so that the caller tries again, when only an update of the
 * Workspace in progress or an outage of GitHub hides an approval.
 */
export async function approvedPlainGitScopes(input: {
  orgId: string
  gitUrl: string
}): Promise<unknown[]> {
  const { rows, bound } = await withOrgDbContext(input.orgId, async (db) => ({
    rows: await db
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
    bound: await db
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
  }))
  const approved: unknown[] = []
  let retry: string | undefined
  for (const row of rows) {
    if (row.activeUrl !== row.workspaceUrl) continue
    if (!scopeNames(row.scope, input.gitUrl)) continue
    const url = normalizeWorkspaceRepositoryUrl(row.workspaceUrl)
    const githubConnectionId = bound.find(
      (repository) =>
        normalizeWorkspaceRepositoryUrl(repository.gitUrl) === url,
    )?.githubConnectionId
    const repoFullName = githubRepoFullNameFromWorkspaceUrl(url)
    if (!githubConnectionId || !repoFullName) continue
    if (row.revision !== row.activeSha) {
      retry = "The Workspace is updating its sources. Try again."
      continue
    }
    const coverage = await resolveRepoReadCoverage(
      input.orgId,
      parseEnv(process.env as Record<string, string | undefined>),
      { githubConnectionId, repoFullName },
    )
    if (coverage === "covers") approved.push(row.scope)
    if (coverage === "unknown")
      retry =
        "GitHub did not confirm the access to the Workspace repository. Try again."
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
  // The token of the org can read a gitlab.com repository, so a source that
  // no such person merged cannot change the commit that ctxpipe reads.
  const approved =
    url.startsWith(`${GITLAB_ORIGIN}/`) &&
    (await listInstalledGitlabConnections(input.orgId)).length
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
