import { execFileSync, spawnSync } from "node:child_process"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterAll, beforeAll, expect, it } from "vitest"

import { RUNNER } from "../../../../packages/orgbench/src/twin.ts"

/*
 * `orgbench ingest` (CTX-2136): the published records of a twin become the
 * git repository that the bench stack ingests. The test runs ingest.py and
 * stack.sh of a copy of their folders, whose twin names the commit of a small
 * tree. Only the environment is fake: the home folder, and `docker`, which
 * records each call.
 */

const REPO = join(RUNNER, "../../..")
const NAME = "pytest-dev-v1"
let home: string
let copy: string
let tree: string
let remote: string
let calls: string

const ingest = (args: string[], more: Record<string, string> = {}) =>
  spawnSync(
    "python3",
    [join(copy, "packages/orgbench/runner/ingest.py"), ...args],
    {
      env: {
        PATH: `${join(home, "bin")}:${process.env.PATH}`,
        HOME: home,
        USER: "bench",
        ...more,
      },
      encoding: "utf8",
    },
  )
const git = (...args: string[]) =>
  execFileSync("git", ["-C", remote, ...args], { encoding: "utf8" }).trim()
const arms = () => join(copy, "packages/orgbench/runner/arms.json")
const context = () =>
  JSON.parse(readFileSync(arms(), "utf8")).twins[NAME].context as {
    repo: string
    sha: string
    publicSha: string
  }

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "orgbench-ingest-"))
  copy = join(home, "repo")
  for (const part of [
    "packages/orgbench/runner",
    "packages/orgbench/plans",
    "packages/orgbench/data",
    "apps/backend/evals/bench",
    "apps/backend/src/knowledge-plane/change-set.ts",
  ])
    cpSync(join(REPO, part), join(copy, part), { recursive: true })
  // `stack.sh` reads the projection version from the history of its checkout.
  for (const args of [
    ["init", "-q"],
    ["add", "-A"],
    ["-c", "user.name=t", "-c", "user.email=t@t.test", "commit", "-qm", "t"],
  ])
    execFileSync("git", ["-C", copy, ...args])
  calls = join(home, "docker-calls")
  mkdirSync(join(home, "bin"))
  writeFileSync(
    join(home, "bin/docker"),
    `#!/bin/sh\necho "$*" >>"${calls}"\necho day\n`,
  )
  chmodSync(join(home, "bin/docker"), 0o755)
  const { repo, sha } = context()
  tree = join(
    home,
    ".cache/ctxpipe-bench/corpus/trees",
    `${repo.replace("/", "__")}@${sha}`,
  )
  // 20 MB of text, at $0.05 for each MB.
  const record = join(tree, "github/issues/pytest-dev/pytest/1.md")
  mkdirSync(dirname(record), { recursive: true })
  writeFileSync(record, "a".repeat(20e6))
  // A file that is not a record of the twin.
  writeFileSync(join(tree, "note.md"), "")
  remote = join(
    home,
    ".cache/ctxpipe-bench/stack/git",
    `${repo.split("/")[1]}.git`,
  )
})
afterAll(() => rmSync(home, { recursive: true, force: true }))

it("makes no repository of records that are not the published ones", () => {
  const { status, stderr } = ingest([NAME])
  expect(status).toBe(1)
  expect(stderr).toContain(`not ${context().publicSha}`)
  expect(existsSync(remote)).toBe(false)
  // The commit of this small tree is the published one from here on.
  const made = /give the commit ([0-9a-f]{40})/.exec(stderr)?.[1] ?? ""
  writeFileSync(
    arms(),
    readFileSync(arms(), "utf8").replace(context().publicSha, made),
  )
})

it("makes the repository at the published commit, shows the cost, and spends nothing without a cap", () => {
  // The Git names and the ignore file of a user do not change the commit.
  mkdirSync(join(home, ".config/git"), { recursive: true })
  writeFileSync(join(home, ".config/git/ignore"), "*.md\n")
  const { status, stdout } = ingest([NAME], {
    GIT_AUTHOR_NAME: "ann",
    GIT_AUTHOR_EMAIL: "ann@acme.test",
    GIT_COMMITTER_NAME: "ann",
    GIT_COMMITTER_EMAIL: "ann@acme.test",
  })
  expect(status).toBe(0)
  expect(stdout).toContain("costs about $1.00")
  expect(stdout).toContain("a cap of $1.20")
  expect(git("rev-parse", "HEAD")).toBe(context().publicSha)
  expect(git("ls-tree", "-r", "--name-only", "HEAD").split("\n")).toEqual([
    ".ctxpipe/workspace.yaml",
    "github/issues/pytest-dev/pytest/1.md",
    "sources/git/github.com/pytest-dev-pluggy.md",
    "sources/git/github.com/pytest-dev-pytest-asyncio.md",
    "sources/git/github.com/pytest-dev-pytest-xdist.md",
    "sources/git/github.com/pytest-dev-pytest.md",
  ])
  // The records of the user stay as `fetch` made them.
  expect(existsSync(join(tree, ".git"))).toBe(false)
  expect(existsSync(join(tree, "sources"))).toBe(false)
})

it("stops before the stack starts when the cap is below the cost", () => {
  rmSync(calls, { force: true })
  const { status, stderr } = ingest([NAME, "--cap-usd", "1.1"])
  expect(status).toBe(1)
  expect(stderr).toContain("this call spent nothing")
  // Only reads of the volumes: no build, and no start of a container.
  const made = readFileSync(calls, "utf8").trim().split("\n")
  expect(made.filter((call) => !call.startsWith("volume inspect"))).toEqual([])
})

it("stops when the repository on the host is from other records", () => {
  const kept = `${remote}.kept`
  renameSync(remote, kept)
  execFileSync("git", ["init", "-q", "--bare", remote])
  const { status, stderr } = ingest([NAME])
  expect(status).toBe(1)
  expect(stderr).toContain("is from other records")
  rmSync(remote, { recursive: true })
  renameSync(kept, remote)
})

it("serves the published commit of a mirror that has it, and else the commit of the receipts", () => {
  const sha = (folder: string) =>
    execFileSync(
      "bash",
      [
        "-c",
        `source "${join(copy, "apps/backend/evals/bench/stack.sh")}"; state="${folder}"; twin_sha ${NAME}`,
      ],
      { env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8" },
    ).trim()
  expect(sha(join(home, ".cache/ctxpipe-bench/stack"))).toBe(
    context().publicSha,
  )
  expect(sha(join(home, "empty"))).toBe(context().sha)
})
