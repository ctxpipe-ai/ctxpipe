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

const failOnLost = (reason: string) => {
  throw new Error(reason)
}

describe("the volume lock", () => {
  it("refuses a lock path that is a symlink or a folder, and does not follow it", async () => {
    const path = join(base, ".codesearch-lock")
    const target = join(base, "local.lock")
    await symlink(target, path)
    const lock = createVolumeLock(path, failOnLost)
    await expect(lock.lock()).rejects.toThrow("is not a regular file")
    await expect(readFile(target)).rejects.toThrow()
    await rm(path)
    await mkdir(path)
    await expect(lock.lock()).rejects.toThrow("is not a regular file")
  })

  it("lets one task hold the data volume at a time", async () => {
    const path = join(base, ".codesearch-lock")
    const first = createVolumeLock(path, failOnLost)
    const second = createVolumeLock(path, failOnLost)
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

  it("reports a lost lock", async () => {
    const path = join(base, ".codesearch-lock")
    const lost: string[] = []
    const lock = createVolumeLock(path, (reason) => lost.push(reason))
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
