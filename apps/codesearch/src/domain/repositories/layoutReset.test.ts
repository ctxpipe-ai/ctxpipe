import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { resetCacheForLayout, resetDataForLayout } from "./layoutReset.js"

let root: string
let cache: string
let index: string
let outside: string
let marker: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codesearch-layout-"))
  cache = join(root, "repo-cache")
  index = join(root, "zoekt-index")
  outside = mkdtempSync(join(tmpdir(), "codesearch-layout-outside-"))
  marker = join(cache, ".codesearch-layout")
  for (const dir of [cache, index]) mkdirSync(dir)
  mkdirSync(join(cache, "org_a", "repo_a", "checkouts", "ws:ws_one"), {
    recursive: true,
  })
  writeFileSync(join(index, "repo_a_v16.00000.zoekt"), "shard")
  writeFileSync(join(outside, "keep.txt"), "keep")
  // A symlink to a file outside: the reset deletes the link, not its target.
  symlinkSync(join(outside, "keep.txt"), join(index, "link.zoekt"))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
})

/** Each file below `dir`, relative to it. */
function filesBelow(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort()
}

describe("resetCacheForLayout", () => {
  // Layout 3 (CTX-1898): the clean start of all the data that a job could
  // write before. Only the files that a running task holds or writes stay.
  it("empties all of the data volume once at the start, then writes the layout file", async () => {
    const staged = `${"c".repeat(64)}.${"0f3c2b1a-9e8d-4c7b-a6f5-e4d3c2b1a098"}.tmp`
    const planted = [
      "repo-cache/org_a/repo_a/shared.git/config",
      "repo-cache/org_a/repo_a/shared.git/hooks/post-checkout",
      "repo-cache/org_a/repo_a/shared.git/objects/info/alternates",
      "repo-cache/org_a/repo_a/shared.git/worktrees/default/commondir",
      "repo-cache/org_a/repo_a/checkouts/default/.git",
      "repo-cache/org_a/repo_a/jobs/job/out.scip",
      "indexer-cache/.scope-gids/2000001",
      "indexer-cache/.scope-gids/scopes/org_a/repo_a",
      "indexer-cache/org_a/repo_a/cache/home/.gradle/init.d/a.gradle",
      "zoekt-index/.store/repo_a.json",
      "zoekt-hot/repo_a_v16.00000.zoekt",
      "zoekt-staging/build/a.zoekt",
      "other/file",
      "top-level-file",
      // A key from an earlier writer: no task of layout 3 wrote it.
      "repo-cache/.scope-key",
      // A folder with the name of a kept folder as its prefix.
      "repo-cache/.checkout-locks.backup/shared.git/HEAD",
    ]
    // The files of a running task: the checkout locks, a staged key and a
    // staged gid claim.
    const kept = [
      "repo-cache/.checkout-locks/abc",
      "repo-cache/.scope-key.0f3c2b1a-9e8d-4c7b-a6f5-e4d3c2b1a098.tmp",
      `indexer-cache/.scope-gids/scopes/${staged}`,
    ]
    for (const path of [...planted, ...kept]) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), "planted")
    }
    writeFileSync(marker, "2\n")
    // The volume lock that the start holds during the reset (a flock file).
    const lock = join(root, ".codesearch-lock")
    writeFileSync(lock, "")
    const lockInode = statSync(lock).ino
    // zoekt-webserver watches the hot folder: the folders stay.
    const zoektInodes = ["zoekt-index", "zoekt-hot"].map(
      (dir) => statSync(join(root, dir)).ino,
    )
    const reset = () =>
      resetDataForLayout({
        repoCacheDir: cache,
        zoektIndexDir: index,
        onDataVolume: true,
        token: "deploy-token",
      })

    await expect(reset()).resolves.toEqual({ reset: true })
    expect(filesBelow(root)).toEqual(
      [".codesearch-lock", "repo-cache/.codesearch-layout", ...kept].sort(),
    )
    expect(statSync(lock).ino).toBe(lockInode)
    expect(
      ["zoekt-index", "zoekt-hot"].map((dir) => statSync(join(root, dir)).ino),
    ).toEqual(zoektInodes)
    expect(readdirSync(root).sort()).toEqual([
      ".codesearch-lock",
      "indexer-cache",
      "repo-cache",
      "zoekt-hot",
      "zoekt-index",
    ])
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep")
    expect(readFileSync(marker, "utf8").trim()).toBe("layout-3 deploy-token")

    // A later start keeps what the new layout wrote, the key too.
    writeFileSync(join(cache, ".scope-key"), Buffer.alloc(32))
    const clone = join(cache, "a".repeat(64), "shared.git")
    mkdirSync(clone, { recursive: true })
    writeFileSync(join(clone, "HEAD"), "ref")
    writeFileSync(join(index, "repo_a_v16.00000.zoekt"), "new shard")
    await expect(reset()).resolves.toEqual({ reset: false })
    expect(readFileSync(join(clone, "HEAD"), "utf8")).toBe("ref")
    expect(existsSync(join(index, "repo_a_v16.00000.zoekt"))).toBe(true)
  })

  it("empties the Zoekt folders also when they are outside the data volume", async () => {
    const zoekt = join(outside, "zoekt-index")
    const hot = join(outside, "zoekt-hot")
    for (const dir of [zoekt, hot]) {
      mkdirSync(dir)
      writeFileSync(join(dir, "a.zoekt"), "planted")
    }
    await expect(
      resetDataForLayout({
        repoCacheDir: cache,
        zoektIndexDir: zoekt,
        onDataVolume: true,
        token: "deploy-token",
      }),
    ).resolves.toEqual({ reset: true })
    expect(filesBelow(zoekt)).toEqual([])
    expect(filesBelow(hot)).toEqual([])
    expect(filesBelow(root)).toEqual(["repo-cache/.codesearch-layout"])
  })

  it("empties only the codesearch folders when the repository cache is an operator path", async () => {
    // The parent of an operator path can hold the data of other programs.
    writeFileSync(join(root, "other-program.db"), "keep")
    mkdirSync(join(root, "indexer-cache", "org_a"), { recursive: true })
    await expect(
      resetDataForLayout({
        repoCacheDir: cache,
        zoektIndexDir: index,
        onDataVolume: false,
        token: "op-token",
      }),
    ).resolves.toEqual({ reset: true })
    expect(filesBelow(root)).toEqual([
      "other-program.db",
      "repo-cache/.codesearch-layout",
    ])
  })

  // A layout file that a job of an older release forged on the data volume
  // must never be trusted: each start needs the data token of the deploy.
  it("refuses to start without a data token, also on the default data path", async () => {
    writeFileSync(join(cache, "planted"), "x")
    writeFileSync(marker, "layout-3\n")
    await expect(
      resetDataForLayout({
        repoCacheDir: cache,
        zoektIndexDir: index,
        onDataVolume: true,
        token: undefined,
      }),
    ).rejects.toThrow(/CODESEARCH_DATA_TOKEN/)
    expect(existsSync(join(cache, "planted"))).toBe(true)
  })

  it("fully resets the default data path under a layout file with no token or a wrong one", async () => {
    for (const forged of ["layout-3\n", "layout-3 other-token\n"]) {
      writeFileSync(join(cache, "planted"), "x")
      writeFileSync(marker, forged)
      await expect(
        resetDataForLayout({
          repoCacheDir: cache,
          zoektIndexDir: index,
          onDataVolume: false,
          token: "deploy-token",
        }),
      ).resolves.toEqual({ reset: true })
      expect(existsSync(join(cache, "planted"))).toBe(false)
      expect(readFileSync(marker, "utf8")).toBe("layout-3 deploy-token\n")
    }
  })

  it("refuses to start on an operator data path without a data token", async () => {
    writeFileSync(join(cache, "planted"), "x")
    for (const paths of [
      // REPO_CACHE_DIR is set.
      { onDataVolume: false },
      // Only ZOEKT_INDEX_DIR is set.
      { onDataVolume: true },
    ])
      await expect(
        resetDataForLayout({
          repoCacheDir: cache,
          zoektIndexDir: index,
          token: undefined,
          ...paths,
        }),
      ).rejects.toThrow(/CODESEARCH_DATA_TOKEN/)
    expect(existsSync(join(cache, "planted"))).toBe(true)
    expect(existsSync(marker)).toBe(false)
  })

  it("refuses a data token that is empty or has whitespace", async () => {
    for (const token of ["", " ", "a b", "tok\n"])
      await expect(
        resetDataForLayout({
          repoCacheDir: cache,
          zoektIndexDir: index,
          onDataVolume: false,
          token,
        }),
      ).rejects.toThrow(/CODESEARCH_DATA_TOKEN is empty or has whitespace/)
    expect(existsSync(marker)).toBe(false)
  })

  it("refuses to start when a data directory is a symlink, and deletes nothing", async () => {
    // An older writer left the indexer cache as a link to another folder.
    const link = join(root, "indexer-cache")
    symlinkSync(outside, link)
    writeFileSync(join(cache, "planted"), "x")
    await expect(
      resetDataForLayout({
        repoCacheDir: cache,
        zoektIndexDir: index,
        onDataVolume: false,
        token: "op-token",
      }),
    ).rejects.toThrow(`The data directory ${link} is a symlink`)
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep")
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(existsSync(join(cache, "planted"))).toBe(true)
  })

  it("refuses to start when a cache root became a symlink after a good start", async () => {
    const start = () =>
      resetDataForLayout({
        repoCacheDir: cache,
        zoektIndexDir: index,
        onDataVolume: false,
        token: "op-token",
      })
    await expect(start()).resolves.toEqual({ reset: true })
    // The layout file is current, and the indexer cache is now a link.
    rmSync(join(root, "indexer-cache"), { recursive: true, force: true })
    symlinkSync(outside, join(root, "indexer-cache"))
    await expect(start()).rejects.toThrow("is a symlink")
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep")
  })

  it("keeps the checkout lock files at a reset, and removes each other entry of their folder", async () => {
    const locks = join(cache, ".checkout-locks")
    mkdirSync(locks)
    writeFileSync(join(locks, "held"), "")
    const inode = statSync(join(locks, "held")).ino
    symlinkSync(join(outside, "keep.txt"), join(locks, "link"))
    mkdirSync(join(locks, "folder"))
    writeFileSync(marker, "2\n")
    await expect(
      resetDataForLayout({
        repoCacheDir: cache,
        zoektIndexDir: index,
        onDataVolume: true,
        token: "deploy-token",
      }),
    ).resolves.toEqual({ reset: true })
    expect(readdirSync(locks)).toEqual(["held"])
    expect(statSync(join(locks, "held")).ino).toBe(inode)
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep")
  })

  it("removes a checkout locks entry that is not a folder, and keeps its target", async () => {
    await resetDataForLayout({
      repoCacheDir: cache,
      zoektIndexDir: index,
      onDataVolume: true,
      token: "deploy-token",
    })
    // An older writer left the folder of the checkout locks as a link.
    symlinkSync(outside, join(cache, ".checkout-locks"))
    await expect(
      resetDataForLayout({
        repoCacheDir: cache,
        zoektIndexDir: index,
        onDataVolume: true,
        token: "deploy-token",
      }),
    ).resolves.toEqual({ reset: false })
    expect(existsSync(join(cache, ".checkout-locks"))).toBe(false)
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep")
  })

  it("on an operator data path, fully resets the data under a layout file without the data token", async () => {
    const start = () =>
      resetDataForLayout({
        repoCacheDir: cache,
        zoektIndexDir: index,
        onDataVolume: false,
        token: "op-token",
      })
    const scope = "c".repeat(64)
    // A layout file that an older writer forged: no token, a wrong one,
    // and a layout above this one.
    for (const forged of [
      "layout-3\n",
      "layout-3 other-token\n",
      "layout-4\n",
      "layout-4 other-token\n",
      // The format that a release before the sandbox reads as its own.
      "3 op-token\n",
    ]) {
      const planted = [
        `repo-cache/${scope}/shared.git/HEAD`,
        "repo-cache/.scope-key",
        `indexer-cache/${scope}/cache/a`,
        `indexer-cache/.scope-gids/scopes/${scope}`,
        "zoekt-index/repo_a_v16.00000.zoekt",
        "zoekt-hot/repo_a_v16.00000.zoekt",
      ]
      for (const path of planted) {
        mkdirSync(dirname(join(root, path)), { recursive: true })
        writeFileSync(join(root, path), "planted")
      }
      writeFileSync(marker, forged)
      await expect(start()).resolves.toEqual({ reset: true })
      expect(filesBelow(root)).toEqual(["repo-cache/.codesearch-layout"])
      expect(readFileSync(marker, "utf8")).toBe("layout-3 op-token\n")
    }
    await expect(start()).resolves.toEqual({ reset: false })
  })

  it("removes at each start the entries of an older layout in the cache roots", async () => {
    const start = () =>
      resetDataForLayout({
        repoCacheDir: cache,
        zoektIndexDir: index,
        onDataVolume: true,
        token: "deploy-token",
      })
    await start()
    writeFileSync(join(cache, ".scope-key"), Buffer.alloc(32))
    const scope = "c".repeat(64)
    const kept = [
      `repo-cache/${scope}/shared.git/HEAD`,
      `indexer-cache/${scope}/cache/a`,
      "indexer-cache/.scope-gids/2000001",
      `indexer-cache/.scope-gids/scopes/${scope}`,
      // The checkout locks of the broker (`withCheckoutLock`).
      "repo-cache/.checkout-locks/0a1b",
      // The staged claim and the staged key of another task that starts
      // now.
      `indexer-cache/.scope-gids/scopes/${scope}.0f3c2b1a-9e8d-4c7b-a6f5-e4d3c2b1a098.tmp`,
      "repo-cache/.scope-key.0f3c2b1a-9e8d-4c7b-a6f5-e4d3c2b1a098.tmp",
    ]
    const older = [
      "repo-cache/org_a/repo_a/shared.git/HEAD",
      "indexer-cache/org_a/repo_a/cache/a",
      "indexer-cache/.scope-gids/scopes/org_a/repo_a",
      // Names with a kept name as their prefix, and a claim that is not
      // staged.
      "repo-cache/.checkout-locks.backup/shared.git/HEAD",
      "repo-cache/.scope-key.old",
      "indexer-cache/.scope-gids.old/a",
      `indexer-cache/.scope-gids/scopes/${scope}.old`,
    ]
    for (const path of [...kept, ...older]) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), "x")
    }

    await expect(start()).resolves.toEqual({ reset: false })
    expect(filesBelow(root)).toEqual(
      [
        ...kept,
        "repo-cache/.codesearch-layout",
        "repo-cache/.scope-key",
      ].sort(),
    )
  })

  it("writes the layout file, which holds the data token, for its own user only", async () => {
    // A new file.
    await resetCacheForLayout({ markerPath: marker, dirs: [root], token: "t" })
    expect(statSync(marker).mode & 0o777).toBe(0o600)
    // A file that an older writer left with another mode.
    writeFileSync(marker, "layout-1\n", { mode: 0o644 })
    await resetCacheForLayout({ markerPath: marker, dirs: [index], token: "t" })
    expect(readFileSync(marker, "utf8")).toBe("layout-3 t\n")
    expect(statSync(marker).mode & 0o777).toBe(0o600)
  })

  it("with a deploy token, trusts only a layout file that holds it", async () => {
    const reset = (token: string) =>
      resetCacheForLayout({ markerPath: marker, dirs: [root], token })
    // A layout file of an older writer, also one above this layout: reset.
    for (const forged of [
      "layout-3\n",
      "layout-3 other\n",
      "layout-4\n",
      "3 fsap-new\n",
    ]) {
      writeFileSync(join(cache, "planted"), "x")
      writeFileSync(marker, forged)
      await expect(reset("fsap-new")).resolves.toEqual({ reset: true })
      expect(existsSync(join(cache, "planted"))).toBe(false)
      expect(readFileSync(marker, "utf8")).toBe("layout-3 fsap-new\n")
      // A release before the sandbox reads no layout from it, so after a
      // rollback it empties its cache and writes its own layout (2).
      expect(
        Number.parseInt(readFileSync(marker, "utf8").trim(), 10) >= 2,
      ).toBe(false)
    }
    await expect(reset("fsap-new")).resolves.toEqual({ reset: false })
  })

  it("refuses a layout file that names a layout above the layout of the code", async () => {
    writeFileSync(marker, "layout-4 deploy-token\n")
    await expect(
      resetCacheForLayout({
        markerPath: marker,
        token: "deploy-token",
        dirs: [root],
      }),
    ).rejects.toThrow(/above the layout 3/)
    expect(existsSync(join(cache, "org_a"))).toBe(true)
  })

  it("empties the directories again when the layout file names an older layout", async () => {
    writeFileSync(marker, "1\n")
    await expect(
      resetCacheForLayout({
        markerPath: marker,
        token: "deploy-token",
        dirs: [root],
      }),
    ).resolves.toEqual({ reset: true })
    expect(existsSync(join(cache, "org_a"))).toBe(false)
    expect(readFileSync(marker, "utf8").trim()).toBe("layout-3 deploy-token")
  })

  it("refuses a relative or root directory and deletes nothing", async () => {
    await expect(
      resetCacheForLayout({
        markerPath: marker,
        token: "deploy-token",
        dirs: ["/"],
      }),
    ).rejects.toThrow("absolute non-root")
    await expect(
      resetCacheForLayout({
        markerPath: marker,
        token: "deploy-token",
        dirs: ["repo-cache"],
      }),
    ).rejects.toThrow("absolute non-root")
    expect(existsSync(join(cache, "org_a"))).toBe(true)
    expect(existsSync(marker)).toBe(false)
  })

  it("refuses a directory inside the other and deletes nothing", async () => {
    const nested = join(cache, "zoekt-index")
    mkdirSync(nested)
    writeFileSync(join(nested, "a.zoekt"), "shard")
    await expect(
      resetCacheForLayout({
        markerPath: marker,
        token: "deploy-token",
        dirs: [cache, nested],
      }),
    ).rejects.toThrow("separate paths")
    await expect(
      resetCacheForLayout({
        markerPath: marker,
        token: "deploy-token",
        dirs: [nested, cache],
      }),
    ).rejects.toThrow("separate paths")
    expect(existsSync(join(nested, "a.zoekt"))).toBe(true)
    expect(existsSync(join(cache, "org_a"))).toBe(true)
    expect(existsSync(marker)).toBe(false)
  })

  it("accepts the same directory twice", async () => {
    await expect(
      resetCacheForLayout({
        markerPath: marker,
        token: "deploy-token",
        dirs: [root, root],
      }),
    ).resolves.toEqual({ reset: true })
    expect(filesBelow(root)).toEqual(["repo-cache/.codesearch-layout"])
  })
})
