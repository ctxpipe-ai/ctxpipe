import { VOLUME_LOCK_PATH } from "../config/paths.js"
import { createVolumeLock } from "../domain/sandbox/volumeLock.js"

/**
 * Takes the volume lock of the data volume for a test that starts processes
 * of job uids itself. The image lane runs test files in parallel in one
 * container, and the first lock of the start path in each file ends each
 * process of the job uid range (the reap before the recovery). While a test
 * holds the lock, no other file runs that reap. Returns the release.
 */
export async function holdVolumeLock(): Promise<() => Promise<void>> {
  const lock = createVolumeLock(
    VOLUME_LOCK_PATH,
    async () => {},
    (reason) => {
      throw new Error(reason)
    },
  )
  await lock.lock()
  return () => lock.unlock()
}
