import { z } from "zod"

import {
  GITHUB_FULL_NAME,
  planGithubRepositoryRename,
} from "../../domain/workspaces/github-repository-rename.js"
import { workspaceRevisionSchema } from "../../domain/workspaces/revision.js"
import { defineReplanningHostWriteWorkflow } from "./workspace-replanning-host-write.js"

export const workspaceGithubRepositoryRenameInputSchema = z
  .object({
    orgId: z.string().min(1),
    workspaceId: z.string().min(1),
    jobId: z.string().min(1),
    revision: workspaceRevisionSchema,
    /** The URL of the repository before the rename. */
    renameFromUrl: z.string().min(1),
    /** The `owner/name` of the repository after the rename, from GitHub. */
    renameToRepository: z.string().regex(GITHUB_FULL_NAME),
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
 * (ADR-050 and ADR-031, revisions 2026-11-29). Only a verified `repository`
 * webhook queues it. The plan reads the tree that the push lands on, so a
 * repeated or a late webhook changes nothing. The job row keeps the rename,
 * so that the projection keeps the pin of the link and starts no unlink
 * retraction and no backfill.
 */
export const workspaceGithubRepositoryRename =
  defineReplanningHostWriteWorkflow({
    name: "workspace-write-github-repository-rename",
    kind: "github_repository_rename",
    schema: workspaceGithubRepositoryRenameInputSchema,
    claim: (input) => ({
      rename: {
        fromUrl: input.renameFromUrl,
        toRepository: input.renameToRepository,
      },
    }),
    change: (input, { pack, read }) =>
      planGithubRepositoryRename({
        pack,
        read,
        fromUrl: input.renameFromUrl,
        toRepository: input.renameToRepository,
      }),
    subject:
      "ctxpipe - Follow a GitHub repository rename in its source and mirrors",
  })
