import { parseEnv } from "../../config/env.js"
import { approvedPlainGitScopes } from "../../domain/workspace-sources/plain-git-pin.js"
import { GITLAB_ORIGIN } from "../../domain/workspace-sources/providers/git.js"
import { decryptConnectionSecret } from "../../lib/connection-secrets.js"
import {
  listInstalledGitlabConnections,
  markGitlabConnectionRevoked,
} from "../../models/gitlab-connector.js"
import { GitlabUnauthorizedError, gitlabTokenReadsCode } from "./client.js"

/**
 * The GitLab access token that reads the repository `url` for the
 * organization `orgId`, or undefined (ADR-085). It answers only for an
 * `https://gitlab.com/` URL that a merged plain git source of `orgId` names,
 * in a Workspace repository that the GitHub App of the org covers
 * ({@link approvedPlainGitScopes}): a member alone cannot select a project.
 * It reads only the connections of `orgId`.
 * With more than one connection, GitLab tells which token reads the project.
 * A token that GitLab refuses marks its connection revoked. When GitLab does
 * not answer for one token and no other one matches, the function throws:
 * a read with no credential would then report a missing access.
 *
 * Call it just before the read. Do not return the token from a workflow
 * step: OpenWorkflow stores each step result.
 */
export async function gitlabReadToken(input: {
  orgId: string
  url: string
  /** The answer of `plainGitPins` for this read, when the caller has it. */
  approved?: boolean | undefined
}): Promise<string | undefined> {
  const url = new URL(input.url)
  // The origin leaves out a user name and a password.
  if (url.origin !== GITLAB_ORIGIN || url.username || url.password)
    return undefined
  const connections = await listInstalledGitlabConnections(input.orgId)
  if (!connections.length) return undefined
  const approved =
    input.approved ??
    (
      await approvedPlainGitScopes({
        orgId: input.orgId,
        gitUrl: input.url,
      })
    ).length > 0
  if (!approved) return undefined
  const projectPath = url.pathname.slice(1).replace(/\.git$/i, "")
  const env = parseEnv(process.env as Record<string, string | undefined>)
  let outage: unknown
  for (const connection of connections) {
    const accessToken = decryptConnectionSecret(connection.accessTokenEnc, env)
    try {
      if (await gitlabTokenReadsCode(accessToken, projectPath))
        return accessToken
    } catch (error) {
      if (!(error instanceof GitlabUnauthorizedError)) {
        outage ??= error
        continue
      }
      await markGitlabConnectionRevoked({
        orgId: input.orgId,
        connectionId: connection.id,
        accessTokenEnc: connection.accessTokenEnc,
      })
    }
  }
  if (outage) throw outage
  return undefined
}
