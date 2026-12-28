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
  nameKey,
  relativeTo,
  scriptStep,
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
import { parseDependencyLine } from "../../dependencies/scripts/scan-lib.mjs"
import { trackedFiles } from "../../discover-roots/scripts/roots-lib.mjs"
import { findApplications } from "./asyncapi-lib.mjs"

const { step, source, sourcePath, repository, roots, index, skipped } =
  scriptStep()

const INTRO = "An AsyncAPI file of a source repository describes this channel."
const PREDICATES = ["PRODUCES_TO", "CONSUMES_FROM"]
const VERBS = {
  PRODUCES_TO: "produces to it",
  CONSUMES_FROM: "consumes from it",
}

const slug = (text) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")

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

/** This source owns the file alone, so the host lets the step remove text. */
function ownedAlone(front) {
  const sources = front?.sources
  return (
    front?.generated_by === "ctxpipe-extract" &&
    Array.isArray(sources) &&
    sources.length > 0 &&
    sources.every((s) => String(s).trim() === sourcePath)
  )
}

/** The file of a list that `path` is a part of, else `path`. */
function mainOf(path, front) {
  const to = isListPart(path)
    ? front?.claims?.find?.((c) => c?.predicate === "PART_OF")?.to
    : null
  return typeof to === "string" ? posix.join(posix.dirname(path), to) : path
}

// --- what the AsyncAPI files say -------------------------------------------

const applications = findApplications(source, skipped)

/** The deepest root that holds the file, or undefined. */
const rootOf = (file) =>
  roots
    .filter((r) => r.path === "." || file.startsWith(`${r.path}/`))
    .sort((a, b) => b.path.length - a.path.length)[0]

/** A name without the words that a title adds: "Orders Service API" is "orders". */
const coreName = (text) =>
  nameKey(
    String(text ?? "").replace(
      /[\s_.-]*\b(?:async|asyncapi|api|events?|service|app|application)\b/gi,
      "",
    ),
  )

const byRoot = Map.groupBy(applications, (a) => rootOf(a.file))
const titles = new Map(index.map((e) => [e.path, e.title]))

/**
 * The Service files that an application is. A root with the files of more
 * than one application can be a folder of shared specifications: then only a
 * Service with the name of the application gets its claims.
 */
function servicesOf(application) {
  const root = rootOf(application.file)
  const services = (root?.files ?? [])
    .filter((f) => f.kind === "Service")
    .map((f) => f.path)
  const names = new Set(byRoot.get(root).map((a) => a.title ?? a.file))
  if (names.size === 1) return services
  const name = coreName(application.title)
  return services.filter((path) => name && coreName(titles.get(path)) === name)
}

const streams = folderTexts("knowledge/streams")
const streamFronts = new Map(
  [...streams].map(([path, text]) => [path, readFront(text).front]),
)

/** Each use of a channel: { path, expectName, name, line, summary, file, claims }. */
const uses = []
for (const application of applications) {
  const { file, title } = application
  const services = servicesOf(application)
  if (!services.length && application.uses.some((u) => u.predicate))
    skipped.push({
      path: file,
      reason:
        "No Service file is the application of this file, so its channels have no claim",
    })
  for (const { name, predicate, messages, summary } of application.uses) {
    const existing = findExisting(index, "Stream", [name])
    const path = existing ?? `knowledge/streams/${slug(name)}.md`
    // Another source cannot take a line out of its file, so a line there has
    // no messages, which change more often.
    const own = !streams.has(path) || ownedAlone(streamFronts.get(path))
    const who = title
      ? `\`${title}\` of \`${repository}\``
      : `\`${repository}\``
    uses.push({
      path,
      expectName: existing ? undefined : name,
      name,
      summary,
      file,
      line: `- ${who} ${VERBS[predicate] ?? "describes it"}${own && messages ? `: ${messages}` : ""} (AsyncAPI \`${file}\`)`,
      claims: predicate
        ? services.map((service) => ({
            service,
            to: relativeTo(service, path),
            predicate,
          }))
        : [],
    })
  }
}

// The input of the cursor is the list of the uses.
if (process.argv.includes("--count")) {
  process.stdout.write(`${JSON.stringify({ count: uses.length })}\n`)
  process.exit(0)
}

// --- what an earlier run wrote and the files no longer say -----------------

const wantedLines = new Set(uses.map((u) => `${u.path}\n${u.line}`))
const wantedClaims = new Set(
  uses.flatMap((u) =>
    u.claims.map((c) => `${c.service}\n${c.to} ${c.predicate}\n${u.file}`),
  ),
)
const tracked = new Set(trackedFiles(source))
let room = STEP_LIMITS.stagedBytes / 2

/** Stage a text from which the script removed something. */
function stage(path, text) {
  room -= Buffer.byteLength(text)
  if (room < 0) {
    skipped.push({
      path,
      reason: "The step is full; the next run removes the old text of the file",
    })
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
const services = folderTexts("knowledge/services")
/** The identity lines of `dependencies` for each Service file and its parts. */
const resolved = new Map()
const serviceFiles = [...services]
  .filter(([, text]) => /\b(?:PRODUCES_TO|CONSUMES_FROM)\b/.test(text))
  .map(([path, text]) => {
    const { document, front } = readFront(text)
    const main = mainOf(path, front)
    for (const raw of text.split("\n")) {
      const line = parseDependencyLine(raw)
      if (line?.repository === repository && tracked.has(line.file))
        resolved.set(`${main}\n${line.link} ${line.predicate}`, line.file)
    }
    return { path, text, document, front, main }
  })
for (const { path, text, document, front, main } of serviceFiles) {
  const claims = document?.get("claims", true)
  const old = new Set()
  for (const [i, claim] of (Array.isArray(front?.claims)
    ? front.claims
    : []
  ).entries()) {
    if (!PREDICATES.includes(claim?.predicate)) continue
    const key = `${main}\n${claim.to} ${claim.predicate}`
    if (
      claim.evidence?.kind === "script" &&
      !wantedClaims.has(`${key}\n${claim.evidence.path}`)
    )
      old.add(i)
    else claimed.add(posix.join(posix.dirname(path), String(claim.to)))
  }
  if (!old.size) continue
  if (!ownedAlone(front)) {
    // A script claim of another source, or a claim in a shared file.
    if (front?.sources?.includes?.(sourcePath)) foreign(path)
    for (const i of old)
      claimed.add(posix.join(posix.dirname(path), String(front.claims[i].to)))
    continue
  }
  claims.items = claims.items.filter((node, i) => {
    if (!old.has(i)) return true
    const { to, predicate } = front.claims[i]
    // `dependencies` found the same claim in the code: it stays, with that
    // evidence, so that no model resolves it again.
    const file = resolved.get(`${main}\n${to} ${predicate}`)
    if (!file) return false
    node.set("evidence", document.createNode({ path: file, kind: "model" }))
    node.delete("confidence")
    claimed.add(posix.join(posix.dirname(path), to))
    return true
  })
  if (!claims.items.length) document.delete("claims")
  const body = text.slice(text.indexOf("\n---", 3) + 4)
  if (!stage(path, `---\n${document.toString({ lineWidth: 0 })}---${body}`))
    for (const i of old)
      claimed.add(posix.join(posix.dirname(path), front.claims[i].to))
}

/** A Related line of this script for this repository. */
const isOwnLine = (line) =>
  /^- (?:`[^`]+` of )?`([^`]+)` (?:produces to it|consumes from it|describes it)(?:: .*)? \(AsyncAPI `[^`]+`\)$/.exec(
    line,
  )?.[1] === repository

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
  const front = streamFronts.get(path)
  const main = mainOf(path, front)
  const kept = text
    .split("\n")
    .filter((line) => !isOwnLine(line) || wantedLines.has(`${main}\n${line}`))
    .join("\n")
  const unused =
    kept.includes(`\n${INTRO}\n`) &&
    /\n## Related\s*$/.test(kept) &&
    !planned.has(path) &&
    !claimed.has(path) &&
    !parts.has(path)
  if (kept === text && !unused) continue
  if (!ownedAlone(front)) {
    foreign(path)
    continue
  }
  if (unused && deletes > 0) {
    deletes--
    deleted[path] = {
      baseBlob: baseBlob(step, path),
      reason: "No AsyncAPI file and no other file names the channel",
    }
  } else if (kept !== text) stage(path, kept)
}
if (Object.keys(deleted).length) writeDeletes(step, deleted)

// --- write -------------------------------------------------------------------

/** The uses whose line and claims are in the files of the step. */
function usesDone() {
  const lines = new Set()
  for (const [path, text] of folderTexts("knowledge/streams")) {
    const main = isListPart(path) ? mainOf(path, readFront(text).front) : path
    for (const line of text.split("\n")) lines.add(`${main}\n${line}`)
  }
  const claims = new Set()
  for (const [path, text] of folderTexts("knowledge/services")) {
    const main = isListPart(path) ? mainOf(path, readFront(text).front) : path
    for (const claim of fileClaims(text) ?? []) claims.add(`${main}\n${claim}`)
  }
  return uses.filter(
    (u) =>
      lines.has(`${u.path}\n${u.line}`) &&
      u.claims.every((c) => claims.has(`${c.service}\n${c.to} ${c.predicate}`)),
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
    ...(summary && ownedAlone(front) && front.summary !== summary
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
      // The budget of `dependencies`, so that other skills keep room.
      list: {
        claims: { bytes: STEP_LIMITS.fileBytes - 8 * 1024, claims: 150 },
        evidence: file,
      },
    })
}
writeStep(step, plans, skipped, { cursorAt: usesDone, claimOrder: "created" })
