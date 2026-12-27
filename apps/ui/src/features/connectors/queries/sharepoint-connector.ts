import { client } from "@/lib/api"
import { readApiJson } from "@/lib/api-result"

export const sharePointConnectorKeys = {
  site: (orgSlug: string, connectionId: string, site: string) =>
    ["sharepoint-site", orgSlug, connectionId, site] as const,
  folders: (orgSlug: string, connectionId: string, libraryId: string) =>
    ["sharepoint-folders", orgSlug, connectionId, libraryId] as const,
}

/** Whether this deployment has the settings of a Microsoft Entra app. */
export async function fetchSharePointSetup(orgSlug: string) {
  const res = await client[":orgSlug"].api.v1.connectors.sharepoint.setup.$get({
    param: { orgSlug },
  })
  return readApiJson(res, { message: "Failed to load the SharePoint setup" })
}

/** With `connectionId`, the flow reconnects that connection. */
export async function startSharePointOAuth(
  orgSlug: string,
  connectionId?: string,
) {
  const res = await client[
    ":orgSlug"
  ].api.v1.connectors.sharepoint.oauth.start.$get({
    param: { orgSlug },
    query: connectionId ? { connectionId } : {},
  })
  return readApiJson(res, { message: "Failed to connect SharePoint" })
}

/**
 * A site with its document libraries, by its address or its id. `site` is null
 * when nobody granted it to ctxpipe, or the account cannot open it.
 */
export async function fetchSharePointSite(
  orgSlug: string,
  connectionId: string,
  site: string,
) {
  const res = await client[":orgSlug"].api.v1.connectors.sharepoint.site.$get({
    param: { orgSlug },
    query: { connectionId, site },
  })
  return readApiJson(res, { message: "Failed to load the SharePoint site" })
}

export async function fetchSharePointFolders(
  orgSlug: string,
  connectionId: string,
  libraryId: string,
) {
  const res = await client[
    ":orgSlug"
  ].api.v1.connectors.sharepoint.folders.$get({
    param: { orgSlug },
    query: { connectionId, libraryId },
  })
  const { folders } = await readApiJson(res, {
    message: "Failed to load the folders of the library",
  })
  return folders
}

export async function deleteSharePointConnector(
  orgSlug: string,
  connectionId: string,
): Promise<void> {
  const res = await client[":orgSlug"].api.v1.connectors.sharepoint.$delete({
    param: { orgSlug },
    query: { connectionId },
  })
  await readApiJson(res, {
    message: "Failed to remove the SharePoint connector",
  })
}
