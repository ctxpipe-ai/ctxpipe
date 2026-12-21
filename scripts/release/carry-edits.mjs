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
// - edited: the notes on the head of the version PR.
// - new: the notes that this run wrote.
//
// With no edit, edited is base, and the notes stay as this run wrote them. An
// edit or a deletion in the version PR stays, and a new changeset adds its
// entry. In a conflict, the edit wins, and the lines that only the new notes
// add (new entries) stay next to it. The script changes no changeset.

import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Each Git error stops the script, and thus the release, so that the Release
// job does not push notes with no edits.
const git = (args, options = {}) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28, ...options })

// The text of a file at a commit, or null when the commit has no such file.
function show(commit, path) {
  if (spawnSync("git", ["cat-file", "-e", `${commit}:${path}`]).status !== 0) return null
  return git(["show", `${commit}:${path}`])
}

// The commit that the notes show at the start of an entry: the commit that
// added its changeset. A later change of the changeset keeps it.
const commitOf = (line) => /^- (?:\*\*Breaking:\*\* )?([0-9a-f]{7,40}): /.exec(line)?.[1]

// One conflict of the merge: the edit wins. From the new notes, it keeps only
// what they add: an entry with a commit that the base does not show (a new
// changeset), or a heading or text that the base does not have. Those stay
// before or after the edit, as in the new notes.
function resolve(edited, base, added) {
  const known = new Set(base.map(commitOf).filter(Boolean))
  const parts = []
  for (const line of added) {
    if (parts.length === 0 || line.startsWith("- ") || line.startsWith("#")) parts.push([line])
    else parts.at(-1).push(line)
  }
  const before = []
  const after = []
  let seen = false
  for (const part of parts) {
    const commit = commitOf(part[0])
    const text = part.filter((line) => line.trim() !== "")
    const isNew = commit ? !known.has(commit) : text.length > 0 && text.every((line) => !base.includes(line))
    if (isNew) (seen ? after : before).push(...part)
    else seen = true
  }
  return [...before, ...edited, ...after]
}

// The three-way merge of one CHANGELOG, with the conflicts resolved. The
// heading of the new version comes from the new notes, so that a new bump
// does not conflict with an edit.
function merge(edited, base, added) {
  const heading = /^## .*$/m.exec(added)?.[0]
  const withHeading = (text) => (heading ? text.replace(/^## .*$/m, heading) : text)
  const dir = mkdtempSync(join(tmpdir(), "version-pr-merge-"))
  const texts = { edited: withHeading(edited), base: withHeading(base), new: added }
  const files = Object.entries(texts).map(([name, text]) => {
    writeFileSync(join(dir, name), text)
    return join(dir, name)
  })
  const result = spawnSync("git", ["merge-file", "-p", "--diff3", "-L", "edited", "-L", "base", "-L", "new", ...files], {
    encoding: "utf8",
    maxBuffer: 1 << 28,
  })
  // The exit code is the number of conflicts, or more than 127 for an error.
  if (result.status === null || result.status > 127) throw new Error(`git merge-file failed: ${result.stderr}`)
  const lines = result.stdout.split("\n")
  const out = []
  for (let index = 0; index < lines.length; index++) {
    if (!lines[index].startsWith("<<<<<<< edited")) {
      out.push(lines[index])
      continue
    }
    const parts = { edited: [], base: [], new: [] }
    let part = parts.edited
    for (index++; !lines[index].startsWith(">>>>>>> new"); index++) {
      if (lines[index].startsWith("||||||| base")) part = parts.base
      else if (lines[index] === "=======") part = parts.new
      else part.push(lines[index])
    }
    out.push(...resolve(parts.edited, parts.base, parts.new))
  }
  return out.join("\n")
}

const branch = "refs/heads/changeset-release/main"
const remote = "refs/remotes/origin/changeset-release/main"
// `git ls-remote --exit-code` exits with 2 when the branch is not there.
const listed = spawnSync("git", ["ls-remote", "--exit-code", "origin", branch], { encoding: "utf8" })
if (listed.status === 2) {
  console.log("carry-edits: no version PR, so no edit to keep")
  process.exit(0)
}
if (listed.status !== 0) throw new Error(`git ls-remote failed: ${listed.stderr}`)
git(["fetch", "-q", "--no-tags", "origin", `+${branch}:${remote}`])
if (spawnSync("git", ["merge-base", "--is-ancestor", remote, "HEAD"]).status === 0) {
  console.log("carry-edits: main has the version PR, so no edit to keep")
  process.exit(0)
}

const files = readdirSync("packages")
  .map((dir) => join("packages", dir, "CHANGELOG.md"))
  .filter((file) => existsSync(file))
const edited = new Map(files.map((file) => [file, show(remote, file)]))

// The notes of the main commit of the version PR, as `pnpm ci:version` writes
// them there, with no format step: the format step of this run changes the
// same lines in the new notes and in the version PR, so the merge keeps it.
const base = new Map()
const worktree = mkdtempSync(join(tmpdir(), "version-pr-base-"))
git(["worktree", "add", "-q", "--detach", worktree, git(["merge-base", "HEAD", remote]).trim()])
try {
  const config = join(worktree, ".changeset/config.json")
  writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), format: false }))
  execFileSync("changeset", ["version"], { cwd: worktree, stdio: ["ignore", "ignore", "inherit"] })
  execFileSync(process.execPath, ["scripts/release/changelog.mjs"], { cwd: worktree, stdio: "inherit" })
  for (const file of files) base.set(file, existsSync(join(worktree, file)) ? readFileSync(join(worktree, file), "utf8") : "")
} finally {
  git(["worktree", "remove", "--force", worktree])
}

for (const file of files) {
  const text = edited.get(file)
  if (text === null || text === base.get(file)) continue
  console.log(`carry-edits: ${file} keeps the edits of the version PR`)
  writeFileSync(file, merge(text, base.get(file), readFileSync(file, "utf8")))
}
