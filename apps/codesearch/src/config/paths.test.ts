import { spawn } from "node:child_process"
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
import { fileURLToPath } from "node:url"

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

describe("scopeName with more than one writer on one cache", () => {
  /** Runs `script` with Bun and gives its exit code and its output. */
  const bun = (script: string) =>
    new Promise<{ code: number | null; output: string }>((done, fail) => {
      const child = spawn("bun", ["-e", script], {
        stdio: ["ignore", "pipe", "pipe"],
      })
      let output = ""
      child.stdout.on("data", (chunk) => (output += chunk))
      child.stderr.on("data", (chunk) => (output += chunk))
      child.on("error", fail)
      child.on("close", (code) => done({ code, output }))
    })

  // Test files share one cache without the volume lock, so they can make the
  // key at the same time. Each process says it is ready, and when all are
  // ready, each makes its scope name at the same time. Each writer must get
  // the key that is on the disk, and no staged key file is left.
  it("gives each writer the key of the first one", async () => {
    const paths = fileURLToPath(new URL("./paths.ts", import.meta.url))
    for (let round = 0; round < 5; round += 1) {
      const cache = mkdtempSync(join(tmpdir(), "scope-name-"))
      const go = `${cache}.go`
      const ready = mkdtempSync(join(tmpdir(), "scope-ready-"))
      try {
        const script = `const { existsSync, writeFileSync } = await import("node:fs")
const { scopeName } = await import(${JSON.stringify(paths)})
writeFileSync(${JSON.stringify(ready)} + "/" + process.pid, "")
while (!existsSync(${JSON.stringify(go)})) {}
console.log(scopeName("org_a", "repo_a", ${JSON.stringify(cache)}))`
        let ended = 0
        const runs = Array.from({ length: 8 }, () =>
          bun(script).finally(() => (ended += 1)),
        )
        // A child that fails before it is ready ends the wait too.
        while (readdirSync(ready).length < 8 && ended === 0)
          await new Promise((resolve) => setTimeout(resolve, 5))
        writeFileSync(go, "")
        const results = await Promise.all(runs)
        const name = createHmac(
          "sha256",
          readFileSync(join(cache, ".scope-key")),
        )
          .update(JSON.stringify(["org_a", "repo_a"]))
          .digest("hex")
        expect(results).toEqual(
          Array.from({ length: 8 }, () => ({ code: 0, output: `${name}\n` })),
        )
        expect(readdirSync(cache)).toEqual([".scope-key"])
      } finally {
        rmSync(cache, { recursive: true, force: true })
        rmSync(ready, { recursive: true, force: true })
        rmSync(go, { force: true })
      }
    }
  }, 60_000)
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

describe("scopeName after a crash before the link of the key", () => {
  it("writes a new key and follows no staged file that the crash left", () => {
    const cache = mkdtempSync(join(tmpdir(), "scope-name-"))
    const outside = mkdtempSync(join(tmpdir(), "scope-name-outside-"))
    const left = ".scope-key.1.0123456789abcdef.tmp"
    try {
      const target = join(outside, "target")
      writeFileSync(target, "keep")
      symlinkSync(target, join(cache, left))
      expect(scopeName("org_a", "repo_a", cache)).toMatch(/^[0-9a-f]{64}$/)
      // The start removes the staged file (layoutReset.ts).
      expect(readdirSync(cache).sort()).toEqual([".scope-key", left])
      expect(statSync(join(cache, ".scope-key")).size).toBe(32)
      expect(readFileSync(target, "utf8")).toBe("keep")
    } finally {
      rmSync(cache, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it("uses the key while the staged name of its writer still links it, and removes that name", () => {
    const cache = mkdtempSync(join(tmpdir(), "scope-name-"))
    try {
      const key = Buffer.alloc(32, 9)
      writeFileSync(join(cache, ".scope-key"), key, { mode: 0o600 })
      linkSync(join(cache, ".scope-key"), join(cache, ".scope-key.7.aa.tmp"))
      expect(scopeName("org_a", "repo_a", cache)).toBe(
        createHmac("sha256", key)
          .update(JSON.stringify(["org_a", "repo_a"]))
          .digest("hex"),
      )
      expect(readdirSync(cache)).toEqual([".scope-key"])
    } finally {
      rmSync(cache, { recursive: true, force: true })
    }
  })
})
