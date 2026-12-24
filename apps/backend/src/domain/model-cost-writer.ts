import { randomUUID } from "node:crypto"

import { sql } from "drizzle-orm"

import { withOrgDbContext } from "../db/client.js"
import { organizationModelCosts } from "../db/schema/organization-model-costs.js"
import { sqlState } from "../observability/dbTrace.js"
import { log } from "../observability/logger.js"
import {
  type ModelCost,
  modelCosts,
} from "../observability/model-cost-spans.js"

/** The rows of this process. */
const writer = randomUUID()
let lastWrite: Promise<void> = Promise.resolve()

/**
 * Write the new model costs of this process (`ModelCostSpanProcessor`) to
 * `organization_model_costs`, after a write that still runs. The API and the
 * worker call it each minute, and once more when they stop: a crash loses at
 * most one minute. With no new cost it sends no SQL, so an idle preview
 * database can pause. It never rejects.
 */
export function writeModelCosts(): Promise<void> {
  lastWrite = lastWrite.then(writeNewTotals)
  return lastWrite
}

/** One transaction for each organization. The next write retries a failed one. */
async function writeNewTotals(): Promise<void> {
  // No model call runs for a day, so an older total is complete.
  const complete = Date.now() - 24 * 60 * 60 * 1000
  for (const [key, { hour, usd, writtenUsd }] of modelCosts)
    if (hour < complete && usd === writtenUsd) modelCosts.delete(key)
  const changed = [...modelCosts].filter(([, c]) => c.usd !== c.writtenUsd)
  const byOrg = Map.groupBy(changed, ([, cost]) => cost.orgId)
  for (const [orgId, totals] of byOrg)
    try {
      await writeOrgTotals(
        orgId,
        totals.map(([, cost]) => cost),
      )
    } catch (error) {
      const state = sqlState(error)
      // 23503: the foreign key. The organization was deleted.
      if (state === "23503") {
        for (const [key] of totals) modelCosts.delete(key)
        continue
      }
      log.error({
        step: "model-costs.write",
        message: "Model costs: the write failed. The next write tries again",
        sqlState: state,
      })
    }
}

async function writeOrgTotals(
  orgId: string,
  totals: ModelCost[],
): Promise<void> {
  // A call can end during the write: it is in the next one.
  const rows = totals.map((total) => ({ total, usd: total.usd }))
  await withOrgDbContext(orgId, (db) =>
    db
      .insert(organizationModelCosts)
      .values(
        rows.map(({ total, usd }) => ({
          orgId,
          hour: new Date(total.hour),
          stage: total.stage,
          writer,
          costUsd: usd,
        })),
      )
      .onConflictDoUpdate({
        target: [
          organizationModelCosts.orgId,
          organizationModelCosts.hour,
          organizationModelCosts.stage,
          organizationModelCosts.writer,
        ],
        set: { costUsd: sql`excluded.cost_usd` },
      }),
  )
  for (const { total, usd } of rows) total.writtenUsd = usd
}
