import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"

import { REPO_CACHE_DIR } from "../../config/paths.js"

const queues = new Map<string, Promise<void>>()

/**
 * Runs `fn` alone for one checkout: a broker git command that changes the
 * worktree (`checkout`, `worktree add`, `worktree remove`, the checkout GC)
 * never runs while a job that can write the checkout runs. A job holds the
 * lock until each of its processes has ended. Callers that wait start in the
 * order of their calls.
 *
 * In one process the lock is a queue in memory. On Linux, an exclusive
 * `flock` on a file in `<repo-cache>/.checkout-locks/` also locks the
 * checkout against a second codesearch task on the same volume (a rolling
 * deploy). The `flock` process holds the lock until its stdin closes, so a
 * crash of codesearch frees it. Host dev on macOS runs one codesearch
 * process and has no `flock`.
 *
 * Lock order: the shared clone queue (`withSharedClone`) comes before this
 * lock, and the process slots of the indexers come after it.
 */
export function withCheckoutLock<T>(
  checkoutPath: string,
  fn: () => Promise<T>,
  lockDir: string = join(REPO_CACHE_DIR, ".checkout-locks"),
): Promise<T> {
  const key = resolve(checkoutPath)
  const previous = queues.get(key) ?? Promise.resolve()
  let release: () => void = () => undefined
  const current = new Promise<void>((done) => {
    release = done
  })
  const tail = previous.then(() => current)
  queues.set(key, tail)
  return previous.then(async () => {
    try {
      const unlock =
        process.platform === "linux"
          ? await lockFile(lockDir, key)
          : async () => undefined
      try {
        return await fn()
      } finally {
        await unlock()
      }
    } finally {
      release()
      if (queues.get(key) === tail) queues.delete(key)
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
  const exited = new Promise<number | null>((done) => {
    child.on("close", done)
    child.on("error", () => done(null))
  })
  const locked = await new Promise<boolean>((done) => {
    child.stdout.once("data", () => done(true))
    void exited.then(() => done(false))
  })
  if (!locked) {
    await exited
    throw new Error(`flock of the checkout ${key} failed: ${stderr.trim()}`)
  }
  return async () => {
    child.stdin.end()
    await exited
  }
}
