import { mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import type { Db } from "../../db/client.js"
import { git } from "../../test/gitHttpServer.js"
import { startS3Server } from "../../test/s3Server.js"

// The image lane runs test files in parallel, and the data volume lock lets
// one of them run jobs at a time: a test can wait for it.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

// config/paths.js reads this variable when it loads.
// The zoekt-index jobs run in the real checkout sandbox: data folders in
// /data.
const { zoektDir, repoCache } = await vi.hoisted(async () => {
  const { testDataFolder } = await import("../../test/dataFolders.js")
  const zoektDir = testDataFolder("zoekt-index-store")
  const repoCache = testDataFolder("repo-cache-store")
  vi.stubEnv("ZOEKT_INDEX_DIR", zoektDir)
  vi.stubEnv("REPO_CACHE_DIR", repoCache)
  return { zoektDir, repoCache }
})

import { repositoryJobsDir } from "../../config/paths.js"
import { repoCheckoutPath } from "../repositories/paths.js"
import {
  closeZoektDirs,
  prepareRepositoryScope,
} from "../repositories/scopeLayout.js"
import { removeJobTrees } from "../sandbox/ownership.js"
import { zoektRepositoryName } from "../zoekt/shardPrefix.js"
import { phaseZoekt } from "./phases.js"

/*
 * The Zoekt phase with the real `zoekt-index` and a real S3-compatible
 * server: the shards move from staging into cold, and the phase uploads them.
 */

const ORG = "org_store"
const sha = "b".repeat(40)
let server: Awaited<ReturnType<typeof startS3Server>>
let root: string
let shared: string

beforeAll(async () => {
  // As at the start of codesearch: the Zoekt folders are closed to the jobs.
  await closeZoektDirs([zoektDir])
  server = await startS3Server()
  // The shared clone of the checkouts.
  root = await mkdtemp(join(repoCache, "clone-"))
  const work = join(root, "work")
  await git(["init", "-q", "-b", "main", work])
  await writeFile(join(work, "a.txt"), "hello needle\n")
  const who = ["-c", "user.email=t@example.com", "-c", "user.name=t"]
  await git([...who, "add", "."], work)
  await git([...who, "commit", "-qm", "c"], work)
  shared = join(root, "shared.git")
  await git(["clone", "-q", "--bare", work, shared])
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.stubEnv("ZOEKT_INDEX_DIR", zoektDir)
  vi.stubEnv("REPO_CACHE_DIR", repoCache)
})

afterAll(async () => {
  await server?.stop()
  await removeJobTrees([zoektDir])
  await removeJobTrees([repoCache])
})

/**
 * A checkout of `repoId` is a worktree of the shared clone in the scope of the
 * repository, as the clone phase makes it. The job folder path in the argv is
 * then relative to it, with no data path and no id (ADR-079, decision 7).
 */
async function context(repoId: string) {
  const checkoutKey = `rev:${sha}`
  await prepareRepositoryScope(ORG, repoId)
  const checkout = repoCheckoutPath(ORG, repoId, "checkout")
  await git(["worktree", "add", "-q", "--detach", checkout, "main"], shared)
  return {
    // A revision key writes no repository step, so no database is needed.
    db: {} as Db,
    orgId: ORG,
    repoId,
    repoGitUrl: "https://example.com/team/app.git",
    checkoutKey,
    clonePath: checkout,
    sharedClonePath: shared,
    scipIndexPath: join(checkout, "unused.scip"),
    zoektRepoId: 1,
    zoektName: zoektRepositoryName({ orgId: ORG, repoId, checkoutKey }),
    repoName: "team/app",
    repoUrl: "https://example.com/team/app",
  }
}

const shardsOf = async (zoektName: string) =>
  (await readdir(zoektDir)).filter((name) =>
    name.startsWith(encodeURIComponent(zoektName)),
  )
const localCopy = (zoektName: string) =>
  join(zoektDir, ".store", `${encodeURIComponent(zoektName)}.json`)

describe("phaseZoekt with a shard store", () => {
  it("moves the shards into cold, uploads them, and writes the local manifest copy", async () => {
    server.stubEnv("prod")
    const ctx = await context("repo_up")

    await phaseZoekt(ctx)

    const shards = await shardsOf(ctx.zoektName)
    expect(shards.length).toBeGreaterThan(0)
    // The job wrote to the jobs folder of its repository; the cold folder
    // stayed closed to it (0700), and the broker staged and installed the
    // shards. No job folder and no staging folder is left.
    expect((await stat(zoektDir)).mode & 0o777).toBe(0o700)
    expect(await readdir(join(zoektDir, ".build"))).toEqual([])
    expect(await readdir(repositoryJobsDir(ORG, "repo_up"))).toEqual([])
    const manifest = JSON.parse(
      await readFile(localCopy(ctx.zoektName), "utf8"),
    )
    expect(manifest.files.map((file: { name: string }) => file.name)).toEqual(
      shards.sort(),
    )
    const prefix = `prod/v1/${ORG}/repo_up/rev:${sha}/zoekt/`
    expect(await server.keys()).toEqual(
      [
        ...shards.map((name) => `${prefix}${manifest.gen}/${name}`),
        `${prefix}manifest.json`,
      ].sort(),
    )
  })

  it("publishes one at a time when two Zoekt phases of one Name overlap", async () => {
    server.stubEnv("prod")
    const ctx = await context("repo_twice")

    await Promise.all([phaseZoekt(ctx), phaseZoekt(ctx)])

    const manifest = JSON.parse(
      await readFile(localCopy(ctx.zoektName), "utf8"),
    )
    const prefix = `prod/v1/${ORG}/repo_twice/rev:${sha}/zoekt/`
    const keys = await server.keys()
    for (const file of manifest.files as { name: string }[])
      expect(keys).toContain(`${prefix}${manifest.gen}/${file.name}`)
    expect(manifest.files.map((file: { name: string }) => file.name)).toEqual(
      (await shardsOf(ctx.zoektName)).sort(),
    )
  })

  it("keeps the new shards without a local manifest copy when the upload fails", async () => {
    server.stubEnv("prod")
    vi.stubEnv("AWS_ENDPOINT_URL_S3", "http://127.0.0.1:1")
    vi.stubEnv("AWS_MAX_ATTEMPTS", "1")
    const ctx = await context("repo_down")

    await phaseZoekt(ctx)

    expect((await shardsOf(ctx.zoektName)).length).toBeGreaterThan(0)
    await expect(readFile(localCopy(ctx.zoektName))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("uploads nothing with a read-only shard store, and keeps the shards without a local manifest copy", async () => {
    server.stubEnv("prod")
    vi.stubEnv("CODESEARCH_SHARD_STORE_READ_ONLY", "true")
    const ctx = await context("repo_preview")
    const before = await server.keys()

    await phaseZoekt(ctx)

    expect((await shardsOf(ctx.zoektName)).length).toBeGreaterThan(0)
    expect(await server.keys()).toEqual(before)
    await expect(readFile(localCopy(ctx.zoektName))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("uploads nothing when no shard store is set", async () => {
    const ctx = await context("repo_local")
    const before = await server.keys()

    await phaseZoekt(ctx)

    expect((await shardsOf(ctx.zoektName)).length).toBeGreaterThan(0)
    expect(await server.keys()).toEqual(before)
    await expect(readFile(localCopy(ctx.zoektName))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })
})
