import { type ChildProcess, execFileSync, spawn } from "node:child_process"
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import {
  tar,
  withBrokenSection,
  withCutPostings,
  withDocumentLists,
  withInflatedCount,
  withInflatedListCounts,
  withSection,
  zoektShard,
} from "../../test/indexSandboxFixtures.js"
import {
  checkDocumentLists,
  checkStagedShards,
} from "../zoekt/shardMetadata.js"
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
/** An honest shard of organization B, the organization of the refused runs. */
let honestB: Buffer
/** The shards of a large honest repository, largest first. */
let large: string[]
/** The shards of an honest repository of many small files. */
let many: string[]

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
  honestB = await zoektShard(join(root, "b"), orgB, files("betamarker"))
  hostile = withBrokenSection(honestB, "fileEndRunes")
  large = await generatedShards(join(root, "large"), 2200, 100_000)
  many = await generatedShards(join(root, "many"), 200_000, 400)
}, 600_000)

/**
 * The shards of a generated repository, largest first. The words come from a
 * fixed set of syllables, so that each file has the trigram count of source
 * text (zoekt skips a file with too many). 2200 files of 100 KB give about
 * 220 MB of text: two shards at the size limit of `zoekt-index` (about 100
 * MB of text each) and a smaller one, as kubernetes, the largest real
 * repository that we measured, and as the largest run in production (3
 * shards). 200,000 files of 400 bytes give one shard with the most memory
 * for each file that we measured.
 */
async function generatedShards(
  folder: string,
  fileCount: number,
  fileBytes: number,
): Promise<string[]> {
  const source = join(folder, "source")
  const index = join(folder, "index")
  await mkdir(source, { recursive: true })
  await mkdir(index)
  const syllables = [..."bcdfghjklmnprstvwz"].flatMap((c) =>
    [..."aeiou"].map((v) => c + v),
  )
  let seed = 1
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31
    return seed
  }
  const word = () =>
    Array.from(
      { length: 2 + (next() % 3) },
      () => syllables[next() % syllables.length],
    ).join("")
  for (let file = 0; file < fileCount; file++) {
    const lines: string[] = []
    for (let size = 0; size < fileBytes;) {
      const line = `func ${word()}(${word()} ${word()}) ${word()} { return ${word()}.${word()} }`
      lines.push(line)
      size += line.length + 1
    }
    await writeFile(join(source, `f${file}.go`), `${lines.join("\n")}\n`)
  }
  await writeFile(
    join(folder, "meta.json"),
    JSON.stringify({ ID: 33, Name: "large", URL: "", Branches: [] }),
  )
  execFileSync("zoekt-index", [
    "-index",
    index,
    "-meta",
    join(folder, "meta.json"),
    source,
  ])
  await rm(source, { recursive: true })
  const shards = await Promise.all(
    (await readdir(index)).map(async (name) => ({
      path: join(index, name),
      size: (await stat(join(index, name))).size,
    })),
  )
  return shards.sort((a, b) => b.size - a.size).map(({ path }) => path)
}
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

/**
 * The real zoekt-webserver, as start.sh starts it, on one index folder. An
 * address-space limit makes an allocation that is too large fail at once.
 */
async function webserver(index: string, addressSpaceKib = "unlimited") {
  const port = await freePort()
  const child: ChildProcess = spawn(
    "sh",
    [
      "-c",
      'ulimit -v "$0" && exec zoekt-webserver -index "$1" -rpc -listen "$2"',
      addressSpaceKib,
      index,
      `127.0.0.1:${port}`,
    ],
    { stdio: "ignore" },
  )
  const exited = new Promise<number | null>((resolve) =>
    child.on("exit", (code) => resolve(code)),
  )
  return { port, child, exited }
}

const shardName = (repo: typeof orgA, n = 0) =>
  `${zoektShardFilePrefix(repo.zoektName)}v16.${String(n).padStart(5, "0")}.zoekt`

/** The code with which the broker refuses a run that returns `shards`. */
async function refusal(name: string, shards: Buffer[]): Promise<unknown> {
  const error = await readShardTarball({
    source: (async function* () {
      yield tar(
        shards.map((data, n) => ({ name: shardTarballEntry.zoekt(n), data })),
      )
    })(),
    targetDir: join(root, name),
    zoekt: orgB,
  }).catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(OutputRefusedError)
  return (error as OutputRefusedError).code
}

describe("the load test of the shards of a run", () => {
  it("loads a shard that zoekt-index wrote", { timeout: 60_000 }, async () => {
    const shard = join(root, "honest.zoekt")
    await writeFile(shard, honest)
    expect(await shardsLoad([shard], join(root, "load-honest"))).toBe("ok")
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
    "refuses each time a shard whose load takes more memory than the cap of a shard",
    { timeout: 300_000 },
    async () => {
      // The values of the shard stay: with no cap, it loads.
      for (const [name, count] of [
        ["plus-256-mib", 64 * 1024 ** 2],
        ["plus-1-gib", 256 * 1024 ** 2],
      ] as const) {
        const shard = join(root, `${name}.zoekt`)
        await writeFile(shard, withInflatedCount(honest, "fileEndRunes", count))
        for (let time = 1; time <= 5; time++)
          expect(
            await shardsLoad([shard], join(root, `load-${name}-${time}`)),
            `${name}, try ${time}`,
          ).toBe("shard_memory")
        // Its own closed code, so that the coverage dashboard shows it.
        expect(
          await refusal(`run-${name}`, [
            withInflatedCount(honestB, "fileEndRunes", count),
          ]),
        ).toBe("zoekt_shard_memory")
      }
    },
  )

  it(
    "refuses a run whose shards take more memory together than the cap of a run",
    { timeout: 300_000 },
    async () => {
      // A shard that takes 32 MiB more added 30 to 71 MiB: each one passes
      // the cap of a shard (128 MiB), and 16 of them (at least 480 MiB) pass
      // the cap of a run (384 MiB).
      const shard = join(root, "plus-32-mib.zoekt")
      await writeFile(
        shard,
        withInflatedCount(honest, "fileEndRunes", 8 * 1024 ** 2),
      )
      expect(await shardsLoad([shard], join(root, "load-one"))).toBe("ok")
      expect(
        await shardsLoad(Array(16).fill(shard), join(root, "load-many")),
      ).toBe("run_memory")
      expect(
        await refusal(
          "run-many",
          Array(16).fill(
            withInflatedCount(honestB, "fileEndRunes", 8 * 1024 ** 2),
          ),
        ),
      ).toBe("zoekt_run_memory")
    },
  )

  it(
    "passes the largest honest shard and the largest honest run",
    { timeout: 300_000 },
    async () => {
      expect(large).toHaveLength(3)
      expect(
        await shardsLoad(large.slice(0, 1), join(root, "load-largest")),
      ).toBe("ok")
      expect(await shardsLoad(many, join(root, "load-many-files"))).toBe("ok")
      expect(await shardsLoad(large, join(root, "load-large-run"))).toBe("ok")
      // The strict read of the lists of each document passes them too.
      for (const shard of [...large, ...many])
        await expect(checkDocumentLists(shard)).resolves.toBeUndefined()
    },
  )

  it(
    "refuses a shard whose document lists zoekt decodes only at query time, which zoekt-webserver does not survive, and the search of another organization still answers",
    { timeout: 180_000 },
    async () => {
      // Each newline list states 2^31 values: the load does not read them.
      const inflated = withInflatedListCounts(honestB, "newlines", 2 ** 31)
      const staged = join(root, "staged-lists")
      await mkdir(staged)
      await writeFile(join(staged, shardName(orgB)), inflated)
      await expect(checkStagedShards(staged, orgB)).resolves.toBeUndefined()
      expect(
        await shardsLoad(
          [join(staged, shardName(orgB))],
          join(root, "load-lists"),
        ),
      ).toBe("ok")

      const served = join(root, "served-lists")
      await mkdir(served)
      await writeFile(join(served, shardName(orgA)), honest)
      // 4 GiB of address space: an allocation of 8 GiB fails at once.
      const server = await webserver(served, String(4 * 1024 * 1024))
      try {
        await until(
          () => search(server.port, "alphamarker"),
          (found) => found.length === 40,
        )
        // The broker refuses the run: nothing goes into the served folder.
        expect(await refusal("run-lists", [inflated])).toBe("zoekt_load")
        expect(await search(server.port, "alphamarker")).toHaveLength(40)

        // The control: the shard in the served folder loads, and a query
        // that matches its documents stops zoekt-webserver.
        await copyFile(
          join(staged, shardName(orgB)),
          join(served, shardName(orgB)),
        )
        // Until zoekt-webserver loads the shard, the query finds nothing.
        const end = Date.now() + 60_000
        let code: number | null | "alive" = "alive"
        server.exited.then((exit) => {
          code = exit
        })
        while (code === "alive" && Date.now() < end) {
          await search(server.port, "betamarker").catch(() => undefined)
          await new Promise((resolve) => setTimeout(resolve, 200))
        }
        expect(code).not.toBe("alive")
        expect(code).not.toBe(0)
      } finally {
        server.child.kill("SIGKILL")
      }
    },
  )

  it(
    "refuses a document list with a varint that does not end, and one whose count is not its length",
    { timeout: 60_000 },
    async () => {
      for (const tag of ["newlines", "fileSections"] as const)
        for (const [name, shard] of [
          [
            "cut",
            withDocumentLists(honestB, tag, (list) =>
              Buffer.concat([list, Buffer.from([0x80])]),
            ),
          ],
          ["count", withInflatedListCounts(honestB, tag, 1000)],
        ] as const) {
          const file = join(root, `lists-${tag}-${name}.zoekt`)
          await writeFile(file, shard)
          await expect(
            checkDocumentLists(file),
            `${tag} ${name}`,
          ).rejects.toThrow()
        }
      const file = join(root, "lists-honest.zoekt")
      await writeFile(file, honestB)
      await expect(checkDocumentLists(file)).resolves.toBeUndefined()
    },
  )

  it(
    "refuses a document above the file limit of zoekt-index and a name above the path limit of Linux, and passes a document at the limit",
    { timeout: 120_000 },
    async () => {
      // 2 MiB, the default file limit of zoekt-index, which the runner keeps.
      const atLimit = await zoektShard(join(root, "at-limit"), orgB, {
        "big.txt": "a\n".repeat(1024 ** 2),
      })
      const atLimitFile = join(root, "at-limit.zoekt")
      await writeFile(atLimitFile, atLimit)
      await expect(checkDocumentLists(atLimitFile)).resolves.toBeUndefined()

      // A tenant with root in the VM can raise the limit of zoekt-index.
      const source = join(root, "above-limit")
      await mkdir(join(source, "source"), { recursive: true })
      await mkdir(join(source, "index"))
      await writeFile(
        join(source, "source", "big.txt"),
        "a".repeat(3 * 1024 ** 2),
      )
      await writeFile(
        join(source, "meta.json"),
        JSON.stringify({ ID: orgB.zoektRepoId, Name: orgB.zoektName, URL: "" }),
      )
      execFileSync("zoekt-index", [
        "-index",
        join(source, "index"),
        "-file_limit",
        String(8 * 1024 ** 2),
        "-meta",
        join(source, "meta.json"),
        join(source, "source"),
      ])
      const [name] = await readdir(join(source, "index"))
      const aboveLimit = await readFile(join(source, "index", name ?? ""))
      const aboveLimitFile = join(root, "above-limit.zoekt")
      await writeFile(aboveLimitFile, aboveLimit)
      await expect(checkDocumentLists(aboveLimitFile)).rejects.toThrow(
        /an item index/,
      )
      expect(await refusal("run-above-limit", [aboveLimit])).toBe("zoekt_load")

      const longName = join(root, "long-name.zoekt")
      await writeFile(
        longName,
        withDocumentLists(honestB, "fileNames", () => Buffer.alloc(4097, 0x61)),
      )
      await expect(checkDocumentLists(longName)).rejects.toThrow()
    },
  )

  it(
    "refuses a symbol string, which the image does not write, and metadata above its limit",
    { timeout: 60_000 },
    async () => {
      for (const [name, shard] of [
        [
          "symbol parent",
          withSection(honestB, "symbolMap", 2, () => [Buffer.from("parent")]),
        ],
        [
          "symbol kind",
          withSection(honestB, "symbolKindMap", 1, () => [Buffer.from("kind")]),
        ],
        [
          "metadata",
          withSection(honestB, "repoMetaData", 0, (data) => [
            data,
            Buffer.alloc(16 * 1024, 0x20),
          ]),
        ],
      ] as const) {
        const file = join(root, `strings-${name.replace(" ", "-")}.zoekt`)
        await writeFile(file, shard)
        await expect(checkDocumentLists(file), name).rejects.toThrow()
      }
    },
  )

  it("makes the child of a load the first victim of the out-of-memory killer", async () => {
    // A stand-in for zoekt on the PATH writes the value of its process.
    const bin = join(root, "oom-bin")
    await mkdir(bin)
    const seen = join(root, "oom-score")
    await writeFile(
      join(bin, "zoekt"),
      `#!/bin/sh\ncat /proc/self/oom_score_adj > ${seen}\nexit 1\n`,
      { mode: 0o755 },
    )
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`)
    try {
      const shard = join(root, "oom.zoekt")
      await writeFile(shard, honest)
      expect(await shardsLoad([shard], join(root, "load-oom"))).toBe(
        "load_failed",
      )
    } finally {
      vi.unstubAllEnvs()
    }
    expect((await readFile(seen, "utf8")).trim()).toBe("1000")
  })

  it(
    "serves on when a posting list ends in a varint that does not end, because zoekt-webserver recovers the panic of the query",
    { timeout: 120_000 },
    async () => {
      // zoekt reads the posting lists only at query time. Its iterator panics
      // on a varint that does not end (index/hititer.go,
      // validatePostingVarint), and the search of each shard recovers a
      // panic (search/shards.go, searchOneShard): no endless loop.
      const served = join(root, "served-postings")
      await mkdir(served)
      await writeFile(join(served, shardName(orgA)), honest)
      await writeFile(
        join(served, shardName(orgB)),
        withCutPostings(honestB, "postings"),
      )
      const server = await webserver(served)
      try {
        await until(
          () => search(server.port, "alphamarker"),
          (found) => found.length === 40,
        )
        // The shard of organization B is loaded when its query crashes.
        const crashes = async () => {
          const response = await fetch(
            `http://127.0.0.1:${server.port}/api/search`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ Q: "betamarker" }),
              signal: AbortSignal.timeout(10_000),
            },
          )
          // The API gives the statistics in the result itself.
          const body = (await response.json()) as {
            Result: { Crashes: number }
          }
          return body.Result.Crashes
        }
        await until(crashes, (count) => count > 0)
        for (let time = 0; time < 5; time++) expect(await crashes()).toBe(1)
        expect(await search(server.port, "alphamarker")).toHaveLength(40)
        expect(server.child.exitCode).toBeNull()
      } finally {
        server.child.kill("SIGKILL")
      }
    },
  )

  it("runs the zoekt commit that the shard checks were checked against", async () => {
    // The Go build information in each binary names its module version.
    for (const binary of ["zoekt", "zoekt-index", "zoekt-webserver"]) {
      const path = execFileSync("sh", ["-c", 'command -v "$0"', binary], {
        encoding: "utf8",
      }).trim()
      const version = (await readFile(path))
        .toString("latin1")
        .match(/\tgithub\.com\/sourcegraph\/zoekt\t(v[^\t\n]+)/)?.[1]
      expect(
        version,
        `The zoekt pin of ${binary} changed. Before you change the expected ` +
          "version, re-check the sections that zoekt decodes at query time " +
          "(checkDocumentLists, zoekt/shardMetadata.ts) and the load test " +
          "(shardLoadCheck.ts) against the new zoekt source.",
      ).toBe("v0.0.0-20260907153830-596c362fcf13")
    }
  })

  it(
    "refuses a load past its address-space backstop, its time limit or the time limit of the run",
    { timeout: 60_000 },
    async () => {
      const shard = join(root, "limits.zoekt")
      await writeFile(shard, honest)
      expect(
        await shardsLoad([shard], join(root, "load-memory"), {
          ...SHARD_LOAD_LIMITS,
          addressSpaceKib: 16 * 1024,
        }),
      ).toBe("load_failed")
      expect(
        await shardsLoad([shard], join(root, "load-time"), {
          ...SHARD_LOAD_LIMITS,
          loadMs: 1,
        }),
      ).toBe("time")
      expect(
        await shardsLoad([shard, shard], join(root, "load-run-time"), {
          ...SHARD_LOAD_LIMITS,
          runMs: 1,
        }),
      ).toBe("time")
    },
  )
})
