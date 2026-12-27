import { and, eq, inArray } from "drizzle-orm"

import { parseEnv } from "../config/env.js"
import { getOrgDb, withOrgDbContext } from "../db/client.js"
import {
  CONNECTION_TYPE_FORGE,
  CONNECTION_TYPE_JIRA,
  type ConnectionType,
  connections,
} from "../db/schema/connections.js"
import {
  jiraConnectionConfigStoredSchema,
  tryParseForgeConnectionConfig,
} from "../lib/connection-config.js"
import {
  decryptConnectionSecret,
  encryptConnectionSecret,
} from "../lib/connection-secrets.js"
import { patchForgeConnectionTypedConfig } from "./atlassian-connector.js"
import type { ConnectionRow } from "./connection-rows.js"
import { patchJiraConnection } from "./jira-connector.js"

type AtlassianOauthCreds = {
  clientId: string
  clientSecret: string
}

/**
 * In tests (or `ATLASSIAN_E2E_FALLBACK=1`), use global env when no per-connection config so CI
 * can run without saving 3LO in the DB.
 */
function getAtlassianGlobalEnvOauthCredsIfAllowed():
  | AtlassianOauthCreds
  | undefined {
  if (
    process.env.NODE_ENV !== "test" &&
    process.env.ATLASSIAN_E2E_FALLBACK !== "1"
  ) {
    return undefined
  }
  const env = parseEnv(process.env as Record<string, string | undefined>)
  if (env.ATLASSIAN_CLIENT_ID && env.ATLASSIAN_CLIENT_SECRET) {
    return {
      clientId: env.ATLASSIAN_CLIENT_ID,
      clientSecret: env.ATLASSIAN_CLIENT_SECRET,
    }
  }
  return undefined
}

/** The connection types that can hold an Atlassian OAuth app. */
export const ATLASSIAN_CONNECTION_TYPES: ConnectionType[] = [
  CONNECTION_TYPE_FORGE,
  CONNECTION_TYPE_JIRA,
]

type AtlassianRow = Pick<ConnectionRow, "id" | "type" | "config">

const jiraConfigOf = (row: AtlassianRow) =>
  jiraConnectionConfigStoredSchema.safeParse(row.config).data

/** The OAuth app of a connection, without its secret. */
export function readAtlassianOauthApp(row: AtlassianRow): {
  clientId: string | null
  hasSecret: boolean
} {
  if (row.type === CONNECTION_TYPE_JIRA) {
    const config = jiraConfigOf(row)
    return {
      clientId: config?.atlassianOAuthClientId ?? null,
      hasSecret: Boolean(config?.atlassianOAuthClientSecretEnc),
    }
  }
  const config = tryParseForgeConnectionConfig(row.config)
  return {
    clientId: config?.atlassianOAuthClientId ?? null,
    hasSecret: Boolean(config?.atlassianOAuthClientSecret),
  }
}

/** Save the OAuth app. Without a secret, the saved secret stays. */
export async function saveAtlassianOauthApp(input: {
  orgId: string
  connection: AtlassianRow
  clientId: string
  clientSecret: string | undefined
}): Promise<boolean> {
  const { orgId, connection, clientId, clientSecret } = input
  if (connection.type === CONNECTION_TYPE_JIRA)
    return Boolean(
      await patchJiraConnection(orgId, connection.id, {
        atlassianOAuthClientId: clientId,
        ...(clientSecret
          ? {
              atlassianOAuthClientSecretEnc: encryptConnectionSecret(
                clientSecret,
                parseEnv(process.env),
              ),
            }
          : {}),
      }),
    )
  return Boolean(
    await patchForgeConnectionTypedConfig(orgId, connection.id, {
      atlassianOAuthClientId: clientId,
      ...(clientSecret ? { atlassianOAuthClientSecret: clientSecret } : {}),
    }),
  )
}

/** 3LO client credentials for the OAuth authorize and token calls. */
export async function getAtlassianOauthCredsForConnection(
  orgId: string,
  connectionId: string,
): Promise<AtlassianOauthCreds | undefined> {
  return withOrgDbContext(orgId, async () => {
    const [row] = await getOrgDb()
      .select()
      .from(connections)
      .where(
        and(
          eq(connections.id, connectionId),
          eq(connections.orgId, orgId),
          inArray(connections.type, ATLASSIAN_CONNECTION_TYPES),
        ),
      )
      .limit(1)
    if (!row) return undefined
    if (row.type === CONNECTION_TYPE_JIRA) {
      const config = jiraConfigOf(row)
      if (
        config?.atlassianOAuthClientId &&
        config.atlassianOAuthClientSecretEnc
      )
        return {
          clientId: config.atlassianOAuthClientId,
          clientSecret: decryptConnectionSecret(
            config.atlassianOAuthClientSecretEnc,
            parseEnv(process.env),
          ),
        }
      return getAtlassianGlobalEnvOauthCredsIfAllowed()
    }
    const config = tryParseForgeConnectionConfig(row.config)
    if (config?.atlassianOAuthClientId && config?.atlassianOAuthClientSecret) {
      return {
        clientId: config.atlassianOAuthClientId,
        clientSecret: config.atlassianOAuthClientSecret,
      }
    }
    return getAtlassianGlobalEnvOauthCredsIfAllowed()
  })
}
