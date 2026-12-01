import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"

import { CHECKOUT_LOCKS_DIR } from "../../config/paths.js"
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
 * a second codesearch task on the same volume (a rolling deploy). The
 * `flock` process holds the lock until its stdin closes, so a crash of
 * codesearch frees it. Host dev on macOS runs one codesearch process and has
 * no `flock`.
 *
 * Lock order: the shared clone queue (`withSharedClone`) comes before this
 * lock, and the process slots of the indexers come after it.
 */
export function withCheckoutLock<T>(
  checkoutPath: string,
  fn: () => Promise<T>,
  lockDir: string = CHECKOUT_LOCKS_DIR,
): Promise<T> {
  const key = resolve(checkoutPath)
  return checkoutQueue.run(key, async () => {
    const unlock =
      process.platform === "linux"
        ? await lockFile(lockDir, key)
        : async () => undefined
    try {
      return await fn()
    } finally {
      await unlock()
    }
  })
}

/** Takes the `flock` of `key`, and gives the function that frees it. */
async function lockFile(
  lockDir: string,
  key: string,
): Promise<() => Promise<void>> {
  await mkdir(lockDir, { recursive: true, mode: 0o700 })
  const file = join(lockDir, createHash("sha256").update(key).digest("hex"))
  const child = spawn(
    "flock",
    ["--exclusive", file, "sh", "-c", "echo locked; exec cat"],
    { stdio: ["pipe", "pipe", "pipe"] },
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
    child.stdin.end()
    await exited
  }
}
