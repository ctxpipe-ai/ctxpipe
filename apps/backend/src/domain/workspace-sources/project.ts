import { eq } from "drizzle-orm"

import type { Env } from "../../config/env.js"
import { withOrgDbContext } from "../../db/client.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { listOrgConnections } from "../../models/org-connections.js"
import {
  clearMissedChanges,
  listWorkspaceSourceRows,
  replaceWorkspaceSourceRows,
} from "../../models/workspace-sources.js"
import { listGithubRepositoryRenames } from "../../models/workspace-write-jobs.js"
import { SOURCE_ADAPTERS, type SourceAdapter } from "./adapter.js"
import { unconvertedEntryIds } from "./convert-to-files.js"
import {
  linkPlainGitSource,
  startFirstOrgIngestion,
} from "./first-ingestion.js"
import { checkGithubSourceAccess } from "./github-access.js"
import {
  planSourceRows,
  type SourceAccessCheck,
  type SourceFileBlob,
} from "./projection-plan.js"
import { sourceRepositoryUrls } from "./providers/git.js"
import type { SourceProvider } from "./sources-file.js"
import { sourceApproval, WORKSPACE_NOT_COVERED } from "./workspace-approval.js"

/**
 * Project the sources of one Workspace revision into `workspace_sources`:
 * each file under `sources/` and, until the conversion is done (CTX-721
 * T11), each entry of `.ctxpipe/sources.yaml`. Hydrate reads `text` and
 * `files` in its one tree fetch. The rows of the previous revision decide
 * the winner of a conflict across sources. Running it again for the same
 * revision changes nothing.
 */
export async function projectWorkspaceSources(input: {
  orgId: string
  workspaceId: string
  revision: string
  /**
   * The repository that `text` and `files` came from. The Workspace can have
   * another one by now. Without it, a source that needs a covered Workspace is
   * not approved.
   */
  repositoryUrl?: string
  /** The text of `.ctxpipe/sources.yaml`, or null when it is absent. */
  text: string | null
  /** Every blob under `sources/` at the revision. */
  files?: ReadonlyArray<SourceFileBlob>
  /** The `repositories/*.md` files that cannot move, with the reason. */
  leftoverFiles?: ReadonlyArray<{ path: string; reason: string }>
  env: Env
  adapters?: Partial<Record<SourceProvider, SourceAdapter>>
}) {
  const adapters = input.adapters ?? SOURCE_ADAPTERS
  const text = input.text
  const connections = new Map(
    (await listOrgConnections(input.orgId)).map((connection) => [
      connection.id,
      { id: connection.id, type: connection.type },
    ]),
  )
  const previous = await listWorkspaceSourceRows({
    orgId: input.orgId,
    workspaceId: input.workspaceId,
  })
  const readable = new Map<
    string,
    Awaited<ReturnType<typeof checkGithubSourceAccess>>["readable"]
  >()
  let approval: Awaited<ReturnType<typeof sourceApproval>> | undefined
  const checkAccess: SourceAccessCheck = async (entry) => {
    if (!entry.connectionId) return null
    const source = {
      orgId: input.orgId,
      connectionId: entry.connectionId,
      scope: entry.scope,
    }
    // GitHub mirrors no files, so it has no sync adapter, only this check.
    if (entry.provider === "github") {
      const access = await checkGithubSourceAccess(source)
      readable.set(entry.key, access.readable)
      return access.issue
    }
    const adapter = adapters[entry.provider]
    if (adapter?.needsCoveredWorkspace) {
      approval ??= await sourceApproval(input.orgId, {
        workspaceUrl: workspace?.url ?? "",
        activeUrl: input.repositoryUrl ?? null,
        activeSha: input.revision,
        revision: input.revision,
      })
      if (approval.retry) throw new Error(approval.retry)
      if (!approval.approved) return WORKSPACE_NOT_COVERED
    }
    return adapter?.checkAccess?.({ ...source, env: input.env }) ?? null
  }
  const [workspace] = await withOrgDbContext(input.orgId, (db) =>
    db
      .select({ url: workspaces.workspaceRepositoryUrl })
      .from(workspaces)
      .where(eq(workspaces.id, input.workspaceId)),
  )
  const renames = await listGithubRepositoryRenames(input)
  const rows = await planSourceRows({
    text,
    files: input.files,
    connections,
    checkAccess,
    leftoverFiles: input.leftoverFiles,
    workspaceUrl: workspace?.url ?? null,
    previousRows: previous,
    renames,
    managedPaths: (entry) =>
      adapters[entry.provider]?.managedPaths(entry.scope) ?? [],
  })
  const projected = await replaceWorkspaceSourceRows({
    orgId: input.orgId,
    workspaceId: input.workspaceId,
    revision: input.revision,
    rows,
    movedFrom: unconvertedEntryIds(input.files ?? []),
    renames,
  })
  // Only the stored rows have the status after the source limit. A
  // repository gets its first ingestion after the rows name it, so that the
  // ingestion finds the source path.
  const stored = await listWorkspaceSourceRows({
    orgId: input.orgId,
    workspaceId: input.workspaceId,
  })
  for (const row of stored) {
    const missedChanges = row.status === "ok" && row.missedChanges
    if (row.status === "ok" || row.status === "out_of_access")
      for (const repository of readable.get(row.sourceKey) ?? [])
        await startFirstOrgIngestion({
          orgId: input.orgId,
          repository,
          missedChanges,
          step: "workspace_sources.github.enqueue_first_ingestion",
        })
    // A plain git source has no connection, so it has no access check.
    if (row.provider === "git" && row.status === "ok")
      await linkPlainGitSource({
        orgId: input.orgId,
        scope: row.scope,
        previousScope: previous.find(
          (before) =>
            before.sourceKey === row.sourceKey && before.provider === "git",
        )?.scope,
        missedChanges,
      })
  }
  const resumed = stored.filter(
    (row) => row.status === "ok" && row.missedChanges,
  )
  await clearMissedChanges(
    input.orgId,
    resumed.map((row) => row.id),
  )
  const overLimit = stored
    .filter((row) => row.status === "over_limit")
    .flatMap(sourceRepositoryUrls)
  return {
    ...projected,
    // The follow-ups read the same renames (CTX-1752).
    renames,
    // Hydrate starts no backfill of the repositories over the limit, and a
    // new backfill of the repositories that come back from it.
    ...(overLimit.length ? { overLimit } : {}),
    ...(resumed.length
      ? { resumed: resumed.flatMap(sourceRepositoryUrls) }
      : {}),
  }
}
