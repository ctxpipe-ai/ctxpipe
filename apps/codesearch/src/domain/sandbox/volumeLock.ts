/**
 * The volume lock of the checkout sandbox (ADR-079, decision 2).
 *
 * A deploy never runs two codesearch tasks on one data volume: it stops the
 * old task first. The lock is a second guard, for a host that starts a
 * second task by mistake, and each task has its own job uid pool. A task
 * holds an exclusive `flock` on `<data>/.codesearch-lock` while it has a
 * pool uid in use or runs the recovery, so the pools of two tasks are never
 * in use at the same time. EFS supports the lock (NFSv4.1).
 *
 * A `flock` child process holds the lock. It ends when its stdin closes, also
 * when codesearch itself ends, and the kernel frees the lock with it.
 */
import type { ChildProcess } from "node:child_process"
import { lstat } from "node:fs/promises"
import { createInterface } from "node:readline"

import { spawnBrokerChild } from "../../utils/brokerSpawn.js"

type VolumeLock = { lock(): Promise<void>; unlock(): Promise<void> }

/**
 * A lock on `path`. At its first lock, it runs `recover` (the recovery after
 * a crash: each file of a job uid goes back to root) before it returns.
 * When the holder ends while the lock is held, `onLost` runs: the uids in use
 * are then not protected, so the caller must stop.
 */
export function createVolumeLock(
  path: string,
  recover: () => Promise<void>,
  onLost: (reason: string) => void,
): VolumeLock {
  let holder: ChildProcess | undefined
  let recovered = false
  return {
    async lock() {
      if (holder) throw new Error(`the volume lock ${path} is already held`)
      // An older writer can leave the lock file as a symlink to a file that
      // only one task sees: two tasks would then each hold a lock, and use
      // their uid pools at the same time. Only a regular file (or none) is a
      // lock; `flock` makes a missing file. A held lock keeps its inode.
      const stats = await lstat(path).catch(() => undefined)
      if (stats && !stats.isFile())
        throw new Error(
          `the volume lock ${path} is not a regular file: remove it, and give codesearch a new data location (see the upgrade guide)`,
        )
      const child = spawnBrokerChild(
        [
          "flock",
          "--exclusive",
          path,
          "sh",
          "-c",
          "echo locked; exec cat >/dev/null",
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      )
      let stderr = ""
      child.stderr?.on("data", (data) => (stderr += data))
      await new Promise<void>((resolve, reject) => {
        const lines = createInterface({
          input: child.stdout as NodeJS.ReadableStream,
        })
        lines.once("line", () => resolve())
        child.once("error", reject)
        child.once("exit", (code) =>
          reject(
            new Error(
              `the volume lock ${path} failed (exit ${code}): ${stderr.trim()}`,
            ),
          ),
        )
      })
      holder = child
      child.once("exit", (code) => {
        if (holder === child)
          onLost(`the holder of the volume lock ${path} ended (exit ${code})`)
      })
      if (recovered) return
      try {
        await recover()
        recovered = true
      } catch (error) {
        await this.unlock()
        throw error
      }
    },
    async unlock() {
      const child = holder
      holder = undefined
      if (!child || child.exitCode !== null) return
      const exited = new Promise((resolve) => child.once("exit", resolve))
      child.stdin?.end()
      await exited
    },
  }
}
