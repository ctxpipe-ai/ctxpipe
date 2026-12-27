import { client } from "@/lib/api"
import { readApiJson } from "@/lib/api-result"

export type GranolaFolder = Awaited<
  ReturnType<typeof fetchGranolaFolders>
>["items"][number]

export type GranolaConnectorStatus = Awaited<
  ReturnType<typeof fetchGranolaConnectorStatus>
>

export const granolaConnectorKeys = {
  status: (orgSlug: string, connectionId: string) =>
    ["granola-connector-status", orgSlug, connectionId] as const,
  folders: (orgSlug: string, connectionId: string) =>
    ["granola-connector-folders", orgSlug, connectionId] as const,
}

const granola = () => client[":orgSlug"].api.v1.connectors.granola

export async function fetchGranolaConnectorStatus(
  orgSlug: string,
  connectionId: string,
) {
  const res = await granola().status.$get({
    param: { orgSlug },
    query: { connectionId },
  })
  return readApiJson(res, {
    message: "Failed to fetch Granola connector status",
  })
}

/**
 * Check the key with Granola and save the connection. With
 * `connectionId`, replace the key of that connection (a reconnect).
 */
export async function connectGranola(
  orgSlug: string,
  body: { apiKey: string } & (
    | { workspaceName: string }
    | { connectionId: string }
  ),
) {
  const res = await granola().$post({ param: { orgSlug }, json: body })
  return readApiJson(res, { message: "Failed to connect Granola" })
}

export async function saveGranolaWebhookSecret(
  orgSlug: string,
  body: { connectionId: string; webhookSecret: string },
): Promise<void> {
  const res = await granola()["webhook-secret"].$put({
    param: { orgSlug },
    json: body,
  })
  await readApiJson(res, { message: "Failed to save the signing secret" })
}

export async function fetchGranolaFolders(
  orgSlug: string,
  connectionId: string,
) {
  const res = await granola().folders.$get({
    param: { orgSlug },
    query: { connectionId },
  })
  return readApiJson(res, { message: "Failed to load Granola folders" })
}

export async function deleteGranolaConnector(
  orgSlug: string,
  connectionId: string,
): Promise<void> {
  const res = await granola().$delete({
    param: { orgSlug },
    query: { connectionId },
  })
  await readApiJson(res, {
    message: "Failed to remove the Granola connector",
  })
}
