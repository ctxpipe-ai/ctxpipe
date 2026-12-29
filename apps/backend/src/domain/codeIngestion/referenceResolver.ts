import { isConnectorMirrorPath } from "./connectorMirrorPaths.js"

/**
 * Reference resolver (ADR-033): the one place that turns provider URLs,
 * identifiers and repo paths into graph deduplication keys. Every extractor
 * uses these builders so images of the same real-world thing coincide.
 *
 * Pure functions only.
 */

/**
 * `ghn:<owner>/<repo>#<number>` for a GitHub issue or pull request URL.
 * GitHub numbers issues and pull requests from one sequence, so both URL
 * forms of one number give the same key. Owner and repository are
 * case-insensitive.
 */
export function githubIssueOrPullDedupKey(rawUrl: string): string | null {
  let url: URL
  try {
    url = new URL(rawUrl.trim())
  } catch {
    return null
  }
  if (url.hostname.toLowerCase() !== "github.com") return null
  const [owner, repo, kind, number] = url.pathname.split("/").filter(Boolean)
  if (
    !owner ||
    !repo ||
    (kind !== "issues" && kind !== "pull") ||
    !number ||
    !/^\d+$/.test(number)
  )
    return null
  return `ghn:${owner.toLowerCase()}/${repo.toLowerCase()}#${Number(number)}`
}

/** The key of an item of a GitLab project or group: `!` a merge request, `#` an issue, `&` an epic. */
export function gitlabItemKey(
  path: string,
  sigil: "!" | "#" | "&",
  iid: string | number,
): string {
  return `gl:${path.toLowerCase()}${sigil}${Number(iid)}`
}

/**
 * The key of a merge request, issue or epic URL on gitlab.com. Each project
 * numbers its merge requests and its issues apart. GitLab gives an issue and
 * an epic a `work_items` URL too.
 */
export function gitlabItemDedupKey(rawUrl: string): string | null {
  if (!URL.canParse(rawUrl.trim())) return null
  const url = new URL(rawUrl.trim())
  if (url.hostname.toLowerCase() !== "gitlab.com") return null
  const [, group, path, kind, iid] =
    /^\/(groups\/)?(.+?)\/-\/(merge_requests|issues|work_items|epics)\/(\d+)(?:\/|$)/.exec(
      url.pathname,
    ) ?? []
  if (!path || !kind || !iid) return null
  if (group)
    return kind === "epics" || kind === "work_items"
      ? gitlabItemKey(path, "&", iid)
      : null
  if (kind === "epics") return null
  return gitlabItemKey(path, kind === "merge_requests" ? "!" : "#", iid)
}

/** The key of a pull request of a Bitbucket repository (`<workspace>/<name>`). */
export function bitbucketPullRequestKey(
  repository: string,
  id: string | number,
): string {
  return `bb:${repository.toLowerCase()}#${Number(id)}`
}

/** The key of a pull request URL on bitbucket.org. */
export function bitbucketPullRequestDedupKey(rawUrl: string): string | null {
  if (!URL.canParse(rawUrl.trim())) return null
  const url = new URL(rawUrl.trim())
  if (url.hostname.toLowerCase() !== "bitbucket.org") return null
  const [, repository, id] =
    /^\/([\w-]+\/[\w.-]+)\/pull-requests\/(\d+)(?:\/|$)/.exec(url.pathname) ??
    []
  return repository && id ? bitbucketPullRequestKey(repository, id) : null
}

/** `prq:${sourceRepositoryId}:${number}`; falls back to the GitHub name when unresolved. */
export function pullRequestDedupKey(input: {
  sourceRepositoryId?: string | null
  repository: string
  number: number
}): string {
  const scope = input.sourceRepositoryId ?? `github:${input.repository}`
  return `prq:${scope}:${input.number}`
}

/** Unconnected GitHub identities — dropped in `finalizeExtractedReferences`. */
export function isUnresolvedProviderIdentity(key: string): boolean {
  return key.startsWith("prq:github:") || key.startsWith("fil:github:")
}

/**
 * Repo-relative path used as File identity. Rejects HTTP routes, `..`,
 * and connector warehouse prefixes so PR extract and source extract join.
 */
export function asLocatedPath(value: unknown): string | null {
  if (typeof value !== "string") return null
  let path = value.replace(/\\/g, "/").trim()
  while (path.startsWith("./")) path = path.slice(2)
  if (path.length === 0 || path === ".") return null
  if (path.startsWith("/") || path.startsWith("../")) return null
  if (path.split("/").includes("..")) return null
  if (isConnectorMirrorPath(path)) return null
  return path
}

const LINEAR_IDENTIFIER = /^([A-Z][A-Z0-9]{0,9})-(\d+)$/

export function normalizeLinearIdentifier(value: string): string | null {
  const trimmed = value.trim().toUpperCase()
  return LINEAR_IDENTIFIER.test(trimmed) ? trimmed : null
}

/** Linear issue identity is org-scoped: `iss:linear:${IDENTIFIER}`. */
export function issueDedupKey(identifier: string): string {
  const normalized = normalizeLinearIdentifier(identifier)
  if (!normalized) throw new Error(`Invalid Linear identifier "${identifier}"`)
  return `iss:linear:${normalized}`
}

/**
 * The start of the key of a Linear entity by its id (CTX-1716). The store
 * reads a key target with this start that names no document as no relation.
 */
export const LINEAR_ID_KEY_PREFIX = "ent:linear:"

/**
 * The key of a Linear entity by its id, for example a label, a project, a
 * team or an issue: `ent:linear:${id}`. A Linear id is a UUID, so the key
 * holds no Linear workspace. A value that is not text, or is blank, gives
 * null.
 */
export function linearIdDedupKey(id: unknown): string | null {
  return typeof id === "string" && id.trim()
    ? `${LINEAR_ID_KEY_PREFIX}${id.trim().toLowerCase()}`
    : null
}

export function parseLinearIssueUrl(rawUrl: string): string | null {
  let url: URL
  try {
    url = new URL(rawUrl.trim())
  } catch {
    return null
  }
  if (url.hostname.toLowerCase() !== "linear.app") return null
  const parts = url.pathname.split("/").filter(Boolean)
  const issueIndex = parts.indexOf("issue")
  const identifier = issueIndex >= 0 ? parts[issueIndex + 1] : undefined
  return identifier ? normalizeLinearIdentifier(identifier) : null
}

/**
 * Bare identifiers (`ENG-123`) in free text, restricted to known team keys so
 * `UTF-8`, `SHA-256`, `ISO-8601` never match. Returns distinct, normalized.
 */
export function findLinearIdentifiers(
  text: string,
  teamKeys: ReadonlyArray<string>,
): string[] {
  const keys = [...new Set(teamKeys.map((key) => key.toUpperCase()))].filter(
    (key) => /^[A-Z][A-Z0-9]{0,9}$/.test(key),
  )
  if (keys.length === 0 || text.length === 0) return []
  const pattern = new RegExp(`\\b(${keys.join("|")})-(\\d+)\\b`, "gi")
  const found = new Set<string>()
  for (const match of text.matchAll(pattern)) {
    const identifier = normalizeLinearIdentifier(`${match[1]}-${match[2]}`)
    if (identifier) found.add(identifier)
  }
  return [...found]
}

/**
 * A Linear entity URL other than an issue, `https://linear.app/{ws}/{type}/{slug}`
 * (project, document, initiative), → `lin:${type}:${slug}`. Later path
 * segments such as `/overview` do not change the key.
 */
export function parseLinearEntityUrl(rawUrl: string): string | null {
  let url: URL
  try {
    url = new URL(rawUrl.trim())
  } catch {
    return null
  }
  if (url.hostname.toLowerCase() !== "linear.app") return null
  const [, type, slug] = url.pathname.split("/").filter(Boolean)
  if (!type || !slug || type === "issue") return null
  return `lin:${type.toLowerCase()}:${slug.toLowerCase()}`
}

/** Confluence page identity is the page id: `pag:confluence:${id}`. */
export function confluencePageDedupKey(pageId: string): string {
  return `pag:confluence:${pageId}`
}

/**
 * `https://{site}/wiki/spaces/{KEY}/pages/{id}[/{title}]` or
 * `…/pages/viewpage.action?pageId={id}` → the site host and the page id. A
 * page id is unique only in its site, so a caller compares the host.
 */
export function parseConfluencePageUrl(
  rawUrl: string,
): { host: string; pageId: string } | null {
  let url: URL
  try {
    url = new URL(rawUrl.trim())
  } catch {
    return null
  }
  const host = url.hostname.toLowerCase()
  const fromQuery = url.searchParams.get("pageId")
  if (fromQuery && /^\d+$/.test(fromQuery)) return { host, pageId: fromQuery }
  const match = /\/wiki\/spaces\/[^/]+\/pages\/(\d+)(?:\/|$)/.exec(url.pathname)
  return match?.[1] ? { host, pageId: match[1] } : null
}

/**
 * The Linear workspace slug of a `https://linear.app/{ws}/…` URL, lowercase.
 * An identifier such as `ENG-1` is unique only in its Linear workspace.
 */
export function linearWorkspaceOfUrl(rawUrl: string): string | null {
  let url: URL
  try {
    url = new URL(rawUrl.trim())
  } catch {
    return null
  }
  if (url.hostname.toLowerCase() !== "linear.app") return null
  return url.pathname.split("/").filter(Boolean)[0]?.toLowerCase() ?? null
}

export function githubTeamDedupKey(org: string, slug: string): string {
  return `team:github:${org.toLowerCase()}/${slug.toLowerCase()}`
}

/** CODEOWNERS owner token `@org/team` → key; individual `@user` owners return null. */
export function parseGithubTeamOwner(token: string): string | null {
  const match =
    /^@([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9_.-]+)$/.exec(
      token.trim(),
    )
  if (!match?.[1] || !match[2]) return null
  return githubTeamDedupKey(match[1], match[2])
}

type SlackPermalinkRef = { channelId: string; ts: string }

/** `https://{team}.slack.com/archives/{C…}/p{ts-without-dot}[?thread_ts=…]` */
export function parseSlackPermalink(rawUrl: string): SlackPermalinkRef | null {
  let url: URL
  try {
    url = new URL(rawUrl.trim())
  } catch {
    return null
  }
  if (!url.hostname.toLowerCase().endsWith(".slack.com")) return null
  const match = /^\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})$/.exec(url.pathname)
  if (!match?.[1] || !match[2] || !match[3]) return null
  const threadTs = url.searchParams.get("thread_ts")
  return {
    channelId: match[1],
    ts:
      threadTs && /^\d+\.\d+$/.test(threadTs)
        ? threadTs
        : `${match[2]}.${match[3]}`,
  }
}

export function threadDedupKey(channelId: string, threadTs: string): string {
  return `thr:slack:${channelId}:${threadTs}`
}

/** `ADR-031`, `ADR 031`, `adr-0031` → `ADR-031` (number kept as written, sans leading zeros). */
export function findAdrReferences(text: string): string[] {
  const found = new Set<string>()
  for (const match of text.matchAll(/\bADR[-\s]?0*(\d{1,5})\b/gi)) {
    if (match[1]) found.add(`ADR-${Number(match[1])}`)
  }
  return [...found]
}

const URL_PATTERN = /https?:\/\/[^\s<>()[\]"'`]+/g

/** Distinct http(s) URLs in free text, trailing punctuation trimmed. */
export function extractUrls(text: string): string[] {
  const urls = new Set<string>()
  for (const match of text.matchAll(URL_PATTERN)) {
    urls.add(match[0].replace(/[.,;:!?)]+$/, ""))
  }
  return [...urls]
}

/** The text with a space in place of each http(s) URL. */
export function withoutUrls(text: string): string {
  return text.replace(URL_PATTERN, " ")
}

/**
 * Repo-relative paths written in backticks (`apps/backend/src/x.ts`). Only
 * candidates with a directory separator and a file extension are returned;
 * existence is checked by the link pass against known File nodes.
 */
export function extractBacktickedPaths(text: string): string[] {
  const paths = new Set<string>()
  for (const match of text.matchAll(/`([^`\s]+)`/g)) {
    const candidate = (match[1] ?? "").replace(/^\.\//, "")
    if (!candidate.includes("/")) continue
    if (candidate.startsWith("/") || candidate.includes("..")) continue
    if (candidate.includes("://")) continue
    if (!/\.[A-Za-z0-9]{1,12}$/.test(candidate)) continue
    paths.add(candidate)
  }
  return [...paths]
}

/** ISO date (YYYY-MM-DD) from an ISO timestamp, for claim validity. */
export function isoDateOf(
  value: string | null | undefined,
): string | undefined {
  if (!value) return undefined
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return undefined
  return date.toISOString().slice(0, 10)
}
