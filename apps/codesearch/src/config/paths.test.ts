import { createHmac } from "node:crypto"
import {
  chmodSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import {
  repositoryJobsDir,
  repositoryScopeDir,
  scopeName,
  zoektHotDirFromIndexDir,
} from "./paths.js"

describe("zoektHotDirFromIndexDir", () => {
  it("derives a sibling zoekt-hot directory from the cold index path", () => {
    expect(zoektHotDirFromIndexDir("/data/zoekt-index")).toBe("/data/zoekt-hot")
    expect(zoektHotDirFromIndexDir("/var/lib/ctxpipe/zoekt-index")).toBe(
      "/var/lib/ctxpipe/zoekt-hot",
    )
  })

  it("does not invent a new env-driven path — only dirname + zoekt-hot", () => {
    expect(zoektHotDirFromIndexDir("/tmp/worktree/.data/zoekt-index")).toBe(
      "/tmp/worktree/.data/zoekt-hot",
    )
  })
})

describe("scopeName", () => {
  it("names each repository scope with a keyed hash that holds no id, and keeps the name for the key of the cache", () => {
    const first = mkdtempSync(join(tmpdir(), "scope-name-"))
    const second = mkdtempSync(join(tmpdir(), "scope-name-"))
    try {
      const name = scopeName("org_a", "repo_a", first)
      expect(name).toMatch(/^[0-9a-f]{64}$/)
      expect(scopeName("org_a", "repo_a", first)).toBe(name)
      expect(scopeName("org_a", "repo_b", first)).not.toBe(name)
      // "org_a/b" and "c" against "org_a" and "b/c": no two ids give one name.
      expect(scopeName("org_a/b", "c", first)).not.toBe(
        scopeName("org_a", "b/c", first),
      )
      // Another key, another name: a job cannot compute a name without it.
      expect(scopeName("org_a", "repo_a", second)).not.toBe(name)
      const key = statSync(join(first, ".scope-key"))
      expect(key.mode & 0o777).toBe(0o600)
      expect(key.size).toBe(32)

      expect(repositoryScopeDir("org_a", "repo_a", first)).toBe(
        join(first, name),
      )
      expect(repositoryJobsDir("org_a", "repo_a", first)).toBe(
        join(first, name, "jobs"),
      )
    } finally {
      rmSync(first, { recursive: true, force: true })
      rmSync(second, { recursive: true, force: true })
    }
  })
})

describe("scopeName with a key on disk", () => {
  it("uses the key that is there, also one that another task wrote", () => {
    const cache = mkdtempSync(join(tmpdir(), "scope-name-"))
    try {
      const key = Buffer.alloc(32, 7)
      writeFileSync(join(cache, ".scope-key"), key, { mode: 0o600 })
      expect(scopeName("org_a", "repo_a", cache)).toBe(
        createHmac("sha256", key)
          .update(JSON.stringify(["org_a", "repo_a"]))
          .digest("hex"),
      )
      // No staged key file is left beside it.
      expect(readdirSync(cache)).toEqual([".scope-key"])
    } finally {
      rmSync(cache, { recursive: true, force: true })
    }
  })
})

describe("scopeName with a key file that codesearch did not write", () => {
  it("refuses a key file with another mode, and one with a second link", () => {
    const cache = mkdtempSync(join(tmpdir(), "scope-name-"))
    const other = mkdtempSync(join(tmpdir(), "scope-name-"))
    try {
      const path = join(cache, ".scope-key")
      writeFileSync(path, Buffer.alloc(32, 7), { mode: 0o600 })
      chmodSync(path, 0o644)
      expect(() => scopeName("org_a", "repo_a", cache)).toThrow(
        /not a key file of codesearch/,
      )
      // A second link: another writer knows the key.
      const linked = join(other, ".scope-key")
      writeFileSync(join(other, "known"), Buffer.alloc(32, 9), { mode: 0o600 })
      linkSync(join(other, "known"), linked)
      expect(() => scopeName("org_a", "repo_a", other)).toThrow(
        /more than one link/,
      )
    } finally {
      rmSync(cache, { recursive: true, force: true })
      rmSync(other, { recursive: true, force: true })
    }
  })
})

describe("scopeName after a crash before the rename of the key", () => {
  it("removes the staged key, also a symlink, and writes a new key", () => {
    const cache = mkdtempSync(join(tmpdir(), "scope-name-"))
    const outside = mkdtempSync(join(tmpdir(), "scope-name-outside-"))
    try {
      const target = join(outside, "target")
      writeFileSync(target, "keep")
      symlinkSync(target, join(cache, ".scope-key.tmp"))
      expect(scopeName("org_a", "repo_a", cache)).toMatch(/^[0-9a-f]{64}$/)
      expect(readdirSync(cache)).toEqual([".scope-key"])
      expect(statSync(join(cache, ".scope-key")).size).toBe(32)
      expect(readFileSync(target, "utf8")).toBe("keep")
    } finally {
      rmSync(cache, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })
})
