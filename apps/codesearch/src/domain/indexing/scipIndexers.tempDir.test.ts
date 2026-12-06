import { existsSync, mkdtempSync, writeFileSync } from "node:fs"
import { mkdir, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, afterEach, expect, it, vi } from "vitest"

import { runDirect } from "../../test/directSandbox.js"

// The indexer cache is the sibling `indexer-cache` of REPO_CACHE_DIR, which
// paths.ts reads when it is imported.
const root = mkdtempSync(join(tmpdir(), "scip-temp-dir-"))
vi.stubEnv("REPO_CACHE_DIR", join(root, "repo-cache"))

const { indexerScopeDir, repositoryJobsDir } =
  await import("../../config/paths.js")
const { runScipIndexer } = await import("./scipIndexers.js")
const { useSandboxRunner } = await import("../sandbox/checkoutSandbox.js")
// The indexers of these tests run directly, not in the checkout sandbox:
// the sandbox needs root in the codesearch image (scipIndexers.sandbox.test.ts).
useSandboxRunner(runDirect)

const jobsDir = repositoryJobsDir("org_a", "repo_a")
const cacheDir = join(indexerScopeDir("org_a", "repo_a"), "cache")

afterEach(() => vi.unstubAllGlobals())
afterAll(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

function stubSpawn(exitCode: number) {
  const seen: { env?: Record<string, string>; existed?: boolean } = {}
  vi.stubGlobal("Bun", {
    spawn: vi.fn((argv: string[], options: { env: Record<string, string> }) => {
      seen.env = options.env
      seen.existed = existsSync(options.env.TMPDIR ?? "")
      writeFileSync(argv.at(-1) as string, "index")
      return {
        exited: Promise.resolve(exitCode),
        stdout: null,
        stderr: null,
      }
    }),
  })
  return seen
}

async function runDebian() {
  const checkoutPath = join(root, "checkout")
  await mkdir(checkoutPath, { recursive: true })
  return runScipIndexer({
    indexerId: "debian",
    orgId: "org_a",
    repoId: "repo_a",
    checkoutPath,
    shardPath: join(root, "shards", "debian.scip"),
  })
}

it("puts the caches in the cache of the repository and the temp files in a job folder, and removes the job folder after success", async () => {
  const seen = stubSpawn(0)
  await runDebian()
  const tmp = seen.env?.TMPDIR ?? ""
  expect(tmp.startsWith(`${jobsDir}/`)).toBe(true)
  expect(tmp.endsWith("/tmp")).toBe(true)
  expect(seen.env).toMatchObject({
    GOTMPDIR: tmp,
    JAVA_TOOL_OPTIONS: `-Djava.io.tmpdir=${tmp} -Duser.home=${join(cacheDir, "home")} -Dhttp.proxyHost=127.0.0.1 -Dhttp.proxyPort=9 -Dhttps.proxyHost=127.0.0.1 -Dhttps.proxyPort=9 -Dhttp.nonProxyHosts=`,
    http_proxy: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://127.0.0.1:9",
    CARGO_HOME: join(cacheDir, "cargo"),
    HOME: join(cacheDir, "home"),
    GOPATH: join(cacheDir, "go"),
    GOMODCACHE: join(cacheDir, "go", "pkg", "mod"),
    GOCACHE: join(cacheDir, "go-build"),
    npm_config_cache: join(cacheDir, "npm"),
    XDG_CACHE_HOME: join(cacheDir, "xdg", "cache"),
    XDG_CONFIG_HOME: join(cacheDir, "xdg", "config"),
    XDG_DATA_HOME: join(cacheDir, "xdg", "data"),
    CARGO_TARGET_DIR: join(cacheDir, "cargo-target"),
  })
  expect(seen.existed).toBe(true)
  expect(await readdir(jobsDir)).toEqual([])
})

it("removes the job folder after a failed indexer", async () => {
  const seen = stubSpawn(1)
  await expect(runDebian()).rejects.toThrow(/exit code 1/)
  expect(seen.existed).toBe(true)
  expect(await readdir(jobsDir)).toEqual([])
})
