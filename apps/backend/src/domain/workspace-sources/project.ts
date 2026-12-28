import { eq } from "drizzle-orm"

import type { Env } from "../../config/env.js"
import { withOrgDbContext } from "../../db/client.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { listOrgConnections } from "../../models/org-connections.js"
import { getOrganizationPlan } from "../../models/organization-plan.js"
import {
  listWorkspaceSourceRows,
  replaceWorkspaceSourceRows,
} from "../../models/workspace-sources.js"
import { listGithubRepositoryRenames } from "../../models/workspace-write-jobs.js"
import { SOURCE_ADAPTERS, type SourceAdapter } from "./adapter.js"
import { unconvertedEntryIds } from "./convert-to-files.js"
import { linkPlainGitSource } from "./first-ingestion.js"
import {
  checkGithubSourceAccess,
  startGithubSourceIngestions,
} from "./github-access.js"
import {
  planSourceRows,
  type SourceAccessCheck,
  type SourceFileBlob,
} from "./projection-plan.js"
import { sourceRepositoryUrls } from "./providers/git.js"
import type { SourceProvider } from "./sources-file.js"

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
  const sourceLimit =
    (await getOrganizationPlan(input.orgId))?.sourceLimit ?? null
  // Under a limit, a repository is ingested only after its source has a
  // place, so the access check does not start the ingestion.
  const startAfterProjection =
    sourceLimit !== null || previous.some((row) => row.status === "over_limit")
  const checkAccess: SourceAccessCheck = async (entry) => {
    if (!entry.connectionId) return null
    const source = {
      orgId: input.orgId,
      connectionId: entry.connectionId,
      scope: entry.scope,
    }
    // GitHub mirrors no files, so it has no sync adapter, only this check.
    if (entry.provider === "github")
      return checkGithubSourceAccess({
        ...source,
        startIngestions: !startAfterProjection,
      })
    return (
      adapters[entry.provider]?.checkAccess?.({ ...source, env: input.env }) ??
      null
    )
  }
  const [workspace] = await withOrgDbContext(input.orgId, (db) =>
    db
      .select({ url: workspaces.workspaceRepositoryUrl })
      .from(workspaces)
      .where(eq(workspaces.id, input.workspaceId)),
  )
  const renames = await listGithubRepositoryRenames(input)
  const planned = await planSourceRows({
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
  const { rows, resumed, ...projected } = await replaceWorkspaceSourceRows({
    orgId: input.orgId,
    workspaceId: input.workspaceId,
    revision: input.revision,
    rows: planned,
    movedFrom: unconvertedEntryIds(input.files ?? []),
    renames,
    sourceLimit,
  })
  // A plain git source has no connection, so it has no access check. Link
  // its repository after the rows name it, so that its first ingestion
  // finds the source path.
  for (const row of rows) {
    if (row.status !== "ok") continue
    if (row.provider === "github" && startAfterProjection)
      await startGithubSourceIngestions({
        orgId: input.orgId,
        scope: row.scope,
        resumed: resumed.includes(row.sourceKey),
      })
    if (row.provider === "git")
      await linkPlainGitSource({
        orgId: input.orgId,
        scope: row.scope,
        previousScope: previous.find(
          (before) =>
            before.sourceKey === row.sourceKey && before.provider === "git",
        )?.scope,
        resumed: resumed.includes(row.sourceKey),
      })
  }
  const overLimit = rows
    .filter((row) => row.status === "over_limit")
    .flatMap(sourceRepositoryUrls)
  return {
    ...projected,
    // The follow-ups read the same renames (CTX-1752).
    renames,
    // Hydrate starts no backfill of these repositories.
    ...(overLimit.length ? { overLimit } : {}),
  }
}
