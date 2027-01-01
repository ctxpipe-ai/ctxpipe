#!/usr/bin/env node
// asyncapi: a repository-wide step on the assembled ref, after the root steps
// and before the repository-wide step of `dependencies` (CTX-2404). It reads
// the AsyncAPI files of the source (asyncapi-lib.mjs) and writes one
// knowledge/streams/<name>.md file for each channel. The Service file of the
// root that holds an AsyncAPI file gets a PRODUCES_TO or CONSUMES_FROM claim
// to each channel. No model runs.
//
// Only this script writes such a claim with `script` evidence, because
// `dependencies` writes `model` evidence, and each Related line of this
// script ends with "(AsyncAPI `<file>`)". So the script finds what an earlier
// run wrote, and it removes what the AsyncAPI files no longer say.
//
// node asyncapi.mjs --root /ctxpipe --source /ctxpipe/source/<handle> \
//   --source-url <url> --source-path <path> --roots <root-to-file map>

import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { posix } from "node:path"

import { parseDocument } from "yaml"

import {
  fileClaims,
  findExisting,
  frontMatter,
  isListPart,
  listLines,
  listTexts,
  nameKey,
  ownedAlone,
  relativeTo,
  SERVICE_CLAIMS,
  scriptStep,
  slug,
  writeStep,
} from "../../bin/knowledge-lib.mjs"
import {
  baseBlob,
  ensureParent,
  STEP_LIMITS,
  stagedFile,
  stagedPaths,
  stepTexts,
  writeDeletes,
} from "../../bin/stage-lib.mjs"
import { findApplications } from "./asyncapi-lib.mjs"

const { step, source, sourcePath, repository, roots, index, skipped } =
  scriptStep()

const INTRO = "An AsyncAPI file of a source repository describes this channel."

/** The text of each file of a knowledge folder in the step: staged, else at the base. */
function folderTexts(folder) {
  const listed = execFileSync(
    "git",
    [
      ...["-C", step.contextDir, "ls-tree", "-r", "-z", "--name-only"],
      ...[step.baseCommit, "--", `${folder}/`],
    ],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  )
  return stepTexts(
    step,
    [...listed.split("\0"), ...stagedPaths(step)].filter(
      (path) => path.startsWith(`${folder}/`) && path.endsWith(".md"),
    ),
  )
}

/** The front matter of a text: { document, front }, both undefined when it is not valid. */
function readFront(text) {
  try {
    const document = parseDocument(frontMatter(text) ?? "", {
      logLevel: "silent",
    })
    if (!document.errors.length) return { document, front: document.toJS() }
  } catch {
    // An alias that multiplies: the script does not read the file.
  }
  return {}
}

/** The file of a list that `path` is a part of, else `path`. */
function mainOf(path, front) {
  const to = isListPart(path)
    ? front?.claims?.find?.((c) => c?.predicate === "PART_OF")?.to
    : null
  return typeof to === "string" ? posix.join(posix.dirname(path), to) : path
}

// --- what the AsyncAPI files say -------------------------------------------

const { applications, incomplete } = findApplications(source, skipped)

// The input of the cursor: the files that can hold old text, then the uses.
// The host stops the skill when the length of the input changes between two
// pages, and a page creates and deletes files. So the first part has a fixed
// length, which is more than the files of a context repository.
const OLD_FILES = 1_000_000
if (process.argv.includes("--count")) {
  const count = applications.reduce((sum, a) => sum + a.uses.length, OLD_FILES)
  process.stdout.write(`${JSON.stringify({ count })}\n`)
  process.exit(0)
}

/** The deepest root that holds the file, or undefined. */
const rootOf = (file) =>
  roots
    .filter((r) => r.path === "." || file.startsWith(`${r.path}/`))
    .sort((a, b) => b.path.length - a.path.length)[0]

/** A name without the words that a title adds: "OrderService API" and "order" are equal. */
const coreName = (text) =>
  String(text ?? "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(
      (word) =>
        !/^(?:async|asyncapi|api|events?|service|app|application)$/i.test(word),
    )
    .join("")
    .toLowerCase()

const byRoot = Map.groupBy(applications, (a) => rootOf(a.file))
const titles = new Map(index.map((e) => [e.path, e.title]))
const streams = folderTexts("knowledge/streams")
const services = folderTexts("knowledge/services")
const streamFronts = new Map(
  [...streams].map(([path, text]) => [path, readFront(text).front]),
)

/**
 * The Service files that an application is. A root with the files of more
 * than one application can be a folder of shared specifications: then only a
 * Service with the name of the application gets its claims. A file that
 * another source shares gets no claim, because this source could not remove
 * it again.
 */
function servicesOf({ file, title }) {
  const root = rootOf(file)
  const own = (root?.files ?? [])
    .filter((f) => f.kind === "Service")
    .map((f) => f.path)
    .filter((path) => ownedAlone(services.get(path) ?? "", sourcePath))
  const names = new Set(byRoot.get(root).map((a) => a.title ?? a.file))
  if (names.size === 1) return own
  const same = (key) =>
    own.filter((path) => key(title) && key(titles.get(path)) === key(title))
  const exact = same(nameKey)
  return exact.length ? exact : same(coreName)
}

/** The file of each stream name of this run, by the name rule of `findExisting`. */
const paths = new Map()

/** Each use of a channel: { path, expectName, name, line, summary, file, claims }. */
const uses = []
for (const application of applications) {
  const { file, title } = application
  const claimants = servicesOf(application)
  if (!claimants.length && application.uses.some((u) => u.predicate))
    skipped.push({
      path: file,
      reason:
        "No Service file of this source alone is the application of this file, so its channels have no claim",
    })
  for (const { name, predicate, messages, summary } of application.uses) {
    const key = nameKey(name)
    if (!paths.has(key)) {
      const existing = findExisting(index, "Stream", [name])
      paths.set(key, {
        path: existing ?? `knowledge/streams/${slug(name)}.md`,
        expectName: existing ? undefined : name,
      })
    }
    const { path, expectName } = paths.get(key)
    // Another source cannot take a line out of its file, so a line there has
    // no messages, which change more often.
    const own = !streams.has(path) || ownedAlone(streams.get(path), sourcePath)
    const verb =
      { PRODUCES_TO: "produces to it", CONSUMES_FROM: "consumes from it" }[
        predicate
      ] ?? "describes it"
    const who = title
      ? `\`${title}\` of \`${repository}\``
      : `\`${repository}\``
    uses.push({
      path,
      expectName,
      name,
      summary,
      file,
      line: `- ${who} ${verb}${own && messages ? `: ${messages}` : ""} (AsyncAPI \`${file}\`)`,
      claims: predicate
        ? claimants.map((service) => ({
            service,
            to: relativeTo(service, path),
            predicate,
          }))
        : [],
    })
  }
}

// --- what an earlier run wrote and the files no longer say -----------------

const wantedLines = new Set(uses.map((u) => `${u.path}\n${u.line}`))
const wantedClaims = new Set(
  uses.flatMap((u) =>
    u.claims.map((c) => `${c.service}\n${c.to} ${c.predicate}\n${u.file}`),
  ),
)
// The removal goes through the Service files and then the Stream files, in the
// order of git. When the page is full, the next page starts at `waits`, the
// position of the first file that did not fit. A page before the last page of
// the removal creates and deletes no file, so the positions stay the same.
let room = STEP_LIMITS.stagedBytes
let position = -1
let waits

/** Stage a text from which the script removed something. */
function stage(path, text) {
  if (position < step.cursorAt || waits !== undefined) return false
  const size = Buffer.byteLength(text)
  if (size > STEP_LIMITS.fileBytes) {
    skipped.push({
      path,
      reason: "The file is larger than 64 KiB, so its old text stays",
    })
    return false
  }
  room -= size + 1024 // the op of the file in patch.json
  if (room < 0) {
    waits = position
    return false
  }
  const file = stagedFile(step, path)
  ensureParent(file)
  writeFileSync(file, text)
  return true
}
const foreign = (path) =>
  skipped.push({
    path,
    reason:
      "The file has old text of an AsyncAPI file, and this source does not own the file alone, so the text stays",
  })

/** The Stream files that a claim of a Service file still names. */
const claimed = new Set()
for (const [path, text] of services) {
  position++
  if (!/\b(?:PRODUCES_TO|CONSUMES_FROM)\b/.test(text)) continue
  const { document, front } = readFront(text)
  const claims = Array.isArray(front?.claims) ? front.claims : []
  const main = mainOf(path, front)
  // A file that is there but not read in full can still give the claim.
  const old = (claim) =>
    ["PRODUCES_TO", "CONSUMES_FROM"].includes(claim?.predicate) &&
    claim.evidence?.kind === "script" &&
    !incomplete.has(claim.evidence.path) &&
    !wantedClaims.has(
      `${main}\n${claim.to} ${claim.predicate}\n${claim.evidence.path}`,
    )
  const kept = claims.filter((claim) => !old(claim))
  let removed = false
  // A claim of another source has the evidence of that source.
  if (kept.length < claims.length && front.sources?.includes?.(sourcePath)) {
    if (ownedAlone(text, sourcePath)) {
      const list = document.get("claims", true)
      list.items = list.items.filter((_, i) => !old(claims[i]))
      if (!list.items.length) document.delete("claims")
      const body = text.slice(text.indexOf("\n---", 3) + 4)
      removed = stage(
        path,
        `---\n${document.toString({ lineWidth: 0 })}---${body}`,
      )
    } else foreign(path)
  }
  for (const claim of removed ? kept : claims)
    claimed.add(posix.join(posix.dirname(path), String(claim?.to)))
}

/** An old Related line of this script for this repository. */
function oldLine(main, line) {
  const [, from, file] =
    /^- (?:`[^`]+` of )?`([^`]+)` (?:produces to it|consumes from it|describes it)(?:: .*)? \(AsyncAPI `([^`]+)`\)$/.exec(
      line,
    ) ?? []
  return (
    from === repository &&
    !incomplete.has(file) &&
    !wantedLines.has(`${main}\n${line}`)
  )
}

const planned = new Set(uses.map((u) => u.path))
const parts = new Set(
  [...streams.keys()]
    .filter((path) => isListPart(path))
    .map((path) => mainOf(path, streamFronts.get(path))),
)
// The validator refuses each delete of a step that deletes more than 20% of
// the files that this source owns alone.
let deletes = Math.floor(
  index.filter(
    (e) =>
      e.owned === true && Array.isArray(e.sources) && e.sources.length === 1,
  ).length * 0.2,
)
const deleted = {}
for (const [path, text] of streams) {
  position++
  const front = streamFronts.get(path)
  const main = mainOf(path, front)
  const kept = text
    .split("\n")
    .filter((line) => !oldLine(main, line))
    .join("\n")
  // Text of a person after the intro keeps the file.
  const unused =
    kept.trimEnd().endsWith(`\n${INTRO}\n\n## Related`) &&
    !planned.has(path) &&
    !claimed.has(path) &&
    !parts.has(path)
  if (kept === text && !unused) continue
  if (!ownedAlone(text, sourcePath)) {
    foreign(path)
    continue
  }
  if (unused && deletes > 0) {
    deletes--
    deleted[path] = {
      baseBlob: baseBlob(step, path),
      reason: "No AsyncAPI file and no other file names the channel",
    }
    continue
  }
  if (unused)
    skipped.push({
      path,
      reason:
        "Nothing uses the stream; the file stays until the limit of deletes (20% of the files of this source) permits its delete",
    })
  if (kept !== text) stage(path, kept)
}
// Only the last page of the removal deletes.
const removing = waits !== undefined
if (!removing && step.cursorAt < OLD_FILES && Object.keys(deleted).length)
  writeDeletes(step, deleted)

// --- write -------------------------------------------------------------------

/** The uses whose line and claims are in the files of the step (`listTexts`). */
function usesDone() {
  const read = new Map()
  const once = (path, load) => {
    if (!read.has(path)) read.set(path, load(path))
    return read.get(path)
  }
  const lines = (path) => listLines(step, path)
  const claims = (path) =>
    new Set(
      listTexts(step, path).flatMap(({ text }) => [
        ...(fileClaims(text) ?? []),
      ]),
    )
  return uses.filter(
    (u) =>
      once(u.path, lines).has(u.line) &&
      u.claims.every((c) =>
        once(c.service, claims).has(`${c.to} ${c.predicate}`),
      ),
  ).length
}

// The first use with a description gives the summary of the file.
const summaries = new Map()
for (const { path, summary } of uses)
  if (summary !== null && !summaries.has(path)) summaries.set(path, summary)

const plans = []
for (const { path, expectName, name, line, file, claims } of uses) {
  const front = streamFronts.get(path)
  const summary = summaries.get(path)
  plans.push({
    path,
    expectName,
    ...(summary &&
    front &&
    ownedAlone(streams.get(path), sourcePath) &&
    front.summary !== summary
      ? { summary }
      : {}),
    claims: [],
    related: [line],
    create: {
      kind: "Stream",
      name,
      summary: summary ?? "A message channel that an AsyncAPI file describes.",
      intro: INTRO,
    },
    list: { evidence: file },
  })
  for (const { service, to, predicate } of claims)
    plans.push({
      path: service,
      create: null,
      claims: [{ to, predicate, evidence: { path: file, kind: "script" } }],
      related: [],
      list: { claims: SERVICE_CLAIMS, evidence: file },
    })
}
writeStep(step, removing ? [] : plans, skipped, {
  more: removing,
  cursorAt: () => (removing ? waits : OLD_FILES + usesDone()),
  claimOrder: "created",
})
