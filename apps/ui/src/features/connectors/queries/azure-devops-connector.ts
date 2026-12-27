import { client } from "@/lib/api"
import { readApiJson } from "@/lib/api-result"

export const azureDevOpsConnectorKeys = {
  setup: (orgSlug: string) => ["azure-devops-setup", orgSlug] as const,
  organizations: (orgSlug: string, connectionId: string) =>
    ["azure-devops-organizations", orgSlug, connectionId] as const,
  projects: (orgSlug: string, connectionId: string, organization: string) =>
    ["azure-devops-projects", orgSlug, connectionId, organization] as const,
}

/** Whether this deployment has the settings of a Microsoft Entra app. */
export async function fetchAzureDevOpsSetup(orgSlug: string) {
  const res = await client[":orgSlug"].api.v1.connectors[
    "azure-devops"
  ].setup.$get({ param: { orgSlug } })
  return readApiJson(res, { message: "Failed to load the Azure DevOps setup" })
}

/** With `connectionId`, the flow reconnects that connection. */
export async function startAzureDevOpsOAuth(
  orgSlug: string,
  connectionId?: string,
) {
  const res = await client[":orgSlug"].api.v1.connectors[
    "azure-devops"
  ].oauth.start.$get({
    param: { orgSlug },
    query: connectionId ? { connectionId } : {},
  })
  return readApiJson(res, { message: "Failed to connect Azure DevOps" })
}

export async function fetchAzureDevOpsOrganizations(
  orgSlug: string,
  connectionId: string,
) {
  const res = await client[":orgSlug"].api.v1.connectors[
    "azure-devops"
  ].organizations.$get({ param: { orgSlug }, query: { connectionId } })
  const { organizations } = await readApiJson(res, {
    message: "Failed to load the Azure DevOps organizations",
  })
  return organizations
}

export async function fetchAzureDevOpsProjects(
  orgSlug: string,
  connectionId: string,
  organization: string,
) {
  const res = await client[":orgSlug"].api.v1.connectors[
    "azure-devops"
  ].projects.$get({
    param: { orgSlug },
    query: { connectionId, organization },
  })
  const { projects } = await readApiJson(res, {
    message: "Failed to load the Azure DevOps projects",
  })
  return projects
}

export async function deleteAzureDevOpsConnector(
  orgSlug: string,
  connectionId: string,
): Promise<void> {
  const res = await client[":orgSlug"].api.v1.connectors[
    "azure-devops"
  ].$delete({ param: { orgSlug }, query: { connectionId } })
  await readApiJson(res, {
    message: "Failed to remove the Azure DevOps connector",
  })
}
