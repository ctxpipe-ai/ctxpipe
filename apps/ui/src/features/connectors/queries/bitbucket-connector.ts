import { client } from "@/lib/api"
import { readApiJson } from "@/lib/api-result"

export type BitbucketConnectorStatus = Awaited<
  ReturnType<typeof fetchBitbucketConnectorStatus>
>

export const bitbucketConnectorKeys = {
  status: (orgSlug: string, connectionId: string) =>
    ["bitbucket-connector-status", orgSlug, connectionId] as const,
  catalog: (orgSlug: string, connectionId: string) =>
    ["bitbucket-connector-catalog", orgSlug, connectionId] as const,
}

const bitbucket = () => client[":orgSlug"].api.v1.connectors.bitbucket

export async function fetchBitbucketConnectorStatus(
  orgSlug: string,
  connectionId: string,
) {
  const res = await bitbucket().status.$get({
    param: { orgSlug },
    query: { connectionId },
  })
  return readApiJson(res, {
    message: "Failed to fetch Bitbucket connector status",
  })
}

/**
 * Check the token with Bitbucket and save the connection. With `connectionId`,
 * replace the token of that connection (a reconnect).
 */
export async function connectBitbucket(
  orgSlug: string,
  body: { accessToken: string; repository: string; connectionId?: string },
) {
  const res = await bitbucket().$post({ param: { orgSlug }, json: body })
  return readApiJson(res, { message: "Failed to connect Bitbucket" })
}

/** The repositories that a source can select. */
export async function fetchBitbucketCatalog(
  orgSlug: string,
  connectionId: string,
) {
  const res = await bitbucket().catalog.$get({
    param: { orgSlug },
    query: { connectionId },
  })
  return readApiJson(res, {
    message: "Failed to load Bitbucket repositories",
  })
}

/** Save the secret of the webhook of one workspace or repository. */
export async function addBitbucketWebhookSecret(
  orgSlug: string,
  body: { connectionId: string; path: string; secret: string },
): Promise<void> {
  const res = await bitbucket()["webhook-secrets"].$post({
    param: { orgSlug },
    json: body,
  })
  await readApiJson(res, { message: "Failed to save the webhook secret" })
}

export async function deleteBitbucketConnector(
  orgSlug: string,
  connectionId: string,
): Promise<void> {
  const res = await bitbucket().$delete({
    param: { orgSlug },
    query: { connectionId },
  })
  await readApiJson(res, {
    message: "Failed to remove the Bitbucket connector",
  })
}
