import { createError } from "evlog"
import { z } from "zod"

import { signUpstreamJwt } from "../../auth/upstreamJwt.js"
import { parseEnv } from "../../config/env.js"
import { codesearchBaseUrl } from "../../lib/agentToolRuntime.js"
import { withTransientHttpRetry } from "../../lib/withTransientHttpRetry.js"
import { getRepositoryReadCloneToken } from "../../models/github-installation.js"
import { getRepositoryReadBinding } from "../../models/repositories.js"
import { getLogger } from "../../observability/logger.js"
import { gitRemoteAccessErrorFromStderr } from "../../services/git/clone-tree.js"
import { checkedPlainGitRemote } from "../../services/git/plain-git-remote.js"
import { plainGitPins } from "../workspace-sources/plain-git-pin.js"
import { readBackCodesearchRun } from "./codesearchIndexPhases.js"

const resolvedRefSchema = z.object({ branch: z.string(), hash: z.string() })

type ResolveRefResponse = z.infer<typeof resolvedRefSchema>

/**
 * The tip that codesearch reads for a repository. A plain git repository that
 * refuses the read throws the access error, so that the user sees what to do.
 */
export async function resolveRepositoryRef(input: {
  repositoryId: string
  orgId: string
  branch?: string
  githubConnectionId?: string | null
}): Promise<ResolveRefResponse> {
  const log = getLogger()
  log.set({
    repositoryId: input.repositoryId,
    orgId: input.orgId,
    branch: input.branch,
  })
  const env = parseEnv(process.env as Record<string, string | undefined>)
  // A token lives 5 minutes, and a ref read can take longer: each request
  // signs its own token.
  const authorization = async () =>
    `Bearer ${await signUpstreamJwt({
      env,
      audience: env.AUTH_TOKEN_AUDIENCE_CODESEARCH ?? "codesearch",
      claims: {
        sub: `repo:${input.repositoryId}`,
        orgId: input.orgId,
        principal: "service",
      },
    })}`
  const [githubToken, repository] = await Promise.all([
    getRepositoryReadCloneToken(input.orgId, env, {
      repositoryId: input.repositoryId,
      githubConnectionId: input.githubConnectionId,
    }),
    getRepositoryReadBinding(input.orgId, input.repositoryId),
  ])
  if (!repository) throw new Error("The repository is gone")
  // A plain git repository that its sources pin reads the pinned commit,
  // never the tip of a branch (CTX-1661). Thus a follow-up or a reindex
  // stays at the pin.
  const { pin, approved } = await plainGitPins({
    orgId: input.orgId,
    gitUrl: repository.gitUrl,
    githubConnectionId: repository.githubConnectionId,
  })
  if (pin) return { branch: input.branch ?? "HEAD", hash: pin }
  // With no GitHub token, codesearch reads the repository only through the
  // checked plain git remote (CTX-815); a refused URL throws its rule.
  const plainGit = githubToken
    ? undefined
    : await checkedPlainGitRemote({
        orgId: input.orgId,
        url: repository.gitUrl,
        approved,
      })
  const refused = (text: string) =>
    plainGit &&
    gitRemoteAccessErrorFromStderr({
      hasCredential: false,
      stderr: text,
      plainGitUrl: repository.gitUrl,
    })
  const url = `${codesearchBaseUrl()}/${input.repositoryId}/resolve-ref`
  let res: Response
  try {
    res = await withTransientHttpRetry(
      async () =>
        fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: await authorization(),
            // The read can wait minutes for the git network gate of
            // codesearch, and codesearch (Bun) closes a request with no
            // answer in 10 s. So this client asks for 202 and reads the run
            // back (CTX-2068). An older codesearch answers 200.
            Prefer: "respond-async",
          },
          body: JSON.stringify({ branch: input.branch, githubToken, plainGit }),
        }),
      { retries: 10, baseDelayMs: 200, maxDelayMs: 30_000 },
    )
  } catch (error: unknown) {
    const err = error instanceof Error ? error : new Error(String(error))
    log.set({
      NODE_TLS_REJECT_UNAUTHORIZED: process.env.NODE_TLS_REJECT_UNAUTHORIZED,
    })
    log.error(err)
    throw createError({
      message: `resolve-ref failed to fetch`,
      why: err.message,
      cause: err,
    })
  }
  if (res.status === 202) {
    await res.body?.cancel()
    const query = input.branch
      ? `?${new URLSearchParams({ branch: input.branch })}`
      : ""
    return readBackCodesearchRun(
      async () =>
        fetch(`${url}${query}`, {
          headers: { Authorization: await authorization() },
        }),
      "codesearch resolve-ref",
      resolvedRefSchema,
    ).catch((error: unknown) => {
      throw refused(String(error)) ?? error
    })
  }
  if (!res.ok) {
    const why = await res.text()
    throw (
      // A 404 is the answer of codesearch about its own row, not of the host.
      (res.status === 404 ? undefined : refused(why)) ??
      createError({
        message: `resolve-ref failed with status ${res.status}`,
        status: res.status,
        why,
      })
    )
  }
  return resolvedRefSchema.parse(await res.json())
}
