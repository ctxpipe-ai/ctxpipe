/**
 * The volume lock of the checkout sandbox (ADR-079, decision 2).
 *
 * A deploy never runs two codesearch tasks on one data volume: it stops the
 * old task first. The new task can start while the old one still stops, so
 * the old codesearch ends its jobs before it exits (`endJobsBeforeExit`).
 * The lock is a second guard, for a host that starts a
 * second task by mistake, and each task has its own job uid pool. A task
 * holds an exclusive `flock` on `<data>/.codesearch-lock` while it has a
 * pool uid in use or runs the recovery, so the pools of two tasks are never
 * in use at the same time. EFS supports the lock (NFSv4.1).
 *
 * A `flock` child process holds the lock. It ends when its stdin closes, also
 * when codesearch itself ends, and the kernel frees the lock with it.
 */
import type { ChildProcess } from "node:child_process"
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
