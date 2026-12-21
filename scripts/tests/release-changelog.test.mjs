import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import { regroup } from "../release/changelog.mjs"
import { changesetProblem } from "../release/check-changeset-kinds.mjs"

const root = fileURLToPath(new URL("../..", import.meta.url))

// A workspace with one package and the repo's changeset config, release
// scripts and `ci:version` script.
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
  writeChangesets(dir, changesets)
  return dir
}

function writeChangesets(dir, changesets) {
  for (const [id, text] of Object.entries(changesets)) writeFileSync(join(dir, `.changeset/${id}.md`), text)
}

// Runs the real `pnpm ci:version` script of the repo in the workspace.
function version(dir) {
  const result = spawnSync("sh", ["-c", JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts["ci:version"]], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${join(root, "node_modules/.bin")}${delimiter}${process.env.PATH}` },
  })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  return readFileSync(join(dir, "packages/a/CHANGELOG.md"), "utf8")
}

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
  assert.equal(changesetProblem("---\n---\n"), null)
})

function git(dir, ...args) {
  const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

// A git repository with an `origin`, as the checkout of the Release job.
function repository(changesets) {
  const origin = mkdtempSync(join(tmpdir(), "carry-origin-"))
  git(origin, "init", "--bare", "-b", "main")
  const dir = workspace(changesets)
  git(dir, "init", "-b", "main")
  git(dir, "config", "user.email", "test@example.com")
  git(dir, "config", "user.name", "test")
  git(dir, "remote", "add", "origin", origin)
  commit(dir, "changesets")
  return dir
}

function commit(dir, message) {
  git(dir, "add", "-A")
  git(dir, "commit", "-m", message)
  git(dir, "push", "origin", "HEAD")
}

// The Release job: changesets/action resets the release branch to main, runs
// `pnpm ci:version`, and force-pushes one commit. The notes have no commits,
// so that the test does not depend on them.
function release(dir) {
  git(dir, "checkout", "-B", "changeset-release/main", "main")
  version(dir)
  git(dir, "add", "-A")
  git(dir, "commit", "-m", "chore(release): version packages")
  git(dir, "push", "-f", "origin", "changeset-release/main")
  const notes = readFileSync(join(dir, "packages/a/CHANGELOG.md"), "utf8")
  git(dir, "checkout", "main")
  return notes.replace(/^- (\*\*Breaking:\*\* )?[0-9a-f]{7}: /gm, "- $1")
}

// A person edits the notes in the version PR.
function editNotes(dir, edit) {
  git(dir, "checkout", "changeset-release/main")
  const file = join(dir, "packages/a/CHANGELOG.md")
  writeFileSync(file, edit(readFileSync(file, "utf8")))
  git(dir, "commit", "-am", "Edit the release notes")
  git(dir, "push", "origin", "changeset-release/main")
  git(dir, "checkout", "main")
}

test("an edit in the version PR stays, a new changeset adds an entry, and a deleted entry stays deleted", () => {
  const dir = repository({
    "mcp-x": '---\n"@fixture/a": patch\n---\n\nfix!: **MCP:** The tool works.\n\nUpgrade: set `x`.\n',
    "chat-y": '---\n"@fixture/a": minor\n---\n\nfeature: **Chat:** A new pane.\n',
    "chat-v": '---\n"@fixture/a": minor\n---\n\nfeature: **Chat:** A new button.\n',
    "cli-w": '---\n"@fixture/a": patch\n---\n\nimprovement: **CLI:** Faster.\n',
  })
  const first = release(dir)
  assert.match(first, /^- \*\*Breaking:\*\* \*\*MCP:\*\* The tool works\. <!-- cs:mcp-x -->\n {2}\n {2}Upgrade: set `x`\.$/m)
  assert.match(first, /^- \*\*Chat:\*\* A new pane\. <!-- cs:chat-y -->$/m)

  editNotes(dir, (notes) =>
    notes
      .replace("The tool works. <!-- cs:mcp-x -->\n  \n  Upgrade: set `x`.", "The `search` tool works again. <!-- cs:mcp-x -->\n  \n  Upgrade: set `x` to `1`.")
      .replace(/^.*<!-- cs:chat-y -->\n/m, ""),
  )
  // Later merges to main: a new changeset, a change of the edited changeset,
  // and a change of a changeset that nobody edited in the version PR.
  writeChangesets(dir, {
    "aws-z": '---\n"@fixture/a": patch\n---\n\nimprovement: **AWS CDK:** Synth is faster.\n',
    "mcp-x": '---\n"@fixture/a": patch\n---\n\nfix!: **MCP:** The tool works on main.\n',
    "cli-w": '---\n"@fixture/a": patch\n---\n\nimprovement: **CLI:** Much faster.\n',
  })
  commit(dir, "more changesets")
  const second = release(dir)
  assert.match(second, /^- \*\*Breaking:\*\* \*\*MCP:\*\* The `search` tool works again\. <!-- cs:mcp-x -->\n {2}\n {2}Upgrade: set `x` to `1`\.$/m)
  assert.match(second, /^- \*\*AWS CDK:\*\* Synth is faster\. <!-- cs:aws-z -->$/m)
  assert.match(second, /^- \*\*CLI:\*\* Much faster\. <!-- cs:cli-w -->$/m)
  assert.match(second, /^- \*\*Chat:\*\* A new button\. <!-- cs:chat-v -->$/m)
  assert.doesNotMatch(second, /A new pane|cs:chat-y/)
  // The changesets on main stay as they are.
  assert.match(readFileSync(join(dir, ".changeset/mcp-x.md"), "utf8"), /The tool works on main\./)

  // A third run, with no new edit, keeps the edit and the deletion.
  writeChangesets(dir, { "cli-u": '---\n"@fixture/a": patch\n---\n\nfix: **CLI:** The `login` command works.\n' })
  commit(dir, "one more changeset")
  const third = release(dir)
  assert.match(third, /The `search` tool works again\. <!-- cs:mcp-x -->\n {2}\n {2}Upgrade: set `x` to `1`\./)
  assert.match(third, /^- \*\*CLI:\*\* The `login` command works\. <!-- cs:cli-u -->$/m)
  assert.doesNotMatch(third, /A new pane|cs:chat-y/)
})

test("a version PR with no markers keeps each changeset", () => {
  const dir = repository({
    "chat-y": '---\n"@fixture/a": minor\n---\n\nfeature: **Chat:** A new pane.\n',
    "cli-w": '---\n"@fixture/a": patch\n---\n\nimprovement: **CLI:** Faster.\n',
  })
  release(dir)
  // The notes of a version PR from before the markers.
  editNotes(dir, (notes) => notes.replace(/ <!-- cs:[^ ]+ -->/g, "").replace(/^.*A new pane\.\n/m, ""))
  writeChangesets(dir, { "aws-z": '---\n"@fixture/a": patch\n---\n\nimprovement: **AWS CDK:** Synth is faster.\n' })
  commit(dir, "more changesets")
  const notes = release(dir)
  assert.match(notes, /^- \*\*Chat:\*\* A new pane\. <!-- cs:chat-y -->$/m)
  assert.match(notes, /^- \*\*CLI:\*\* Faster\. <!-- cs:cli-w -->$/m)
  assert.match(notes, /^- \*\*AWS CDK:\*\* Synth is faster\. <!-- cs:aws-z -->$/m)
})
