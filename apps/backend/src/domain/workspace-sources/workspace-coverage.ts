import { RequestError } from "octokit"

import type { Env } from "../../config/env.js"
import { readRepoCoverage } from "../../models/github-installation.js"
import {
  githubRepoFullNameFromWorkspaceUrl,
  isGithubRateLimitError,
} from "../workspaces/write-status.js"

/** The detail of a source whose Workspace repository is not covered. */
export const WORKSPACE_NOT_COVERED =
  "ctxpipe uses this connection only for a Workspace whose repository the GitHub App of your organization covers. Give the App access to the Workspace repository. ctxpipe checks again at the next commit there."

/**
 * Whether a GitHub connection of the org reads the Workspace repository `url`.
 * GitHub decides this now, because a stored binding can outlive the access.
 * A lasting cause, for example a suspended installation, is `foreign`. While
 * GitHub is not available, it throws, so that the step of the caller retries.
 * So does a 401 of the repository read: GitHub can refuse a new token for some
 * seconds.
 */
export async function workspaceCoverage(input: {
  orgId: string
  env: Env
  url: string
  connectionId: string | null
}): Promise<"covers" | "foreign"> {
  const repoFullName = githubRepoFullNameFromWorkspaceUrl(input.url)
  if (!input.connectionId || !repoFullName) return "foreign"
  try {
    const coverage = await readRepoCoverage(input.orgId, input.env, {
      githubConnectionId: input.connectionId,
      repoFullName,
    })
    return coverage === "covers" ? "covers" : "foreign"
  } catch (error) {
    if (
      error instanceof RequestError &&
      ([404, 422, 451].includes(error.status) ||
        (error.status === 401 && error.request.method === "POST") ||
        (error.status === 403 && !isGithubRateLimitError(error)))
    )
      return "foreign"
    throw error
  }
}
