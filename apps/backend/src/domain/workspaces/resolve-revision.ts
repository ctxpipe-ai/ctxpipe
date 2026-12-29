import { RequestError } from "octokit"

import type { Env } from "../../config/env.js"
import { assertNotInOrgDbContext } from "../../db/client.js"
import { getRepoReadCloneToken } from "../../models/github-installation.js"
import {
  captureWorkspaceRevision,
  getLinkedReadBinding,
  getWorkspaceById,
  persistLinkedDesiredSha,
  persistRevisionResolutionFailure,
} from "../../models/workspaces.js"
import {
  GIT_REMOTE_ACCESS_MESSAGES,
  GitRemoteAccessError,
  resolveGitRemoteTip,
} from "../../services/git/clone-tree.js"
import type { GitRemoteRead } from "../../services/git/pack.js"
import { resolvePlainGitTip } from "../../services/git/plain-git-remote.js"
import { readUnbornRemoteBranch } from "../../services/git/unborn-tree.js"
import { plainGitPins } from "../workspace-sources/plain-git-pin.js"
import { linkedRevisionSchema, type WorkspaceRevision } from "./revision.js"
import {
  githubRepoFullNameFromWorkspaceUrl,
  isNoGithubAccessError,
} from "./write-status.js"

/**
 * Transient read access to the bound repository of a Workspace, for a Git
 * operation on a stored pack with a base (CTX-955). The caller takes the org
 * and the remote from the workflow input or from the database binding, never
 * from a step output.
 */
export function workspaceGitRead(input: {
  orgId: string
  env: Env
  remote: WorkspaceRevision["remote"]
}): GitRemoteRead {
  return {
    url: input.remote.url,
    token: () => resolveRepositoryReadCredential(input),
  }
}

/** The files of the Workspace did not load, because the remote refused the read. */
export function inNoAccessState(workspace: {
  hydrateStatus: string
  hydrateError: string | null
}): boolean {
  return (
    workspace.hydrateStatus === "failed" &&
    Object.values<string | null>(GIT_REMOTE_ACCESS_MESSAGES).includes(
      workspace.hydrateError,
    )
  )
}

/** Scope a transient read credential to the remote's explicit connection. */
export async function resolveRepositoryReadCredential(input: {
  orgId: string
  env: Env
  remote: WorkspaceRevision["remote"]
  /** Replace the cached token: GitHub can have revoked it. */
  refresh?: boolean
}): Promise<string | undefined> {
  assertNotInOrgDbContext()
  const repositoryName = githubRepoFullNameFromWorkspaceUrl(input.remote.url)
  if (!repositoryName || !input.remote.connectionId) return undefined
  const token = await getRepoReadCloneToken(input.orgId, input.env, {
    repoFullName: repositoryName,
    githubConnectionId: input.remote.connectionId,
    refresh: input.refresh,
  }).catch((error: unknown) => {
    // GitHub refuses the token when the installation has no repository of
    // that name (422), for example after a delete, cannot see it (404), or is
    // suspended (403).
    if (
      error instanceof RequestError &&
      (error.status === 422 || isNoGithubAccessError(error))
    )
      throw new GitRemoteAccessError({ hasCredential: true, stderr: "" })
    throw error
  })
  if (!token) throw new Error("The connected repository has no read credential")
  return token
}

/**
 * The tip of the remote, and the token that read it. GitHub can revoke a token
 * when it takes access away, and the token stays in the cache after the access
 * is back. So when the remote refuses a token, a new one reads once more.
 */
async function readTip(input: {
  orgId: string
  env: Env
  remote: WorkspaceRevision["remote"]
  branch?: string | null
}) {
  const tipWith = (token: string | undefined) =>
    resolveGitRemoteTip({ url: input.remote.url, branch: input.branch, token })
  const cached = await resolveRepositoryReadCredential(input)
  try {
    return { token: cached, tip: await tipWith(cached) }
  } catch (error) {
    if (!cached || !(error instanceof GitRemoteAccessError)) throw error
  }
  const token = await resolveRepositoryReadCredential({
    ...input,
    refresh: true,
  })
  return { token, tip: await tipWith(token) }
}

export async function resolveRepositoryReadTip(
  input: Parameters<typeof readTip>[0],
) {
  return (await readTip(input)).tip
}

/** Resolve product identity once; tokens stay outside the serializable revision. */
export async function resolveWorkspaceReadRevision(input: {
  orgId: string
  workspaceId: string
  env: Env
  refresh?: boolean
  expected?: WorkspaceRevision
}) {
  assertNotInOrgDbContext()
  const workspace = await getWorkspaceById(input.workspaceId)
  if (!workspace) return null
  if (workspace.orgId !== input.orgId) throw new Error("Workspace not found")
  const expected = input.expected
  if (
    expected &&
    (expected.workspaceId !== workspace.id ||
      expected.access !== "read" ||
      expected.generation !== workspace.desiredGeneration ||
      expected.remote.url !== workspace.workspaceRepositoryUrl ||
      expected.remote.connectionId !== workspace.githubConnectionId ||
      expected.defaultBranch !== workspace.desiredDefaultBranch ||
      expected.sha !== workspace.desiredSha)
  )
    return null
  try {
    const refresh = input.refresh || !workspace.desiredSha
    // After a loss of access, the read of the tip also proves the token.
    const { token, tip: resolved } =
      refresh || !workspace.desiredDefaultBranch || inNoAccessState(workspace)
        ? await readTip({
            orgId: input.orgId,
            env: input.env,
            remote: {
              url: workspace.workspaceRepositoryUrl,
              connectionId: workspace.githubConnectionId,
            },
          })
        : { token: undefined, tip: null }
    const tip = {
      sha: refresh ? resolved?.sha : workspace.desiredSha,
      branch: refresh
        ? (resolved?.branch ?? workspace.desiredDefaultBranch)
        : (workspace.desiredDefaultBranch ?? resolved?.branch),
    }
    if (!tip.sha || !tip.branch) {
      if (
        !workspace.desiredSha &&
        !resolved &&
        (await readUnbornRemoteBranch({
          url: workspace.workspaceRepositoryUrl,
          token,
        }))
      )
        return null
      throw new Error("The workspace repository has no default branch")
    }
    const revision = await captureWorkspaceRevision({
      workspaceId: workspace.id,
      expected: {
        generation: workspace.desiredGeneration,
        url: workspace.workspaceRepositoryUrl,
        sha: workspace.desiredSha,
        githubConnectionId: workspace.githubConnectionId,
        defaultBranch: workspace.desiredDefaultBranch ?? null,
      },
      tip: { sha: tip.sha, branch: tip.branch },
    })
    return revision ? { revision, token, workspace } : null
  } catch (error) {
    await persistRevisionResolutionFailure({
      expected: workspace,
      message: error instanceof Error ? error.message : String(error),
      noAccess: error instanceof GitRemoteAccessError,
    })
    throw error
  }
}

/**
 * The commit that a plain git source pins, else the tip of its repository.
 * Give the `githubConnectionId` of its repository row when you know it, as for
 * `plainGitPins`.
 */
export async function resolvePlainGitReadTip(input: {
  orgId: string
  url: string
  githubConnectionId?: null
}): Promise<{ sha: string } | null> {
  const { pin, approved } = await plainGitPins({
    orgId: input.orgId,
    gitUrl: input.url,
    githubConnectionId: input.githubConnectionId,
  })
  return pin ? { sha: pin } : resolvePlainGitTip({ ...input, approved })
}

/** Linked reads use the same transient credential policy and fence their captured binding. */
export async function resolveLinkedReadRevision(input: {
  orgId: string
  linkId: string
  env: Env
}) {
  assertNotInOrgDbContext()
  const binding = await getLinkedReadBinding(input.linkId)
  if (!binding) return null
  const { url, connectionId } = binding.remote
  const tip =
    connectionId || githubRepoFullNameFromWorkspaceUrl(url)
      ? await resolveRepositoryReadTip({
          orgId: input.orgId,
          env: input.env,
          remote: binding.remote,
          branch: binding.ref,
        })
      : await resolvePlainGitReadTip({
          orgId: input.orgId,
          url,
          githubConnectionId: null,
        })
  if (!tip) return null
  const revision = linkedRevisionSchema.parse({ ...binding, sha: tip.sha })
  if (!(await persistLinkedDesiredSha({ binding, resolvedTip: tip.sha })))
    return null
  return { revision, changed: binding.sha !== revision.sha }
}
