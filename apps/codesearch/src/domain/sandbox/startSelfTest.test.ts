import { chmod, chown, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
  filesOwnedByJobIds,
  runSandboxStartSelfTest,
  SandboxSelfTestError,
} from "./startSelfTest.js"

// The start self-test with the real wrapper, as root, in the codesearch
// image lane (ADR-079, decision 8).

let base = ""

beforeAll(async () => {
  base = await mkdtemp("/tmp/ctxpipe-start-self-test-")
})

afterAll(async () => {
  await rm(base, { recursive: true, force: true })
})

describe("the start self-test of the checkout sandbox", () => {
  it("passes in the codesearch image", async () => {
    expect(await runSandboxStartSelfTest()).toMatch(
      /^checkout sandbox self-test passed: Landlock ABI \d+/,
    )
  })

  it("finds each file whose owner or group is a job id", async () => {
    const root = join(base, "image")
    await mkdir(join(root, "usr", "lib"), { recursive: true })
    for (const [name, uid, gid] of [
      ["job-owner", 100_000, 0],
      ["job-group", 0, 999_999],
      ["root", 0, 0],
      ["user", 1000, 1000],
      ["reaper", 1_100_000, 1_100_000],
      ["scope", 0, 2_000_000],
    ] as const) {
      await writeFile(join(root, "usr", "lib", name), name)
      await chown(join(root, "usr", "lib", name), uid, gid)
    }

    expect((await filesOwnedByJobIds(root)).sort()).toEqual([
      join(root, "usr", "lib", "job-group"),
      join(root, "usr", "lib", "job-owner"),
    ])
  })

  it("fails when a file of the image has a job id", async () => {
    const root = join(base, "planted")
    await mkdir(join(root, "opt"), { recursive: true })
    await writeFile(join(root, "opt", "tool"), "tool")
    await chown(join(root, "opt", "tool"), 150_000, 150_000)

    await expect(runSandboxStartSelfTest(undefined, root)).rejects.toThrow(
      /job range.*opt\/tool/,
    )
  })

  it("fails with the reason of the wrapper when its self-test fails", async () => {
    const failing = join(base, "failing-wrapper")
    await writeFile(
      failing,
      "#!/bin/sh\necho 'checkout sandbox unavailable: Landlock ABI 0 on kernel test' >&2\nexit 125\n",
    )
    await chmod(failing, 0o755)

    const error = await runSandboxStartSelfTest(failing).catch(
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(SandboxSelfTestError)
    expect((error as Error).message).toBe(
      "checkout sandbox unavailable: Landlock ABI 0 on kernel test",
    )
  })
})
