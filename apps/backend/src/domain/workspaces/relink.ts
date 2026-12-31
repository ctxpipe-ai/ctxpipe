import { sql } from "drizzle-orm"

import { workspaces } from "../../db/schema/workspaces.js"
import type { WorkspaceWriteProbe } from "./write-status.js"

/**
 * A changed remote URL, connection or root folder starts a new desired
 * generation. The database counts, so that two relinks at the same time do not
 * get the same number.
 */
export function nextRelinkFields(write?: WorkspaceWriteProbe) {
  return {
    desiredGeneration: sql`${workspaces.desiredGeneration} + 1`,
    desiredSha: null,
    desiredDefaultBranch: null,
    hydrateStatus: "pending",
    hydrateError: null,
    writeStatus: write?.writeStatus ?? "unknown",
    readOnlyReason: write?.readOnlyReason ?? null,
  }
}
