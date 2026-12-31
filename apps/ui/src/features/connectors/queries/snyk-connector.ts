import type { SnykRegion } from "backend/domain/workspace-sources/providers/snyk"

import { client } from "@/lib/api"
import { readApiJson } from "@/lib/api-result"

export type SnykConnectorStatus = Awaited<
  ReturnType<typeof fetchSnykConnectorStatus>
>

export const snykConnectorKeys = {
  status: (orgSlug: string, connectionId: string) =>
    ["snyk-connector-status", orgSlug, connectionId] as const,
  organizations: (orgSlug: string, connectionId: string) =>
    ["snyk-connector-organizations", orgSlug, connectionId] as const,
  projects: (orgSlug: string, connectionId: string, organizationId: string) =>
    ["snyk-connector-projects", orgSlug, connectionId, organizationId] as const,
}

const snyk = () => client[":orgSlug"].api.v1.connectors.snyk

export async function fetchSnykConnectorStatus(
  orgSlug: string,
  connectionId: string,
) {
  const res = await snyk().status.$get({
    param: { orgSlug },
    query: { connectionId },
  })
  return readApiJson(res, {
    message: "Failed to fetch Snyk connector status",
  })
}

/**
 * Check the token with Snyk and save the connection. With `connectionId`,
 * replace the token of that connection (a reconnect).
 */
export async function connectSnyk(
  orgSlug: string,
  body: { region: SnykRegion; apiToken: string; connectionId?: string },
) {
  const res = await snyk().$post({ param: { orgSlug }, json: body })
  return readApiJson(res, { message: "Failed to connect Snyk" })
}

/** The Snyk organizations that the token can read. */
export async function fetchSnykOrganizations(
  orgSlug: string,
  connectionId: string,
) {
  const res = await snyk().organizations.$get({
    param: { orgSlug },
    query: { connectionId },
  })
  return readApiJson(res, { message: "Failed to load the Snyk organizations" })
}

/** The projects of one Snyk organization. */
export async function fetchSnykProjects(
  orgSlug: string,
  connectionId: string,
  organizationId: string,
) {
  const res = await snyk().projects.$get({
    param: { orgSlug },
    query: { connectionId, organizationId },
  })
  return readApiJson(res, { message: "Failed to load the Snyk projects" })
}

export async function deleteSnykConnector(
  orgSlug: string,
  connectionId: string,
): Promise<void> {
  const res = await snyk().$delete({
    param: { orgSlug },
    query: { connectionId },
  })
  await readApiJson(res, { message: "Failed to remove the Snyk connector" })
}
