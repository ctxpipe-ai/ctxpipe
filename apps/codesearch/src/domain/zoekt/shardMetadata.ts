import { type FileHandle, readdir } from "node:fs/promises"
import { join } from "node:path"

import { z } from "zod"

import { openJobOutputFile } from "../repositories/paths.js"
import { isZoektShardBasenameForName } from "./shardPrefix.js"

/**
 * Checks the shards that `zoekt-index` wrote to `stagingDir` before the
 * broker installs them (ADR-079, decision 4). `zoekt-index` runs in the
 * sandbox and writes to a folder that the job can write, so each file must
 * be a regular `.zoekt` shard of the repository of the job, and each
 * repository in its metadata must have the id and the name of that
 * repository. It refuses a `.meta` sidecar, because Zoekt reads the sidecar
 * in place of the metadata in the shard. It throws at the first file that
 * does not pass.
 */
export async function checkStagedShards(
  stagingDir: string,
  repo: { zoektRepoId: number; zoektName: string },
): Promise<void> {
  for (const name of await readdir(stagingDir)) {
    const path = join(stagingDir, name)
    if (
      !name.endsWith(".zoekt") ||
      !isZoektShardBasenameForName(name, repo.zoektName)
    )
      throw new Error(
        `zoekt-index left ${name}, which is not a shard of this repository`,
      )
    // A symlink or another kind of file fails in openJobOutputFile.
    for (const shardRepo of await readShardRepositories(path))
      if (
        goField(shardRepo, "ID") !== repo.zoektRepoId ||
        goField(shardRepo, "Name") !== repo.zoektName
      )
        throw new Error(
          `The shard ${name} names another repository in its metadata`,
        )
  }
}

/**
 * Checks the items of each document that zoekt 596c362f reads only at query
 * time, and that neither the load nor the load test reads:
 * - The newline offsets (`newlines`) and the symbol sections
 *   (`fileSections`; zoekt `index/read.go`, `readNewlines` and
 *   `readDocSections`). Each list starts with a count that zoekt uses as the
 *   capacity of a slice, and a varint that does not end makes its decode
 *   loop run without end, in the zoekt-webserver of all organizations. So
 *   each list must be whole varints, and its count must be the number of
 *   values after it, as zoekt writes it (`toSizedDeltas`).
 * - The contents (`fileContents`) and the name (`fileNames`). zoekt puts a
 *   matched line and the name into its answer, which zoekt-webserver and
 *   codesearch encode and read whole. So a document has at most 2 MiB, the
 *   file limit of `zoekt-index` that the runner keeps (`2 << 20`, zoekt
 *   `index/builder.go`), and a name at most 4096 bytes, the path limit of
 *   Linux with which `zoekt-index` opens each file.
 * - The other strings that zoekt copies into an answer: the parent and the
 *   kind of a symbol (`symbolMap`, `symbolKindMap`, `symbolMetaData`), and
 *   the language and the branch names of the metadata. The image has no
 *   ctags, so `zoekt-index` writes no symbol, and these sections must be
 *   empty (the honest shards of the tests show it). Each metadata section has
 *   at most 16 KiB: the shards of kubernetes and next.js have at most 771
 *   bytes (2026-12-12, Melbourne).
 * Each other section that zoekt reads at query time is a view of the file
 * that zoekt checks against its size, is decoded at load (the load test sees
 * it), or fails with a panic that zoekt-webserver recovers for each shard.
 * The posting lists are of the last kind: their iterator panics on a varint
 * that does not end (`index/hititer.go`, `validatePostingVarint`). Re-check
 * this when the zoekt pin changes.
 */
export async function checkDocumentLists(path: string): Promise<void> {
  const handle = await openJobOutputFile(path)
  try {
    const sections = await readToc(handle, path)
    for (const [tag, maxBytes] of [
      ["metaData", 16 * 1024],
      ["repoMetaData", 16 * 1024],
      ["symbolMap", 0],
      ["symbolKindMap", 0],
      ["symbolMetaData", 0],
    ] as const) {
      const section = sections.get(tag)
      if (!section || section.sz > maxBytes || (section.index?.sz ?? 0) > 0)
        throw new Error(`broken Zoekt shard: the section ${tag}`)
    }
    for (const [tag, maxBytes, check] of [
      ["fileContents", 2 * 1024 * 1024, undefined],
      ["fileNames", 4096, undefined],
      // A list of a file of 2 MiB is about as large as the file.
      ["newlines", 16 * 1024 * 1024, checkList],
      ["fileSections", 16 * 1024 * 1024, checkList],
    ] as const) {
      const section = sections.get(tag)
      if (section?.kind !== 1 || !section.index || section.index.sz % 4 !== 0)
        throw new Error(`broken Zoekt shard: the section ${tag}`)
      await checkItems(handle, section, section.index, maxBytes, check)
    }
  } finally {
    await handle.close()
  }
}

/**
 * Checks the size of each item of a compound section, and with `check` its
 * bytes. Zoekt finds item `i` at `offsets[i] - offsets[0]` in the data, and
 * the last one ends at the end of the data (`relativeIndex`). Zoekt writes
 * the items one after the other, so the first offset is the start of the
 * data and the offsets do not go down.
 */
async function checkItems(
  handle: FileHandle,
  data: { off: number; sz: number },
  index: { off: number; sz: number },
  maxBytes: number,
  check?: (item: Buffer) => void,
): Promise<void> {
  const offsets = await readAt(handle, index.off, index.sz)
  const end = data.off + data.sz
  if (offsets.length > 0 && offsets.readUInt32BE(0) !== data.off)
    throw new Error("broken Zoekt shard: an item index")
  // A part of the data, read in steps of at least 4 MiB.
  let chunk: Buffer = Buffer.alloc(0)
  let chunkOff = data.off
  for (let at = 0; at < offsets.length; at += 4) {
    const start = offsets.readUInt32BE(at)
    const stop = at + 4 < offsets.length ? offsets.readUInt32BE(at + 4) : end
    if (stop < start || stop > end || stop - start > maxBytes)
      throw new Error("broken Zoekt shard: an item index")
    if (!check) continue
    if (stop > chunkOff + chunk.length) {
      chunkOff = start
      chunk = await readAt(
        handle,
        start,
        Math.min(Math.max(stop - start, 4 * 1024 * 1024), end - start),
      )
    }
    check(chunk.subarray(start - chunkOff, stop - chunkOff))
  }
}

/**
 * A list as zoekt reads it with `binary.Uvarint`: a varint has at most 10
 * bytes, and its tenth byte is 0 or 1. An empty list decodes to no values.
 */
function checkList(list: Buffer): void {
  let at = 0
  let count = -1
  let values = 0
  while (at < list.length) {
    let value = 0
    for (let length = 0; ; length++) {
      const byte = list[at++]
      if (byte === undefined || length === 10)
        throw new Error("broken Zoekt shard: a varint")
      value += (byte & 0x7f) * 2 ** (7 * length)
      if (byte < 0x80) {
        if (length === 9 && byte > 1)
          throw new Error("broken Zoekt shard: a varint")
        break
      }
    }
    if (count < 0) count = value
    else values++
  }
  if (count >= 0 && count !== values)
    throw new Error("broken Zoekt shard: the count of a list")
}

/** A section of the table of contents; a compound one also has an index. */
type TocSection = {
  kind: number
  off: number
  sz: number
  index?: { off: number; sz: number }
}

/**
 * The tagged table of contents of a Zoekt shard (format 16 and later; zoekt
 * `index/read.go`, `readTOCSections`). An older or a broken shard fails, and
 * so does a table with a tag that occurs more than once.
 */
async function readToc(
  handle: FileHandle,
  path: string,
): Promise<Map<string, TocSection>> {
  const { size } = await handle.stat()
  const toc = await readSection(handle, size, size - 8)
  const reader = new SectionReader(await readAt(handle, toc.off, toc.sz))
  if (reader.u32() !== 0)
    throw new Error(`${path} has no tagged table of contents`)
  const sections = new Map<string, TocSection>()
  while (!reader.done()) {
    const tag = reader.str()
    const kind = reader.varint()
    // A simple section is one range; a compound one is two (data, index).
    if (kind > 2) throw new Error(`${path}: unknown section kind ${kind}`)
    const section: TocSection = { kind, off: reader.u32(), sz: reader.u32() }
    if (kind !== 0) section.index = { off: reader.u32(), sz: reader.u32() }
    // Zoekt reads the entries in sequence, and it skips an entry whose kind
    // is not the kind of its section. Thus the broker and Zoekt read the
    // same section only when each tag occurs once.
    if (sections.has(tag))
      throw new Error(`broken Zoekt shard: the section ${tag}`)
    sections.set(tag, section)
  }
  return sections
}

/**
 * The repositories in the metadata of a Zoekt shard: the `repoMetaData`
 * section of its table of contents (zoekt `index/read.go`,
 * `parseMetadata`).
 */
async function readShardRepositories(
  path: string,
): Promise<Array<Record<string, unknown>>> {
  const handle = await openJobOutputFile(path)
  try {
    const sections = await readToc(handle, path)
    const json = async (tag: string) => {
      const section = sections.get(tag)
      // Zoekt writes both metadata sections as simple sections.
      if (section?.kind !== 0)
        throw new Error(`broken Zoekt shard: the section ${tag}`)
      const bytes = await readAt(handle, section.off, section.sz)
      return JSON.parse(bytes.toString("utf8")) as unknown
    }
    const version = z
      .number()
      .optional()
      .parse(
        goField(jsonObject.parse(await json("metaData")), "IndexFormatVersion"),
      )
    const repos = await json("repoMetaData")
    // Format 17 and later hold a list; format 16 holds one repository.
    const list = z
      .array(jsonObject)
      .min(1)
      .parse((version ?? 0) >= 17 ? repos : [repos])
    return list
  } finally {
    await handle.close()
  }
}

const jsonObject = z.record(z.string(), z.unknown())

/**
 * The value of `field` in a JSON object, as Zoekt (Go `encoding/json`) reads
 * it. Go matches a key to a field without regard to letter case, with
 * Unicode case folding, and the last match wins, so `{"ID": 1, "id": 2}`
 * gives 2 in Go. The broker and Zoekt must read the same value, so a key
 * that only differs in letter case from `field` is refused, and so is each
 * key with a character that is not ASCII (Zoekt writes only ASCII field
 * names).
 */
function goField(object: Record<string, unknown>, field: string): unknown {
  for (const key of Object.keys(object))
    if (
      /[^\x20-\x7e]/.test(key) ||
      (key !== field && key.toLowerCase() === field.toLowerCase())
    )
      throw new Error(`broken Zoekt shard: the key ${key} beside ${field}`)
  return object[field]
}

/** A (offset, size) pair of big-endian u32 values at `at`, inside the file. */
async function readSection(
  handle: FileHandle,
  size: number,
  at: number,
): Promise<{ off: number; sz: number }> {
  const bytes = await readAt(handle, at, 8)
  const section = { off: bytes.readUInt32BE(0), sz: bytes.readUInt32BE(4) }
  if (section.off + section.sz > size) throw new Error("broken Zoekt shard")
  return section
}

async function readAt(
  handle: FileHandle,
  position: number,
  length: number,
): Promise<Buffer> {
  // The metadata of a shard is small; a large section is a broken shard.
  if (position < 0 || length > 16 * 1024 * 1024)
    throw new Error("broken Zoekt shard")
  const buffer = Buffer.alloc(length)
  const { bytesRead } = await handle.read(buffer, 0, length, position)
  if (bytesRead !== length) throw new Error("broken Zoekt shard")
  return buffer
}

/** Reads the table of contents: u32, uvarint and length-prefixed strings. */
class SectionReader {
  private at = 0
  constructor(private readonly bytes: Buffer) {}

  done(): boolean {
    return this.at >= this.bytes.length
  }

  u32(): number {
    return this.take(4).readUInt32BE(0)
  }

  varint(): number {
    let value = 0
    for (let shift = 0; shift < 35; shift += 7) {
      const byte = this.take(1)[0] as number
      value += (byte & 0x7f) * 2 ** shift
      if (byte < 0x80) return value
    }
    throw new Error("broken Zoekt shard")
  }

  str(): string {
    return this.take(this.varint()).toString("utf8")
  }

  private take(length: number): Buffer {
    if (this.at + length > this.bytes.length)
      throw new Error("broken Zoekt shard")
    const part = this.bytes.subarray(this.at, this.at + length)
    this.at += length
    return part
  }
}
