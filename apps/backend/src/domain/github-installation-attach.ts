import type { Env } from "../config/env.js"
import {
  type GitHubInstallationShape,
  githubConnectionToShape,
  githubRowHasOwnApp,
} from "../models/connection-rows.js"
import {
  getGithubConnectionRow,
  githubAppOwnsInstallation,
  refreshGithubConnectionAccountSlug,
  registerInstallationOnConnection,
  upsertInstallation,
} from "../models/github-installation.js"
import { getLogger } from "../observability/logger.js"
import { rebindUnboundWorkspaces } from "./workspaces/workspace-lifecycle.js"

/**
 * Whether the connection is on the deployment's App and serves another
 * installation that still exists. A reinstalled App has a new installation,
 * and the connection takes it. But when the old one still exists, the user
 * chose another GitHub account.
 */
async function servesOtherInstallation(input: {
  orgId: string
  connectionId: string
  installationId: number
  env: Env
}): Promise<boolean> {
  const row = await getGithubConnectionRow(input.orgId, input.connectionId)
  if (!row || githubRowHasOwnApp(row, input.env)) return false
  const current = githubConnectionToShape(row).installationId
  return (
    current != null &&
    current !== input.installationId &&
    (await githubAppOwnsInstallation(row, current, input.env))
  )
}

/**
 * Attaches a proven installation to the org: to the named connection, else to
 * the org's connection for that installation. A named connection that serves
 * another live installation keeps it, so its Workspaces keep their access.
 * `undefined` when the named connection is gone.
 */
export async function attachGithubInstallation(input: {
  orgId: string
  installationId: number
  connectionId?: string
  env: Env
}): Promise<GitHubInstallationShape | undefined> {
  const { orgId, installationId, env } = input
  let installation: GitHubInstallationShape | undefined
  if (
    input.connectionId &&
    !(await servesOtherInstallation({
      ...input,
      connectionId: input.connectionId,
    }))
  ) {
    installation = await registerInstallationOnConnection({
      orgId,
      connectionId: input.connectionId,
      installationId,
      env,
    })
    if (!installation) return undefined
  } else {
    installation = await upsertInstallation(orgId, installationId, env)
    installation =
      (await refreshGithubConnectionAccountSlug(orgId, installation.id, env)) ??
      installation
  }
  await rebindUnboundWorkspaces({
    orgId,
    connectionId: installation.id,
    env,
    log: getLogger(),
  })
  return installation
}
