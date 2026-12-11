import { and, eq } from "drizzle-orm"

import type { Env } from "../../config/env.js"
import { getOrgDb, withOrgDbContext } from "../../db/client.js"
import { repositories } from "../../db/schema/repositories.js"
import type { ConfluenceSpaceSelection } from "../../models/atlassian-connector.js"
import { listConfluenceSpacesByConnectionId } from "../../models/atlassian-connector.js"
import type { ConfluenceSyncTarget } from "../../models/confluence-sync-target.js"
import type { ConnectorAssetBytePool } from "../connectors/assets.js"
import {
  CONNECTOR_ASSET_MAX_BYTES,
  CONNECTOR_ENTITY_MAX_ASSETS,
  connectorAssetCommitFile,
  connectorBlobUnchanged,
  connectorCommitFileUnchanged,
  connectorPathMatchesPreservation,
  consumeConnectorAssetBytePool,
  createConnectorAssetBudget,
  createConnectorAssetBytePool,
  createConnectorEntityAssetBytePool,
  downloadConnectorAsset,
} from "../connectors/assets.js"
import { connectorPathSegment } from "../connectors/path-segment.js"
import type { CommitFile } from "../github/installation-write-client.js"
import {
  closePullRequest,
  createPullRequestWithFiles,
  getFileContent,
  parseGithubPullNumberFromUrl,
  workspaceRootPathOfRepository,
} from "../github/installation-write-client.js"
import {
  type ConfluenceAttachment,
  type ConfluenceClientInput,
  downloadConfluenceAttachment,
  getConfluencePageWithBody,
  listConfluencePageAttachments,
  listConfluencePagesForSpace,
  listConfluenceSpaces,
} from "./client.js"
import type { ParsedConfluenceRepoConfig } from "./config-yaml.js"
import {
  getConfigPullRequestPayload,
  hasConfigYamlChanged,
  renderConfluenceConfigYaml,
} from "./config-yaml.js"
import {
  buildConfluenceMarkdownRelPath,
  type ConfluenceMediaResolution,
  type ConfluenceStorageMedia,
  confluenceExternalSourceKey,
  confluencePageAssetPath,
  confluencePageAssetPrefix,
  extractConfluenceStorageMedia,
  getManagedConfluenceRootPath,
  isAmbiguousLegacyConfluenceMarkdown,
  isManagedConfluenceMarkdownForPage,
  relativeConfluenceAssetHref,
  toConfluenceMarkdownFile,
} from "./converter.js"

const CONFLUENCE_CONFIG_PATH = "confluence/config.yaml"

/**
 * The Confluence reads of one capture. The Workspace sources adapter passes a
 * memoized copy, so scopes that share pages fetch each page one time.
 */
export type ConfluenceReadApi = {
  listConfluenceSpaces: typeof listConfluenceSpaces
  listConfluencePagesForSpace: typeof listConfluencePagesForSpace
  getConfluencePageWithBody: typeof getConfluencePageWithBody
  listConfluencePageAttachments: typeof listConfluencePageAttachments
  downloadConfluenceAttachment: typeof downloadConfluenceAttachment
  downloadConnectorAsset: typeof downloadConnectorAsset
}

export function confluenceReadApi(): ConfluenceReadApi {
  return {
    listConfluenceSpaces,
    listConfluencePagesForSpace,
    getConfluencePageWithBody,
    listConfluencePageAttachments,
    downloadConfluenceAttachment,
    downloadConnectorAsset,
  }
}

/** Kept in sync with Forge webhook `eventType` values. */
export const CONFLUENCE_DELETED_PAGE_EVENT =
  "avi:confluence:deleted:page" as const

function stubFromFileSize(
  fileSize: number | null,
  remainingBytes: number,
): Extract<ConfluenceMediaResolution, { status: "stub" }> | undefined {
  if (fileSize == null) return undefined
  if (fileSize > CONNECTOR_ASSET_MAX_BYTES) {
    return { status: "stub", reason: "asset_limit" }
  }
  if (fileSize > remainingBytes) {
    return { status: "stub", reason: "entity_limit" }
  }
  return undefined
}

async function collectPageAssetFiles(input: {
  api: ConfluenceReadApi
  client: ConfluenceClientInput
  spaceKey: string
  pageId: string
  markdownPath: string
  bodyStorage: string
  bytePool: ConnectorAssetBytePool
  existingShaByPath: ReadonlyMap<string, string>
}): Promise<{
  assetFiles: CommitFile[]
  resolveMedia: (media: ConfluenceStorageMedia) => ConfluenceMediaResolution
  attachmentDiscoveryComplete: boolean
  preserveAssetPrefixes: string[]
  additionalAttachments: Array<{
    label: string
    resolution: ConfluenceMediaResolution
  }>
}> {
  const budget = createConnectorAssetBudget()
  const assetFiles: CommitFile[] = []
  const byFilename = new Map<string, ConfluenceAttachment>()
  let attachments: ConfluenceAttachment[] = []
  let attachmentDiscoveryComplete = true
  let attachmentDiscoveryTruncated = false
  const discoveryAbort = new AbortController()
  const discoveryTimeout = setTimeout(
    () => discoveryAbort.abort(new Error("Confluence attachment deadline")),
    Math.max(0, budget.deadlineAt - Date.now()),
  )
  try {
    const maxDiscoveredAttachments = CONNECTOR_ENTITY_MAX_ASSETS * 10
    const discovered = await input.api.listConfluencePageAttachments({
      client: input.client,
      pageId: input.pageId,
      maxAttachments: maxDiscoveredAttachments + 1,
      signal: discoveryAbort.signal,
    })
    attachmentDiscoveryComplete = discovered.length <= maxDiscoveredAttachments
    attachmentDiscoveryTruncated =
      discovered.length > CONNECTOR_ENTITY_MAX_ASSETS
    attachments = discovered.slice(0, maxDiscoveredAttachments)
  } catch {
    attachments = []
    attachmentDiscoveryComplete = false
  } finally {
    clearTimeout(discoveryTimeout)
  }
  for (const attachment of attachments) {
    byFilename.set(attachment.title, attachment)
  }

  const cached = new Map<string, ConfluenceMediaResolution>()
  let remainingDeclaredAssets = CONNECTOR_ENTITY_MAX_ASSETS
  const preserveAssetPrefixes: string[] = []
  const additionalAttachments: Array<{
    label: string
    resolution: ConfluenceMediaResolution
  }> = []
  const preserveTransientFailure = (
    sourceKey: string,
    resolution: ConfluenceMediaResolution,
  ) => {
    if (
      resolution.status === "stub" &&
      (resolution.reason === "download_failed" ||
        resolution.reason === "entity_limit")
    ) {
      preserveAssetPrefixes.push(
        `${confluencePageAssetPrefix(input.spaceKey, input.pageId)}${connectorPathSegment(sourceKey)}--`,
      )
    }
  }

  const storeAsset = (
    sourceKey: string,
    filename: string,
    bytes: Uint8Array,
  ) => {
    const path = confluencePageAssetPath({
      spaceKey: input.spaceKey,
      pageId: input.pageId,
      sourceKey,
      filename,
    })
    if (connectorBlobUnchanged(path, bytes, input.existingShaByPath)) {
      preserveAssetPrefixes.push(path)
    } else {
      if (!consumeConnectorAssetBytePool(input.bytePool, bytes.byteLength)) {
        return undefined
      }
      assetFiles.push(connectorAssetCommitFile(path, bytes))
    }
    return relativeConfluenceAssetHref(input.markdownPath, path)
  }

  const takeAttachment = async (
    attachment: ConfluenceAttachment,
  ): Promise<ConfluenceMediaResolution> => {
    const cacheKey = `att:${attachment.id}`
    const hit = cached.get(cacheKey)
    if (hit) return hit
    if (remainingDeclaredAssets <= 0) {
      const resolution = { status: "stub", reason: "entity_limit" } as const
      preserveTransientFailure(attachment.id, resolution)
      cached.set(cacheKey, resolution)
      return resolution
    }
    remainingDeclaredAssets -= 1
    const oversized = stubFromFileSize(
      attachment.fileSize,
      budget.remainingBytes,
    )
    if (oversized) {
      preserveTransientFailure(attachment.id, oversized)
      cached.set(cacheKey, oversized)
      return oversized
    }
    let resolution: ConfluenceMediaResolution
    try {
      const result = await input.api.downloadConfluenceAttachment({
        client: input.client,
        pageId: input.pageId,
        attachmentId: attachment.id,
        filename: attachment.title,
        budget,
      })
      if (result.status === "downloaded") {
        const href = storeAsset(attachment.id, result.filename, result.bytes)
        resolution = href
          ? { status: "ok", href }
          : { status: "stub", reason: "entity_limit" }
      } else {
        resolution = { status: "stub", reason: result.reason }
      }
    } catch {
      resolution = { status: "stub", reason: "download_failed" }
    }
    preserveTransientFailure(attachment.id, resolution)
    cached.set(cacheKey, resolution)
    return resolution
  }

  const takeExternal = async (
    url: string,
  ): Promise<ConfluenceMediaResolution> => {
    const sourceKey = confluenceExternalSourceKey(url)
    const cacheKey = `url:${sourceKey}`
    const hit = cached.get(cacheKey)
    if (hit) return hit
    if (remainingDeclaredAssets <= 0) {
      const resolution = { status: "stub", reason: "entity_limit" } as const
      preserveTransientFailure(sourceKey, resolution)
      cached.set(cacheKey, resolution)
      return resolution
    }
    remainingDeclaredAssets -= 1
    let resolution: ConfluenceMediaResolution
    try {
      const result = await input.api.downloadConnectorAsset({ url, budget })
      if (result.status === "downloaded") {
        const href = storeAsset(sourceKey, result.filename, result.bytes)
        resolution = href
          ? { status: "ok", href }
          : { status: "stub", reason: "entity_limit" }
      } else {
        resolution = { status: "stub", reason: result.reason }
      }
    } catch {
      resolution = { status: "stub", reason: "download_failed" }
    }
    preserveTransientFailure(sourceKey, resolution)
    cached.set(cacheKey, resolution)
    return resolution
  }

  const inline = extractConfluenceStorageMedia(input.bodyStorage)
  const referencedFilenames = new Set<string>()
  for (const media of inline) {
    if (media.kind === "attachment") {
      referencedFilenames.add(media.filename)
      const attachment = byFilename.get(media.filename)
      if (attachment) await takeAttachment(attachment)
      else {
        const reason =
          remainingDeclaredAssets > 0 ? "download_failed" : "entity_limit"
        if (remainingDeclaredAssets > 0) remainingDeclaredAssets -= 1
        cached.set(`missing:${media.filename}`, {
          status: "stub",
          reason,
        })
      }
      if (!attachment && !attachmentDiscoveryComplete) {
        preserveAssetPrefixes.push(
          confluencePageAssetPrefix(input.spaceKey, input.pageId),
        )
      }
    } else {
      await takeExternal(media.url)
    }
  }
  for (const attachment of attachments) {
    if (!referencedFilenames.has(attachment.title)) {
      if (remainingDeclaredAssets <= 0) {
        preserveAssetPrefixes.push(
          `${confluencePageAssetPrefix(input.spaceKey, input.pageId)}${connectorPathSegment(attachment.id)}--`,
        )
        continue
      }
      additionalAttachments.push({
        label: attachment.title,
        resolution: await takeAttachment(attachment),
      })
    }
  }
  if (attachmentDiscoveryTruncated) {
    additionalAttachments.push({
      label: "Additional attachments",
      resolution: { status: "stub", reason: "entity_limit" },
    })
  }

  return {
    assetFiles,
    attachmentDiscoveryComplete,
    preserveAssetPrefixes,
    additionalAttachments,
    resolveMedia: (media) => {
      if (media.kind === "external") {
        return (
          cached.get(`url:${confluenceExternalSourceKey(media.url)}`) ?? {
            status: "stub",
            reason: "download_failed",
          }
        )
      }
      const attachment = byFilename.get(media.filename)
      if (attachment) {
        return (
          cached.get(`att:${attachment.id}`) ?? {
            status: "stub",
            reason: "download_failed",
          }
        )
      }
      return (
        cached.get(`missing:${media.filename}`) ?? {
          status: "stub",
          reason: "download_failed",
        }
      )
    },
  }
}

type SyncModeInput = {
  spaceKey?: string
  pageId?: string
  eventType?: string
}

/**
 * - **full** — all in-scope files + GitHub orphan deletion under the managed root (config POST, space webhooks, page deleted).
 * - **single_upsert** — one page write; no global orphan pass (per-page create/update webhooks).
 */
type ConfluenceSyncReconcileMode = "full" | "single_upsert"

export function getConfluenceSyncReconcileMode(
  mode?: SyncModeInput,
): ConfluenceSyncReconcileMode {
  if (!mode?.pageId) return "full"
  if (
    mode.eventType === CONFLUENCE_DELETED_PAGE_EVENT ||
    mode.eventType === "avi:confluence:moved:page"
  ) {
    return "full"
  }
  return "single_upsert"
}

type ConfluenceSyncResult = {
  status: "completed" | "partial_failed" | "failed"
  spacesProcessed: number
  pagesProcessed: number
  pagesFailed: number
  files: Array<{ path: string; content: string }>
  deletePaths: string[]
  syncedSpaces: Array<{ spaceKey: string; lastSyncedPageId: string | null }>
  errors: Array<{ spaceKey: string; pageId?: string; message: string }>
}

/** Repo YAML rows mapped into `ConfluenceSpaceSelection`-compatible shape for sync loops. */
type RepoScopeRow = Pick<
  ConfluenceSpaceSelection,
  "spaceKey" | "selectedPageIds"
>

function normalizeSpaceRows(
  rows: RepoScopeRow[],
  mode?: SyncModeInput,
): RepoScopeRow[] {
  if (!mode?.spaceKey) return rows
  return rows.filter((row) => row.spaceKey === mode.spaceKey)
}

async function resolveRepoContextForSyncTarget(
  orgId: string,
  target: ConfluenceSyncTarget,
): Promise<{ repositoryName: string; githubConnectionId: string }> {
  return withOrgDbContext(orgId, async () => {
    const db = getOrgDb()
    const [row] = await db
      .select({
        name: repositories.name,
        githubConnectionId: repositories.githubConnectionId,
      })
      .from(repositories)
      .where(
        and(
          eq(repositories.id, target.repositoryId),
          eq(repositories.orgId, orgId),
        ),
      )
      .limit(1)
    if (!row?.name) {
      throw new Error("Sync target repository not found for organization")
    }
    if (!row.githubConnectionId) {
      throw new Error(
        "Sync target repository has no GitHub connection; link the repository to a GitHub installation first",
      )
    }
    return {
      repositoryName: row.name,
      githubConnectionId: row.githubConnectionId,
    }
  })
}

/** Capture provider content; native workflow steps publish and acknowledge it. */
export async function captureConfluenceContent(input: {
  forgeInstallation: ConfluenceClientInput & { id: string }
  mode?: SyncModeInput
  config: ParsedConfluenceRepoConfig
  existingPaths: string[]
  existingBlobs?: ReadonlyArray<{ path: string; sha: string }>
  api?: ConfluenceReadApi
}): Promise<ConfluenceSyncResult> {
  const api = input.api ?? confluenceReadApi()
  const repoScope = input.config
  const syncedSpaces: ConfluenceSyncResult["syncedSpaces"] = []
  const scopeRows = normalizeSpaceRows(
    (repoScope?.spaces ?? []).map((s) => ({
      spaceKey: s.spaceKey,
      selectedPageIds: s.selectedPageIds,
    })),
    input.mode,
  )

  const reconcileMode = getConfluenceSyncReconcileMode(input.mode)
  const singlePageId =
    reconcileMode === "single_upsert" ? input.mode?.pageId : undefined
  const emptyCapture = {
    status: "completed" as const,
    spacesProcessed: 0,
    pagesProcessed: 0,
    pagesFailed: 0,
    errors: [] as ConfluenceSyncResult["errors"],
    files: [] as ConfluenceSyncResult["files"],
    deletePaths: [] as string[],
    syncedSpaces: [] as ConfluenceSyncResult["syncedSpaces"],
  }

  if (input.mode?.spaceKey && scopeRows.length === 0) {
    if (input.mode.pageId) return emptyCapture
    const pruneRoot = `${getManagedConfluenceRootPath()}${input.mode.spaceKey}/`
    return {
      ...emptyCapture,
      deletePaths: (
        input.existingBlobs?.map((entry) => entry.path) ?? input.existingPaths
      ).filter(
        (path) => path.startsWith(pruneRoot) && path !== CONFLUENCE_CONFIG_PATH,
      ),
    }
  }

  if (singlePageId) {
    for (const row of scopeRows) {
      const fromScope = row.selectedPageIds as string[] | null
      if (fromScope === null) break
      if (fromScope.length === 0) return emptyCapture
      if (!fromScope.includes(singlePageId)) return emptyCapture
      break
    }
  }

  const spaces = await api.listConfluenceSpaces(input.forgeInstallation)
  const spaceIdByKey = new Map(spaces.map((space) => [space.key, space.id]))
  const existingRepoPaths =
    input.existingBlobs?.map((entry) => entry.path) ?? input.existingPaths
  const existingShaByPath = new Map(
    (input.existingBlobs ?? []).map((entry) => [entry.path, entry.sha]),
  )
  const filesToWrite: CommitFile[] = []
  const assetBytePool =
    reconcileMode === "full"
      ? createConnectorAssetBytePool()
      : createConnectorEntityAssetBytePool()
  const preservedPageIds = new Set<string>()
  const preservedAssetPrefixes: string[] = []
  const preservedSpacePrefixes: string[] = []
  const spacesWithFailedPages = new Set<string>()
  const errors: Array<{ spaceKey: string; pageId?: string; message: string }> =
    []
  let pagesProcessed = 0
  let pagesFailed = 0

  for (const scopeRow of scopeRows) {
    const spaceId = spaceIdByKey.get(scopeRow.spaceKey)
    if (!spaceId) {
      pagesFailed += 1
      errors.push({
        spaceKey: scopeRow.spaceKey,
        message: "Confluence space not found",
      })
      preservedSpacePrefixes.push(
        `${getManagedConfluenceRootPath()}${scopeRow.spaceKey}/`,
      )
      continue
    }

    const allPages = await api.listConfluencePagesForSpace({
      client: input.forgeInstallation,
      spaceId,
    })
    const spaceMeta = spaces.find((s) => s.key === scopeRow.spaceKey)
    const pathRootSkipPageIds = new Set(
      spaceMeta?.homepageId ? [spaceMeta.homepageId] : [],
    )
    const pageIdsFromScope = scopeRow.selectedPageIds as string[] | null
    const selectedForFiles = pageIdsFromScope ?? allPages.map((page) => page.id)
    const selectedSetForTree = new Set(selectedForFiles)
    const treeNodes = allPages.map((page) => ({
      id: page.id,
      title: page.title,
      parentId: page.parentId,
    }))

    let pages: typeof allPages
    if (reconcileMode === "full") {
      pages = allPages.filter((page) => selectedSetForTree.has(page.id))
    } else {
      const p = allPages.find((pg) => pg.id === singlePageId)
      pages = p ? [p] : []
      if (singlePageId && pages.length === 0) {
        pagesFailed += 1
        errors.push({
          spaceKey: scopeRow.spaceKey,
          pageId: singlePageId,
          message: "Confluence page not found",
        })
        preservedPageIds.add(singlePageId)
        preservedAssetPrefixes.push(
          confluencePageAssetPrefix(scopeRow.spaceKey, singlePageId),
        )
      }
    }

    for (const page of pages) {
      let markdownPath: string | undefined
      try {
        markdownPath = buildConfluenceMarkdownRelPath({
          spaceKey: scopeRow.spaceKey,
          pageId: page.id,
          pages: treeNodes,
          selectedIds: selectedSetForTree,
          pathRootSkipPageIds,
        })
        const pageWithBody = await api.getConfluencePageWithBody({
          client: input.forgeInstallation,
          pageId: page.id,
        })
        const {
          assetFiles,
          resolveMedia,
          attachmentDiscoveryComplete,
          preserveAssetPrefixes: pagePreserveAssetPrefixes,
          additionalAttachments,
        } = await collectPageAssetFiles({
          api,
          client: input.forgeInstallation,
          spaceKey: scopeRow.spaceKey,
          pageId: page.id,
          markdownPath,
          bodyStorage: pageWithBody.bodyStorage,
          bytePool: assetBytePool,
          existingShaByPath,
        })
        preservedAssetPrefixes.push(...pagePreserveAssetPrefixes)
        filesToWrite.push(
          toConfluenceMarkdownFile({
            spaceKey: scopeRow.spaceKey,
            pageId: page.id,
            title: page.title,
            bodyStorage: pageWithBody.bodyStorage,
            createdAt: pageWithBody.createdAt,
            updatedAt: pageWithBody.updatedAt,
            pages: treeNodes,
            selectedIds: selectedSetForTree,
            pathRootSkipPageIds,
            resolveMedia,
            additionalAttachments,
          }),
          ...assetFiles,
        )
        if (!attachmentDiscoveryComplete) {
          preservedAssetPrefixes.push(
            confluencePageAssetPrefix(scopeRow.spaceKey, page.id),
          )
        }
        pagesProcessed += 1
      } catch (error) {
        pagesFailed += 1
        errors.push({
          spaceKey: scopeRow.spaceKey,
          pageId: page.id,
          message:
            error instanceof Error ? error.message : "Unknown page sync error",
        })
        preservedPageIds.add(page.id)
        preservedAssetPrefixes.push(
          confluencePageAssetPrefix(scopeRow.spaceKey, page.id),
        )
        spacesWithFailedPages.add(scopeRow.spaceKey)
      }
    }

    const lastPageMarker =
      reconcileMode === "single_upsert" && singlePageId ? singlePageId : null
    syncedSpaces.push({
      spaceKey: scopeRow.spaceKey,
      lastSyncedPageId: lastPageMarker,
    })
  }

  const managedRoot = getManagedConfluenceRootPath()
  const desiredPaths = new Set(filesToWrite.map((file) => file.path))
  const isPreservedPath = (path: string): boolean => {
    if (
      preservedAssetPrefixes.some((prefix) =>
        connectorPathMatchesPreservation(path, prefix),
      ) ||
      preservedSpacePrefixes.some((prefix) => path.startsWith(prefix)) ||
      [...preservedPageIds].some((pageId) =>
        isManagedConfluenceMarkdownForPage(path, pageId),
      )
    ) {
      return true
    }
    const spaceKey = path.split("/")[1]
    return (
      spaceKey !== undefined &&
      spacesWithFailedPages.has(spaceKey) &&
      isAmbiguousLegacyConfluenceMarkdown(path)
    )
  }
  let deletePaths: string[] = []
  if (reconcileMode === "full" && pagesFailed === 0) {
    const pruneRoot = input.mode?.spaceKey
      ? `${managedRoot}${input.mode.spaceKey}/`
      : managedRoot
    deletePaths = existingRepoPaths.filter(
      (path) =>
        path.startsWith(pruneRoot) &&
        path !== CONFLUENCE_CONFIG_PATH &&
        !desiredPaths.has(path) &&
        !isPreservedPath(path),
    )
  } else if (input.mode?.spaceKey && singlePageId) {
    const prefix = confluencePageAssetPrefix(input.mode.spaceKey, singlePageId)
    const spaceRoot = `${managedRoot}${input.mode.spaceKey}/`
    deletePaths = existingRepoPaths.filter((path) => {
      if (desiredPaths.has(path) || isPreservedPath(path)) return false
      if (path.startsWith(prefix)) return true
      return (
        path.startsWith(spaceRoot) &&
        isManagedConfluenceMarkdownForPage(path, singlePageId)
      )
    })
  }
  const files = input.existingBlobs
    ? filesToWrite.filter(
        (file) => !connectorCommitFileUnchanged(file, existingShaByPath),
      )
    : filesToWrite
  const status: ConfluenceSyncResult["status"] =
    pagesFailed === 0
      ? "completed"
      : pagesProcessed > 0
        ? "partial_failed"
        : "failed"
  return {
    status,
    spacesProcessed: scopeRows.length,
    pagesProcessed,
    pagesFailed,
    files,
    deletePaths,
    syncedSpaces,
    errors,
  }
}

export async function syncConfluenceConfigYaml(input: {
  orgId: string
  orgSlug: string
  env: Env
  connectionId: string
  target: ConfluenceSyncTarget
  spaces?: Array<{ spaceKey: string; selectedPageIds: string[] | null }>
}): Promise<{ pullUrl?: string; changed: boolean }> {
  const scopeRows =
    input.spaces ??
    (await withOrgDbContext(input.orgId, () =>
      listConfluenceSpacesByConnectionId(input.connectionId),
    ))
  const { repositoryName, githubConnectionId } =
    await resolveRepoContextForSyncTarget(input.orgId, input.target)
  const rootPath = await workspaceRootPathOfRepository({
    orgId: input.orgId,
    repositoryName,
  })

  const priorNum = input.target.pendingConfigPullUrl
    ? parseGithubPullNumberFromUrl(input.target.pendingConfigPullUrl)
    : undefined
  if (priorNum !== undefined) {
    await closePullRequest({
      orgId: input.orgId,
      env: input.env,
      repositoryName,
      githubConnectionId,
      pullNumber: priorNum,
      comment:
        "Closing in favor of an updated Confluence sync configuration proposal.",
    })
  }
  const yaml = renderConfluenceConfigYaml({
    spaces: scopeRows.map((row) => ({
      spaceKey: row.spaceKey,
      selectedPageIds: (row.selectedPageIds as string[] | null) ?? null,
    })),
  })
  const current = await getFileContent({
    orgId: input.orgId,
    env: input.env,
    repositoryName,
    branch: input.target.branch,
    path: CONFLUENCE_CONFIG_PATH,
    githubConnectionId,
    rootPath,
  })
  if (!hasConfigYamlChanged({ current, next: yaml })) {
    return { changed: false }
  }
  const pr = getConfigPullRequestPayload({ orgSlug: input.orgSlug })
  const created = await createPullRequestWithFiles({
    orgId: input.orgId,
    env: input.env,
    repositoryName,
    githubConnectionId,
    baseBranch: input.target.branch,
    title: pr.title,
    body: pr.body,
    commitMessage: pr.commitMessage,
    files: [{ path: CONFLUENCE_CONFIG_PATH, content: yaml }],
    rootPath,
  })
  return { pullUrl: created.pullUrl, changed: true }
}
