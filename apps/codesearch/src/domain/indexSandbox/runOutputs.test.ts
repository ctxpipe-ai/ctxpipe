import { execFileSync } from "node:child_process"
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { tar, zoektShard } from "../../test/indexSandboxFixtures.js"
import { zoektShardFilePrefix } from "../zoekt/shardPrefix.js"
import {
  OutputRefusedError,
  readRunReport,
  readShardTarball,
} from "./runOutputs.js"

/*
 * The strict readers of the output of an index run (ADR-081, decision 2).
 * The run executes repository code, so the shard tarball and the run report
 * are hostile data. Real `zoekt-index` shards.
 */

const own = {
  zoektRepoId: 101,
  zoektName: "ctxpipe:v1:org:org_own:repo:repo_own",
}
const other = {
  zoektRepoId: 202,
  zoektName: "ctxpipe:v1:org:org_other:repo:repo_other",
}
const runId = "0123456789abcdef0123456789abcdef"

let root: string
let ownShard: Buffer
let otherShard: Buffer

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "codesearch-run-outputs-"))
  ownShard = await zoektShard(join(root, "own"), own)
  otherShard = await zoektShard(join(root, "other"), other)
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

async function* chunks(buffer: Buffer, size = 700): AsyncIterable<Uint8Array> {
  for (let at = 0; at < buffer.length; at += size)
    yield buffer.subarray(at, at + size)
}

let target = 0
function newTarget(): string {
  target += 1
  return join(root, `target-${target}`)
}

const goScip = { name: "scip/go.scip", data: Buffer.from("go index") }
const zoekt0 = () => ({ name: "zoekt/0.zoekt", data: ownShard })

describe("readShardTarball", () => {
  it("writes the checked shards under their real names", async () => {
    const zoektDir = newTarget()
    const zoektFiles = await readShardTarball({
      kind: "zoekt",
      source: chunks(
        tar([zoekt0(), { name: "zoekt/1.zoekt", data: ownShard }]),
      ),
      targetDir: zoektDir,
      zoekt: own,
    })
    const prefix = zoektShardFilePrefix(own.zoektName)
    expect(zoektFiles).toEqual({
      zoektShards: [
        join(zoektDir, `${prefix}v16.00000.zoekt`),
        join(zoektDir, `${prefix}v16.00001.zoekt`),
      ],
      scip: {},
    })
    const scipDir = newTarget()
    const scipFiles = await readShardTarball({
      kind: "scip",
      source: chunks(tar([goScip])),
      targetDir: scipDir,
      zoekt: own,
    })
    expect(scipFiles).toEqual({
      zoektShards: [],
      scip: { go: join(scipDir, "go.scip") },
    })
    expect(await readFile(join(scipDir, "go.scip"), "utf8")).toBe("go index")
    expect((await stat(scipDir)).mode & 0o777).toBe(0o700)
  })

  it("refuses a Zoekt shard in the SCIP tarball and a SCIP index in the Zoekt tarball", async () => {
    for (const [kind, entries] of [
      ["scip", [goScip, zoekt0()]],
      ["zoekt", [zoekt0(), goScip]],
    ] as const) {
      const targetDir = newTarget()
      await expect(
        readShardTarball({
          kind,
          source: chunks(tar([...entries])),
          targetDir,
          zoekt: own,
        }),
      ).rejects.toMatchObject({ code: "entry_name" })
      await expect(stat(targetDir)).rejects.toMatchObject({ code: "ENOENT" })
    }
  })

  it("reads an archive of the system tar in ustar format, as the runner writes it", async () => {
    const source = join(root, "system-tar")
    await mkdir(join(source, "scip"), { recursive: true })
    await mkdir(join(source, "zoekt"))
    await writeFile(join(source, "scip", "go.scip"), "go index")
    await writeFile(join(source, "zoekt", "0.zoekt"), ownShard)
    // The members are named one by one: no directory entry.
    const archive = (member: string) =>
      execFileSync(
        "tar",
        ["--format=ustar", "-cf", "-", "-C", source, member],
        { env: { PATH: process.env.PATH, COPYFILE_DISABLE: "1" } },
      )
    const scip = await readShardTarball({
      kind: "scip",
      source: chunks(archive("scip/go.scip")),
      targetDir: newTarget(),
      zoekt: own,
    })
    expect(Object.keys(scip.scip)).toEqual(["go"])
    const zoekt = await readShardTarball({
      kind: "zoekt",
      source: chunks(archive("zoekt/0.zoekt")),
      targetDir: newTarget(),
      zoekt: own,
    })
    expect(zoekt.zoektShards).toHaveLength(1)
  })

  it("accepts an archive with no member, padded to the tar record size", async () => {
    const result = await readShardTarball({
      kind: "scip",
      source: chunks(Buffer.alloc(10_240)),
      targetDir: newTarget(),
      zoekt: own,
    })
    expect(result).toEqual({ zoektShards: [], scip: {} })
  })

  it("accepts an empty tarball", async () => {
    const result = await readShardTarball({
      kind: "zoekt",
      source: chunks(tar([])),
      targetDir: newTarget(),
      zoekt: own,
    })
    expect(result).toEqual({ zoektShards: [], scip: {} })
  })

  const refused: Array<
    [string, Buffer, { fileBytes?: number; totalBytes?: number }?]
  > = [
    [
      "a symlink",
      tar([{ name: "zoekt/0.zoekt", type: "2", linkname: "/etc/passwd" }]),
    ],
    [
      "a hard link",
      tar([
        goScip,
        { name: "scip/rust.scip", type: "1", linkname: "scip/go.scip" },
      ]),
    ],
    [
      "a name with ..",
      tar([{ name: "scip/../go.scip", data: Buffer.from("x") }]),
    ],
    [
      "an absolute name",
      tar([{ name: "/scip/go.scip", data: Buffer.from("x") }]),
    ],
    [
      "an unexpected name",
      tar([{ name: "scip/cobol.scip", data: Buffer.from("x") }]),
    ],
    [
      "a Zoekt number with a leading zero",
      tar([{ name: "zoekt/01.zoekt", data: ownShard }]),
    ],
    [
      "a meta sidecar",
      tar([{ name: "zoekt/0.zoekt.meta", data: Buffer.from("{}") }]),
    ],
    ["a character device", tar([{ name: "scip/go.scip", type: "3" }])],
    ["a block device", tar([{ name: "scip/go.scip", type: "4" }])],
    ["a FIFO", tar([{ name: "scip/go.scip", type: "6" }])],
    ["a directory entry", tar([{ name: "scip/", type: "5" }, goScip])],
    [
      "a pax header",
      tar([
        {
          name: "PaxHeader",
          type: "x",
          data: Buffer.from("30 path=scip/go.scip\n"),
        },
        goScip,
      ]),
    ],
    [
      "a GNU long name",
      tar([
        {
          name: "././@LongLink",
          type: "L",
          data: Buffer.from("scip/go.scip\0"),
        },
        goScip,
      ]),
    ],
    ["a GNU header", tar([{ ...goScip, magic: "ustar  \u0000" }])],
    [
      "a name in the prefix field",
      tar([{ ...goScip, name: "go.scip", prefix: "scip" }]),
    ],
    ["a bad checksum", tar([{ ...goScip, badChecksum: true }])],
    ["a duplicate name", tar([goScip, goScip])],
    [
      "a shard of another repository",
      tar([{ name: "zoekt/0.zoekt", data: otherShard }]),
    ],
    ["a truncated entry", tar([goScip]).subarray(0, 600)],
    ["no end blocks", tar([goScip], Buffer.alloc(0))],
    [
      "data after the end blocks",
      tar([goScip], Buffer.concat([Buffer.alloc(1024), Buffer.from("x")])),
    ],
    [
      "one file too large",
      tar([{ name: "scip/go.scip", data: Buffer.alloc(2048) }]),
      { fileBytes: 2047 },
    ],
    [
      "too many bytes in all",
      tar([goScip, { name: "scip/rust.scip", data: Buffer.alloc(4096) }]),
      { totalBytes: 4096 },
    ],
  ]

  it.each(refused)(
    "refuses %s as each kind of tarball, and writes nothing",
    async (_, bytes, limits) => {
      for (const kind of ["zoekt", "scip"] as const) {
        const targetDir = newTarget()
        await expect(
          readShardTarball({
            kind,
            source: chunks(bytes),
            targetDir,
            zoekt: own,
            limits,
          }),
          kind,
        ).rejects.toBeInstanceOf(OutputRefusedError)
        await expect(stat(targetDir)).rejects.toMatchObject({ code: "ENOENT" })
      }
    },
  )

  it("refuses a SCIP file above 1 GiB, which the merge reads whole, from its header", async () => {
    const read = (size: number) =>
      readShardTarball({
        kind: "scip",
        source: chunks(tar([{ name: "scip/go.scip", size }])),
        targetDir: newTarget(),
        zoekt: own,
      })

    await expect(read(1024 ** 3 + 1)).rejects.toMatchObject({
      code: "entry_size",
    })
    // At the limit, the reader reads the data, which the tarball does not hold.
    await expect(read(1024 ** 3)).rejects.toMatchObject({ code: "tar_format" })
  })

  it("refuses a shard with text of the run in a metadata key, and quotes none of it", async () => {
    // Repository code can write any bytes into a shard. Here a key of the
    // repository metadata holds text and a non-ASCII character, with the
    // same length, so the shard stays readable.
    const key = Buffer.from('"LineFragmentTemplate"')
    const hostile = Buffer.from('"SECRET\u00e9xxxxxxxxxxxx"')
    expect(hostile.length).toBe(key.length)
    const at = ownShard.indexOf(key)
    expect(at).toBeGreaterThan(0)
    const shard = Buffer.from(ownShard)
    hostile.copy(shard, at)
    const error = await readShardTarball({
      kind: "zoekt",
      source: chunks(tar([{ name: "zoekt/0.zoekt", data: shard }])),
      targetDir: newTarget(),
      zoekt: own,
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(OutputRefusedError)
    expect(error).toMatchObject({ code: "zoekt_shard" })
    expect(`${String(error)} ${JSON.stringify(error)}`).not.toMatch(/SECRET/)
  })

  it("refuses a target folder that exists", async () => {
    const targetDir = newTarget()
    await mkdir(targetDir)
    await expect(
      readShardTarball({
        kind: "scip",
        source: chunks(tar([goScip])),
        targetDir,
        zoekt: own,
      }),
    ).rejects.toMatchObject({ code: "EEXIST" })
    expect(await readdir(targetDir)).toEqual([])
  })
})

describe("readRunReport", () => {
  const report = {
    version: 1,
    runId,
    indexers: [
      {
        indexer: "go",
        outcome: "indexed",
        issue: {
          kind: "incomplete",
          missing: 1,
          total: 2,
          timedOut: 0,
          gaps: ["build_offline"],
        },
        skips: { build_failed: 1 },
        durationMs: 1200,
      },
      {
        indexer: "php",
        outcome: "skipped",
        skipReason: "no_vendor_directory",
        issue: { kind: "missing", gap: "no_vendor_directory" },
        skips: { no_vendor_directory: 1 },
        durationMs: 3,
      },
      {
        indexer: "rust",
        outcome: "failed",
        failure: { class: "exit", exitCode: 101 },
        durationMs: 4,
      },
      { indexer: "zoekt", outcome: "indexed", durationMs: 900 },
    ],
    totalMs: 2200,
  }
  const bytes = (value: unknown) => chunks(Buffer.from(JSON.stringify(value)))

  it("reads a report of this run", async () => {
    expect(await readRunReport(bytes(report), runId)).toEqual(report)
  })

  it.each([
    [
      "an unknown skip reason",
      {
        ...report,
        indexers: [
          {
            indexer: "go",
            outcome: "skipped",
            skipReason: "rm -rf",
            durationMs: 1,
          },
        ],
      },
    ],
    ["a text in a number field", { ...report, totalMs: "2200" }],
    [
      "a failure as free text",
      {
        ...report,
        indexers: [
          {
            indexer: "go",
            outcome: "failed",
            failure: { class: "other", message: "see /etc/passwd" },
            durationMs: 1,
          },
        ],
      },
    ],
    [
      "an issue as free text",
      {
        ...report,
        indexers: [
          {
            indexer: "go",
            outcome: "indexed",
            issue: "Go code intelligence is incomplete: see /etc/passwd",
            durationMs: 1,
          },
        ],
      },
    ],
    [
      "a root name in an issue",
      {
        ...report,
        indexers: [
          {
            indexer: "go",
            outcome: "indexed",
            issue: {
              kind: "incomplete",
              missing: 1,
              total: 1,
              timedOut: 0,
              gaps: [],
              names: ["internal/secret"],
            },
            durationMs: 1,
          },
        ],
      },
    ],
    ["a free-text key", { ...report, message: "hello" }],
    ["the report of another run", { ...report, runId: "f".repeat(32) }],
  ])("refuses %s", async (_, bad) => {
    await expect(readRunReport(bytes(bad), runId)).rejects.toMatchObject({
      code: "report_format",
    })
  })

  it("refuses a report too large, before it parses it", async () => {
    const large = Buffer.from(
      `${JSON.stringify(report)}${" ".repeat(64 * 1024)}`,
    )
    await expect(readRunReport(chunks(large), runId)).rejects.toMatchObject({
      code: "total_size",
    })
  })

  it("refuses a report that is not JSON, with no text of it in the error", async () => {
    const error = await readRunReport(
      chunks(Buffer.from("secret-ish text")),
      runId,
    ).catch((caught: unknown) => caught)
    expect(String(error)).not.toContain("secret-ish")
  })
})
