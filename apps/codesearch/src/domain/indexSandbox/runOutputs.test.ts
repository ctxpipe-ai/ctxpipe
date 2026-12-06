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

import { zoektShardFilePrefix } from "../zoekt/shardPrefix.js"
import { readRunReport, readShardTarball } from "./runOutputs.js"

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

/** One shard that `zoekt-index` writes for `repo`. */
async function shardOf(repo: typeof own, name: string): Promise<Buffer> {
  const source = join(root, `${name}-source`)
  const index = join(root, `${name}-index`)
  await mkdir(source)
  await mkdir(index)
  await writeFile(join(source, "main.go"), "package main\n")
  const meta = join(root, `${name}.meta.json`)
  await writeFile(
    meta,
    JSON.stringify({
      ID: repo.zoektRepoId,
      Name: repo.zoektName,
      URL: "",
      Branches: [{ Name: "HEAD", Version: "" }],
    }),
  )
  execFileSync("zoekt-index", ["-index", index, "-meta", meta, source])
  const [file] = await readdir(index)
  if (!file) throw new Error("zoekt-index wrote no shard")
  return readFile(join(index, file))
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "codesearch-run-outputs-"))
  ownShard = await shardOf(own, "own")
  otherShard = await shardOf(other, "other")
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

type Entry = {
  name: string
  data?: Buffer
  type?: string
  linkname?: string
  magic?: string
  prefix?: string
  /** A size field that differs from the data length. */
  size?: number
  badChecksum?: boolean
}

function octal(value: number, length: number): string {
  return `${value.toString(8).padStart(length - 1, "0")}\0`
}

/** A tar header and data, as a hostile run can write it. */
function tarEntry(entry: Entry): Buffer {
  const data = entry.data ?? Buffer.alloc(0)
  const header = Buffer.alloc(512)
  header.write(entry.name, 0, 100, "utf8")
  header.write(octal(0o644, 8), 100, "ascii")
  header.write(octal(0, 8), 108, "ascii")
  header.write(octal(0, 8), 116, "ascii")
  header.write(octal(entry.size ?? data.length, 12), 124, "ascii")
  header.write(octal(0, 12), 136, "ascii")
  header.write(entry.type ?? "0", 156, "ascii")
  header.write(entry.linkname ?? "", 157, 100, "utf8")
  header.write(entry.magic ?? "ustar\u000000", 257, "binary")
  header.write(entry.prefix ?? "", 345, 155, "utf8")
  header.fill(" ", 148, 156)
  let sum = 0
  for (const byte of header) sum += byte
  if (entry.badChecksum) sum += 1
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii")
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512)
  return Buffer.concat([header, data, padding])
}

function tar(entries: Entry[], end = Buffer.alloc(1024)): Buffer {
  return Buffer.concat([...entries.map(tarEntry), end])
}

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
    const targetDir = newTarget()
    const result = await readShardTarball({
      source: chunks(
        tar([goScip, zoekt0(), { name: "zoekt/1.zoekt", data: ownShard }]),
      ),
      targetDir,
      zoekt: own,
    })
    const prefix = zoektShardFilePrefix(own.zoektName)
    expect(result.zoektShards).toEqual([
      join(targetDir, "zoekt", `${prefix}v16.00000.zoekt`),
      join(targetDir, "zoekt", `${prefix}v16.00001.zoekt`),
    ])
    expect(result.scip).toEqual({ go: join(targetDir, "scip", "go.scip") })
    expect(await readFile(join(targetDir, "scip", "go.scip"), "utf8")).toBe(
      "go index",
    )
    expect((await stat(targetDir)).mode & 0o777).toBe(0o700)
  })

  it("accepts an empty tarball", async () => {
    const result = await readShardTarball({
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
    "refuses %s, and writes nothing",
    async (_, bytes, limits) => {
      const targetDir = newTarget()
      await expect(
        readShardTarball({
          source: chunks(bytes),
          targetDir,
          zoekt: own,
          limits,
        }),
      ).rejects.toThrow()
      await expect(stat(targetDir)).rejects.toMatchObject({ code: "ENOENT" })
    },
  )

  it("refuses a target folder that exists", async () => {
    const targetDir = newTarget()
    await mkdir(targetDir)
    await expect(
      readShardTarball({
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
      { indexer: "go", outcome: "indexed", durationMs: 1200 },
      {
        indexer: "php",
        outcome: "skipped",
        skipReason: "no_vendor_directory",
        durationMs: 3,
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
    ["a free-text key", { ...report, message: "hello" }],
    ["the report of another run", { ...report, runId: "f".repeat(32) }],
  ])("refuses %s", async (_, bad) => {
    await expect(readRunReport(bytes(bad), runId)).rejects.toThrow()
  })

  it("refuses a report too large, before it parses it", async () => {
    const large = Buffer.from(
      `${JSON.stringify(report)}${" ".repeat(64 * 1024)}`,
    )
    await expect(readRunReport(chunks(large), runId)).rejects.toThrow(/64 KiB/)
  })

  it("refuses a report that is not JSON, with no text of it in the error", async () => {
    const error = await readRunReport(
      chunks(Buffer.from("secret-ish text")),
      runId,
    ).catch((caught: unknown) => caught)
    expect(String(error)).not.toContain("secret-ish")
  })
})
