import type { PlainGitCredential } from "../../../../../shared/plain-git.js"
import { parseEnv } from "../../config/env.js"
import { approvedPlainGitScopes } from "../../domain/workspace-sources/plain-git-pin.js"
import { decryptConnectionSecret } from "../../lib/connection-secrets.js"
import { plainGitHostOf } from "./plain-git-hosts.js"

/**
 * The credential that reads the plain git repository `url` for the
 * organization `orgId`, or undefined (ADR-085). It answers only for the
 * `https://` URL of a host in `plain-git-hosts.ts` that a merged plain git
 * source of `orgId` names, in a Workspace repository that the GitHub App of
 * the org covers ({@link approvedPlainGitScopes}): a member alone cannot
 * select a repository. It reads only the connections of `orgId`.
 * With more than one connection, the host tells which token reads the
 * repository. A token that the host refuses marks its connection revoked.
 * When the host does not answer for one token and no other one matches, the
 * function throws: a read with no credential would then report a missing
 * access.
 *
 * Call it just before the read. Do not return the credential from a workflow
 * step: OpenWorkflow stores each step result.
 */
export async function plainGitReadCredential(input: {
  orgId: string
  url: string
  /** The answer of `plainGitPins` for this read, when the caller has it. */
  approved?: boolean | undefined
}): Promise<PlainGitCredential | undefined> {
  const host = plainGitHostOf(input.url)
  if (!host) return undefined
  const connections = await host.connections(input.orgId)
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
  const path = new URL(input.url).pathname.slice(1).replace(/\.git$/i, "")
  const env = parseEnv(process.env as Record<string, string | undefined>)
  let outage: unknown
  for (const connection of connections) {
    const token = decryptConnectionSecret(connection.accessTokenEnc, env)
    try {
      if (
        await host.readsCode(token, path, {
          orgId: input.orgId,
          connectionId: connection.id,
        })
      )
        return { username: host.username, token }
    } catch (error) {
      if (!host.isUnauthorized(error)) {
        outage ??= error
        continue
      }
      await host.markRevoked({
        orgId: input.orgId,
        connectionId: connection.id,
        accessTokenEnc: connection.accessTokenEnc,
      })
    }
  }
  if (outage) throw outage
  return undefined
}
