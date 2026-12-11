import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest"

import type { Db } from "../../db/client.js"
import {
  bareRepository,
  git,
  startGitHttpServer,
} from "../../test/gitHttpServer.js"

// config/paths.js reads these variables when it loads.
const { repoCache, zoektIndex } = await vi.hoisted(async () => {
  // The jobs run in the real checkout sandbox: data folders in /data.
  const { testDataFolder } = await import("../../test/dataFolders.js")
  const repoCache = testDataFolder("repo-cache-worktree")
  const zoektIndex = testDataFolder("zoekt-index-worktree")
  vi.stubEnv("REPO_CACHE_DIR", repoCache)
  vi.stubEnv("ZOEKT_INDEX_DIR", zoektIndex)
  return { repoCache, zoektIndex }
})

import { testDataFolder } from "../../test/dataFolders.js"
import {
  deleteCheckoutFromDisk,
  sweepRepositoryDisk,
} from "../repositories/checkoutGc.js"
import { resetDataForLayout } from "../repositories/layoutReset.js"
import {
  checkoutFolderName,
  repoCheckoutPath,
  repoCheckoutsDir,
  repoSharedClonePath,
} from "../repositories/paths.js"
import { removeJobTrees } from "../sandbox/ownership.js"
import { zoektRepositoryName } from "../zoekt/shardPrefix.js"
import { phaseCloneCheckout } from "./phases.js"

/*
 * Each repository has one shared bare clone; each checkout key is a git
 * worktree of it. Real git against a real local Git HTTP server.
 */

const ORG = "org_wt"
let root: string
let server: Awaited<ReturnType<typeof startGitHttpServer>>
const shas: string[] = []

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "codesearch-worktrees-"))
  const repos = join(root, "repos")
  shas.push(await bareRepository(repos, "team/app.git", { "a.txt": "0\n" }))
  // Five more commits on main, so a depth-1 clone must deepen for a diff.
  const work = join(root, "work")
  await git(["clone", "-q", join(repos, "team/app.git"), work])
  const who = ["-c", "user.email=t@example.com", "-c", "user.name=t"]
  for (let n = 1; n <= 5; n++) {
    await writeFile(join(work, "a.txt"), `${n}\n`)
    if (n === 3) await writeFile(join(work, "b.txt"), "new\n")
    await git([...who, "commit", "-qam", `c${n}`], work)
    if (n === 3) await git([...who, "add", "b.txt"], work)
    if (n === 3) await git([...who, "commit", "-qm", "b"], work)
    shas.push(await git(["rev-parse", "HEAD"], work))
  }
  await git(["push", "-q", "origin", "main"], work)
  server = await startGitHttpServer(repos)
})

afterAll(async () => {
  await server?.stop()
  await rm(root, { recursive: true, force: true })
  await removeJobTrees([repoCache])
  await removeJobTrees([zoektIndex])
})

function context(repoId: string, checkoutKey: string) {
  const url = `http://127.0.0.1:${server.port}/team/app.git`
  return {
    // Step writes are best-effort; an unusable database only drops them.
    db: {} as Db,
    orgId: ORG,
    repoId,
    repoGitUrl: url,
    plainGit: { url, http: true },
    checkoutKey,
    clonePath: repoCheckoutPath(ORG, repoId, checkoutKey),
    sharedClonePath: repoSharedClonePath(ORG, repoId),
    scipIndexPath: join(root, "unused.scip"),
    zoektRepoId: 1,
    zoektName: zoektRepositoryName({ orgId: ORG, repoId, checkoutKey }),
    repoName: "team/app",
    repoUrl: url,
  }
}

const rev = (sha: string) => `rev:${sha}`
const worktreeList = (repoId: string) =>
  git(["worktree", "list", "--porcelain"], repoSharedClonePath(ORG, repoId))

describe("checkouts as worktrees of one shared clone", () => {
  // The tip of a busy repository moves between the ref read and the clone,
  // so the first clone often has a target below the tip (CTX-1985).
  it("fetches a target below the tip with no history on the first clone", async () => {
    const ctx = context("repo_below_tip", rev(shas[2] as string))
    const result = await phaseCloneCheckout(ctx, { targetHash: shas[2] })
    expect(result.targetHash).toBe(shas[2])
    expect(await readFile(join(ctx.clonePath, "a.txt"), "utf8")).toBe("2\n")
    const objects = await git(
      ["cat-file", "--batch-all-objects", "--batch-check=%(objecttype)"],
      repoSharedClonePath(ORG, "repo_below_tip"),
    )
    // The tip of the clone and the target: not the commits below them.
    expect(objects.split("\n").filter((type) => type === "commit")).toEqual([
      "commit",
      "commit",
    ])
  })

  // The fix above must not make a partial ingest deepen the clone, which can
  // end in a fetch of the full history.
  it("fetches only the commits after the base on a partial ingest", async () => {
    const repos = join(root, "repos")
    const grown = [
      await bareRepository(repos, "team/grow.git", { "g.txt": "0\n" }),
    ]
    const work = join(root, "grow-work")
    await git(["clone", "-q", join(repos, "team/grow.git"), work])
    const who = ["-c", "user.email=t@example.com", "-c", "user.name=t"]
    const push = async (count: number) => {
      for (let n = 0; n < count; n++) {
        await writeFile(join(work, "g.txt"), `${grown.length}\n`)
        await git([...who, "commit", "-qam", `g${grown.length}`], work)
        grown.push(await git(["rev-parse", "HEAD"], work))
      }
      await git(["push", "-q", "origin", "main"], work)
    }
    await push(3)
    const url = `http://127.0.0.1:${server.port}/team/grow.git`
    const ctx = {
      ...context("repo_grow", "default"),
      repoGitUrl: url,
      plainGit: { url, http: true },
      repoUrl: url,
    }
    await phaseCloneCheckout(ctx, { targetHash: grown[3] })
    await push(6)

    const next = await phaseCloneCheckout(ctx, {
      targetHash: grown[6],
      fromHash: grown[3],
    })
    expect(next.ingestMode).toBe("partial")
    expect(next.changedPaths).toEqual(["g.txt"])
    const objects = await git(
      ["cat-file", "--batch-all-objects", "--batch-check=%(objecttype)"],
      repoSharedClonePath(ORG, "repo_grow"),
    )
    // The base and the three commits after it: not the commits before the
    // base, and not the commits after the target.
    expect(
      objects.split("\n").filter((type) => type === "commit"),
    ).toHaveLength(4)
  })

  it("creates a worktree at the key path, and reuses it on the next run", async () => {
    const key = rev(shas[5] as string)
    const ctx = context("repo_create", key)
    const first = await phaseCloneCheckout(ctx, { targetHash: shas[5] })
    expect(first.targetHash).toBe(shas[5])
    expect((await stat(join(ctx.clonePath, ".git"))).isFile()).toBe(true)
    expect(await readFile(join(ctx.clonePath, "a.txt"), "utf8")).toBe("5\n")
    expect(await worktreeList("repo_create")).toContain(ctx.clonePath)

    // A fresh clone gets the folder modes of its repository scope (ADR-079).
    const shared = repoSharedClonePath(ORG, "repo_create")
    expect((await stat(shared)).mode & 0o777).toBe(0o700)
    expect((await stat(join(shared, "..", "checkouts"))).mode & 0o777).toBe(
      0o710,
    )
    expect((await stat(join(shared, ".."))).mode & 0o777).toBe(0o710)

    await writeFile(join(ctx.clonePath, "marker"), "kept")
    await phaseCloneCheckout(ctx, { targetHash: shas[5] })
    // The same worktree: not deleted and made again.
    expect(await readFile(join(ctx.clonePath, "marker"), "utf8")).toBe("kept")
    expect(await git(["rev-parse", "HEAD"], ctx.clonePath)).toBe(shas[5])
  })

  it("runs two keys of one repository at the same time on one clone", async () => {
    const a = context("repo_two", rev(shas[5] as string))
    const b = context("repo_two", rev(shas[4] as string))
    const [ra, rb] = await Promise.all([
      phaseCloneCheckout(a, { targetHash: shas[5] }),
      phaseCloneCheckout(b, { targetHash: shas[4] }),
    ])
    expect([ra.targetHash, rb.targetHash]).toEqual([shas[5], shas[4]])
    expect(await git(["rev-parse", "HEAD"], a.clonePath)).toBe(shas[5])
    expect(await git(["rev-parse", "HEAD"], b.clonePath)).toBe(shas[4])
    const list = await worktreeList("repo_two")
    expect(list).toContain(a.clonePath)
    expect(list).toContain(b.clonePath)
    // No git lock file stays behind.
    const shared = repoSharedClonePath(ORG, "repo_two")
    await expect(stat(join(shared, "index.lock"))).rejects.toThrow()
    await expect(stat(join(shared, "shallow.lock"))).rejects.toThrow()
  })

  it("finds the merge base after a shallow shared clone and gives a partial diff", async () => {
    const ctx = context("repo_diff", rev(shas[5] as string))
    // The depth-1 clone has only the tip; the diff needs older commits.
    const result = await phaseCloneCheckout(ctx, {
      targetHash: shas[5],
      fromHash: shas[1],
    })
    expect(result.ingestMode).toBe("partial")
    expect(result.changedPaths.sort()).toEqual(["a.txt", "b.txt"])
  })

  it("removes a stale git lock of its own key and keeps the locks of other keys", async () => {
    const a = context("repo_lock", rev(shas[5] as string))
    const b = context("repo_lock", rev(shas[4] as string))
    await phaseCloneCheckout(a, { targetHash: shas[5] })
    await phaseCloneCheckout(b, { targetHash: shas[4] })
    // A crashed git leaves `index.lock` in the admin directory of the worktree.
    const adminDir = (checkoutPath: string) =>
      git(["rev-parse", "--path-format=absolute", "--git-dir"], checkoutPath)
    const lockA = join(await adminDir(a.clonePath), "index.lock")
    const lockB = join(await adminDir(b.clonePath), "index.lock")
    await writeFile(lockA, "")
    await writeFile(lockB, "")

    // A checkout to another commit needs the index, so a stale lock stops it.
    const result = await phaseCloneCheckout(a, { targetHash: shas[3] })
    expect(result.targetHash).toBe(shas[3])
    expect(await git(["rev-parse", "HEAD"], a.clonePath)).toBe(shas[3])
    await expect(stat(lockA)).rejects.toThrow()
    // Another key can have a git command that runs now: its lock stays.
    expect((await stat(lockB)).isFile()).toBe(true)
    await rm(lockB, { force: true })
  })

  it("runs no git hook of the shared clone", async () => {
    const a = context("repo_hooks", rev(shas[5] as string))
    await phaseCloneCheckout(a, { targetHash: shas[5] })
    const shared = repoSharedClonePath(ORG, "repo_hooks")
    const markers = await mkdtemp(join(tmpdir(), "hook-markers-"))
    onTestFinished(() => rm(markers, { recursive: true, force: true }))
    for (const hook of [
      "post-checkout",
      "post-index-change",
      "reference-transaction",
      "pre-auto-gc",
      "post-merge",
    ]) {
      const path = join(shared, "hooks", hook)
      await mkdir(join(shared, "hooks"), { recursive: true })
      await writeFile(path, `#!/bin/sh\ntouch "${markers}/${hook}"\n`, {
        mode: 0o755,
      })
    }

    // A new key adds a worktree; a diff deepens the clone and runs
    // merge-base; an old key checks out another commit.
    const b = context("repo_hooks", rev(shas[4] as string))
    await phaseCloneCheckout(b, { targetHash: shas[4] })
    const moved = await phaseCloneCheckout(a, {
      targetHash: shas[5],
      fromHash: shas[1],
    })
    expect(moved.ingestMode).toBe("partial")
    await phaseCloneCheckout(a, { targetHash: shas[3] })
    expect(await git(["rev-parse", "HEAD"], a.clonePath)).toBe(shas[3])
    expect(await git(["rev-parse", "HEAD"], b.clonePath)).toBe(shas[4])
    expect(await readdir(markers)).toEqual([])
  })

  it("removes the worktree and its registration when a key is deleted", async () => {
    const key = rev(shas[5] as string)
    const ctx = context("repo_remove", key)
    await phaseCloneCheckout(ctx, { targetHash: shas[5] })
    await writeFile(`${ctx.clonePath}.scip`, "scip")
    // The run folder of an index run in a sandbox (ADR-081).
    await mkdir(`${ctx.clonePath}.index-run`)
    await writeFile(`${ctx.clonePath}.index-run/go.scip`, "scip")
    await deleteCheckoutFromDisk({
      orgId: ORG,
      repoId: "repo_remove",
      checkoutKey: key,
    })
    await expect(stat(ctx.clonePath)).rejects.toThrow()
    await expect(stat(`${ctx.clonePath}.scip`)).rejects.toThrow()
    await expect(stat(`${ctx.clonePath}.index-run`)).rejects.toThrow()
    expect(await worktreeList("repo_remove")).not.toContain(ctx.clonePath)
    // The shared clone stays for the next run.
    expect(
      (await stat(repoSharedClonePath(ORG, "repo_remove"))).isDirectory(),
    ).toBe(true)
  })
})

describe("sweepRepositoryDisk", () => {
  const repoId = "repo_sweep"
  const old = new Date(Date.now() - 2 * 3_600_000)
  const zoektDir = zoektIndex
  const shard = (key?: string, suffix = "") =>
    join(
      zoektDir,
      `${encodeURIComponent(zoektRepositoryName({ orgId: ORG, repoId, checkoutKey: key }))}_v16.00000.zoekt${suffix}`,
    )

  it("deletes old files with no row and keeps rows, the published key, and new files", async () => {
    const published = rev(shas[5] as string)
    const withRow = rev(shas[4] as string)
    const orphan = rev(shas[3] as string)
    const fresh = rev(shas[2] as string)
    for (const [key, sha] of [
      [published, shas[5]],
      [withRow, shas[4]],
      [orphan, shas[3]],
      [fresh, shas[2]],
    ] as const)
      await phaseCloneCheckout(context(repoId, key), { targetHash: sha })
    const checkouts = repoCheckoutsDir(ORG, repoId)
    const at = (key: string, suffix = "") =>
      join(checkouts, `${checkoutFolderName(key)}${suffix}`)
    const legacyWorkspace = join(checkouts, "ws:ws_old")
    await mkdir(legacyWorkspace, { recursive: true })
    await writeFile(at(orphan, ".scip"), "x")
    await writeFile(at(withRow, ".scip.123.tmp"), "x")
    for (const key of [orphan, withRow]) {
      await mkdir(at(key, ".index-run"))
      await writeFile(join(at(key, ".index-run"), "outcome.json"), "{}")
    }
    await mkdir(zoektDir, { recursive: true })
    for (const path of [
      shard(orphan),
      shard(withRow),
      shard(published),
      `${shard(withRow)}.456.tmp`,
    ])
      await writeFile(path, "shard")
    // Another repository whose id starts with this id: never touched.
    const other = join(
      zoektDir,
      `${encodeURIComponent(zoektRepositoryName({ orgId: ORG, repoId: `${repoId}x`, checkoutKey: orphan }))}_v16.00000.zoekt`,
    )
    await writeFile(other, "shard")
    // Local manifest copies (shard store): the orphan's goes with its shard.
    const copy = (key: string) =>
      join(
        zoektDir,
        ".store",
        `${encodeURIComponent(zoektRepositoryName({ orgId: ORG, repoId, checkoutKey: key }))}.json`,
      )
    await mkdir(join(zoektDir, ".store"), { recursive: true })
    await writeFile(copy(orphan), "{}")
    await writeFile(copy(withRow), "{}")
    for (const path of [
      at(orphan),
      at(published),
      at(withRow),
      at(orphan, ".scip"),
      at(withRow, ".scip.123.tmp"),
      at(orphan, ".index-run"),
      at(withRow, ".index-run"),
      legacyWorkspace,
    ])
      await utimes(path, old, old)
    for (const path of [
      shard(orphan),
      shard(withRow),
      shard(published),
      `${shard(withRow)}.456.tmp`,
      other,
    ])
      await utimes(path, old, old)

    const result = await sweepRepositoryDisk({
      orgId: ORG,
      repoId,
      rowKeys: new Set([withRow]),
      publishedCheckoutKey: published,
      minAgeMs: 3_600_000,
    })

    const exists = (path: string) =>
      stat(path).then(
        () => true,
        () => false,
      )
    expect(await exists(at(orphan))).toBe(false)
    expect(await exists(at(orphan, ".scip"))).toBe(false)
    expect(await exists(at(orphan, ".index-run"))).toBe(false)
    expect(await exists(at(withRow, ".index-run"))).toBe(true)
    expect(await exists(legacyWorkspace)).toBe(false)
    expect(await exists(at(withRow, ".scip.123.tmp"))).toBe(false)
    expect(await exists(shard(orphan))).toBe(false)
    expect(await exists(`${shard(withRow)}.456.tmp`)).toBe(false)
    expect(await exists(at(published))).toBe(true)
    expect(await exists(at(withRow))).toBe(true)
    expect(await exists(at(fresh))).toBe(true)
    expect(await exists(shard(withRow))).toBe(true)
    expect(await exists(shard(published))).toBe(true)
    expect(await exists(other)).toBe(true)
    expect(await exists(copy(orphan))).toBe(false)
    expect(await exists(copy(withRow))).toBe(true)
    expect(result.deletedEntries).toBe(7)
    expect(result.deletedBytes).toBeGreaterThan(0)
    expect(result.publishedMissing).toBe(false)
    expect(await worktreeList(repoId)).not.toContain(at(orphan))
  })

  it("deletes a temporary directory that a stopped swap left, and goes on to the shards", async () => {
    const id = "repo_sweep_tmp"
    const key = rev(shas[5] as string)
    await phaseCloneCheckout(context(id, key), { targetHash: shas[5] })
    const checkouts = repoCheckoutsDir(ORG, id)
    const leftover = join(checkouts, `${checkoutFolderName(key)}.1234.old.tmp`)
    await git(
      ["worktree", "add", "--force", "--detach", leftover, shas[5] as string],
      repoSharedClonePath(ORG, id),
    )
    const orphanShard = join(
      zoektDir,
      `${encodeURIComponent(zoektRepositoryName({ orgId: ORG, repoId: id, checkoutKey: rev(shas[3] as string) }))}_v16.00000.zoekt`,
    )
    await mkdir(zoektDir, { recursive: true })
    await writeFile(orphanShard, "shard")
    for (const path of [leftover, orphanShard]) await utimes(path, old, old)

    await sweepRepositoryDisk({
      orgId: ORG,
      repoId: id,
      rowKeys: new Set(),
      publishedCheckoutKey: key,
      minAgeMs: 3_600_000,
    })

    await expect(stat(leftover)).rejects.toThrow()
    await expect(stat(orphanShard)).rejects.toThrow()
    expect(await worktreeList(id)).not.toContain(leftover)
  })

  it("deletes the folder of a key from before CTX-1929 (`rev:<sha>`) and asks for the published revision again", async () => {
    // Before CTX-1929 the folder name was the key. After the deploy, no key
    // keeps that folder, and the published folder (`rev-<sha>`) is missing
    // until the backend indexes the published revision again.
    const id = "repo_sweep_colon"
    const key = rev(shas[5] as string)
    await phaseCloneCheckout(context(id, key), { targetHash: shas[5] })
    const checkouts = repoCheckoutsDir(ORG, id)
    const before = join(checkouts, key)
    await git(
      ["worktree", "add", "--force", "--detach", before, shas[5] as string],
      repoSharedClonePath(ORG, id),
    )
    await writeFile(join(checkouts, `${key}.scip`), "x")
    await rm(repoCheckoutPath(ORG, id, key), { recursive: true, force: true })
    for (const path of [before, join(checkouts, `${key}.scip`)])
      await utimes(path, old, old)

    const result = await sweepRepositoryDisk({
      orgId: ORG,
      repoId: id,
      rowKeys: new Set([key]),
      publishedCheckoutKey: key,
      minAgeMs: 3_600_000,
    })

    expect(await readdir(checkouts)).toEqual([])
    expect(await worktreeList(id)).not.toContain(before)
    expect(result).toMatchObject({ deletedEntries: 2, publishedMissing: true })
  })

  it("tells that the published checkout is missing after the cache reset", async () => {
    const key = rev(shas[5] as string)
    const result = await sweepRepositoryDisk({
      orgId: ORG,
      repoId: "repo_sweep_missing",
      rowKeys: new Set([key]),
      publishedCheckoutKey: key,
      minAgeMs: 3_600_000,
    })
    expect(result).toEqual({
      deletedEntries: 0,
      deletedBytes: 0,
      publishedMissing: true,
    })
  })
})

// Layout 3 (CTX-1898): the clean start of each shared clone. A clone of the
// older layout, with state that a job could write before the sandbox, does
// not survive the reset; the clone phase makes a new clone; the next start
// keeps it.
describe("the layout reset and the clone phase", () => {
  it("removes an old clone with planted git state, clones again, and keeps the new clone at the next start", async () => {
    const repoId = "repo_reset"
    const repoCacheDir = repoCache
    const old = join(repoCacheDir, ORG, repoId, "shared.git")
    await mkdir(join(old, "hooks"), { recursive: true })
    await mkdir(join(old, "objects", "info"), { recursive: true })
    await writeFile(
      join(old, "config"),
      '[filter "planted"]\n\tsmudge = touch planted\n',
    )
    await writeFile(join(old, "hooks", "post-checkout"), "#!/bin/sh\n")
    await writeFile(join(old, "objects", "info", "alternates"), "/elsewhere\n")
    await writeFile(join(repoCacheDir, ".codesearch-layout"), "2\n")
    // The siblings of the repository cache and of the Zoekt index in /data
    // are shared with the other test files: the reset gets its own.
    const own = testDataFolder("reset-worktree")
    await mkdir(join(own, "zoekt-index"))
    const start = () =>
      resetDataForLayout({
        repoCacheDir,
        zoektIndexDir: join(own, "zoekt-index"),
        indexerCacheDir: join(own, "indexer-cache"),
        onDataVolume: false,
        token: "test-token",
      })

    await expect(start()).resolves.toEqual({ reset: true })
    await expect(stat(join(repoCacheDir, ORG))).rejects.toThrow()

    const key = rev(shas[5] as string)
    await phaseCloneCheckout(context(repoId, key), { targetHash: shas[5] })
    const shared = repoSharedClonePath(ORG, repoId)
    expect(await readFile(join(shared, "config"), "utf8")).not.toMatch(
      /planted/,
    )
    await expect(
      stat(join(shared, "objects", "info", "alternates")),
    ).rejects.toThrow()
    await expect(stat(join(shared, "hooks", "post-checkout"))).rejects.toThrow()

    await expect(start()).resolves.toEqual({ reset: false })
    const checkout = repoCheckoutPath(ORG, repoId, key)
    expect(await git(["rev-parse", "HEAD"], checkout)).toBe(shas[5])
    await removeJobTrees([own])
  })
})
