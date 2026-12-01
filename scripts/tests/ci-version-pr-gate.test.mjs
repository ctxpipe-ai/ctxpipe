import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import { parse } from "yaml"

import { listProjects } from "../checks/projects.mjs"

const root = fileURLToPath(new URL("../../", import.meta.url))
const script = join(root, "scripts/ci/version-pr-gate.mjs")
const releaseTest = "build:selfhost-release:packages/aws-cdk/CHANGELOG.md"

const pkg = (name, version, extra = {}) =>
  `${JSON.stringify({ name, version, ...extra }, null, 2)}\n`
const exports = { import: "./dist/index.mjs", require: "./dist/index.cjs" }

// The tree of main before the version PR.
const baseTree = {
  "packages/aws-cdk/package.json": pkg("@ctxpipe/aws-cdk", "1.0.0", { exports }),
  "packages/aws-cdk/CHANGELOG.md": "# @ctxpipe/aws-cdk\n\n## 1.0.0\n\n- First.\n",
  "packages/cli/package.json": pkg("ctxpipe", "2.0.0"),
  ".changeset/README.md": "# Changesets\n",
  ".changeset/one.md": '---\n"@ctxpipe/aws-cdk": minor\n---\n\nfeature: One.\n',
  "src/a.ts": "export const a = 1\n",
}

// The changes of the changesets action: the versions, the release notes, and
// the removed changeset. `null` removes a file.
const versionPr = {
  "packages/aws-cdk/package.json": pkg("@ctxpipe/aws-cdk", "1.1.0", { exports }),
  "packages/aws-cdk/CHANGELOG.md":
    "# @ctxpipe/aws-cdk\n\n## 1.1.0\n\n- feature: One.\n\n## 1.0.0\n\n- First.\n",
  "packages/cli/package.json": pkg("ctxpipe", "2.0.1"),
  "packages/cli/CHANGELOG.md": "# ctxpipe\n\n## 2.0.1\n",
  ".changeset/one.md": null,
}

// A git repository with the base tree in one commit and `changes` in the
// next one. Returns the folder and the two commits. `between` adds a commit
// with these files between the two.
function repository(changes, links = {}, between) {
  const dir = mkdtempSync(join(tmpdir(), "ctxpipe-version-pr-"))
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      { cwd: dir, encoding: "utf8" },
    ).trim()
  const write = (files) => {
    for (const [path, text] of Object.entries(files)) {
      const file = join(dir, path)
      if (text === null) rmSync(file)
      else {
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, text)
      }
    }
  }
  git("init", "-q")
  write(baseTree)
  git("add", "-A")
  git("commit", "-q", "-m", "main")
  const base = git("rev-parse", "HEAD")
  if (between) {
    write(between)
    git("add", "-A")
    git("commit", "-q", "-m", "more")
  }
  write(changes)
  for (const [path, target] of Object.entries(links)) {
    rmSync(join(dir, path))
    symlinkSync(target, join(dir, path))
  }
  git("add", "-A")
  git("commit", "-q", "-m", "chore(release): version packages")
  return { dir, base, head: git("rev-parse", "HEAD") }
}

const hit = (source) => ({
  selected: [{ id: releaseTest }],
  cache: { hits: [{ id: releaseTest, source }], misses: [] },
})
const miss = {
  selected: [{ id: releaseTest }],
  cache: { hits: [], misses: [{ id: releaseTest, mode: "static" }] },
}

// The check run of the script for a repository, a lookup record (undefined:
// the lookup failed) and the merge gate config.
function gate(repo, lookup, config = { acceptAgentResults: true }) {
  const files = mkdtempSync(join(tmpdir(), "ctxpipe-version-pr-gate-"))
  writeFileSync(join(files, "config.json"), JSON.stringify(config))
  if (lookup)
    writeFileSync(join(files, "lookup.json"), `${JSON.stringify(lookup)}\n`)
  const result = spawnSync(
    process.execPath,
    [
      script,
      ...["--base", repo.base, "--head", repo.head],
      ...["--release-test", releaseTest],
      ...["--lookup", join(files, "lookup.json")],
      ...["--config", join(files, "config.json")],
    ],
    { cwd: repo.dir, encoding: "utf8" },
  )
  assert.equal(result.status, 0, result.stderr)
  const run = JSON.parse(result.stdout)
  assert.equal(run.name, "Merge gate")
  assert.equal(run.head_sha, repo.head)
  assert.equal(run.status, "completed")
  return run
}
const line = (run, n) =>
  run.output.summary.split("\n").find((text) => text.startsWith(`${n}. `))

test("a version PR with a stored pass of the release test passes its Merge gate", () => {
  const repo = repository(versionPr)
  const run = gate(repo, hit("agent"))
  assert.equal(run.conclusion, "success")
  assert.equal(run.output.title, "Version PR: 3 checks passed")
  for (const n of [1, 2, 3]) assert.match(line(run, n), /: pass\.$/)
  // A pass of the CI class counts too.
  assert.equal(gate(repo, hit("ci")).conclusion, "success")
})

test("the Merge gate of a version PR fails without the pass of the release test, and names that check", () => {
  const repo = repository(versionPr)
  const failed = (lookup, config) => {
    const run = gate(repo, lookup, config)
    assert.equal(run.conclusion, "failure")
    assert.equal(run.output.title, "Version PR: 1 of 3 checks failed")
    assert.match(line(run, 1), /: pass\.$/)
    return line(run, 3)
  }
  assert.match(failed(miss), /\*\*fail\*\*: the result store has no pass/)
  assert.match(failed(undefined), /the listing or the lookup of the release test failed/)
  assert.match(
    failed({ selected: [], cache: { hits: [], misses: [] } }),
    /did not select the release test/,
  )
  // An agent pass counts only when the merge gate accepts agent passes.
  assert.match(
    failed(hit("agent"), { acceptAgentResults: false }),
    /has no pass/,
  )
})

test("the Merge gate of a version PR fails on a diff that does more than release versions", () => {
  const firstCheck = (changes, links, between) => {
    const run = gate(repository(changes, links, between), hit("agent"))
    assert.equal(run.conclusion, "failure")
    assert.match(line(run, 2), /not checked/)
    return line(run, 1)
  }
  assert.match(
    firstCheck({ ...versionPr, "src/a.ts": "export const a = 2\n" }),
    /src\/a\.ts is not a version, a release note or a removed changeset/,
  )
  // A package.json that changes another field, or the order of its keys.
  assert.match(
    firstCheck({
      ...versionPr,
      "packages/cli/package.json": pkg("ctxpipe", "2.0.1", { bin: "x.js" }),
    }),
    /packages\/cli\/package\.json changes more than its version/,
  )
  assert.match(
    firstCheck({
      ...versionPr,
      "packages/aws-cdk/package.json": pkg("@ctxpipe/aws-cdk", "1.1.0", {
        exports: { require: exports.require, import: exports.import },
      }),
    }),
    /packages\/aws-cdk\/package\.json changes more than its version/,
  )
  // A new changeset, and release notes that become a link.
  assert.match(
    firstCheck({ ...versionPr, ".changeset/two.md": "---\n---\n" }),
    /\.changeset\/two\.md is a changeset that the diff does not remove/,
  )
  assert.match(
    firstCheck(versionPr, { "packages/cli/CHANGELOG.md": "../../src/a.ts" }),
    /packages\/cli\/CHANGELOG\.md is not a new or changed regular file/,
  )
  assert.match(
    firstCheck({ ".changeset/README.md": null }),
    /\.changeset\/README\.md is not a version/,
  )
  // A head that is not one commit on the base brings other commits.
  assert.match(
    firstCheck(versionPr, {}, { "src/a.ts": "export const a = 3\n" }),
    /the head is not one commit on /,
  )
})

test("the script stops without each of its options", () => {
  const result = spawnSync(process.execPath, [script, "--base", "a"], {
    encoding: "utf8",
  })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /--head is missing/)
})

test("the Merge gate of a version PR fails when @ctxpipe/aws-cdk has no new section in its release notes", () => {
  const secondCheck = (changes) => {
    const run = gate(repository(changes), hit("agent"))
    assert.equal(run.conclusion, "failure")
    assert.match(line(run, 1), /: pass\.$/)
    return line(run, 2)
  }
  // A version PR that releases only the CLI.
  assert.match(
    secondCheck({
      "packages/cli/package.json": pkg("ctxpipe", "2.0.1"),
      ".changeset/one.md": null,
    }),
    /the version of @ctxpipe\/aws-cdk does not change/,
  )
  assert.match(
    secondCheck({
      ...versionPr,
      "packages/aws-cdk/CHANGELOG.md": "# @ctxpipe/aws-cdk\n\n## 1.0.0\n\n- Changed.\n",
    }),
    /has no section "## 1\.1\.0"/,
  )
})

test("deploy.yaml names the release test of projects.mjs, and the gate job only reads the result store", () => {
  const { env, jobs } = parse(
    readFileSync(join(root, ".github/workflows/deploy.yaml"), "utf8"),
  )
  const { with: role } = jobs.version_pr_gate.steps.find((step) =>
    step.uses?.startsWith("aws-actions/configure-aws-credentials@"),
  )
  const { Statement } = JSON.parse(role["inline-session-policy"])
  assert.deepEqual(
    Statement.flatMap((statement) => [statement.Effect, statement.Action]),
    ["Allow", ["s3:GetObject", "s3:ListBucket"]],
  )
  assert.equal(env.RELEASE_TEST, releaseTest)
  const defined = listProjects().find((check) => check.id === releaseTest)
  assert.deepEqual(defined?.ownInputs, ["packages/aws-cdk/CHANGELOG.md"])
  assert.equal(defined?.selectBy, "inputs")
})
