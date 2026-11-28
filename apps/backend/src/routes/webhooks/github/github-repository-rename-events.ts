import { createHash } from "node:crypto"

import { z } from "zod"

import { withOrgIdContext } from "../../../auth/withAuth.js"
import { parseEnv } from "../../../config/env.js"
import { getSystemDb } from "../../../db/client.js"
import { GITHUB_FULL_NAME } from "../../../domain/workspaces/github-repository-rename.js"
import { confirmGithubRepositoryRename } from "../../../models/github-installation.js"
import { getLogger } from "../../../observability/logger.js"
import { enqueueWriteJob } from "../../../openworkflow/enqueue-workspace-write-commit.js"
import { enqueueForLinkingWorkspaces } from "./github-mirror-events.js"

const login = z.object({ login: z.string() })

const repositoryRenamePayloadSchema = z.object({
  action: z.enum(["renamed", "transferred"]),
  changes: z.object({
    repository: z.object({ name: z.object({ from: z.string() }) }).optional(),
    owner: z
      .object({
        from: z.object({
          user: login.optional(),
          organization: login.optional(),
        }),
      })
      .optional(),
  }),
  repository: z.object({
    id: z.number().int().positive(),
    name: z.string(),
    full_name: z.string().regex(GITHUB_FULL_NAME),
    owner: login,
  }),
  installation: z.object({ id: z.number() }),
})

/**
 * The old and the new `owner/name` of a `repository` webhook with the action
 * `renamed` or `transferred`, or null for another delivery. A rename gives
 * the old name in `changes.repository.name.from`, and a transfer gives the
 * old owner in `changes.owner.from`.
 */
export function githubRepositoryRename(payload: unknown): {
  installationId: number
  repositoryId: number
  from: string
  to: string
} | null {
  const parsed = repositoryRenamePayloadSchema.safeParse(payload)
  if (!parsed.success) return null
  const { action, changes, repository, installation } = parsed.data
  const fromOwner =
    action === "transferred"
      ? (changes.owner?.from.organization?.login ??
        changes.owner?.from.user?.login)
      : repository.owner.login
  const fromName =
    action === "renamed" ? changes.repository?.name.from : repository.name
  if (!fromOwner || !fromName) return null
  const from = `${fromOwner}/${fromName}`
  if (
    !GITHUB_FULL_NAME.test(from) ||
    from.toLowerCase() === repository.full_name.toLowerCase()
  )
    return null
  return {
    installationId: installation.id,
    repositoryId: repository.id,
    from,
    to: repository.full_name,
  }
}

/**
 * A `repository` webhook of a rename or a transfer starts one
 * `github_repository_rename` host write job for each Workspace of the
 * installation's orgs that links the old name (CTX-1752). A signed payload
 * is not proof of a rename, so GitHub must first confirm it with a token of
 * the installation (`confirmGithubRepositoryRename`), once for each org. The
 * job renames to the current name that GitHub gives.
 * GitHub sends a transfer only to the installation of the new owner, so the
 * job changes each source file of the Workspace that names the old name.
 * The job id is fixed for the Workspace, the rename and the delivery, so a
 * redelivery starts no second job. A job that does not start makes the
 * delivery answer 5xx, so that GitHub delivers it again.
 */
export async function maybeEnqueueGithubRepositoryRename(input: {
  payload: unknown
  githubConnectionId?: string
  deliveryId?: string
}): Promise<void> {
  const rename = githubRepositoryRename(input.payload)
  if (!rename) return
  const logger = getLogger()
  const env = parseEnv(process.env as Record<string, string | undefined>)
  // The current name of the repository, as GitHub gives it to each
  // installation connection.
  const confirmed = new Map<string, Promise<string | null>>()
  await enqueueForLinkingWorkspaces(
    {
      installationId: rename.installationId,
      githubConnectionId: input.githubConnectionId,
      repositoryFullName: rename.from,
    },
    async (target) => {
      const key = `${target.orgId}\0${target.connectionId}`
      if (!confirmed.has(key))
        confirmed.set(
          key,
          confirmGithubRepositoryRename(target.orgId, env, {
            githubConnectionId: target.connectionId,
            repositoryId: rename.repositoryId,
            from: rename.from,
          }),
        )
      const to = await confirmed.get(key)
      if (!to || !GITHUB_FULL_NAME.test(to)) {
        logger.warn("GitHub did not confirm the repository rename", {
          step: "github.repository_rename.unconfirmed",
          orgId: target.orgId,
          connectionId: target.connectionId,
        })
        return
      }
      const org = await getSystemDb().query.organizations.findFirst({
        where: { id: { eq: target.orgId } },
      })
      if (!org) throw new Error("Organization not found")
      const jobId = `wjob_rename_${createHash("sha256")
        .update(
          [
            target.workspaceId,
            target.gitUrl,
            to.toLowerCase(),
            input.deliveryId ?? "",
          ].join("\0"),
        )
        .digest("hex")
        .slice(0, 32)}`
      // Admission reads the Workspace in the org context.
      const { started } = await withOrgIdContext(org, () =>
        enqueueWriteJob(
          {
            orgId: target.orgId,
            workspaceId: target.workspaceId,
            kind: "github_repository_rename",
            jobId,
            renameFromUrl: target.gitUrl,
            renameToRepository: to,
          },
          {
            error: (error) =>
              logger.error(error, {
                step: "github.repository_rename.enqueue",
                workspaceId: target.workspaceId,
                jobId,
              }),
          },
        ),
      )
      if (!started)
        throw new Error("The GitHub repository rename job did not start")
    },
  )
}
