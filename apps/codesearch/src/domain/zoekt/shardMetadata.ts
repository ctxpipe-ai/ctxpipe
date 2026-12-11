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
 * The repositories in the metadata of a Zoekt shard: the `repoMetaData`
 * section of its table of contents (zoekt `index/read.go`,
 * `readTOCSections` and `parseMetadata`). Only the tagged table of contents
 * (format 16 and later) is read; an older or a broken shard fails, and so
 * does a table with a tag that occurs more than once.
 */
async function readShardRepositories(
  path: string,
): Promise<Array<Record<string, unknown>>> {
  const handle = await openJobOutputFile(path)
  try {
    const { size } = await handle.stat()
    const toc = await readSection(handle, size, size - 8)
    const reader = new SectionReader(await readAt(handle, toc.off, toc.sz))
    if (reader.u32() !== 0)
      throw new Error(`${path} has no tagged table of contents`)
    const sections = new Map<string, { off: number; sz: number }>()
    while (!reader.done()) {
      const tag = reader.str()
      const kind = reader.varint()
      // A simple section is one range; a compound one is two (data, index).
      const ranges = kind === 0 ? 1 : kind === 1 || kind === 2 ? 2 : 0
      if (ranges === 0) throw new Error(`${path}: unknown section kind ${kind}`)
      const first = { off: reader.u32(), sz: reader.u32() }
      if (ranges === 2) reader.skip(8)
      // Zoekt reads the entries in sequence. It skips an entry whose kind is
      // not the kind of its section. Thus the broker and Zoekt read the same
      // section only when each tag occurs once and the two metadata sections
      // are simple sections, as Zoekt writes them.
      if (
        sections.has(tag) ||
        (kind !== 0 && (tag === "metaData" || tag === "repoMetaData"))
      )
        throw new Error(`broken Zoekt shard: the section ${tag}`)
      sections.set(tag, first)
    }
    const json = async (tag: string) => {
      const section = sections.get(tag)
      if (!section) throw new Error(`${path} has no ${tag} section`)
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

  skip(length: number): void {
    this.take(length)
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
