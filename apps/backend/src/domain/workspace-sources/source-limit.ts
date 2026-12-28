import { createHash } from "node:crypto"

import {
  billingIsOn,
  getOrganizationPlan,
} from "../../models/organization-plan.js"
import { enforceSourceLimit } from "../../models/workspace-sources.js"
import { log } from "../../observability/logger.js"
import { enqueueWorkspaceHydrate } from "../../openworkflow/enqueue-workspace-hydrate.js"

/**
 * Bring the sources of all Workspaces of an organization in line with the
 * source limit of its plan (ADR-083). A source that lost its place stops here.
 * A source that has a place now waits for a projection of its Workspace, which
 * checks its access and starts its ingestion. The hour in the key gives a
 * projection that failed one more try each hour. Call it inside the org
 * context (`withOrgIdContext`), as the tip check does.
 */
export async function applySourceLimit(orgId: string): Promise<void> {
  if (!billingIsOn()) return
  const plan = await getOrganizationPlan(orgId)
  const startable = await enforceSourceLimit({
    orgId,
    limit: plan?.sourceLimit ?? null,
  })
  for (const workspaceId of new Set(startable.map((row) => row.workspaceId))) {
    const ids = startable
      .filter((row) => row.workspaceId === workspaceId)
      .map((row) => row.id)
    const sources = createHash("sha256")
      .update(ids.join())
      .digest("hex")
      .slice(0, 16)
    const hour = new Date().toISOString().slice(0, 13)
    await enqueueWorkspaceHydrate(
      { orgId, workspaceId },
      {
        error: (error) =>
          log.error({
            step: "workspace_sources.source_limit",
            workspaceId,
            message: error.message,
          }),
      },
      {
        reproject: true,
        idempotencyKey: (revision) =>
          `source-limit:${workspaceId}:${revision.sha}:${sources}:${hour}`,
      },
    )
  }
}
