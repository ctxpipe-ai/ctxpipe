#!/usr/bin/env node
// backstage: a repository-wide step on the assembled ref, after `ownership`
// (CTX-72). It reads the Backstage catalog files of the source
// (catalog-lib.mjs) and adds what they say to the knowledge files: who owns a
// package, what it depends on, and which APIs it offers and uses. An entity
// that has a file already (from classify-kind, ownership, or apis) gets no
// second file. No model runs, and the script makes no request.
//
// Each line that the script writes names the source repository and the
// catalog file, and a claim line names its claim. A later run finds the lines
// that the catalog no longer gives, and removes them with their claims.
//
// node backstage.mjs --root /ctxpipe --source /ctxpipe/source/<handle> \
//   --source-url <url> --source-path <path> --roots <root-to-file map>

import { createHash } from "node:crypto"
import { writeFileSync } from "node:fs"
import { posix } from "node:path"

import {
  claimBytes,
  existingClaims,
  fileClaims,
  frontMatter,
  frontSources,
  frontValue,
  isListPart,
  listTexts,
  nameKey,
  ownedAlone,
  relativeTo,
  scriptStep,
  writeStep,
} from "../../bin/knowledge-lib.mjs"
import {
  DENIED_HEADINGS,
  looksLikeInstruction,
} from "../../bin/purpose-lib.mjs"
import {
  baseBlob,
  blobContent,
  ensureParent,
  listBasePaths,
  readBaseBlobs,
  STEP_LIMITS,
  stagedFile,
  stepTexts,
  writeDeletes,
} from "../../bin/stage-lib.mjs"
import {
  inTestFolder,
  trackedFiles,
} from "../../discover-roots/scripts/roots-lib.mjs"
import { slug } from "../../ownership/scripts/owners-lib.mjs"
import { PACKAGE_KINDS, readCatalog, TRIPLES } from "./catalog-lib.mjs"

const { step, source, sourcePath, repository, roots, skipped } = scriptStep()
const skip = (path, reason) => skipped.push({ path, reason })

const FOLDERS = {
  Service: "services",
  App: "apps",
  Library: "libraries",
  API: "apis",
  Team: "teams",
  Database: "databases",
  Stream: "streams",
  Infrastructure: "infrastructure",
}

/** The words of a `spec.type` that make its kind clear, in the order of the check. */
const COMPONENT_KINDS = [
  ["Library", ["library", "lib", "sdk", "package", "module", "plugin"]],
  ["App", ["website", "web", "webapp", "app", "application", "frontend", "ui"]],
  [
    "Service",
    ["service", "microservice", "backend", "api", "server", "worker"],
  ],
]
const RESOURCE_KINDS = [
  [
    "Database",
    [
      ...["database", "db", "bucket", "cache", "postgres", "postgresql"],
      ...["mysql", "mongodb", "redis", "dynamodb", "elasticsearch"],
    ],
  ],
  ["Stream", ["topic", "queue", "stream"]],
  ["Infrastructure", ["cluster", "infrastructure", "network", "vpc"]],
]
function kindOf(kinds, type) {
  const words = (type ?? "").toLowerCase().split(/[^a-z0-9]+/)
  return kinds.find(([, of]) => of.some((w) => words.includes(w)))?.[0] ?? null
}

// --- the lines of this step -------------------------------------------------

const line = (text, file) =>
  `- Backstage: \`${repository}\` ${text} (\`${file}\`)`
const LINE = /^- Backstage: `([^`]+)` (.*) \(`([^`]+)`\)$/
const IDENTITY = /^describes it as `([^`]+)`/
const CLAIM = /^gives ([A-Z_]+) `([^`]+)`/
/** The sentence of each file that this step made for this source. */
const MADE = `A script made this file from the Backstage catalog of \`${repository}\`.`

/** The lines of this step in a text: `{ raw, repository, file, entity, claim }`. */
const linesOf = (text) =>
  text.split("\n").flatMap((raw) => {
    const found = LINE.exec(raw.trim())
    if (!found) return []
    const claim = CLAIM.exec(found[2])
    return [
      {
        raw: raw.trim(),
        repository: found[1],
        file: found[3],
        entity: IDENTITY.exec(found[2])?.[1] ?? null,
        claim: claim && `${claim[2]} ${claim[1]}`,
      },
    ]
  })

// --- the context files at the step base -------------------------------------
// The step base and not the index: the index has a size limit, and a file that
// it does not hold would get a second file.

const paths = listBasePaths(step).filter(
  (path) =>
    /^knowledge\/.*\.md$/.test(path) &&
    (path.startsWith("knowledge/teams/") || !isListPart(path)),
)
readBaseBlobs(step, paths)
const context = paths.flatMap((path) => {
  const text = blobContent(step, baseBlob(step, path)).toString("utf8")
  const yaml = frontMatter(text)
  if (!yaml) return []
  const generated = frontValue(yaml, "generated_by") === "ctxpipe-extract"
  const sources = generated ? frontSources(yaml) : []
  return [
    {
      path,
      text,
      kind: frontValue(yaml, "kind"),
      name: frontValue(yaml, "name") ?? "",
      root: frontValue(yaml, "root"),
      sources,
      /** This source wrote the file, with or without another one. */
      ours: sources.includes(sourcePath),
      /** Only this source: the validator lets the step remove text. */
      sole: ownedAlone(text, sourcePath),
    },
  ]
})
const contextByPath = new Map(context.map((file) => [file.path, file]))
/** The path that a claim key (`<to> <predicate>`) of a file links to. */
const linkOf = (path, key) =>
  posix.join(posix.dirname(path), key.slice(0, key.lastIndexOf(" ")))
// The claims of a large team continue in the parts of its file (`listPlans`).
const partsOf = new Map()
for (const file of context.filter((f) => isListPart(f.path))) {
  const key = [...(fileClaims(file.text) ?? [])].find((k) =>
    k.endsWith(" PART_OF"),
  )
  file.main = key && contextByPath.get(linkOf(file.path, key))
  if (file.main)
    partsOf.set(file.main, [...(partsOf.get(file.main) ?? []), file])
}

// --- the file of each entity -------------------------------------------------

const tracked = trackedFiles(source)
const { entities, skipped: notRead, unread } = readCatalog(source, tracked)
skipped.push(...notRead)
const byRef = new Map(entities.map((entity) => [entity.ref, entity]))
const present = new Set(tracked)
/** A catalog file that is still there but that the script could not read keeps what it said. */
const keepsLine = (l) => present.has(l.file) && unread(l.file)

/** A reference to the file that another catalog, or an unread file, describes it in. */
const described = new Map()
/** A reference to the file that an earlier run of this step made for it. */
const earlier = new Map()
const lines = new Map()
for (const read of context) {
  const found = linesOf(read.text)
  if (found.length) lines.set(read.path, found)
  const file = read.main ?? read
  for (const l of found) {
    if (!l.entity) continue
    if (l.repository === repository) {
      if (file.text.includes(MADE) && !earlier.has(l.entity))
        earlier.set(l.entity, file)
      // The catalog that this run reads says what the entity is now.
      if (!keepsLine(l)) continue
    }
    // A reference with more than one file is not clear, so it links to none.
    const known = described.get(l.entity)
    described.set(l.entity, known === undefined || known === file ? file : null)
  }
}

const taken = new Set()
const usedPaths = new Set(paths.map((path) => path.toLowerCase()))
const hash = (text) =>
  createHash("sha256").update(text).digest("hex").slice(0, 8)

// A file that this step made does not count: when another step describes the
// same thing later, that file takes the entity.
const byName = Map.groupBy(
  context.filter((f) => f.ours && !f.text.includes(MADE)),
  (file) => nameKey(file.name),
)
/** The one file of this source with the name of the entity and one of `kinds`, or null. */
function sameName(entity, kinds) {
  const found = (byName.get(nameKey(entity.name)) ?? []).filter(
    (f) => kinds.includes(f.kind) && !taken.has(f.path),
  )
  return found.length === 1 ? found[0] : null
}

/**
 * An existing context file as a target. The step writes only on a file that
 * this source owns alone: it could not remove a line or a claim from another one.
 */
const targetFile = ({ path, kind, sole }) => ({ path, kind, write: sole })

/** Use an existing context file for an entity. */
function use(entity, file) {
  taken.add(file.path)
  entity.target = targetFile(file)
}

let samples = 0
/** The file of an entity that no other step described: the file of an earlier run, or a new one. */
function make(entity, kind, name = entity.name) {
  // A test or an example folder holds a sample catalog. Its entity counts only
  // when the folder is a root, because then it has a file already.
  if (inTestFolder(posix.dirname(entity.file))) {
    samples++
    return
  }
  if (DENIED_HEADINGS.some((heading) => heading.test(name))) {
    skip(
      entity.file,
      "An entity has a name that a knowledge file cannot have as its heading",
    )
    return
  }
  const known = earlier.get(entity.ref)
  // Another source added to the file, so this step cannot change it.
  if (known?.kind === kind && !known.sole) return use(entity, known)
  let path = known?.kind === kind ? known.path : null
  const base = slug(name).slice(0, 80)
  for (const option of [
    base,
    `${slug(repository.split("/")[1])}-${base}`,
    `${base}-${hash(entity.ref)}`,
  ]) {
    if (path) break
    const free = `knowledge/${FOLDERS[kind]}/${option}.md`
    if (!usedPaths.has(free)) path = free
  }
  if (!path) {
    skip(entity.file, "Another file has the path of the file of an entity")
    return
  }
  usedPaths.add(path)
  taken.add(path)
  entity.target = { path, kind, write: true }
  entity.create = {
    kind,
    name,
    summary:
      entity.description ??
      `${kind === "Team" ? "Group" : kind} \`${entity.ref}\` of the Backstage catalog of ${repository}.`,
    intro: [
      MADE,
      entity.description
        ? `> ${entity.description}\n\nSource: ${entity.file}`
        : null,
    ]
      .filter(Boolean)
      .join("\n\n"),
  }
}

const ofKind = (kind) => entities.filter((entity) => entity.kind === kind)

// Components: the package file of the folder of the catalog file.
const rootFiles = new Map(
  roots.flatMap((root) => {
    const files = root.files.filter((f) => PACKAGE_KINDS.includes(f.kind))
    const file = files.length === 1 && contextByPath.get(files[0].path)
    return file ? [[root.path, file]] : []
  }),
)
const sameRepository = (name) => name.toLowerCase() === repository.toLowerCase()
const isForeign = (entity) =>
  entity.repository !== null && !sameRepository(entity.repository)
const folderOf = (entity) => entity.path ?? posix.dirname(entity.file)
const components = ofKind("component")
const own = components.filter((entity) => !isForeign(entity))
const inFolder = new Map()
for (const entity of own)
  inFolder.set(folderOf(entity), (inFolder.get(folderOf(entity)) ?? 0) + 1)
for (const entity of own) {
  const file = rootFiles.get(folderOf(entity))
  if (
    file &&
    (inFolder.get(folderOf(entity)) === 1 ||
      nameKey(file.name) === nameKey(entity.name)) &&
    !taken.has(file.path)
  )
    use(entity, file)
}

const repositories = new Map(
  context
    .filter((f) => f.kind === "Repository" && f.sources.length === 1)
    .map((f) => [f.name.toLowerCase(), f.sources[0]]),
)
const bySource = Map.groupBy(
  context.filter((f) => f.sources.length === 1),
  (file) => file.sources[0],
)
/**
 * True when the entity is of another repository that the Workspace links (a
 * central catalog). Its file belongs to that source, so the step only links
 * to it, and makes no second one.
 */
function inLinkedRepository(entity, kinds) {
  const from =
    isForeign(entity) && repositories.get(entity.repository.toLowerCase())
  if (!from) return false
  const files = (bySource.get(from) ?? []).filter((f) => kinds.includes(f.kind))
  const isPackage = kinds === PACKAGE_KINDS
  const found =
    isPackage && entity.path
      ? files.filter((f) => f.root === entity.path)
      : isPackage && files.length === 1
        ? files
        : files.filter((f) => nameKey(f.name) === nameKey(entity.name))
  if (found.length === 1) entity.target = targetFile(found[0])
  else foreignWithoutFile++
  return true
}

let foreignWithoutFile = 0
const unclear = new Map()
for (const entity of components) {
  if (entity.target || inLinkedRepository(entity, PACKAGE_KINDS)) continue
  const known = isForeign(entity) ? null : sameName(entity, PACKAGE_KINDS)
  const kind = kindOf(COMPONENT_KINDS, entity.type)
  if (known) use(entity, known)
  else if (kind) make(entity, kind)
  else unclear.set("Component", (unclear.get("Component") ?? 0) + 1)
}

// Groups: a group of a GitHub team is the Team file of `ownership`.
const teams = new Map(
  context
    .filter((f) => f.kind === "Team" && !f.text.includes(MADE))
    .map((f) => [f.name.toLowerCase(), targetFile(f)]),
)
for (const entity of ofKind("group")) {
  const name = entity.team ?? entity.ref
  const known = teams.get(name.toLowerCase())
  if (known) entity.target = known
  else make(entity, "Team", name)
  if (entity.target) teams.set(name.toLowerCase(), entity.target)
}
const [repositoryOwner] = repository.split("/")
/** The Team file of an owner reference, or null. */
function teamOf(ref) {
  const group = byRef.get(ref)
  if (group) return group.target ?? null
  // The GitHub import of Backstage gives a group the slug of its team.
  const name = /^group:default\/(.*)$/.exec(ref)?.[1]
  return teams.get(`${repositoryOwner}/${name}`.toLowerCase()) ?? null
}

// APIs: the file of `apis` for the same definition file. More than one entity
// can name one definition file. These go first, so that a name does not take
// the file of another definition.
const definedIn = new Map()
for (const file of context.filter((f) => f.kind === "API" && f.ours))
  for (const raw of file.text.split("\n")) {
    const found = /^- `([^`]+)` defines it in `([^`]+)`$/.exec(raw.trim())
    if (found?.[1] !== repository) continue
    const files = definedIn.get(found[2])
    if (files) files.push(file)
    else definedIn.set(found[2], [file])
  }
const apis = ofKind("api")
for (const entity of apis) {
  const files = definedIn.get(entity.definition) ?? []
  const known =
    files.find((f) => nameKey(f.name) === nameKey(entity.name)) ?? files[0]
  if (known) use(entity, known)
}
for (const entity of apis) {
  if (entity.target || inLinkedRepository(entity, ["API"])) continue
  const known = sameName(entity, ["API"])
  if (known) use(entity, known)
  else make(entity, "API")
}

for (const entity of ofKind("resource")) {
  const kind = kindOf(RESOURCE_KINDS, entity.type)
  if (kind && inLinkedRepository(entity, [kind])) continue
  const known = kind && sameName(entity, [kind])
  if (known) use(entity, known)
  else if (kind) make(entity, kind)
  else unclear.set("Resource", (unclear.get("Resource") ?? 0) + 1)
}
for (const [kind, count] of unclear)
  skip(
    null,
    `${count} entities of kind ${kind} have a spec.type that gives no clear kind, so the script made no file for them`,
  )
if (samples)
  skip(
    null,
    `${samples} entities are in a test or an example folder, so the script made no file for them`,
  )
if (foreignWithoutFile)
  skip(
    null,
    `${foreignWithoutFile} entities are in another linked repository that has no clear file for them`,
  )

// --- the lines and the claims of each file ------------------------------------

/** Path to `{ create, items }`; an item is `{ text, claim? }`. */
const planned = new Map()
function add(target, item, create) {
  const plan = planned.get(target.path) ?? { items: [] }
  plan.create ??= create ?? null
  plan.items.push(item)
  planned.set(target.path, plan)
}

/** The file of a reference: an entity of this catalog, or the file of `described`. */
function targetOf(ref) {
  const entity = byRef.get(ref)
  return entity ? (entity.target ?? null) : (described.get(ref) ?? null)
}

let onOtherFiles = 0
/** `from` has the relation `predicate` to `to`: a claim when the graph has it, else text. */
function relate({ entity, from, predicate, to, ref, word }) {
  if (!from?.write) {
    if (from) onOtherFiles++
    return
  }
  if (from.path === to?.path) return
  if (!to || !TRIPLES.has(`${from.kind} ${predicate} ${to.kind}`)) {
    add(from, { text: line(`says ${word} \`${ref}\``, entity.file) })
    return
  }
  const claim = {
    to: relativeTo(from.path, to.path),
    predicate,
    evidence: { path: entity.file, kind: "script" },
  }
  add(from, {
    text: line(
      `gives ${predicate} \`${claim.to}\` for \`${ref}\``,
      entity.file,
    ),
    claim,
  })
}

for (const entity of entities) {
  const { target, ref, file } = entity
  if (!target) continue
  if (target.write) {
    const system = entity.system
    const facts = [
      ["type", entity.type],
      ["lifecycle", entity.lifecycle],
      ["owner", entity.owner],
      ["parent", entity.parent],
      ["system", system],
      ["domain", byRef.get(system)?.domain],
      ...entity.annotations.map(({ key, text }) => [key, text]),
    ]
    add(
      target,
      {
        text: line(
          [
            `describes it as \`${ref}\``,
            ...facts.filter(([, v]) => v).map(([key, v]) => `${key} \`${v}\``),
          ].join(", "),
          file,
        ),
      },
      entity.create,
    )
  }
  const team =
    PACKAGE_KINDS.includes(target.kind) && entity.owner && teamOf(entity.owner)
  if (team)
    relate({ entity, from: team, predicate: "OWNS", to: target, ref, word: "" })
  for (const [field, predicate] of [
    ["providesApis", "EXPOSES_API"],
    ["consumesApis", "CONSUMES_API"],
    ["dependsOn", "DEPENDS_ON"],
  ])
    for (const other of entity[field])
      relate({
        entity,
        from: target,
        predicate,
        to: targetOf(other),
        ref: other,
        word: field,
      })
  if (entity.subcomponentOf)
    relate({
      entity,
      from: target,
      predicate: "PART_OF",
      to: targetOf(entity.subcomponentOf),
      ref: entity.subcomponentOf,
      word: "subcomponentOf",
    })
  // The other entity depends on this one. The claim goes on its file, when
  // this catalog describes it.
  for (const other of entity.dependencyOf) {
    const from = byRef.get(other)?.target
    if (from)
      relate({
        entity,
        from,
        predicate: "DEPENDS_ON",
        to: target,
        ref,
        word: "dependsOn",
      })
    else if (target.write)
      add(target, { text: line(`says dependencyOf \`${other}\``, file) })
  }
}
if (onOtherFiles)
  skip(
    null,
    `${onOtherFiles} relations go on a file that this source does not own alone, so the script did not write them`,
  )

// --- what the catalog no longer gives -----------------------------------------

/** The claims that only the lines `stale` of `all` name. */
function claimsOf(stale, all) {
  const keys = (of) =>
    of.filter((l) => l.claim).map((l) => `${l.claim} ${l.file}`)
  const gone = new Set(stale)
  const kept = new Set(keys(all.filter((l) => !gone.has(l))))
  return new Set(keys(stale).filter((key) => !kept.has(key)))
}

/** `text` without the lines `gone` and without `claims`. */
function withoutLines(text, gone, claims) {
  const yaml = frontMatter(text)
  const at = text.indexOf(yaml)
  // The host writes each claim as a list item at two spaces.
  const blocks = yaml.split(/^(?= {2}- |[^\s-])/m)
  const next = blocks.filter((block) => {
    if (!block.startsWith("  - ")) return true
    const [key] = existingClaims(`claims:\n${block}`) ?? []
    const path = frontValue(block.replace(/^ {4,6}/gm, ""), "path")
    return !claims.has(`${key} ${path}`)
  })
  const list = next.indexOf("claims:\n")
  if (list !== -1 && !next[list + 1]?.startsWith("  - ")) next.splice(list, 1)
  const body = text
    .slice(at + yaml.length)
    .split("\n")
    .filter((l) => !gone.has(l.trim()))
    .join("\n")
  return `${text.slice(0, at)}${next.join("")}${body}`
}

/**
 * True when a file has no claim but the one of a part, and its body is only
 * what a script wrote. A file to which a person added text is not empty.
 */
function isEmpty(text, name, intro, claims) {
  const yaml = frontMatter(text)
  const words = (t) => t.split(/\s+/).filter(Boolean).join(" ")
  return (
    fileClaims(text)?.size === claims &&
    words(text.slice(text.indexOf(yaml) + yaml.length)) ===
      words(`--- # ${name} ${intro} ## Related`)
  )
}
/** The intro of a part (`listPlans`). */
const partIntro = (stem) =>
  `This file continues the Related list of [${stem}](${stem}.md). A script writes it when the list does not fit in one file.`

/** The quote is of the entity description: `> <description>` and its source file. */
const INTRO = new RegExp(
  `${RegExp.escape(MADE)}(?:\\n\\n> ([^\\n]*)\\n\\nSource: [^\\n]*)?`,
)
const CATALOG = `the Backstage catalog of ${repository}.`
/**
 * The text of a file that this step made, with the summary and the intro of
 * `create`. A summary that another step wrote stays.
 */
function withDescription(text, { summary, intro }) {
  const [old, quote] = INTRO.exec(text)
  const next = text.replace(old, () => intro)
  const current = frontValue(frontMatter(text), "summary")
  return current !== summary &&
    (current === quote || current?.endsWith(CATALOG))
    ? next.replace(
        /^summary: .*$/m,
        () => `summary: ${JSON.stringify(summary)}`,
      )
    : next
}
/** The description of a file that stays because another file claims it. */
const GONE = { summary: `Not in ${CATALOG}`, intro: MADE }

/**
 * The place of each list (a file and its parts) in the order of the files, to
 * its new text when it has old lines: `[place, [{ path, text }]]`.
 */
const cleanups = []
const empty = new Set()
const cleaned = new Map()
const lists = context.filter((f) => f.sole && !f.main)
for (const [place, file] of lists.entries()) {
  const plan = planned.get(file.path)
  const wanted = new Set(plan?.items.map((i) => i.text))
  // The parts go first, so that a delete of the file leaves no claim to it.
  const files = [...(partsOf.get(file) ?? []).filter((f) => f.sole), file]
  const all = files.flatMap((f) => lines.get(f.path) ?? [])
  const stale = all.filter(
    (l) => l.repository === repository && !wanted.has(l.raw) && !keepsLine(l),
  )
  const gone = new Set(stale.map((l) => l.raw))
  const claims = claimsOf(stale, all)
  const hasIdentity = all.some(
    (l) => l.entity && l.repository === repository && !gone.has(l.raw),
  )
  const changed = []
  for (const { path, name, text: before } of files) {
    let text = gone.size ? withoutLines(before, gone, claims) : before
    if (text.includes(MADE)) {
      // `make` gives `create` also for a file of an earlier run, so that a
      // changed or removed description gets here.
      if (plan?.create) text = withDescription(text, plan.create)
      else if (!hasIdentity) text = withDescription(text, GONE)
    }
    if (
      !plan &&
      (path === file.path
        ? isEmpty(text, name, MADE, 0)
        : isEmpty(text, name, partIntro(posix.basename(file.path, ".md")), 1))
    )
      empty.add(path)
    if (text !== before) {
      changed.push({ path, text })
      cleaned.set(path, text)
    }
  }
  if (changed.length) cleanups.push([place, changed])
}

/** The files that a claim of another file still links to: a claim to a deleted file would break that file. */
const linked = new Set()
if (empty.size)
  for (const { path, text } of context)
    if (!empty.has(path))
      for (const key of fileClaims(cleaned.get(path) ?? text) ?? [])
        linked.add(linkOf(path, key))
const removable = [...empty].filter((path) => !linked.has(path))
// The validator lets a step delete at most 20% of the files of the source. A
// delete takes less than 512 bytes of patch.json, which holds 1 MiB.
const deletable = new Set(
  removable.slice(
    0,
    Math.min(
      Math.floor(context.filter((f) => f.sole).length * 0.2),
      STEP_LIMITS.patchBytes / 2 / 512,
    ),
  ),
)

// The cursor: first the place of a list in the cleanup, and then
// `OLD_FILES` + the plans that are done. The host counts the inputs again on
// each page, and the count must not change when a page makes or deletes a
// file. So the first part is fixed. It is no limit on the files: the list of
// the files has at most 256 MiB (`listBasePaths`), so no place gets near it.
const OLD_FILES = 2 ** 40
if (process.argv.includes("--count")) {
  process.stdout.write(
    `${JSON.stringify({ count: OLD_FILES + planned.size })}\n`,
  )
  process.exit(0)
}
/** The place of the first list that did not fit in the page, or null after the cleanup. */
let next = null
if (step.cursorAt < OLD_FILES) {
  // The shared writer adds to a staged file, so the cleaned text goes there.
  // A file counts as 1 KiB or more, so that patch.json has room for its op.
  let room = STEP_LIMITS.stagedBytes
  for (const [place, changed] of cleanups) {
    if (place < step.cursorAt) continue
    const files = changed.filter(({ path }) => !deletable.has(path))
    const sizes = files.map(({ text }) => Buffer.byteLength(text))
    const bytes = sizes.reduce((sum, size) => sum + Math.max(size, 1024), 0)
    if (
      bytes > STEP_LIMITS.stagedBytes ||
      sizes.some((size) => size > STEP_LIMITS.fileBytes)
    ) {
      skip(lists[place].path, "The file is too large to remove its old lines")
      continue
    }
    if (bytes > room) {
      next = place
      break
    }
    room -= bytes
    for (const { path, text } of files) {
      const file = stagedFile(step, path)
      ensureParent(file)
      writeFileSync(file, text)
      contextByPath.get(path).text = text
    }
  }
  // Only the last page of the cleanup deletes, so that no place changes.
  if (next === null) {
    writeDeletes(
      step,
      Object.fromEntries(
        [...deletable].map((path) => [
          path,
          {
            baseBlob: baseBlob(step, path),
            reason: "The Backstage catalog no longer has the entity",
          },
        ]),
      ),
    )
    if (removable.length > deletable.size)
      skip(
        null,
        `${removable.length - deletable.size} files of removed entities wait for the next run: a step deletes at most 20% of the files of the source`,
      )
  }
}

// --- the plans ------------------------------------------------------------------

/** Path to the items that go into the file. */
const chosen = new Map()
for (const [path, { create, items }] of planned) {
  const file = contextByPath.get(path)
  if (!file && !create) continue
  // The items that fit, in a stable order. The rest goes to `skipped`, so a
  // large file is not lost.
  // A team continues in parts, so nothing of it is cut.
  const isTeam = (file ?? create).kind === "Team"
  const claims = new Set(file ? fileClaims(file.text) : [])
  const known = new Set(linesOf(file?.text ?? "").map((l) => l.raw))
  let bytes = Buffer.byteLength(file?.text ?? JSON.stringify(create))
  const kept = new Map()
  let cut = 0
  for (const item of items.sort((a, b) => (a.text < b.text ? -1 : 1))) {
    if (kept.has(item.text)) continue
    const key = item.claim && `${item.claim.to} ${item.claim.predicate}`
    const more =
      (known.has(item.text) ? 0 : Buffer.byteLength(item.text) + 1) +
      (key && !claims.has(key) ? claimBytes(item.claim) : 0)
    if (
      !isTeam &&
      more > 0 &&
      (bytes + more > STEP_LIMITS.fileBytes - 4096 ||
        (key && !claims.has(key) && claims.size >= STEP_LIMITS.claims - 10))
    ) {
      cut++
      continue
    }
    bytes += more
    if (key) claims.add(key)
    kept.set(item.text, item)
  }
  if (cut) skip(path, `${cut} lines of the catalog did not fit in the file`)
  const written = [...kept.values()]
  const text = [
    ...written.map((i) => i.text),
    ...written.flatMap((i) =>
      i.claim ? [i.claim.to, i.claim.evidence.path] : [],
    ),
  ].join(" ")
  // Two harmless names can make a phrase that the validator refuses.
  if (looksLikeInstruction(text)) {
    skip(
      path,
      "The catalog text of the file looks like an instruction to an agent",
    )
    continue
  }
  chosen.set(path, written)
}

const plans = [...chosen].map(([path, items]) => {
  // A claim to a file that the script does not write would make the validator
  // refuse the whole file.
  const written = items.filter(({ claim }) => {
    if (!claim) return true
    const to = posix.join(posix.dirname(path), claim.to)
    return contextByPath.has(to) || chosen.has(to)
  })
  const claims = written.flatMap((i) => (i.claim ? [i.claim] : []))
  return {
    path,
    create: contextByPath.has(path) ? null : planned.get(path).create,
    claims,
    related: written.map((i) => i.text),
    // The first file keeps room for the claims of `ownership`.
    ...(path.startsWith("knowledge/teams/") && claims.length
      ? {
          list: {
            evidence: claims[0].evidence.path,
            sourcePath,
            claims: { bytes: STEP_LIMITS.fileBytes - 8192, claims: 150 },
          },
        }
      : {}),
  }
})

/** True when the file of a plan, with its parts, has each line and each claim. */
function isDone({ path, claims, related, list }) {
  const texts = list
    ? listTexts(step, path).map((f) => f.text)
    : [...stepTexts(step, [path]).values()]
  const keys = new Set(texts.flatMap((text) => [...(fileClaims(text) ?? [])]))
  const known = new Set(texts.flatMap((text) => text.split("\n")))
  return (
    related.every((line) => known.has(line)) &&
    claims.every((c) => keys.has(`${c.to} ${c.predicate}`))
  )
}

writeStep(step, next === null ? plans : [], skipped, {
  more: next !== null,
  cursorAt: () => next ?? OLD_FILES + plans.filter(isDone).length,
})
