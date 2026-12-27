import { createHash } from "node:crypto"

import { base32nopad } from "@scure/base"

import { connectorMirrorRoot } from "../codeIngestion/connectorMirrorPaths.js"
import {
  githubSourceRepositories,
  plainGitSources,
  sourceFileRepositories,
} from "../workspace-sources/github-sources.js"
import type {
  PreviousSourceRow,
  SourceFileBlob,
} from "../workspace-sources/projection-plan.js"
import type { RepositoryRename } from "../workspace-sources/repository-renames.js"
import { SOURCES_FOLDER_PREFIX } from "../workspace-sources/source-tree.js"
import { FROM_SOURCE_PREDICATE } from "./graph-relevance.js"
import { effectiveValidFrom } from "./hydrate-phases.js"
import { markdownLines } from "./knowledge-chunks.js"
import {
  isAgentInstructionPath,
  isLinkedRepositoryDeclaration,
  isMarkdownPath,
  parseSimpleFrontMatter,
} from "./layout.js"
import {
  mirrorUnitKind,
  referenceLinks,
  WORKSPACE_LINK_SCHEME,
} from "./mirror-units.js"
import { pullRequestChangedClaims } from "./pull-request-changes.js"
import { normalizeWorkspaceRepositoryUrl } from "./slug.js"
import {
  closingPullRequests,
  type DocumentTimes,
  documentTimes,
} from "./source-time.js"

export function servingIdForKnowledgePath(
  workspaceId: string,
  path: string,
): string {
  const normalized = path.replace(/^\/+/, "").replaceAll("\\", "/")
  const digest = createHash("sha256")
    .update(`${workspaceId}\0${normalized}`)
    .digest()
    .subarray(0, 16)
  return `kn_${base32nopad.encode(digest).toLowerCase()}`
}

export type HydrateClaim = {
  to: string
  predicate: string | null
  confidence: number | null
  validFrom: string | null
  validTo: string | null
  source: string | null
}

/**
 * True when a claim of the `claims` front matter has an `evidence` mapping.
 * Each claim that the ingestion v2 schema accepts has one (CTX-1100).
 */
export function claimHasEvidence(claim: unknown): boolean {
  if (!claim || typeof claim !== "object") return false
  const { evidence } = claim as { evidence?: unknown }
  return (
    typeof evidence === "object" &&
    evidence !== null &&
    !Array.isArray(evidence)
  )
}

/**
 * The `source` of a unit that hydrate makes from the main-era knowledge in
 * Postgres, not from git. Such a unit is read-only.
 */
export const LEGACY_UNIT_SOURCE = "legacy"

export type HydrateUnit = {
  path: string
  servingId: string
  /**
   * Front-matter `kind` (graph ontology), else the kind of a connector-mirror
   * path; absent for plain knowledge files.
   */
  kind?: string | null
  body: string
  links: string[]
  claims: HydrateClaim[]
  confidence?: number | null
  /** Front-matter `generated_by`: the owner of a generated file. */
  generatedBy?: string | null
  /** True when a claim of the `claims` front matter has no `evidence` mapping. */
  hasClaimWithoutEvidence?: boolean
  /** Front-matter `title`, else the text of the first Markdown heading. */
  title: string | null
  /** The connector root of a mirror path (`linear`, …), else `authored`. */
  source: string
  /**
   * Front-matter `merged` of a pull request mirror file. A missing value
   * means not merged.
   */
  merged?: boolean
  /**
   * The state of the file in its source: `merged` when the front-matter
   * `merged` is true (a pull request mirror file), else the front-matter
   * `state`, for example `open` or `closed`. Null when the file states none.
   */
  state?: string | null
  /**
   * ISO time of the last change: the source's own time of a mirror file
   * (`sourceTimes.updatedAt`), else the time of the last commit that
   * changed the path, when known.
   */
  updatedAt: string | null
  /**
   * The times that the file states itself (`documentTimes`). Its
   * `createdAt` is the `valid_from` of each claim with no time of its own;
   * when null, the introducing commit gives the time. Absent on a unit that
   * is not from a Git file.
   */
  sourceTimes?: DocumentTimes
  /**
   * The time from which a link of the body to a Workspace path is valid, by
   * the path. A GitHub issue links to each pull request that closed it from
   * `closedAt` (CTX-1516). A link with no entry has no time.
   */
  linkValidFrom?: Record<string, string>
  /** File line of the first body line, after front matter. Read from Git only. */
  bodyStartLine?: number
}

export const HYDRATE_SKIP_REASONS = [
  "malformed",
  "duplicate_repository",
  "merge_conflict",
] as const

export type HydrateSkip = {
  path: string
  reason: (typeof HYDRATE_SKIP_REASONS)[number]
  /**
   * `legacy-overlay`: the file is not in Git. It is a read-only file that
   * hydrate builds from the database for knowledge from before Workspaces.
   */
  source?: "legacy-overlay"
}

/**
 * True when the text has a Git conflict, outside fenced code blocks: a
 * `<<<<<<< ` line, then a `=======` line, then a `>>>>>>> ` line.
 */
function hasConflictMarkers(content: string): boolean {
  let fence: { char: string; length: number } | null = null
  let stage = 0
  for (const line of content.split("\n")) {
    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.replace(/\r$/, ""))
    if (fence) {
      if (
        opening &&
        opening[1]?.[0] === fence.char &&
        opening[1].length >= fence.length &&
        opening[2]?.trim() === ""
      ) {
        fence = null
      }
      continue
    }
    if (opening && !(opening[1]?.[0] === "`" && opening[2]?.includes("`"))) {
      fence = { char: opening[1]?.[0] ?? "`", length: opening[1]?.length ?? 3 }
      continue
    }
    if (stage === 0 && /^<{7} /.test(line)) stage = 1
    else if (stage === 1 && /^={7}\r?$/.test(line)) stage = 2
    else if (stage === 2 && /^>{7} /.test(line)) return true
  }
  return false
}

const MD_LINK = /\[([^\]]*)\]\(([^)]+)\)/g

/** One linked repository that the GitHub sources of a revision declare. */
type HydrateLinkedRepository = {
  path: string
  git: string
  /** The branch or tag of the entry; null is the default branch. */
  branch: string | null
  /** The GitHub connection of the source entry. */
  connectionId: string
}

export function hydrateKnowledgeTree(input: {
  workspaceId: string
  /** The Workspace repository. A GitHub source that names it links nothing. */
  workspaceUrl?: string
  files: ReadonlyArray<{
    path: string
    content: string
    lastCommitTimestamp?: string
  }>
  /**
   * The text of `.ctxpipe/sources.yaml`, or null. Its GitHub sources and the
   * GitHub source files in `sourceFiles` are the only links of
   * the Workspace (ADR-050).
   */
  sourcesFile?: string | null
  /**
   * Compare the `.md` extension and the agent instruction names without case,
   * as the knowledge plane does (CTX-1730). The old stack leaves it off.
   */
  anyCase?: boolean
  /** Every blob under `sources/` (`splitSourcesTree`). Its GitHub sources link. */
  sourceFiles?: ReadonlyArray<SourceFileBlob>
  /** The org's GitHub connection ids. A source with another id links nothing. */
  githubConnectionIds?: ReadonlySet<string>
  /**
   * The source rows of the previous projected revision. They decide which
   * source links a repository that two sources name, as in the projection.
   */
  previousSourceRows?: ReadonlyArray<PreviousSourceRow>
  /**
   * The GitHub repository renames of the Workspace (CTX-1752): a source
   * that follows a rename links the same repository, as in the projection.
   */
  repositoryRenames?: readonly RepositoryRename[]
  /**
   * Hosts of the org's Confluence connections. A Confluence URL on another
   * host makes no edge.
   */
  confluenceSiteHosts?: ReadonlySet<string>
  /**
   * Make a `FROM_SOURCE` claim for each source path of the front matter,
   * whether the source file is in `files` or not. The knowledge plane
   * parses one file alone, so its rows do not depend on other files
   * (CTX-1400).
   */
  claimAllSources?: boolean
}): {
  units: HydrateUnit[]
  skipped: HydrateSkip[]
  linked: HydrateLinkedRepository[]
} {
  const units: HydrateUnit[] = []
  const attributes = new Map<string, Record<string, unknown>>()
  const skipped: HydrateSkip[] = []
  const linked: HydrateLinkedRepository[] = []
  const seenLinked = new Set<string>(
    input.workspaceUrl
      ? [normalizeWorkspaceRepositoryUrl(input.workspaceUrl)]
      : [],
  )

  for (const file of input.files) {
    const path = file.path.replace(/^\/+/, "")
    // A `repositories/*.md` file links nothing since ADR-050 (the upgrade
    // moves it into the sources file), and it is not a knowledge unit.
    if (
      isLinkedRepositoryDeclaration(input.anyCase ? path.toLowerCase() : path)
    )
      continue
    if (!isMarkdownPath(path, { anyCase: input.anyCase })) continue
    // The write workflow commits Git conflict markers when the model cannot
    // merge a Markdown file. Such a file holds two versions, so it is not
    // knowledge, and the user must see it.
    if (hasConflictMarkers(file.content)) {
      skipped.push({ path, reason: "merge_conflict" })
      continue
    }
    if (isAgentInstructionPath(path, { anyCase: input.anyCase })) continue

    const parsed = parseSimpleFrontMatter(file.content)
    if (parsed.malformed) {
      skipped.push({ path, reason: "malformed" })
      continue
    }

    attributes.set(path, parsed.attributes)
    const sourceTimes = documentTimes({
      path,
      attributes: parsed.attributes,
      body: parsed.body,
    })
    units.push({
      path,
      servingId: servingIdForKnowledgePath(input.workspaceId, path),
      // A source file has no `kind` key (ADR-050); its folder sets the kind.
      kind: path.startsWith(SOURCES_FOLDER_PREFIX)
        ? "Source"
        : typeof parsed.attributes.kind === "string" &&
            parsed.attributes.kind.trim()
          ? parsed.attributes.kind.trim()
          : mirrorUnitKind(path),
      body: parsed.body,
      links: markdownLinks(parsed.body),
      claims: parseClaims(parsed.attributes.claims),
      confidence: parseOptionalNumber(parsed.attributes.confidence),
      generatedBy:
        typeof parsed.attributes.generated_by === "string"
          ? parsed.attributes.generated_by
          : null,
      hasClaimWithoutEvidence:
        Array.isArray(parsed.attributes.claims) &&
        parsed.attributes.claims.some((claim) => !claimHasEvidence(claim)),
      title: unitTitle(parsed.attributes.title, parsed.body),
      source: connectorMirrorRoot(path) ?? "authored",
      merged: parsed.attributes.merged === true,
      state:
        parsed.attributes.merged === true
          ? "merged"
          : typeof parsed.attributes.state === "string"
            ? parsed.attributes.state
            : null,
      updatedAt: sourceTimes.updatedAt ?? file.lastCommitTimestamp ?? null,
      sourceTimes,
      bodyStartLine: file.content
        .slice(0, file.content.length - parsed.body.length)
        .split("\n").length,
    })
  }

  const references = referenceLinks({
    units: units.map((unit) => ({
      ...unit,
      attributes: attributes.get(unit.path) ?? {},
    })),
    workspaceUrl: input.workspaceUrl,
    confluenceSiteHosts: input.confluenceSiteHosts,
    resolveLink: resolveHydrateLink,
  })
  for (const unit of units) {
    const extra = references.get(unit.path)
    if (extra) unit.links.push(...extra)
  }
  // An issue links to each mirrored pull request that closed it from the
  // time of the close (CTX-1516), as on the plane. A Linear issue names its
  // pull requests only in the front matter, so the link starts here
  // (CTX-1526).
  const pathOfUrl = new Map(
    units.flatMap((unit) => {
      const url = attributes.get(unit.path)?.url
      return typeof url === "string" ? [[url, unit.path] as const] : []
    }),
  )
  for (const unit of units) {
    const closing = closingPullRequests(attributes.get(unit.path) ?? {})
    for (const url of closing?.urls ?? []) {
      const path = pathOfUrl.get(url)
      if (!closing || !path) continue
      unit.linkValidFrom = { ...unit.linkValidFrom, [path]: closing.closedAt }
      const link = `${WORKSPACE_LINK_SCHEME}${path}`
      if (!unit.links.includes(link)) unit.links.push(link)
    }
  }
  // Each GitHub repository of the Workspace, from every connection. The
  // CHANGED lookup uses all of them; `linked` keeps the connected ones.
  const sourceFiles =
    input.sourceFiles ??
    input.files
      .filter((file) => file.path.startsWith(SOURCES_FOLDER_PREFIX))
      .map((file) => ({ path: file.path, text: file.content }))
  const repositories = githubSourceRepositories(
    input.sourcesFile ?? null,
    null,
    sourceFiles,
    {
      previousRows: input.previousSourceRows,
      workspaceUrl: input.workspaceUrl,
      renames: input.repositoryRenames,
    },
  )
  const changes = pullRequestChangedClaims(
    units.map((unit) => ({
      ...unit,
      attributes: attributes.get(unit.path) ?? {},
    })),
    sourceFileRepositories(
      repositories,
      plainGitSources(sourceFiles, {
        previousRows: input.previousSourceRows,
        workspaceUrl: input.workspaceUrl,
      }),
    ),
  )
  for (const unit of units) unit.claims.push(...(changes.get(unit.path) ?? []))
  const sourcePaths = new Set(
    units
      .filter((unit) => unit.path.startsWith(SOURCES_FOLDER_PREFIX))
      .map((unit) => unit.path),
  )
  for (const unit of units) {
    unit.claims.push(
      ...fromSourceClaims(
        attributes.get(unit.path) ?? {},
        input.claimAllSources ? null : sourcePaths,
      ),
    )
  }

  // A repository that an earlier entry or the Workspace names is not a skip.
  const connectionIds = input.githubConnectionIds ?? new Set()
  for (const source of repositories) {
    if (!connectionIds.has(source.connectionId)) continue
    if (seenLinked.has(source.gitUrl)) continue
    seenLinked.add(source.gitUrl)
    linked.push({
      path: source.path,
      git: source.gitUrl,
      branch: source.ref,
      connectionId: source.connectionId,
    })
  }

  return { units, skipped, linked }
}

/**
 * The source file path that one `sources` entry names (ADR-050), from the
 * Workspace root. A URL, another path or a value that is not text gives null.
 */
export function sourcePathOf(entry: unknown): string | null {
  if (typeof entry !== "string") return null
  const path = resolveHydrateLink("", entry.trim())
  return path.startsWith(SOURCES_FOLDER_PREFIX) ? path : null
}

/** The source file paths in the `sources` front matter of a unit. */
function sourcePathsOf(attributes: Record<string, unknown>): string[] {
  const raw = attributes.sources
  if (!Array.isArray(raw)) return []
  return raw.flatMap((entry) => sourcePathOf(entry) ?? [])
}

/**
 * One `FROM_SOURCE` claim for each path in the `sources` front matter that
 * names a source file (ADR-050). A URL or another path makes no claim. With
 * `sourcePaths`, only a source file of that set makes a claim; with null,
 * each source path makes one, whether the file exists or not.
 */
function fromSourceClaims(
  attributes: Record<string, unknown>,
  sourcePaths: ReadonlySet<string> | null,
): HydrateClaim[] {
  const targets = new Set(
    sourcePathsOf(attributes).filter(
      (path) => !sourcePaths || sourcePaths.has(path),
    ),
  )
  return [...targets].map((path) => ({
    to: `${WORKSPACE_LINK_SCHEME}${path}`,
    predicate: FROM_SOURCE_PREDICATE,
    confidence: 1,
    validFrom: null,
    validTo: null,
    source: "git",
  }))
}

function unitTitle(frontMatterTitle: unknown, body: string): string | null {
  if (typeof frontMatterTitle === "string" && frontMatterTitle.trim())
    return frontMatterTitle.trim()
  return markdownLines(body).find((line) => line.heading)?.heading ?? null
}

export function applyEffectiveValidFromToUnits(
  units: readonly HydrateUnit[],
  introducingCommits: ReadonlyMap<string, string>,
): HydrateUnit[] {
  return units.map((unit) => ({
    ...unit,
    claims: unit.claims.map((claim) => ({
      ...claim,
      validFrom: effectiveValidFrom({
        recorded: claim.validFrom,
        sourceTime: unit.sourceTimes?.createdAt ?? null,
        introducingCommitTimestamp: introducingCommits.get(unit.path) ?? null,
      }),
    })),
  }))
}

export function hydrateUnitsToProjectionClaims(
  units: readonly HydrateUnit[],
  introducingCommitTimestamp?: string | null,
): Array<{
  id: string
  subjectId: string
  objectId: string
  subjectKind: string
  objectKind: string
  predicate: string
  status: string
  aggregatedConfidence: number
  sourceCount: number
  lastObservedAt: string
  validFrom: string | null
  validTo: string | null
  source: string | null
}> {
  const byPath = new Map(units.map((unit) => [unit.path, unit]))
  const claims: Array<{
    id: string
    subjectId: string
    objectId: string
    subjectKind: string
    objectKind: string
    predicate: string
    status: string
    aggregatedConfidence: number
    sourceCount: number
    lastObservedAt: string
    validFrom: string | null
    validTo: string | null
    source: string | null
  }> = []
  for (const unit of units) {
    for (const relation of unitRelations(unit)) {
      const object = byPath.get(relation.target)
      if (!object) continue
      const isClaim = relation.from === "claim"
      const validFrom = isClaim
        ? effectiveValidFrom({
            recorded: relation.validFrom,
            sourceTime: unit.sourceTimes?.createdAt ?? null,
            introducingCommitTimestamp: introducingCommitTimestamp ?? null,
          })
        : relation.validFrom
      claims.push({
        id: isClaim
          ? `${unit.servingId}:${relation.index}`
          : `${unit.servingId}:link:${relation.index}`,
        subjectId: unit.servingId,
        objectId: object.servingId,
        subjectKind: "KnowledgeUnit",
        objectKind: "KnowledgeUnit",
        predicate: relation.predicate,
        status: "active",
        aggregatedConfidence: relation.confidence,
        sourceCount: 1,
        lastObservedAt: validFrom ?? "1970-01-01T00:00:00.000Z",
        validFrom,
        validTo: relation.validTo,
        source: relation.source,
      })
    }
  }
  return claims
}

/** One outgoing relation of a unit, before its target is looked up. */
type UnitRelation = {
  /** A claim of the front matter, or a link of the body or the mirror. */
  from: "claim" | "link"
  /** The index of the claim in `claims`, or of the link in `links`. */
  index: number
  /** The Workspace path of the target. */
  target: string
  predicate: string
  confidence: number
  validFrom: string | null
  validTo: string | null
  source: string | null
}

/**
 * The outgoing relations of one unit: its claims, then one `LINKS_TO` for
 * each link target. The targets are paths, and no target needs to exist.
 */
export function unitRelations(unit: HydrateUnit): UnitRelation[] {
  const dir = unit.path.split("/").slice(0, -1).join("/")
  const linkTargets = unit.links.map((href) => resolveHydrateLink(dir, href))
  const bodyTargets = new Set(linkTargets)
  const relations: UnitRelation[] = []
  for (const [index, claim] of unit.claims.entries()) {
    const target = resolveHydrateLink(dir, claim.to)
    if (!target) continue
    // A predicate-less claim adds no second layer over the permanent body link.
    if (!claim.predicate && bodyTargets.has(target)) continue
    relations.push({
      from: "claim",
      index,
      target,
      predicate: claim.predicate || "LINKS_TO",
      confidence: claim.confidence ?? unit.confidence ?? 0.5,
      validFrom: claim.validFrom,
      validTo: claim.validTo,
      source: claim.source,
    })
  }
  const linked = new Set<string>()
  for (const [index, target] of linkTargets.entries()) {
    if (!target || linked.has(target)) continue
    linked.add(target)
    relations.push({
      from: "link",
      index,
      target,
      predicate: "LINKS_TO",
      confidence: 1,
      validFrom: unit.linkValidFrom?.[target] ?? null,
      validTo: null,
      source: "git",
    })
  }
  return relations
}

export function resolveHydrateLink(fromDir: string, href: string): string {
  // Hydrate writes a resolved reference as `workspace:<path>`.
  if (href.startsWith(WORKSPACE_LINK_SCHEME)) {
    return href.slice(WORKSPACE_LINK_SCHEME.length)
  }
  const cleaned = href.split("#")[0] ?? href
  if (!cleaned || cleaned.startsWith("http:") || cleaned.startsWith("https:")) {
    return ""
  }
  const parts = (fromDir ? `${fromDir}/${cleaned}` : cleaned).split("/")
  const resolved: string[] = []
  for (const part of parts) {
    if (!part || part === ".") continue
    if (part === "..") {
      resolved.pop()
      continue
    }
    resolved.push(part)
  }
  return resolved.join("/")
}

export function displayNameFromAgentsMarkdown(raw: string): string | null {
  const parsed = parseSimpleFrontMatter(raw)
  if (parsed.malformed) return null
  const name =
    typeof parsed.attributes.name === "string"
      ? parsed.attributes.name.trim()
      : ""
  return name || null
}

function parseOptionalNumber(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw
  if (typeof raw === "string" && raw.trim() !== "") {
    const parsed = Number(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function parseClaims(raw: unknown): HydrateClaim[] {
  if (!Array.isArray(raw)) return []
  const claims: HydrateClaim[] = []
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const row = item as Record<string, unknown>
    const to = typeof row.to === "string" ? row.to.trim() : ""
    if (!to) continue
    claims.push({
      to,
      predicate: typeof row.predicate === "string" ? row.predicate : null,
      confidence: typeof row.confidence === "number" ? row.confidence : null,
      validFrom: typeof row.valid_from === "string" ? row.valid_from : null,
      validTo: typeof row.valid_to === "string" ? row.valid_to : null,
      source: typeof row.source === "string" ? row.source : null,
    })
  }
  return claims
}

export function markdownLinks(body: string): string[] {
  const links: string[] = []
  for (const match of body.matchAll(MD_LINK)) {
    const href = match[2]?.trim()
    if (!href || href.startsWith("http:") || href.startsWith("https:")) continue
    if (href.startsWith("#")) continue
    links.push(href.split("#")[0] ?? href)
  }
  return links
}
