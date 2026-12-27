import { enqueueConnectionSourcesSync } from "../../domain/workspace-sources/enqueue.js"
import {
  listConnectionSourceRows,
  recordSourceAccessCheck,
} from "../../models/workspace-sources.js"

/**
 * After a reconnect: start a sync of the connection at once, also for each
 * source that the old key could not read. A sync reads only `ok` sources, so
 * each `out_of_access` source becomes `ok` first. The failure counts stay on
 * the connection, so an item that is still missing puts the source out of
 * access again.
 */
export async function resumeClaudeSources(input: {
  orgId: string
  connectionId: string
}): Promise<void> {
  const rows = (await listConnectionSourceRows(input)).map((row) => row.source)
  for (const source of rows)
    if (source.status === "out_of_access")
      await recordSourceAccessCheck({
        orgId: input.orgId,
        id: source.id,
        revision: source.revision,
        status: "ok",
        statusDetail: null,
      })
  // Not "Sync now": that queues nothing in the minute after its last click,
  // which can be the sync that found the refused key.
  if (rows.some(({ status }) => status === "ok" || status === "out_of_access"))
    await enqueueConnectionSourcesSync({
      ...input,
      provider: "claude",
      manual: true,
    })
}
