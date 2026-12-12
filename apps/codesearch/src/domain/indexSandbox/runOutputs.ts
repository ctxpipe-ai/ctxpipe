/**
 * The strict readers of the output of an index run (ADR-081, decision 2).
 * The run executes repository code, so each byte that it returns is hostile
 * data: the shard tarball and the run report.
 */
import { constants } from "node:fs"
import { type FileHandle, mkdir, open, rm } from "node:fs/promises"
import { join } from "node:path"

import { tryEmitIndexEvent } from "../../observability/indexingLog.js"
import { SCIP_LIMITS } from "../graph/scipProto.js"
import type { ScipIndexerId } from "../indexing/detectLanguages.js"
import type { ZoektRepo } from "../zoekt/pinManager.js"
import {
  checkDocumentLists,
  checkStagedShards,
} from "../zoekt/shardMetadata.js"
import { zoektShardFilePrefix } from "../zoekt/shardPrefix.js"
import {
  INDEX_RUN_REPORT_MAX_BYTES,
  type IndexRunReport,
  indexRunReportSchema,
  shardTarballEntry,
} from "./contract.js"
import { type ShardLoadResult, shardsLoad } from "./shardLoadCheck.js"

/**
 * The size limits of a shard tarball. The limit of a file is the limit of a
 * SCIP file that codesearch reads whole (`SCIP_LIMITS.fileBytes`); the
 * largest SCIP index that we know has 465 MB. The total limit holds that
 * index and the Zoekt shards of the largest hosted repository (718 MB).
 */
const SHARD_TARBALL_LIMITS = {
  fileBytes: SCIP_LIMITS.fileBytes,
  totalBytes: 2 * 1024 ** 3,
}

const BLOCK = 512

/**
 * Why the broker refused an output of a run: a fixed text with a code from
 * a closed list. The run writes the output, so the error holds no text of
 * it, and the telemetry of the broker can carry the error.
 */
export class OutputRefusedError extends Error {
  constructor(
    readonly code:
      | "tar_format"
      | "entry_name"
      | "entry_size"
      | "total_size"
      | "duplicate_entry"
      | "trailing_data"
      | "zoekt_shard"
      | "zoekt_load"
      | "zoekt_shard_memory"
      | "zoekt_run_memory"
      | "report_format"
      | "read_failed",
  ) {
    super(`The broker refused the output of the index run (${code})`)
    this.name = "OutputRefusedError"
  }
}

/** Reads exact byte counts from a stream, and counts all bytes. */
class ByteReader {
  private readonly iterator: AsyncIterator<Uint8Array>
  private buffer: Buffer = Buffer.alloc(0)
  private total = 0

  constructor(
    source: AsyncIterable<Uint8Array>,
    private readonly totalBytes: number,
  ) {
    this.iterator = source[Symbol.asyncIterator]()
  }

  /** Up to `max` bytes, or an empty buffer at the end of the stream. */
  async next(max: number): Promise<Buffer> {
    if (this.buffer.length === 0) {
      const chunk = await this.iterator.next()
      if (chunk.done) return Buffer.alloc(0)
      this.total += chunk.value.length
      if (this.total > this.totalBytes)
        throw new OutputRefusedError("total_size")
      this.buffer = Buffer.from(chunk.value)
    }
    const part = this.buffer.subarray(0, max)
    this.buffer = this.buffer.subarray(part.length)
    return part
  }

  /** Exactly `length` bytes; a shorter stream fails. */
  async exact(length: number): Promise<Buffer> {
    const parts: Buffer[] = []
    let read = 0
    while (read < length) {
      const part = await this.next(length - read)
      if (part.length === 0) throw new OutputRefusedError("tar_format")
      parts.push(part)
      read += part.length
    }
    return Buffer.concat(parts)
  }

  async close(): Promise<void> {
    await this.iterator.return?.()
  }
}

/** A header field up to its first NUL; each byte after the NUL is NUL. */
function field(header: Buffer, start: number, length: number): string {
  const bytes = header.subarray(start, start + length)
  const end = bytes.indexOf(0)
  const value = end === -1 ? bytes : bytes.subarray(0, end)
  if (end !== -1 && bytes.subarray(end).some((byte) => byte !== 0))
    throw new OutputRefusedError("tar_format")
  if (value.some((byte) => byte < 0x20 || byte > 0x7e))
    throw new OutputRefusedError("tar_format")
  return value.toString("ascii")
}

/** An octal number field: digits, then NUL or space. */
function octalField(header: Buffer, start: number, length: number): number {
  const text = header
    .subarray(start, start + length)
    .toString("ascii")
    .replace(/[\0 ]+$/, "")
  if (!/^[0-7]{1,11}$/.test(text)) throw new OutputRefusedError("tar_format")
  return Number.parseInt(text, 8)
}

/**
 * The name and the size of one POSIX ustar header of a regular file. Each
 * other entry type (a link, a device, a FIFO, a directory, a pax or GNU
 * extension header) fails, and so does a header with another magic, a
 * prefix, a link name or a wrong checksum.
 */
function regularFileHeader(header: Buffer): { name: string; size: number } {
  let sum = 0
  for (let index = 0; index < BLOCK; index += 1)
    sum += index >= 148 && index < 156 ? 0x20 : (header[index] ?? 0)
  if (octalField(header, 148, 8) !== sum)
    throw new OutputRefusedError("tar_format")
  if (header.subarray(257, 265).toString("binary") !== "ustar\u000000")
    throw new OutputRefusedError("tar_format")
  const type = header[156]
  if (type !== 0x30 && type !== 0) throw new OutputRefusedError("tar_format")
  if (field(header, 157, 100) !== "" || field(header, 345, 155) !== "")
    throw new OutputRefusedError("tar_format")
  return { name: field(header, 0, 100), size: octalField(header, 124, 12) }
}

/** The files of a shard tarball after the checks. */
export type ShardTarballFiles = {
  /** The Zoekt shards, under their real names. */
  zoektShards: string[]
  scip: Partial<Record<ScipIndexerId, string>>
}

/**
 * Reads the shard tarball of a run into `targetDir`, which this function
 * makes (mode 0700; it must not exist). It accepts only POSIX ustar
 * regular-file entries with the names of the contract
 * (`shardTarballEntry`), each name once, with a size limit for each file
 * and for the whole tarball, and only zero bytes after the two end blocks.
 * It writes each Zoekt shard under its real name and checks the repository
 * id and the name in its metadata against `zoekt` (never against a value of
 * the run), and then that each shard loads within its memory and time
 * limits (`shardsLoad`). When a check fails, it removes `targetDir`, so
 * nothing stays.
 */
export async function readShardTarball(input: {
  source: AsyncIterable<Uint8Array>
  targetDir: string
  zoekt: ZoektRepo
  limits?: Partial<typeof SHARD_TARBALL_LIMITS>
}): Promise<ShardTarballFiles> {
  const limits = { ...SHARD_TARBALL_LIMITS, ...input.limits }
  const zoektDir = join(input.targetDir, "zoekt")
  const scipDir = join(input.targetDir, "scip")
  await mkdir(input.targetDir, { mode: 0o700 })
  const reader = new ByteReader(input.source, limits.totalBytes)
  try {
    await mkdir(zoektDir, { mode: 0o700 })
    await mkdir(scipDir, { mode: 0o700 })
    const files: ShardTarballFiles = { zoektShards: [], scip: {} }
    for (;;) {
      const header = await reader.exact(BLOCK)
      if (header.every((byte) => byte === 0)) break
      const { name, size } = regularFileHeader(header)
      const entry = shardTarballEntry.parse(name)
      if (!entry) throw new OutputRefusedError("entry_name")
      if (size > limits.fileBytes) throw new OutputRefusedError("entry_size")
      let path: string
      if (entry.kind === "zoekt") {
        const shardName = `${zoektShardFilePrefix(input.zoekt.zoektName)}v16.${String(entry.n).padStart(5, "0")}.zoekt`
        path = join(zoektDir, shardName)
        files.zoektShards.push(path)
      } else {
        path = join(scipDir, `${entry.indexer}.scip`)
        files.scip[entry.indexer] = path
      }
      // O_EXCL: a duplicate name fails.
      const file = await open(
        path,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      ).catch((error: NodeJS.ErrnoException) => {
        throw error.code === "EEXIST"
          ? new OutputRefusedError("duplicate_entry")
          : error
      })
      try {
        await copyBytes(reader, file, size)
      } finally {
        await file.close()
      }
      await reader.exact((BLOCK - (size % BLOCK)) % BLOCK)
    }
    if (!(await reader.exact(BLOCK)).every((byte) => byte === 0))
      throw new OutputRefusedError("tar_format")
    for (;;) {
      const rest = await reader.next(64 * 1024)
      if (rest.length === 0) break
      if (rest.some((byte) => byte !== 0))
        throw new OutputRefusedError("trailing_data")
    }
    // The error of the shard check can quote the metadata of a shard.
    await checkStagedShards(zoektDir, input.zoekt).catch(() => {
      throw new OutputRefusedError("zoekt_shard")
    })
    // A shard that crashes its load or a query, or that takes much memory,
    // would harm zoekt-webserver for all organizations (shardLoadCheck.ts).
    const startMs = Date.now()
    const load = await checkShardLoad(files.zoektShards, input.targetDir)
    // The finer cause of a refusal, for triage: the code below is coarser.
    tryEmitIndexEvent("codesearch.index.sandbox.shard_load", {
      result: load,
      shards: files.zoektShards.length,
      durationMs: Date.now() - startMs,
    })
    if (load === "shard_memory")
      throw new OutputRefusedError("zoekt_shard_memory")
    if (load === "run_memory") throw new OutputRefusedError("zoekt_run_memory")
    if (load !== "ok") throw new OutputRefusedError("zoekt_load")
    files.zoektShards.sort()
    return files
  } catch (error) {
    await rm(input.targetDir, { recursive: true, force: true })
    throw error instanceof OutputRefusedError
      ? error
      : new OutputRefusedError("read_failed")
  } finally {
    await reader.close()
  }
}

async function copyBytes(
  reader: ByteReader,
  file: FileHandle,
  size: number,
): Promise<void> {
  let left = size
  while (left > 0) {
    const part = await reader.next(Math.min(left, 1024 * 1024))
    if (part.length === 0) throw new OutputRefusedError("tar_format")
    await file.write(part)
    left -= part.length
  }
}

/**
 * Reads the run report: at most 64 KiB, JSON, the strict schema of the
 * contract, and the run id of this run. A refused report gives an
 * `OutputRefusedError` (`total_size` or `report_format`), with no text of
 * the report.
 */
export async function readRunReport(
  source: AsyncIterable<Uint8Array>,
  runId: string,
): Promise<IndexRunReport> {
  const reader = new ByteReader(source, INDEX_RUN_REPORT_MAX_BYTES)
  const parts: Buffer[] = []
  try {
    for (;;) {
      const part = await reader.next(INDEX_RUN_REPORT_MAX_BYTES)
      if (part.length === 0) break
      parts.push(part)
    }
  } finally {
    await reader.close()
  }
  let json: unknown
  try {
    json = JSON.parse(Buffer.concat(parts).toString("utf8"))
  } catch {
    throw new OutputRefusedError("report_format")
  }
  const result = indexRunReportSchema.safeParse(json)
  if (!result.success || result.data.runId !== runId)
    throw new OutputRefusedError("report_format")
  return result.data
}

/** The strict read of the lists that zoekt decodes at query time, then the load test. */
async function checkShardLoad(
  shards: readonly string[],
  targetDir: string,
): Promise<ShardLoadResult | "document_lists"> {
  for (const shard of shards)
    if (
      !(await checkDocumentLists(shard).then(
        () => true,
        () => false,
      ))
    )
      return "document_lists"
  return shardsLoad(shards, join(targetDir, "load"))
}
