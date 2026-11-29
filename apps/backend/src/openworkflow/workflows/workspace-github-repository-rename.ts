import { z } from "zod"

import { parseEnv } from "../../config/env.js"
import { githubRepositoryNameSchema } from "../../domain/workspace-sources/providers/github.js"
import { planGithubRepositoryRename } from "../../domain/workspaces/github-repository-rename.js"
import { workspaceRevisionSchema } from "../../domain/workspaces/revision.js"
import { normalizeWorkspaceRepositoryUrl } from "../../domain/workspaces/slug.js"
import { githubRepoFullNameFromWorkspaceUrl } from "../../domain/workspaces/write-status.js"
import { confirmGithubRepositoryRename } from "../../models/github-installation.js"
import { recordGithubRepositoryRenameApplied } from "../../models/workspace-write-jobs.js"
import { defineReplanningHostWriteWorkflow } from "./workspace-replanning-host-write.js"

export const workspaceGithubRepositoryRenameInputSchema = z
  .object({
    orgId: z.string().min(1),
    workspaceId: z.string().min(1),
    jobId: z.string().min(1),
    revision: workspaceRevisionSchema,
    /**
     * The URLs of the repository before the rename: the old name of the
     * webhook first, and each earlier name whose rename did not land at
     * admission.
     */
    renameFromUrls: z.array(z.string().min(1)).min(1),
    /** The `owner/name` of the repository at admission, from GitHub. */
    renameToRepository: githubRepositoryNameSchema,
    /** The GitHub id of the repository. */
    renameRepositoryId: z.number().int().positive(),
    /** The GitHub connection of the installation that sent the webhook. */
    renameConnectionId: z.string().min(1),
  })
  .strict()
  .refine(
    (input) =>
      input.workspaceId === input.revision.workspaceId &&
      input.revision.access === "write-default",
    "A write-default revision for the matching workspace is required",
  )

/**
 * The GitHub repository rename of one Workspace (CTX-1752): one direct host
 * commit through the write broker. It changes the `repository` value of the
 * source file and moves the pull request and issue mirrors to the new name
 * (ADR-050 and ADR-031, revisions 2026-11-29). Only a confirmed `repository`
 * webhook queues it.
 *
 * Each plan asks GitHub again, because a name can change or be reused
 * between the admission and the run: it matches only the old names that
 * GitHub still redirects to the repository id, and it renames to the current
 * name. Thus each job of one repository goes to the same current name, also
 * a late or a repeated one, and a job changes nothing when the sources name
 * the current name. The job row records the names that the plan applies, so
 * that the projection keeps the pin of the link and starts no unlink
 * retraction and no backfill.
 */
export const workspaceGithubRepositoryRename =
  defineReplanningHostWriteWorkflow({
    name: "workspace-write-github-repository-rename",
    kind: "github_repository_rename",
    schema: workspaceGithubRepositoryRenameInputSchema,
    claim: (input) => ({
      rename: {
        fromUrls: input.renameFromUrls,
        toRepository: input.renameToRepository,
        repositoryId: input.renameRepositoryId,
        connectionId: input.renameConnectionId,
      },
    }),
    change: async (input, { pack, read }) => {
      const [first, ...earlier] = input.renameFromUrls.flatMap(
        (url) => githubRepoFullNameFromWorkspaceUrl(url) ?? [],
      )
      const confirmation = first
        ? await confirmGithubRepositoryRename(
            input.orgId,
            parseEnv(process.env),
            {
              githubConnectionId: input.renameConnectionId,
              repositoryId: input.renameRepositoryId,
              from: [first, ...earlier],
            },
          )
        : null
      if (!confirmation) return { files: [], deletePaths: [] }
      const applied = {
        fromUrls: confirmation.from.map((name) =>
          normalizeWorkspaceRepositoryUrl(`https://github.com/${name}`),
        ),
        toRepository: confirmation.current,
      }
      // Before the commit, so that a projection of the commit finds it.
      await recordGithubRepositoryRenameApplied(input.jobId, applied)
      return planGithubRepositoryRename({ pack, read, ...applied })
    },
    subject:
      "ctxpipe - Follow a GitHub repository rename in its source and mirrors",
  })
