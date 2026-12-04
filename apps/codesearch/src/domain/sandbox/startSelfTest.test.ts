import { spawn } from "node:child_process"
import { chmod, chown, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { startUnderVolumeLock } from "./checkoutSandbox.js"
import {
  abstractUnixSockets,
  filesOwnedByJobIds,
  runSandboxStartSelfTest as runUnlocked,
  SandboxSelfTestError,
} from "./startSelfTest.js"

// The image lane runs test files in parallel, and the data volume lock lets
// one of them run jobs at a time: a test can wait for it.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

// The self-test reaps the SCIP job uid. As at the start of codesearch, it runs
// under the volume lock, so no job of another test file uses that uid then.
const runSandboxStartSelfTest = (options?: Parameters<typeof runUnlocked>[0]) =>
  startUnderVolumeLock(() => runUnlocked(options))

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

  // Other processes of the container (the Bun cache, for example) remove
  // their files while the scan walks the image. A removed file has no
  // owner, so its "No such file or directory" error does not fail the start.
  it("does not fail when files go away during the scan", async () => {
    const root = join(base, "churn")
    for (let round = 0; round < 5; round++) {
      await mkdir(join(root, "cache"), { recursive: true })
      await Promise.all(
        Array.from({ length: 20 }, (_, folder) =>
          mkdir(join(root, "cache", String(folder))).then(() =>
            Promise.all(
              Array.from({ length: 500 }, (_, file) =>
                writeFile(
                  join(root, "cache", String(folder), String(file)),
                  "",
                ),
              ),
            ),
          ),
        ),
      )
      const remover = spawn("rm", ["-rf", join(root, "cache")])
      const removed = new Promise((resolve) => remover.on("close", resolve))
      await expect(filesOwnedByJobIds(root)).resolves.toEqual([])
      await removed
    }
  })

  it("fails when a file of the image has a job id", async () => {
    const root = join(base, "planted")
    await mkdir(join(root, "opt"), { recursive: true })
    await writeFile(join(root, "opt", "tool"), "tool")
    await chown(join(root, "opt", "tool"), 150_000, 150_000)

    await expect(runSandboxStartSelfTest({ imageRoot: root })).rejects.toThrow(
      /job range.*opt\/tool/,
    )
  })

  it("finds each abstract unix socket of the container", async () => {
    const table = join(base, "unix")
    await writeFile(
      table,
      [
        "Num       RefCount Protocol Flags    Type St Inode Path",
        "0000000000000000: 00000002 00000000 00010000 0001 01 1001 /run/app.sock",
        "0000000000000000: 00000002 00000000 00010000 0001 01 1002 @listener-of-a-service",
        "0000000000000000: 00000003 00000000 00000000 0001 03 1003",
        "0000000000000000: 00000002 00000000 00000000 0002 01 1004 @dgram",
        "",
      ].join("\n"),
    )
    expect(await abstractUnixSockets(table)).toEqual([
      "@listener-of-a-service",
      "@dgram",
    ])
  })

  it("fails when the container has an abstract unix socket that a job could connect to", async () => {
    const table = join(base, "unix-with-listener")
    await writeFile(
      table,
      "Num       RefCount Protocol Flags    Type St Inode Path\n0000000000000000: 00000002 00000000 00010000 0001 01 1002 @listener\n",
    )
    await expect(runSandboxStartSelfTest({ unixTable: table })).rejects.toThrow(
      /abstract unix socket.*@listener/,
    )
  })

  it("fails with the reason of the wrapper when its self-test fails", async () => {
    const failing = join(base, "failing-wrapper")
    await writeFile(
      failing,
      "#!/bin/sh\necho 'checkout sandbox unavailable: Landlock ABI 0 on kernel test' >&2\nexit 125\n",
    )
    await chmod(failing, 0o755)

    const error = await runSandboxStartSelfTest({ binary: failing }).catch(
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(SandboxSelfTestError)
    expect((error as Error).message).toBe(
      "checkout sandbox unavailable: Landlock ABI 0 on kernel test",
    )
  })
})
