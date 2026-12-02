import { createHash } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { resolve } from "node:path"

import { CHECKOUT_LOCKS_DIR } from "../../config/paths.js"
import { spawnBrokerStreams } from "../../utils/brokerSpawn.js"
import { keyedMutex } from "../../utils/keyedMutex.js"

const checkoutQueue = keyedMutex<string>()

/**
 * Runs `fn` alone for one checkout: a broker git command that changes the
 * worktree (`checkout`, `worktree add`, `worktree remove`, the checkout GC)
 * never runs while a job that can write the checkout runs. A job holds the
 * lock until each of its processes has ended. Callers that wait start in the
 * order of their calls.
 *
 * In one process the lock is a queue in memory. On Linux, an exclusive
 * `flock` on a file in `CHECKOUT_LOCKS_DIR` also locks the checkout against
 * a second codesearch task on the same volume (a rolling deploy). Host dev
 * on macOS runs one codesearch process and has no `flock`.
 *
 * Lock order: the shared clone queue (`withSharedClone`) comes before this
 * lock, and the process slots of the indexers come after it.
 */
export function withCheckoutLock<T>(
  checkoutPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = resolve(checkoutPath)
  return checkoutQueue.run(key, async () => {
    const unlock =
      process.platform === "linux" ? await lockFile(key) : async () => undefined
    try {
      return await fn()
    } finally {
      await unlock()
    }
  })
}

/**
 * Takes the `flock` of `key`, and gives the function that frees it.
 *
 * A holder process keeps the lock. It frees the lock only when it reads
 * `unlock`. When codesearch ends first, the jobs of the checkout can still
 * run, so the holder keeps the lock until the container ends: the end of the
 * container ends the holder and each job together.
 */
async function lockFile(key: string): Promise<() => Promise<void>> {
  await mkdir(CHECKOUT_LOCKS_DIR, { recursive: true, mode: 0o700 })
  // The child starts in the lock folder with a relative name: its argv holds
  // no data path (ADR-079, decision 7).
  const file = createHash("sha256").update(key).digest("hex")
  const child = spawnBrokerStreams(
    [
      "flock",
      "--exclusive",
      file,
      "sh",
      "-c",
      'echo locked; read -r line; [ "$line" = unlock ] && exit 0; while :; do sleep 86400; done',
    ],
    CHECKOUT_LOCKS_DIR,
  )
  let stderr = ""
  child.stderr.on("data", (data) => (stderr += data))
  const exited = new Promise<void>((done) => {
    child.on("close", () => done())
    child.on("error", () => done())
  })
  const locked = new Promise<boolean>((done) =>
    child.stdout.once("data", () => done(true)),
  )
  if (!(await Promise.race([locked, exited.then(() => false)]))) {
    await exited
    throw new Error(`flock of the checkout ${key} failed: ${stderr.trim()}`)
  }
  return async () => {
    child.stdin.end("unlock\n")
    await exited
  }
}
