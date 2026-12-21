// Keeps the edits of the version PR in the release notes (CTX-2220, ADR-020
// item 8).
//
// On each push to main, changesets/action resets the release branch to main
// and runs `pnpm ci:version` again, so the notes are written again from the
// changesets, and a hand edit of the version PR is lost. Thus `pnpm ci:version`
// runs this script last. For each packages/*/CHANGELOG.md, it merges three
// texts with `git merge-file`:
//
// - base: the notes that `changeset version` and the regroup step write on the
//   main commit that the version PR was made from (the merge base of HEAD and
//   the branch), in a temporary worktree.
// - edited: the notes on the head of the version PR. Only its unreleased
//   version counts: the published versions come from the new notes.
// - new: the notes that this run wrote.
//
// With no edit, edited is base, and the notes stay as this run wrote them. An
// edit or a deletion in the version PR stays, and a new changeset adds its
// entry. In a conflict, the edit wins, and the entries that only the new notes
// add stay next to it. The script changes no changeset.

import { execFileSync, spawnSync } from "node:child_process"
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Each Git error stops the script, and thus the release, so that the Release
// job does not push notes with no edits.
const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 })

// The text of a file at a commit, or null when the commit has no such regular
// file (for example a submodule entry that a writer of the version PR made),
// or when the file is larger than the limit.
function show(commit, path, limit = Infinity) {
  const [mode, type, object, size] = git(
    "ls-tree",
    "-l",
    commit,
    "--",
    path,
  ).split(/\s+/)
  return type === "blob" && /^1006[0-7]{2}$/.test(mode) && Number(size) <= limit
    ? git("cat-file", "blob", object)
    : null
}

// The notes up to the end of their newest version, and the published versions
// after it.
function split(notes) {
  const lines = notes.split("\n")
  const newest = lines.findIndex((line) => line.startsWith("## "))
  const next =
    newest === -1
      ? -1
      : lines.findIndex(
          (line, index) => index > newest && line.startsWith("## "),
        )
  const at = next === -1 ? lines.length : next
  return [lines.slice(0, at), lines.slice(at)]
}

// The commit that the notes show at the start of an entry: the commit that
// added its changeset. A later change of the changeset keeps it.
const commitOf = (line) =>
  /^- (?:\*\*Breaking:\*\* )?([0-9a-f]{7,40}): /.exec(line)?.[1]

// The lines of a part of the notes, split before each list entry and heading.
function partsOf(lines) {
  const parts = []
  for (const line of lines) {
    if (parts.length === 0 || line.startsWith("- ") || line.startsWith("#"))
      parts.push([line])
    else parts.at(-1).push(line)
  }
  return parts
}

// Adds each line to a list, one at a time: push(...lines) stops at the
// argument limit for a long list, and concat in a loop copies the list again.
function append(list, lines) {
  for (const line of lines) list.push(line)
}

// One conflict of the merge: the edit wins. From the new notes, it keeps only
// what they add: an entry with a commit that the base does not show (a new
// changeset), and a heading that the base does not have. Each addition goes
// after the entry that is before it in the new notes.
function resolve(edited, base, added) {
  const known = new Set(base.map(commitOf).filter(Boolean))
  const additions = new Map()
  let anchor = null
  for (const part of partsOf(added)) {
    const commit = commitOf(part[0])
    const isAddition = commit
      ? !known.has(commit)
      : part[0].startsWith("#") && !base.includes(part[0])
    if (isAddition) {
      if (!additions.has(anchor)) additions.set(anchor, [])
      append(additions.get(anchor), part)
    } else anchor = commit ?? anchor
  }
  const out = []
  append(out, additions.get(null) ?? [])
  additions.delete(null)
  for (const part of partsOf(edited)) {
    append(out, part)
    const commit = commitOf(part[0])
    if (additions.has(commit)) {
      append(out, additions.get(commit))
      additions.delete(commit)
    }
  }
  for (const rest of additions.values()) append(out, rest)
  return out
}

// The three-way merge of one CHANGELOG, with the conflicts resolved. The
// heading of the new version comes from the new notes, so that a new bump
// does not conflict with an edit. The conflict markers are longer than each
// run of marker letters at the start of a line in the notes.
function merge(dir, edited, base, added) {
  const heading = /^## .*$/m.exec(added)?.[0]
  const withHeading = (text) =>
    heading ? text.replace(/^## .*$/m, heading) : text
  const texts = {
    edited: withHeading(edited),
    base: withHeading(base),
    new: added,
  }
  let size = 8
  // A loop, not a regular expression: a long run of one letter exhausts the
  // stack of a regular expression with a back reference.
  for (const text of Object.values(texts))
    for (const line of text.split("\n")) {
      if (!"<|=>".includes(line[0] ?? "x")) continue
      let run = 1
      while (line[run] === line[0]) run++
      size = Math.max(size, run + 1)
    }
  for (const [name, text] of Object.entries(texts))
    writeFileSync(join(dir, name), text)
  const result = spawnSync(
    "git",
    [
      "merge-file",
      "-p",
      "--diff3",
      `--marker-size=${size}`,
      "-L",
      "edited",
      "-L",
      "base",
      "-L",
      "new",
      "edited",
      "base",
      "new",
    ],
    { cwd: dir, encoding: "utf8", maxBuffer: 1 << 28 },
  )
  // The exit code is the number of conflicts, or more than 127 for an error,
  // for example for notes that are not text. The writer of the version PR
  // controls the notes, so a failed merge keeps the new notes and does not
  // stop the release.
  if (result.status === null || result.status > 127) {
    console.log(
      `::warning::The notes of the version PR do not merge (${result.stderr.trim()}), so no edit is kept.`,
    )
    return added
  }
  if (result.status === 0) return result.stdout
  const [start, middle, divider, end] = ["<", "|", "=", ">"].map((letter) =>
    letter.repeat(size),
  )
  const lines = result.stdout.split("\n")
  const out = []
  for (let index = 0; index < lines.length; index++) {
    if (lines[index] !== `${start} edited`) {
      out.push(lines[index])
      continue
    }
    const sides = { edited: [], base: [], new: [] }
    let side = sides.edited
    for (index++; lines[index] !== `${end} new`; index++) {
      if (lines[index] === `${middle} base`) side = sides.base
      else if (lines[index] === divider) side = sides.new
      else side.push(lines[index])
    }
    append(out, resolve(sides.edited, sides.base, sides.new))
  }
  return out.join("\n")
}

const branch = "refs/heads/changeset-release/main"
const remote = "refs/remotes/origin/changeset-release/main"
// `git ls-remote --exit-code` exits with 2 when the branch is not there.
const listed = spawnSync(
  "git",
  ["ls-remote", "--exit-code", "origin", branch],
  { encoding: "utf8" },
)
if (listed.status === 2) {
  console.log("carry-edits: no version PR, so no edit to keep")
  process.exit(0)
}
if (listed.status !== 0)
  throw new Error(`git ls-remote failed: ${listed.stderr}`)
git("fetch", "-q", "--no-tags", "origin", `+${branch}:${remote}`)
if (
  spawnSync("git", ["merge-base", "--is-ancestor", remote, "HEAD"]).status === 0
) {
  console.log("carry-edits: main has the version PR, so no edit to keep")
  process.exit(0)
}
// The base runs the release scripts of its commit. The changesets action
// makes the version PR on a commit of main, and each commit in the
// first-parent history of main is a reviewed merge. Another commit, for
// example of a branch that a merge kept, could hold code that nobody
// reviewed, so the script keeps no edit then.
// A branch with no history in common with main has no base: exit code 1.
const found = spawnSync("git", ["merge-base", "HEAD", remote], {
  encoding: "utf8",
})
if (found.status === 1) {
  console.log(
    "::warning::The version PR has no history in common with main, so no edit is kept.",
  )
  process.exit(0)
}
if (found.status !== 0)
  throw new Error(`git merge-base failed: ${found.stderr}`)
const base = found.stdout.trim()
if (!git("rev-list", "--first-parent", "HEAD").split("\n").includes(base)) {
  console.log(
    `::warning::The version PR is not made from a commit of main (${base}), so no edit is kept.`,
  )
  process.exit(0)
}

const files = readdirSync("packages")
  .map((dir) => join("packages", dir, "CHANGELOG.md"))
  .filter((file) => existsSync(file))
const temp = mkdtempSync(join(tmpdir(), "version-pr-"))
const worktree = join(temp, "worktree")
git("worktree", "add", "-q", "--detach", worktree, base)
try {
  // The notes of the base, as `pnpm ci:version` writes them there, with no
  // format step: the format step of this run changes the same lines in the
  // new notes and in the version PR, so the merge keeps it. The writer of the
  // version PR chooses the base, so a base that does not render keeps no edit
  // and does not stop the release.
  let rendered = true
  try {
    const config = join(worktree, ".changeset/config.json")
    writeFileSync(
      config,
      JSON.stringify({
        ...JSON.parse(readFileSync(config, "utf8")),
        format: false,
      }),
    )
    execFileSync("changeset", ["version"], {
      cwd: worktree,
      stdio: ["ignore", "ignore", "inherit"],
    })
    execFileSync(process.execPath, ["scripts/release/changelog.mjs"], {
      cwd: worktree,
      stdio: "inherit",
    })
  } catch (error) {
    console.log(
      `::warning::The notes of the version PR base ${base} do not render (${error.message}), so no edit is kept.`,
    )
    rendered = false
  }
  for (const file of rendered ? files : []) {
    const baseNotes = existsSync(join(worktree, file))
      ? readFileSync(join(worktree, file), "utf8")
      : ""
    // A writer of the version PR controls these notes. The limit is far above
    // real notes, and keeps large notes from stopping the release.
    const editedNotes = show(remote, file, 1 << 20)
    // A package that the base or this run does not bump has no unreleased
    // version: the renders of this job decide it, and the version PR must show
    // the version of the base.
    const published = (show("HEAD", file) ?? "").split("\n")
    const newest = /^## .*$/m.exec(baseNotes)?.[0]
    const current = /^## .*$/m.exec(readFileSync(file, "utf8"))?.[0]
    if (
      !newest ||
      !current ||
      published.includes(newest) ||
      published.includes(current)
    )
      continue
    if (/^## .*$/m.exec(editedNotes ?? "")?.[0] !== newest) continue
    // Only the unreleased version of the version PR counts.
    const edited = [...split(editedNotes)[0], ...split(baseNotes)[1]].join("\n")
    if (edited === baseNotes) continue
    console.log(`carry-edits: ${file} keeps the edits of the version PR`)
    writeFileSync(
      file,
      merge(temp, edited, baseNotes, readFileSync(file, "utf8")),
    )
  }
} finally {
  git("worktree", "remove", "--force", worktree)
  rmSync(temp, { recursive: true, force: true })
}
