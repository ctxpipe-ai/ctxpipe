import { sql } from "drizzle-orm"

import { withOrgDbContext } from "../db/client.js"
import { organizationModelCosts } from "../db/schema/organization-model-costs.js"
import { sqlState } from "../observability/dbTrace.js"
import { log } from "../observability/logger.js"
import {
  addModelCost,
  type ModelCost,
  takeModelCosts,
} from "../observability/model-cost-spans.js"

let lastWrite: Promise<void> = Promise.resolve()

/**
 * Write the model costs that wait (`ModelCostSpanProcessor`) to
 * `organization_model_costs`, after a write that still runs. The API and the
 * worker call it each minute, and once more when they stop: a crash loses at
 * most one minute. With no new cost it sends no SQL, so an idle preview
 * database can pause. It never rejects.
 */
export function writeModelCosts(): Promise<void> {
  lastWrite = lastWrite.then(writeWaitingCosts)
  return lastWrite
}

/**
 * One transaction for each organization. The costs of a failed write wait for
 * the next one, except when the organization no longer exists.
 * When only the reply of a commit is lost, the next write counts it again.
 */
async function writeWaitingCosts(): Promise<void> {
  const byOrg = Map.groupBy(takeModelCosts(), (cost) => cost.orgId)
  for (const [orgId, costs] of byOrg)
    await writeOrgModelCosts(orgId, costs).catch((error: unknown) => {
      const state = sqlState(error)
      // 23503: the foreign key. The organization was deleted.
      if (state === "23503") return
      for (const cost of costs) addModelCost(cost)
      log.error({
        step: "model-costs.write",
        message: "Model costs: the write failed. The next write tries again",
        sqlState: state,
      })
    })
}

async function writeOrgModelCosts(
  orgId: string,
  costs: ModelCost[],
): Promise<void> {
  await withOrgDbContext(orgId, (db) =>
    db
      .insert(organizationModelCosts)
      .values(
        costs.map(({ hour, stage, usd }) => ({
          orgId,
          hour: new Date(hour),
          stage,
          costUsd: usd,
        })),
      )
      .onConflictDoUpdate({
        target: [
          organizationModelCosts.orgId,
          organizationModelCosts.hour,
          organizationModelCosts.stage,
        ],
        set: {
          costUsd: sql`${organizationModelCosts.costUsd} + excluded.cost_usd`,
        },
      }),
  )
}
