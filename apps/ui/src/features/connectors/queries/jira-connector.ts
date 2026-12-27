import { client } from "@/lib/api"
import { readApiJson } from "@/lib/api-result"

export type JiraConnectorStatus = Awaited<
  ReturnType<typeof fetchJiraConnectorStatus>
>

export type JiraCatalog = Awaited<ReturnType<typeof fetchJiraCatalog>>

export const jiraConnectorKeys = {
  status: (orgSlug: string, connectionId: string) =>
    ["jira-connector-status", orgSlug, connectionId] as const,
  catalog: (orgSlug: string, connectionId: string) =>
    ["jira-connector-catalog", orgSlug, connectionId] as const,
}

/**
 * The connection that the next Jira install can bind: the draft of this user,
 * or `connectionId` for a reconnect.
 */
export async function openJiraSetup(
  orgSlug: string,
  options: { installOpened?: boolean; connectionId?: string } = {},
) {
  const res = await client[
    ":orgSlug"
  ].api.v1.connectors.jira.installation.$post({
    param: { orgSlug },
    query: {
      ...(options.installOpened ? { installOpened: "true" as const } : {}),
      ...(options.connectionId ? { connectionId: options.connectionId } : {}),
    },
  })
  return readApiJson(res, { message: "Failed to start the Jira setup" })
}

/** Delete an empty draft. A 409 means that the setup has progress. */
export async function cancelJiraSetup(
  orgSlug: string,
  connectionId: string,
): Promise<void> {
  const res = await client[
    ":orgSlug"
  ].api.v1.connectors.jira.installation.$delete({
    param: { orgSlug },
    query: { connectionId },
  })
  await readApiJson(res, {
    emptyOn: [409],
    message: "Failed to cancel the Jira setup",
  })
}

export async function fetchJiraConnectorStatus(
  orgSlug: string,
  connectionId: string,
) {
  const res = await client[":orgSlug"].api.v1.connectors.jira.status.$get({
    param: { orgSlug },
    query: { connectionId },
  })
  return readApiJson(res, { message: "Failed to fetch Jira connector status" })
}

export async function fetchJiraCatalog(orgSlug: string, connectionId: string) {
  const res = await client[":orgSlug"].api.v1.connectors.jira.catalog.$get({
    param: { orgSlug },
    query: { connectionId },
  })
  return readApiJson(res, { message: "Failed to load the Jira projects" })
}

/** Register the Forge app of a self-hosted ctxpipe and install it. */
export async function provisionJiraApp(
  orgSlug: string,
  body: {
    connectionId: string
    siteHost: string
    forgeApiToken: string
    forgeOperatorEmail: string
  },
): Promise<void> {
  const res = await client[":orgSlug"].api.v1.connectors.jira.provision.$post({
    param: { orgSlug },
    json: body,
  })
  await readApiJson(res, { message: "Failed to start the Jira app setup" })
}

export async function deleteJiraConnector(
  orgSlug: string,
  connectionId: string,
): Promise<void> {
  const res = await client[":orgSlug"].api.v1.connectors.jira.$delete({
    param: { orgSlug },
    query: { connectionId },
  })
  await readApiJson(res, { message: "Failed to remove the Jira connector" })
}
