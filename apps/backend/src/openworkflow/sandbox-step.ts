import { IngestSandboxSlotsFull } from "../domain/workspaces/conversation-sandbox-lifecycle.js"

/** The output of a step that found no free sandbox. */
type SlotsFull = { sandboxSlotsFull: true }

type SandboxStepConfig = {
  name: string
  retryPolicy?: { maximumAttempts: number }
}

/** The part of the OpenWorkflow `step` that a sandbox step uses. */
export type SandboxStepApi = {
  run: <O>(config: SandboxStepConfig, fn: () => Promise<O>) => Promise<O>
  sleep: (name: string, duration: "2 minutes") => Promise<void>
}

/**
 * One workflow step that can start an ingest sandbox. When no sandbox is
 * free (`IngestSandboxSlotsFull`), the step ends with no error and no retry.
 * The run then sleeps and does the step again, so a run that waits for a
 * sandbox holds no worker slot. `fn` gets the name of its step: after a wait,
 * that name and the output are not those of the first try. So do not use it
 * for a step whose output another reader finds by its name.
 *
 * The wait is the same each time: a wait that grows lets a new shard take
 * each free sandbox before an old one (ADR-052). One wait is two step
 * attempts, and a run can have 1,000, so two minutes let a run wait for
 * more than 12 hours.
 */
export async function runSandboxStep<T>(
  step: SandboxStepApi,
  config: SandboxStepConfig,
  fn: (name: string) => Promise<T>,
): Promise<T> {
  for (let wait = 0; ; wait++) {
    const stepName = wait === 0 ? config.name : `${config.name}:wait-${wait}`
    const result = await step.run(
      { ...config, name: stepName },
      async (): Promise<T | SlotsFull> => {
        try {
          return await fn(stepName)
        } catch (error) {
          if (error instanceof IngestSandboxSlotsFull)
            return { sandboxSlotsFull: true }
          throw error
        }
      },
    )
    if (!isSlotsFull(result)) return result
    await step.sleep("await-ingest-sandbox", "2 minutes")
  }
}

function isSlotsFull(result: unknown): result is SlotsFull {
  return (
    typeof result === "object" &&
    result !== null &&
    "sandboxSlotsFull" in result
  )
}
