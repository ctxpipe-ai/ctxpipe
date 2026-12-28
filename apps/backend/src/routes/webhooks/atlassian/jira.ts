import type { Context } from "hono"
import { z } from "zod"

import type { AppEnv } from "../../../app/env.js"
import { enqueueConnectionSourcesSync } from "../../../domain/workspace-sources/enqueue.js"
import {
  forgeAppAriFromInstallUrl,
  forgeAppIdToAri,
} from "../../../lib/forge-app-manifest.js"
import {
  getJiraConnectionByInstallationId,
  installJiraConnection,
  type JiraConnection,
  listJiraInstallCandidates,
  patchJiraConnection,
  revokeReplacedJiraConnections,
  saveJiraSystemToken,
} from "../../../models/jira-connector.js"
import { getLogger } from "../../../observability/logger.js"
import { readJiraSiteUrl } from "../../../services/jira/client.js"
import { jiraSourceEventFromPayload } from "../../../services/jira/source-event.js"
import { jiraApiOf } from "../../../services/jira/workspace-source-adapter.js"
import { noteResolvedWebhookConnections } from "../attribution.js"

/** What the signed token and the headers of a Forge call from Jira state. */
type JiraForgeCall = {
  appId: string
  installationId: string | undefined
  cloudId: string
  apiBaseUrl: string
  appSystemToken: string | undefined
}

const INVALID_TOKEN = { error: "Invalid Forge invocation token" }

/**
 * True when the app of the call is the app of the connection: the app that the
 * connection saved, else the app of `JIRA_FORGE_INSTALL_URL`.
 */
function trustsApp(
  c: Context<AppEnv>,
  call: JiraForgeCall,
  connection: JiraConnection,
): boolean {
  const trusted = connection.appId
    ? forgeAppIdToAri(connection.appId)
    : forgeAppAriFromInstallUrl(c.get("env").JIRA_FORGE_INSTALL_URL)
  return trusted !== null && trusted === call.appId
}

/** The connection of the call, or the answer to a call that has none. */
async function resolveConnection(
  c: Context<AppEnv>,
  call: JiraForgeCall,
): Promise<JiraConnection | Response | undefined> {
  const connection = call.installationId
    ? await getJiraConnectionByInstallationId(call.installationId)
    : undefined
  if (!connection) return undefined
  noteResolvedWebhookConnections([connection])
  const refused = (event: string) =>
    getLogger().warn(event, {
      connectionId: connection.id,
      orgId: connection.orgId,
    })
  if (!trustsApp(c, call, connection)) {
    refused("forge_jira_untrusted_app")
    return c.json(INVALID_TOKEN, 401)
  }
  // Another connection has the site now. This installation is over, so a call
  // of it that comes late changes nothing.
  if (connection.replacedAt) {
    refused("forge_jira_replaced_installation")
    return c.body(null, 202)
  }
  if (connection.cloudId !== call.cloudId) {
    refused("forge_jira_cloud_id_mismatch")
    return c.body(null, 202)
  }
  return connection
}

/** A new install or a new token reads what the connection missed. */
async function syncAll(connection: JiraConnection): Promise<void> {
  await enqueueConnectionSourcesSync({
    orgId: connection.orgId,
    connectionId: connection.id,
    provider: "jira",
  })
}

/**
 * Save the host of the site, which names the connection on the Connectors
 * page. A setup with an install URL does not ask for it, and the signed token
 * does not hold it. A failure does not matter: the next token tries again.
 */
async function saveSiteHost(
  c: Context<AppEnv>,
  connection: JiraConnection,
): Promise<void> {
  if (connection.siteHost) return
  const access = jiraApiOf(connection, c.get("env"), 5_000)
  if (!access) return
  try {
    const siteUrl = await readJiraSiteUrl(access.api)
    await patchJiraConnection(connection.orgId, connection.id, {
      siteHost: new URL(siteUrl).hostname,
    })
  } catch {
    getLogger().warn("forge_jira_site_host_unknown", {
      connectionId: connection.id,
      orgId: connection.orgId,
    })
  }
}

async function handleInstall(
  c: Context<AppEnv>,
  call: JiraForgeCall,
  payload: { eventType: string },
): Promise<Response> {
  const { installationId, appSystemToken } = call
  if (!installationId || !appSystemToken)
    return c.json(
      { error: "The Forge call has no installation or app system token" },
      400,
    )
  // The signed installation comes first. The installer account of the body
  // finds only a connection of that person that trusts the signed app. An
  // upgrade is no install of a person, so it finds no setup.
  const known = await resolveConnection(c, call)
  if (known instanceof Response) return known
  const installer = z
    .object({ installerAccountId: z.string().min(1) })
    .safeParse(payload)
  const candidates = known
    ? [known]
    : installer.success && payload.eventType === "avi:forge:installed:app"
      ? await listJiraInstallCandidates({
          installerAccountId: installer.data.installerAccountId,
          cloudId: call.cloudId,
          isTrustedApp: (connection) => trustsApp(c, call, connection),
        })
      : []
  for (const candidate of candidates) {
    const connection = await installJiraConnection({
      connection: candidate,
      env: c.get("env"),
      installationId,
      cloudId: call.cloudId,
      apiBaseUrl: call.apiBaseUrl,
      appId: call.appId,
      appSystemToken,
    })
    if (!connection) continue
    noteResolvedWebhookConnections([connection])
    await revokeReplacedJiraConnections(connection)
    await syncAll(connection)
    await saveSiteHost(c, connection)
    return c.body(null, 204)
  }
  getLogger().warn("forge_jira_install_without_setup")
  return c.body(null, 202)
}

/** Each event of the Jira Forge app, after the check of the signed token. */
export async function handleJiraForgeEvent(
  c: Context<AppEnv>,
  call: JiraForgeCall,
  payload: { eventType: string },
): Promise<Response> {
  const { eventType } = payload
  if (
    eventType === "avi:forge:installed:app" ||
    eventType === "avi:forge:upgraded:app"
  )
    return handleInstall(c, call, payload)
  const connection = await resolveConnection(c, call)
  if (connection instanceof Response) return connection
  const event = jiraSourceEventFromPayload(eventType, payload)
  if (!connection || !event) {
    getLogger().warn("forge_jira_event_ignored", {
      eventType,
      mapped: Boolean(connection),
    })
    return c.body(null, 202)
  }
  await enqueueConnectionSourcesSync({
    orgId: connection.orgId,
    connectionId: connection.id,
    provider: "jira",
    event,
  })
  return c.body(null, 204)
}

/** The hourly call that brings a new app system token. */
export async function handleJiraTokenRefresh(
  c: Context<AppEnv>,
  call: JiraForgeCall & { appSystemToken: string },
): Promise<Response> {
  const connection = await resolveConnection(c, call)
  if (connection instanceof Response) return connection
  if (!connection) return c.body(null, 202)
  const saved = await saveJiraSystemToken({
    connection,
    env: c.get("env"),
    apiBaseUrl: call.apiBaseUrl,
    appSystemToken: call.appSystemToken,
  })
  if (!saved) return c.body(null, 202)
  if (connection.status === "revoked") await syncAll(saved)
  await saveSiteHost(c, saved)
  return c.body(null, 204)
}
