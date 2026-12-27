import type { DatadogSite } from "backend/domain/workspace-sources/providers/datadog"

import { client } from "@/lib/api"
import { readApiJson } from "@/lib/api-result"

export type DatadogCatalog = Awaited<ReturnType<typeof fetchDatadogCatalog>>

export type DatadogConnectorStatus = Awaited<
  ReturnType<typeof fetchDatadogConnectorStatus>
>

export const datadogConnectorKeys = {
  status: (orgSlug: string, connectionId: string) =>
    ["datadog-connector-status", orgSlug, connectionId] as const,
  catalog: (orgSlug: string, connectionId: string) =>
    ["datadog-connector-catalog", orgSlug, connectionId] as const,
}

const datadog = () => client[":orgSlug"].api.v1.connectors.datadog

export async function fetchDatadogConnectorStatus(
  orgSlug: string,
  connectionId: string,
) {
  const res = await datadog().status.$get({
    param: { orgSlug },
    query: { connectionId },
  })
  return readApiJson(res, {
    message: "Failed to fetch Datadog connector status",
  })
}

/**
 * Check the token with Datadog and save the connection. With `connectionId`,
 * replace the token of that connection (a reconnect).
 */
export async function connectDatadog(
  orgSlug: string,
  body: { site: DatadogSite; accessToken: string; connectionId?: string },
) {
  const res = await datadog().$post({ param: { orgSlug }, json: body })
  return readApiJson(res, { message: "Failed to connect Datadog" })
}

export async function fetchDatadogCatalog(
  orgSlug: string,
  connectionId: string,
) {
  const res = await datadog().catalog.$get({
    param: { orgSlug },
    query: { connectionId },
  })
  return readApiJson(res, {
    message: "Failed to load the Datadog teams, services, and notebooks",
  })
}

export async function deleteDatadogConnector(
  orgSlug: string,
  connectionId: string,
): Promise<void> {
  const res = await datadog().$delete({
    param: { orgSlug },
    query: { connectionId },
  })
  await readApiJson(res, { message: "Failed to remove the Datadog connector" })
}
