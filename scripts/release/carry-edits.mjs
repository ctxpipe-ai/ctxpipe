// Keeps the edits of the version PR in the release notes (CTX-2220, ADR-020
// item 8).
//
// On each push to main, changesets/action resets the release branch to main
// and runs `pnpm ci:version` again, so `changeset version` writes the notes
// again from the changesets. `pnpm ci:version` runs this script after
// `changeset version` and before the regroup step. For the new version of each
// packages/*/CHANGELOG.md:
//
// 1. It adds the hidden marker `<!-- cs:<name> -->` of its changeset to the
//    first line of each entry. It finds the changeset by its text: the default
//    changelog writes the summary as it is.
// 2. It reads the notes of the version PR: the commit `refs/version-pr/notes`,
//    which the step "Find the edits of the version PR" of the Release job
//    writes (only commits of a person). With no such commit, it stops here.
// 3. When an entry of a changeset of the version PR differs from that
//    changeset (a person edited it), it writes the edited text, with the kind
//    tag of the changeset. When such an entry is not in the notes of the
//    version PR (a person deleted it), it removes the entry.
//
// The script changes only the notes. The changesets, and thus the packages and
// the bumps of the release, stay as they are. A changeset with no entry yet (a
// new merge) gives a new entry, and an edit wins over a later change of its
// changeset on main.

import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"

import { parseChangeset, parseKind } from "./changelog.mjs"

const marker = (name) => `<!-- cs:${name} -->`
const markerPattern = /<!-- cs:([\w.-]+) -->/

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

// The lines of the newest version of a CHANGELOG, and the entries of that
// version: the line range of each list item, with its continuation lines. The
// version is null when the earlier CHANGELOG has its heading too.
function newestVersion(notes, earlier) {
  const lines = notes.split("\n")
  const start = lines.findIndex((line) => line.startsWith("## "))
  if (start === -1 || earlier.split("\n").includes(lines[start])) return null
  const next = lines.findIndex((line, index) => index > start && line.startsWith("## "))
  const end = next === -1 ? lines.length : next
  const entries = []
  for (let index = start + 1; index < end; index++) {
    const line = lines[index]
    if (line.startsWith("- ")) entries.push({ start: index, end: index + 1 })
    else if (entries.length > 0 && entries.at(-1).end === index && line.startsWith("  ")) entries.at(-1).end = index + 1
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

const summaryOf = (changeset) => normalize(changeset.body)

// The release notes of the version PR for one package: the text of each entry
// by changeset, and the changesets that have a marker in that version.
function editedEntries(version) {
  if (!version) return { texts: new Map(), named: new Set() }
  const texts = new Map()
  for (const entry of version.entries) {
    const lines = version.lines.slice(entry.start, entry.end)
    const name = markerPattern.exec(lines[0])?.[1]
    if (name) texts.set(name, entryText(lines))
  }
  const named = new Set(
    version.lines.slice(version.start, version.end).flatMap((line) => [...line.matchAll(new RegExp(markerPattern, "g"))].map((match) => match[1])),
  )
  return { texts, named }
}

const files = readdirSync("packages")
  .map((dir) => join("packages", dir, "CHANGELOG.md"))
  .filter((file) => existsSync(file))
const changesets = changesetsAt("HEAD")
const earlierNotes = readAt("HEAD", files)

// The notes of the version PR, and the main commit that they were made from.
const edited = git(["for-each-ref", "--format=%(objectname)", "refs/version-pr/notes"]).toString().trim()
const base = edited && git(["merge-base", "HEAD", edited]).toString().trim()
const editedNotes = edited ? readAt(edited, files) : new Map()
const publishedNotes = edited ? readAt(base, files) : new Map()
const originals = edited ? changesetsAt(base) : new Map()
// Notes from before the markers have no marker: then a missing entry is not a
// deletion.
const marked = [...editedNotes.values()].some((notes) => notes && markerPattern.test(notes))
if (!edited) console.log("carry-edits: no notes of the version PR to keep")

for (const file of files) {
  const version = newestVersion(readFileSync(file, "utf8"), earlierNotes.get(file) ?? "")
  if (!version) continue
  const pkg = JSON.parse(readFileSync(join(file, "..", "package.json"), "utf8")).name
  const editedNotesOfFile = editedNotes.get(file)
  const edits = editedEntries(editedNotesOfFile && newestVersion(editedNotesOfFile, publishedNotes.get(file) ?? ""))
  const unused = new Set([...changesets].filter(([, changeset]) => changeset.packages.includes(pkg)).map(([name]) => name))
  const replacements = new Map()
  for (const entry of version.entries) {
    const lines = version.lines.slice(entry.start, entry.end)
    const text = entryText(lines)
    const name = [...unused].find((candidate) => summaryOf(changesets.get(candidate)) === text)
    if (!name) continue
    unused.delete(name)
    const original = originals.get(name)
    const inVersionPr = marked && original?.packages.includes(pkg)
    if (inVersionPr && !edits.named.has(name)) {
      console.log(`carry-edits: ${pkg}: the version PR deleted the entry of ${name}`)
      replacements.set(entry.start, { end: entry.end, lines: [] })
      continue
    }
    const editedText = inVersionPr && edits.texts.get(name)
    const kind = parseKind(text)
    const originalText = original && normalize(parseKind(summaryOf(original))?.text ?? summaryOf(original))
    const newText = editedText && editedText !== originalText ? editedText : (kind?.text ?? text)
    if (newText !== (kind?.text ?? text)) console.log(`carry-edits: ${pkg}: the version PR edited the entry of ${name}`)
    const [first, ...rest] = `${kind ? text.slice(0, text.length - kind.text.length) : ""}${newText}`.split("\n")
    const prefix = /^- ([0-9a-f]{7,40}: )?/.exec(lines[0])[0]
    replacements.set(entry.start, {
      end: entry.end,
      lines: [`${prefix}${first} ${marker(name)}`, ...rest.map((line) => `  ${line}`)],
    })
  }
  const out = []
  for (let index = 0; index < version.lines.length; index++) {
    const replacement = replacements.get(index)
    if (!replacement) {
      out.push(version.lines[index])
      continue
    }
    out.push(...replacement.lines)
    index = replacement.end - 1
  }
  writeFileSync(file, out.join("\n"))
}
