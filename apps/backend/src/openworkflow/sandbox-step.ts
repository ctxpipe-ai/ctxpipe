import { IngestSandboxSlotsFull } from "../domain/workspaces/conversation-sandbox-lifecycle.js"

/** The output of a step that found no free sandbox. */
type SlotsFull = { sandboxSlotsFull: true }

/** The part of the OpenWorkflow `step` that a sandbox step uses. */
export type SandboxStepApi<C> = {
  run: <O>(config: C & { name: string }, fn: () => Promise<O>) => Promise<O>
  sleep: (name: string, duration: "2 minutes") => Promise<void>
}

/**
 * One workflow step that can start an ingest sandbox. When no sandbox is
 * free (`IngestSandboxSlotsFull`), the step ends with no error and no retry.
 * The run then sleeps and does the step again, so a run that waits for a
 * sandbox holds no worker slot. `fn` gets the name of its step.
 *
 * The wait is the same each time: a wait that grows lets a new shard take
 * each free sandbox before an old one (ADR-052). One wait is two step
 * attempts, and a run can have 1,000, so two minutes let a run wait for
 * more than 12 hours.
 */
export async function runSandboxStep<T, C extends object>(
  step: SandboxStepApi<C>,
  { name, ...config }: C & { name: string },
  fn: (name: string) => Promise<T>,
): Promise<T> {
  for (let wait = 0; ; wait++) {
    const stepName = wait === 0 ? name : `${name}:wait-${wait}`
    const result = await step.run(
      { ...config, name: stepName } as unknown as C & { name: string },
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
