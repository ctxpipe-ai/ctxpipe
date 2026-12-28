import { enqueueConnectionSourcesSync } from "../../domain/workspace-sources/enqueue.js"
import {
  listConnectionSourceRows,
  recordSourceAccessCheck,
} from "../../models/workspace-sources.js"

/**
 * After a reconnect: start a sync of the connection at once, also for each
 * source that the old token could not read. A sync reads only `ok` sources,
 * so each `out_of_access` source becomes `ok` first. The sync then checks it:
 * its failure counts stay on the connection, so an item that is still missing
 * puts the source out of access again.
 */
export async function resumeDatadogSources(input: {
  orgId: string
  connectionId: string
}): Promise<void> {
  const rows = await listConnectionSourceRows({
    ...input,
    status: "out_of_access",
  })
  for (const { source } of rows)
    await recordSourceAccessCheck({
      orgId: input.orgId,
      id: source.id,
      revision: source.revision,
      status: "ok",
      statusDetail: null,
    })
  const ready = await listConnectionSourceRows({ ...input, status: "ok" })
  // Not "Sync now": that queues nothing in the minute after its last click,
  // which can be the sync that found the refused token.
  if (ready.length)
    await enqueueConnectionSourcesSync({
      ...input,
      provider: "datadog",
      manual: true,
    })
}
