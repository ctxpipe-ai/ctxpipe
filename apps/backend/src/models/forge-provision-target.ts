import { parseEnv } from "../config/env.js"
import { withOrgDbContext } from "../db/client.js"
import { decryptConnectionSecret } from "../lib/connection-secrets.js"
import type { ForgeProduct } from "../lib/forge-app-manifest.js"
import {
  getForgeInstallationByConnectionId,
  patchForgeConnectionTypedConfig,
} from "./atlassian-connector.js"
import { getJiraConnection, patchJiraConnection } from "./jira-connector.js"

type ConnectionRef = { orgId: string; connectionId: string }

/** What the Forge CLI needs of a connection, for each product. */
type ForgeProvisionTarget = {
  product: ForgeProduct
  appId: string | null
  installationId: string | null
  siteHost: string | null
  operatorEmail: string | null
  token: string | null
}

export async function loadForgeProvisionTarget({
  orgId,
  connectionId,
}: ConnectionRef): Promise<ForgeProvisionTarget | undefined> {
  const jira = await getJiraConnection(orgId, connectionId)
  if (jira)
    return {
      product: "jira",
      appId: jira.appId ?? null,
      // A revoked connection has no install that the CLI can upgrade.
      installationId:
        jira.status === "installed" ? (jira.installationId ?? null) : null,
      siteHost: jira.siteHost ?? null,
      operatorEmail: jira.forgeOperatorEmail ?? null,
      token: jira.forgeApiTokenEnc
        ? decryptConnectionSecret(jira.forgeApiTokenEnc, parseEnv(process.env))
        : null,
    }
  const forge = await withOrgDbContext(orgId, (db) =>
    getForgeInstallationByConnectionId(orgId, connectionId, db),
  )
  return (
    forge && {
      product: "confluence",
      appId: forge.appId ?? null,
      installationId: forge.installationId ?? null,
      siteHost: forge.confluenceSiteHost ?? null,
      operatorEmail: forge.forgeOperatorEmail ?? null,
      token: forge.forgeScopedApiToken ?? null,
    }
  )
}

/** The Jira connection keeps the state and the error code, not the CLI output. */
export async function patchForgeProvisionTarget(
  { orgId, connectionId, product }: ConnectionRef & { product: ForgeProduct },
  patch: {
    appId?: string
    provisionStatus?: "idle" | "running" | "succeeded" | "failed"
    provisionErrorCode?: string | null
    provisionStderr?: string | null
    provisionWorkflowRunId?: string
    lastProvisionAt?: string
  },
): Promise<void> {
  if (product === "confluence") {
    await patchForgeConnectionTypedConfig(orgId, connectionId, patch)
    return
  }
  const { appId, provisionStatus, provisionErrorCode } = patch
  await patchJiraConnection(orgId, connectionId, {
    ...(appId ? { appId } : {}),
    ...(provisionStatus ? { provisionStatus } : {}),
    ...(provisionErrorCode !== undefined ? { provisionErrorCode } : {}),
  })
}
