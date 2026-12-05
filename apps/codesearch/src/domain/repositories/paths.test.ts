import {
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { REPO_CACHE_DIR } from "../../config/paths.js"
import {
  checkoutFolderName,
  findSymlinksOutsideCheckout,
  inCheckoutFolder,
  readContainedDirectory,
  readContainedFile,
  readJobOutputFile,
  repoCheckoutPath,
  replaceCheckoutFile,
  resolveContainedRealPath,
  resolveSafePath,
  repoCheckoutsDir,
  resolveSafeReadableFilePath,
  scipIndexPath,
  scipLangShardPath,
} from "./paths.js"

describe("SCIP repository paths", () => {
  it("places the merged index beside the default checkout", () => {
    expect(scipIndexPath("org_1", "repo_1")).toBe(
      join(repoCheckoutsDir("org_1", "repo_1"), "default.scip"),
    )
  })

  it("places language shards beside a named checkout", () => {
    expect(
      scipLangShardPath("org_1", "repo_1", "typescript", "checkout_1"),
    ).toBe(
      join(repoCheckoutsDir("org_1", "repo_1"), "checkout_1.typescript.scip"),
    )
  })
})

// Java splits a classpath at each `:`, so no folder of a checkout, and no
// file beside it, has a `:` in its name (CTX-1929).
describe("checkout folder names", () => {
  const sha = "a".repeat(40)

  it("names the folder of a revision key with no colon, and keeps the default key", () => {
    expect(checkoutFolderName(`rev:${sha}`)).toBe(`rev-${sha}`)
    expect(checkoutFolderName("default")).toBe("default")
    for (const path of [
      repoCheckoutPath("org_1", "repo_1", `rev:${sha}`),
      scipIndexPath("org_1", "repo_1", `rev:${sha}`),
      scipLangShardPath("org_1", "repo_1", "java", `rev:${sha}`),
    ]) {
      expect(
        path.startsWith(`${REPO_CACHE_DIR}/org_1/repo_1/checkouts/rev-${sha}`),
      ).toBe(true)
      expect(path.slice(REPO_CACHE_DIR.length)).not.toContain(":")
    }
  })

  it("refuses a key that is not a safe folder name, so that no two keys share a folder", () => {
    for (const key of [
      "",
      "rev:../x",
      "a/b",
      "a.b",
      `rev-${sha}`,
      "a;b",
      "a b",
    ])
      expect(() => checkoutFolderName(key)).toThrow(
        "Checkout key is not a safe folder name",
      )
  })
})

describe("paths inside the checkout", () => {
  let tmpDir: string
  let checkout: string

  beforeEach(async () => {
    tmpDir = await realpath(await mkdtemp(join(tmpdir(), "contained-path-")))
    checkout = join(tmpDir, "checkout")
    const outside = join(tmpDir, "outside")
    await mkdir(join(outside, "dir"), { recursive: true })
    await writeFile(join(outside, "data.txt"), "outside\n")
    await writeFile(join(outside, "dir", "inner.txt"), "outside\n")
    await mkdir(join(checkout, "sub"), { recursive: true })
    await writeFile(join(checkout, "inside.txt"), "inside\n")
    await writeFile(join(checkout, "sub", "inner.txt"), "inside\n")
    await symlink(join(outside, "data.txt"), join(checkout, "abs-link"))
    await symlink(
      relative(join(checkout, "sub"), join(outside, "data.txt")),
      join(checkout, "sub", "rel-link"),
    )
    await symlink(join(outside, "dir"), join(checkout, "out-dir"))
    await symlink("chain-b", join(checkout, "chain-a"))
    await symlink(join(outside, "data.txt"), join(checkout, "chain-b"))
    await symlink("inside.txt", join(checkout, "in-link"))
    await symlink("sub", join(checkout, "in-dir"))
    await symlink("missing.txt", join(checkout, "dangling"))
    await mkdir(join(checkout, ".git"))
    await writeFile(
      join(checkout, ".git", "config"),
      'url = "https://x-access-token:secret@example.com/repo.git"\n',
    )
    await mkdir(join(checkout, "sub", ".git"))
    await writeFile(join(checkout, "sub", ".git", "config"), "nested\n")
    await symlink(".git/config", join(checkout, "leak"))
    await symlink(".git", join(checkout, "git-dir"))
    await mkdir(join(checkout, ".github"))
    await writeFile(join(checkout, ".github", "ci.yml"), "on: push\n")
    await writeFile(join(checkout, ".gitignore"), "dist\n")
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it.each([
    ["an absolute symlink", "abs-link"],
    ["a relative symlink that climbs out", "sub/rel-link"],
    ["a symlinked parent directory", "out-dir/inner.txt"],
    ["a symlinked directory", "out-dir"],
    ["a chain of symlinks", "chain-a"],
    ["a dangling symlink", "dangling"],
    ["a missing path", "missing.txt"],
  ])("refuses %s that ends outside, like a missing path", async (_, path) => {
    await expect(
      resolveContainedRealPath(checkout, path),
    ).rejects.toMatchObject({ code: "ENOENT" })
    await expect(
      resolveSafeReadableFilePath(checkout, path),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("reads a file inside through a symlink and refuses a directory", async () => {
    expect((await readContainedFile(checkout, "in-link")).toString()).toBe(
      "inside\n",
    )
    expect(
      (await readContainedFile(checkout, "in-dir/inner.txt")).toString(),
    ).toBe("inside\n")
    await expect(readContainedFile(checkout, "sub")).rejects.toThrow()
  })

  it("refuses a file with a second hard link, like a missing path", async () => {
    // A hard link names the same file from another folder.
    await link(join(tmpDir, "outside", "data.txt"), join(checkout, "hard.txt"))
    await expect(readContainedFile(checkout, "hard.txt")).rejects.toMatchObject(
      { code: "ENOENT" },
    )
    await expect(
      readContainedFile(checkout, "hard.txt", "", 1024),
    ).rejects.toMatchObject({ code: "ENOENT" })
    await expect(
      readJobOutputFile(join(checkout, "hard.txt")),
    ).rejects.toMatchObject({ code: "ENOTREG" })
    expect(
      (await readJobOutputFile(join(checkout, "inside.txt"))).toString(),
    ).toBe("inside\n")
  })

  it("reads at most one byte past the limit into a fixed buffer", async () => {
    await writeFile(join(checkout, "edge.bin"), Buffer.alloc(100, 1))
    expect(
      await readContainedFile(checkout, "edge.bin", "", 100),
    ).toHaveProperty("length", 100)
    expect(await readContainedFile(checkout, "edge.bin", "", 99)).toEqual({
      size: 100,
      tooLarge: true,
    })
  })

  // The tree never lists .git, and .git/config can hold a clone token.
  it.each([
    ["a symlink to .git/config", "leak"],
    ["a file under a symlink to .git", "git-dir/config"],
    ["a chain of symlinks that ends outside", "chain-a"],
    ["an absolute symlink to a file outside", "abs-link"],
    ["the .git/config file", ".git/config"],
    ["a file under a nested .git directory", "sub/.git/config"],
  ])("refuses to read %s", async (_, path) => {
    await expect(readContainedFile(checkout, path)).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it.each([
    ["the .git directory", ".git"],
    ["the .git/config file", ".git/config"],
    ["a .git segment in upper case", ".GIT/config"],
    ["a symlink to .git", "git-dir"],
    ["a symlink to .git/config", "leak"],
    ["a nested .git directory", "sub/.git"],
    ["a path that climbs back into .git", "sub/../.git/config"],
  ])("does not resolve %s, like a missing path", async (_, path) => {
    await expect(
      resolveContainedRealPath(checkout, path),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("follows a symlink to a file inside", async () => {
    expect(await resolveSafeReadableFilePath(checkout, "in-link")).toBe(
      join(checkout, "inside.txt"),
    )
  })

  it("follows a symlinked directory inside", async () => {
    expect(await resolveContainedRealPath(checkout, "in-dir")).toBe(
      join(checkout, "sub"),
    )
    expect(
      await resolveSafeReadableFilePath(checkout, "in-dir/inner.txt"),
    ).toBe(join(checkout, "sub", "inner.txt"))
  })

  it("resolves the checkout root itself", async () => {
    expect(await resolveContainedRealPath(checkout, ".")).toBe(checkout)
  })

  it("rejects path text that climbs out", async () => {
    await expect(
      resolveContainedRealPath(checkout, "../outside/data.txt"),
    ).rejects.toThrow("Path traversal is not allowed")
  })

  it.each([
    ".git",
    ".git/config",
    ".GIT/config",
    "sub/.git/config",
    "sub/../.git/config",
  ])("resolveSafePath answers %s like a missing path", (path) => {
    expect(() => resolveSafePath(checkout, path)).toThrow(
      expect.objectContaining({ code: "ENOENT" }),
    )
  })

  it("still reads .github and .gitignore", async () => {
    expect(await resolveSafeReadableFilePath(checkout, ".github/ci.yml")).toBe(
      join(checkout, ".github", "ci.yml"),
    )
    expect(await resolveSafeReadableFilePath(checkout, ".gitignore")).toBe(
      join(checkout, ".gitignore"),
    )
  })

  it("lists a directory without its .git entry", async () => {
    const names = (await readContainedDirectory(checkout, checkout))
      .map((entry) => entry.name)
      .sort()
    expect(names).toContain(".github")
    expect(names).toContain(".gitignore")
    expect(names).not.toContain(".git")
    expect(
      (await readContainedDirectory(checkout, join(checkout, "sub")))
        .map((entry) => entry.name)
        .sort(),
    ).toEqual(["inner.txt", "rel-link"])
  })

  it("does not list a directory through a symlink at its last component", async () => {
    await expect(
      readContainedDirectory(checkout, join(checkout, "out-dir")),
    ).rejects.toHaveProperty("code", expect.stringMatching(/^(ELOOP|ENOTDIR)$/))
  })

  // A checkout can change a parent directory into a symlink after the path
  // check. Only the Linux descriptor check refuses that path.
  it("on Linux refuses a directory whose parent became a symlink to outside; other platforms list it (known gap)", async () => {
    await mkdir(join(tmpDir, "outside", "dir", "deeper"))
    await writeFile(join(tmpDir, "outside", "dir", "deeper", "x.txt"), "x\n")
    const listing = readContainedDirectory(
      checkout,
      join(checkout, "out-dir", "deeper"),
    )
    if (process.platform === "linux") {
      await expect(listing).rejects.toMatchObject({ code: "ENOENT" })
    } else {
      expect((await listing).map((entry) => entry.name)).toEqual(["x.txt"])
    }
  })

  it("on Linux refuses a directory whose parent became a symlink to .git; other platforms list it (known gap)", async () => {
    await mkdir(join(checkout, ".git", "hooks"))
    const listing = readContainedDirectory(
      checkout,
      join(checkout, "git-dir", "hooks"),
    )
    if (process.platform === "linux") {
      await expect(listing).rejects.toMatchObject({ code: "ENOENT" })
    } else {
      expect(await listing).toEqual([])
    }
  })
})

describe("findSymlinksOutsideCheckout", () => {
  it("finds each symlink whose target is outside the checkout", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ctxpipe-symlinks-"))
    const checkout = join(directory, "checkout")
    try {
      await mkdir(join(checkout, "src/nested"), { recursive: true })
      await mkdir(join(checkout, ".git"))
      await mkdir(join(directory, "other"))
      await writeFile(join(directory, "secret.py"), "TOKEN = 1\n")
      await writeFile(join(checkout, "src/main.py"), "x = 1\n")
      await symlink(join(directory, "secret.py"), join(checkout, "file.py"))
      await symlink("../../other", join(checkout, "src/dir"))
      // The target does not exist yet: the literal target is checked.
      await symlink("../../../later.py", join(checkout, "src/nested/gone.py"))
      await symlink("../main.py", join(checkout, "src/nested/inside.py"))
      await symlink("missing.py", join(checkout, "src/dangling.py"))
      await symlink(join(directory, "secret.py"), join(checkout, ".git/hook"))
      // `d` is the checkout root, so the kernel reads `d/../x.py` above the
      // checkout. The text of the target alone points inside.
      await mkdir(join(checkout, "a/b"), { recursive: true })
      await symlink("../..", join(checkout, "a/b/d"))
      await symlink("d/../later.py", join(checkout, "a/b/e.py"))
      // `m` does not exist yet: a link that appears later decides where
      // `m/../..` goes, so it counts as outside.
      await symlink("m/../../x.py", join(checkout, "a/b/f.py"))
      // Only the `.git` folder is skipped, not a name that holds `.git`.
      await mkdir(join(checkout, "pkg\\.git\\assets"))
      await symlink(
        join(directory, "secret.py"),
        join(checkout, "pkg\\.git\\assets/link.py"),
      )

      expect(await findSymlinksOutsideCheckout(checkout)).toEqual([
        "a/b/e.py",
        "a/b/f.py",
        "file.py",
        "pkg\\.git\\assets/link.py",
        "src/dir",
        "src/nested/gone.py",
      ])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})

// The root broker writes, links and removes in a checkout that a job can
// change (ADR-079, decision 4): no change follows a symlink out of it.
describe("inCheckoutFolder", () => {
  it("makes and changes a folder of the checkout, and never goes through a symlink at a segment", async () => {
    const directory = await realpath(
      await mkdtemp(join(tmpdir(), "in-checkout-folder-")),
    )
    const checkout = join(directory, "checkout")
    const outside = join(directory, "outside")
    try {
      await mkdir(join(checkout, "b"), { recursive: true })
      await mkdir(join(outside, "x"), { recursive: true })
      await symlink(outside, join(checkout, "a"))
      await symlink(outside, join(checkout, "b", "c"))
      const write = (dir: string) => writeFile(join(dir, "f"), "root\n")

      for (const folder of ["a", "a/x", "b/c", "b/c/new"])
        await expect(
          inCheckoutFolder(checkout, folder, write, { create: true }),
        ).rejects.toMatchObject({ code: "ENOENT" })
      await expect(
        replaceCheckoutFile(checkout, "a/x/f", "root\n"),
      ).rejects.toMatchObject({ code: "ENOENT" })
      await expect(
        inCheckoutFolder(checkout, "../outside", write),
      ).rejects.toThrow("Path traversal is not allowed")

      expect(await readdir(outside, { recursive: true })).toEqual(["x"])

      await inCheckoutFolder(checkout, "n/m", write, { create: true })
      await replaceCheckoutFile(checkout, "b/g", "root\n")
      expect(await readFile(join(checkout, "n/m/f"), "utf8")).toBe("root\n")
      expect(await readFile(join(checkout, "b/g"), "utf8")).toBe("root\n")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
