import { execFile } from "node:child_process"
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  boundIndexerCache,
  indexerCacheEnv,
  removeIndexerJobDirs,
  withIndexerJobDir,
} from "./indexerCache.js"

let base: string
let cacheRoot: string
let repoCacheRoot: string

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "indexer-cache-"))
  cacheRoot = join(base, "indexer-cache")
  repoCacheRoot = join(base, "repo-cache")
  await mkdir(cacheRoot)
})

afterEach(async () => {
  await removeIndexerJobDirs({
    indexerCacheDir: cacheRoot,
    repoCacheDir: repoCacheRoot,
  })
  await boundIndexerCache(cacheRoot, 0)
  await rm(base, { recursive: true, force: true })
})

/** The job folders and the cache of a repository. */
const scope = (orgId: string, repoId: string) => ({
  jobsDir: join(repoCacheRoot, orgId, repoId, "jobs"),
  cacheDir: join(cacheRoot, orgId, repoId, "cache"),
})

/**
 * A cache of one repository with a read-only Go module (a Go module cache
 * keeps its files and folders read-only), last used `daysAgo` days ago.
 */
async function writeRepositoryCache(
  scope: string,
  bytes: number,
  daysAgo: number,
): Promise<void> {
  const moduleDir = join(cacheRoot, scope, "cache", "go", "pkg", "mod", "m@v1")
  await mkdir(moduleDir, { recursive: true })
  await writeFile(join(moduleDir, "a.go"), Buffer.alloc(bytes))
  await chmod(join(moduleDir, "a.go"), 0o444)
  await chmod(moduleDir, 0o555)
  const time = new Date(Date.now() - daysAgo * 24 * 3600 * 1000)
  await utimes(join(cacheRoot, scope, "cache"), time, time)
}

async function caches(): Promise<string[]> {
  const found: string[] = []
  for (const org of await readdir(cacheRoot))
    for (const repo of await readdir(join(cacheRoot, org)))
      if ((await readdir(join(cacheRoot, org, repo))).includes("cache"))
        found.push(`${org}/${repo}`)
  return found.sort()
}

describe("withIndexerJobDir", () => {
  it("gives the job an empty temp folder in a job folder beside the checkouts of its repository, and removes the job folder after success", async () => {
    const { jobsDir, cacheDir } = scope("org_a", "repo_a")
    let seen = ""
    const result = await withIndexerJobDir(
      scope("org_a", "repo_a"),
      async (tempDir) => {
        seen = tempDir
        expect(await readdir(tempDir)).toEqual([])
        await writeFile(join(tempDir, "scratch"), "x")
        return 42
      },
    )
    expect(result).toBe(42)
    expect(seen).toMatch(new RegExp(`^${jobsDir}/[0-9a-f-]{36}/tmp$`))
    expect(await readdir(jobsDir)).toEqual([])
    expect(await readdir(cacheDir)).toEqual([])
  })

  it("removes the job folder after a failure, also with read-only content", async () => {
    await expect(
      withIndexerJobDir(scope("org_a", "repo_a"), async (tempDir) => {
        const locked = join(tempDir, "locked")
        await mkdir(locked)
        await writeFile(join(locked, "f"), "x")
        await chmod(locked, 0o555)
        throw new Error("indexer failed")
      }),
    ).rejects.toThrow("indexer failed")
    expect(await readdir(scope("org_a", "repo_a").jobsDir)).toEqual([])
  })

  it("marks the cache of the repository as used now", async () => {
    await writeRepositoryCache("org_a/repo_old", 256 * 1024, 30)
    await writeRepositoryCache("org_a/repo_new", 256 * 1024, 1)

    await withIndexerJobDir(scope("org_a", "repo_old"), async () => 0)
    await boundIndexerCache(cacheRoot, 400 * 1024)

    expect(await caches()).toEqual(["org_a/repo_old"])
  })
})

describe("boundIndexerCache", () => {
  it("keeps all caches when the tree is below the bound", async () => {
    await writeRepositoryCache("org_a/repo_a", 64 * 1024, 2)
    await writeRepositoryCache("org_b/repo_b", 64 * 1024, 1)

    expect(await boundIndexerCache(cacheRoot, 10 * 1024 * 1024)).toMatchObject({
      removed: 0,
    })
    expect(await caches()).toEqual(["org_a/repo_a", "org_b/repo_b"])
  })

  it("removes the least recently used caches of repositories, read-only Go modules too, until the tree is below the bound", async () => {
    await writeRepositoryCache("org_a/repo_old", 256 * 1024, 30)
    await writeRepositoryCache("org_b/repo_mid", 256 * 1024, 10)
    await writeRepositoryCache("org_a/repo_new", 256 * 1024, 1)

    const result = await boundIndexerCache(cacheRoot, 600 * 1024)

    expect(result.removed).toBe(1)
    expect(result.bytes).toBeGreaterThan(600 * 1024)
    expect(await caches()).toEqual(["org_a/repo_new", "org_b/repo_mid"])
  })

  it("creates a missing cache root", async () => {
    const missing = join(cacheRoot, "not-yet")
    expect(await boundIndexerCache(missing, 1024 * 1024)).toMatchObject({
      removed: 0,
    })
    expect(await readdir(missing)).toEqual([])
  })
})

describe("removeIndexerJobDirs", () => {
  it("removes the job folders that a crash left and the folders of the earlier layouts, and keeps the caches and the checkouts of the repositories", async () => {
    const leftover = join(scope("org_a", "repo_a").jobsDir, "j", "tmp")
    await mkdir(leftover, { recursive: true })
    await chmod(leftover, 0o555)
    await mkdir(
      join(repoCacheRoot, "org_a", "repo_a", "checkouts", "default"),
      {
        recursive: true,
      },
    )
    await mkdir(join(cacheRoot, "org_a", "repo_a", "cache", "npm"), {
      recursive: true,
    })
    // The job folders in the indexer cache, before they moved beside the
    // checkouts, and the shared cache before that.
    await mkdir(join(cacheRoot, "org_a", "repo_a", "jobs", "j"), {
      recursive: true,
    })
    for (const legacy of ["go", "go-build", "npm", "xdg", "runs"])
      await mkdir(join(cacheRoot, legacy, "x"), { recursive: true })

    await removeIndexerJobDirs({
      indexerCacheDir: cacheRoot,
      repoCacheDir: repoCacheRoot,
    })

    expect(await readdir(cacheRoot)).toEqual(["org_a"])
    expect(await readdir(join(cacheRoot, "org_a", "repo_a"))).toEqual(["cache"])
    expect(await readdir(join(repoCacheRoot, "org_a", "repo_a"))).toEqual([
      "checkouts",
    ])
  })
})

describe("indexerCacheEnv", () => {
  it("gives a real JVM the home folder in the cache of the repository and the temp folder of the job", async () => {
    // The codesearch lanes run this test in the test image, which has Java.
    const cacheDir = join(cacheRoot, "org_a", "repo_a", "cache")
    const tempDir = join(scope("org_a", "repo_a").jobsDir, "j", "tmp")
    const { stderr } = await promisify(execFile)(
      "java",
      ["-XshowSettings:properties", "-version"],
      {
        env: { PATH: process.env.PATH, ...indexerCacheEnv(cacheDir, tempDir) },
      },
    )
    expect(stderr).toContain(`user.home = ${join(cacheDir, "home")}`)
    expect(stderr).toContain(`java.io.tmpdir = ${tempDir}`)
  })

  it("puts the Cargo home in the cache of the repository", () => {
    expect(indexerCacheEnv("/c", "/t")).toMatchObject({
      CARGO_HOME: "/c/cargo",
    })
  })

  it("keeps Go, Cargo and Maven off their registries in an offline run", () => {
    expect(indexerCacheEnv("/c", "/t", true)).toMatchObject({
      GOPROXY: "off",
      CARGO_NET_OFFLINE: "true",
      MAVEN_ARGS: "--offline",
    })
  })

  it("lets Go, Cargo and Maven use their registries by default", () => {
    const env = indexerCacheEnv("/c", "/t")
    expect(env).not.toHaveProperty("GOPROXY")
    expect(env).not.toHaveProperty("CARGO_NET_OFFLINE")
    expect(env).not.toHaveProperty("MAVEN_ARGS")
  })
})
