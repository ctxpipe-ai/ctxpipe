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
): Promise<Buffer> {
  const source = join(folder, "source")
  const index = join(folder, "index")
  await mkdir(source, { recursive: true })
  await mkdir(index)
  await writeFile(join(source, "main.go"), "package main\n")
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
