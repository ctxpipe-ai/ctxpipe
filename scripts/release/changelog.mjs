// Release notes by kind (ADR-020, item 7).
//
// The summary of each changeset that names a package starts with a kind tag:
// `feature: `, `improvement: ` or `fix: `. A `!` before the colon marks a
// breaking change (`fix!: `), and a major bump is breaking too.
//
// The default changelog of Changesets writes each entry as
// `- <commit>: <summary>` under the heading of its bump (Major, Minor and Patch
// Changes). Then `regroup` (run by `pnpm ci:version` after `changeset version`)
// reads the tag and the heading of each entry of the newest version of each
// CHANGELOG.md. It puts the entries in the groups Features, Improvements and
// Bug fixes, with the breaking entries first, and removes the tags. In each
// group, the entries are sorted by their bold area label (`**MCP:** …`), so
// the order does not depend on the file order of the runner.
//
// The tag `release: ` marks the announcement of a release. Its text opens the
// version, before the groups, with no heading, no commit and no Breaking
// prefix.

import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

export const groups = [
  ["feature", "Features"],
  ["improvement", "Improvements"],
  ["fix", "Bug fixes"],
]

// The tag of the announcement of a release. It takes no `!`.
export const releaseKind = "release"

// The kind of a changeset summary, or null when the first line has no tag.
// Changesets gives the summary with no blank line before it.
export function parseKind(summary) {
  const kinds = groups.map(([kind]) => kind).join("|")
  const match = new RegExp(`^(?:(${kinds})(!?)|(${releaseKind})): +(?=\\S)`).exec(summary)
  if (!match) return null
  return { kind: match[1] ?? match[3], breaking: match[2] === "!", text: summary.slice(match[0].length) }
}

// Puts the entries of the newest version of a CHANGELOG in the groups of their
// kind. A version stays as it is when it has no bump heading (it is grouped
// already) or no entry with a tag (a published version of a package that this
// release does not bump). Thus a second run changes nothing.
export function regroup(changelog) {
  const start = changelog.search(/^## /m)
  if (start === -1) return changelog
  const nextVersion = changelog.slice(start + "## ".length).search(/^## /m)
  const end = nextVersion === -1 ? changelog.length : start + "## ".length + nextVersion
  const lines = changelog.slice(start, end).trimEnd().split("\n")

  const entries = []
  let bump = null
  for (const line of lines.slice(1)) {
    const heading = /^### (Major|Minor|Patch) Changes$/.exec(line)
    if (heading) bump = heading[1]
    else if (line.startsWith("- ")) entries.push({ bump, lines: [line] })
    else if (entries.length > 0) entries.at(-1).lines.push(line)
  }
  const byKind = new Map([...groups, ["other"], [releaseKind]].map(([kind]) => [kind, []]))
  for (const item of entries) {
    const text = item.lines.join("\n").trimEnd()
    // The default changelog writes the short commit before the summary.
    const [, commit = "", summary] = /^- ([0-9a-f]{7,40}: )?([\s\S]*)$/.exec(text)
    const parsed = parseKind(summary)
    if (!parsed) {
      byKind.get("other").push({ breaking: false, key: summary, text })
      continue
    }
    if (parsed.kind === releaseKind) {
      // Changesets indents each line after the first by two spaces.
      byKind.get(releaseKind).push({ text: parsed.text.replace(/^ {2}/gm, "") })
      continue
    }
    const breaking = parsed.breaking || item.bump === "Major"
    // The text starts with its bold area label, so it is also the sort key.
    byKind.get(parsed.kind).push({
      breaking,
      key: parsed.text,
      text: `- ${breaking ? "**Breaking:** " : ""}${commit}${parsed.text}`,
    })
  }
  if (!entries.some((item) => item.bump) || byKind.get("other").length === entries.length) return changelog

  const sections = [...groups, ["other", "Other changes"]]
    .map(([kind, heading]) => {
      const items = byKind.get(kind)
      if (items.length === 0) return null
      // Code point order, so that the locale of the runner does not change it.
      const sorted = items.toSorted((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      const ordered = [...sorted.filter((item) => item.breaking), ...sorted.filter((item) => !item.breaking)]
      // A multi-line entry has a blank line after it, as Changesets writes it.
      const body = ordered
        .map((item, index) => (item.text.includes("\n") && index < ordered.length - 1 ? `${item.text}\n` : item.text))
        .join("\n")
      return `### ${heading}\n\n${body}`
    })
    .filter(Boolean)
  const section = [lines[0], ...byKind.get(releaseKind).map((item) => item.text), ...sections].join("\n\n")
  return `${changelog.slice(0, start)}${section}\n${end < changelog.length ? `\n${changelog.slice(end)}` : ""}`
}

// `node scripts/release/changelog.mjs` regroups CHANGELOG.md of each package
// under packages/.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const packages = join(process.cwd(), "packages")
  for (const name of readdirSync(packages)) {
    const file = join(packages, name, "CHANGELOG.md")
    let text
    try {
      text = readFileSync(file, "utf8")
    } catch {
      continue
    }
    const grouped = regroup(text)
    if (grouped !== text) writeFileSync(file, grouped)
  }
}
