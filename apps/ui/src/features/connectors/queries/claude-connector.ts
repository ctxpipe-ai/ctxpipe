import { client } from "@/lib/api"
import { readApiJson } from "@/lib/api-result"

export type ClaudeCatalog = Awaited<ReturnType<typeof fetchClaudeCatalog>>

export type ClaudeConnectorStatus = Awaited<
  ReturnType<typeof fetchClaudeConnectorStatus>
>

export const claudeConnectorKeys = {
  status: (orgSlug: string, connectionId: string) =>
    ["claude-connector-status", orgSlug, connectionId] as const,
  catalog: (orgSlug: string, connectionId: string) =>
    ["claude-connector-catalog", orgSlug, connectionId] as const,
}

const claude = () => client[":orgSlug"].api.v1.connectors.claude

export async function fetchClaudeConnectorStatus(
  orgSlug: string,
  connectionId: string,
) {
  const res = await claude().status.$get({
    param: { orgSlug },
    query: { connectionId },
  })
  return readApiJson(res, {
    message: "Failed to fetch Claude connector status",
  })
}

/**
 * Check the key with Claude and save the connection. With `connectionId`,
 * replace the key of that connection (a reconnect).
 */
export async function connectClaude(
  orgSlug: string,
  body: { apiKey: string; connectionId?: string },
) {
  const res = await claude().$post({ param: { orgSlug }, json: body })
  return readApiJson(res, { message: "Failed to connect Claude" })
}

export async function fetchClaudeCatalog(
  orgSlug: string,
  connectionId: string,
) {
  const res = await claude().catalog.$get({
    param: { orgSlug },
    query: { connectionId },
  })
  return readApiJson(res, { message: "Failed to load the Claude artifacts" })
}

export async function deleteClaudeConnector(
  orgSlug: string,
  connectionId: string,
): Promise<void> {
  const res = await claude().$delete({
    param: { orgSlug },
    query: { connectionId },
  })
  await readApiJson(res, { message: "Failed to remove the Claude connector" })
}
