import type { Env } from "../../config/env.js"
import { formatUnknownError } from "../../db/transientDbRetry.js"
import {
  listConnectionSourceRows,
  recordSourceAccessCheck,
} from "../../models/workspace-sources.js"
import { getLogger } from "../../observability/logger.js"
import { SOURCE_ADAPTERS } from "./adapter.js"
import { enqueueConnectionSourcesSync } from "./enqueue.js"
import { SOURCE_SCOPES, type SourceProvider } from "./sources-file.js"

/**
 * Give a connection that has its access back its sources back. A sync reads
 * only `ok` sources, so this checks each source that lost its access, and then
 * starts a sync. A failure is logged: the connection itself is good, and the
 * daily sync is the next try.
 */
export async function resumeConnectionSources(input: {
  orgId: string
  connectionId: string
  provider: SourceProvider
  env: Env
  /**
   * `restored`: sync only when a source has its access back, so that a request
   * that a person can repeat does not queue a sync each time.
   */
  sync: "always" | "restored"
}): Promise<void> {
  const { orgId, connectionId, provider, env } = input
  const adapter = SOURCE_ADAPTERS[provider]
  const logFailure = (error: unknown) =>
    getLogger().warn("The sources of a connection did not resume", {
      step: "workspace_sources.resume",
      connectionId,
      error: formatUnknownError(error),
    })
  let hasRestored = false
  try {
    const lost = await listConnectionSourceRows({
      orgId,
      connectionId,
      status: "out_of_access",
    })
    for (const { source } of lost) {
      const scope = SOURCE_SCOPES[provider].schema.safeParse(source.scope)
      if (!scope.success || !adapter?.checkAccess) continue
      try {
        const problem = await adapter.checkAccess({
          orgId,
          connectionId,
          scope: scope.data,
          env,
        })
        if (typeof problem === "string") continue
        await recordSourceAccessCheck({
          orgId,
          id: source.id,
          revision: source.revision,
          status: "ok",
          statusDetail: problem?.okDetail ?? null,
        })
        hasRestored = true
      } catch (error) {
        // One source must not stop the sync of the others.
        logFailure(error)
      }
    }
    if (input.sync === "restored" && !hasRestored) return
    // Not "Sync now": that one starts nothing within a minute of the last.
    await enqueueConnectionSourcesSync({
      orgId,
      connectionId,
      provider,
      manual: true,
    })
  } catch (error) {
    logFailure(error)
  }
}
