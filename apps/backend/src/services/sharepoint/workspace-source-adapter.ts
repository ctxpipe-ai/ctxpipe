import type { Env } from "../../config/env.js"
import { formatUnknownError } from "../../db/transientDbRetry.js"
import type { SourceAdapter } from "../../domain/workspace-sources/adapter.js"
import type { SharePointSourceScope } from "../../domain/workspace-sources/providers/sharepoint.js"
import {
  type ExistingSourceFile,
  type ExistingSourceFiles,
  sourceFilesHash,
} from "../../domain/workspace-sources/source-files-hash.js"
import {
  lostSourceItems,
  type SourceItem,
  staleSourcePaths,
  syncSourceItems,
} from "../../domain/workspace-sources/sync-items.js"
import { convertFile, fileType } from "../../knowledge-plane/convert-file.js"
import type { SharePointCheckpoint } from "../../lib/connection-config.js"
import { mapWithConcurrency } from "../../lib/mapWithConcurrency.js"
import {
  getMicrosoftConnection,
  getMicrosoftConnectionConfig,
  type MicrosoftConnection,
  saveMicrosoftCheckpoints,
} from "../../models/microsoft-connector.js"
import { getLogger } from "../../observability/logger.js"
import {
  CONNECTOR_ASSET_MAX_BYTES,
  type ConnectorAssetBytePool,
  connectorAssetCommitFile,
  connectorAssetDownloadLimit,
  consumeConnectorAssetBytePool,
  consumeConnectorAssetCandidate,
  consumeConnectorAssetTransferBytes,
  createConnectorAssetBudget,
  createConnectorAssetBytePool,
  gitBlobSha,
} from "../connectors/assets.js"
import { ProviderAnswerTooLargeError } from "../connectors/bounded-json.js"
import { type GitFileChange, gitFileBytes } from "../git/file-change.js"
import {
  MicrosoftRevokedError,
  microsoftApp,
} from "../microsoft-entra/oauth.js"
import {
  type MicrosoftGraph,
  MicrosoftGraphError,
} from "../microsoft-graph/request.js"
import {
  downloadSharePointFile,
  getSharePointListFile,
  getSharePointPage,
  getSharePointSite,
  listSharePointLibraries,
  listSharePointPages,
  readSharePointDelta,
  type SharePointItem,
  type SharePointPageSummary,
  sharePointGraph,
} from "./client.js"
import {
  type NoText,
  type SharePointImage,
  sharePointDocumentFile,
  sharePointDocuments,
  sharePointFoldersHash,
  sharePointLibraryRoot,
  sharePointLimitFile,
  sharePointPageFile,
  sharePointPageImages,
  sharePointPagePath,
  sharePointPagesRoot,
} from "./converter.js"

const RECONNECT_DETAIL =
  "Microsoft does not accept the ctxpipe access any more. Reconnect SharePoint on the Connectors page."

// Raise it when the converter changes the text of a file, so that the next
// sync reads all pages and documents again.
const FILE_VERSION = "1"

/** The most text of the pages, or of one library, of a site. */
const CONTENT_MAX_BYTES = 64 * 1024 * 1024
/**
 * The most new text of one sync of a connection. It bounds the memory of the
 * worker. The next sync reads the rest.
 */
const SYNC_MAX_BYTES = 128 * 1024 * 1024
/** A very large library comes in with more than one sync. */
const SYNC_MAX_MS = 60 * 60 * 1000

type Site = SharePointSourceScope["sites"][number]
type Item = SourceItem & {
  site: Site
  /** Not set for the pages of the site. */
  library?: Site["libraries"][number]
}

const itemsOf = (scopes: readonly SharePointSourceScope[]): Item[] => [
  ...new Map(
    scopes
      .flatMap(({ sites }) => sites)
      .flatMap((site): Item[] => [
        ...(site.pages ? [{ site, root: sharePointPagesRoot(site) }] : []).map(
          (item) => ({ ...item, key: `pages:${site.id.split(",")[2]}` }),
        ),
        ...site.libraries.map((library) => {
          const root = sharePointLibraryRoot(site, library)
          // The end of the root is a hash of the library and its folder.
          return { site, library, root, key: `library:${root.slice(-13, -1)}` }
        }),
      ])
      .map((item) => [item.root, item]),
  ).values(),
]

/** What one sync of a connection shares between its items. */
type Sync = {
  graph: MicrosoftGraph
  pool: ConnectorAssetBytePool
  remainingBytes: number
  deadlineAt: number
  sites: Map<string, ReturnType<typeof getSharePointSite>>
  /** The document libraries of each site. */
  libraries: Map<string, ReturnType<typeof listSharePointLibraries>>
  /** The reads of one page, document or image that failed, for the log. */
  failures: unknown[]
  /** Set after a list that did not come to its end. The sync deletes nothing. */
  hasCutList: boolean
  /** Set after a rate limit that stayed for all tries. */
  isRateLimited: boolean
}

type EntryRead = {
  files: GitFileChange[]
  kept?: string[]
  isPartial?: boolean
}
type Entry = {
  id: string
  /** False when the file in the repository is still right. */
  isChanged: boolean
  /** Null when it went away. After "failed", its old files stay. */
  read: () => Promise<EntryRead | null | "failed">
}
type ContentRead = {
  files: GitFileChange[]
  preserve: string[]
  retryIds: string[]
  isComplete: boolean
  /** True when Microsoft refused each read. */
  isRefused: boolean
}

/** The files of each page or document, by the id in their paths. */
function pathsById(
  existing: ExistingSourceFiles,
  root: string,
  pattern: RegExp,
): Map<string, string[]> {
  const pathsOf = new Map<string, string[]>()
  for (const path of existing.keys()) {
    const id = pattern.exec(path.slice(root.length))?.[1]
    if (id) pathsOf.set(id, [...(pathsOf.get(id) ?? []), path])
  }
  return pathsOf
}

const isRefusal = (error: unknown) =>
  error instanceof MicrosoftGraphError && error.isNoAccess
/** These end or pause the whole sync, and not only one read. */
const isForAll = (error: unknown) =>
  error instanceof MicrosoftRevokedError ||
  (error instanceof MicrosoftGraphError && error.isRateLimit)

const bytesOf = (files: readonly GitFileChange[]) =>
  files.reduce(
    (total, file) =>
      total +
      (file.encoding === "base64" ? 0 : Buffer.byteLength(file.content)),
    0,
  )

/**
 * Reads the changed entries, from the first to the text limit. An entry that
 * fails keeps its files, and the next sync reads it again. After a rate limit
 * or at a limit of the sync, the rest waits for the next sync too, so that a
 * very large library makes progress with each one.
 */
async function readEntries(input: {
  sync: Sync
  root: string
  what: string
  entries: readonly Entry[]
  existing: ExistingSourceFiles
  pathsOf: ReadonlyMap<string, string[]>
}): Promise<ContentRead> {
  const { sync, root, what, entries, existing, pathsOf } = input
  const storedBytes = (paths: readonly string[]) =>
    paths.reduce((total, path) => total + (existing.get(path)?.bytes ?? 0), 0)

  const result: ContentRead = {
    files: [],
    preserve: [],
    retryIds: [],
    isComplete: true,
    isRefused: false,
  }
  let textBytes = 0
  let tried = 0
  let refused = 0
  const read = async (entry: Entry): Promise<EntryRead | null | "failed"> => {
    if (
      sync.isRateLimited ||
      sync.remainingBytes <= 0 ||
      Date.now() > sync.deadlineAt
    )
      return "failed"
    try {
      tried += 1
      const done = await entry.read()
      if (done && done !== "failed") sync.remainingBytes -= bytesOf(done.files)
      return done
    } catch (error) {
      if (error instanceof MicrosoftRevokedError) throw error
      if (isForAll(error)) sync.isRateLimited = true
      if (isRefusal(error)) refused += 1
      sync.failures.push(error)
      return "failed"
    }
  }
  for (let start = 0; start < entries.length; start += 20) {
    const batch = entries.slice(start, start + 20)
    // A conversion can use 512 MiB.
    const reads = await mapWithConcurrency(batch, 2, async (entry) =>
      entry.isChanged ? await read(entry) : "same",
    )
    for (const [index, { id, isChanged }] of batch.entries()) {
      const done = reads[index]
      const paths = pathsOf.get(id) ?? []
      const isRead = typeof done === "object" && done !== null
      // It went away after the list.
      if (done === null) continue
      const bytes = isRead ? bytesOf(done.files) : storedBytes(paths)
      if (textBytes + bytes > CONTENT_MAX_BYTES) {
        getLogger().warn("sharepoint_text_limit", {
          step: "sharepoint.sources.limit",
        })
        result.files.push(sharePointLimitFile(root, what))
        return result
      }
      textBytes += bytes
      if (isRead) {
        result.files.push(...done.files)
        result.preserve.push(...(done.kept ?? []))
      } else result.preserve.push(...paths)
      if (isRead ? done.isPartial : isChanged) {
        result.isComplete = false
        if (paths.length || isRead) result.retryIds.push(id)
      }
    }
  }
  result.isRefused = refused > 0 && refused === tried
  return result
}

/** A page that someone edits now shows its draft. */
const isPublished = (page: SharePointPageSummary) =>
  page.publishingState?.level === "published"

/**
 * The bytes of a page image, or null when the file is not for this page. A
 * person who edits the page can write the id of each file there, also of one
 * that only the connected account can open. So the file must be an image, in the
 * Site Assets of the site or in a library that the source selects completely.
 */
async function readImage(input: {
  sync: Sync
  site: Site
  siteUrl: string
  image: SharePointImage
  maxBytes: number
  deadlineAt: number
}): Promise<Buffer | null> {
  const { sync, site, siteUrl, image, maxBytes, deadlineAt } = input
  const file = await getSharePointListFile(
    sync.graph,
    site.id,
    image,
    deadlineAt,
  )
  const { driveId } = file.parentReference
  const isShared =
    file.webUrl
      .toLowerCase()
      .startsWith(`${siteUrl}/SiteAssets/`.toLowerCase()) ||
    site.libraries.some(({ id, folder }) => id === driveId && !folder)
  if (!isShared || !file.file?.mimeType?.startsWith("image/")) return null
  const bytes = await downloadSharePointFile(
    sync.graph,
    driveId,
    file.id,
    maxBytes,
    deadlineAt,
  )
  // PNG, JPEG, GIF and WebP.
  return /^(?:\x89PNG|\xff\xd8\xff|GIF8|RIFF[^]{4}WEBP)/.test(
    bytes.toString("latin1", 0, 12),
  )
    ? bytes
    : null
}

/** A page with its images. */
async function readPage(
  sync: Sync,
  site: Site,
  siteUrl: string,
  pageId: string,
  existing: ExistingSourceFiles,
): Promise<EntryRead | null | "failed"> {
  const page = await getSharePointPage(sync.graph, site.id, pageId)
  if (!page) return null
  // Someone started to edit it after the list.
  if (!isPublished(page)) return "failed"
  const folder = `${sharePointPagesRoot(site)}${sharePointPagePath(page).replace(/index\.md$/, "")}`
  const copied = new Set<string>()
  const assets: GitFileChange[] = []
  const kept: string[] = []
  let isPartial = false
  const budget = createConnectorAssetBudget()
  for (const image of sharePointPageImages(page, site.id)) {
    const path = `${folder}${image.path}`
    const keep = () => {
      if (!existing.has(path)) return
      copied.add(image.path)
      kept.push(path)
    }
    if (
      sync.pool.remainingAssets <= 0 ||
      sync.pool.remainingBytes <= 0 ||
      !consumeConnectorAssetCandidate(budget)
    ) {
      keep()
      isPartial ||=
        sync.pool.remainingAssets <= 0 ||
        sync.pool.remainingBytes <= 0 ||
        budget.deadlineAt <= Date.now()
      continue
    }
    const own = connectorAssetDownloadLimit(budget).maxBytes
    const maxBytes = Math.min(own, sync.pool.remainingBytes)
    try {
      const bytes = await readImage({
        sync,
        site,
        siteUrl,
        image,
        maxBytes,
        deadlineAt: budget.deadlineAt,
      })
      if (!bytes) continue
      consumeConnectorAssetTransferBytes(budget, bytes.byteLength)
      // The pool is for new files, so that each sync comes to later images.
      if (existing.get(path)?.sha === gitBlobSha(bytes)) {
        keep()
        continue
      }
      if (!consumeConnectorAssetBytePool(sync.pool, bytes.byteLength)) {
        keep()
        isPartial = true
        continue
      }
      copied.add(image.path)
      assets.push(connectorAssetCommitFile(path, bytes))
    } catch (error) {
      if (isForAll(error)) throw error
      if (error instanceof ProviderAnswerTooLargeError) {
        consumeConnectorAssetTransferBytes(budget, maxBytes)
        isPartial ||= maxBytes < own
        continue
      }
      sync.failures.push(error)
      if (isRefusal(error)) continue
      keep()
      isPartial = true
    }
  }
  return {
    files: [sharePointPageFile({ site, page, copied }), ...assets],
    kept,
    isPartial,
  }
}

const newestFirst = <T>(items: readonly T[], timeOf: (item: T) => string) =>
  [...items].sort((a, b) => (timeOf(a) < timeOf(b) ? 1 : -1))

type ItemResult =
  | { missing: string }
  | {
      files: GitFileChange[]
      preserve: string[]
      checkpoint: Omit<SharePointCheckpoint, "files">
    }

/**
 * What a sync writes when a list is above the limits: the content that fits, a
 * file that says so, and each file that is there now.
 */
const withCutList = (
  root: string,
  what: string,
  read: ContentRead,
  existing: ExistingSourceFiles,
) => ({
  files: [
    ...read.files.filter((file) => file.path !== `${root}index.md`),
    sharePointLimitFile(root, what),
  ],
  preserve: [...existing.keys()],
})

/** The site is open, but not this part of it. */
const refusedPart = ({ site, library }: Item) => ({
  missing: `SharePoint does not let ctxpipe read the ${library ? `library ${library.name}` : "pages"} of the site ${site.name}. Give the connected account access, or remove this part from the source.`,
})

/**
 * The published pages of a site. The list gives the time of the last change of
 * each page, so only a changed page needs a request.
 */
async function readPages(
  sync: Sync,
  item: Item,
  siteUrl: string,
  existing: ExistingSourceFiles,
  last: SharePointCheckpoint | undefined,
): Promise<ItemResult> {
  const { site, root } = item
  const { pages, isCut } = await listSharePointPages(sync.graph, site.id)
  if (isCut) sync.hasCutList = true
  if (!pages.length && existing.size)
    return {
      missing: `SharePoint gives no pages of the site ${site.name}. Give the connected account access to them, or remove them from the source.`,
    }
  const changedOf = (page: (typeof pages)[number]) =>
    page.lastModifiedDateTime ?? ""
  // The title of a draft can be new, so its id finds the published copy.
  const pathsOf = pathsById(
    existing,
    root,
    /^[^/]*--([0-9a-f-]{36})\/(?:index\.md|assets\/[^/]+)$/,
  )
  const retry = new Set(last?.retryIds)
  const since = last?.changedSince
  const read = await readEntries({
    sync,
    root,
    what: "pages",
    existing,
    pathsOf,
    entries: newestFirst(
      pages.filter((page) => isPublished(page) || pathsOf.has(page.id)),
      changedOf,
    ).map((page) => ({
      id: page.id,
      isChanged:
        isPublished(page) &&
        (!since ||
          changedOf(page) >= since ||
          retry.has(page.id) ||
          !existing.has(`${root}${sharePointPagePath(page)}`)),
      read: () => readPage(sync, site, siteUrl, page.id, existing),
    })),
  })
  if (read.isRefused) return refusedPart(item)
  // A page can be published later with no new time.
  const drafts = pages.filter(
    (page) => !isPublished(page) && pathsOf.has(page.id),
  )
  return {
    ...(isCut ? withCutList(root, "pages", read, existing) : read),
    checkpoint: {
      // A page that a cut list does not name can have an older change.
      changedSince: isCut ? since : pages.map(changedOf).sort().at(-1),
      retryIds: [...read.retryIds, ...drafts.map((page) => page.id)],
      isComplete: read.isComplete && !isCut,
    },
  }
}

/** The text of a document, or why there is none. */
async function readDocumentText(
  sync: Sync,
  driveId: string,
  item: SharePointItem,
): Promise<{ text: string } | { noText: NoText }> {
  if (item.malware) return { noText: "malware" }
  const isPlain = /\.(?:md|markdown|txt|csv)$/i.test(item.name)
  const type = fileType(item.name.toLowerCase())
  const format =
    type?.kind === "convert" && type.format !== "svg" ? type.format : null
  if (!isPlain && !format) return { noText: "no-converter" }
  if (item.size > CONNECTOR_ASSET_MAX_BYTES) return { noText: "too-large" }
  let bytes: Buffer
  try {
    bytes = await downloadSharePointFile(
      sync.graph,
      driveId,
      item.id,
      CONNECTOR_ASSET_MAX_BYTES,
    )
  } catch (error) {
    if (error instanceof ProviderAnswerTooLargeError)
      return { noText: "too-large" }
    throw error
  }
  if (!format) return { text: bytes.toString("utf8").replace(/^\uFEFF/, "") }
  const conversion = await convertFile(format, bytes)
  if (conversion.kind === "text") return { text: conversion.text }
  if (conversion.kind === "image") return { noText: "no-converter" }
  switch (conversion.failure) {
    case "encrypted":
    case "no-text-layer":
      return { noText: conversion.failure }
    case "too-large":
    case "too-many-pages":
      return { noText: "too-large" }
    default:
      return { noText: "unreadable" }
  }
}

/**
 * The documents of a library. The delta query tells what changed after the
 * last sync. When something did, the full list gives the tree, because a
 * folder with a new name moves its files and the delta does not name them.
 */
async function readLibrary(
  sync: Sync,
  item: Item & { library: NonNullable<Item["library"]> },
  existing: ExistingSourceFiles,
  last: SharePointCheckpoint | undefined,
): Promise<ItemResult> {
  const { site, library, root } = item
  const { graph } = sync
  const libraries =
    sync.libraries.get(site.id) ?? listSharePointLibraries(graph, site.id)
  sync.libraries.set(site.id, libraries)
  const found = (await libraries).find(({ id }) => id === library.id)
  // Also a library of another site: the source must name its site.
  if (!found)
    return {
      missing: `The site ${site.name} has no document library ${library.name} that the connected account can open. Give it access, or remove the library from the source.`,
    }
  const changesAfter = async (deltaLink: string | undefined) =>
    deltaLink ? await readSharePointDelta(graph, library.id, deltaLink) : null
  const first = await changesAfter(last?.deltaLink)
  // The root comes with each change below it.
  const hasChange = [...(first?.items.values() ?? [])].some(
    (changed) => !changed.root,
  )
  if (first && last?.isComplete && !last.retryIds.length && !hasChange)
    return {
      files: [],
      preserve: [...existing.keys()],
      checkpoint: {
        deltaLink: first.deltaLink ?? undefined,
        folders: last.folders,
        retryIds: [],
        isComplete: true,
      },
    }
  const all = await readSharePointDelta(graph, library.id)
  if (!all) throw new Error("Microsoft Graph gave no list of the library")
  const isCut = !all.deltaLink
  if (isCut) sync.hasCutList = true
  // Read again, so that it names each change that the full list shows.
  const changes = first && (await changesAfter(last?.deltaLink))
  // The items of a cut list whose folders are not in it have no place.
  const documents =
    sharePointDocuments(all.items, library.folder?.id) ?? (isCut ? [] : null)
  if (!documents)
    return {
      missing: `The folder ${library.folder?.name} is not in the library ${library.name} of the site ${site.name} any more. Select another folder, or remove the library from the source.`,
    }
  if (!documents.length && existing.size && !isCut)
    return {
      missing: `SharePoint gives no files of the library ${library.name} of the site ${site.name}. Give the connected account access to them, or remove the library from the source.`,
    }
  const retry = new Set(last?.retryIds)
  const pathsOf = pathsById(existing, root, /--([A-Z0-9]+)\.md$/)
  const folders = sharePointFoldersHash(documents)
  // The files show the address of their folders, and the delta does not name a
  // file when only its folder has a new name.
  const movedFolders = new Set(
    folders === last?.folders
      ? []
      : [...(changes?.items.values() ?? [])]
          .filter((changed) => changed.folder && !changed.root)
          .map(({ id }) => id),
  )
  const read = await readEntries({
    sync,
    root,
    what: "documents",
    existing,
    pathsOf,
    entries: newestFirst(
      documents,
      (document) => document.item.lastModifiedDateTime ?? "",
    ).map((document) => ({
      id: document.item.id,
      isChanged:
        !changes ||
        changes.items.has(document.item.id) ||
        retry.has(document.item.id) ||
        document.folders.some(({ id }) => movedFolders.has(id)) ||
        !existing.has(`${root}${document.path}`),
      read: async () => {
        const content = await readDocumentText(
          sync,
          library.id,
          document.item,
        ).catch((error: unknown) => {
          if (isForAll(error) || pathsOf.has(document.item.id)) throw error
          sync.failures.push(error)
          return { noText: "failed" as const }
        })
        return {
          files: [
            sharePointDocumentFile({
              site,
              library,
              libraryUrl: found.webUrl,
              document,
              content,
            }),
          ],
          isPartial: "noText" in content && content.noText === "failed",
        }
      },
    })),
  })
  return {
    ...(isCut ? withCutList(root, "documents", read, existing) : read),
    checkpoint: {
      retryIds: read.retryIds,
      isComplete: read.isComplete && !isCut,
      folders,
      // The older link: a change between the lists comes again.
      deltaLink: (first ?? all).deltaLink ?? undefined,
    },
  }
}

async function loadConnection(
  orgId: string,
  connectionId: string,
  env: Env,
): Promise<MicrosoftConnection> {
  const connection = await getMicrosoftConnection(
    { type: "sharepoint", orgId, connectionId },
    env,
  )
  if (!connection) throw new Error("The SharePoint connection does not exist")
  return connection
}

const noAccess = (name: string) =>
  `ctxpipe cannot read the SharePoint site ${name}. A SharePoint administrator must grant the site to ctxpipe, and the connected account must be able to open it. Or remove the site from the source.`

/**
 * The SharePoint adapter of the Workspace sources sync (ADR-090). It writes
 * the published pages and the documents of the selected sites under
 * `sharepoint/sites/<site>/`.
 */
export const sharePointSourceAdapter: SourceAdapter<SharePointSourceScope> = {
  provider: "sharepoint",
  managedPaths: (scope) => itemsOf([scope]).map((item) => item.root),
  async fetch({
    orgId,
    connectionId,
    scopes,
    env,
    existing = [],
    countFailures,
  }) {
    const items = itemsOf(scopes)
    const connection = await loadConnection(orgId, connectionId, env)
    // A revoked connection keeps every file until a reconnect.
    if (connection.status === "revoked")
      return { files: [], keepPaths: items.map((item) => item.root) }
    const sync: Sync = {
      graph: sharePointGraph(connection, env),
      pool: createConnectorAssetBytePool(),
      remainingBytes: SYNC_MAX_BYTES,
      deadlineAt: Date.now() + SYNC_MAX_MS,
      sites: new Map(),
      libraries: new Map(),
      failures: [],
      hasCutList: false,
      isRateLimited: false,
    }
    const saved = connection.sharePointCheckpoints ?? {}
    const checkpoints: Record<string, SharePointCheckpoint> = {}
    const filesOf = new Map<string, Map<string, ExistingSourceFile>>(
      items.map((item) => [
        item.root,
        new Map(
          existing
            .filter((file) => file.path.startsWith(item.root))
            .map((file) => [file.path, file]),
        ),
      ]),
    )
    const { unreachable: _unreachable, ...result } = await syncSourceItems({
      provider: "sharepoint",
      orgId,
      connectionId,
      items,
      skip: () => sync.isRateLimited,
      sourceSync: connection.sourceSync,
      countFailures,
      existing,
      read: async (item) => {
        const { site, library, root } = item
        const own = filesOf.get(root) ?? new Map<string, ExistingSourceFile>()
        const shas = new Map([...own].map(([path, { sha }]) => [path, sha]))
        const last =
          saved[root] &&
          saved[root].files === sourceFilesHash(FILE_VERSION, shas)
            ? saved[root]
            : undefined
        try {
          const reading =
            sync.sites.get(site.id) ?? getSharePointSite(sync.graph, site.id)
          sync.sites.set(site.id, reading)
          const open = await reading
          if (!open) return { missing: noAccess(site.name) }
          const read = library
            ? await readLibrary(sync, { ...item, library }, own, last)
            : await readPages(sync, item, open.webUrl, own, last)
          if ("missing" in read) return read
          for (const path of staleSourcePaths([...own.keys()], read))
            shas.delete(path)
          for (const file of read.files)
            shas.set(file.path, gitBlobSha(gitFileBytes(file)))
          const files = sourceFilesHash(FILE_VERSION, shas)
          if (files) checkpoints[root] = { ...read.checkpoint, files }
          return read
        } catch (error) {
          if (isRefusal(error)) return refusedPart(item)
          sync.hasCutList = true
          sync.isRateLimited ||=
            error instanceof MicrosoftGraphError && error.isRateLimit
          throw error
        }
      },
      isRevoked: (error) => error instanceof MicrosoftRevokedError,
      // `withMicrosoftToken` marked the row before it threw the error.
      markRevoked: async () => {},
    })
    if (sync.failures.length)
      getLogger().warn("sharepoint_reads_failed", {
        step: "sharepoint.sources.read",
        connectionId,
        failed: sync.failures.length,
        error: formatUnknownError(sync.failures.at(-1)),
      })
    // An item that was not read keeps its last checkpoint.
    await saveMicrosoftCheckpoints(connection, {
      sharePointCheckpoints: Object.fromEntries(
        items.flatMap(({ root }) => {
          const checkpoint = checkpoints[root] ?? saved[root]
          return checkpoint ? [[root, checkpoint]] : []
        }),
      ),
    })
    // One lost site must not stop the sync of the others, so the source stays
    // `ok`, and `syncStatus` shows the problem.
    // A sync with a list that did not come to its end deletes nothing.
    return sync.hasCutList ? { ...result, deletePaths: [] } : result
  },
  async checkAccess({ orgId, connectionId, scope, env }) {
    const connection = await loadConnection(orgId, connectionId, env)
    if (connection.status === "revoked") return RECONNECT_DETAIL
    // The source stays `ok`, so that it syncs when the settings are back.
    if (!microsoftApp(env))
      return {
        okDetail:
          "The operator of this ctxpipe deployment removed the Microsoft Entra settings, so SharePoint does not sync.",
      }
    const graph = sharePointGraph(connection, env, { isInteractive: true })
    try {
      const problems = await mapWithConcurrency(
        scope.sites,
        5,
        async ({ id, name }) =>
          (await getSharePointSite(graph, id)) ? [] : [noAccess(name)],
      )
      const lost = problems.flat()
      if (!lost.length) return null
      const detail = lost.join(" ")
      return lost.length < scope.sites.length ? { okDetail: detail } : detail
    } catch (error) {
      if (error instanceof MicrosoftRevokedError) return RECONNECT_DETAIL
      // During an outage, a failure that the sync recorded still shows.
      const detail = lostSourceItems(
        connection.sourceSync,
        itemsOf([scope]),
      ).join(" ")
      return detail ? { okDetail: detail } : null
    }
  },
  async syncStatus({ orgId, connectionId, scope }) {
    const config = await getMicrosoftConnectionConfig({
      type: "sharepoint",
      orgId,
      connectionId,
    })
    if (!config) return null
    const detail =
      config.status === "revoked"
        ? RECONNECT_DETAIL
        : lostSourceItems(config.sourceSync, itemsOf([scope])).join(" ")
    return detail ? { status: "out_of_access" as const, detail } : null
  },
}
