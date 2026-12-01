import { execFileSync } from "node:child_process"
import {
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { checkStagedShards } from "./shardMetadata.js"
import { zoektShardFilePrefix } from "./shardPrefix.js"

/*
 * The broker trap of Zoekt shards (ADR-079, decision 4). `zoekt-index` runs
 * in the sandbox and writes its shards to a folder that the job can write.
 * Before the broker installs a shard, it checks that the repository id and
 * the name in the shard metadata are those of the job. Real `zoekt-index`
 * shards of the codesearch image.
 */

const own = { zoektRepoId: 101, zoektName: "org_own/repo_own/default" }
const victim = { zoektRepoId: 202, zoektName: "org_victim/repo_victim/default" }
let root: string
let source: string

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "codesearch-shard-metadata-"))
  source = join(root, "source")
  await mkdir(source)
  await writeFile(join(source, "main.go"), "package main\n")
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

/** The folder of shards that `zoekt-index` writes for `repo`. */
async function indexAs(
  repo: { zoektRepoId: number; zoektName: string },
  name: string,
): Promise<string> {
  const staging = join(root, name)
  await mkdir(staging)
  const meta = join(root, `${name}.meta.json`)
  await writeFile(
    meta,
    JSON.stringify({
      ID: repo.zoektRepoId,
      Name: repo.zoektName,
      Branches: [{ Name: "HEAD", Version: "0".repeat(40) }],
    }),
  )
  execFileSync("zoekt-index", ["-index", staging, "-meta", meta, source])
  return staging
}

describe("checkStagedShards", () => {
  it("accepts the shards that zoekt-index wrote for the repository of the job", async () => {
    const staging = await indexAs(own, "own")
    await expect(checkStagedShards(staging, own)).resolves.toBeUndefined()
  })

  it("refuses a shard whose metadata names another repository, under the file name of this one", async () => {
    const staging = await indexAs(victim, "victim")
    const [shard] = await readdir(staging)
    await rename(
      join(staging, shard as string),
      join(staging, `${zoektShardFilePrefix(own.zoektName)}v16.00000.zoekt`),
    )
    await expect(checkStagedShards(staging, own)).rejects.toThrow(
      /another repository/,
    )
  })

  it("refuses a metadata sidecar, a symlink and any other file", async () => {
    const prefix = zoektShardFilePrefix(own.zoektName)
    for (const [name, plant] of [
      [
        "sidecar",
        (dir: string) =>
          writeFile(
            join(dir, `${prefix}v16.00000.zoekt.meta`),
            JSON.stringify([{ ID: victim.zoektRepoId, Name: own.zoektName }]),
          ),
      ],
      [
        "symlink",
        (dir: string) =>
          symlink(join(root, "victim"), join(dir, `${prefix}v16.00001.zoekt`)),
      ],
      ["other", (dir: string) => writeFile(join(dir, "notes.txt"), "x")],
    ] as const) {
      const staging = await indexAs(own, `own-${name}`)
      await plant(staging)
      await expect(checkStagedShards(staging, own), name).rejects.toThrow()
    }
  })

  it("refuses a key that Zoekt reads as the id, the name or the format version, in another letter case", async () => {
    const shard = `${zoektShardFilePrefix(own.zoektName)}v17.00000.zoekt`
    const ownRepo = `"ID":${own.zoektRepoId},"Name":"${own.zoektName}"`
    const cases = [
      ["canonical", `{"IndexFormatVersion":17}`, `[{${ownRepo}}]`],
      [
        "id",
        `{"IndexFormatVersion":17}`,
        `[{${ownRepo},"id":${victim.zoektRepoId}}]`,
      ],
      [
        "name",
        `{"IndexFormatVersion":17}`,
        `[{${ownRepo},"nAME":"${victim.zoektName}"}]`,
      ],
      [
        "dotless i",
        `{"IndexFormatVersion":17}`,
        `[{${ownRepo},"\u0131D":${victim.zoektRepoId}}]`,
      ],
      [
        "long s",
        `{"IndexFormatVersion":17,"IndexFormatVer\u017fion":16}`,
        `[{${ownRepo}}]`,
      ],
    ] as const
    for (const [name, metadata, repos] of cases) {
      const staging = join(root, `synthetic-${name.replace(" ", "-")}`)
      await mkdir(staging)
      await writeFile(join(staging, shard), syntheticShard(metadata, repos))
      const check = checkStagedShards(staging, own)
      if (name === "canonical")
        await expect(check, name).resolves.toBeUndefined()
      else await expect(check, name).rejects.toThrow(/broken Zoekt shard/)
    }
  })
})

/**
 * A shard with only the two metadata sections and a tagged table of contents
 * (zoekt `index/write.go`): the bytes of each section, the table, and the
 * offset and size of the table as the last 8 bytes.
 */
function syntheticShard(metadata: string, repos: string): Buffer {
  const u32 = (value: number) => {
    const bytes = Buffer.alloc(4)
    bytes.writeUInt32BE(value)
    return bytes
  }
  const sections = [
    ["metaData", Buffer.from(metadata)],
    ["repoMetaData", Buffer.from(repos)],
  ] as const
  const body: Buffer[] = []
  const toc: Buffer[] = [u32(0)]
  let offset = 0
  for (const [tag, bytes] of sections) {
    body.push(bytes)
    // The tag (uvarint length and bytes), the kind 0 (simple), the range.
    toc.push(Buffer.from([tag.length]), Buffer.from(tag), Buffer.from([0]))
    toc.push(u32(offset), u32(bytes.length))
    offset += bytes.length
  }
  const table = Buffer.concat(toc)
  return Buffer.concat([...body, table, u32(offset), u32(table.length)])
}
