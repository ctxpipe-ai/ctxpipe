// The Backstage catalog files of a source checkout (CTX-72), for the
// `backstage` skill. It reads the descriptor format
// (https://backstage.io/docs/features/software-catalog/descriptor-format)
// and gives plain entities. It makes no request: a URL target of a Location
// is never read.
//
// The files are hostile input. A name must match the name format of
// Backstage. Each other value is refused when a Markdown code span cannot
// hold it, or when it looks like a secret or an instruction, because the
// host validator refuses the whole step for one such value.

import { posix } from "node:path"

import { cleanPurpose, looksLikeInstruction } from "../../bin/purpose-lib.mjs"
import { readYamlDocuments } from "../../bin/yaml-lib.mjs"
import {
  globMatcher,
  ignoredFolder,
  inTestFolder,
  matchBudgetLeft,
  safePath,
  testFixtureSkips,
  trackedReader,
} from "../../discover-roots/scripts/roots-lib.mjs"

const CATALOG_FILE = /(?:^|\/)catalog-info\.ya?ml$/
const MAX_FILE_BYTES = 1024 * 1024
/** All catalog text that one step reads; the files after it go to `skipped`. */
const MAX_TOTAL_BYTES = 16 * 1024 * 1024

/** The name and namespace format of Backstage, but with 100 characters and not 63: real catalogs have longer names. */
const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9])?$/
/** `owner/repository` or `org/team` of GitHub. */
const SLUG =
  /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/

/**
 * The annotations that go into a knowledge file. Each other annotation is
 * left out: `pagerduty.com/integration-key` is a secret, a Datadog dashboard
 * URL can be a public sharing link, and a private plugin can hold anything.
 */
const KEPT_ANNOTATIONS = [
  "backstage.io/source-location",
  "datadoghq.com/service-name",
  "github.com/project-slug",
  "jira.com/project-key",
  "jira/project-key",
  "pagerduty.com/service-id",
  "sentry.io/project-slug",
]

export const PACKAGE_KINDS = ["Service", "App", "Library"]

/** The triples of allowedConnections.ts that a relation of the catalog can give. */
export const TRIPLES = new Set([
  "Service EXPOSES_API API",
  "Service CONSUMES_API API",
  "Service DEPENDS_ON Service",
  "Service DEPENDS_ON Library",
  "Service DEPENDS_ON Database",
  "App DEPENDS_ON Database",
  ...PACKAGE_KINDS.map((kind) => `Team OWNS ${kind}`),
  ...PACKAGE_KINDS.flatMap((a) =>
    PACKAGE_KINDS.map((b) => `${a} PART_OF ${b}`),
  ),
])

/** The start of a known token shape (`TOKEN_START` of secret-scan.ts), and of a JWT. It is wider than the host on purpose. */
const TOKEN_START =
  /gh[pousr]_|github_pat_|AKIA|ASIA|xox[abprs]-|[rs]k_live_|\bsk-|AIza|npm_|glpat-|eyJ/

/** True for a text that can hold a token: a known start, or a long word of letters and digits. */
function looksLikeSecret(text) {
  return (
    (text.length >= 20 && TOKEN_START.test(text)) ||
    text
      .split(/[^A-Za-z0-9]+/)
      .some((w) => w.length >= 16 && /\d/.test(w) && /[A-Za-z]/.test(w)) ||
    /(?:pass|pwd|secret|token|key|auth|credential)[\w.-]*["']?\s*[:=]/i.test(
      text,
    )
  )
}

/** A value that a code span of a knowledge file can hold, or null. */
function value(raw, max = 100) {
  if (typeof raw !== "string") return null
  const text = raw.trim()
  return text.length <= max &&
    safePath(text) &&
    !/[<>]/.test(text) &&
    !looksLikeSecret(text) &&
    !looksLikeInstruction(text)
    ? text
    : null
}

/** A description as one plain sentence line, or null. One with an email address is left out. */
function description(raw) {
  const text = cleanPurpose(raw)
    ?.replace(/[[\]`|]/g, "")
    .replace(/^[^\p{L}\p{N}]+/u, "")
  return text &&
    !/\S@\S/.test(raw) &&
    !looksLikeInstruction(text) &&
    !looksLikeSecret(text)
    ? text
    : null
}

const map = (raw) =>
  raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
const list = (raw) => (Array.isArray(raw) ? raw : [])

/**
 * The full reference `kind:namespace/name` in lower case of an entity
 * reference (https://backstage.io/docs/features/software-catalog/references),
 * a string or a map, or null.
 */
function reference(raw, kind, namespace) {
  let parts
  if (typeof raw === "string") {
    const found = /^(?:([^:/]*):)?(?:([^:/]*)\/)?([^:/]*)$/.exec(raw.trim())
    parts = found && [found[1] ?? kind, found[2] ?? namespace, found[3]]
  } else {
    const { kind: k = kind, namespace: n = namespace, name } = map(raw)
    parts = [k, n, name]
  }
  return parts?.every((p) => typeof p === "string" && NAME.test(p)) &&
    !parts.some(looksLikeSecret)
    ? `${parts[0]}:${parts[1]}/${parts[2]}`.toLowerCase()
    : null
}

/**
 * The repository (`owner/name`) and the folder in it that a
 * `backstage.io/source-location` names, or null. `path` is null when the URL
 * names no folder. The user, the query and the host stay out.
 */
function sourceLocation(raw) {
  if (typeof raw !== "string" || !raw.startsWith("url:")) return null
  let url
  try {
    url = new URL(raw.slice("url:".length).trim())
  } catch {
    return null
  }
  let parts
  try {
    parts = decodeURIComponent(url.pathname).split("/").filter(Boolean)
  } catch {
    return null
  }
  // `/<owner>/<name>/tree/<branch>/<path>`; GitLab has groups and a `-`.
  const at = parts.findIndex(
    (p, i) => i >= 2 && (p === "-" || p === "tree" || p === "blob"),
  )
  const repository = (at === -1 ? parts : parts.slice(0, at))
    .slice(at === -1 ? 0 : -2, at === -1 ? 2 : undefined)
    .join("/")
    .replace(/\.git$/i, "")
  if (!SLUG.test(repository) || looksLikeSecret(repository)) return null
  const path =
    at === -1 ? "" : parts.slice(at + (parts[at] === "-" ? 3 : 2)).join("/")
  return { repository, path: path && value(path, 300) ? path : null }
}

/** The path in the checkout that `target` names from the folder of `file`, or null. */
function relativeTarget(file, target) {
  if (
    typeof target !== "string" ||
    /^[/\\]|\\|^[a-z][a-z0-9+.-]*:/i.test(target)
  )
    return null
  const path = posix.normalize(posix.join(posix.dirname(file), target.trim()))
  return path === ".." || path.startsWith("../") ? null : path
}

/** The file of `$text`, `$openapi`, and the other placeholders of a definition, or null. */
function definitionFile(file, raw) {
  const target = Object.entries(map(raw)).find(([key]) => key.startsWith("$"))
  return target ? relativeTarget(file, target[1]) : null
}

/** True for a vendored or a test fixture folder. A dot folder can hold a catalog (`.backstage`). */
const leftOut = (folder) =>
  ignoredFolder(
    folder
      .split("/")
      .filter((segment) => !segment.startsWith("."))
      .join("/") || ".",
  )

/** The entity of one document, or `{ problem }`. */
function entityOf(file, document) {
  const metadata = map(document.metadata)
  const spec = map(document.spec)
  const kind = document.kind.toLowerCase()
  const { name, namespace = "default" } = metadata
  if (typeof name === "string" && name.includes("{{"))
    return { problem: "The file is a template with placeholders" }
  const ref = reference({ name, namespace }, kind, "default")
  if (!ref)
    return { problem: "An entity has a name that the script does not quote" }
  const refs = (raw, defaultKind) => [
    ...new Set(
      list(raw)
        .map((r) => reference(r, defaultKind, namespace))
        .filter(Boolean),
    ),
  ]
  const one = (raw, defaultKind) => reference(raw, defaultKind, namespace)
  const given = map(metadata.annotations)
  const location = sourceLocation(given["backstage.io/source-location"])
  const slug = value(given["github.com/project-slug"])
  const annotations = KEPT_ANNOTATIONS.flatMap((key) => {
    // The location goes in without its host, user, and query.
    const text =
      key === "backstage.io/source-location"
        ? location &&
          [location.repository, location.path].filter(Boolean).join("/")
        : value(given[key])
    return text ? [{ key, text }] : []
  })
  const team = value(given["github.com/team-slug"])
  const owner = one(spec.owner, "group")
  return {
    ref,
    kind,
    file,
    name: namespace === "default" ? name : `${namespace}/${name}`,
    description: description(metadata.description),
    type: value(spec.type, 60),
    lifecycle: value(spec.lifecycle, 60),
    // A person is not a team, and the name of a person stays out.
    owner: owner?.startsWith("group:") ? owner : null,
    system: one(spec.system, "system"),
    domain: one(spec.domain, "domain"),
    parent: one(spec.parent, "group"),
    subcomponentOf: one(spec.subcomponentOf, "component"),
    dependsOn: refs(spec.dependsOn, "component"),
    dependencyOf: refs(spec.dependencyOf, "component"),
    providesApis: refs(spec.providesApis, "api"),
    consumesApis: refs(spec.consumesApis, "api"),
    definition: kind === "api" ? definitionFile(file, spec.definition) : null,
    team: team && SLUG.test(team) ? team : null,
    repository: location?.repository ?? (slug && SLUG.test(slug) ? slug : null),
    path: location?.path ?? null,
    annotations,
  }
}

/**
 * Each entity of the catalog files of the checkout, in the order of the files:
 * the tracked `catalog-info.yaml` files, and the relative targets of each
 * Location. The first entity of a reference counts. `unread(file)` is true for
 * a file that can still say something that the script did not read.
 */
export function readCatalog(source, files) {
  const skipped = []
  const skip = (path, reason) =>
    skipped.push({ path: safePath(path) ? path : null, reason })
  const entities = new Map()
  const seen = new Set()
  const catalog = files.filter((f) => CATALOG_FILE.test(f)).sort()
  const yamlFiles = files.filter((f) => /\.ya?ml$/.test(f))
  for (const { path, reason } of testFixtureSkips(catalog)) skip(path, reason)
  // The files that the script read in full. `failed`: a file or a target that
  // it could not read, so the catalog can say more than the entities.
  const complete = new Set()
  let failed = false
  const result = () => ({
    entities: [...entities.values()],
    skipped,
    unread: (file) => failed && !complete.has(file),
  })
  let queue = new Set(catalog)
  // A sample catalog must not use the byte limit of the real files, so the
  // files of test and example folders come last.
  const samples = new Set()
  let total = 0
  let urls = 0
  while (queue.size || samples.size) {
    const next = queue.size ? queue : new Set(samples)
    if (next !== queue) samples.clear()
    const round = [...next].sort().filter((file) => {
      const folder = posix.dirname(file)
      if (seen.has(file) || leftOut(folder)) return false
      if (next === queue && inTestFolder(folder)) {
        samples.add(file)
        return false
      }
      seen.add(file)
      return true
    })
    queue = new Set()
    const read = trackedReader(source, round, MAX_FILE_BYTES)
    for (const file of round) {
      if (!value(file, 300)) {
        skip(null, "A catalog file has a path that the script does not quote")
        continue
      }
      const { text, large } = read(file)
      if (text === null) {
        failed ||= large
        skip(
          file,
          large
            ? "The script cannot read the file: it is larger than 1 MiB"
            : "The target of a Location is not a file of the repository",
        )
        continue
      }
      total += Buffer.byteLength(text)
      if (total > MAX_TOTAL_BYTES) {
        skip(
          file,
          `The catalog files are larger than ${MAX_TOTAL_BYTES / 1024 / 1024} MiB: the script did not read this file and the files after it`,
        )
        failed = true
        return result()
      }
      const problems = new Set()
      complete.add(file)
      for (const { value: document, error } of readYamlDocuments(text, {
        maxBytes: MAX_FILE_BYTES,
      })) {
        if (error) {
          failed = true
          complete.delete(file)
          problems.add(`The script cannot read a YAML document: ${error}`)
          continue
        }
        const { apiVersion, kind, spec } = map(document)
        if (
          typeof kind !== "string" ||
          typeof apiVersion !== "string" ||
          !apiVersion.startsWith("backstage.io/")
        )
          continue
        if (kind.toLowerCase() === "location") {
          const { target, targets } = map(spec)
          for (const raw of [target, ...list(targets)]) {
            if (raw === undefined) continue
            const path = relativeTarget(file, raw)
            if (!path) urls++
            else if (!path.includes("*")) queue.add(path)
            else {
              const glob = matchBudgetLeft() ? globMatcher(path) : {}
              for (const f of glob.matches ? yamlFiles : []) {
                if (!matchBudgetLeft()) break
                if (glob.matches(f)) queue.add(f)
              }
              if (glob.skip || !matchBudgetLeft()) {
                failed = true
                problems.add(
                  `A Location target is not read: ${glob.skip ?? "the match budget of the script ran out"}`,
                )
              }
            }
          }
          continue
        }
        const entity = entityOf(file, document)
        if (entity.problem) problems.add(entity.problem)
        else if (entities.has(entity.ref))
          problems.add("Another catalog file has an entity with the same name")
        else entities.set(entity.ref, entity)
      }
      for (const reason of problems) skip(file, reason)
    }
  }
  if (urls)
    skip(
      null,
      `${urls} Location targets are URLs or are outside the repository: the script reads only files of the repository`,
    )
  return result()
}
