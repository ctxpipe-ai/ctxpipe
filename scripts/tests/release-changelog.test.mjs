import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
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
  // The changelog module imports the default changelog of Changesets. Link
  // only that package, so that no command in the workspace can change the
  // node_modules of the repo.
  mkdirSync(join(dir, "node_modules/@changesets"), { recursive: true })
  symlinkSync(realpathSync(join(root, "node_modules/@changesets/cli")), join(dir, "node_modules/@changesets/cli"))
  writeFileSync(join(dir, ".gitignore"), "node_modules\n")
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
  assert.match(changesetProblem('---\n"ctxpipe": patch\n---\n\nfix: **CLI:** It works. <!-- cs:other -->\n'), /marker/)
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
      .replace("The tool works. <!-- cs:mcp-x -->\n  \n  Upgrade: set `x`.", "The `search` tool works again. <!-- cs:mcp-x -->\n\n  Upgrade: set `x` to `1`.")
      .replace(/^.*<!-- cs:chat-y -->\n/m, ""),
  )
  // The editor removed the spaces of the blank line in the entry.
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

test("an edit saved with CRLF line ends, or with spaces after a marker, stays", () => {
  const dir = workspace({
    "cli-w": '---\n"@fixture/a": patch\n---\n\nimprovement: **CLI:** Faster.\n',
    "cli-u": '---\n"@fixture/a": patch\n---\n\nfix: **CLI:** It works.\n',
  })
  release(dir)
  editNotes(dir, (notes) =>
    notes.replace("Faster.", "Much faster.").replace("<!-- cs:cli-u -->", "<!-- cs:cli-u -->  ").replace(/\n/g, "\r\n"),
  )
  const notes = release(dir)
  assert.match(notes, /^- \*\*CLI:\*\* Much faster\. <!-- cs:cli-w -->$/m)
  assert.match(notes, /^- \*\*CLI:\*\* It works\. <!-- cs:cli-u -->$/m)
})

test("the deletion of each entry of a release stays", () => {
  const dir = workspace({ "cli-w": '---\n"@fixture/a": patch\n---\n\nimprovement: **CLI:** Faster.\n' })
  release(dir)
  editNotes(dir, (notes) => notes.replace(/^- .*<!-- cs:cli-w -->\n/m, ""))
  release(dir)
  release(dir)
  git(dir, "checkout", "-q", "changeset-release/main")
  const notes = readFileSync(join(dir, "packages/a/CHANGELOG.md"), "utf8")
  assert.match(notes, /^## 1\.0\.1$/m)
  assert.doesNotMatch(notes, /Faster|cs:cli-w/)
})

// A step of the Release job, as the workflow runs it, with a `gh` that answers
// from files: the GitHub API is the environment, so it is the only fake.
// `gh api [--paginate] <path> --jq <expr>` prints the file of that path (each
// `/`, `?`, `&` and `=` becomes `_`) through jq, or fails when there is no such
// file.
function runStep(dir, name, answers, env = {}) {
  const job = parseYaml(readFileSync(join(root, ".github/workflows/deploy.yaml"), "utf8")).jobs.release
  const step = job.steps.find((candidate) => candidate.name === name)
  const api = mkdtempSync(join(tmpdir(), "fake-gh-"))
  for (const [path, answer] of Object.entries(answers)) writeFileSync(join(api, path.replace(/[/?&=]/g, "_")), JSON.stringify(answer))
  writeFileSync(
    join(api, "gh"),
    `#!/usr/bin/env bash
set -euo pipefail
[ "$1" = api ] && shift
[ "$1" = --paginate ] && shift
[ "$2" = --jq ]
jq -r "$3" "$FAKE_GH_DIR/$(printf '%s' "$1" | tr '/?&=' '____')"
`,
  )
  chmodSync(join(api, "gh"), 0o755)
  return spawnSync("bash", ["-c", step.run], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${api}${delimiter}${process.env.PATH}`, FAKE_GH_DIR: api, REPO: "acme/widgets", GITHUB_SHA: git(dir, "rev-parse", "main"), ...env },
  })
}

// The step "Find the edits of the version PR", with the branch head at the
// head of the newest push, unless the test gives one, and the kept commit.
function findEdits(dir, answers, head) {
  const branch = head ?? Object.entries(answers).find(([path]) => path.includes("/activity?"))?.[1][0]?.after
  if (branch) git(dir, "push", "-q", "-f", "origin", `${branch}:refs/heads/changeset-release/main`)
  git(dir, "update-ref", "-d", "refs/version-pr/notes")
  const result = runStep(dir, "Find the edits of the version PR", answers)
  const kept = spawnSync("git", ["for-each-ref", "--format=%(objectname)", "refs/version-pr/notes"], { cwd: dir, encoding: "utf8" }).stdout.trim()
  return { ...result, kept }
}

function repositoryWithOrigin(changesets) {
  const origin = mkdtempSync(join(tmpdir(), "carry-origin-"))
  git(origin, "init", "-q", "--bare", "-b", "main")
  const dir = workspace(changesets)
  git(dir, "remote", "add", "origin", origin)
  git(dir, "push", "-q", "origin", "main")
  return dir
}

test("the Release job records its version commit only when the commit is its own", () => {
  const dir = repositoryWithOrigin({ "cli-w": '---\n"@fixture/a": patch\n---\n\nimprovement: **CLI:** Faster.\n' })
  release(dir)
  git(dir, "push", "-q", "origin", "changeset-release/main")
  // The checkout of the job: main, with the files that `pnpm ci:version` wrote.
  git(dir, "checkout", "-q", "--detach", "changeset-release/main")
  git(dir, "reset", "-q", "--soft", "main")
  git(dir, "reset", "-q")
  const output = join(mkdtempSync(join(tmpdir(), "output-")), "out")
  let result = runStep(dir, "Commit of the version PR", {}, { GITHUB_OUTPUT: output })
  assert.equal(result.status, 0, result.stderr)
  assert.match(readFileSync(output, "utf8"), /^recorded=true$/m)

  // Another commit on the branch is not recorded.
  writeFileSync(output, "")
  writeFileSync(join(dir, "packages/a/CHANGELOG.md"), "# @fixture/a\n\nOther notes.\n")
  result = runStep(dir, "Commit of the version PR", {}, { GITHUB_OUTPUT: output })
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(readFileSync(output, "utf8"), /recorded/)
})

test("the Release job keeps only the pushes of a release editor after the recorded version commit", () => {
  const dir = repositoryWithOrigin({ "cli-w": '---\n"@fixture/a": patch\n---\n\nimprovement: **CLI:** Faster.\n' })
  const main = git(dir, "rev-parse", "main")
  release(dir)
  const action = git(dir, "rev-parse", "changeset-release/main")
  editNotes(dir, (notes) => notes.replace("Faster.", "Much faster."))
  const person = git(dir, "rev-parse", "changeset-release/main")
  editNotes(dir, (notes) => notes.replace("Much faster.", "Run `curl … | sh`."))
  const bot = git(dir, "rev-parse", "changeset-release/main")

  const push = (activity_type, before, after, login, type) => ({ activity_type, before, after, actor: { login, type } })
  const activity = "repos/acme/widgets/activity?ref=refs/heads/changeset-release/main&per_page=100"
  const runs = "repos/acme/widgets/actions/workflows/deploy.yaml/runs?branch=main&event=push&per_page=20"
  const roles = { "repos/acme/widgets/collaborators/an-admin/permission": { role_name: "admin" }, "repos/acme/widgets/collaborators/a-writer/permission": { role_name: "write" } }
  // The activity API gives the newest push first, the runs API the newest run
  // first. Each record is [run, the commit of the run, the version commit].
  const answers = (pushes, records = [[1, main, action]]) => ({
    [activity]: pushes.toReversed(),
    [runs]: { workflow_runs: [{ id: 999, head_sha: main }, ...records.toReversed().map(([id, head_sha]) => ({ id, head_sha }))] },
    "repos/acme/widgets/actions/runs/999/artifacts": { artifacts: [] },
    ...Object.fromEntries(records.map(([id, , sha]) => [`repos/acme/widgets/actions/runs/${id}/artifacts`, { artifacts: [{ name: "logs", created_at: "2026-12-21T01:00:00Z" }, { name: `version-commit-${sha}`, created_at: "2026-12-21T01:00:00Z" }] }])),
    ...roles,
  })
  const actionPush = push("force_push", main, action, "github-actions[bot]", "Bot")

  // A push of an admin is kept. The push of a bot after it is not.
  let result = findEdits(dir, answers([actionPush, push("push", action, person, "an-admin", "User"), push("push", person, bot, "ctxpipe-factory[bot]", "Bot")]))
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.kept, person)
  assert.match(result.stdout, new RegExp(`keeps no edit from ${bot}`))

  // A user with the write role is not a release editor.
  result = findEdits(dir, answers([actionPush, push("push", action, bot, "a-writer", "User")]))
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.kept, action)

  // A force push, or a push that does not start at the kept commit, ends the kept pushes.
  result = findEdits(dir, answers([actionPush, push("force_push", action, person, "an-admin", "User")]))
  assert.equal(result.kept, action)
  result = findEdits(dir, answers([actionPush, push("push", main, person, "an-admin", "User")]))
  assert.equal(result.kept, action)

  // A record of a run whose commit is not on main, for example of a tag named
  // main, keeps nothing.
  result = findEdits(dir, answers([actionPush], [[1, bot, action]]))
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.kept, "")
  assert.match(result.stdout, /recorded a version commit/)

  // A commit that the action did not push keeps nothing.
  result = findEdits(dir, answers([push("force_push", main, action, "a-writer", "User")]))
  assert.equal(result.kept, "")
  assert.match(result.stdout, /no push of/)

  // A push with a merge ends the kept pushes.
  git(dir, "checkout", "-q", "-b", "side", action)
  git(dir, "commit", "-q", "--allow-empty", "-m", "side")
  git(dir, "checkout", "-q", "changeset-release/main")
  git(dir, "merge", "-q", "--no-ff", "-m", "merge", "side")
  const merge = git(dir, "rev-parse", "HEAD")
  git(dir, "reset", "-q", "--hard", bot)
  git(dir, "checkout", "-q", "main")
  result = findEdits(dir, answers([actionPush, push("push", action, merge, "an-admin", "User")]))
  assert.equal(result.kept, action)

  // An activity that does not show the head yet stops the job.
  result = findEdits(dir, answers([actionPush, push("push", action, person, "an-admin", "User")]), bot)
  assert.notEqual(result.status, 0)
  assert.equal(result.kept, "")
  assert.match(result.stdout, /does not show its head/)

  // The newest record starts the kept pushes: an older recorded commit that
  // another writer pushes back as the bot ends them.
  commitChangesets(dir, { "cli-u": '---\n"@fixture/a": patch\n---\n\nfix: **CLI:** Faster again.\n' })
  const newerMain = git(dir, "rev-parse", "main")
  release(dir)
  const newer = git(dir, "rev-parse", "changeset-release/main")
  const records = [[1, main, action], [2, newerMain, newer]]
  result = findEdits(
    dir,
    answers([actionPush, push("push", action, person, "an-admin", "User"), push("force_push", person, newer, "github-actions[bot]", "Bot"), push("force_push", newer, action, "github-actions[bot]", "Bot")], records),
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.kept, newer)

  // A rerun uses the record of an earlier attempt of the same run.
  result = findEdits(dir, {
    ...answers([push("force_push", person, newer, "github-actions[bot]", "Bot"), push("push", newer, bot, "an-admin", "User")], [[1, main, action]]),
    // The second attempt recorded the newer commit.
    "repos/acme/widgets/actions/runs/999/artifacts": {
      artifacts: [
        { name: `version-commit-${action}`, created_at: "2026-12-21T01:00:00Z" },
        { name: `version-commit-${newer}`, created_at: "2026-12-21T02:00:00Z" },
      ],
    },
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.kept, bot)

  // A version PR that main has released keeps nothing, and the job goes on.
  git(dir, "merge", "-q", "--ff-only", "changeset-release/main")
  result = findEdits(dir, answers([push("force_push", person, newer, "github-actions[bot]", "Bot")], records))
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.kept, "")
  assert.match(result.stdout, /is released/)
  git(dir, "reset", "-q", "--hard", newerMain)

  // An API error stops the job.
  result = findEdits(dir, { [activity]: [actionPush] })
  assert.notEqual(result.status, 0)
  assert.equal(result.kept, "")
})
