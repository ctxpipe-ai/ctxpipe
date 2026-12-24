import { execFile } from "node:child_process"
import {
  chmod,
  lchown,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"

import {
  INDEXER_CACHE_DIR,
  indexerScopeDir,
  REPO_CACHE_DIR,
  scopeName,
} from "../../config/paths.js"
import { repoCheckoutsDir, repoSharedClonePath } from "./paths.js"
import {
  closeRepositoryScopes,
  closeZoektDirs,
  prepareRepositoryScope,
  scopeGidDir,
  SCOPE_GID_MAX,
  SCOPE_GID_MIN,
  type ScopeRoots,
} from "./scopeLayout.js"

const execFileAsync = promisify(execFile)

let base: string
let roots: ScopeRoots

beforeAll(() => {
  // The layout sets owners and groups, so the test runs as root on Linux:
  // the codesearch lanes run it in the test image.
  if (process.platform !== "linux" || process.getuid?.() !== 0)
    throw new Error("run this test as root on Linux (the codesearch image)")
})

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "scope-layout-"))
  // As /data: a job can pass through it.
  await chmod(base, 0o711)
  roots = {
    repoCacheDir: join(base, "repo-cache"),
    indexerCacheDir: join(base, "indexer-cache"),
  }
})

afterEach(async () => {
  await rm(base, { recursive: true, force: true })
})

/** A repository with a shared clone and a checkout with a symlink. */
async function writeRepository(orgId: string, repoId: string): Promise<string> {
  const scope = scopeDir(roots.repoCacheDir, orgId, repoId)
  await mkdir(join(scope, "shared.git"), { recursive: true })
  await writeFile(join(scope, "shared.git", "config"), "[core]\n")
  const checkout = join(scope, "checkouts", "default")
  await mkdir(checkout, { recursive: true })
  await writeFile(join(checkout, "README.md"), `${repoId}\n`)
  await symlink("README.md", join(checkout, "link"))
  await mkdir(
    join(scopeDir(roots.repoCacheDir, orgId, repoId), "jobs", "j", "tmp"),
    {
      recursive: true,
    },
  )
  await mkdir(join(scopeDir(roots.indexerCacheDir, orgId, repoId), "cache"), {
    recursive: true,
  })
  return checkout
}

/** The folder of the scope `<orgId>/<repoId>` in a cache root. */
const scopeDir = (root: string, orgId: string, repoId: string) =>
  join(root, scopeName(orgId, repoId, roots.repoCacheDir))

/** Prepare a scope as root, and give its scope gid. */
async function scopeGid(orgId: string, repoId: string): Promise<number> {
  const gid = await prepareRepositoryScope(orgId, repoId, roots)
  if (gid === undefined) throw new Error("no scope gid as root")
  return gid
}

/** The gid markers of the registry. */
async function markers(): Promise<string[]> {
  return (await readdir(scopeGidDir(roots)))
    .filter((name) => /^\d+$/.test(name))
    .sort()
}

async function owner(path: string) {
  const stats = await lstat(path)
  return { uid: stats.uid, gid: stats.gid, mode: stats.mode & 0o7777 }
}

/**
 * Run a command as a job uid whose one supplementary group is `gid`, with no
 * capability, as the wrapper of ADR-079 runs a job.
 */
async function runAsJob(
  gid: number,
  argv: string[],
): Promise<{ ok: boolean; output: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("setpriv", [
      "--reuid=150001",
      "--regid=150001",
      `--groups=${gid}`,
      "--inh-caps=-all",
      "--bounding-set=-all",
      "--",
      ...argv,
    ])
    return { ok: true, output: stdout + stderr }
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string }
    return { ok: false, output: (failed.stdout ?? "") + (failed.stderr ?? "") }
  }
}

describe("prepareRepositoryScope", () => {
  it("gives each repository its own scope gid, records it on both scope folders and keeps it on the next run", async () => {
    await writeRepository("org_a", "repo_a")
    await writeRepository("org_a", "repo_b")

    const gidA = await scopeGid("org_a", "repo_a")
    const gidB = await scopeGid("org_a", "repo_b")

    expect(gidA).toBeGreaterThanOrEqual(SCOPE_GID_MIN)
    expect(gidA).toBeLessThanOrEqual(SCOPE_GID_MAX)
    expect(gidB).not.toBe(gidA)
    expect(await scopeGid("org_a", "repo_a")).toBe(gidA)
    expect(await markers()).toEqual([String(gidA), String(gidB)].sort())
    expect(await owner(scopeGidDir(roots))).toEqual({
      uid: 0,
      gid: 0,
      mode: 0o700,
    })
  })

  it("sets the owners and the modes of the layout", async () => {
    await writeRepository("org_a", "repo_a")

    const gid = await scopeGid("org_a", "repo_a")

    const repo = scopeDir(roots.repoCacheDir, "org_a", "repo_a")
    const cache = scopeDir(roots.indexerCacheDir, "org_a", "repo_a")
    expect(await owner(roots.repoCacheDir)).toEqual({
      uid: 0,
      gid: 0,
      mode: 0o711,
    })
    expect(await owner(roots.indexerCacheDir)).toEqual({
      uid: 0,
      gid: 0,
      mode: 0o711,
    })
    expect(await owner(repo)).toEqual({ uid: 0, gid, mode: 0o710 })
    expect(await owner(cache)).toEqual({ uid: 0, gid, mode: 0o710 })
    expect(await owner(join(repo, "checkouts"))).toEqual({
      uid: 0,
      gid,
      mode: 0o710,
    })
    expect(await owner(join(repo, "shared.git"))).toEqual({
      uid: 0,
      gid: 0,
      mode: 0o700,
    })
    expect(await owner(join(repo, "jobs"))).toEqual({
      uid: 0,
      gid,
      mode: 0o710,
    })
    expect(await readdir(cache)).not.toContain("jobs")
  })

  it("uses the gid that another task claimed for the scope", async () => {
    await writeRepository("org_a", "repo_a")
    const claimed = SCOPE_GID_MIN + 12345
    await mkdir(join(scopeGidDir(roots), "scopes"), { recursive: true })
    await writeFile(
      join(
        scopeGidDir(roots),
        "scopes",
        scopeName("org_a", "repo_a", roots.repoCacheDir),
      ),
      `${claimed}\n`,
    )

    expect(await scopeGid("org_a", "repo_a")).toBe(claimed)
    expect(
      (await owner(scopeDir(roots.repoCacheDir, "org_a", "repo_a"))).gid,
    ).toBe(claimed)
    expect(await markers()).toEqual([String(claimed)])
  })

  it("gives one gid to a scope that two tasks prepare at the same time", async () => {
    await writeRepository("org_a", "repo_a")
    // Two tasks on one volume prepare the new scope at the same time.
    const [first, second] = await Promise.all([
      prepareRepositoryScope("org_a", "repo_a", roots),
      prepareRepositoryScope("org_a", "repo_a", roots),
    ])
    expect(second).toBe(first)
    expect(
      (await owner(scopeDir(roots.repoCacheDir, "org_a", "repo_a"))).gid,
    ).toBe(first)
    expect(
      (await owner(scopeDir(roots.indexerCacheDir, "org_a", "repo_a"))).gid,
    ).toBe(first)
  })

  it("gives a new gid to a scope whose folders hold the gid of another scope", async () => {
    await writeRepository("org_a", "repo_a")
    await writeRepository("org_b", "repo_b")
    const taken = await scopeGid("org_a", "repo_a")
    // As after a restore that keeps the groups of the folders.
    for (const root of [roots.repoCacheDir, roots.indexerCacheDir])
      await lchown(scopeDir(root, "org_b", "repo_b"), 0, taken)

    const gid = await scopeGid("org_b", "repo_b")

    expect(gid).not.toBe(taken)
    expect(await scopeGid("org_a", "repo_a")).toBe(taken)
  })

  it("makes the jobs folder with its owner and mode when it is missing", async () => {
    await writeRepository("org_a", "repo_a")
    const jobs = join(scopeDir(roots.repoCacheDir, "org_a", "repo_a"), "jobs")
    await rm(jobs, { recursive: true })

    const gid = await scopeGid("org_a", "repo_a")

    expect(await owner(jobs)).toEqual({ uid: 0, gid, mode: 0o710 })
  })

  it("uses the folder names of the repository path helpers", () => {
    const name = scopeName("o", "r")
    expect(repoSharedClonePath("o", "r")).toBe(
      join(REPO_CACHE_DIR, name, "shared.git"),
    )
    expect(repoCheckoutsDir("o", "r")).toBe(
      join(REPO_CACHE_DIR, name, "checkouts"),
    )
    expect(indexerScopeDir("o", "r")).toBe(join(INDEXER_CACHE_DIR, name))
  })

  it("keeps the gid of a scope after its folders are removed, and gives it to no other scope", async () => {
    await writeRepository("org_a", "repo_a")
    const first = await scopeGid("org_a", "repo_a")
    await rm(scopeDir(roots.repoCacheDir, "org_a", "repo_a"), {
      recursive: true,
    })
    await rm(scopeDir(roots.indexerCacheDir, "org_a", "repo_a"), {
      recursive: true,
    })

    await writeRepository("org_a", "repo_a")
    await writeRepository("org_a", "repo_new")

    expect(await scopeGid("org_a", "repo_a")).toBe(first)
    expect(await scopeGid("org_a", "repo_new")).not.toBe(first)
    expect(await markers()).toContain(String(first))
  })

  it("refuses a symlink in place of a folder of the layout", async () => {
    await writeRepository("org_a", "repo_a")
    const checkouts = join(
      scopeDir(roots.repoCacheDir, "org_a", "repo_a"),
      "checkouts",
    )
    await rm(checkouts, { recursive: true })
    await symlink(roots.indexerCacheDir, checkouts)

    await expect(scopeGid("org_a", "repo_a")).rejects.toThrow(/not a folder/)
  })
})

describe("closeRepositoryScopes", () => {
  it("closes each scope on disk at startup, also a scope that never ran an indexer job", async () => {
    const victim = await writeRepository("org_b", "repo_never_indexed")
    await writeRepository("org_a", "repo_a")
    await mkdir(scopeDir(roots.indexerCacheDir, "org_c", "repo_cache_only"), {
      recursive: true,
    })

    await closeRepositoryScopes(roots)

    const victimGid = (await owner(join(victim, "..", ".."))).gid
    expect(victimGid).toBeGreaterThanOrEqual(SCOPE_GID_MIN)
    expect(
      await owner(scopeDir(roots.indexerCacheDir, "org_c", "repo_cache_only")),
    ).toMatchObject({ uid: 0, mode: 0o710 })
    const gid = await scopeGid("org_a", "repo_a")
    expect(gid).not.toBe(victimGid)
    const result = await runAsJob(gid, ["readlink", "-v", join(victim, "link")])
    expect(result.ok).toBe(false)
    expect(result.output).toMatch(/Permission denied/)
  })

  it("gives back the marker of each gid that a scope folder holds, so a lost marker folder gives no gid twice", async () => {
    await writeRepository("org_a", "repo_a")
    const held = await scopeGid("org_a", "repo_a")
    await rm(scopeGidDir(roots), { recursive: true })

    await closeRepositoryScopes(roots)

    expect(await markers()).toEqual([String(held)])
  })
})

describe("closeRepositoryScopes, with lost markers", () => {
  it("gives back the gids of the claims before a scope with no claim takes the gid that its folders hold", async () => {
    // repo_a sorts first. Its folders hold the gid that the claim of
    // repo_b has, as after a restore that keeps the groups.
    await writeRepository("org_a", "repo_a")
    await writeRepository("org_a", "repo_b")
    const claimed = await scopeGid("org_a", "repo_b")
    for (const root of [roots.repoCacheDir, roots.indexerCacheDir])
      await lchown(scopeDir(root, "org_a", "repo_a"), 0, claimed)
    for (const marker of await markers())
      await rm(join(scopeGidDir(roots), marker))

    await closeRepositoryScopes(roots)

    expect(
      (await owner(scopeDir(roots.repoCacheDir, "org_a", "repo_b"))).gid,
    ).toBe(claimed)
    const gidA = (await owner(scopeDir(roots.repoCacheDir, "org_a", "repo_a")))
      .gid
    expect(gidA).not.toBe(claimed)
    expect(gidA).toBeGreaterThanOrEqual(SCOPE_GID_MIN)
    expect(await markers()).toContain(String(claimed))
  })
})

describe("closeZoektDirs", () => {
  it("closes the Zoekt folders to each job", async () => {
    const cold = join(base, "zoekt-index")
    const hot = join(base, "zoekt-hot")
    await mkdir(cold, { mode: 0o755 })

    await closeZoektDirs([cold, hot])

    expect((await owner(cold)).mode).toBe(0o700)
    expect((await owner(hot)).mode).toBe(0o700)
    const result = await runAsJob(SCOPE_GID_MIN, ["ls", cold])
    expect(result.ok).toBe(false)
    expect(result.output).toMatch(/Permission denied/)
  })
})

describe("trap: a job of one repository scope and the folders of another", () => {
  it("reaches its own checkout and job folder, and cannot stat, readlink or list a path of another scope", async () => {
    const own = await writeRepository("org_a", "repo_a")
    const other = await writeRepository("org_b", "repo_b")
    const sibling = await writeRepository("org_a", "repo_sibling")
    const gid = await scopeGid("org_a", "repo_a")
    await scopeGid("org_b", "repo_b")
    await scopeGid("org_a", "repo_sibling")

    // Its own scope.
    expect(await runAsJob(gid, ["readlink", join(own, "link")])).toEqual({
      ok: true,
      output: "README.md\n",
    })
    expect(
      (await runAsJob(gid, ["stat", "-c", "%F", join(own, "link")])).ok,
    ).toBe(true)
    const tmp = join(
      scopeDir(roots.repoCacheDir, "org_a", "repo_a"),
      "jobs",
      "j",
      "tmp",
    )
    expect((await runAsJob(gid, ["stat", tmp])).ok).toBe(true)

    // Another organization, and another repository of the same organization.
    for (const checkout of [other, sibling]) {
      for (const argv of [
        ["readlink", "-v", join(checkout, "link")],
        ["stat", join(checkout, "link")],
        ["stat", join(checkout, "README.md")],
        ["ls", join(checkout, "..")],
      ]) {
        const result = await runAsJob(gid, argv)
        expect(result.ok, argv.join(" ")).toBe(false)
        expect(result.output).toMatch(/Permission denied/)
      }
    }
    for (const path of [
      join(scopeDir(roots.indexerCacheDir, "org_b", "repo_b"), "cache"),
      join(scopeDir(roots.repoCacheDir, "org_b", "repo_b"), "jobs", "j", "tmp"),
      join(
        scopeDir(roots.repoCacheDir, "org_a", "repo_a"),
        "shared.git",
        "config",
      ),
    ]) {
      const result = await runAsJob(gid, ["stat", path])
      expect(result.ok, path).toBe(false)
      expect(result.output).toMatch(/Permission denied/)
    }

    // It cannot list a cache root, and it cannot read the key of the scope
    // names, so it cannot learn the folder name of another scope.
    for (const argv of [
      ["ls", roots.repoCacheDir],
      ["ls", roots.indexerCacheDir],
      ["cat", join(roots.repoCacheDir, ".scope-key")],
    ]) {
      const result = await runAsJob(gid, argv)
      expect(result.ok, argv.join(" ")).toBe(false)
      expect(result.output).toMatch(/Permission denied/)
    }
    // A name from the ids of another scope names no folder.
    for (const root of [roots.repoCacheDir, roots.indexerCacheDir]) {
      const result = await runAsJob(gid, [
        "stat",
        join(root, "org_b", "repo_b"),
      ])
      expect(result.ok).toBe(false)
      expect(result.output).toMatch(/No such file/)
    }
  })
})
