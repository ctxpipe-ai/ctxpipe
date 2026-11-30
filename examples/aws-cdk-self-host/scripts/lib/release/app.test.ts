import { afterAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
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
  test("a change only to tests, stories, docs or outside the deployed code keeps the candidate bound", () => {
    write("packages/aws-cdk/src/ctxpipe.test.ts", "test 2\n")
    write("packages/aws-cdk/src/nested/upgrade-safety.test.ts", "test\n")
    write("packages/aws-cdk/CHANGELOG.md", "## 4.0.0\n")
    write("apps/ui/src/home.stories.tsx", "story\n")
    write("apps/ui/src/screenshots/home.screenshot.png", "png\n")
    write("apps/docs/content/docs/index.mdx", "# Docs\n")
    commit("tests, stories, docs and changelog")

    expect(sourceChanges(repo, canary)).toEqual([])
  })

  test("a change to the construct or to the source of an image unbinds the candidate and names the file", () => {
    write("packages/aws-cdk/src/ctxpipe.ts", "export const a = 2\n")
    write("apps/backend/src/server.ts", "export {}\n")
    write("pnpm-workspace.yaml", "packages: []\n")
    commit("source")

    expect(sourceChanges(repo, canary)).toEqual([
      "apps/backend/src/server.ts",
      "packages/aws-cdk/src/ctxpipe.ts",
      "pnpm-workspace.yaml",
    ])
  })

  test("a commit that the checkout does not have fails with the fix", () => {
    expect(() => sourceChanges(repo, "0".repeat(40))).toThrow("Fetch main")
  })
})

describe("the deployed code of the binding", () => {
  // The Dockerfiles of the images that the stack runs. The `test` stage of
  // codesearch does not ship, and the docs site is not part of the stack.
  const checkout = join(__dirname, "..", "..", "..", "..", "..")
  const dockerfiles = [
    "apps/backend/Dockerfile",
    "apps/backend/Dockerfile.worker",
    "apps/ui/Dockerfile",
    "apps/codesearch/Dockerfile",
  ]
  const copied = dockerfiles.flatMap((file) =>
    readFileSync(join(checkout, file), "utf8")
      .split(/^FROM /m)
      .filter((stage) => !/^\S+(?: AS| as) test\b/.test(stage))
      .flatMap((stage) =>
        [...stage.matchAll(/^(?:COPY|ADD) (.+)$/gm)]
          .map((match) => match[1]?.split(/\s+/) ?? [])
          .filter((args) => !args.some((arg) => arg.startsWith("--from")))
          .flatMap((args) =>
            args
              .filter((arg) => !arg.startsWith("--"))
              .slice(0, -1)
              .map((source) => source.replace(/\*$/, "").replace(/\/$/, "")),
          ),
      ),
  )

  test("a change to each file that the image builds copy unbinds the candidate", () => {
    expect(copied.length).toBeGreaterThan(10)
    const probes = [...new Set(copied)].map((source) =>
      statSync(join(checkout, source)).isDirectory()
        ? `${source}/probe.txt`
        : source,
    )
    for (const probe of probes) write(probe, `changed ${probe}\n`)
    commit("each copied file")

    const changed = sourceChanges(repo, canary)
    expect(probes.filter((probe) => !changed.includes(probe))).toEqual([])
  })
})
