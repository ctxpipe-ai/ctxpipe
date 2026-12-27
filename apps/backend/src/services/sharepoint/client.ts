import { z } from "zod"

import type { Env } from "../../config/env.js"
import {
  sharePointDriveIdSchema,
  sharePointItemIdSchema,
  sharePointSiteIdSchema,
} from "../../domain/workspace-sources/providers/sharepoint.js"
import type { MicrosoftConnection } from "../../models/microsoft-connector.js"
import { withMicrosoftToken } from "../microsoft-entra/access.js"
import type { MicrosoftProvider } from "../microsoft-entra/oauth.js"
import { downloadGraphFile } from "../microsoft-graph/download.js"
import {
  GraphListTooLongError,
  graphPages,
  graphUrl,
  type MicrosoftGraph,
  MicrosoftGraphError,
  readGraph,
} from "../microsoft-graph/request.js"

/**
 * `Sites.Selected` as a delegated permission (ADR-090): Microsoft gives only a
 * site that an administrator granted to the app, and that the person can open
 * (https://learn.microsoft.com/en-us/graph/permissions-selected-overview).
 */
export const sharePointProvider: MicrosoftProvider = {
  type: "sharepoint",
  label: "SharePoint",
  resource: "https://graph.microsoft.com",
  permissions: ["Sites.Selected"],
}

export const sharePointGraph = (
  connection: MicrosoftConnection,
  env: Env,
  options: { isInteractive?: boolean } = {},
): MicrosoftGraph => ({
  withToken: (call) =>
    withMicrosoftToken(sharePointProvider, connection, env, call),
  isInteractive: options.isInteractive ?? false,
  pausedUntil: 0,
})

const nextLink = { "@odata.nextLink": z.string().optional() }
const text = z.string().nullish()
const person = z
  .object({ user: z.object({ displayName: text }).nullish() })
  .nullish()

const siteSchema = z.object({
  id: z.string().toLowerCase().pipe(sharePointSiteIdSchema),
  displayName: text,
  webUrl: z.url(),
})
export type SharePointSite = z.infer<typeof siteSchema>

/**
 * The host and the path of a site address that a person pasted, or null. A
 * link to a page or a file of the site is good too. The sites of personal
 * OneDrive folders are not.
 */
export function parseSharePointSiteUrl(
  address: string,
): { host: string; path: string | null } | null {
  const url = address.trim()
  if (!URL.canParse(url)) return null
  const { protocol, hostname, port, pathname } = new URL(url)
  if (
    protocol !== "https:" ||
    port ||
    !/^(?![a-z0-9-]*-my\.)[a-z0-9][a-z0-9-]*\.sharepoint\.com$/.test(hostname)
  )
    return null
  // A sharing link has `/:w:/r` before the path of the site.
  const path = /^(?:\/:[a-z]:\/[a-z])?\/(sites|teams)\/([^/]+)/i.exec(pathname)
  if (!path) return { host: hostname, path: null }
  try {
    return {
      host: hostname,
      path: `${path[1]?.toLowerCase()}/${decodeURIComponent(path[2] ?? "")}`,
    }
  } catch {
    return null
  }
}

/**
 * A site by its id or its address, or null when the app or the person cannot
 * read it.
 */
export async function getSharePointSite(
  graph: MicrosoftGraph,
  site: string | { host: string; path: string | null },
): Promise<SharePointSite | null> {
  const path =
    typeof site === "string"
      ? [sharePointSiteIdSchema.parse(site)]
      : site.path
        ? [`${site.host}:`, ...site.path.split("/")]
        : [site.host]
  try {
    return await readGraph(graph, siteSchema, graphUrl(["sites", ...path]))
  } catch (error) {
    if (error instanceof MicrosoftGraphError && error.isNoAccess) return null
    throw error
  }
}

const driveSchema = z.object({
  id: z.string(),
  name: z.string(),
  driveType: text,
  webUrl: z.string(),
})
export type SharePointLibrary = z.infer<typeof driveSchema>

/** The document libraries of a site. */
export async function listSharePointLibraries(
  graph: MicrosoftGraph,
  siteId: string,
): Promise<SharePointLibrary[]> {
  const libraries: SharePointLibrary[] = []
  for await (const page of graphPages(
    graph,
    z.object({ value: z.array(driveSchema), ...nextLink }),
    graphUrl(["sites", sharePointSiteIdSchema.parse(siteId), "drives"]),
  ))
    libraries.push(...page.value)
  return libraries.filter(
    ({ id, driveType }) =>
      driveType === "documentLibrary" &&
      sharePointDriveIdSchema.safeParse(id).success,
  )
}

/** The folders at the top of a library. */
export async function listSharePointFolders(
  graph: MicrosoftGraph,
  driveId: string,
): Promise<Array<{ id: string; name: string }>> {
  const folders: Array<{ id: string; name: string }> = []
  for await (const page of graphPages(
    graph,
    z.object({
      value: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          folder: z.object({}).nullish(),
        }),
      ),
      ...nextLink,
    }),
    graphUrl(
      ["drives", sharePointDriveIdSchema.parse(driveId), "root", "children"],
      { $select: "id,name,folder", $top: "200" },
    ),
  ))
    for (const { id, name, folder } of page.value)
      if (folder && sharePointItemIdSchema.safeParse(id).success)
        folders.push({ id, name })
  return folders.sort((a, b) => a.name.localeCompare(b.name))
}

// Only the fields that a file shows. Zod drops the rest, so an address of a
// person and a download URL never reach a file.
const driveItemSchema = z.object({
  id: z.string(),
  name: z.string().default(""),
  size: z.number().default(0),
  webUrl: text,
  createdDateTime: text,
  lastModifiedDateTime: text,
  lastModifiedBy: person,
  parentReference: z.object({ id: text }).nullish(),
  file: z.object({}).nullish(),
  folder: z.object({}).nullish(),
  root: z.object({}).nullish(),
  deleted: z.object({}).nullish(),
  malware: z.object({}).nullish(),
})
export type SharePointItem = z.infer<typeof driveItemSchema>

/**
 * The items of a library with the delta query: all of them, or those that
 * changed after `deltaLink`. Null when Microsoft does not accept that link any
 * more, or when too much changed, and all items must be read again
 * (https://learn.microsoft.com/en-us/graph/api/driveitem-delta). A library above
 * the limits of a list gives its first items and no link.
 */
export async function readSharePointDelta(
  graph: MicrosoftGraph,
  driveId: string,
  deltaLink?: string,
): Promise<{
  items: Map<string, SharePointItem>
  deltaLink: string | null
} | null> {
  const items = new Map<string, SharePointItem>()
  let end: string | undefined
  try {
    for await (const page of graphPages(
      graph,
      z.object({
        value: z.array(driveItemSchema),
        "@odata.deltaLink": z.string().optional(),
        ...nextLink,
      }),
      deltaLink ??
        graphUrl(
          ["drives", sharePointDriveIdSchema.parse(driveId), "root", "delta"],
          {
            $select:
              "id,name,size,webUrl,createdDateTime,lastModifiedDateTime,lastModifiedBy,parentReference,file,folder,root,deleted,malware",
          },
        ),
    )) {
      // An item can come more than one time, and the last one counts.
      for (const item of page.value) items.set(item.id, item)
      end = page["@odata.deltaLink"]
    }
  } catch (error) {
    if (error instanceof GraphListTooLongError)
      return deltaLink ? null : { items, deltaLink: null }
    if (
      deltaLink &&
      error instanceof MicrosoftGraphError &&
      [400, 410].includes(error.status)
    )
      return null
    throw error
  }
  // Without it, the list did not come to its end.
  if (!end) throw new Error("Microsoft Graph ended a delta with no delta link")
  return { items, deltaLink: end }
}

export const downloadSharePointFile = (
  graph: MicrosoftGraph,
  driveId: string,
  itemId: string,
  maxBytes: number,
  deadlineAt?: number,
) =>
  downloadGraphFile(
    graph,
    [
      "drives",
      sharePointDriveIdSchema.parse(driveId),
      "items",
      sharePointItemIdSchema.parse(itemId),
      "content",
    ],
    maxBytes,
    deadlineAt,
  )

/**
 * The file that the ids of a web part name. A person who edits a page can
 * write each id there, so the caller must check what the file is.
 */
export const getSharePointListFile = (
  graph: MicrosoftGraph,
  siteId: string,
  image: { listId: string; itemId: string },
  deadlineAt: number,
) =>
  readGraph(
    graph,
    z.object({
      id: z.string(),
      webUrl: z.string(),
      file: z.object({ mimeType: text }).nullish(),
      parentReference: z.object({ driveId: z.string() }),
    }),
    graphUrl(
      [
        "sites",
        sharePointSiteIdSchema.parse(siteId),
        "lists",
        z.guid().parse(image.listId),
        "items",
        z.guid().parse(image.itemId),
        "driveItem",
      ],
      { $select: "id,webUrl,file,parentReference" },
    ),
    deadlineAt,
  )

const pageFields = {
  id: z.guid().toLowerCase(),
  name: text,
  title: text,
  lastModifiedDateTime: text,
  publishingState: z.object({ level: text }).nullish(),
}
const pageSummarySchema = z.object(pageFields)
export type SharePointPageSummary = z.infer<typeof pageSummarySchema>

/**
 * The pages of a site. The list has no content. `isCut` tells that the list is
 * above the limits, and that only its first pages are here.
 */
export async function listSharePointPages(
  graph: MicrosoftGraph,
  siteId: string,
): Promise<{ pages: SharePointPageSummary[]; isCut: boolean }> {
  const pages = new Map<string, SharePointPageSummary>()
  let isCut = false
  try {
    for await (const page of graphPages(
      graph,
      z.object({ value: z.array(pageSummarySchema), ...nextLink }),
      graphUrl(
        [
          "sites",
          sharePointSiteIdSchema.parse(siteId),
          "pages",
          "microsoft.graph.sitePage",
        ],
        { $select: Object.keys(pageFields).join(",") },
      ),
    ))
      for (const item of page.value) pages.set(item.id, item)
  } catch (error) {
    if (!(error instanceof GraphListTooLongError)) throw error
    isCut = true
  }
  return { pages: [...pages.values()], isCut }
}

const pairs = z
  .array(z.object({ key: text, value: text }))
  .nullish()
  .catch(null)

const webPartSchema = z.object({
  /** Set only for a text web part. */
  innerHtml: text,
  /** Set for each other web part. */
  data: z
    .object({
      title: text,
      serverProcessedContent: z
        .object({
          htmlStrings: pairs,
          searchablePlainTexts: pairs,
          links: pairs,
          imageSources: pairs,
          /** For an image, the ids of its file. */
          customMetadata: z
            .array(
              z.object({
                key: text,
                value: z
                  .object({
                    siteid: text,
                    webid: text,
                    listid: text,
                    uniqueid: text,
                  })
                  .nullish()
                  .catch(null),
              }),
            )
            .nullish()
            .catch(null),
        })
        .nullish(),
    })
    .nullish(),
})
export type SharePointWebPart = z.infer<typeof webPartSchema>

const pageSchema = z.object({
  ...pageFields,
  webUrl: z.string(),
  createdDateTime: text,
  lastModifiedBy: person,
  description: text,
  canvasLayout: z
    .object({
      horizontalSections: z
        .array(
          z.object({
            columns: z
              .array(z.object({ webparts: z.array(webPartSchema).nullish() }))
              .nullish(),
          }),
        )
        .nullish(),
      verticalSection: z
        .object({ webparts: z.array(webPartSchema).nullish() })
        .nullish(),
    })
    .nullish(),
})
export type SharePointPage = z.infer<typeof pageSchema>

/** A page with its web parts, or null when it went away after the list. */
export async function getSharePointPage(
  graph: MicrosoftGraph,
  siteId: string,
  pageId: string,
): Promise<SharePointPage | null> {
  try {
    return await readGraph(
      graph,
      pageSchema,
      graphUrl(
        [
          "sites",
          sharePointSiteIdSchema.parse(siteId),
          "pages",
          z.guid().parse(pageId),
          "microsoft.graph.sitePage",
        ],
        { $expand: "canvasLayout" },
      ),
    )
  } catch (error) {
    if (error instanceof MicrosoftGraphError && error.status === 404)
      return null
    throw error
  }
}
