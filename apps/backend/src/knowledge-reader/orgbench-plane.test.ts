import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

/*
 * The knowledge plane of a build of an OrgBench generation (`stack.sh plane
 * CHECKOUT`): its projection version and the commit that set that version.
 * A build reads a plane that its own projection code made, so a candidate
 * that raises the projection version gets a plane of its own. The command
 * reads only Git: it needs no bench stack.
 */

const STACK = new URL("../../evals/bench/stack.sh", import.meta.url).pathname
const FILE = "apps/backend/src/knowledge-plane/change-set.ts"

let repo: string

const git = (...args: string[]) =>
  execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  }).trim()

/** Commit the change set file with `version` and `note`, and return the SHA of the commit. */
function commitVersion(version: number, note = "", other = "") {
  writeFileSync(
    join(repo, FILE),
    `/** The code version of the projection.${note} */\nexport const KNOWLEDGE_PROJECTION_CODE_VERSION = ${version}\n`,
  )
  if (other) writeFileSync(join(repo, "other.ts"), other)
  git("add", ".")
  git("commit", "-q", "-m", `version ${version}${note}`)
  return git("rev-parse", "HEAD")
}

const plane = (...args: string[]) =>
  execFileSync("bash", [STACK, "plane", repo, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  }).trim()

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "orgbench-plane-"))
  mkdirSync(join(repo, "apps/backend/src/knowledge-plane"), {
    recursive: true,
  })
  git("init", "-q", "-b", "main")
})

afterEach(() => rmSync(repo, { recursive: true, force: true }))

describe("the knowledge plane of a build", () => {
  it("is the projection version and the commit that set it, also after later commits", () => {
    const set = commitVersion(15)
    // A change of a comment of the file, and of another file, keep the plane.
    commitVersion(15, " Increase it when the parser changes.", "x")
    expect(plane()).toBe(`15_${set.slice(0, 9)}`)
  })

  it("differs for two branches that raise the version to the same number in different commits", () => {
    commitVersion(15)
    git("branch", "candidate")
    const kept = commitVersion(16, " 16: chunk counts.")
    git("checkout", "-q", "candidate")
    const candidate = commitVersion(16, " 16: closed pull requests.")
    commitVersion(16, " 16: closed pull requests.", "read change")
    expect(plane()).toBe(`16_${candidate.slice(0, 9)}`)
    git("checkout", "-q", "main")
    expect(plane()).toBe(`16_${kept.slice(0, 9)}`)
  })

  it("with a version, is the commit of the history that set it (a stack hydrated before the plane record)", () => {
    const set = commitVersion(15)
    commitVersion(16)
    expect(plane("15")).toBe(`15_${set.slice(0, 9)}`)
  })

  it("with a version that no commit of the history set, is that version and the head commit", () => {
    commitVersion(15)
    const head = commitVersion(16)
    expect(plane("9")).toBe(`9_${head.slice(0, 9)}`)
  })
})
