import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readlink,
  rm,
  writeFile,
} from "node:fs/promises"
import { join } from "node:path"

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

// config/paths.js reads these variables when it loads.
const { root } = await vi.hoisted(async () => {
  const { mkdtempSync, realpathSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const root = realpathSync(mkdtempSync(join(tmpdir(), "purge-test-")))
  vi.stubEnv("REPO_CACHE_DIR", join(root, "repo-cache"))
  vi.stubEnv("ZOEKT_INDEX_DIR", join(root, "zoekt-index"))
  return { root }
})

import {
  indexerScopeDir,
  repositoryJobsDir,
  repositoryScopeDir,
  scopeName,
  zoektStoreDirFromIndexDir,
} from "../../config/paths.js"
import {
  isRepoPinned,
  localManifestPath,
  pinRepos,
  resetPinManagerForTests,
} from "../zoekt/pinManager.js"
import {
  zoektRepositoryName,
  zoektShardFilePrefix,
} from "../zoekt/shardPrefix.js"
import { purgeRepositoryFromDisk } from "./purge.js"

const repoCacheDir = join(root, "repo-cache")
const zoektIndexDir = join(root, "zoekt-index")
const zoektHotDir = join(root, "zoekt-hot")

function zoektName(orgId = "org_1", repoId = "repo_abc"): string {
  return zoektRepositoryName({ orgId, repoId })
}

beforeEach(async () => {
  resetPinManagerForTests()
  for (const dir of [repoCacheDir, zoektIndexDir, zoektHotDir]) {
    await rm(dir, { recursive: true, force: true })
    await mkdir(dir, { recursive: true })
  }
})

afterEach(() => {
  resetPinManagerForTests()
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

describe("purgeRepositoryFromDisk", () => {
  it("removes the repo clone directory", async () => {
    const repoDir = repositoryScopeDir("org_1", "repo_abc")
    await mkdir(repoDir, { recursive: true })
    await writeFile(join(repoDir, "HEAD"), "ref: refs/heads/main")

    await purgeRepositoryFromDisk({
      orgId: "org_1",
      repoId: "repo_abc",
    })

    expect(await readdir(repoCacheDir)).not.toContain(
      scopeName("org_1", "repo_abc"),
    )
  })

  it("removes the indexer cache and the job folders of the repository, also read-only ones, and keeps those of other repositories", async () => {
    const indexerCacheDir = join(root, "indexer-cache")
    // A Go module cache is read-only; the test runs as a user that is not
    // root on the host, as the CDK task does.
    const module = join(
      indexerScopeDir("org_1", "repo_abc"),
      "cache",
      "go",
      "m@v1",
    )
    await mkdir(module, { recursive: true })
    await writeFile(join(module, "a.go"), "package m\n")
    await chmod(join(module, "a.go"), 0o444)
    await chmod(module, 0o555)
    // A job folder beside the checkouts, with read-only content.
    const job = join(repositoryJobsDir("org_1", "repo_abc"), "j", "tmp")
    await mkdir(job, { recursive: true })
    await writeFile(join(job, "f"), "x")
    await chmod(job, 0o555)
    await mkdir(join(indexerScopeDir("org_1", "repo_other"), "cache"), {
      recursive: true,
    })

    await purgeRepositoryFromDisk({
      orgId: "org_1",
      repoId: "repo_abc",
    })

    expect(await readdir(indexerCacheDir)).toEqual([
      scopeName("org_1", "repo_other"),
    ])
    expect(await readdir(repoCacheDir)).not.toContain(
      scopeName("org_1", "repo_abc"),
    )
  })

  it("deletes shards matching the stable Zoekt identity", async () => {
    const targetPrefix = zoektShardFilePrefix(zoektName())
    const otherPrefix = zoektShardFilePrefix(zoektName("org_2", "repo_abc"))
    await writeFile(join(zoektIndexDir, `${targetPrefix}v16.00000.zoekt`), "")
    await writeFile(join(zoektIndexDir, `${targetPrefix}v16.00001.zoekt`), "")
    await writeFile(join(zoektIndexDir, `${otherPrefix}v16.00000.zoekt`), "")

    await purgeRepositoryFromDisk({
      orgId: "org_1",
      repoId: "repo_abc",
    })

    const remaining = await readdir(zoektIndexDir)
    expect(remaining).toEqual([`${otherPrefix}v16.00000.zoekt`])
  })

  it("does not false-match shards with adjacent repository ids", async () => {
    const targetPrefix = zoektShardFilePrefix(zoektName("org_1", "repo_foo"))
    const adjacentPrefix = zoektShardFilePrefix(
      zoektName("org_1", "repo_foo_bar"),
    )
    await writeFile(join(zoektIndexDir, `${adjacentPrefix}v16.00000.zoekt`), "")
    await writeFile(join(zoektIndexDir, `${targetPrefix}v16.00000.zoekt`), "")

    await purgeRepositoryFromDisk({
      orgId: "org_1",
      repoId: "repo_foo",
    })

    const remaining = await readdir(zoektIndexDir)
    expect(remaining).toEqual([`${adjacentPrefix}v16.00000.zoekt`])
  })

  it("leaves legacy display-name shards untouched to fail closed", async () => {
    await writeFile(join(zoektIndexDir, "owner%2Frepo_v16.00000.zoekt"), "")

    await purgeRepositoryFromDisk({
      orgId: "org_1",
      repoId: "repo_abc",
    })

    const remaining = await readdir(zoektIndexDir)
    expect(remaining).toEqual(["owner%2Frepo_v16.00000.zoekt"])
  })

  it("handles missing zoekt index directory gracefully", async () => {
    await rm(zoektIndexDir, { recursive: true, force: true })

    await expect(
      purgeRepositoryFromDisk({
        orgId: "org_1",
        repoId: "repo_abc",
      }),
    ).resolves.toBeUndefined()
  })

  it("removes hot symlinks and pin state for the repo", async () => {
    const basename = `${zoektShardFilePrefix(zoektName())}v16.00000.zoekt`
    await writeFile(join(zoektIndexDir, basename), "cold")
    await pinRepos([{ zoektRepoId: 42, zoektName: zoektName() }], {
      coldDir: zoektIndexDir,
      hotDir: zoektHotDir,
      idleTtlMs: 60_000,
    })
    expect(await readlink(join(zoektHotDir, basename))).toBe(
      join(zoektIndexDir, basename),
    )

    await purgeRepositoryFromDisk({
      orgId: "org_1",
      repoId: "repo_abc",
    })

    await expect(lstat(join(zoektHotDir, basename))).rejects.toMatchObject({
      code: "ENOENT",
    })
    await expect(lstat(join(zoektIndexDir, basename))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("removes the shards, hot links, manifest copies and pins of each checkout of the repository, revision checkouts too", async () => {
    const rev = `rev:${"a".repeat(40)}`
    const names = [
      zoektName(),
      zoektRepositoryName({
        orgId: "org_1",
        repoId: "repo_abc",
        checkoutKey: rev,
      }),
    ]
    // A revision checkout of another repository stays.
    const other = zoektRepositoryName({
      orgId: "org_1",
      repoId: "repo_abcd",
      checkoutKey: rev,
    })
    await mkdir(zoektStoreDirFromIndexDir(zoektIndexDir), { recursive: true })
    for (const name of [...names, other]) {
      await writeFile(
        join(zoektIndexDir, `${zoektShardFilePrefix(name)}v16.00000.zoekt`),
        "cold",
      )
      // A temporary shard that a stopped build left.
      await writeFile(
        join(
          zoektIndexDir,
          `${zoektShardFilePrefix(name)}v16.00001.zoekt.1.tmp`,
        ),
        "partial",
      )
      await writeFile(localManifestPath(zoektIndexDir, name), "{}")
    }
    await pinRepos(
      [
        { zoektRepoId: 42, zoektName: names[0] as string },
        { zoektRepoId: 43, zoektName: names[1] as string },
        { zoektRepoId: 44, zoektName: other },
      ],
      { coldDir: zoektIndexDir, hotDir: zoektHotDir, idleTtlMs: 60_000 },
    )

    await purgeRepositoryFromDisk({ orgId: "org_1", repoId: "repo_abc" })

    const otherShard = `${zoektShardFilePrefix(other)}v16.00000.zoekt`
    expect(await readdir(zoektIndexDir)).toEqual(
      [
        ".store",
        otherShard,
        `${zoektShardFilePrefix(other)}v16.00001.zoekt.1.tmp`,
      ].sort(),
    )
    expect(await readdir(zoektHotDir)).toEqual([otherShard])
    expect(await readdir(zoektStoreDirFromIndexDir(zoektIndexDir))).toEqual([
      `${encodeURIComponent(other)}.json`,
    ])
    expect([42, 43, 44].map(isRepoPinned)).toEqual([false, false, true])
  })
})
