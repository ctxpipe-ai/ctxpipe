// Keeps the edits of the version PR in the release notes (CTX-2220, ADR-020
// item 8).
//
// On each push to main, changesets/action resets the release branch to main
// and runs `pnpm ci:version` again. Thus `changeset version` writes the notes
// again from the changesets, and a hand edit of a CHANGELOG.md in the version
// PR is lost. `pnpm ci:version` runs this script before `changeset version`:
//
// 1. It reads the unreleased version of each packages/*/CHANGELOG.md on the
//    release branch. Each entry has the hidden marker `<!-- cs:<name> -->` of
//    its changeset.
// 2. When the text of an entry is not the text of its changeset in the main
//    commit of the version PR (a person edited it), it writes the edited text
//    into the changeset. Thus the edit wins over a later change of the
//    changeset on main.
// 3. When an entry of such a changeset is not in the notes (a person deleted
//    it), it removes the package from the changeset. A changeset with no
//    package gives no entry.
// 4. It adds the marker of each changeset to the first line of its summary.
//
// Then `changeset version` writes the notes as before. A changeset with no
// entry yet (a new merge) gives a new entry. The script changes only the
// changeset files of the checkout. `changeset version` removes them, so the
// version PR keeps its form.

import { execFileSync } from "node:child_process"
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { parseKind } from "./changelog.mjs"

const markerPattern = /<!-- cs:([\w.-]+) -->/

// The front matter lines and the summary of a changeset file.
function parseChangeset(text) {
  const match = /^---\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(text)
  return {
    frontMatter: match[1].split("\n").filter((line) => line.trim() !== ""),
    summary: text.slice(match[0].length).trim(),
  }
}

function formatChangeset({ frontMatter, summary }) {
  return `---\n${frontMatter.map((line) => `${line}\n`).join("")}---\n${summary ? `\n${summary}\n` : ""}`
}

// The package of a front matter line, for example `"@ctxpipe/aws-cdk": patch`.
const packageOf = (line) => /^\s*["']?([^"':]+)["']?\s*:/.exec(line)?.[1]

// A text with no space at the end of a line, and no blank line at its start
// or end, so that the notes and a changeset compare.
const normalize = (text) =>
  text
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim()

// The text of a summary after its kind tag, in the form that the notes show.
const summaryText = (summary) => normalize(parseKind(summary)?.text ?? summary)

// The text of the version section of a CHANGELOG that is not in the
// published CHANGELOG, or null when the newest section is published.
function unreleasedSection(notes, published) {
  const heading = /^## .*$/m.exec(notes)
  if (!heading || published.split("\n").includes(heading[0])) return null
  const rest = notes.slice(heading.index + heading[0].length)
  const next = rest.search(/^## /m)
  return next === -1 ? rest : rest.slice(0, next)
}

// The text of each entry of a version section, by the name of its changeset.
// An entry starts on the line with its marker. A list entry (`- …`) ends
// before the next line that is not indented. The announcement of a release
// (a `release: ` changeset) has no list item; it ends before the next
// heading or marker. The text has no list prefix, Breaking prefix, commit,
// marker or indent, as the summary of the changeset.
function sectionEntries(section) {
  const entries = new Map()
  let entry = null
  for (const line of section.split("\n")) {
    const name = markerPattern.exec(line)?.[1]
    if (name) {
      entry = { listItem: line.startsWith("- "), lines: [line] }
      entries.set(name, entry)
    } else if (/^#{2,3} /.test(line) || (entry?.listItem && line !== "" && !line.startsWith("  "))) entry = null
    else entry?.lines.push(line)
  }
  return new Map(
    [...entries].map(([name, { listItem, lines }]) => {
      const [first, ...rest] = lines
      const head = first.replace(markerPattern, "").trimEnd()
      const text = listItem
        ? [head.replace(/^- (\*\*Breaking:\*\* )?([0-9a-f]{7,40}: )?/, ""), ...rest.map((line) => line.replace(/^ {2}/, ""))]
        : [head, ...rest]
      return [name, normalize(text.join("\n"))]
    }),
  )
}

// The changeset file with the edits of the version PR for one package: the
// text of the entry when a person edited it, and no package when a person
// deleted the entry. `original` is the changeset in the main commit of the
// version PR.
function carryEdits(changeset, original, pkg, entry) {
  const current = parseChangeset(changeset)
  if (entry === undefined)
    return formatChangeset({ ...current, frontMatter: current.frontMatter.filter((line) => packageOf(line) !== pkg) })
  if (entry === summaryText(parseChangeset(original).summary)) return changeset
  const kind = parseKind(current.summary)
  const tag = kind ? current.summary.slice(0, current.summary.length - kind.text.length) : ""
  return formatChangeset({ ...current, summary: `${tag}${entry}` })
}

// The changeset file with the marker of its name on the first line of its
// summary. A changeset with no package stays as it is.
function addMarker(changeset, name) {
  const parsed = parseChangeset(changeset)
  if (parsed.frontMatter.length === 0) return changeset
  const [first, ...rest] = parsed.summary.split("\n")
  return formatChangeset({ ...parsed, summary: [`${first} <!-- cs:${name} -->`, ...rest].join("\n") })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
  const show = (commit, path) => {
    try {
      return git("show", `${commit}:${path}`)
    } catch {
      return null
    }
  }
  const files = readdirSync(".changeset").filter((file) => file.endsWith(".md") && file !== "README.md")
  const changesets = new Map(files.map((file) => [file.slice(0, -".md".length), readFileSync(join(".changeset", file), "utf8")]))

  // The release branch, and the main commit that its version commit is on.
  // With no release branch (no open version PR), there is no edit to keep.
  const release = "refs/remotes/origin/changeset-release/main"
  let base = null
  try {
    git("fetch", "--no-tags", "origin", `+refs/heads/changeset-release/main:${release}`)
    base = git("merge-base", "HEAD", release).trim()
  } catch {
    console.log("carry-edits: no release branch, so no edit to keep")
  }

  for (const dir of base ? readdirSync("packages") : []) {
    const notes = show(release, `packages/${dir}/CHANGELOG.md`)
    const section = notes && unreleasedSection(notes, show(base, `packages/${dir}/CHANGELOG.md`) ?? "")
    if (!section) continue
    const entries = sectionEntries(section)
    // Notes from before the markers: a missing entry is not a deletion.
    if (entries.size === 0) continue
    const pkg = JSON.parse(readFileSync(join("packages", dir, "package.json"), "utf8")).name
    for (const [name, changeset] of changesets) {
      const original = show(base, `.changeset/${name}.md`)
      if (!original || !parseChangeset(original).frontMatter.some((line) => packageOf(line) === pkg)) continue
      const carried = carryEdits(changeset, original, pkg, entries.get(name))
      if (carried !== changeset) console.log(`carry-edits: ${name} (${pkg}) takes the notes of the version PR`)
      changesets.set(name, carried)
    }
  }

  for (const [name, changeset] of changesets) writeFileSync(join(".changeset", `${name}.md`), addMarker(changeset, name))
}
