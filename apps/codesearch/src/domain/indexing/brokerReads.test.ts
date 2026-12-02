import { execFileSync } from "node:child_process"
import { constants } from "node:fs"
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { decodeScipIndex, encodeScipIndex } from "../graph/scipProto.js"
import { publishMergedScipIndex } from "./phases.js"
import {
  prepareTypeScriptWorkspace,
  scanTypeScriptWorkspace,
} from "./typeScriptProjects.js"

/*
 * The broker traps of reads (ADR-079, decision 4). A job can write its own
 * checkout and its output, so the broker reads each of them as hostile: it
 * never follows a symlink out, never blocks on a FIFO, and reads a manifest
 * only up to a size limit.
 */

let root: string
const fifos: string[] = []

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "codesearch-broker-reads-"))
})

afterAll(async () => {
  // Free a reader that a FIFO blocked, so that the test process can end.
  for (const fifo of fifos) {
    const writer = await open(
      fifo,
      constants.O_WRONLY | constants.O_NONBLOCK,
    ).catch(() => null)
    await writer?.close()
  }
  await rm(root, { recursive: true, force: true })
})

/** A FIFO at `path`, as a job can make one in a checkout before the sandbox. */
async function fifo(path: string) {
  execFileSync("mkfifo", [path])
  fifos.push(path)
}

/** Fails when `work` does not end within 3 s: the broker must never block. */
function withinSeconds<T>(work: Promise<T>): Promise<T> {
  return Promise.race([
    work,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("the broker blocked")), 3000),
    ),
  ])
}

describe("the broker reads checkouts and outputs as hostile data", () => {
  it("does not merge a shard that a job replaced with a symlink to the shard of another repository", async () => {
    const other = join(root, "other-repo")
    const own = join(root, "own-repo")
    const checkout = join(own, "checkout")
    await mkdir(other, { recursive: true })
    await mkdir(checkout, { recursive: true })
    const victim = join(other, "default.go.scip")
    const victimBytes = encodeScipIndex({
      documents: [{ relativePath: "victim/secret.go" }],
      externalSymbols: [],
    })
    await writeFile(victim, victimBytes)
    const ownShard = join(own, "default.go.scip")
    await writeFile(
      ownShard,
      encodeScipIndex({
        documents: [{ relativePath: "own.go" }],
        externalSymbols: [],
      }),
    )
    const linked = join(own, "default.typescript.scip")
    await symlink(victim, linked)
    const outputPath = join(own, "default.scip")

    await publishMergedScipIndex({
      detectedLanguages: ["go", "typescript"],
      shardPaths: [ownShard, linked],
      outputPath,
      checkoutPath: checkout,
    })

    const merged = decodeScipIndex(await readFile(outputPath))
    expect(
      (merged.documents ?? []).map(
        (document) => (document as { relativePath?: string }).relativePath,
      ),
    ).toEqual(["own.go"])
    expect(Buffer.compare(await readFile(victim), victimBytes)).toBe(0)
  })

  it("does not block on a FIFO where it reads the root package.json", async () => {
    const checkout = join(root, "fifo-manifest")
    await mkdir(checkout)
    await writeFile(join(checkout, "tsconfig.json"), "{}")
    await fifo(join(checkout, "package.json"))

    const workspace = await withinSeconds(scanTypeScriptWorkspace(checkout))

    expect(workspace.projects.map((project) => project.dir)).toEqual([""])
    expect(workspace.monorepo).toBe(false)
  })

  it("reads no manifest above its size limit", async () => {
    const checkout = join(root, "large-manifest")
    await mkdir(checkout)
    await writeFile(join(checkout, "tsconfig.json"), "{}")
    // A valid manifest that names workspaces, padded past the size limit.
    await writeFile(
      join(checkout, "package.json"),
      `{"workspaces":["packages/*"],"description":"${"x".repeat(2 * 1024 * 1024)}"}`,
    )

    const workspace = await scanTypeScriptWorkspace(checkout)

    expect(workspace.monorepo).toBe(false)
    // The manifest itself stays: the run neither replaces nor removes it.
    const before = await readFile(join(checkout, "package.json"))
    const { cleanup } = await prepareTypeScriptWorkspace(checkout, workspace)
    await cleanup()
    expect(
      Buffer.compare(await readFile(join(checkout, "package.json")), before),
    ).toBe(0)
  })
})
