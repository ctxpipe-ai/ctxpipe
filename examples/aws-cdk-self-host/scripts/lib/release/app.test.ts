import { afterAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { sourceChanges } from "./app"

/*
 * The binding of a candidate to the checkout, in a real git repository: the
 * candidate's stamped commit is `canary`, and HEAD moves after it.
 */

const repo = mkdtempSync(join(tmpdir(), "release-app-test-"))
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim()
const write = (path: string, text: string) => {
  mkdirSync(join(repo, path, ".."), { recursive: true })
  writeFileSync(join(repo, path), text)
}
const commit = (message: string) => {
  git("add", "-A")
  git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.com",
    "commit",
    "-q",
    "-m",
    message,
  )
  return git("rev-parse", "HEAD")
}

git("init", "-q")
write("packages/aws-cdk/src/ctxpipe.ts", "export const a = 1\n")
write("packages/aws-cdk/src/ctxpipe.test.ts", "test\n")
const canary = commit("canary")
afterAll(() => rmSync(repo, { recursive: true, force: true }))

describe("the candidate binding", () => {
  test("a change only to tests or outside the package source keeps the candidate bound", () => {
    write("packages/aws-cdk/src/ctxpipe.test.ts", "test 2\n")
    write("packages/aws-cdk/src/nested/upgrade-safety.test.ts", "test\n")
    write("packages/aws-cdk/CHANGELOG.md", "## 4.0.0\n")
    commit("tests and changelog")

    expect(sourceChanges(repo, canary)).toEqual([])
  })

  test("a change to shipped source unbinds the candidate and names the file", () => {
    write("packages/aws-cdk/src/ctxpipe.ts", "export const a = 2\n")
    commit("source")

    expect(sourceChanges(repo, canary)).toEqual([
      "packages/aws-cdk/src/ctxpipe.ts",
    ])
  })

  test("a commit that the checkout does not have fails with the fix", () => {
    expect(() => sourceChanges(repo, "0".repeat(40))).toThrow("Fetch main")
  })
})
