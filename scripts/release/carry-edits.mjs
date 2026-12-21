// Keeps the edits of the version PR in the release notes (CTX-2220, ADR-020
// item 8).
//
// On each push to main, changesets/action resets the release branch to main
// and runs `pnpm ci:version` again, so `changeset version` writes the notes
// again from the changesets. Each entry has the hidden marker of its changeset
// (changelog-marker.mjs). `pnpm ci:version` runs this script after
// `changeset version` and before the regroup step. It reads the notes of the
// version PR: the commit `refs/version-pr/notes`, which the step "Find the
// edits of the version PR" of the Release job writes. With no such commit, it
// changes nothing. For the new version of each packages/*/CHANGELOG.md:
//
// - When an entry of a changeset of the version PR differs from that
//   changeset (a person edited it), it writes the edited text, with the kind
//   tag of the changeset. Thus the edit wins over a later change of the
//   changeset on main.
// - When such an entry is not in the notes of the version PR (a person
//   deleted it), it removes the entry.
//
// The script changes only the notes, for one package at a time. The
// changesets, and thus the packages and the bumps of the release, stay as they
// are. A changeset with no entry yet (a new merge) gives a new entry.

import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"

import { parseChangeset, parseKind } from "./changelog.mjs"
import { marker, markerPattern } from "./changelog-marker.mjs"

// Each Git error stops the script, and thus the release, so that the Release
// job does not push notes with no edits.
const git = (args, input) => execFileSync("git", args, { input, maxBuffer: 1 << 30 })

// The text of each path at a commit, or null for a path that is not there.
// One `git cat-file` reads all of them.
function readAt(commit, paths) {
  const output = git(["cat-file", "--batch"], paths.map((path) => `${commit}:${path}\n`).join(""))
  const files = new Map()
  let at = 0
  for (const path of paths) {
    const end = output.indexOf("\n", at)
    const header = output.subarray(at, end).toString()
    if (header.endsWith(" missing")) {
      files.set(path, null)
      at = end + 1
      continue
    }
    const size = Number(header.split(" ")[2])
    files.set(path, output.subarray(end + 1, end + 1 + size).toString())
    at = end + 1 + size + 1
  }
  return files
}

// The changesets of a commit that name a package, by name.
function changesetsAt(commit) {
  const paths = git(["ls-tree", "--name-only", commit, ".changeset/"])
    .toString()
    .split("\n")
    .filter((path) => path.endsWith(".md") && path !== ".changeset/README.md")
  return new Map(
    [...readAt(commit, paths)]
      .map(([path, text]) => [basename(path, ".md"), parseChangeset(text)])
      .filter(([, changeset]) => changeset?.packages.length > 0),
  )
}

// A text with no space at the end of a line, and no blank line at its start
// or end, so that the notes and a changeset compare.
const normalize = (text) =>
  text
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim()

// The lines of the newest version of a CHANGELOG, and the line range of each
// list item of that version, with its indented lines. A blank line is part of
// an entry when an indented line follows it. The version is null when the
// earlier CHANGELOG has its heading too.
function newestVersion(notes, earlier) {
  const lines = notes.split("\n")
  const start = lines.findIndex((line) => line.startsWith("## "))
  if (start === -1 || earlier.split("\n").includes(lines[start])) return null
  const next = lines.findIndex((line, index) => index > start && line.startsWith("## "))
  const end = next === -1 ? lines.length : next
  const entries = []
  for (let index = start + 1; index < end; index++) {
    if (lines[index].startsWith("- ")) entries.push({ start: index, end: index + 1 })
    else if (lines[index].startsWith("  ") && entries.at(-1)?.end <= index) {
      const entry = entries.at(-1)
      if (lines.slice(entry.end, index).every((line) => line.trim() === "")) entry.end = index + 1
    }
  }
  return { lines, start, end, entries }
}

// The text of an entry, as in its changeset: no list prefix, Breaking prefix,
// commit, marker or indent.
function entryText(lines) {
  const [first, ...rest] = lines
  const head = first.replace(markerPattern, "").replace(/^- (\*\*Breaking:\*\* )?([0-9a-f]{7,40}: )?/, "")
  return normalize([head, ...rest.map((line) => line.replace(/^ {2}/, ""))].join("\n"))
}

// The text of a summary after its kind tag, as the notes show it.
const summaryText = (summary) => normalize(parseKind(normalize(summary))?.text ?? normalize(summary))

const files = readdirSync("packages")
  .map((dir) => join("packages", dir, "CHANGELOG.md"))
  .filter((file) => existsSync(file))
const edited = git(["for-each-ref", "--format=%(objectname)", "refs/version-pr/notes"]).toString().trim()
if (!edited) console.log("carry-edits: no notes of the version PR to keep")
// The notes of the version PR, and the main commit that its first commit, the
// commit of the changesets action, is on. Notes from before the markers have
// no marker in that first commit: then a missing entry is not a deletion.
const base = edited && git(["merge-base", "HEAD", edited]).toString().trim()
const first = edited && git(["rev-list", "--reverse", "--first-parent", `${base}..${edited}`]).toString().split("\n")[0]
const marked = edited && [...readAt(first, files).values()].some((notes) => notes && markerPattern.test(notes))
const editedNotes = marked ? readAt(edited, files) : new Map()
const publishedNotes = marked ? readAt(base, files) : new Map()
const originals = marked ? changesetsAt(base) : new Map()
const earlierNotes = readAt("HEAD", files)

for (const file of marked ? files : []) {
  const version = newestVersion(readFileSync(file, "utf8"), earlierNotes.get(file) ?? "")
  if (!version) continue
  const pkg = JSON.parse(readFileSync(join(file, "..", "package.json"), "utf8")).name
  const editedVersion = editedNotes.get(file) && newestVersion(editedNotes.get(file), publishedNotes.get(file) ?? "")
  // The text of each list entry of the version PR, and each changeset with a
  // marker anywhere in that version.
  const editedTexts = new Map()
  const named = new Set()
  for (const entry of editedVersion?.entries ?? []) {
    const lines = editedVersion.lines.slice(entry.start, entry.end)
    const name = markerPattern.exec(lines[0])?.[1]
    if (name) editedTexts.set(name, entryText(lines))
  }
  for (const line of editedVersion?.lines.slice(editedVersion.start, editedVersion.end) ?? [])
    for (const match of line.matchAll(new RegExp(markerPattern, "g"))) named.add(match[1])

  const replacements = new Map()
  for (const entry of version.entries) {
    const lines = version.lines.slice(entry.start, entry.end)
    const name = markerPattern.exec(lines[0])?.[1]
    const original = originals.get(name)
    if (!original?.packages.includes(pkg)) continue
    if (!named.has(name)) {
      console.log(`carry-edits: ${pkg}: the version PR deleted the entry of ${name}`)
      replacements.set(entry.start, { end: entry.end, lines: [] })
      continue
    }
    const editedText = editedTexts.get(name)
    if (!editedText || editedText === summaryText(original.body)) continue
    console.log(`carry-edits: ${pkg}: the version PR edited the entry of ${name}`)
    const text = entryText(lines)
    const kind = parseKind(text)
    const [head, ...rest] = `${kind ? text.slice(0, text.length - kind.text.length) : ""}${editedText}`.split("\n")
    const prefix = /^- ([0-9a-f]{7,40}: )?/.exec(lines[0])[0]
    replacements.set(entry.start, {
      end: entry.end,
      lines: [`${prefix}${head} ${marker(name)}`, ...rest.map((line) => `  ${line}`)],
    })
  }
  const out = []
  for (let index = 0; index < version.lines.length; index++) {
    const replacement = replacements.get(index)
    if (!replacement) out.push(version.lines[index])
    else {
      out.push(...replacement.lines)
      index = replacement.end - 1
    }
  }
  writeFileSync(file, out.join("\n"))
}
