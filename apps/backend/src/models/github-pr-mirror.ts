import { withOrgDbContext } from "../db/client.js"
import { earlierRepositoryUrls } from "../domain/workspace-sources/repository-renames.js"
import { normalizeWorkspaceRepositoryUrl } from "../domain/workspaces/slug.js"
import { listLinkedRepositoryPins } from "./workspace-source-state.js"
import { listGithubRepositoryRenames } from "./workspace-write-jobs.js"

/**
 * Workspaces in this org whose linked repositories include `gitUrl`. Merged
 * pull requests of that repository are mirrored into each of them. A
 * Workspace whose rename commit names `gitUrl`, and whose links still have
 * an earlier name, is in the list too: hydrate did not project the rename
 * yet (CTX-1752).
 */
export async function listGithubPrMirrorWorkspaceIds(input: {
  orgId: string
  gitUrl: string
  /** Also a rename job that did not land yet (for a second rename). */
  pendingRenames?: true
}): Promise<string[]> {
  // The projection stores linked URLs normalized, so equality is the URL match.
  const gitUrl = normalizeWorkspaceRepositoryUrl(input.gitUrl)
  const pins = await withOrgDbContext(input.orgId, (db) =>
    listLinkedRepositoryPins(db, { orgId: input.orgId }),
  )
  const renames = await listGithubRepositoryRenames({
    orgId: input.orgId,
    ...(input.pendingRenames ? { pending: true as const } : {}),
  })
  const names = (workspaceId: string) => [
    gitUrl,
    ...earlierRepositoryUrls(
      renames.filter((rename) => rename.workspaceId === workspaceId),
      gitUrl,
    ),
  ]
  return [
    ...new Set(
      pins
        .filter((pin) => names(pin.workspaceId).includes(pin.gitUrl))
        .map((pin) => pin.workspaceId),
    ),
  ].sort()
}

/** Each linked repository of this org, per Workspace that links it. */
export async function listGithubMirrorLinks(
  orgId: string,
): Promise<Array<{ workspaceId: string; gitUrl: string }>> {
  const pins = await withOrgDbContext(orgId, (db) =>
    listLinkedRepositoryPins(db, { orgId }),
  )
  return pins.map((pin) => ({
    workspaceId: pin.workspaceId,
    gitUrl: pin.gitUrl,
  }))
}
