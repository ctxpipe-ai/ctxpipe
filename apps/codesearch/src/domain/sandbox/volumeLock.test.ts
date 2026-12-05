import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"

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

describe("the volume lock", () => {
  it("refuses a lock path that is a symlink or a folder, and does not follow it", async () => {
    const path = join(base, ".codesearch-lock")
    const target = join(base, "local.lock")
    await symlink(target, path)
    const lock = createVolumeLock(path)
    await expect(lock.lock()).rejects.toThrow("is not a regular file")
    await expect(readFile(target)).rejects.toThrow()
    await rm(path)
    await mkdir(path)
    await expect(lock.lock()).rejects.toThrow("is not a regular file")
  })

  it("lets one task hold the data volume at a time", async () => {
    const path = join(base, ".codesearch-lock")
    const first = createVolumeLock(path)
    const second = createVolumeLock(path)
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

  it("keeps the lock until its holder releases it, also when a flock process ends", async () => {
    const path = join(base, ".codesearch-lock")
    const first = createVolumeLock(path)
    const second = createVolumeLock(path)
    await first.lock()
    // End each flock process of this process, as a crash or the OOM killer
    // would: the lock belongs to the holder, not to such a process.
    const children = await readFile(
      `/proc/${process.pid}/task/${process.pid}/children`,
      "utf8",
    ).catch(() => "")
    for (const pid of children.trim().split(/\s+/).filter(Boolean).map(Number))
      if (
        (await readFile(`/proc/${pid}/comm`, "utf8").catch(() => "")).trim() ===
        "flock"
      )
        process.kill(pid, "SIGKILL")

    let secondLocked = false
    const waiting = second.lock().then(() => (secondLocked = true))
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(secondLocked).toBe(false)

    await first.unlock()
    await waiting
    expect(secondLocked).toBe(true)
    await second.unlock()
  })

  it("keeps the lock after a garbage collection, when the caller keeps no reference", async () => {
    const path = join(base, ".codesearch-lock")
    // No reference to the lock stays, as at the start of codesearch before it
    // kept the lock in module state. So nothing can unlock it: its descriptor
    // stays open until this worker ends, and the folder of the test goes.
    await createVolumeLock(path).lock()
    // Vitest starts no worker with --expose-gc: this turns it on, and gives the gc function.
    setFlagsFromString("--expose-gc")
    const gc = runInNewContext("gc") as () => void
    for (let round = 0; round < 3; round += 1) {
      gc()
      await new Promise((resolve) => setTimeout(resolve, 20))
    }

    // A one-shot probe, so no waiting process stays: `flock --nonblock` ends
    // with exit 1 while the lock is held.
    await expect(
      promisify(execFile)("flock", ["--nonblock", "--exclusive", path, "true"]),
    ).rejects.toMatchObject({ code: 1 })
  })

  it("gives the descriptor of the lock to no later child of the holder", async () => {
    const path = join(base, ".codesearch-lock")
    const lock = createVolumeLock(path)
    await lock.lock()
    try {
      const { stdout } = await promisify(execFile)("sh", [
        "-c",
        // ls has the descriptors that the child of the holder gave it.
        "ls -l /proc/self/fd/",
      ])
      expect(stdout).not.toContain(path)
    } finally {
      await lock.unlock()
    }
  })
})
