import { client } from "@/lib/api"
import { readApiJson } from "@/lib/api-result"

export type IncidentIoSeverity = Awaited<
  ReturnType<typeof fetchIncidentIoSeverities>
>["items"][number]

export type IncidentIoConnectorStatus = Awaited<
  ReturnType<typeof fetchIncidentIoConnectorStatus>
>

export const incidentIoConnectorKeys = {
  status: (orgSlug: string, connectionId: string) =>
    ["incident-io-connector-status", orgSlug, connectionId] as const,
  severities: (orgSlug: string, connectionId: string) =>
    ["incident-io-connector-severities", orgSlug, connectionId] as const,
}

const incidentIo = () => client[":orgSlug"].api.v1.connectors["incident-io"]

export async function fetchIncidentIoConnectorStatus(
  orgSlug: string,
  connectionId: string,
) {
  const res = await incidentIo().status.$get({
    param: { orgSlug },
    query: { connectionId },
  })
  return readApiJson(res, {
    message: "Failed to fetch incident.io connector status",
  })
}

/**
 * Check the key with incident.io and save the connection. With
 * `connectionId`, replace the key of that connection (a reconnect).
 */
export async function connectIncidentIo(
  orgSlug: string,
  body: { apiKey: string; connectionId?: string },
) {
  const res = await incidentIo().$post({ param: { orgSlug }, json: body })
  return readApiJson(res, { message: "Failed to connect incident.io" })
}

export async function saveIncidentIoWebhookSecret(
  orgSlug: string,
  body: { connectionId: string; webhookSecret: string },
): Promise<void> {
  const res = await incidentIo()["webhook-secret"].$put({
    param: { orgSlug },
    json: body,
  })
  await readApiJson(res, { message: "Failed to save the signing secret" })
}

export async function fetchIncidentIoSeverities(
  orgSlug: string,
  connectionId: string,
) {
  const res = await incidentIo().severities.$get({
    param: { orgSlug },
    query: { connectionId },
  })
  return readApiJson(res, { message: "Failed to load incident.io severities" })
}

export async function deleteIncidentIoConnector(
  orgSlug: string,
  connectionId: string,
): Promise<void> {
  const res = await incidentIo().$delete({
    param: { orgSlug },
    query: { connectionId },
  })
  await readApiJson(res, {
    message: "Failed to remove the incident.io connector",
  })
}
