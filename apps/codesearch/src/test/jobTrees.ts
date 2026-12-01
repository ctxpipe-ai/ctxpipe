import { rm } from "node:fs/promises"

import { recoverJobFiles } from "../domain/sandbox/ownership.js"

/**
 * Removes a test tree that holds files of job uids. The test container has
 * no DAC_OVERRIDE, as the codesearch container, so root first takes those
 * files back, as the recovery after a crash does.
 */
export async function removeJobTree(path: string): Promise<void> {
  await recoverJobFiles(path)
  await rm(path, { recursive: true, force: true })
}
