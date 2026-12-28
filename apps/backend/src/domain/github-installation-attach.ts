import { createError } from "evlog"

import type { Env } from "../config/env.js"
import {
  type ConnectionRow,
  type GitHubInstallationShape,
  githubConnectionToShape,
  githubRowHasOwnApp,
} from "../models/connection-rows.js"
import {
  getGithubConnectionRow,
  githubInstallationIsGone,
  refreshGithubConnectionAccountSlug,
  registerInstallationOnConnection,
  upsertInstallation,
} from "../models/github-installation.js"
import { getLogger } from "../observability/logger.js"
import { enqueueRequestedTipCheck } from "../openworkflow/enqueue-workspace-tip-check.js"
import { rebindUnboundWorkspaces } from "./workspaces/workspace-lifecycle.js"

/**
 * The connection, when it serves another installation that still exists. A
 * reinstalled App has a new installation, and the connection takes it. But
 * when the old one still exists, the user chose another GitHub account.
 */
async function connectionOfOtherInstallation(input: {
  orgId: string
  connectionId?: string
  installationId: number
  env: Env
}): Promise<ConnectionRow | undefined> {
  if (!input.connectionId) return undefined
  const row = await getGithubConnectionRow(input.orgId, input.connectionId)
  const current = row && githubConnectionToShape(row).installationId
  if (!current || current === input.installationId) return undefined
  return (await githubInstallationIsGone(row, current, input.env))
    ? undefined
    : row
}

/**
 * Attaches a proven installation to the org: to the named connection, else to
 * the org's connection for that installation. A named connection that serves
 * another live installation keeps it, so its Workspaces keep their access.
 * `undefined` when the named connection is gone. It queues one check of the
 * access of the org, because the new installation can change it.
 */
export async function attachGithubInstallation(input: {
  orgId: string
  installationId: number
  connectionId?: string
  env: Env
}): Promise<GitHubInstallationShape | undefined> {
  const { orgId, installationId, env } = input
  const kept = await connectionOfOtherInstallation(input)
  // Only the App of this connection can use the installation.
  if (kept && githubRowHasOwnApp(kept, env))
    throw createError({
      message:
        "This GitHub connection serves another GitHub account. Try again and select that account.",
      status: 409,
      why: "github_connection_serves_other_account",
    })
  let installation: GitHubInstallationShape | undefined
  if (input.connectionId && !kept) {
    installation = await registerInstallationOnConnection({
      orgId,
      connectionId: input.connectionId,
      installationId,
      env,
    })
    if (!installation) return undefined
  } else {
    // The connection of this installation, or a new one. The named connection
    // (`kept`) does not change.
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
    callerChecksTip: true,
  })
  await enqueueRequestedTipCheck(orgId, getLogger())
  return installation
}
