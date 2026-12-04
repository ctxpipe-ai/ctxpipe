import { removeJobTrees } from "../domain/sandbox/ownership.js"

/**
 * Removes a test tree that holds files of job uids. The test container has
 * no DAC_OVERRIDE, as the codesearch container, so the tree walk takes each
 * folder for root before it removes the entries in it.
 */
export async function removeJobTree(path: string): Promise<void> {
  await removeJobTrees([path])
}
