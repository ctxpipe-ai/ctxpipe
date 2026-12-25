import { parseEnv } from "../../config/env.js"
import { isPlainGitSource } from "../../domain/workspace-sources/plain-git-pin.js"
import { decryptConnectionSecret } from "../../lib/connection-secrets.js"
import {
  listInstalledGitlabConnections,
  markGitlabConnectionRevoked,
} from "../../models/gitlab-connector.js"
import { GitlabUnauthorizedError, gitlabTokenReadsCode } from "./client.js"

/**
 * The GitLab access token that reads the repository `url` for the
 * organization `orgId`, or undefined (ADR-085). It answers only for an
 * `https://gitlab.com/` URL that a merged plain git source of `orgId` names:
 * the API can also add a repository that no source file selects. It reads
 * only the connections of `orgId`.
 * With more than one connection, GitLab tells which token reads the project.
 * A token that GitLab refuses marks its connection revoked.
 *
 * Call it just before the read. Do not return the token from a workflow
 * step: OpenWorkflow stores each step result.
 */
export async function gitlabReadToken(input: {
  orgId: string
  url: string
}): Promise<string | undefined> {
  const url = new URL(input.url)
  if (url.origin !== "https://gitlab.com") return undefined
  if (!(await isPlainGitSource({ orgId: input.orgId, gitUrl: input.url })))
    return undefined
  const projectPath = url.pathname.slice(1).replace(/\.git$/i, "")
  const env = parseEnv(process.env as Record<string, string | undefined>)
  for (const connection of await listInstalledGitlabConnections(input.orgId)) {
    const accessToken = decryptConnectionSecret(connection.accessTokenEnc, env)
    try {
      if (await gitlabTokenReadsCode(accessToken, projectPath))
        return accessToken
    } catch (error) {
      if (!(error instanceof GitlabUnauthorizedError)) throw error
      await markGitlabConnectionRevoked({
        orgId: input.orgId,
        connectionId: connection.id,
        accessTokenEnc: connection.accessTokenEnc,
      })
    }
  }
  return undefined
}
