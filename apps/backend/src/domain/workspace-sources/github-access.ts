import { and, eq } from "drizzle-orm"

import type { Env } from "../../config/env.js"
import { withOrgDbContext } from "../../db/client.js"
import { workspaceSources } from "../../db/schema/workspace_sources.js"
import { findRepositoriesByNormalizedGitUrls } from "../../models/repositories.js"
import { recordSourceAccessCheck } from "../../models/workspace-sources.js"
import { ensureOrgRepositoryForGitUrl } from "../workspaces/ensure-org-repository.js"
import { normalizeWorkspaceRepositoryUrl } from "../workspaces/slug.js"
import { startFirstOrgIngestion } from "./first-ingestion.js"
import { githubSourceScopeRepositories } from "./providers/github.js"

function githubUrl(repositoryName: string): string {
  return normalizeWorkspaceRepositoryUrl(`https://github.com/${repositoryName}`)
}

const MISSING_START = "ctxpipe has no access to these repositories: "
const MISSING_END =
  ". Add them to the GitHub App installation of this connection."

/**
 * The repositories that the stored detail of the access check names, or null
 * when another check wrote the detail.
 */
export function missingRepositories(detail: string | null): string[] | null {
  return detail?.startsWith(MISSING_START) && detail.endsWith(MISSING_END)
    ? detail.slice(MISSING_START.length, -MISSING_END.length).split(", ")
    : null
}

/**
 * The access check of a GitHub source (ADR-050). GitHub mirrors no files:
 * hydrate links the repositories of each GitHub source, and the tip check
 * and the index clone them. So GitHub has no sync adapter, only this check.
 *
 * It binds the org repository row of each repository to the source's
 * connection when GitHub confirms read access, so the tip check and the index
 * read with that connection's token. GitHub clears the binding when the
 * connection cannot read the repository. The check names those repositories;
 * the row becomes `out_of_access`. It gives the repositories that the
 * connection reads: the caller starts their first ingestion
 * (`startFirstOrgIngestion`) after the row has its status, because a source
 * over the limit of the plan gets none. Call it inside the org context
 * (`withOrgIdContext`), as hydrate does.
 */
export async function checkGithubSourceAccess(input: {
  orgId: string
  connectionId: string
  scope: Record<string, unknown>
}): Promise<{
  issue: string | null
  readable: Array<{ id: string; ingested: boolean }>
}> {
  const repositories = githubSourceScopeRepositories(input.scope)
  const missing: string[] = []
  const readable: Array<{ id: string; ingested: boolean }> = []
  for (const { name } of repositories) {
    const repository = await ensureOrgRepositoryForGitUrl({
      orgId: input.orgId,
      gitUrl: githubUrl(name),
      githubConnectionId: input.connectionId,
    })
    if (repository?.coverage === "foreign") missing.push(name)
    if (repository?.coverage === "covers")
      readable.push({ id: repository.id, ingested: repository.ingested })
  }
  return {
    issue: missing.length
      ? `${MISSING_START}${missing.join(", ")}${MISSING_END}`
      : null,
    readable,
  }
}

/**
 * How long the hourly tip check waits before it checks an `out_of_access`
 * source again. A check that a person or a GitHub event requested does not
 * wait. GitHub can lose an event, so without the hourly check a source could
 * stay `out_of_access` until its next commit.
 */
const RECHECK_AFTER_MS = 6 * 60 * 60 * 1000

/**
 * The linked repositories (`<workspaceId> <url>`) that the tip check skips:
 * each repository of an `out_of_access` GitHub source that no connection can
 * read (its org repository row has no binding). A row last checked more than
 * six hours ago is checked again first, and a requested check reads each row
 * again. Call it inside the org context.
 */
export async function githubRepositoriesWithoutAccess(input: {
  orgId: string
  env: Env
  now: Date
  /** A person or a GitHub event requested the check. */
  requested: boolean
}): Promise<Set<string>> {
  const rows = await withOrgDbContext(input.orgId, (db) =>
    db
      .select()
      .from(workspaceSources)
      .where(
        and(
          eq(workspaceSources.provider, "github"),
          eq(workspaceSources.status, "out_of_access"),
        ),
      ),
  )
  const still: Array<{ workspaceId: string; urls: string[] }> = []
  for (const row of rows) {
    const repositories = githubSourceScopeRepositories(row.scope)
    if (!repositories.length) continue
    let detail = row.statusDetail
    if (
      row.connectionId &&
      (input.requested ||
        input.now.getTime() - row.updatedAt.getTime() >= RECHECK_AFTER_MS)
    ) {
      const { issue, readable } = await checkGithubSourceAccess({
        orgId: input.orgId,
        connectionId: row.connectionId,
        scope: row.scope,
      })
      detail = issue
      await recordSourceAccessCheck({
        orgId: input.orgId,
        id: row.id,
        revision: row.revision,
        issue,
      })
      for (const repository of readable)
        await startFirstOrgIngestion({
          orgId: input.orgId,
          repository,
          step: "workspace_sources.github.enqueue_first_ingestion",
        })
    }
    if (detail)
      still.push({
        workspaceId: row.workspaceId,
        urls: repositories.map(({ name }) => githubUrl(name)),
      })
  }
  const unbound = new Set(
    (
      await withOrgDbContext(input.orgId, () =>
        findRepositoriesByNormalizedGitUrls(still.flatMap((row) => row.urls)),
      )
    )
      .filter((repository) => repository.githubConnectionId === null)
      .map((repository) => normalizeWorkspaceRepositoryUrl(repository.gitUrl)),
  )
  return new Set(
    still.flatMap((row) =>
      row.urls
        .filter((url) => unbound.has(url))
        .map((url) => `${row.workspaceId} ${url}`),
    ),
  )
}
