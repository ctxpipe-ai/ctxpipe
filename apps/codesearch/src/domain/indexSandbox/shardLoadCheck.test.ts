import { type ChildProcess, spawn } from "node:child_process"
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
  tar,
  withBrokenSection,
  zoektShard,
} from "../../test/indexSandboxFixtures.js"
import { checkStagedShards } from "../zoekt/shardMetadata.js"
import { zoektShardFilePrefix } from "../zoekt/shardPrefix.js"
import { shardTarballEntry } from "./contract.js"
import { OutputRefusedError, readShardTarball } from "./runOutputs.js"
import { SHARD_LOAD_LIMITS, shardsLoad } from "./shardLoadCheck.js"

/*
 * The load test of the Zoekt shards of an index run, with the real
 * `zoekt-index`, `zoekt` and `zoekt-webserver` of the codesearch image. A
 * run can return any bytes (a tenant with root in the VM holds its upload
 * URLs), and one zoekt-webserver serves the shards of all organizations.
 */

const orgA = { zoektRepoId: 11, zoektName: "ctxpipe:v1:org:org_a:repo:repo_a" }
const orgB = { zoektRepoId: 22, zoektName: "ctxpipe:v1:org:org_b:repo:repo_b" }
let root: string
let honest: Buffer
let hostile: Buffer

/** Many files, so that the section of their rune ends has many bytes. */
const files = (marker: string) =>
  Object.fromEntries(
    Array.from({ length: 40 }, (_, n) => [
      `f${n}.go`,
      `package p\n\n// ${marker} ${n}\nfunc F${n}() {}\n`,
    ]),
  )

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "shard-load-"))
  honest = await zoektShard(join(root, "a"), orgA, files("alphamarker"))
  // Valid metadata, and a section that zoekt's load decodes with no bound
  // check: its varint length is negative, and the slice panics.
  hostile = withBrokenSection(
    await zoektShard(join(root, "b"), orgB, files("betamarker")),
    "fileEndRunes",
  )
})
afterAll(() => rm(root, { recursive: true, force: true }))

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  await new Promise((resolve) => server.close(resolve))
  if (!address || typeof address === "string") throw new Error("no port")
  return address.port
}

/** The files that a query finds, as codesearch asks zoekt-webserver. */
async function search(port: number, q: string): Promise<string[]> {
  const response = await fetch(`http://127.0.0.1:${port}/api/search`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ Q: q }),
  })
  if (!response.ok) throw new Error(`search gave ${response.status}`)
  const body = (await response.json()) as {
    Result: { Files: Array<{ FileName: string }> | null }
  }
  return (body.Result.Files ?? []).map((file) => file.FileName).sort()
}

async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean) {
  const end = Date.now() + 30_000
  for (;;) {
    const value = await read().catch(() => undefined)
    if (value !== undefined && ok(value)) return value
    if (Date.now() > end) throw new Error("timed out")
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/** The real zoekt-webserver, as start.sh starts it, on one index folder. */
async function webserver(index: string) {
  const port = await freePort()
  const child: ChildProcess = spawn(
    "zoekt-webserver",
    ["-index", index, "-rpc", "-listen", `127.0.0.1:${port}`],
    { stdio: "ignore" },
  )
  const exited = new Promise<number | null>((resolve) =>
    child.on("exit", (code) => resolve(code)),
  )
  return { port, child, exited }
}

const shardName = (repo: typeof orgA, n = 0) =>
  `${zoektShardFilePrefix(repo.zoektName)}v16.${String(n).padStart(5, "0")}.zoekt`

describe("the load test of the shards of a run", () => {
  it("loads a shard that zoekt-index wrote", { timeout: 60_000 }, async () => {
    const shard = join(root, "honest.zoekt")
    await writeFile(shard, honest)
    expect(await shardsLoad([shard], join(root, "load-honest"))).toBe(true)
  })

  it(
    "refuses a shard that crashes the load, which zoekt-webserver does not survive, and the search of another organization still answers",
    { timeout: 180_000 },
    async () => {
      // The shard passes the metadata check of the broker.
      const staged = join(root, "staged")
      await mkdir(staged)
      await writeFile(join(staged, shardName(orgB)), hostile)
      await expect(checkStagedShards(staged, orgB)).resolves.toBeUndefined()

      // zoekt-webserver serves the shard of organization A.
      const served = join(root, "served")
      await mkdir(served)
      await writeFile(join(served, shardName(orgA)), honest)
      const server = await webserver(served)
      try {
        await until(
          () => search(server.port, "alphamarker"),
          (found) => found.length === 40,
        )

        // The broker refuses the run of organization B: nothing goes into
        // the served folder.
        const error = await readShardTarball({
          source: (async function* () {
            yield tar([{ name: shardTarballEntry.zoekt(0), data: hostile }])
          })(),
          targetDir: join(root, "run-b"),
          zoekt: orgB,
        }).catch((caught: unknown) => caught)
        expect(error).toBeInstanceOf(OutputRefusedError)
        expect(error).toMatchObject({ code: "zoekt_load" })
        expect(await search(server.port, "alphamarker")).toHaveLength(40)

        // The control: the same shard in the served folder, as with no
        // load test, stops zoekt-webserver, and the search of A with it.
        await copyFile(
          join(staged, shardName(orgB)),
          join(served, shardName(orgB)),
        )
        const code = await Promise.race([
          server.exited,
          new Promise<"alive">((resolve) =>
            setTimeout(() => resolve("alive"), 60_000),
          ),
        ])
        expect(code).not.toBe("alive")
        expect(code).not.toBe(0)
        await expect(search(server.port, "alphamarker")).rejects.toThrow()
      } finally {
        server.child.kill("SIGKILL")
      }
    },
  )

  it(
    "refuses a load past its address-space limit or its time limit",
    { timeout: 60_000 },
    async () => {
      const shard = join(root, "limits.zoekt")
      await writeFile(shard, honest)
      expect(
        await shardsLoad([shard], join(root, "load-memory"), {
          ...SHARD_LOAD_LIMITS,
          addressSpaceKib: 16 * 1024,
        }),
      ).toBe(false)
      expect(
        await shardsLoad([shard], join(root, "load-time"), {
          ...SHARD_LOAD_LIMITS,
          timeMs: 1,
        }),
      ).toBe(false)
    },
  )
})
