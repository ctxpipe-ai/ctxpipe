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

/**
 * A copy of a Zoekt shard whose simple section `tag`, a list that starts
 * with its count (zoekt `index/bits.go`, `fromSizedDeltas`), states `count`
 * values but holds the same values. Zoekt makes a slice of that capacity at
 * load, so the load takes about 4 bytes of memory for each counted value,
 * and the shard still loads. The new section goes before the table of
 * contents, and the table points to it.
 */
export function withInflatedCount(
  shard: Buffer,
  tag: string,
  count: number,
): Buffer {
  const tocOff = shard.readUInt32BE(shard.length - 8)
  const tocSz = shard.readUInt32BE(shard.length - 4)
  if (tocOff + tocSz + 8 !== shard.length) throw new Error("not a v16 shard")
  const toc = Buffer.from(shard.subarray(tocOff, tocOff + tocSz))
  const varintAt = (bytes: Buffer, start: number): [number, number] => {
    let value = 0
    for (let at = start, shift = 0; ; shift += 7) {
      const byte = bytes[at++] as number
      value += (byte & 0x7f) * 2 ** shift
      if (byte < 0x80) return [value, at]
    }
  }
  const encoded: number[] = []
  for (let rest = count; ; rest = Math.floor(rest / 128)) {
    if (rest < 0x80) {
      encoded.push(rest)
      break
    }
    encoded.push((rest % 128) | 0x80)
  }
  let at = 4
  while (at < toc.length) {
    const [length, nameAt] = varintAt(toc, at)
    const name = toc.toString("utf8", nameAt, nameAt + length)
    const [kind, fieldAt] = varintAt(toc, nameAt + length)
    at = fieldAt + (kind === 0 ? 8 : 16)
    if (name !== tag || kind !== 0) continue
    const off = toc.readUInt32BE(fieldAt)
    const old = shard.subarray(off, off + toc.readUInt32BE(fieldAt + 4))
    const section = Buffer.concat([
      Buffer.from(encoded),
      old.subarray(varintAt(old, 0)[1]),
    ])
    toc.writeUInt32BE(tocOff, fieldAt)
    toc.writeUInt32BE(section.length, fieldAt + 4)
    const trailer = Buffer.alloc(8)
    trailer.writeUInt32BE(tocOff + section.length, 0)
    trailer.writeUInt32BE(tocSz, 4)
    return Buffer.concat([shard.subarray(0, tocOff), section, toc, trailer])
  }
  throw new Error(`the shard has no simple section ${tag}`)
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
