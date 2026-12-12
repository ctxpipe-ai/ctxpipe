import { execFileSync } from "node:child_process"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

/** Runs git for a test fixture, with no config of the host. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "a",
      GIT_AUTHOR_EMAIL: "a@example.com",
      GIT_COMMITTER_NAME: "a",
      GIT_COMMITTER_EMAIL: "a@example.com",
    },
  }).trim()
}

/**
 * One real `zoekt-index` shard of `repo`, as the runner writes it: the URL
 * "" and the branch HEAD with no version. `folder` must not exist.
 */
export async function zoektShard(
  folder: string,
  repo: { zoektRepoId: number; zoektName: string },
  files: Record<string, string> = { "main.go": "package main\n" },
): Promise<Buffer> {
  const source = join(folder, "source")
  const index = join(folder, "index")
  await mkdir(source, { recursive: true })
  await mkdir(index)
  for (const [name, text] of Object.entries(files))
    await writeFile(join(source, name), text)
  const meta = join(folder, "meta.json")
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

/**
 * A copy of a Zoekt shard with each byte of the simple section `tag` set to
 * 0xff: the table of contents and the metadata stay as they are (zoekt
 * `index/toc.go`: the table of contents is at the offset in the last 8 bytes,
 * a u32 0, then for each section its tag, its kind, and its offset and size
 * as big-endian u32 values, with a second pair for a compound section).
 */
export function withBrokenSection(shard: Buffer, tag: string): Buffer {
  const copy = Buffer.from(shard)
  let at = copy.readUInt32BE(copy.length - 8)
  const end = at + copy.readUInt32BE(copy.length - 4)
  const varint = () => {
    let value = 0
    for (let shift = 0; ; shift += 7) {
      const byte = copy[at++] as number
      value += (byte & 0x7f) * 2 ** shift
      if (byte < 0x80) return value
    }
  }
  at += 4
  while (at < end) {
    const length = varint()
    const name = copy.toString("utf8", at, at + length)
    at += length
    const kind = varint()
    const off = copy.readUInt32BE(at)
    const sz = copy.readUInt32BE(at + 4)
    at += kind === 0 ? 8 : 16
    if (name === tag && kind === 0) {
      copy.fill(0xff, off, off + sz)
      return copy
    }
  }
  throw new Error(`the shard has no simple section ${tag}`)
}

/** A uvarint of a Zoekt shard at `start`: its value and the next position. */
function varintAt(bytes: Buffer, start: number): [number, number] {
  let value = 0
  for (let at = start, shift = 0; ; shift += 7) {
    const byte = bytes[at++] as number
    value += (byte & 0x7f) * 2 ** shift
    if (byte < 0x80) return [value, at]
  }
}

/** `value` as a uvarint. */
function uvarint(value: number): Buffer {
  const encoded: number[] = []
  for (let rest = value; ; rest = Math.floor(rest / 128)) {
    if (rest < 0x80) {
      encoded.push(rest)
      return Buffer.from(encoded)
    }
    encoded.push((rest % 128) | 0x80)
  }
}

/**
 * A copy of a v16 Zoekt shard in which `change` gives the new bytes of the
 * section `tag` of `kind` (0 simple, 1 compound, 2 lazy compound): its data,
 * and for a compound section also the absolute offset of each item. The new
 * bytes go before the table of contents, and the table points to them.
 */
export function withSection(
  shard: Buffer,
  tag: string,
  kind: 0 | 1 | 2,
  change: (data: Buffer, offsets: number[]) => Buffer[],
): Buffer {
  const tocOff = shard.readUInt32BE(shard.length - 8)
  const tocSz = shard.readUInt32BE(shard.length - 4)
  if (tocOff + tocSz + 8 !== shard.length) throw new Error("not a v16 shard")
  const toc = Buffer.from(shard.subarray(tocOff, tocOff + tocSz))
  let at = 4
  while (at < toc.length) {
    const [length, nameAt] = varintAt(toc, at)
    const name = toc.toString("utf8", nameAt, nameAt + length)
    const [found, fieldAt] = varintAt(toc, nameAt + length)
    at = fieldAt + (found === 0 ? 8 : 16)
    if (name !== tag || found !== kind) continue
    const off = toc.readUInt32BE(fieldAt)
    const data = shard.subarray(off, off + toc.readUInt32BE(fieldAt + 4))
    const offsets =
      kind === 0
        ? []
        : Array.from({ length: toc.readUInt32BE(fieldAt + 12) / 4 }, (_, n) =>
            shard.readUInt32BE(toc.readUInt32BE(fieldAt + 8) + 4 * n),
          )
    const items = change(data, offsets)
    const newData = Buffer.concat(items)
    const parts = [shard.subarray(0, tocOff), newData]
    toc.writeUInt32BE(tocOff, fieldAt)
    toc.writeUInt32BE(newData.length, fieldAt + 4)
    if (kind !== 0) {
      const index = Buffer.alloc(4 * items.length)
      let position = tocOff
      items.forEach((item, n) => {
        index.writeUInt32BE(position, 4 * n)
        position += item.length
      })
      toc.writeUInt32BE(tocOff + newData.length, fieldAt + 8)
      toc.writeUInt32BE(index.length, fieldAt + 12)
      parts.push(index)
    }
    const end = parts.reduce((sum, part) => sum + part.length, 0)
    const trailer = Buffer.alloc(8)
    trailer.writeUInt32BE(end, 0)
    trailer.writeUInt32BE(tocSz, 4)
    return Buffer.concat([...parts, toc, trailer])
  }
  throw new Error(`the shard has no section ${tag} of kind ${kind}`)
}

/**
 * A copy of a Zoekt shard whose simple section `tag`, a list that starts
 * with its count (zoekt `index/bits.go`, `fromSizedDeltas`), states `count`
 * values but holds the same values. Zoekt makes a slice of that capacity at
 * load, so the load takes about 4 bytes of memory for each counted value,
 * and the shard still loads.
 */
export function withInflatedCount(
  shard: Buffer,
  tag: string,
  count: number,
): Buffer {
  return withSection(shard, tag, 0, (data) => [
    uvarint(count),
    data.subarray(varintAt(data, 0)[1]),
  ])
}

/**
 * A copy of a Zoekt shard in which `change` gives the new bytes of the item
 * of each document in the compound section `tag` (`newlines`,
 * `fileSections` or `fileNames`, which zoekt reads only at query time).
 */
export function withDocumentLists(
  shard: Buffer,
  tag: "newlines" | "fileSections" | "fileNames",
  change: (list: Buffer) => Buffer,
): Buffer {
  return withSection(shard, tag, 1, (data, offsets) => {
    const start = offsets[0] ?? 0
    return offsets.map((off, n) =>
      change(
        data.subarray(
          off - start,
          (offsets[n + 1] ?? start + data.length) - start,
        ),
      ),
    )
  })
}

/**
 * A copy of a Zoekt shard in which the list of each document in `tag`
 * states `count` values but holds the same values. Zoekt makes a slice of
 * that capacity when a query matches the document.
 */
export function withInflatedListCounts(
  shard: Buffer,
  tag: "newlines" | "fileSections",
  count: number,
): Buffer {
  return withDocumentLists(shard, tag, (list) =>
    Buffer.concat([uvarint(count), list.subarray(varintAt(list, 0)[1])]),
  )
}

/**
 * A copy of a Zoekt shard in which each posting list of the compound section
 * `tag` (`postings` or `namePostings`) ends in a varint that does not end.
 */
export function withCutPostings(
  shard: Buffer,
  tag: "postings" | "namePostings",
): Buffer {
  return withSection(shard, tag, 1, (data, offsets) => {
    const start = offsets[0] ?? 0
    return offsets.map((off, n) =>
      Buffer.concat([
        data.subarray(
          off - start,
          (offsets[n + 1] ?? start + data.length) - start,
        ),
        Buffer.from([0x80]),
      ]),
    )
  })
}

/** One tar entry, as a run can write it (also a hostile one). */
type TarEntry = {
  name: string
  data?: Buffer
  /** The typeflag; "0" (a regular file) when absent. */
  type?: string
  linkname?: string
  /** The magic and the version; POSIX ustar when absent. */
  magic?: string
  prefix?: string
  badChecksum?: boolean
  /** The size in the header; the length of `data` when absent. */
  size?: number
}

function octal(value: number, length: number): string {
  return `${value.toString(8).padStart(length - 1, "0")}\0`
}

function tarEntry(entry: TarEntry): Buffer {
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

/** A tar file of `entries`, then `end` (by default the two end blocks). */
export function tar(entries: TarEntry[], end = Buffer.alloc(1024)): Buffer {
  return Buffer.concat([...entries.map(tarEntry), end])
}
