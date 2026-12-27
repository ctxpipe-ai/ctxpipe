import { log } from "../../observability/logger.js"
import {
  confluencePageDedupKey,
  extractUrls,
  findLinearIdentifiers,
  githubIssueOrPullDedupKey,
  issueDedupKey,
  linearIdDedupKey,
  linearWorkspaceOfUrl,
  normalizeLinearIdentifier,
  parseConfluencePageUrl,
  parseLinearEntityUrl,
  parseLinearIssueUrl,
  parseSlackPermalink,
  threadDedupKey,
} from "../codeIngestion/referenceResolver.js"
import { normalizeWorkspaceRepositoryUrl } from "./slug.js"

/**
 * Connector-mirror units in the Workspace graph (CTX-530): the node kind
 * that a mirror path names, and the edges that the URLs and Linear
 * identifiers in a mirror file make to other units of the same Workspace.
 * The URL parsers are in `referenceResolver.ts` (ADR-033).
 */

/** The Linear walk directory, which is the parent of each file, → kind. */
const LINEAR_KINDS: Record<string, string> = {
  issues: "Issue",
  projects: "Project",
  teams: "Team",
  cycles: "Cycle",
  documents: "Document",
  initiatives: "Initiative",
  "customer-requests": "CustomerRequest",
  labels: "Label",
  users: "User",
}

/**
 * The kind of a Markdown file at a connector-mirror path, or null. Layouts:
 * `confluence/<KEY>/…`, `linear/teams/<KEY>/<dir>/…`,
 * `linear/projects/<id>/<dir>/…`, `slack/channels/<channel>/…`,
 * `pagerduty/incidents/…`, `github/pulls/<owner>/<repo>/<file>.md`,
 * `github/issues/<owner>/<repo>/<number>.md`,
 * `buildkite/pipelines/<slug>/…`, `plain/help-centers/<id>/…`,
 * `plain/threads/labels/<id>/…`, `google-drive/files/<file>/index.md`,
 * `azure-devops/<organization>/<project>/work-items/<id>.md`,
 * `azure-devops/<organization>/<project>/wiki/<wiki>/<page>/…/index.md`,
 * `sharepoint/sites/<site>/pages/<page>/index.md`,
 * `sharepoint/sites/<site>/documents/<library>/…/<name>--<id>.md`.
 */
export function mirrorUnitKind(path: string): string | null {
  const parts = path.split("/")
  const file = parts.at(-1)
  switch (parts[0]) {
    case "notion":
      if (file !== "index.md") return null
      if (parts[1] === "pages") return "Page"
      if (parts[1] === "databases") {
        return parts.includes("rows") ? "Page" : "Database"
      }
      return null
    case "confluence":
      return parts.length >= 3 && !parts.includes("_assets") ? "Page" : null
    case "linear":
      return parts.length >= 4
        ? (LINEAR_KINDS[parts.at(-2) ?? ""] ?? null)
        : null
    case "slack":
      if (parts[1] !== "channels") return null
      if (file === "thread.md") return "Thread"
      return parts.length === 4 && file === "index.md" ? "Channel" : null
    case "pagerduty":
      return parts[1] === "incidents" ? "Incident" : null
    case "github":
      if (parts.length !== 5) return null
      if (parts[1] === "pulls") return "PullRequest"
      return parts[1] === "issues" ? "Issue" : null
    case "buildkite":
      if (parts[1] !== "pipelines" || parts.length < 4) return null
      if (parts.length === 4 && file === "pipeline.md") return "Pipeline"
      return parts.length === 5 && parts[3] === "builds" ? "Build" : null
    case "plain":
      if (parts[1] === "help-centers" && parts.length === 4) return "Article"
      return parts[1] === "threads" &&
        parts[2] === "labels" &&
        parts.length === 5
        ? "Ticket"
        : null
    case "google-drive":
      return parts[1] === "files" && parts.length === 4 && file === "index.md"
        ? "Document"
        : null
    case "azure-devops":
      if (azureDevOpsWorkItemIdOfPath(path)) return "Issue"
      return parts[3] === "wiki" && parts.length >= 7 && file === "index.md"
        ? "Page"
        : null
    case "sharepoint":
      if (parts[3] === "pages")
        return parts.length === 6 && file === "index.md" ? "Page" : null
      return parts[3] === "documents" &&
        parts.length >= 6 &&
        /--[A-Z0-9]+\.md$/.test(file ?? "")
        ? "Document"
        : null
    default:
      return null
  }
}

/** The id of the work item of an Azure DevOps mirror file, or null. */
export function azureDevOpsWorkItemIdOfPath(path: string): string | null {
  return (
    /^azure-devops\/[^/]+\/[^/]+\/work-items\/(\d+)\.md$/.exec(path)?.[1] ??
    null
  )
}

/**
 * The scheme of a link that hydrate resolved from a URL or an identifier.
 * `workspace:<path>` names a path from the Workspace root. A person writes
 * no such link, so a `/` link that a person wrote keeps its meaning.
 */
export const WORKSPACE_LINK_SCHEME = "workspace:"

/** The sites whose URLs can name a unit of this Workspace. */
type ProviderSites = {
  /** Hosts of the org's Confluence connections, for example `acme.atlassian.net`. */
  confluenceHosts: ReadonlySet<string>
  /** Linear workspace slugs that the Linear mirror files name in their `url`. */
  linearWorkspaces: ReadonlySet<string>
}

function notionIdKey(id: string): string {
  return id.replaceAll("-", "").toLowerCase()
}

/**
 * The repository URL that the path of a GitHub pull request or issue of the
 * mirror names, else null. The name goes into the URL as it is: a
 * normalization makes the URL of `acme/shop` from `acme/shop#notes`.
 */
export function githubMirrorRepository(path: string): string | null {
  const name = /^github\/(?:issues|pulls)\/([^/]+\/[^/]+)\/[^/]+$/.exec(
    path,
  )?.[1]
  return name ? `https://github.com/${name.toLowerCase()}` : null
}

/** `notion:<id>` for a Notion page URL, else null. */
export function parseNotionPageUrl(rawUrl: string): string | null {
  let url: URL
  try {
    url = new URL(rawUrl.trim())
  } catch {
    return null
  }
  const host = url.hostname.toLowerCase()
  if (
    host !== "notion.so" &&
    !host.endsWith(".notion.so") &&
    !host.endsWith(".notion.site")
  ) {
    return null
  }
  const match =
    /(?:^|-)([a-f\d]{32}|[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})$/i.exec(
      url.pathname.split("/").filter(Boolean).at(-1) ?? "",
    )
  return match?.[1] ? `notion:${notionIdKey(match[1])}` : null
}

/**
 * `gdrive:<id>` for the URL of a Google Drive file, else null. The id in a
 * URL is the same for each reader, also with an account (`/u/1/`) or a
 * domain (`/a/acme.com/`) in the path.
 */
export function parseGoogleDriveUrl(rawUrl: string): string | null {
  if (!URL.canParse(rawUrl.trim())) return null
  const url = new URL(rawUrl.trim())
  const id =
    url.hostname === "docs.google.com"
      ? /^\/(?:a\/[^/]+\/)?(?:document|presentation|spreadsheets)\/(?:u\/\d+\/)?d\/([\w-]{10,128})(?:\/|$)/.exec(
          url.pathname,
        )?.[1]
      : url.hostname === "drive.google.com"
        ? (/^\/(?:a\/[^/]+\/)?file\/(?:u\/\d+\/)?d\/([\w-]{10,128})(?:\/|$)/.exec(
            url.pathname,
          )?.[1] ??
          (url.pathname === "/open"
            ? /^[\w-]{10,128}$/.exec(url.searchParams.get("id") ?? "")?.[0]
            : undefined))
        : undefined
  return id ? `gdrive:${id}` : null
}

/**
 * The key of an Azure DevOps work item or wiki page from its URL, else null:
 * `ado:<organization>:item:<id>` or `ado:<organization>:<project>/<wiki>:<id>`.
 * An organization has two hosts, and a work item can have its project in the
 * path or not. A page id is unique only in its wiki.
 */
export function parseAzureDevOpsUrl(rawUrl: string): string | null {
  if (!URL.canParse(rawUrl.trim())) return null
  const url = new URL(rawUrl.trim())
  const path = url.pathname.toLowerCase()
  const legacy = /^([a-z0-9-]+)\.visualstudio\.com$/.exec(url.hostname)?.[1]
  const [, organization, rest] =
    url.hostname === "dev.azure.com"
      ? (/^\/([a-z0-9-]+)(\/.*)$/.exec(path) ?? [])
      : legacy
        ? [path, legacy, path.replace(/^\/defaultcollection(?=\/)/, "")]
        : []
  if (!organization || !rest) return null
  const item = /^(?:\/[^/]+)?\/_workitems\/edit\/(\d+)\/?$/.exec(rest)?.[1]
  if (item) return `ado:${organization}:item:${item}`
  const page = /^\/([^/]+)\/_wiki\/wikis\/([^/]+)\/(\d+)(?:\/|$)/.exec(rest)
  return page ? `ado:${organization}:${page[1]}/${page[2]}:${page[3]}` : null
}

/**
 * The key of a SharePoint page or file from its URL, else null:
 * `sharepoint:<host>:<id>` for an Office file that the URL names by its id, or
 * `sharepoint:<host>/<path>`. A sharing link (`/:w:/s/…`) names nothing that a
 * file knows, so it gives no key.
 */
export function parseSharePointUrl(rawUrl: string): string | null {
  if (!URL.canParse(rawUrl.trim())) return null
  const url = new URL(rawUrl.trim())
  if (!/^[a-z0-9-]+\.sharepoint\.com$/.test(url.hostname)) return null
  let path: string
  try {
    // A library view (`/Forms/AllItems.aspx`) names the file in `id`.
    path = /\/forms\/[^/]+\.aspx$/i.test(url.pathname)
      ? (url.searchParams.get("id") ?? "")
      : decodeURIComponent(url.pathname)
  } catch {
    return null
  }
  path = path.toLowerCase().replace(/^\/:[a-z]:\/r(?=\/)/, "")
  if (/\/_layouts\/15\/(?:doc|wopiframe)\d?\.aspx$/.test(path)) {
    const id = /^\{?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\}?$/i.exec(
      url.searchParams.get("sourcedoc") ?? "",
    )?.[1]
    return id ? `sharepoint:${url.hostname}:${id.toLowerCase()}` : null
  }
  return /^\/(?!:|_layouts\/).*[^/]\.[a-z0-9]{1,10}$/.test(path) &&
    !path.includes("/_layouts/")
    ? `sharepoint:${url.hostname}${path}`
    : null
}

/**
 * The keys of the work items that a text names as `AB#123`, the form that
 * Azure Boards reads in GitHub
 * (https://learn.microsoft.com/en-us/azure/devops/boards/github/link-to-from-github).
 * It does not name the organization, so it gives no link in a Workspace with
 * work items of two organizations.
 */
export function* azureBoardsReferences(
  text: string,
): Generator<{ index: number; text: string; key: string }> {
  for (const match of text.matchAll(/(?<![\w/#])AB#([1-9]\d{0,9})(?!\w)/g))
    yield { index: match.index, text: match[0], key: `ab:${match[1]}` }
}

/** Keys that a provider URL can name. Unknown URLs give no key. */
function urlKeys(url: string, sites: ProviderSites): string[] {
  const keys: string[] = []
  const linearWorkspace = linearWorkspaceOfUrl(url)
  if (linearWorkspace && sites.linearWorkspaces.has(linearWorkspace)) {
    const issue = parseLinearIssueUrl(url)
    if (issue) keys.push(issueDedupKey(issue))
    const entity = parseLinearEntityUrl(url)
    if (entity) keys.push(entity)
  }
  const page = parseConfluencePageUrl(url)
  if (page && sites.confluenceHosts.has(page.host)) {
    keys.push(confluencePageDedupKey(page.pageId))
  }
  const thread = parseSlackPermalink(url)
  if (thread) keys.push(threadDedupKey(thread.channelId, thread.ts))
  const notionId = parseNotionPageUrl(url)
  if (notionId) keys.push(notionId)
  const drive = parseGoogleDriveUrl(url)
  if (drive) keys.push(drive)
  const azureDevOps = parseAzureDevOpsUrl(url)
  if (azureDevOps) keys.push(azureDevOps)
  const sharePoint = parseSharePointUrl(url)
  if (sharePoint) keys.push(sharePoint)
  const github = githubIssueOrPullDedupKey(url)
  if (github) keys.push(github)
  return keys
}

/** The Confluence page id that a mirror file name carries, or null. */
export function confluencePageIdOfPath(path: string): string | null {
  if (!path.startsWith("confluence/")) return null
  return /(?:^|\/)[^/]+--(\d+)(?:\.md|\/index\.md)$/.exec(path)?.[1] ?? null
}

/** The Linear issue identifier in a mirror file's front matter, or null. */
function linearIdentifierOf(
  attributes: Record<string, unknown>,
): string | null {
  return typeof attributes.identifier === "string"
    ? normalizeLinearIdentifier(attributes.identifier)
    : null
}

/**
 * The keys under which other files can name one mirror unit: from its
 * `notion_id`, its `url` (the keys that `keysOfUrl` gives), its Linear
 * `identifier`, the `id` of a Linear file (CTX-1716), and the path of a
 * Confluence page, a Slack thread or an Azure DevOps work item. The knowledge plane gives its own
 * `keysOfUrl` (CTX-1400).
 */
export function mirrorUnitKeys(
  path: string,
  attributes: Record<string, unknown>,
  keysOfUrl: (url: string) => string[],
): string[] {
  const keys: string[] = []
  if (typeof attributes.notion_id === "string") {
    const id = attributes.notion_id.trim()
    if (
      /^(?:[a-f\d]{32}|[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})$/i.test(
        id,
      )
    ) {
      keys.push(`notion:${notionIdKey(id)}`)
    }
  }
  if (typeof attributes.url === "string") {
    keys.push(...keysOfUrl(attributes.url))
  }
  // An Office file has two URLs: one with its id, and one with its folders.
  if (path.startsWith("sharepoint/") && typeof attributes.location === "string")
    keys.push(...keysOfUrl(attributes.location))
  const identifier = linearIdentifierOf(attributes)
  if (identifier) keys.push(issueDedupKey(identifier))
  const linearId = path.startsWith("linear/")
    ? linearIdDedupKey(attributes.id)
    : null
  if (linearId) keys.push(linearId)
  const page = confluencePageIdOfPath(path)
  if (page) keys.push(confluencePageDedupKey(page))
  const workItem = azureDevOpsWorkItemIdOfPath(path)
  if (workItem) keys.push(`ab:${workItem}`)
  const thread =
    /^slack\/channels\/[^/]+--([A-Z0-9]+)\/threads\/\d{4}\/\d{2}\/(\d+\.\d+)\/thread\.md$/.exec(
      path,
    )
  if (thread?.[1] && thread[2]) keys.push(threadDedupKey(thread[1], thread[2]))
  return keys
}

/**
 * `https://github.com/<owner>/<repo>/blob/<ref>/<path>` of the Workspace
 * repository → the Workspace path after the ref, when that file exists. The
 * ref is one path segment. A URL whose ref holds `/` stays external, so no
 * shorter path can match by mistake.
 */
function workspaceBlobPath(
  url: string,
  workspaceRepository: string | null,
  paths: ReadonlySet<string>,
): string | null {
  const candidate = workspaceBlobTarget(url, workspaceRepository)
  return candidate !== null && paths.has(candidate) ? candidate : null
}

/**
 * The Workspace path that a blob URL of the Workspace repository names
 * (`workspaceBlobPath`), whether the file exists or not. The URL alone gives
 * the path, so the knowledge plane uses it for the rows of one file
 * (CTX-1400).
 */
export function workspaceBlobTarget(
  url: string,
  workspaceRepository: string | null,
): string | null {
  if (!workspaceRepository) return null
  const blob = githubBlobOf(url)
  return blob?.repository === workspaceRepository ? blob.path : null
}

/**
 * The repository and the file path of a GitHub blob URL
 * (`https://github.com/<owner>/<repo>/blob/<ref>/<path>`), else null. The
 * ref is one path segment, so a ref with `/` gives a longer path that names
 * no file.
 */
export function githubBlobOf(
  url: string,
): { repository: string; path: string } | null {
  if (!URL.canParse(url)) return null
  const parsed = new URL(url)
  if (parsed.hostname.toLowerCase() !== "github.com") return null
  const [owner, repo, blob, ref, ...rest] = parsed.pathname
    .split("/")
    .filter(Boolean)
  if (blob !== "blob" || !owner || !repo || !ref || rest.length === 0) {
    return null
  }
  return {
    repository: normalizeWorkspaceRepositoryUrl(
      `https://github.com/${owner}/${repo}`,
    ),
    path: decodeURIComponent(rest.join("/")),
  }
}

/**
 * `workspace:<path>` links for each unit: the URLs and the Linear
 * identifiers of known teams that name another unit of the Workspace. A
 * reference to a thing that the Workspace does not hold gives no link, so it
 * stays external. A relative Confluence link whose page moved resolves by
 * the page id. A reference that fails to parse is skipped with a warning; it
 * never stops hydrate.
 */
export function referenceLinks(input: {
  units: ReadonlyArray<{
    path: string
    body: string
    links: readonly string[]
    attributes: Record<string, unknown>
  }>
  workspaceUrl?: string
  /** Hosts of the org's Confluence connections. */
  confluenceSiteHosts?: ReadonlySet<string>
  resolveLink: (fromDir: string, href: string) => string
}): Map<string, string[]> {
  const paths = new Set(input.units.map((unit) => unit.path))
  const linearWorkspaces = new Set<string>()
  for (const unit of input.units) {
    const url = unit.attributes.url
    if (!unit.path.startsWith("linear/") || typeof url !== "string") continue
    const workspace = linearWorkspaceOfUrl(url)
    if (workspace) linearWorkspaces.add(workspace)
  }
  const confluenceHosts = new Set(
    [...(input.confluenceSiteHosts ?? [])].map((host) => host.toLowerCase()),
  )
  const sites: ProviderSites = {
    // A page id is unique only in its site, and a mirror path names no site.
    // With two or more sites, a Confluence URL could join the wrong page.
    confluenceHosts: confluenceHosts.size === 1 ? confluenceHosts : new Set(),
    linearWorkspaces,
  }

  // `AB#123` names no organization, and each one has its own numbers.
  const azureOrganizations = new Set(
    input.units.flatMap(({ path }) =>
      azureDevOpsWorkItemIdOfPath(path) ? [path.split("/")[1]] : [],
    ),
  )

  const byKey = new Map<string, string[]>()
  const teamKeys = new Set<string>()
  for (const unit of input.units) {
    for (const key of mirrorUnitKeys(unit.path, unit.attributes, (url) =>
      urlKeys(url, sites),
    )) {
      const list = byKey.get(key) ?? []
      if (!list.includes(unit.path)) list.push(unit.path)
      byKey.set(key, list)
    }
    const identifier = linearIdentifierOf(unit.attributes)
    if (identifier) teamKeys.add(identifier.split("-")[0] ?? "")
  }
  if (byKey.size === 0 && !input.workspaceUrl) return new Map()
  const workspaceRepository = input.workspaceUrl
    ? normalizeWorkspaceRepositoryUrl(input.workspaceUrl)
    : null

  const out = new Map<string, string[]>()
  for (const unit of input.units) {
    const targets = new Set<string>()
    const addKey = (key: string) => {
      for (const target of byKey.get(key) ?? []) targets.add(target)
    }
    const guarded = (what: string, resolve: () => void) => {
      try {
        resolve()
      } catch (error) {
        log.warn({
          step: "workspace-hydrate.reference-links",
          message: `A ${what} reference was skipped: ${error instanceof Error ? error.message : String(error)}`,
          path: unit.path,
        })
      }
    }
    const urls = extractUrls(unit.body)
    for (const url of urls) {
      // Text that only looks like a URL (a template or a placeholder host)
      // cannot name a unit: skip it with no warning (CTX-1088).
      if (!URL.canParse(url)) continue
      guarded("URL", () => {
        for (const key of urlKeys(url, sites)) addKey(key)
        const blob = workspaceBlobPath(url, workspaceRepository, paths)
        if (blob) targets.add(blob)
      })
    }
    // An identifier inside a Linear link (its text or its URL) is the
    // link's, so the URL check decides it.
    const text = urls.reduce(
      (body, url) => body.replaceAll(url, " "),
      unit.body.replace(
        /\[[^\]]*\]\((https?:\/\/linear\.app\/[^)\s]*)\)/gi,
        " ",
      ),
    )
    guarded("Linear identifier", () => {
      for (const identifier of findLinearIdentifiers(text, [...teamKeys])) {
        addKey(issueDedupKey(identifier))
      }
    })
    guarded("Azure Boards", () => {
      if (azureOrganizations.size > 1) return
      for (const { key } of azureBoardsReferences(text)) addKey(key)
    })
    const dir = unit.path.split("/").slice(0, -1).join("/")
    for (const href of unit.links) {
      guarded("Confluence link", () => {
        const target = input.resolveLink(dir, href)
        if (paths.has(target)) return
        const page = confluencePageIdOfPath(target)
        if (page) addKey(confluencePageDedupKey(page))
      })
    }
    targets.delete(unit.path)
    if (targets.size > 0) {
      out.set(
        unit.path,
        [...targets]
          .sort()
          .map((target) => `${WORKSPACE_LINK_SCHEME}${target}`),
      )
    }
  }
  return out
}
