import {
  billingIsOn,
  getOrganizationPlan,
} from "../models/organization-plan.js"
import { ow } from "./client.js"

/** The steps that the pause uses; openworkflow does not export its type. */
type PauseStep = {
  run<T>(config: { name: string }, fn: () => Promise<T>): Promise<T>
  waitForSignal(options: {
    name: string
    signal: string
    timeout: "1 day"
  }): Promise<unknown>
}

const resumedSignal = (orgId: string) => `ingestion-resumed:${orgId}`

export async function isIngestionPaused(orgId: string): Promise<boolean> {
  return (await getOrganizationPlan(orgId))?.state === "ingestion_paused"
}

/** {@link isIngestionPaused} as a step. With billing off there is no step. */
export async function ingestionPausedStep(
  step: Pick<PauseStep, "run">,
  orgId: string,
): Promise<boolean> {
  return (
    billingIsOn() &&
    step.run({ name: "read-ingestion-pause" }, () => isIngestionPaused(orgId))
  )
}

/**
 * Hold a run that ingests or syncs while the plan of its organization pauses
 * ingestion (ADR-083). A run that waits has no worker slot and keeps its
 * input, so no change is lost. The end of the pause wakes it. The timeout
 * covers a signal that came between the read and the wait.
 */
export async function waitWhileIngestionPaused(
  step: PauseStep,
  orgId: string,
): Promise<void> {
  while (await ingestionPausedStep(step, orgId))
    await step.waitForSignal({
      name: "await-ingestion-resumed",
      signal: resumedSignal(orgId),
      timeout: "1 day",
    })
}

/** Wake each run that {@link waitWhileIngestionPaused} holds. */
export async function resumePausedIngestion(orgId: string): Promise<void> {
  await ow.sendSignal({ signal: resumedSignal(orgId) })
}
