import type { Env } from "../../config/env.js"
import { resolveRepoReadCoverage } from "../../models/github-installation.js"
import { githubRepoFullNameFromWorkspaceUrl } from "../workspaces/write-status.js"

/** The detail of a source whose Workspace repository is not covered. */
export const WORKSPACE_NOT_COVERED =
  "ctxpipe uses this connection only for a Workspace whose repository the GitHub App of your organization covers. Give the App access to the Workspace repository."

/**
 * The detail of an `ok` source that no projection could check, because GitHub
 * gave no answer. Such a source does not end a legacy binding.
 */
export const SOURCE_NOT_CHECKED =
  "GitHub did not answer, so ctxpipe did not check the access of this source yet. ctxpipe tries again."

/**
 * Whether a GitHub connection of the org reads the Workspace repository `url`.
 * GitHub decides this now, because a stored binding can outlive the access.
 * `unknown`: GitHub gave no answer.
 */
export async function workspaceCoverage(input: {
  orgId: string
  env: Env
  url: string
  connectionId: string | null
}): Promise<"covers" | "foreign" | "unknown"> {
  const repoFullName = githubRepoFullNameFromWorkspaceUrl(input.url)
  if (!input.connectionId || !repoFullName) return "foreign"
  return resolveRepoReadCoverage(input.orgId, input.env, {
    githubConnectionId: input.connectionId,
    repoFullName,
  })
}
