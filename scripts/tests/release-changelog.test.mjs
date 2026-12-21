import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import { parse as parseYaml } from "yaml"

import { regroup } from "../release/changelog.mjs"
import { changesetProblem } from "../release/check-changeset-kinds.mjs"

const root = fileURLToPath(new URL("../..", import.meta.url))

// A git repository with one package and the repo's changeset config, release
// scripts and `ci:version` script, with the changesets committed on main.
function workspace(changesets, changelog = "# @fixture/a\n") {
  const dir = mkdtempSync(join(tmpdir(), "changelog-kinds-"))
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "fixture", private: true }),
  )
  writeFileSync(join(dir, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n")
  mkdirSync(join(dir, "packages/a"), { recursive: true })
  writeFileSync(join(dir, "packages/a/package.json"), JSON.stringify({ name: "@fixture/a", version: "1.0.0" }))
  writeFileSync(join(dir, "packages/a/CHANGELOG.md"), changelog)
  mkdirSync(join(dir, ".changeset"))
  const config = JSON.parse(readFileSync(join(root, ".changeset/config.json"), "utf8"))
  writeFileSync(join(dir, ".changeset/config.json"), JSON.stringify({ ...config, ignore: [] }))
  cpSync(join(root, "scripts/release"), join(dir, "scripts/release"), { recursive: true })
  git(dir, "init", "-q", "-b", "main")
  git(dir, "config", "user.email", "test@example.com")
  git(dir, "config", "user.name", "test")
  commitChangesets(dir, changesets)
  return dir
}

function git(dir, ...args) {
  const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

function commitChangesets(dir, changesets) {
  for (const [id, text] of Object.entries(changesets)) writeFileSync(join(dir, `.changeset/${id}.md`), text)
  git(dir, "add", "-A")
  git(dir, "commit", "-q", "-m", "changesets")
}

// Runs the real `pnpm ci:version` script of the repo in the workspace. The
// notes have no commits, so that a test does not depend on them.
function version(dir) {
  const result = spawnSync("sh", ["-c", JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts["ci:version"]], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${join(root, "node_modules/.bin")}${delimiter}${process.env.PATH}` },
  })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  return withoutCommits(readFileSync(join(dir, "packages/a/CHANGELOG.md"), "utf8"))
}

// The notes with no commit in the entries of the newest version.
const withoutCommits = (notes) =>
  notes.replace(/^## [^]*?(?=^## |$(?![^]))/m, (section) => section.replace(/^- (\*\*Breaking:\*\* )?[0-9a-f]{7}: /gm, "- $1"))

function changelogAfterVersion(changesets, changelog) {
  return version(workspace(changesets, changelog))
}

test("changeset version writes the entries of a version in groups by kind, breaking first", () => {
  const changelog = changelogAfterVersion({
    "add-x": '---\n"@fixture/a": minor\n---\n\nfeature: Add the `x` prop.\n',
    "fix-y": '---\n"@fixture/a": patch\n---\n\nfix: The `y` prop works again.\n',
    "drop-z": '---\n"@fixture/a": patch\n---\n\nimprovement!: Remove the `z` prop.\n\nUpgrade: use `x`.\n',
    "faster-w": '---\n"@fixture/a": patch\n---\n\nimprovement: Synth is faster.\n',
  })
  assert.equal(
    changelog,
    [
      "# @fixture/a",
      "",
      "## 1.1.0",
      "",
      "### Features",
      "",
      "- Add the `x` prop. <!-- cs:add-x -->",
      "",
      "### Improvements",
      "",
      "- **Breaking:** Remove the `z` prop. <!-- cs:drop-z -->",
      // The default changelog of Changesets indents a blank line too.
      "  ",
      "  Upgrade: use `x`.",
      "",
      "- Synth is faster. <!-- cs:faster-w -->",
      "",
      "### Bug fixes",
      "",
      "- The `y` prop works again. <!-- cs:fix-y -->",
      "",
    ].join("\n"),
  )
})

test("a major bump is breaking, the older versions stay as they are, and a changeset with no kind is kept", () => {
  const older = "## 1.0.0\n\n### Major Changes\n\n- abc1234: First release.\n"
  const changelog = changelogAfterVersion(
    {
      "big-fix": '---\n"@fixture/a": major\n---\n\nfix: The default changes.\n',
      "no-kind": '---\n"@fixture/a": patch\n---\n\nSomething old.\n',
    },
    `# @fixture/a\n\n${older}`,
  )
  assert.equal(
    changelog,
    `# @fixture/a\n\n## 2.0.0\n\n### Bug fixes\n\n- **Breaking:** The default changes. <!-- cs:big-fix -->\n\n### Other changes\n\n- Something old. <!-- cs:no-kind -->\n\n${older}`,
  )
})

test("regroup keeps a published version of a package that the release does not bump", () => {
  const published = "# ctxpipe\n\n## 0.5.2\n\n### Patch Changes\n\n- abc1234: The CLI works.\n"
  assert.equal(regroup(published), published)
})

test("regroup keeps the commit of an entry and reads the tag after it", () => {
  assert.equal(
    regroup("# a\n\n## 1.0.1\n\n### Patch Changes\n\n- abc1234: fix!: The default changes.\n- def5678: feature: Add `x`.\n"),
    "# a\n\n## 1.0.1\n\n### Features\n\n- def5678: Add `x`.\n\n### Bug fixes\n\n- **Breaking:** abc1234: The default changes.\n",
  )
})

test("the guard rejects a changeset that names a package and has no kind", () => {
  assert.equal(changesetProblem("---\n---\n"), null)
  assert.equal(changesetProblem("---\n---\n\nAn internal note.\n"), null)
  assert.equal(changesetProblem('---\n"ctxpipe": patch\n---\n\nfix: **CLI:** It works.\n'), null)
  assert.equal(changesetProblem('---\n"ctxpipe": minor\n---\n\nfeature!: **CLI:** New flags.\n'), null)
  assert.match(changesetProblem('---\n"ctxpipe": patch\n---\n\nThe CLI works.\n'), /no kind/)
  assert.match(changesetProblem('---\n"ctxpipe": patch\n---\n\nFix: The CLI works.\n'), /no kind/)
  assert.match(changesetProblem('---\n"ctxpipe": patch\n---\n\nfix: \n'), /no kind/)
  assert.match(changesetProblem('---\n"ctxpipe": patch\n---\n\n  fix: Indented.\n'), /no kind/)
  assert.match(changesetProblem('---\n"ctxpipe": patch\n---\n\n \nfix: After a space line.\n'), /no kind/)
  assert.equal(changesetProblem('---\n"ctxpipe": patch\n---\nfix: **CLI:** No blank line.\n'), null)
  assert.match(changesetProblem('---\n"ctxpipe": patch\n---\n\n\nfix: Two blank lines.\n'), /no kind/)
  assert.match(changesetProblem("no front matter\n"), /no front matter/)
})

test("the guard command fails for a file with no kind and passes for valid files", () => {
  const dir = mkdtempSync(join(tmpdir(), "changeset-guard-"))
  writeFileSync(join(dir, "good.md"), '---\n"ctxpipe": patch\n---\n\nfix: **CLI:** Works.\n')
  writeFileSync(join(dir, "empty.md"), "---\n---\n")
  writeFileSync(join(dir, "bad.md"), '---\n"ctxpipe": patch\n---\n\nWorks.\n')
  const run = (...files) =>
    spawnSync(process.execPath, [join(root, "scripts/release/check-changeset-kinds.mjs"), ...files.map((f) => join(dir, f))], {
      encoding: "utf8",
    })
  assert.equal(run("good.md", "empty.md").status, 0)
  const failed = run("good.md", "bad.md")
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /bad\.md names a package but has no kind/)
})

test("the guard rejects a changeset of a group kind with no area label", () => {
  assert.equal(changesetProblem('---\n"ctxpipe": patch\n---\n\nfix: **CLI:** The `login` command works again.\n'), null)
  assert.equal(changesetProblem('---\n"ctxpipe": major\n---\n\nfeature!: **AWS CDK:** Remove `x`.\n\nUpgrade: use `y`.\n'), null)
  assert.match(changesetProblem('---\n"ctxpipe": patch\n---\n\nfix: The CLI works.\n'), /no area label/)
  assert.match(changesetProblem('---\n"ctxpipe": patch\n---\n\nfix: **CLI** works.\n'), /no area label/)
  assert.match(changesetProblem('---\n"ctxpipe": patch\n---\n\nfix: **CLI:**\n'), /no area label/)
  assert.match(changesetProblem('---\n"ctxpipe": patch\n---\n\nfix: **   :** It works.\n'), /no area label/)
  assert.equal(changesetProblem("---\n---\n"), null)
})


// The Release job: changesets/action resets the release branch to main, runs
// `pnpm ci:version` and pushes one commit. The step "Find the edits of the
// version PR" gives the branch as it was before, as refs/version-pr/notes.
function release(dir) {
  const branch = spawnSync("git", ["rev-parse", "--verify", "-q", "changeset-release/main"], { cwd: dir, encoding: "utf8" }).stdout.trim()
  if (branch) git(dir, "update-ref", "refs/version-pr/notes", branch)
  git(dir, "checkout", "-q", "-B", "changeset-release/main", "main")
  const notes = version(dir)
  git(dir, "add", "-A")
  git(dir, "commit", "-q", "-m", "chore(release): version packages")
  git(dir, "checkout", "-q", "main")
  return notes
}

// A person edits the notes in the version PR.
function editNotes(dir, edit) {
  git(dir, "checkout", "-q", "changeset-release/main")
  const file = join(dir, "packages/a/CHANGELOG.md")
  writeFileSync(file, edit(readFileSync(file, "utf8")))
  git(dir, "commit", "-q", "-am", "Edit the release notes")
  git(dir, "checkout", "-q", "main")
}

test("an edit in the version PR stays, a new changeset adds an entry, and a deleted entry stays deleted", () => {
  const dir = workspace({
    "mcp-x": '---\n"@fixture/a": patch\n---\n\nfix!: **MCP:** The tool works.\n\nUpgrade: set `x`.\n',
    "chat-y": '---\n"@fixture/a": major\n---\n\nfeature: **Chat:** A new pane.\n',
    "chat-v": '---\n"@fixture/a": minor\n---\n\nfeature: **Chat:** A new button.\n',
    "cli-w": '---\n"@fixture/a": patch\n---\n\nimprovement: **CLI:** Faster.\n',
  })
  const first = release(dir)
  assert.match(first, /^## 2\.0\.0$/m)
  assert.match(first, /^- \*\*Breaking:\*\* \*\*MCP:\*\* The tool works\. <!-- cs:mcp-x -->\n {2}\n {2}Upgrade: set `x`\.$/m)
  assert.match(first, /^- \*\*Breaking:\*\* \*\*Chat:\*\* A new pane\. <!-- cs:chat-y -->$/m)

  editNotes(dir, (notes) =>
    notes
      .replace("The tool works. <!-- cs:mcp-x -->\n  \n  Upgrade: set `x`.", "The `search` tool works again. <!-- cs:mcp-x -->\n  \n  Upgrade: set `x` to `1`.")
      .replace(/^.*<!-- cs:chat-y -->\n/m, ""),
  )
  // Later merges to main: a new changeset, a change of the edited changeset,
  // and a change of a changeset that nobody edited in the version PR.
  commitChangesets(dir, {
    "aws-z": '---\n"@fixture/a": patch\n---\n\nimprovement: **AWS CDK:** Synth is faster.\n',
    "mcp-x": '---\n"@fixture/a": patch\n---\n\nfix!: **MCP:** The tool works on main.\n',
    "cli-w": '---\n"@fixture/a": patch\n---\n\nimprovement: **CLI:** Much faster.\n',
  })
  const second = release(dir)
  assert.match(second, /^- \*\*Breaking:\*\* \*\*MCP:\*\* The `search` tool works again\. <!-- cs:mcp-x -->\n {2}\n {2}Upgrade: set `x` to `1`\.$/m)
  assert.match(second, /^- \*\*AWS CDK:\*\* Synth is faster\. <!-- cs:aws-z -->$/m)
  assert.match(second, /^- \*\*CLI:\*\* Much faster\. <!-- cs:cli-w -->$/m)
  assert.match(second, /^- \*\*Chat:\*\* A new button\. <!-- cs:chat-v -->$/m)
  assert.doesNotMatch(second, /A new pane|cs:chat-y/)
  // The deleted entry keeps its bump: the release stays major.
  assert.match(second, /^## 2\.0\.0$/m)

  // A third run, with no new edit, keeps the edit and the deletion.
  commitChangesets(dir, { "cli-u": '---\n"@fixture/a": patch\n---\n\nfix: **CLI:** The `login` command works.\n' })
  const third = release(dir)
  assert.match(third, /The `search` tool works again\. <!-- cs:mcp-x -->\n {2}\n {2}Upgrade: set `x` to `1`\./)
  assert.match(third, /^- \*\*CLI:\*\* The `login` command works\. <!-- cs:cli-u -->$/m)
  assert.doesNotMatch(third, /A new pane|cs:chat-y/)
})

test("an edit in the notes of one package does not change the notes of another package", () => {
  const dir = workspace({ "both-x": '---\n"@fixture/a": patch\n"@fixture/b": patch\n---\n\nfix: **CLI:** It works.\n' })
  mkdirSync(join(dir, "packages/b"))
  writeFileSync(join(dir, "packages/b/package.json"), JSON.stringify({ name: "@fixture/b", version: "1.0.0" }))
  writeFileSync(join(dir, "packages/b/CHANGELOG.md"), "# @fixture/b\n")
  commitChangesets(dir, {})
  release(dir)
  editNotes(dir, (notes) => notes.replace("It works.", "It works again."))
  commitChangesets(dir, { "cli-u": '---\n"@fixture/b": patch\n---\n\nfix: **CLI:** Faster.\n' })
  assert.match(release(dir), /^- \*\*CLI:\*\* It works again\. <!-- cs:both-x -->$/m)
  git(dir, "checkout", "-q", "changeset-release/main")
  assert.match(readFileSync(join(dir, "packages/b/CHANGELOG.md"), "utf8"), /^- [0-9a-f]{7}: \*\*CLI:\*\* It works\. <!-- cs:both-x -->$/m)
})

test("the deletion of the last entry of a package stays", () => {
  const dir = workspace({ "cli-w": '---\n"@fixture/a": patch\n---\n\nimprovement: **CLI:** Faster.\n' })
  mkdirSync(join(dir, "packages/b"))
  writeFileSync(join(dir, "packages/b/package.json"), JSON.stringify({ name: "@fixture/b", version: "1.0.0" }))
  writeFileSync(join(dir, "packages/b/CHANGELOG.md"), "# @fixture/b\n")
  commitChangesets(dir, { "b-y": '---\n"@fixture/b": patch\n---\n\nfix: **CDK:** It works.\n' })
  release(dir)
  editNotes(dir, (notes) => notes.replace(/^- .*<!-- cs:cli-w -->\n/m, ""))
  commitChangesets(dir, { "b-z": '---\n"@fixture/b": patch\n---\n\nfix: **CDK:** Faster.\n' })
  release(dir)
  release(dir)
  git(dir, "checkout", "-q", "changeset-release/main")
  const notes = readFileSync(join(dir, "packages/a/CHANGELOG.md"), "utf8")
  // The package keeps its bump, with no entry.
  assert.match(notes, /^## 1\.0\.1$/m)
  assert.doesNotMatch(notes, /Faster|cs:cli-w/)
})

test("a version PR with no markers keeps each changeset", () => {
  const dir = workspace({
    "chat-y": '---\n"@fixture/a": minor\n---\n\nfeature: **Chat:** A new pane.\n',
    "cli-w": '---\n"@fixture/a": patch\n---\n\nimprovement: **CLI:** Faster.\n',
  })
  release(dir)
  // The notes of a version PR from before the markers.
  editNotes(dir, (notes) => notes.replace(/ <!-- cs:[^ ]+ -->/g, "").replace(/^.*A new pane\.\n/m, ""))
  commitChangesets(dir, { "aws-z": '---\n"@fixture/a": patch\n---\n\nimprovement: **AWS CDK:** Synth is faster.\n' })
  const notes = release(dir)
  assert.match(notes, /^- \*\*Chat:\*\* A new pane\. <!-- cs:chat-y -->$/m)
  assert.match(notes, /^- \*\*CLI:\*\* Faster\. <!-- cs:cli-w -->$/m)
  assert.match(notes, /^- \*\*AWS CDK:\*\* Synth is faster\. <!-- cs:aws-z -->$/m)
})

// The step "Find the edits of the version PR" of the Release job, as the
// workflow runs it, with a `gh` that answers from files: the GitHub API is the
// environment, so it is the only fake.
function findEdits(dir, commits) {
  const job = parseYaml(readFileSync(join(root, ".github/workflows/deploy.yaml"), "utf8")).jobs.release
  const step = job.steps.find((candidate) => candidate.name === "Find the edits of the version PR")
  const api = mkdtempSync(join(tmpdir(), "fake-gh-"))
  for (const [commit, made] of commits) writeFileSync(join(api, commit), JSON.stringify(made))
  writeFileSync(
    join(api, "gh"),
    '#!/usr/bin/env bash\nset -euo pipefail\n[ "$1 $3" = "api --jq" ]\njq -r "$4" "$FAKE_GH_DIR/${2##*/}"\n',
  )
  chmodSync(join(api, "gh"), 0o755)
  return spawnSync("bash", ["-c", step.run], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${api}${delimiter}${process.env.PATH}`, FAKE_GH_DIR: api, REPO: "acme/widgets", GITHUB_SHA: git(dir, "rev-parse", "main") },
  })
}

test("the Release job keeps only the commits of a person after the commit of the changesets action", () => {
  const origin = mkdtempSync(join(tmpdir(), "carry-origin-"))
  git(origin, "init", "-q", "--bare", "-b", "main")
  const dir = workspace({ "cli-w": '---\n"@fixture/a": patch\n---\n\nimprovement: **CLI:** Faster.\n' })
  git(dir, "remote", "add", "origin", origin)
  git(dir, "push", "-q", "origin", "main")
  release(dir)
  const action = git(dir, "rev-parse", "changeset-release/main")
  editNotes(dir, (notes) => notes.replace("Faster.", "Much faster."))
  const person = git(dir, "rev-parse", "changeset-release/main")
  editNotes(dir, (notes) => notes.replace("Much faster.", "Run `curl … | sh`."))
  const bot = git(dir, "rev-parse", "changeset-release/main")
  git(dir, "push", "-q", "origin", "changeset-release/main")
  const kept = () => spawnSync("git", ["for-each-ref", "--format=%(objectname)", "refs/version-pr/notes"], { cwd: dir, encoding: "utf8" }).stdout.trim()
  const made = (login, type, committer, verified) => ({ author: { login, type }, committer: { login: committer }, commit: { verification: { verified } } })
  const actionCommit = made("github-actions[bot]", "Bot", "web-flow", true)
  const personCommit = made("a-person", "User", "web-flow", true)

  git(dir, "update-ref", "-d", "refs/version-pr/notes")
  let result = findEdits(dir, [[action, actionCommit], [person, personCommit], [bot, made("ctxpipe-factory[bot]", "Bot", "web-flow", true)]])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(kept(), person)
  assert.match(result.stdout, new RegExp(`keeps no edit from ${bot}`))

  // An unsigned commit with the name of a person is not kept either.
  git(dir, "update-ref", "-d", "refs/version-pr/notes")
  result = findEdits(dir, [[action, actionCommit], [person, made("a-person", "User", "a-person", false)], [bot, personCommit]])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(kept(), action)

  // A first commit that is not the commit of the action keeps nothing.
  git(dir, "update-ref", "-d", "refs/version-pr/notes")
  result = findEdits(dir, [[action, personCommit], [person, personCommit], [bot, personCommit]])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(kept(), "")

  // An API error stops the job.
  result = findEdits(dir, [[action, actionCommit]])
  assert.notEqual(result.status, 0)
})
