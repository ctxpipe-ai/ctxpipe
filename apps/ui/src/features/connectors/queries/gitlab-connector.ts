import { client } from "@/lib/api"
import { readApiJson } from "@/lib/api-result"

export type GitlabConnectorStatus = Awaited<
  ReturnType<typeof fetchGitlabConnectorStatus>
>

export const gitlabConnectorKeys = {
  status: (orgSlug: string, connectionId: string) =>
    ["gitlab-connector-status", orgSlug, connectionId] as const,
  catalog: (orgSlug: string, connectionId: string) =>
    ["gitlab-connector-catalog", orgSlug, connectionId] as const,
}

const gitlab = () => client[":orgSlug"].api.v1.connectors.gitlab

export async function fetchGitlabConnectorStatus(
  orgSlug: string,
  connectionId: string,
) {
  const res = await gitlab().status.$get({
    param: { orgSlug },
    query: { connectionId },
  })
  return readApiJson(res, {
    message: "Failed to fetch GitLab connector status",
  })
}

/**
 * Check the token with GitLab and save the connection. With `connectionId`,
 * replace the token of that connection (a reconnect).
 */
export async function connectGitlab(
  orgSlug: string,
  body: { accessToken: string; connectionId?: string },
) {
  const res = await gitlab().$post({ param: { orgSlug }, json: body })
  return readApiJson(res, { message: "Failed to connect GitLab" })
}

/** The full paths of the projects and groups that a source can select. */
export async function fetchGitlabCatalog(
  orgSlug: string,
  connectionId: string,
) {
  const res = await gitlab().catalog.$get({
    param: { orgSlug },
    query: { connectionId },
  })
  return readApiJson(res, {
    message: "Failed to load GitLab projects and groups",
  })
}

/** Add the signing token of one webhook. The others stay, unless `replace`. */
export async function addGitlabSigningToken(
  orgSlug: string,
  body: { connectionId: string; signingToken: string; replace?: boolean },
): Promise<void> {
  const res = await gitlab()["signing-tokens"].$post({
    param: { orgSlug },
    json: body,
  })
  await readApiJson(res, { message: "Failed to save the signing token" })
}

export async function deleteGitlabConnector(
  orgSlug: string,
  connectionId: string,
): Promise<void> {
  const res = await gitlab().$delete({
    param: { orgSlug },
    query: { connectionId },
  })
  await readApiJson(res, { message: "Failed to remove the GitLab connector" })
}
