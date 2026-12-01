import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../../", import.meta.url))
const script = join(root, "scripts/ci/version-pr-gate.mjs")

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

// The check run of the script for a repository.
function gate(repo) {
  const result = spawnSync(
    process.execPath,
    [script, "--base", repo.base, "--head", repo.head],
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

test("a version PR passes its Merge gate", () => {
  const run = gate(repository(versionPr))
  assert.equal(run.conclusion, "success")
  assert.equal(run.output.title, "Version PR: 2 checks passed")
  for (const n of [1, 2]) assert.match(line(run, n), /: pass\.$/)
})

test("the Merge gate of a version PR fails on a diff that does more than release versions", () => {
  const firstCheck = (changes, links, between) => {
    const run = gate(repository(changes, links, between))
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
    /packages\/cli\/package\.json does not change only its version/,
  )
  // A package.json whose version stays: a new format is no release.
  assert.match(
    firstCheck({
      ...versionPr,
      "packages/cli/package.json": JSON.stringify(
        JSON.parse(pkg("ctxpipe", "2.0.0")),
      ),
    }),
    /packages\/cli\/package\.json does not change only its version/,
  )
  assert.match(
    firstCheck({
      ...versionPr,
      "packages/aws-cdk/package.json": pkg("@ctxpipe/aws-cdk", "1.1.0", {
        exports: { require: exports.require, import: exports.import },
      }),
    }),
    /packages\/aws-cdk\/package\.json does not change only its version/,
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
  for (const [given, missing] of [
    [["--base", "a"], "head"],
    [["--head", "a"], "base"],
  ]) {
    const result = spawnSync(process.execPath, [script, ...given], {
      encoding: "utf8",
    })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, new RegExp(`--${missing} is missing`))
  }
})

test("the Merge gate of a version PR fails when @ctxpipe/aws-cdk has no new section in its release notes", () => {
  const secondCheck = (changes) => {
    const run = gate(repository(changes))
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
