/**
 * The volume lock of the checkout sandbox (ADR-079, decision 2).
 *
 * A deploy never runs two codesearch tasks on one data volume: it stops the
 * old task first. The new task can start while the old one still stops, and
 * a host can start a second task by mistake. Each task has its own job uid
 * pool. codesearch takes an exclusive `flock` on `<data>/.codesearch-lock`
 * at its start and holds it until it exits, after it stopped its jobs
 * (`stopSandbox`). A second task waits for it at its start, so the pools of
 * two tasks are never in use at the same time. EFS supports the lock
 * (NFSv4.1).
 *
 * codesearch opens the lock file and keeps the descriptor. A short `flock`
 * child locks that inherited descriptor and exits, so the lock belongs to
 * the open file of codesearch: it goes only when codesearch closes it
 * (`unlock`) or ends. No other process can end it early. The descriptor is a
 * number, not a `FileHandle`, which the garbage collector would close. It is
 * close-on-exec, so no later child of codesearch gets it.
 */
import { close, constants, fstat, open } from "node:fs"
import { promisify } from "node:util"

import { spawnBrokerChild } from "../../utils/brokerSpawn.js"

type VolumeLock = { lock(): Promise<void>; unlock(): Promise<void> }

/** A lock on `path`, held by this process from `lock` to `unlock`. */
export function createVolumeLock(path: string): VolumeLock {
  let held: number | undefined
  return {
    async lock() {
      if (held !== undefined)
        throw new Error(`the volume lock ${path} is already held`)
      // An older writer can leave the lock file as a symlink to a file that
      // only one task sees: two tasks would then each hold a lock, and use
      // their uid pools at the same time. Only a regular file (or none) is a
      // lock. A held lock keeps its inode. One check, on the open file:
      // `O_NOFOLLOW` refuses a symlink, and `fstat` each other kind.
      const notAFile = new Error(
        `the volume lock ${path} is not a regular file: remove it, and give codesearch a new data location (see the upgrade guide)`,
      )
      const fd = await promisify(open)(
        path,
        constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
        0o600,
      ).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ELOOP" || error.code === "EISDIR") throw notAFile
        throw error
      })
      try {
        if (!(await promisify(fstat)(fd)).isFile()) throw notAFile
        // The child gets the descriptor as its fd 3, and locks it.
        const child = spawnBrokerChild(["flock", "--exclusive", "3"], {
          stdio: ["ignore", "ignore", "pipe", fd],
        })
        let stderr = ""
        child.stderr?.on("data", (data) => (stderr += data))
        const code = await new Promise<number | null>((resolve, reject) => {
          child.once("error", reject)
          child.once("close", resolve)
        })
        if (code !== 0)
          throw new Error(
            `the volume lock ${path} failed (exit ${code}): ${stderr.trim()}`,
          )
      } catch (error) {
        await promisify(close)(fd)
        throw error
      }
      held = fd
    },
    async unlock() {
      const fd = held
      held = undefined
      if (fd !== undefined) await promisify(close)(fd)
    },
  }
}
