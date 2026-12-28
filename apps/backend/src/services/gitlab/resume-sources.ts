import type { Env } from "../../config/env.js"
import { requestConnectionSourcesSync } from "../../domain/workspace-sources/enqueue.js"
import { gitlabSourceScopeSchema } from "../../domain/workspace-sources/providers/gitlab.js"
import { applySourceLimit } from "../../domain/workspace-sources/source-limit.js"
import {
  listConnectionSourceRows,
  recordSourceAccessCheck,
} from "../../models/workspace-sources.js"
import { gitlabSourceAdapter } from "./workspace-source-adapter.js"

/**
 * After a reconnect: check again each mirror source that the old token could
 * not read, and start a sync of the connection. A sync reads only `ok`
 * sources, so without the check such a source waits for its next commit.
 * Call it inside the org context, as `applySourceLimit`.
 */
export async function resumeGitlabSources(input: {
  orgId: string
  connectionId: string
  env: Env
}): Promise<void> {
  const { orgId, connectionId, env } = input
  const rows = await listConnectionSourceRows({
    orgId,
    connectionId,
    status: "out_of_access",
  })
  for (const { source } of rows) {
    const scope = gitlabSourceScopeSchema.safeParse(source.scope).data
    if (!scope) continue
    const detail = await gitlabSourceAdapter.checkAccess?.({
      orgId,
      connectionId,
      scope,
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
