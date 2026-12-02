import { spawnSync } from "node:child_process"
import {
  chmod,
  chown,
  lstat,
  mkdir,
  mkdtemp,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { removeJobTree } from "../../test/jobTrees.js"
import { holdVolumeLock } from "../../test/volumeLockHold.js"
import { removeTree } from "../indexing/indexerCache.js"
import { giveBackToRoot, giveToJob, recoverJobFiles } from "./ownership.js"

// The image lane runs test files in parallel, and the data volume lock lets
// one of them run jobs at a time: a test can wait for it.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

// The walks change owners, so this file runs as root in the codesearch
// image lane.

let base = ""

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "ctxpipe-ownership-"))
})

afterEach(async () => {
  await removeJobTree(base)
})

async function owner(path: string) {
  const stats = await lstat(path)
  return `${stats.uid}:${stats.gid}`
}

describe("the ownership walks", () => {
  it("give a tree to the job uid and back to root, and follow no symlink", async () => {
    const checkout = join(base, "checkout")
    const outside = join(base, "outside.txt")
    await mkdir(join(checkout, "src", "deep"), { recursive: true })
    await writeFile(join(checkout, "src", "deep", "a.ts"), "a")
    await writeFile(outside, "outside")
    await symlink(outside, join(checkout, "link.txt"))
    await symlink(base, join(checkout, "up"))

    await giveToJob([checkout], 160_001)
    for (const path of [
      checkout,
      join(checkout, "src"),
      join(checkout, "src", "deep", "a.ts"),
      join(checkout, "link.txt"),
      join(checkout, "up"),
    ])
      expect(await owner(path)).toBe("160001:160001")
    expect(await owner(outside)).toBe("0:0")
    expect(await owner(base)).toBe("0:0")

    await giveBackToRoot([checkout])
    for (const path of [
      checkout,
      join(checkout, "src", "deep", "a.ts"),
      join(checkout, "link.txt"),
    ])
      expect(await owner(path)).toBe("0:0")
  })

  it("gets back through a folder of mode 000 that a job left", async () => {
    const checkout = join(base, "checkout")
    await mkdir(join(checkout, "locked", "inner"), { recursive: true })
    await writeFile(join(checkout, "locked", "inner", "f"), "f")
    await giveToJob([checkout], 160_002)
    await chmod(join(checkout, "locked", "inner"), 0o000)
    await chmod(join(checkout, "locked"), 0o000)

    await giveBackToRoot([checkout])

    expect(await owner(join(checkout, "locked", "inner", "f"))).toBe("0:0")
    expect(await owner(join(checkout, "locked"))).toBe("0:0")
  })

  it("gives a hard link inside the tree back with its other name", async () => {
    const checkout = join(base, "checkout")
    await mkdir(checkout)
    await writeFile(join(checkout, "a"), "a")
    spawnSync("ln", [join(checkout, "a"), join(checkout, "b")])
    await giveToJob([checkout], 160_003)
    await giveBackToRoot([checkout])

    expect(await owner(join(checkout, "b"))).toBe("0:0")
  })

  it("recovers only the files of a job id, and keeps each other owner", async () => {
    const data = join(base, "data")
    await mkdir(join(data, "repo", "checkout"), { recursive: true })
    await writeFile(join(data, "repo", "checkout", "job.txt"), "j")
    await writeFile(join(data, "repo", "checkout", "user.txt"), "u")
    await writeFile(join(data, "repo", "group.txt"), "g")
    await chown(join(data, "repo", "checkout", "job.txt"), 100_100, 100_100)
    await chown(join(data, "repo", "checkout", "user.txt"), 1000, 1000)
    await chown(join(data, "repo", "group.txt"), 0, 2_000_001)
    await chown(join(data, "repo", "checkout"), 999_999, 0)
    await chmod(join(data, "repo", "checkout"), 0o000)

    expect(await recoverJobFiles(data)).toBe(2)

    expect(await owner(join(data, "repo", "checkout"))).toBe("0:0")
    expect(await owner(join(data, "repo", "checkout", "job.txt"))).toBe("0:0")
    expect(await owner(join(data, "repo", "checkout", "user.txt"))).toBe(
      "1000:1000",
    )
    expect(await owner(join(data, "repo", "group.txt"))).toBe("0:2000001")
    expect(await recoverJobFiles(join(base, "missing"))).toBe(0)
  })

  describe("a tree deeper than PATH_MAX that a job made", () => {
    // The fixture runs as a job uid: no reap of another test file may end it.
    let release: (() => Promise<void>) | undefined
    beforeEach(async () => {
      release = await holdVolumeLock()
    })
    afterEach(async () => {
      await release?.()
    })
    // 1,400 folders of mode 0700 of the job uid, each with a name of 3
    // bytes: the path of the file at the end has about 5,600 bytes.
    const depth = 1400
    async function deepTree(folder: string, uid: number) {
      // The job uid passes through the temp folders to its own folder.
      await chmod(base, 0o711)
      await mkdir(folder)
      await chown(folder, uid, uid)
      const made = spawnSync(
        "setpriv",
        [
          `--reuid=${uid}`,
          `--regid=${uid}`,
          "--clear-groups",
          "python3",
          "-c",
          // chdir by name: a shell cd fails above PATH_MAX.
          `import os, sys\nos.chdir(sys.argv[1])\nfor _ in range(${depth}):\n    os.mkdir("ddd", 0o700)\n    os.chdir("ddd")\nopen("f", "w").write("x")`,
          folder,
        ],
        { encoding: "utf8" },
      )
      expect(made.stderr).toBe("")
      expect({ status: made.status, stderr: made.stderr }).toEqual({
        status: 0,
        stderr: "",
      })
    }
    /** The entries below `folder` and `folder`, and those not of root. */
    function census(folder: string) {
      // One character for each entry: the full paths are too long for the
      // output buffer of spawnSync.
      const find = (...test: string[]) =>
        spawnSync("find", [folder, ...test, "-printf", "."], {
          encoding: "utf8",
        }).stdout.length
      return {
        all: find(),
        notRoot: find("(", "!", "-uid", "0", "-o", "!", "-gid", "0", ")"),
      }
    }

    it("the walk back gives each entry back to root, and the tree can be removed", async () => {
      const folder = join(base, "job")
      await deepTree(folder, 160_004)

      await giveBackToRoot([folder])

      expect(census(folder)).toEqual({ all: depth + 2, notRoot: 0 })
      await removeTree(folder)
      expect(spawnSync("test", ["-e", folder]).status).toBe(1)
    })

    it("the recovery gives each entry back to root", async () => {
      const data = join(base, "data")
      await mkdir(data)
      await deepTree(join(data, "job"), 160_005)

      expect(await recoverJobFiles(data)).toBe(depth + 2)

      expect(census(data)).toEqual({ all: depth + 3, notRoot: 0 })
    })
  })
})
