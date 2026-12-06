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
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { scopeName } from "../../config/paths.js"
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
  await removeIndexerJobDirs(repoCacheRoot)
  await boundIndexerCache(cacheRoot, 0)
  await rm(base, { recursive: true, force: true })
})

/** The scope folder name of a repository `<orgId>/<repoId>`. */
const name = (repository: string) => {
  const [orgId, repoId] = repository.split("/") as [string, string]
  return scopeName(orgId, repoId, repoCacheRoot)
}

/** The job folders and the cache of a repository. */
const scope = (orgId: string, repoId: string) => ({
  jobsDir: join(repoCacheRoot, name(`${orgId}/${repoId}`), "jobs"),
  cacheDir: join(cacheRoot, name(`${orgId}/${repoId}`), "cache"),
})

/**
 * A cache of one repository with a read-only Go module (a Go module cache
 * keeps its files and folders read-only), last used `daysAgo` days ago.
 */
async function writeRepositoryCache(
  repository: string,
  bytes: number,
  daysAgo: number,
): Promise<void> {
  const scope = name(repository)
  const moduleDir = join(cacheRoot, scope, "cache", "go", "pkg", "mod", "m@v1")
  await mkdir(moduleDir, { recursive: true })
  await writeFile(join(moduleDir, "a.go"), Buffer.alloc(bytes))
  await chmod(join(moduleDir, "a.go"), 0o444)
  await chmod(moduleDir, 0o555)
  const time = new Date(Date.now() - daysAgo * 24 * 3600 * 1000)
  await utimes(join(cacheRoot, scope, "cache"), time, time)
}

/** The scope names of the repositories whose cache is there. */
async function caches(): Promise<string[]> {
  const found: string[] = []
  for (const scope of await readdir(cacheRoot))
    if ((await readdir(join(cacheRoot, scope))).includes("cache"))
      found.push(scope)
  return found.sort()
}

/** The scope names of `repositories`, sorted. */
const names = (...repositories: string[]) => repositories.map(name).sort()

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

    expect(await caches()).toEqual(names("org_a/repo_old"))
  })
})

describe("boundIndexerCache", () => {
  it("keeps all caches when the tree is below the bound", async () => {
    await writeRepositoryCache("org_a/repo_a", 64 * 1024, 2)
    await writeRepositoryCache("org_b/repo_b", 64 * 1024, 1)

    expect(await boundIndexerCache(cacheRoot, 10 * 1024 * 1024)).toMatchObject({
      removed: 0,
    })
    expect(await caches()).toEqual(names("org_a/repo_a", "org_b/repo_b"))
  })

  it("removes the least recently used caches of repositories, read-only Go modules too, until the tree is below the bound", async () => {
    await writeRepositoryCache("org_a/repo_old", 256 * 1024, 30)
    await writeRepositoryCache("org_b/repo_mid", 256 * 1024, 10)
    await writeRepositoryCache("org_a/repo_new", 256 * 1024, 1)

    const result = await boundIndexerCache(cacheRoot, 600 * 1024)

    expect(result.removed).toBe(1)
    expect(result.bytes).toBeGreaterThan(600 * 1024)
    expect(await caches()).toEqual(names("org_a/repo_new", "org_b/repo_mid"))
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
  it("removes the job folders that a crash left, and keeps the caches and the checkouts of the repositories", async () => {
    const leftover = join(scope("org_a", "repo_a").jobsDir, "j", "tmp")
    await mkdir(leftover, { recursive: true })
    await chmod(leftover, 0o555)
    await mkdir(
      join(repoCacheRoot, name("org_a/repo_a"), "checkouts", "default"),
      { recursive: true },
    )
    await mkdir(join(scope("org_a", "repo_a").cacheDir, "npm"), {
      recursive: true,
    })

    await removeIndexerJobDirs(repoCacheRoot)

    expect(await readdir(cacheRoot)).toEqual([name("org_a/repo_a")])
    expect(await readdir(join(cacheRoot, name("org_a/repo_a")))).toEqual([
      "cache",
    ])
    expect(await readdir(join(repoCacheRoot, name("org_a/repo_a")))).toEqual([
      "checkouts",
    ])
  })
})

describe("indexerCacheEnv", () => {
  it("gives a real JVM the home folder in the cache of the repository and the temp folder of the job", async () => {
    // The codesearch lanes run this test in the test image, which has Java.
    const cacheDir = scope("org_a", "repo_a").cacheDir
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

  // An index run in its isolated sandbox runs its jobs with no wrapper
  // (ADR-081), so this env keeps the downloads of the build tools off: a
  // JVM (Maven, Gradle and their wrappers) and curl get a proxy that
  // answers nothing. Here a server that answers stands for a registry.
  it("keeps the downloads of a JVM and of curl off, also from a server that answers", async () => {
    const server = createServer((_req, res) => res.end("artifact"))
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/a.jar`
    const fetchJava = join(base, "Fetch.java")
    await writeFile(
      fetchJava,
      `public class Fetch { public static void main(String[] a) throws Exception {
        System.out.print(new String(new java.net.URL(a[0]).openStream().readAllBytes()));
      } }`,
    )
    const run = (argv: string[], env: Record<string, string | undefined>) =>
      promisify(execFile)(argv[0] as string, argv.slice(1), { env }).then(
        ({ stdout }) => stdout,
        () => "refused",
      )
    const cacheDir = scope("org_a", "repo_a").cacheDir
    const tempDir = join(base, "tmp")
    await mkdir(tempDir, { recursive: true })
    const offline = {
      PATH: process.env.PATH,
      ...indexerCacheEnv(cacheDir, tempDir),
    }
    try {
      // The control: the server answers when the env has no proxy.
      expect(await run(["curl", "-sS", url], { PATH: process.env.PATH })).toBe(
        "artifact",
      )
      expect(await run(["curl", "-sS", url], offline)).toBe("refused")
      expect(await run(["java", fetchJava, url], offline)).toBe("refused")
    } finally {
      await new Promise<void>((done) => server.close(() => done()))
    }
  })

  it("keeps Go, Cargo and Maven off their registries", () => {
    expect(indexerCacheEnv("/c", "/t")).toMatchObject({
      GOPROXY: "off",
      CARGO_NET_OFFLINE: "true",
      MAVEN_ARGS: "--offline",
    })
  })
})
