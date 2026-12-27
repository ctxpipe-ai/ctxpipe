import type { Env } from "../../config/env.js"
import { enqueueConnectionSourcesSync } from "../../domain/workspace-sources/enqueue.js"
import { datadogSourceScopeSchema } from "../../domain/workspace-sources/providers/datadog.js"
import {
  listConnectionSourceRows,
  recordSourceAccessCheck,
} from "../../models/workspace-sources.js"
import { datadogSourceAdapter } from "./workspace-source-adapter.js"

/**
 * After a reconnect: check again each source that the old token could not
 * read, and start a sync of the connection. A sync reads only `ok` sources,
 * so without the check such a source waits for its next commit.
 */
export async function resumeDatadogSources(input: {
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
    const scope = datadogSourceScopeSchema.safeParse(source.scope).data
    if (!scope) continue
    const detail = await datadogSourceAdapter.checkAccess?.({
      orgId,
      connectionId,
      scope,
      env,
    })
    await recordSourceAccessCheck({
      orgId,
      id: source.id,
      revision: source.revision,
      status: typeof detail === "string" ? "out_of_access" : "ok",
      statusDetail: typeof detail === "string" ? detail : null,
    })
  }
  const ready = await listConnectionSourceRows({
    orgId,
    connectionId,
    status: "ok",
  })
  // Not "Sync now": that queues nothing in the minute after its last click,
  // which can be the sync that found the refused token.
  if (ready.length)
    await enqueueConnectionSourcesSync({
      orgId,
      connectionId,
      provider: "datadog",
      manual: true,
    })
}
