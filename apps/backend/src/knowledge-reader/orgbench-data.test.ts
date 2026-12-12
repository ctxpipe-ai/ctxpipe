import { execFileSync, spawnSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { beforeAll, beforeEach, describe, expect, it } from "vitest"

import { RUNNER } from "../../../../packages/orgbench/src/twin.ts"

/*
 * The data release of OrgBench (`data.py`), run with python3: `pack` on a
 * small home folder with the data of each twin, then `fetch` into an empty
 * one. It is a backend test, because `pack` runs the secret scrub of the
 * backend converter (ADR-072).
 */

// In parts, so that no secret scan of this repository finds it.
const KEY_ID = ["AKIA", "Q3VTKMXALWRZBNCY"].join("")
type Twin = {
  context: { repo: string; sha: string; paths: string[] }
  store?: string
  taskset: { refs?: { file: string } }
}
const { twins } = JSON.parse(
  readFileSync(join(RUNNER, "arms.json"), "utf8"),
) as { twins: Record<string, Twin> }

const flink = twins["flink-v1"] as Twin
const inHome = (path: string) => path.replace("~/", "")
const STORE = inHome(flink.store ?? "")
const REFS = inHome(flink.taskset.refs?.file ?? "")
const treeOf = ({ context }: Twin) =>
  `.cache/ctxpipe-bench/corpus/trees/${context.repo.replace("/", "__")}@${context.sha}`

const write = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}
const data = (home: string, ...args: string[]) =>
  spawnSync("python3", [join(RUNNER, "data.py"), ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: home },
  })

let work: string
let manifest: string
let release: string
/** An empty home folder of a user. */
let user: string

// `pack` runs once: each start of the converter takes some seconds.
beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "orgbench-data-"))
  manifest = join(work, "manifest.json")
  release = join(work, "release")
  const home = join(work, "home")
  for (const name of ["flink-v1", "gitlab-v1", "zulip-v2"]) {
    const twin = twins[name] as Twin
    for (const part of twin.context.paths)
      write(join(home, treeOf(twin), part, "a/1.md"), `# ${name} ${part}`)
    // A file of the ingest: it is not in the paths of the twin.
    write(join(home, treeOf(twin), "knowledge/note.md"), "Not published.")
    if (twin.store)
      write(join(home, inHome(twin.store), "manifest.json"), '{"a":1}\n')
    if (twin.store)
      write(
        join(home, inHome(twin.store), "jira/issues/A-1.json"),
        JSON.stringify({
          text: `See https://lists.apache.org/list.html?dev@flink.apache.org and Credential=${KEY_ID}%2F2022`,
        }),
      )
    if (twin.taskset.refs)
      write(join(home, inHome(twin.taskset.refs.file)), "{}")
  }
  const packed = data(home, "pack", release, "--manifest", manifest)
  expect(packed.stderr).toBe("")
}, 120_000)
beforeEach(() => {
  user = mkdtempSync(join(work, "user-"))
})

const fetch = (from = release) =>
  data(user, "fetch", "flink-v1", "--from", from, "--manifest", manifest)

describe("the data release", () => {
  it("gives a user each file with its own bytes, in the places that the runner reads", () => {
    expect(fetch().stderr).toBe("")
    expect(readFileSync(join(user, STORE, "manifest.json"), "utf8")).toBe(
      '{"a":1}\n',
    )
    expect(readFileSync(join(user, REFS), "utf8")).toBe("{}")
    const tree = join(user, treeOf(flink))
    expect(readFileSync(join(tree, "linear/a/1.md"), "utf8")).toBe(
      "# flink-v1 linear",
    )
    expect(existsSync(join(tree, "knowledge"))).toBe(false)
  })

  it("ends each published file with the canary, and publishes no sealed task", () => {
    const { canary, archives } = JSON.parse(readFileSync(manifest, "utf8"))
    expect(canary).toMatch(/^[0-9a-f-]{36}$/)
    for (const name of Object.keys(archives)) {
      const out = join(work, "out", name)
      mkdirSync(out, { recursive: true })
      execFileSync("tar", [
        "-xzf",
        join(release, archives[name].file),
        "-C",
        out,
      ])
      const without = spawnSync("grep", ["-rL", canary, out], {
        encoding: "utf8",
      })
      expect(without.stdout, name).toBe("")
    }
    const splits = execFileSync(
      "grep",
      ["-rhE", "^split = ", join(work, "out", "tasks")],
      { encoding: "utf8" },
    )
    expect(new Set(splits.trim().split("\n"))).toEqual(
      new Set(['split = "dev"', 'split = "holdout"']),
    )
  })

  it("masks a key value, and keeps the rest of the record", () => {
    fetch()
    expect(
      JSON.parse(
        readFileSync(join(user, STORE, "jira/issues/A-1.json"), "utf8"),
      ),
    ).toEqual({
      text: "See https://lists.apache.org/list.html?dev@flink.apache.org and Credential=[REDACTED:key]%2F2022",
    })
  })

  it("keeps a folder that exists", () => {
    write(join(user, STORE, "manifest.json"), "mine")
    expect(fetch().stdout).toContain("it exists")
    expect(readFileSync(join(user, STORE, "manifest.json"), "utf8")).toBe(
      "mine",
    )
    expect(existsSync(join(user, REFS))).toBe(true)
  })

  it("refuses an archive with another sum, and extracts nothing", () => {
    const other = mkdtempSync(join(work, "other-"))
    cpSync(
      join(release, "orgbench-gitlab-v1.tar.gz"),
      join(other, "orgbench-flink-v1.tar.gz"),
    )
    const result = fetch(other)
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/SHA-256 is not that of/)
    expect(existsSync(join(user, STORE))).toBe(false)
  })

  it("refuses a name out of the cache folder", () => {
    const evil = join(work, "evil.tar.gz")
    rmSync(evil, { force: true })
    const script = [
      "import io, sys, tarfile, data",
      "from pathlib import Path",
      "with tarfile.open(sys.argv[1], 'w:gz') as tar:",
      "    entry = tarfile.TarInfo('../../escape.txt'); entry.size = 1",
      "    tar.addfile(entry, io.BytesIO(b'x'))",
      "data.extract(Path(sys.argv[1]), [], b'')",
    ].join("\n")
    const result = spawnSync("python3", ["-c", script, evil], {
      cwd: RUNNER,
      encoding: "utf8",
    })
    expect(result.stderr).toMatch(/not a plain file of the data/)
  })
})
