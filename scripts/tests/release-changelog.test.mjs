import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import { regroup } from "../release/changelog.mjs"
import { changesetProblem } from "../release/check-changeset-kinds.mjs"

const root = fileURLToPath(new URL("../..", import.meta.url))

// A git repository with one package and the repo's changeset config, release
// scripts and `ci:version` script, with the changesets committed on main and
// pushed to an `origin`, as the checkout of the Release job.
function workspace(changesets, changelog = "# @fixture/a\n") {
  const dir = mkdtempSync(join(tmpdir(), "changelog-kinds-"))
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "fixture", private: true }),
  )
  writeFileSync(join(dir, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n")
  mkdirSync(join(dir, "packages/a"), { recursive: true })
  writeFileSync(
    join(dir, "packages/a/package.json"),
    JSON.stringify({ name: "@fixture/a", version: "1.0.0" }),
  )
  writeFileSync(join(dir, "packages/a/CHANGELOG.md"), changelog)
  mkdirSync(join(dir, ".changeset"))
  const config = JSON.parse(
    readFileSync(join(root, ".changeset/config.json"), "utf8"),
  )
  writeFileSync(
    join(dir, ".changeset/config.json"),
    JSON.stringify({ ...config, ignore: [] }),
  )
  cpSync(join(root, "scripts/release"), join(dir, "scripts/release"), {
    recursive: true,
  })
  const origin = mkdtempSync(join(tmpdir(), "changelog-origin-"))
  git(origin, "init", "-q", "--bare", "-b", "main")
  git(dir, "init", "-q", "-b", "main")
  git(dir, "config", "user.email", "test@example.com")
  git(dir, "config", "user.name", "test")
  git(dir, "remote", "add", "origin", origin)
  commitChangesets(dir, changesets)
  return dir
}

function git(dir, ...args) {
  const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

function commitChangesets(dir, changesets) {
  for (const [id, text] of Object.entries(changesets))
    writeFileSync(join(dir, `.changeset/${id}.md`), text)
  git(dir, "add", "-A")
  git(dir, "commit", "-q", "-m", "changesets")
  git(dir, "push", "-q", "origin", "main")
}

// The notes with no commit in the entries of the newest version, so that a
// test does not depend on the commits.
const withoutCommits = (notes) =>
  notes.replace(/^## [^]*?(?=^## |$(?![^]))/m, (section) =>
    section.replace(/^- (\*\*Breaking:\*\* )?[0-9a-f]{7}: /gm, "- $1"),
  )

// Runs a script of the repo in the workspace, with the bins of the repo.
function run(dir, script) {
  const result = spawnSync("sh", ["-c", script], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${join(root, "node_modules/.bin")}${delimiter}${process.env.PATH}`,
    },
  })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  return withoutCommits(
    readFileSync(join(dir, "packages/a/CHANGELOG.md"), "utf8"),
  )
}

// The real `pnpm ci:version` script of the repo.
const version = (dir) =>
  run(
    dir,
    JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts[
      "ci:version"
    ],
  )

function changelogAfterVersion(changesets, changelog) {
  return version(workspace(changesets, changelog))
}

test("changeset version writes the entries of a version in groups by kind, breaking first", () => {
  const changelog = changelogAfterVersion({
    "add-x": '---\n"@fixture/a": minor\n---\n\nfeature: Add the `x` prop.\n',
    "fix-y":
      '---\n"@fixture/a": patch\n---\n\nfix: The `y` prop works again.\n',
    "drop-z":
      '---\n"@fixture/a": patch\n---\n\nimprovement!: Remove the `z` prop.\n\nUpgrade: use `x`.\n',
    "faster-w":
      '---\n"@fixture/a": patch\n---\n\nimprovement: Synth is faster.\n',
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
      "- Add the `x` prop.",
      "",
      "### Improvements",
      "",
      "- **Breaking:** Remove the `z` prop.",
      // The default changelog of Changesets indents a blank line too.
      "  ",
      "  Upgrade: use `x`.",
      "",
      "- Synth is faster.",
      "",
      "### Bug fixes",
      "",
      "- The `y` prop works again.",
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
    `# @fixture/a\n\n## 2.0.0\n\n### Bug fixes\n\n- **Breaking:** The default changes.\n\n### Other changes\n\n- Something old.\n\n${older}`,
  )
})

test("a release entry opens the version with no heading, and each group is sorted by its area label", () => {
  const older = "## 1.0.0\n\n### Major Changes\n\n- abc1234: First release.\n"
  const changelog = changelogAfterVersion(
    {
      highlights:
        '---\n"@fixture/a": major\n---\n\nrelease: **Version 2.** It is new.\n\n- **One.** A point.\n  - A sub point.\n',
      "chat-b":
        '---\n"@fixture/a": minor\n---\n\nfeature: **Chat:** Second chat change.\n',
      "mcp-x":
        '---\n"@fixture/a": minor\n---\n\nfeature!: **MCP:** Remove `x`.\n',
      "aws-y":
        '---\n"@fixture/a": minor\n---\n\nfeature: **AWS CDK:** Add `y`.\n',
      "chat-a":
        '---\n"@fixture/a": minor\n---\n\nfeature: **Chat:** A chat change.\n',
      "api-z":
        '---\n"@fixture/a": minor\n---\n\nfeature!: **API:** Remove `z`.\n',
    },
    `# @fixture/a\n\n${older}`,
  )
  assert.equal(
    changelog,
    [
      "# @fixture/a",
      "",
      "## 2.0.0",
      "",
      "**Version 2.** It is new.",
      "",
      "- **One.** A point.",
      "  - A sub point.",
      "",
      "### Features",
      "",
      "- **Breaking:** **API:** Remove `z`.",
      "- **Breaking:** **MCP:** Remove `x`.",
      "- **AWS CDK:** Add `y`.",
      "- **Chat:** A chat change.",
      "- **Chat:** Second chat change.",
      "",
      older,
    ].join("\n"),
  )
})

test("the guard accepts a release changeset", () => {
  assert.equal(
    changesetProblem('---\n"ctxpipe": major\n---\n\nrelease: **Version 2.**\n'),
    null,
  )
  assert.match(
    changesetProblem(
      '---\n"ctxpipe": major\n---\n\nrelease!: **Version 2.**\n',
    ),
    /no kind/,
  )
})

test("regroup keeps a published version of a package that the release does not bump", () => {
  const published =
    "# ctxpipe\n\n## 0.5.2\n\n### Patch Changes\n\n- abc1234: The CLI works.\n"
  assert.equal(regroup(published), published)
})

test("regroup keeps the commit of an entry and reads the tag after it", () => {
  assert.equal(
    regroup(
      "# a\n\n## 1.0.1\n\n### Patch Changes\n\n- abc1234: fix!: The default changes.\n- def5678: feature: Add `x`.\n",
    ),
    "# a\n\n## 1.0.1\n\n### Features\n\n- def5678: Add `x`.\n\n### Bug fixes\n\n- **Breaking:** abc1234: The default changes.\n",
  )
})

test("the guard rejects a changeset that names a package and has no kind", () => {
  assert.equal(changesetProblem("---\n---\n"), null)
  assert.equal(changesetProblem("---\n---\n\nAn internal note.\n"), null)
  assert.equal(
    changesetProblem('---\n"ctxpipe": patch\n---\n\nfix: **CLI:** It works.\n'),
    null,
  )
  assert.equal(
    changesetProblem(
      '---\n"ctxpipe": minor\n---\n\nfeature!: **CLI:** New flags.\n',
    ),
    null,
  )
  assert.match(
    changesetProblem('---\n"ctxpipe": patch\n---\n\nThe CLI works.\n'),
    /no kind/,
  )
  assert.match(
    changesetProblem('---\n"ctxpipe": patch\n---\n\nFix: The CLI works.\n'),
    /no kind/,
  )
  assert.match(
    changesetProblem('---\n"ctxpipe": patch\n---\n\nfix: \n'),
    /no kind/,
  )
  assert.match(
    changesetProblem('---\n"ctxpipe": patch\n---\n\n  fix: Indented.\n'),
    /no kind/,
  )
  assert.match(
    changesetProblem(
      '---\n"ctxpipe": patch\n---\n\n \nfix: After a space line.\n',
    ),
    /no kind/,
  )
  assert.equal(
    changesetProblem(
      '---\n"ctxpipe": patch\n---\nfix: **CLI:** No blank line.\n',
    ),
    null,
  )
  assert.match(
    changesetProblem('---\n"ctxpipe": patch\n---\n\n\nfix: Two blank lines.\n'),
    /no kind/,
  )
  assert.match(changesetProblem("no front matter\n"), /no front matter/)
})

test("the guard command fails for a file with no kind and passes for valid files", () => {
  const dir = mkdtempSync(join(tmpdir(), "changeset-guard-"))
  writeFileSync(
    join(dir, "good.md"),
    '---\n"ctxpipe": patch\n---\n\nfix: **CLI:** Works.\n',
  )
  writeFileSync(join(dir, "empty.md"), "---\n---\n")
  writeFileSync(join(dir, "bad.md"), '---\n"ctxpipe": patch\n---\n\nWorks.\n')
  const run = (...files) =>
    spawnSync(
      process.execPath,
      [
        join(root, "scripts/release/check-changeset-kinds.mjs"),
        ...files.map((f) => join(dir, f)),
      ],
      {
        encoding: "utf8",
      },
    )
  assert.equal(run("good.md", "empty.md").status, 0)
  const failed = run("good.md", "bad.md")
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /bad\.md names a package but has no kind/)
})

test("the guard rejects a changeset of a group with no area label", () => {
  assert.equal(
    changesetProblem(
      '---\n"ctxpipe": patch\n---\n\nfix: **CLI:** The `login` command works again.\n',
    ),
    null,
  )
  assert.equal(
    changesetProblem(
      '---\n"ctxpipe": major\n---\n\nfeature!: **AWS CDK:** Remove `x`.\n\nUpgrade: use `y`.\n',
    ),
    null,
  )
  assert.match(
    changesetProblem('---\n"ctxpipe": patch\n---\n\nfix: The CLI works.\n'),
    /no area label/,
  )
  assert.match(
    changesetProblem('---\n"ctxpipe": patch\n---\n\nfix: **CLI** works.\n'),
    /no area label/,
  )
  assert.match(
    changesetProblem('---\n"ctxpipe": patch\n---\n\nfix: **CLI:**\n'),
    /no area label/,
  )
  assert.match(
    changesetProblem('---\n"ctxpipe": patch\n---\n\nfix: **   :** It works.\n'),
    /no area label/,
  )
  // The announcement of a release has no area, and an empty changeset no kind.
  assert.equal(
    changesetProblem(
      '---\n"ctxpipe": major\n---\n\nrelease: **Version 2.** It is new.\n',
    ),
    null,
  )
  assert.equal(changesetProblem("---\n---\n"), null)
})

// The Release job: changesets/action resets the release branch to main, runs
// `pnpm ci:version` and force-pushes one commit.
function release(dir) {
  git(dir, "checkout", "-q", "-B", "changeset-release/main", "main")
  const notes = version(dir)
  git(dir, "add", "-A")
  git(dir, "commit", "-q", "-m", "chore(release): version packages")
  git(dir, "push", "-q", "-f", "origin", "changeset-release/main")
  git(dir, "checkout", "-q", "main")
  return notes
}

// A person edits the notes in the version PR.
function editNotes(dir, edit) {
  git(dir, "checkout", "-q", "changeset-release/main")
  const file = join(dir, "packages/a/CHANGELOG.md")
  writeFileSync(file, edit(readFileSync(file, "utf8")))
  git(dir, "commit", "-q", "-am", "Edit the release notes")
  git(dir, "push", "-q", "origin", "changeset-release/main")
  git(dir, "checkout", "-q", "main")
}

// The notes of main with only `changeset version` and the regroup step.
function plainNotes(dir) {
  const copy = mkdtempSync(join(tmpdir(), "changelog-plain-"))
  git(dir, "worktree", "add", "-q", "--detach", copy, "main")
  const notes = run(
    copy,
    "changeset version && node scripts/release/changelog.mjs",
  )
  git(dir, "worktree", "remove", "--force", copy)
  return notes
}

test("with no edit in the version PR, the notes are the plain notes of main", () => {
  const dir = workspace({
    "cli-w": '---\n"@fixture/a": patch\n---\n\nimprovement: **CLI:** Faster.\n',
  })
  release(dir)
  commitChangesets(dir, {
    "aws-z":
      '---\n"@fixture/a": minor\n---\n\nfeature: **AWS CDK:** A new prop.\n',
  })
  const notes = release(dir)
  assert.equal(notes, plainNotes(dir))
  assert.match(notes, /^## 1\.1\.0$/m)
})

test("an edit in the version PR stays, a new changeset adds its entry, and a deleted entry stays deleted", () => {
  const dir = workspace({
    "mcp-x":
      '---\n"@fixture/a": patch\n---\n\nfix!: **MCP:** The tool works.\n\nUpgrade: set `x`.\n',
    "chat-y":
      '---\n"@fixture/a": minor\n---\n\nfeature: **Chat:** A new pane.\n',
    "chat-v":
      '---\n"@fixture/a": minor\n---\n\nfeature: **Chat:** A new button.\n',
    "cli-w": '---\n"@fixture/a": patch\n---\n\nimprovement: **CLI:** Faster.\n',
  })
  release(dir)
  editNotes(dir, (notes) =>
    notes
      .replace(
        "The tool works.\n  \n  Upgrade: set `x`.",
        "The `search` tool works again.\n  \n  Upgrade: set `x` to `1`.",
      )
      .replace("**CLI:** Faster.", "**CLI:** Much faster.")
      .replace(/^- [0-9a-f]{7}: \*\*Chat:\*\* A new pane\.\n/m, ""),
  )
  // Later merges to main: a new entry right after the edited CLI entry, a new
  // entry in another group, and a change of the changeset of an edited entry.
  commitChangesets(dir, {
    "cli-z":
      '---\n"@fixture/a": patch\n---\n\nimprovement: **CLI:** Smaller.\n',
    "aws-u":
      '---\n"@fixture/a": patch\n---\n\nfix: **AWS CDK:** Synth works.\n',
    "mcp-x":
      '---\n"@fixture/a": patch\n---\n\nfix!: **MCP:** The tool works on main.\n',
  })
  const second = release(dir)
  assert.match(
    second,
    /^- \*\*Breaking:\*\* \*\*MCP:\*\* The `search` tool works again\.\n {2}\n {2}Upgrade: set `x` to `1`\.$/m,
  )
  assert.match(second, /^- \*\*CLI:\*\* Much faster\.$/m)
  assert.match(second, /^- \*\*CLI:\*\* Smaller\.$/m)
  assert.match(second, /^- \*\*AWS CDK:\*\* Synth works\.$/m)
  assert.match(second, /^- \*\*Chat:\*\* A new button\.$/m)
  assert.doesNotMatch(second, /A new pane|works on main/)

  // A third run, with no new edit and a new major bump, keeps the edits and
  // the deletion under the new version.
  commitChangesets(dir, {
    "cli-u":
      '---\n"@fixture/a": major\n---\n\nfix: **CLI:** The `login` command works.\n',
  })
  const third = release(dir)
  assert.match(third, /^## 2\.0\.0$/m)
  assert.doesNotMatch(third, /^## 1\.1\.0$/m)
  assert.match(
    third,
    /The `search` tool works again\.\n {2}\n {2}Upgrade: set `x` to `1`\./,
  )
  assert.match(third, /^- \*\*CLI:\*\* Much faster\.$/m)
  assert.match(
    third,
    /^- \*\*Breaking:\*\* \*\*CLI:\*\* The `login` command works\.$/m,
  )
  assert.doesNotMatch(third, /A new pane/)
})

test("a version PR that main has released keeps nothing", () => {
  const dir = workspace({
    "cli-w": '---\n"@fixture/a": patch\n---\n\nimprovement: **CLI:** Faster.\n',
  })
  release(dir)
  editNotes(dir, (notes) => notes.replace("Faster.", "Much faster."))
  git(dir, "merge", "-q", "--ff-only", "changeset-release/main")
  git(dir, "push", "-q", "origin", "main")
  commitChangesets(dir, {
    "cli-u": '---\n"@fixture/a": patch\n---\n\nfix: **CLI:** It works.\n',
  })
  const notes = release(dir)
  assert.equal(notes, plainNotes(dir))
})

test("an edit of a published version does not carry", () => {
  const dir = workspace(
    {
      "cli-w":
        '---\n"@fixture/a": patch\n---\n\nimprovement: **CLI:** Faster.\n',
    },
    "# @fixture/a\n\n## 1.0.0\n\n### Major Changes\n\n- abc1234: First release.\n",
  )
  release(dir)
  editNotes(dir, (notes) => notes.replace("First release.", "Changed history."))
  commitChangesets(dir, {
    "cli-u": '---\n"@fixture/a": patch\n---\n\nfix: **CLI:** It works.\n',
  })
  assert.equal(release(dir), plainNotes(dir))
})

test("a version PR on a commit that is not in the first-parent history of main runs no code of it", () => {
  const dir = workspace({
    "cli-w": '---\n"@fixture/a": patch\n---\n\nimprovement: **CLI:** Faster.\n',
  })
  release(dir)
  // A branch commit with a release script that nobody reviewed, which a merge
  // keeps in the history of main.
  git(dir, "checkout", "-q", "-b", "side", "main")
  const ran = join(mkdtempSync(join(tmpdir(), "side-")), "ran")
  writeFileSync(
    join(dir, "scripts/release/changelog.mjs"),
    `import { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(ran)}, "")\n`,
  )
  git(dir, "commit", "-q", "-am", "side")
  const side = git(dir, "rev-parse", "HEAD")
  git(dir, "checkout", "-q", "main")
  git(dir, "merge", "-q", "--no-ff", "-s", "ours", "-m", "merge", "side")
  git(dir, "push", "-q", "origin", "main")
  // A writer pushes a version PR on that commit.
  git(dir, "checkout", "-q", "-B", "changeset-release/main", side)
  writeFileSync(
    join(dir, "packages/a/CHANGELOG.md"),
    "# @fixture/a\n\nOther notes.\n",
  )
  git(dir, "commit", "-q", "-am", "notes")
  git(dir, "push", "-q", "-f", "origin", "changeset-release/main")
  git(dir, "checkout", "-q", "main")
  const notes = release(dir)
  assert.equal(notes, plainNotes(dir))
  assert.equal(existsSync(ran), false)
})

test("an edit of a package that the release does not bump does not carry", () => {
  const dir = workspace({
    "cli-w": '---\n"@fixture/a": patch\n---\n\nimprovement: **CLI:** Faster.\n',
  })
  mkdirSync(join(dir, "packages/b"))
  writeFileSync(
    join(dir, "packages/b/package.json"),
    JSON.stringify({ name: "@fixture/b", version: "1.0.0" }),
  )
  const published =
    "# @fixture/b\n\n## 1.0.0\n\n### Features\n\n- abc1234: **CDK:** First release.\n"
  writeFileSync(join(dir, "packages/b/CHANGELOG.md"), published)
  commitChangesets(dir, {})
  release(dir)
  git(dir, "checkout", "-q", "changeset-release/main")
  // A new heading does not make the published version an unreleased one.
  writeFileSync(
    join(dir, "packages/b/CHANGELOG.md"),
    published
      .replace("First release.", "Changed history.")
      .replace("## 1.0.0", "## 1.0.0 (x)"),
  )
  git(dir, "commit", "-q", "-am", "Edit a published version")
  git(dir, "push", "-q", "origin", "changeset-release/main")
  git(dir, "checkout", "-q", "main")
  commitChangesets(dir, {
    "cli-u": '---\n"@fixture/a": patch\n---\n\nfix: **CLI:** It works.\n',
  })
  release(dir)
  git(dir, "checkout", "-q", "changeset-release/main")
  assert.equal(
    readFileSync(join(dir, "packages/b/CHANGELOG.md"), "utf8"),
    published,
  )
  git(dir, "checkout", "-q", "main")
})

test("in a conflict, the edit wins, and a new entry keeps its place between edited entries", () => {
  const dir = workspace({
    highlights:
      '---\n"@fixture/a": major\n---\n\nrelease: **Version 2.** It is new.\n',
    "aaa-x": '---\n"@fixture/a": patch\n---\n\nfix: **AAA:** One.\n',
    "ccc-x": '---\n"@fixture/a": patch\n---\n\nfix: **CCC:** Three.\n',
  })
  release(dir)
  editNotes(dir, (notes) =>
    notes
      .replace(
        "**Version 2.** It is new.",
        "**Version 2.** It is new and fast.",
      )
      .replace("**AAA:** One.", "**AAA:** One, edited.")
      .replace(
        "**CCC:** Three.",
        "**CCC:** Three, edited.\n  <<<<<<< not a conflict",
      ),
  )
  commitChangesets(dir, {
    highlights:
      '---\n"@fixture/a": major\n---\n\nrelease: **Version 2.** It is new on main.\n',
    "bbb-x": '---\n"@fixture/a": patch\n---\n\nfix: **BBB:** Two.\n',
  })
  const notes = release(dir)
  assert.match(notes, /^\*\*Version 2\.\*\* It is new and fast\.$/m)
  assert.doesNotMatch(notes, /new on main/)
  assert.match(
    notes,
    /^- \*\*AAA:\*\* One, edited\.\n- \*\*BBB:\*\* Two\.\n- \*\*CCC:\*\* Three, edited\.\n {2}<<<<<<< not a conflict$/m,
  )
})

test("notes of the version PR that are not text do not stop the release", () => {
  const dir = workspace({
    "cli-w": '---\n"@fixture/a": patch\n---\n\nimprovement: **CLI:** Faster.\n',
  })
  release(dir)
  editNotes(dir, (notes) => notes.replace("Faster.", "Faster.\0"))
  commitChangesets(dir, {
    "cli-u": '---\n"@fixture/a": patch\n---\n\nfix: **CLI:** It works.\n',
  })
  assert.equal(release(dir), plainNotes(dir))
})

test("a long run of one marker letter in the notes of the version PR does not stop the release", () => {
  const dir = workspace({
    "cli-w": '---\n"@fixture/a": patch\n---\n\nimprovement: **CLI:** Faster.\n',
  })
  release(dir)
  editNotes(dir, (notes) =>
    notes.replace("Faster.", `Faster.\n${"<".repeat(10_000_000)}`),
  )
  commitChangesets(dir, {
    "cli-u": '---\n"@fixture/a": patch\n---\n\nfix: **CLI:** It works.\n',
  })
  const notes = release(dir)
  assert.match(notes, /It works\./)
  assert.ok(notes.includes(`\n${"<".repeat(10_000_000)}\n`))
})

test("notes of the version PR that are a submodule entry do not stop the release", () => {
  const dir = workspace({
    "cli-w": '---\n"@fixture/a": patch\n---\n\nimprovement: **CLI:** Faster.\n',
  })
  release(dir)
  git(dir, "checkout", "-q", "changeset-release/main")
  git(dir, "rm", "-q", "--cached", "packages/a/CHANGELOG.md")
  git(
    dir,
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${"1".repeat(40)},packages/a/CHANGELOG.md`,
  )
  git(dir, "commit", "-q", "-m", "A submodule entry")
  git(dir, "push", "-q", "origin", "changeset-release/main")
  git(dir, "checkout", "-q", "-f", "main")
  commitChangesets(dir, {
    "cli-u": '---\n"@fixture/a": patch\n---\n\nfix: **CLI:** It works.\n',
  })
  assert.equal(release(dir), plainNotes(dir))
})

test("a version PR with no history in common with main does not stop the release", () => {
  const dir = workspace({
    "cli-w": '---\n"@fixture/a": patch\n---\n\nimprovement: **CLI:** Faster.\n',
  })
  git(dir, "checkout", "-q", "--orphan", "changeset-release/main")
  writeFileSync(
    join(dir, "packages/a/CHANGELOG.md"),
    "# @fixture/a\n\nOther notes.\n",
  )
  git(dir, "commit", "-q", "-am", "unrelated")
  git(dir, "push", "-q", "-f", "origin", "changeset-release/main")
  git(dir, "checkout", "-q", "-f", "main")
  assert.equal(release(dir), plainNotes(dir))
})
