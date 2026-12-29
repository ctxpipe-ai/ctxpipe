import { posix, win32 } from "node:path"

import type { FileChange } from "../../knowledge-store/knowledge-store.js"
import { log } from "../../observability/logger.js"
import { parseGithubPrFiles } from "../../services/github/pull-request-mirror/converter.js"
import { GITHUB_PR_LIST_MAX } from "../../services/github/pull-request-mirror/types.js"
import { bitbucketRepositorySchema } from "../workspace-sources/providers/bitbucket.js"
import { githubRepositoryNameSchema } from "../workspace-sources/providers/github.js"
import { gitlabProjectPathSchema } from "../workspace-sources/providers/gitlab.js"
import { normalizeValidityBound } from "./hydrate-phases.js"
import { type HydrateClaim, sourcePathOf } from "./hydrate.js"
import {
  githubMirrorRepository,
  WORKSPACE_LINK_SCHEME,
} from "./mirror-units.js"
import { normalizeWorkspaceRepositoryUrl } from "./slug.js"

/**
 * `PullRequest CHANGED <unit>` claims from the GitHub pull request mirror
 * (CTX-657) and the GitLab merge request mirror (ADR-085). Hydrate matches each changed file of a merged pull request to
 * the package units (Service, App, Library) of the same repository. The
 * host writes `root` on these units; the model never writes it. The deepest
 * root that holds the file wins. A file outside every root changes the
 * Repository unit only. The claim is valid from the merge date.
 */

const PACKAGE_KINDS: ReadonlySet<string> = new Set([
  "Service",
  "App",
  "Library",
])

type Unit = {
  path: string
  kind?: string | null
  attributes: Record<string, unknown>
}

type Target = { path: string; root: string | null }

export function pullRequestChangedClaims(
  units: readonly Unit[],
  /**
   * Path of each GitHub or plain git source file → its repository URL. A `sources` value
   * is a source path (ADR-050) or, in a unit written before, a URL.
   */
  sourceRepositories: ReadonlyMap<string, string> = new Map(),
): Map<string, HydrateClaim[]> {
  let invalidRoots = 0
  const targets = new Map<string, Target[]>()
  for (const unit of units) {
    const target = changeTargetOf(unit, sourceRepositories)
    if (target === "invalid_root") invalidRoots++
    if (!target || target === "invalid_root") continue
    for (const key of target.repositories) {
      const list = targets.get(key) ?? []
      list.push({ path: unit.path, root: target.root })
      targets.set(key, list)
    }
  }

  if (invalidRoots > 0) {
    log.warn({
      step: "pull_request_changes.invalid_root",
      message: "Ignored invalid package roots",
      invalidRoots,
    })
  }

  const claims = new Map<string, HydrateClaim[]>()
  for (const unit of units) {
    if (unit.kind !== "PullRequest") continue
    const pull = mergedPullRequest(unit.attributes)
    if (!pull) continue
    const candidates = targets.get(pull.repositoryUrl) ?? []
    const changed = new Set<string>()
    for (const file of pull.paths) {
      let depth = -1
      let hits: string[] = []
      for (const target of candidates) {
        if (target.root === null || !holds(target.root, file)) continue
        const d = target.root === "" ? 0 : target.root.split("/").length
        if (d > depth) {
          depth = d
          hits = [target.path]
        } else if (d === depth) hits.push(target.path)
      }
      if (!hits.length)
        hits = candidates.filter((t) => t.root === null).map((t) => t.path)
      for (const path of hits) changed.add(path)
    }
    if (!changed.size) continue
    claims.set(
      unit.path,
      [...changed].map((path) => ({
        to: `${WORKSPACE_LINK_SCHEME}${path}`,
        predicate: "CHANGED",
        confidence: 1,
        validFrom: pull.mergedAt,
        validTo: null,
        source: pull.repositoryUrl.startsWith("https://gitlab.com/")
          ? "gitlab"
          : pull.repositoryUrl.startsWith("https://bitbucket.org/")
            ? "bitbucket"
            : "github",
      })),
    )
  }
  return claims
}

/**
 * How a `CHANGED` claim can name `unit`: the repository URLs of its sources
 * and its root (null for a Repository unit). Only a package unit (Service,
 * App, Library) that `ctxpipe-extract` wrote, with one source and a valid
 * root, and a Repository unit can be named. `invalid_root` is a package with
 * a `root` value that is not a root. Null for any other unit.
 */
export function changeTargetOf(
  unit: Unit,
  /** Path of each GitHub or plain git source file → its repository URL. */
  sourceRepositories: ReadonlyMap<string, string>,
): { repositories: string[]; root: string | null } | "invalid_root" | null {
  const isPackage = PACKAGE_KINDS.has(unit.kind ?? "")
  if (!isPackage && unit.kind !== "Repository") return null
  if (isPackage && unit.attributes.generated_by !== "ctxpipe-extract")
    return null
  if (
    isPackage &&
    (!Array.isArray(unit.attributes.sources) ||
      unit.attributes.sources.length !== 1)
  )
    return null
  const root = isPackage ? sourceRoot(unit.attributes.root) : null
  if (isPackage && root === null)
    return unit.attributes.root === undefined ? null : "invalid_root"
  return {
    root,
    repositories: sourceRepositoriesOf(unit.attributes, sourceRepositories),
  }
}

/**
 * The repository URL of each `sources` entry of a unit: the repository of
 * its source file, else the entry as a URL (a unit written before ADR-050).
 */
export function sourceRepositoriesOf(
  attributes: Record<string, unknown>,
  /** Path of each GitHub or plain git source file → its repository URL. */
  sourceRepositories: ReadonlyMap<string, string>,
): string[] {
  return stringList(attributes.sources).map((source) => {
    const path = sourcePathOf(source)
    return (
      (path && sourceRepositories.get(path)) ??
      normalizeWorkspaceRepositoryUrl(source)
    )
  })
}

/** `.` names the repository top; null when the value is not a root. */
function sourceRoot(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const value = raw.trim()
  if (
    !value ||
    posix.isAbsolute(value) ||
    win32.isAbsolute(value) ||
    value
      .split(/[\\/]/)
      .some((segment) => segment === ".." || segment === ".git")
  )
    return null
  const root = value.replace(/^\.\/+/, "").replace(/\/+$/, "")
  return root === "." ? "" : root
}

function holds(root: string, file: string): boolean {
  return root === "" || file === root || file.startsWith(`${root}/`)
}

function stringList(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === "string")
    : []
}

/**
 * The fields of a pull request mirror file, else null. A person can write
 * such a file too, so its repository name and its files have the limits of
 * the mirror.
 */
function mirroredPullRequest(attributes: Record<string, unknown>) {
  const repository = githubRepositoryNameSchema.safeParse(attributes.repository)
  if (
    attributes.type !== "pull_request" ||
    attributes.source === "bitbucket" ||
    !repository.success
  )
    return null
  const repositoryUrl = `https://github.com/${repository.data.toLowerCase()}`
  // A name such as `acme/shop.git` must not stand for `acme/shop`.
  if (normalizeWorkspaceRepositoryUrl(repositoryUrl) !== repositoryUrl)
    return null
  return {
    repositoryUrl,
    merged: attributes.merged === true,
    files: parseGithubPrFiles(attributes.files).slice(0, GITHUB_PR_LIST_MAX),
  }
}

/** The fields of a GitLab merge request mirror file, else null. */
function mirroredMergeRequest(attributes: Record<string, unknown>) {
  const project = gitlabProjectPathSchema.safeParse(attributes.repository)
  if (
    attributes.source !== "gitlab" ||
    attributes.type !== "merge_request" ||
    !project.success
  )
    return null
  return {
    repositoryUrl: `https://gitlab.com/${project.data.toLowerCase()}`,
    merged: attributes.merged === true,
    files: stringList(attributes.files)
      .slice(0, GITHUB_PR_LIST_MAX)
      .map((path) => ({ path, previousPath: undefined })),
  }
}

/** The fields of a Bitbucket pull request mirror file, else null. */
function mirroredBitbucketPullRequest(attributes: Record<string, unknown>) {
  const repository = bitbucketRepositorySchema.safeParse(attributes.repository)
  if (
    attributes.source !== "bitbucket" ||
    attributes.type !== "pull_request" ||
    !repository.success
  )
    return null
  return {
    repositoryUrl: `https://bitbucket.org/${repository.data.toLowerCase()}`,
    merged: attributes.merged === true,
    files: stringList(attributes.files)
      .slice(0, GITHUB_PR_LIST_MAX)
      .map((path) => ({ path, previousPath: undefined })),
  }
}

/** The fields of a merged pull or merge request mirror file, else null. */
export function mergedPullRequest(attributes: Record<string, unknown>): {
  repositoryUrl: string
  mergedAt: string
  paths: string[]
} | null {
  const pull =
    mirroredPullRequest(attributes) ??
    mirroredMergeRequest(attributes) ??
    mirroredBitbucketPullRequest(attributes)
  if (!pull?.merged) return null
  const mergedAt =
    attributes.mergedAt instanceof Date
      ? attributes.mergedAt.toISOString()
      : attributes.mergedAt
  if (typeof mergedAt !== "string" || !mergedAt.trim()) return null
  return {
    repositoryUrl: pull.repositoryUrl,
    mergedAt,
    paths: pull.files.flatMap(({ path, previousPath }) =>
      previousPath ? [path, previousPath] : [path],
    ),
  }
}

/**
 * The files that a pull request mirror file says it changed, for
 * `file_history` (ADR-051 section 13): merged, open, or closed without a merge.
 * Empty for any other file. A list that stops at the limit of the mirror
 * ends with a change of the empty path.
 */
export function pullRequestFileChanges(
  path: string,
  attributes: Record<string, unknown>,
): FileChange[] {
  const pull = mirroredPullRequest(attributes)
  // Any file can state the kind and the front matter of a pull request. Only
  // a file of the mirror folder of that repository is one.
  if (
    !pull ||
    !/^github\/pulls\/.*\/\d+--\d+\.md$/.test(path) ||
    githubMirrorRepository(path) !== pull.repositoryUrl
  )
    return []
  const time = (value: unknown) => {
    const text = value instanceof Date ? value.toISOString() : value
    const bound = typeof text === "string" ? normalizeValidityBound(text) : null
    return bound === null ? null : new Date(bound)
  }
  const changedAt = time(
    (pull.merged && attributes.mergedAt) || attributes.updatedAt,
  )
  if (!changedAt) return []
  const change = {
    repository: pull.repositoryUrl,
    // The sync writes no open pull request (`shouldMirrorGithubPullRequest`),
    // but a mirror file can state one.
    state: pull.merged
      ? "merged"
      : attributes.state === "open"
        ? "open"
        : "closed",
    openedAt: time(attributes.createdAt) ?? changedAt,
    changedAt,
    status: "",
    previousPath: "",
  } as const
  // `file_history` takes a path of at most 1,024 characters.
  const long = (path = "") => path.length > 1_024
  const changes: FileChange[] = pull.files
    .filter((file) => !long(file.path) && !long(file.previousPath))
    .map((file) => ({ ...change, ...file }))
  return pull.files.length === GITHUB_PR_LIST_MAX
    ? [...changes, { ...change, path: "" }]
    : changes
}
