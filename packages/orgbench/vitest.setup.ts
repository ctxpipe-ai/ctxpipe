import { prepare } from "../../scripts/checks/prerequisites.mjs"

/**
 * Before any test file starts, the `kingfisher` prerequisite installs the
 * pinned secret scrubber of the judge and sets ORGBENCH_SCRUBBER.
 */
export default async function setup(): Promise<void> {
  const failed = await prepare(["kingfisher"])
  if (failed.size > 0) throw new Error([...failed.values()].join("\n"))
}
