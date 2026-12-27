import type { Env } from "../../config/env.js"
import type { SourceAdapter } from "../../domain/workspace-sources/adapter.js"
import type { SharePointSourceScope } from "../../domain/workspace-sources/providers/sharepoint.js"
import {
  type ExistingSourceFile,
  type ExistingSourceFiles,
  sourceFilesHash,
} from "../../domain/workspace-sources/source-files-hash.js"
import {
  SOURCE_ITEM_MAX_TRIES,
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
  GraphListTooLongError,
  type MicrosoftGraph,
  MicrosoftGraphError,
} from "../microsoft-graph/request.js"
import {
  downloadSharePointFile,
  downloadSharePointImage,
  getSharePointPage,
  getSharePointSite,
  listSharePointLibraries,
  listSharePointPages,
  readSharePointDelta,
  type SharePointItem,
  sharePointGraph,
} from "./client.js"
import {
  type NoText,
  sharePointDocumentFile,
  sharePointDocuments,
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
  read: () => Promise<EntryRead | null>
}
type ContentRead = {
  files: GitFileChange[]
  preserve: string[]
  retryIds: string[]
  isComplete: boolean
}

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
}): Promise<ContentRead> {
  const { sync, root, what, entries, existing } = input
  const pathsOf = new Map<string, string[]>()
  for (const path of existing.keys()) {
    const id = /--([\w-]+)(?:\.md|\/index\.md|\/assets\/[^/]+)$/.exec(path)?.[1]
    if (!id) continue
    const paths = pathsOf.get(id)
    if (paths) paths.push(path)
    else pathsOf.set(id, [path])
  }
  const storedBytes = (paths: readonly string[]) =>
    paths.reduce((total, path) => total + (existing.get(path)?.bytes ?? 0), 0)

  const result: ContentRead = {
    files: [],
    preserve: [],
    retryIds: [],
    isComplete: true,
  }
  let textBytes = 0
  const read = async (entry: Entry): Promise<EntryRead | null | "failed"> => {
    if (
      sync.isRateLimited ||
      sync.remainingBytes <= 0 ||
      Date.now() > sync.deadlineAt
    )
      return "failed"
    try {
      const done = await entry.read()
      sync.remainingBytes -= bytesOf(done?.files ?? [])
      return done
    } catch (error) {
      if (error instanceof MicrosoftRevokedError) throw error
      if (error instanceof MicrosoftGraphError && error.isRateLimit)
        sync.isRateLimited = true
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
  return result
}

/** A page with its images. */
async function readPage(
  sync: Sync,
  site: Site,
  pageId: string,
  existing: ExistingSourceFiles,
): Promise<EntryRead | null> {
  const page = await getSharePointPage(sync.graph, site.id, pageId)
  if (!page) return null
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
        sync.pool.remainingAssets <= 0 || sync.pool.remainingBytes <= 0
      continue
    }
    const own = connectorAssetDownloadLimit(budget).maxBytes
    const maxBytes = Math.min(own, sync.pool.remainingBytes)
    try {
      const bytes = await downloadSharePointImage(
        sync.graph,
        site.id,
        image,
        maxBytes,
      )
      consumeConnectorAssetTransferBytes(budget, bytes.byteLength)
      if (!consumeConnectorAssetBytePool(sync.pool, bytes.byteLength)) {
        keep()
        isPartial = true
        continue
      }
      copied.add(image.path)
      assets.push(connectorAssetCommitFile(path, bytes))
    } catch (error) {
      if (error instanceof MicrosoftRevokedError) throw error
      if (error instanceof ProviderAnswerTooLargeError) {
        consumeConnectorAssetTransferBytes(budget, maxBytes)
        isPartial ||= maxBytes < own
        continue
      }
      if (error instanceof MicrosoftGraphError && error.isRateLimit) throw error
      if (error instanceof MicrosoftGraphError && error.isNoAccess) continue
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
      checkpoint: Omit<SharePointCheckpoint, "files"> | null
    }

/**
 * The published pages of a site. The list gives the time of the last change of
 * each page, so only a changed page needs a request.
 */
async function readPages(
  sync: Sync,
  item: Item,
  existing: ExistingSourceFiles,
  last: SharePointCheckpoint | undefined,
): Promise<ItemResult> {
  const { site, root } = item
  const pages = await listSharePointPages(sync.graph, site.id)
  if (!pages.length && existing.size)
    return {
      missing: `SharePoint gives no pages of the site ${site.name}. Give the connected account access to them, or remove them from the source.`,
    }
  const changedOf = (page: (typeof pages)[number]) =>
    page.lastModifiedDateTime ?? ""
  // A page that someone edits now shows its draft. Its published copy stays.
  const isPublished = (page: (typeof pages)[number]) =>
    page.publishingState?.level === "published"
  const retry = new Set(last?.retryIds)
  const since = last?.changedSince
  const read = await readEntries({
    sync,
    root,
    what: "pages",
    existing,
    entries: newestFirst(
      pages.filter(
        (page) =>
          isPublished(page) ||
          existing.has(`${root}${sharePointPagePath(page)}`),
      ),
      changedOf,
    ).map((page) => ({
      id: page.id,
      isChanged:
        isPublished(page) &&
        (!since ||
          changedOf(page) >= since ||
          retry.has(page.id) ||
          !existing.has(`${root}${sharePointPagePath(page)}`)),
      read: () => readPage(sync, site, page.id, existing),
    })),
  })
  // A page can be published later with no new time.
  const drafts = pages.filter((page) => !isPublished(page))
  return {
    files: read.files,
    preserve: read.preserve,
    checkpoint: {
      changedSince: pages.map(changedOf).sort().at(-1),
      retryIds: [...read.retryIds, ...drafts.map((page) => page.id)],
      isComplete: read.isComplete,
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
  const found = (await listSharePointLibraries(graph, site.id)).find(
    ({ id }) => id === library.id,
  )
  // Also a library of another site: the source must name its site.
  if (!found)
    return {
      missing: `The site ${site.name} has no document library ${library.name} that the connected account can open. Give it access, or remove the library from the source.`,
    }
  try {
    const changes = last?.deltaLink
      ? await readSharePointDelta(graph, library.id, last.deltaLink)
      : null
    const retry = new Set(changes ? last?.retryIds : [])
    // The root comes with each change below it.
    const hasChange = [...(changes?.items.values() ?? [])].some(
      (changed) => !changed.root,
    )
    if (changes && last?.isComplete && !retry.size && !hasChange)
      return {
        files: [],
        preserve: [...existing.keys()],
        checkpoint: {
          deltaLink: changes.deltaLink,
          retryIds: [],
          isComplete: true,
        },
      }
    const all = await readSharePointDelta(graph, library.id)
    if (!all) throw new Error("Microsoft Graph gave no list of the library")
    const documents = sharePointDocuments(all.items, library.folder?.id)
    if (!documents)
      return {
        missing: `The folder ${library.folder?.name} is not in the library ${library.name} of the site ${site.name} any more. Select another folder, or remove the library from the source.`,
      }
    if (!documents.length && existing.size)
      return {
        missing: `SharePoint gives no files of the library ${library.name} of the site ${site.name}. Give the connected account access to them, or remove the library from the source.`,
      }
    const { files, preserve, ...state } = await readEntries({
      sync,
      root,
      what: "documents",
      existing,
      entries: newestFirst(
        documents,
        (document) => document.item.lastModifiedDateTime ?? "",
      ).map((document) => ({
        id: document.item.id,
        isChanged:
          !changes ||
          changes.items.has(document.item.id) ||
          retry.has(document.item.id) ||
          !existing.has(`${root}${document.path}`),
        read: async () => ({
          files: [
            sharePointDocumentFile({
              site,
              library,
              libraryUrl: found.webUrl,
              document,
              content: await readDocumentText(sync, library.id, document.item),
            }),
          ],
        }),
      })),
    })
    return {
      files,
      preserve,
      // The older link: a change between the two lists comes again.
      checkpoint: { ...state, deltaLink: (changes ?? all).deltaLink },
    }
  } catch (error) {
    if (!(error instanceof GraphListTooLongError)) throw error
    return {
      missing: `The library ${library.name} of the site ${site.name} has more files than ctxpipe can list. Put the files to share in a smaller library.`,
    }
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

/** The parts of a scope that failed in too many sync cycles. */
const lostContent = (
  config: Pick<MicrosoftConnection, "sourceSync">,
  scope: SharePointSourceScope,
): string[] => [
  ...new Set(
    itemsOf([scope]).flatMap(({ key }) => {
      const failure = config.sourceSync?.failures[key]
      return failure && failure.tries >= SOURCE_ITEM_MAX_TRIES
        ? [failure.detail]
        : []
    }),
  ),
]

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
    const sites = new Map<string, ReturnType<typeof getSharePointSite>>()
    let hasFailedRead = false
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
            sites.get(site.id) ?? getSharePointSite(sync.graph, site.id)
          sites.set(site.id, reading)
          if (!(await reading)) return { missing: noAccess(site.name) }
          const read = library
            ? await readLibrary(sync, { ...item, library }, own, last)
            : await readPages(sync, item, own, last)
          if ("missing" in read) return read
          for (const path of staleSourcePaths([...own.keys()], read))
            shas.delete(path)
          for (const file of read.files)
            shas.set(file.path, gitBlobSha(gitFileBytes(file)))
          const files = sourceFilesHash(FILE_VERSION, shas)
          if (read.checkpoint && files)
            checkpoints[root] = { ...read.checkpoint, files }
          return read
        } catch (error) {
          // The site is open, but not this part of it.
          if (error instanceof MicrosoftGraphError && error.isNoAccess)
            return {
              missing: `SharePoint does not let ctxpipe read the ${library ? `library ${library.name}` : "pages"} of the site ${site.name}. Give the connected account access, or remove this part from the source.`,
            }
          hasFailedRead = true
          sync.isRateLimited ||=
            error instanceof MicrosoftGraphError && error.isRateLimit
          throw error
        }
      },
      isRevoked: (error) => error instanceof MicrosoftRevokedError,
      // `withMicrosoftToken` marked the row before it threw the error.
      markRevoked: async () => {},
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
    return hasFailedRead ? { ...result, deletePaths: [] } : result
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
      const detail = lostContent(connection, scope).join(" ")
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
        : lostContent(config, scope).join(" ")
    return detail ? { status: "out_of_access" as const, detail } : null
  },
}
