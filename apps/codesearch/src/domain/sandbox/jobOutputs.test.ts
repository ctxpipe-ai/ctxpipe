import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { moveOutputsBack, redirectOutputs } from "./jobOutputs.js"

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "job-outputs-"))
})
afterEach(() => rm(root, { recursive: true, force: true }))

describe("redirectOutputs", () => {
  it("sends each output that the broker names to the job folder, and keeps each other part, also one from repository content", async () => {
    const scope = root
    const goShard = `${scope}/checkouts/main.go.scip`
    const { argv, outputs } = redirectOutputs(
      [
        "indexer",
        // A folder name of the checkout that holds a path of the repository.
        `./b${goShard}`,
        "--output",
        goShard,
        `--config-path=${goShard}`,
        "/usr/bin/tool",
      ],
      { outputs: [goShard], outputDir: `${scope}/jobs/1` },
    )
    expect(argv).toEqual([
      "indexer",
      `./b${goShard}`,
      "--output",
      `${scope}/jobs/1/0-main.go.scip`,
      `--config-path=${goShard}`,
      "/usr/bin/tool",
    ])
    expect(outputs).toEqual([
      { jobPath: `${scope}/jobs/1/0-main.go.scip`, realPath: goShard },
    ])
  })
})

describe("moveOutputsBack", () => {
  const paths = () => ({
    jobPath: join(root, "job", "0-main.go.scip"),
    realPath: join(root, "checkouts", "main.go.scip"),
  })
  beforeEach(async () => {
    await mkdir(join(root, "job"))
    await mkdir(join(root, "checkouts"))
  })

  it("moves an output to its real path, and leaves out an output that the job did not write", async () => {
    const output = paths()
    await writeFile(output.jobPath, "index")
    const missing = {
      jobPath: join(root, "job", "1-x.scip"),
      realPath: join(root, "checkouts", "x.scip"),
    }
    await moveOutputsBack([output, missing])
    expect(await readFile(output.realPath, "utf8")).toBe("index")
    expect(existsSync(missing.realPath)).toBe(false)
  })

  it("does not follow a symlink that the job put at its output", async () => {
    const output = paths()
    const secret = join(root, "secret")
    await writeFile(secret, "secret")
    await symlink(secret, output.jobPath)
    await expect(moveOutputsBack([output])).rejects.toMatchObject({
      code: "ELOOP",
    })
    expect(existsSync(output.realPath)).toBe(false)
  })

  it("does not read a hard link to another file", async () => {
    const output = paths()
    const secret = join(root, "secret")
    await writeFile(secret, "secret")
    await link(secret, output.jobPath)
    await expect(moveOutputsBack([output])).rejects.toMatchObject({
      code: "ENOTREG",
    })
    expect(existsSync(output.realPath)).toBe(false)
  })

  it("does not block on a FIFO", async () => {
    const output = paths()
    execFileSync("mkfifo", [output.jobPath])
    await expect(moveOutputsBack([output])).rejects.toMatchObject({
      code: "ENOTREG",
    })
    expect(existsSync(output.realPath)).toBe(false)
  })
})
