import { spawnSync } from "node:child_process"
import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  readdirSync,
  writeFileSync,
} from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

// The broker has only the capabilities of the checkout sandbox (ADR-079,
// decision 2): SETUID, SETGID, CHOWN, FOWNER, KILL and SETPCAP, with no DAC
// override. A failed ownership walk can leave the folders of a job uid with
// mode 000. The purge and the bound of the indexer cache must still remove
// them. The removal runs in a child with exactly these capabilities.

const JOB_UID = 160_123
// CHOWN (0), FOWNER (3), KILL (5), SETGID (6), SETUID (7), SETPCAP (8).
const SIX_CAPS = "00000000000001e9"

let base = ""

beforeAll(async () => {
  // A test of the capabilities of root: it runs as root on Linux, and the
  // codesearch lanes run it in the test image.
  if (process.platform !== "linux" || process.getuid?.() !== 0)
    throw new Error("run this test as root on Linux (the codesearch image)")
  base = await mkdtemp("/tmp/remove-tree-caps-")
})

afterAll(async () => {
  await rm(base, { recursive: true, force: true })
})

/** A tree that a job left: its folders mode 000, its files mode 0600. */
function jobTree(root: string) {
  const deep = join(root, "home", ".gradle", "init.d")
  mkdirSync(deep, { recursive: true })
  writeFileSync(join(deep, "init.gradle"), "planted")
  writeFileSync(join(root, "home", "file"), "x")
  const files = [join(deep, "init.gradle"), join(root, "home", "file")]
  const folders = [
    deep,
    join(root, "home", ".gradle"),
    join(root, "home"),
    root,
  ]
  for (const path of [...files, ...folders]) {
    chownSync(path, JOB_UID, JOB_UID)
    chmodSync(path, files.includes(path) ? 0o600 : 0o000)
  }
}

describe("removeTree, boundIndexerCache and the layout reset with only the six capabilities", () => {
  it("remove the tree of a job uid that a failed walk left closed, and empty a closed or read-only Zoekt folder, also one of another uid", () => {
    const purged = join(base, "repo-cache", "a".repeat(64))
    jobTree(join(purged, "jobs", "job"))
    const cacheRoot = join(base, "indexer-cache")
    jobTree(join(cacheRoot, "b".repeat(64), "cache"))

    // A Zoekt folder of root that an older writer closed (mode 000).
    const data = join(base, "data")
    mkdirSync(join(data, "repo-cache"), { recursive: true })
    const zoekt = join(data, "zoekt-index")
    mkdirSync(join(zoekt, "deep"), { recursive: true })
    writeFileSync(join(zoekt, "deep", "a.zoekt"), "planted")
    chmodSync(join(zoekt, "deep"), 0o000)
    chmodSync(zoekt, 0o000)
    // A Zoekt hot folder of root that root can read but not change.
    const hot = join(data, "zoekt-hot")
    mkdirSync(hot)
    writeFileSync(join(hot, "b.zoekt"), "planted")
    chmodSync(hot, 0o500)
    // An operator's Zoekt folder outside the data volume, of another uid:
    // root can read it, but not change it.
    const external = join(base, "external-zoekt")
    mkdirSync(external)
    writeFileSync(join(external, "c.zoekt"), "planted")
    chownSync(join(external, "c.zoekt"), 1234, 1234)
    chownSync(external, 1234, 1234)
    chmodSync(external, 0o755)
    // A hot folder that a start empties, closed (mode 000) with a pin in it.
    const closedHot = join(base, "closed", "zoekt-hot")
    mkdirSync(closedHot, { recursive: true })
    writeFileSync(join(closedHot, "d.zoekt"), "pin")
    chmodSync(closedHot, 0o000)

    const module = join(import.meta.dirname, "indexerCache.ts")
    const reset = join(
      import.meta.dirname,
      "..",
      "repositories",
      "layoutReset.ts",
    )
    const child = spawnSync(
      "setpriv",
      [
        "--bounding-set=-all,+chown,+fowner,+kill,+setgid,+setuid,+setpcap",
        "--inh-caps=-all",
        "--",
        "bun",
        "-e",
        `import { readFileSync } from "node:fs"
const { boundIndexerCache, removeTree } = await import(${JSON.stringify(module)})
const { resetDataForLayout } = await import(${JSON.stringify(reset)})
const caps = /CapEff:\\s*(\\S+)/.exec(readFileSync("/proc/self/status", "utf8"))[1]
await removeTree(${JSON.stringify(purged)})
const bound = await boundIndexerCache(${JSON.stringify(cacheRoot)}, 0)
await resetDataForLayout({ repoCacheDir: ${JSON.stringify(join(data, "repo-cache"))}, zoektIndexDir: ${JSON.stringify(zoekt)}, onDataVolume: true, operatorPaths: false, token: undefined })
await resetDataForLayout({ repoCacheDir: ${JSON.stringify(join(base, "op-cache", "repo-cache"))}, zoektIndexDir: ${JSON.stringify(external)}, onDataVolume: false, operatorPaths: true, token: "op-token" })
const { emptyZoektHotDir } = await import(${JSON.stringify(reset)})
await emptyZoektHotDir(${JSON.stringify(closedHot)})
console.log(JSON.stringify({ caps, bound }))`,
      ],
      { encoding: "utf8" },
    )
    expect(child.stderr).toBe("")
    expect(child.status).toBe(0)
    // The last line: the reset logs to stdout before it.
    const result = JSON.parse(child.stdout.trim().split("\n").at(-1) ?? "") as {
      caps: string
      bound: { removed: number }
    }
    expect(result.caps).toBe(SIX_CAPS)
    expect(existsSync(purged)).toBe(false)
    expect(result.bound.removed).toBe(1)
    expect(existsSync(join(cacheRoot, "b".repeat(64), "cache"))).toBe(false)
    // The reset took the closed folder, kept it and emptied it.
    expect(readdirSync(zoekt)).toEqual([])
    expect(readdirSync(hot)).toEqual([])
    expect(readdirSync(external)).toEqual([])
    expect(readdirSync(closedHot)).toEqual([])
  })
})
