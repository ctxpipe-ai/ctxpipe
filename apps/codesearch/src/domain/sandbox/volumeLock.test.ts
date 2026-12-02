import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createVolumeLock } from "./volumeLock.js"

// `flock` is a Linux tool, so this file runs in the codesearch image lane.

let base = ""

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "ctxpipe-volume-lock-"))
})

afterEach(async () => {
  await rm(base, { recursive: true, force: true })
})

const noRecovery = async () => {}
const failOnLost = (reason: string) => {
  throw new Error(reason)
}

describe("the volume lock", () => {
  it("refuses a lock path that is a symlink or a folder, and does not follow it", async () => {
    const path = join(base, ".codesearch-lock")
    const target = join(base, "local.lock")
    await symlink(target, path)
    const lock = createVolumeLock(path, noRecovery, failOnLost)
    await expect(lock.lock()).rejects.toThrow("is not a regular file")
    await expect(readFile(target)).rejects.toThrow()
    await rm(path)
    await mkdir(path)
    await expect(lock.lock()).rejects.toThrow("is not a regular file")
  })

  it("lets one task hold the data volume at a time", async () => {
    const path = join(base, ".codesearch-lock")
    const first = createVolumeLock(path, noRecovery, failOnLost)
    const second = createVolumeLock(path, noRecovery, failOnLost)
    await first.lock()

    let secondLocked = false
    const waiting = second.lock().then(() => (secondLocked = true))
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(secondLocked).toBe(false)

    await first.unlock()
    await waiting
    expect(secondLocked).toBe(true)
    await second.unlock()
  })

  it("runs the recovery at the first lock only, while it holds the lock", async () => {
    const path = join(base, ".codesearch-lock")
    const other = createVolumeLock(path, noRecovery, failOnLost)
    const events: string[] = []
    const lock = createVolumeLock(
      path,
      async () => {
        events.push("recover")
        // The other task cannot take the volume during the recovery.
        let otherLocked = false
        const waiting = other.lock().then(() => (otherLocked = true))
        await new Promise((resolve) => setTimeout(resolve, 200))
        events.push(`other locked: ${otherLocked}`)
        void waiting.then(() => other.unlock())
      },
      failOnLost,
    )
    await lock.lock()
    await lock.unlock()
    await lock.lock()
    await lock.unlock()

    expect(events).toEqual(["recover", "other locked: false"])
  })

  it("frees the lock and fails when the recovery fails, and recovers at the next lock", async () => {
    const path = join(base, ".codesearch-lock")
    let fail = true
    const lock = createVolumeLock(
      path,
      async () => {
        if (fail) throw new Error("recovery failed")
      },
      failOnLost,
    )
    await expect(lock.lock()).rejects.toThrow("recovery failed")

    const other = createVolumeLock(path, noRecovery, failOnLost)
    await other.lock()
    await other.unlock()

    fail = false
    await lock.lock()
    await lock.unlock()
  })

  it("reports a lost lock", async () => {
    const path = join(base, ".codesearch-lock")
    const lost: string[] = []
    const lock = createVolumeLock(path, noRecovery, (reason) =>
      lost.push(reason),
    )
    await lock.lock()
    // The holder is a child of this process; end it as a crash would.
    const children = await readFile(
      `/proc/${process.pid}/task/${process.pid}/children`,
      "utf8",
    )
    const holder = []
    for (const pid of children.trim().split(/\s+/).map(Number))
      if ((await readFile(`/proc/${pid}/comm`, "utf8")).trim() === "flock")
        holder.push(pid)
    expect(holder).toHaveLength(1)
    process.kill(holder[0] as number, "SIGKILL")
    await new Promise((resolve) => setTimeout(resolve, 200))

    expect(lost).toEqual([expect.stringContaining("ended")])
  })
})
