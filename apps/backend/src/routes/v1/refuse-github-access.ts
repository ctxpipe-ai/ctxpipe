import { createError } from "evlog"
import { RequestError } from "octokit"

import { GIT_REMOTE_ACCESS_MESSAGES } from "../../services/git/clone-tree.js"
import { isGithubRateLimitError } from "../../services/github/installation-write-client.js"

/**
 * For the `catch` of a GitHub call in a route. When GitHub refuses the access
 * (401, 403 or 404), the caller gets that status with our own text. A rate
 * limit and each other failure of GitHub stay as they are.
 */
export function refuseGithubAccess(error: unknown): never {
  if (
    error instanceof RequestError &&
    [401, 403, 404].includes(error.status) &&
    !isGithubRateLimitError(error)
  )
    throw createError({
      message: GIT_REMOTE_ACCESS_MESSAGES.denied,
      status: error.status,
      cause: error,
    })
  throw error
}
