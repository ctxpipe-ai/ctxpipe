import type { Env } from "../../config/env.js"
import {
  listConnectionSourceRows,
  recordSourceAccessCheck,
} from "../../models/workspace-sources.js"
import type { SourceAdapter } from "./adapter.js"
import { requestConnectionSourcesSync } from "./enqueue.js"
import { applySourceLimit } from "./source-limit.js"
import { SOURCE_SCOPES } from "./sources-file.js"
import { workspaceRepositoryCoverage } from "./workspace-approval.js"

/**
 * After a reconnect: check again each mirror source that the old token could
 * not read, and start a sync of the connection. A sync reads only `ok`
 * sources, so without the check such a source waits for its next commit.
 * Call it inside the org context, as `applySourceLimit`.
 */
export async function resumeConnectionSources<
  S extends Record<string, unknown>,
>(input: {
  adapter: SourceAdapter<S>
  orgId: string
  connectionId: string
  env: Env
}): Promise<void> {
  const { adapter, orgId, connectionId, env } = input
  const rows = await listConnectionSourceRows({
    orgId,
    connectionId,
    status: "out_of_access",
  })
  for (const { source, ...workspace } of rows) {
    if (adapter.needsCoveredWorkspace) {
      const url = workspace.workspaceRepositoryUrl
      // The rows of an earlier repository of the Workspace wait for the next
      // hydrate, which checks the new one.
      if (workspace.activeProjectionUrl !== url) continue
      if ((await workspaceRepositoryCoverage({ orgId, url })) !== "covers")
        continue
    }
    const { data } = SOURCE_SCOPES[adapter.provider].schema.safeParse(
      source.scope,
    )
    if (!data) continue
    const detail = await adapter.checkAccess?.({
      orgId,
      connectionId,
      scope: data as S,
      env,
    })
    await recordSourceAccessCheck({
      orgId,
      id: source.id,
      revision: source.revision,
      issue: typeof detail === "string" ? detail : null,
    })
  }
  // Under a source limit, a source that the token can read now waits for its
  // place (ADR-083).
  if (rows.length) await applySourceLimit(orgId)
  await requestConnectionSourcesSync({ orgId, connectionId, now: new Date() })
}
