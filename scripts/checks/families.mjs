import { readFileSync } from "node:fs"

import { builds } from "./builds.mjs"
import { listEvals, runEvals } from "./evals.mjs"
import { listVitest, runVitest } from "./lanes.mjs"
import { prerequisiteInputs, withNeeds } from "./prerequisites.mjs"
import { listProjects, runProjects } from "./projects.mjs"
import { listStorybook, runStorybook, storybookArtifact } from "./storybook.mjs"

// Each check family: how it lists its checks and how it runs them. A runner
// takes the checks of its family (and the trace directory, if any) and
// returns `{ records, traced?, traceFailed? }`.
export const runners = {
  vitest: runVitest,
  storybook: runStorybook,
  typecheck: runProjects,
  lint: runProjects,
  policy: runProjects,
  build: runProjects,
  cargo: runProjects,
  eval: runEvals,
}

// The checks with `portable` removed from each id in `denied`.
export const markPortable = (checks, denied) =>
  checks.map(({ portable, ...check }) =>
    portable && !denied.has(check.id) ? { ...check, portable } : check,
  )

export async function listChecks() {
  const lists = await Promise.all([
    listVitest(),
    listStorybook(),
    listProjects(),
    listEvals(),
  ])
  // The checks that the nightly audit found not portable: their result
  // differed between platforms (the factory store report, NOT PORTABLE).
  // Each entry gives its reason.
  const denied = new Set(
    Object.keys(
      JSON.parse(
        readFileSync(new URL("non-portable.json", import.meta.url), "utf8"),
      ),
    ),
  )
  // The key of a check holds the code of each of its prerequisites
  // (prerequisiteInputs), and of no other prerequisite. A stochastic check
  // has no key, and its inputs can be the exact files that select it
  // (`selectBy`), so it gets no such input.
  const checks = markPortable(lists.flat(), denied).map((check) => {
    if (!check.prerequisites) return check
    const prerequisites = withNeeds(check.prerequisites)
    if (check.stochastic) return { ...check, prerequisites }
    return {
      ...check,
      prerequisites,
      inputs: [
        ...new Set([...check.inputs, ...prerequisiteInputs(prerequisites)]),
      ],
    }
  })
  checks.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return { schemaVersion: 1, checks, artifacts: [storybookArtifact], builds }
}
