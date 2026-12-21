// Fails for a changeset that names a package and has no kind tag on the first
// line of its summary, or no bold area label after the tag of a group (ADR-020,
// item 7). An empty changeset needs no kind.
//
// `node scripts/release/check-changeset-kinds.mjs <file>...` checks the given
// files.

import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { groups, parseChangeset, parseKind } from "./changelog.mjs"

// The problem of one changeset file, or null when it is valid.
export function changesetProblem(text) {
  const changeset = parseChangeset(text)
  if (!changeset) return "has no front matter"
  if (changeset.packages.length === 0) return null
  // The release notes give each entry the marker of its changeset (ADR-020,
  // item 8), so a summary cannot hold one.
  if (changeset.body.includes("<!-- cs:")) return 'has the marker "<!-- cs:" of the release notes. Remove it'

  // The summary starts after the end of the `---` line and one blank line.
  const kind = parseKind(changeset.body.replace(/^\r?\n(\r?\n)?/, ""))
  if (!kind) {
    const tags = groups.map(([name]) => `"${name}: "`).join(", ")
    return `names a package but has no kind. Start the summary with one of ${tags} (add "!" before the colon for a breaking change)`
  }
  // The text starts with its area in bold, for example `fix: **MCP:** …`.
  if (!/^\*\*[^\s*][^*\n]*:\*\* +\S/.test(kind.text))
    return `has no area label. Start the text after the kind with the area in bold, for example "fix: **MCP:** The tool works again."`
  return null
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let failed = false
  for (const file of process.argv.slice(2)) {
    const problem = changesetProblem(readFileSync(file, "utf8"))
    if (problem) {
      failed = true
      console.error(`::error file=${file}::${file} ${problem} (ADR-020).`)
    }
  }
  process.exit(failed ? 1 : 0)
}
