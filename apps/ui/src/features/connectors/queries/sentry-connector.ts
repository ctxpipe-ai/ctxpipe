import { client } from "@/lib/api"
import { readApiJson } from "@/lib/api-result"

export type SentryProject = Awaited<
  ReturnType<typeof fetchSentryProjects>
>["items"][number]

export type SentryConnectorStatus = Awaited<
  ReturnType<typeof fetchSentryConnectorStatus>
>

export const sentryConnectorKeys = {
  status: (orgSlug: string, connectionId: string) =>
    ["sentry-connector-status", orgSlug, connectionId] as const,
  projects: (orgSlug: string, connectionId: string) =>
    ["sentry-connector-projects", orgSlug, connectionId] as const,
}

const sentry = () => client[":orgSlug"].api.v1.connectors.sentry

export async function fetchSentryConnectorStatus(
  orgSlug: string,
  connectionId: string,
) {
  const res = await sentry().status.$get({
    param: { orgSlug },
    query: { connectionId },
  })
  return readApiJson(res, {
    message: "Failed to fetch Sentry connector status",
  })
}

/**
 * Check the token with Sentry and save the connection. With
 * `connectionId`, replace the credentials of that connection (a reconnect).
 */
export async function connectSentry(
  orgSlug: string,
  body: {
    organizationSlug: string
    apiToken: string
    clientSecret?: string
    connectionId?: string
  },
) {
  const res = await sentry().$post({ param: { orgSlug }, json: body })
  return readApiJson(res, { message: "Failed to connect Sentry" })
}

export async function fetchSentryProjects(
  orgSlug: string,
  connectionId: string,
) {
  const res = await sentry().projects.$get({
    param: { orgSlug },
    query: { connectionId },
  })
  return readApiJson(res, { message: "Failed to load Sentry projects" })
}

export async function deleteSentryConnector(
  orgSlug: string,
  connectionId: string,
): Promise<void> {
  const res = await sentry().$delete({
    param: { orgSlug },
    query: { connectionId },
  })
  await readApiJson(res, {
    message: "Failed to remove the Sentry connector",
  })
}
