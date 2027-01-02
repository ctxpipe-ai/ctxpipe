import type { RetryPolicy } from "openworkflow"

import type { Step } from "./defineObservedWorkflow.js"

/**
 * Runs `pass` each hour until two passes in a row find nothing. A step that
 * was in progress at the cancel of its run can still write. An ingest shard
 * has a limit of 60 minutes; the other steps are not checked. A later pass
 * deletes a late row. One empty pass is not enough: a pass that crashed after
 * its deletes finds nothing at its retry. When the 24th pass or a later one
 * still finds something, it throws `stillFound`.
 */
export async function hourlyPasses(
  step: Pick<Step, "run" | "sleep">,
  {
    name,
    retryPolicy,
    pass,
    stillFound,
  }: {
    /** In the names of the steps: `delete-<name>-<n>` and `await-<name>-<n>`. */
    name: string
    retryPolicy: Partial<RetryPolicy>
    pass: () => Promise<boolean>
    stillFound: string
  },
): Promise<void> {
  for (let n = 1, empty = 0; ; n++) {
    const found = await step.run(
      { name: `delete-${name}-${n}`, retryPolicy },
      pass,
    )
    empty = found ? 0 : empty + 1
    if (empty === 2) return
    if (found && n >= 24) throw new Error(stillFound)
    await step.sleep(`await-${name}-${n}`, "1 hour")
  }
}
