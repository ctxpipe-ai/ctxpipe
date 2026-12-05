#!/usr/bin/env node
// Select the documents that state the practice of a source repository
// (concept section 5.4): agent instruction files, rules, skills,
// CONTRIBUTING, guides, ADRs, lessons-learned files, and package READMEs.
// The agent reads these first; a rule from a document comes before a rule
// from code.
//
// A guide is a Markdown file in a docs folder (`docs`, `doc`,
// `documentation`, `handbook`, `guides`, `guidelines`) under a folder with
// a guide name (for example `contributing`, `processes`, `development`), or
// with a rule word in its name (for example `code-style.md`). A large docs
// tree can hold hundreds of guides, and each page is one model step. Thus
// the guides fill at most GUIDE_BUDGET of read bytes (one page). The script
// takes the guides that most likely state rules first: the folder names of
// rules, then of processes, then of other docs, and in each a name with a
// rule word first. The other classes have no count limit.
//
//   node documents.mjs --source <checkout> --roots <root-to-file map> [--count]
//
// The documents are the input of the cursor of the skill (CTX-1570). The
// list has no count limit. With --count, the script prints
// `{"count": <documents>}`: the host takes it as the length of the input.
// Else it prints the documents of this page:
// { documents: [{ path, class, bytes, truncated }], page: { from, to, of },
// skipped: [...] }. A page starts at the cursor of the page before it
// (`cursorAt` of step.json) and holds the next documents while their read
// bytes fit in 256 KiB, at least one. `class` orders the list:
// instructions, rules, skills, contributing, guide, adr, lessons, readme.
// `truncated` is true when the file is larger than 64 KiB; the agent reads
// only its first 64 KiB.
//
// The source repository is hostile: the script lists tracked regular files
// only, skips symbolic links and unsafe paths, and never reads a file.

import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { posix } from "node:path"
import { pathToFileURL } from "node:url"

import { currentStep, parseArgs } from "../../bin/stage-lib.mjs"
import {
  inTestFixture,
  safePath,
  testFixtureSkips,
} from "../../discover-roots/scripts/roots-lib.mjs"

const READ_LIMIT = 64 * 1024
const IGNORED = new Set([
  "node_modules",
  "vendor",
  "third_party",
  "dist",
  "build",
])
const CLASSES = [
  "instructions",
  "rules",
  "skills",
  "contributing",
  "guide",
  "adr",
  "lessons",
  "readme",
]
const GUIDE_BUDGET = 256 * 1024
const DOCS_FOLDERS = new Set([
  "docs",
  "doc",
  "documentation",
  "handbook",
  "guides",
  "guidelines",
])
// The folder names of guides, in groups: rules, processes, other docs. A
// lower group comes first when the budget cannot take all guides.
const GUIDE_GROUPS = [
  [
    "contributing",
    "contribute",
    "contributors",
    "guidelines",
    "conventions",
    "standards",
    "style-guide",
    "styleguide",
    "best-practices",
  ],
  ["processes", "process", "handbook", "engineering", "workflow"],
  ["documentation", "development", "developers", "guides"],
]
const RULE_WORD =
  /(?:^|[-_.])(?:style|guidelines?|conventions?|standards?|rules|best[-_]practices|reviews?|reviewing|design|api|testing|tests|commits?|naming|errors?|logging|security|checklist|polic(?:y|ies)|discipline)(?:[-_.]|$)/i

/**
 * The rank of a guide (a lower rank comes first), or null when the path is
 * not a guide. `segments` are the folders and the name of the path.
 */
function guideRank(segments) {
  const name = segments.at(-1) ?? ""
  if (!/\.mdx?$/i.test(name)) return null
  const folders = segments.slice(0, -1).map((s) => s.toLowerCase())
  const docs = folders.findIndex((s) => DOCS_FOLDERS.has(s))
  if (docs === -1) return null
  // The docs folder itself can have a guide name, for example `handbook`.
  const groups = folders
    .slice(docs)
    .map((s) => GUIDE_GROUPS.findIndex((g) => g.includes(s)))
    .filter((g) => g !== -1)
  const words = RULE_WORD.test(name.replace(/\.mdx?$/i, ""))
  if (!groups.length && !words) return null
  const group = groups.length ? Math.min(...groups) : GUIDE_GROUPS.length
  return group * 2 + (words ? 0 : 1)
}

/** The class of a tracked path, or null when the path is not a practice document. */
export function documentClass(path, readmeFolders) {
  const segments = path.split("/")
  const name = segments.at(-1) ?? ""
  const lower = path.toLowerCase()
  const top = segments[0] ?? ""
  if (
    segments.some((s) => IGNORED.has(s)) ||
    segments
      .slice(0, -1)
      .some(
        (s) =>
          s.startsWith(".") &&
          ![".cursor", ".claude", ".agents", ".github", ".ai"].includes(s),
      )
  )
    return null
  if (/^(agents|claude)\.md$/i.test(name) || name === ".cursorrules")
    return "instructions"
  if (lower === ".github/copilot-instructions.md") return "instructions"
  if (
    (top === ".cursor" || top === ".claude") &&
    segments[1] === "rules" &&
    /\.(md|mdc)$/.test(name)
  )
    return "rules"
  if (
    [".agents", ".claude", ".cursor"].includes(top) &&
    segments[1] === "skills" &&
    name === "SKILL.md"
  )
    return "skills"
  if (/^contributing(\.[a-z]+)?$/i.test(name) && /\.md$/i.test(name))
    return "contributing"
  if (
    /\.md$/i.test(name) &&
    (segments.some((s) => /^(adrs?|architecture-decisions)$/i.test(s)) ||
      /^adr[-_]?\d+/i.test(name) ||
      (segments.some((s) => /^decisions$/i.test(s)) && /^\d+|^adr/i.test(name)))
  )
    return "adr"
  if (/lessons[-_ ]?learned/i.test(name) && /\.md$/i.test(name))
    return "lessons"
  if (/^readme\.md$/i.test(name) && readmeFolders.has(posix.dirname(path)))
    return "readme"
  if (guideRank(segments) !== null) return "guide"
  return null
}

/** Tracked regular files with sizes: [{ path, bytes }]. */
function trackedSizes(source) {
  const out = execFileSync(
    "git",
    ["-C", source, "ls-tree", "-r", "-l", "-z", "HEAD"],
    { maxBuffer: 256 * 1024 * 1024 },
  ).toString("utf8")
  const files = []
  for (const record of out.split("\0")) {
    if (!record) continue
    const tab = record.indexOf("\t")
    const [mode, type, , size] = record.slice(0, tab).trim().split(/\s+/)
    if (type === "blob" && mode !== "120000")
      files.push({ path: record.slice(tab + 1), bytes: Number(size) || 0 })
  }
  return files
}

/**
 * @param {string} source checkout
 * @param {string[]} rootPaths root folders; the repository root is always one. Without roots, README folders are the root and its direct children.
 */
export function selectDocuments(source, rootPaths = null) {
  const readmeFolders = new Set(["."])
  if (rootPaths)
    for (const p of rootPaths) readmeFolders.add(p === "" ? "." : p)
  const files = trackedSizes(source)
  if (!rootPaths)
    for (const { path } of files)
      if (path.split("/").length === 3) readmeFolders.add(posix.dirname(path))
  const documents = []
  const skipped = []
  const fixtures = []
  for (const { path, bytes } of files) {
    const kind = documentClass(path, readmeFolders)
    if (!kind) continue
    if (inTestFixture(path)) {
      fixtures.push(path)
      continue
    }
    if (!safePath(path)) {
      skipped.push({
        path: null,
        reason: "A path has characters that the script does not list",
      })
      continue
    }
    documents.push({ path, class: kind, bytes, truncated: bytes > READ_LIMIT })
  }
  for (const { path, reason } of testFixtureSkips(fixtures))
    skipped.push({ path, reason })
  const rank = new Map(
    documents
      .filter((d) => d.class === "guide")
      .map((d) => [d.path, guideRank(d.path.split("/"))]),
  )
  const order = (a, b) =>
    CLASSES.indexOf(a.class) - CLASSES.indexOf(b.class) ||
    (rank.get(a.path) ?? 0) - (rank.get(b.path) ?? 0) ||
    a.path.split("/").length - b.path.split("/").length ||
    (a.path < b.path ? -1 : 1)
  documents.sort(order)
  // The guides that fit in GUIDE_BUDGET of read bytes, in rank order. Each
  // guide that does not fit gets a `skipped` entry.
  let guideBytes = 0
  const listed = documents.filter((d) => {
    if (d.class !== "guide") return true
    const bytes = Math.min(d.bytes, READ_LIMIT)
    if (guideBytes + bytes > GUIDE_BUDGET) {
      skipped.push({
        path: d.path,
        reason: `The guides fill at most ${GUIDE_BUDGET / 1024} KiB of read bytes, so this guide was left out`,
      })
      return false
    }
    guideBytes += bytes
    return true
  })
  return { documents: listed, skipped }
}

/**
 * The documents of the page that starts at `from`: the next documents while
 * their read bytes fit in 256 KiB, at least one, so that the model can read
 * them before the step checkpoint. `to` is the cursor after the page.
 */
export function documentPage(documents, from) {
  const budget = 256 * 1024
  const start = Math.min(from, documents.length)
  let to = start
  let read = 0
  while (to < documents.length) {
    const bytes = Math.min(documents[to].bytes, READ_LIMIT)
    if (to > start && read + bytes > budget) break
    read += bytes
    to++
  }
  return { documents: documents.slice(start, to), from: start, to }
}

function main() {
  const { root, args: argv } = parseArgs()
  let source = null
  let rootsFile = null
  let count = false
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === "--source") source = argv[i + 1]
    else if (argv[i] === "--roots") rootsFile = argv[i + 1]
    else if (argv[i] === "--count") {
      count = true
      i--
    }
    // The other host inputs (ADR-052 section 6); the list needs neither.
    else if (
      argv[i] === "--source-url" ||
      argv[i] === "--source-path" ||
      argv[i] === "--path"
    )
      continue
    else {
      process.stderr.write(`Unknown argument ${argv[i]}\n`)
      process.exit(1)
    }
  }
  if (!source || !rootsFile) {
    process.stderr.write(
      "Usage: documents.mjs --source <checkout> --source-url <url> --source-path <path> --roots <file> [--count]\n",
    )
    process.exit(1)
  }
  const listed = JSON.parse(readFileSync(rootsFile, "utf8")).roots
  const roots = Array.isArray(listed)
    ? listed
        .map((r) => r?.path)
        .filter((p) => typeof p === "string" && safePath(p))
    : null
  const { documents, skipped } = selectDocuments(source, roots)
  if (count) {
    process.stdout.write(`${JSON.stringify({ count: documents.length })}\n`)
    return
  }
  const page = documentPage(documents, currentStep(root).cursorAt)
  process.stdout.write(
    `${JSON.stringify({
      documents: page.documents,
      page: { from: page.from, to: page.to, of: documents.length },
      skipped,
    })}\n`,
  )
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main()
