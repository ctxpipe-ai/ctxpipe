import { client } from "@/lib/api"
import { readApiJson } from "@/lib/api-result"

export type GoogleDriveConnectorStatus = Awaited<
  ReturnType<typeof fetchGoogleDriveStatus>
>

export type GoogleDrivePickedFiles = Awaited<
  ReturnType<typeof fetchGoogleDriveFiles>
>

export const googleDriveConnectorKeys = {
  setup: (orgSlug: string) => ["google-drive-setup", orgSlug] as const,
  status: (orgSlug: string, connectionId: string) =>
    ["google-drive-connector-status", orgSlug, connectionId] as const,
  files: (orgSlug: string, connectionId: string) =>
    ["google-drive-picked-files", orgSlug, connectionId] as const,
}

/** Whether this deployment has the settings of a Google Cloud project. */
export async function fetchGoogleDriveSetup(orgSlug: string) {
  const res = await client[":orgSlug"].api.v1.connectors[
    "google-drive"
  ].setup.$get({ param: { orgSlug } })
  return readApiJson(res, { message: "Failed to load the Google Drive setup" })
}

/** With `connectionId`, the flow reconnects that connection. */
export async function startGoogleDriveOAuth(
  orgSlug: string,
  connectionId?: string,
) {
  const res = await client[":orgSlug"].api.v1.connectors[
    "google-drive"
  ].oauth.start.$get({
    param: { orgSlug },
    query: connectionId ? { connectionId } : {},
  })
  return readApiJson(res, { message: "Failed to connect Google Drive" })
}

export async function fetchGoogleDriveStatus(
  orgSlug: string,
  connectionId: string,
) {
  const res = await client[":orgSlug"].api.v1.connectors[
    "google-drive"
  ].status.$get({ param: { orgSlug }, query: { connectionId } })
  return readApiJson(res, {
    message: "Failed to fetch Google Drive connector status",
  })
}

export async function fetchGoogleDriveFiles(
  orgSlug: string,
  connectionId: string,
) {
  const res = await client[":orgSlug"].api.v1.connectors[
    "google-drive"
  ].files.$get({ param: { orgSlug }, query: { connectionId } })
  return readApiJson(res, { message: "Failed to load the picked files" })
}

/** What the Google Picker needs. Keep it out of the Query cache. */
export async function fetchGoogleDrivePickerToken(
  orgSlug: string,
  connectionId: string,
) {
  const res = await client[":orgSlug"].api.v1.connectors["google-drive"][
    "picker-token"
  ].$post({ param: { orgSlug }, query: { connectionId } })
  return readApiJson(res, { message: "Failed to open the Google Picker" })
}

export async function addGoogleDriveFiles(
  orgSlug: string,
  connectionId: string,
  fileIds: string[],
) {
  const res = await client[":orgSlug"].api.v1.connectors[
    "google-drive"
  ].files.$post({
    param: { orgSlug },
    query: { connectionId },
    json: { fileIds },
  })
  return readApiJson(res, { message: "Failed to add the picked files" })
}

export async function deleteGoogleDriveConnector(
  orgSlug: string,
  connectionId: string,
): Promise<void> {
  const res = await client[":orgSlug"].api.v1.connectors[
    "google-drive"
  ].$delete({ param: { orgSlug }, query: { connectionId } })
  await readApiJson(res, {
    message: "Failed to remove the Google Drive connector",
  })
}
