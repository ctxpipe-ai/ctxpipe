import { z } from "zod"

import { parseEnv } from "../../config/env.js"
import { githubRepositoryUrls } from "../../domain/workspace-sources/providers/github.js"
import { githubMirrorFile } from "../../domain/workspaces/github-mirror-paths.js"
import { normalizeWorkspaceRepositoryUrl } from "../../domain/workspaces/slug.js"
import { listWorkspaceSourceRows } from "../../models/workspace-sources.js"
import { hasMergeDamage } from "../../services/git/merge-tree.js"
import type { GithubMirrorFile } from "../../services/github/github-mirror.js"
import { GITHUB_ISSUES_PREFIX } from "../../services/github/issue-mirror/converter.js"
import { captureGithubIssue } from "../../services/github/issue-mirror/sync.js"
import { GITHUB_PR_PULLS_PREFIX } from "../../services/github/pull-request-mirror/converter.js"
import { captureGithubPullRequests } from "../../services/github/pull-request-mirror/sync.js"
import { enqueueWorkflow } from "../client.js"
import { defineWorkflow } from "../defineObservedWorkflow.js"
import {
  captureGithubMirrorTarget,
  commitGithubMirror,
  readGithubMirrorFiles,
} from "../github-mirror-steps.js"
import { waitWhileIngestionPaused } from "../ingestion-pause.js"

const GithubMirrorRepairInputSchema = z.object({
  orgId: z.string().min(1),
  workspaceId: z.string().min(1),
  /** Normalized URL of the repository of an active GitHub source. */
  gitUrl: z.string().min(1),
  items: z
    .array(
      z.object({
        folder: z.enum(["pulls", "issues"]),
        number: z.number().int().positive(),
      }),
    )
    .min(1),
})

/** The active GitHub sources of the Workspace. */
async function activeGithubSources(input: {
  orgId: string
  workspaceId: string
}) {
  return (await listWorkspaceSourceRows(input)).filter(
    (row) => row.status === "ok" && row.provider === "github",
  )
}

/**
 * Copy the damaged pull requests and issues of one repository from GitHub
 * again (ADR-031, revision 2026-12-29). It is a workflow of its own: a worker
 * of an earlier release does not know its name, so that worker cannot read
 * GitHub without the check of the source.
 */
export const githubMirrorRepair = defineWorkflow(
  {
    logFields: (input) => ({
      orgId: input.orgId,
      workspaceId: input.workspaceId,
      gitUrl: input.gitUrl,
    }),
    name: "github-mirror-repair",
    schema: GithubMirrorRepairInputSchema,
  },
  async ({ input, step, run }) => {
    await waitWhileIngestionPaused(step, input.orgId)
    const target = await step.run({ name: "capture-target" }, () =>
      captureGithubMirrorTarget(input),
    )
    if ("skipped" in target) return { written: 0, skipped: target.skipped }
    const files: GithubMirrorFile[] = []
    const deletePaths: string[] = []
    for (const { folder, number } of input.items) {
      const captured = await step.run(
        { name: `read-${folder}:${number}` },
        async () => {
          // In the step of the read, so that each attempt checks the source.
          const connectionId = (await activeGithubSources(input)).find((row) =>
            githubRepositoryUrls(row).includes(input.gitUrl),
          )?.connectionId
          if (!connectionId) return { skipped: "no_source" as const }
          const source = {
            orgId: input.orgId,
            env: parseEnv(process.env),
            connectionId,
            repository: target.repository,
          }
          if (folder === "issues")
            return captureGithubIssue({ ...source, number })
          const { files } = await captureGithubPullRequests({
            ...source,
            numbers: [number],
            readMirrorFiles: (paths) =>
              readGithubMirrorFiles({ ...input, paths }),
          })
          return { files, deletePaths: [] }
        },
      )
      if ("skipped" in captured) {
        if (captured.skipped === "no_source")
          return { written: 0, skipped: captured.skipped }
        // GitHub gives no issues to this installation; the pull requests stay.
        continue
      }
      files.push(...captured.files)
      deletePaths.push(...captured.deletePaths)
    }
    const written = await commitGithubMirror(step, {
      orgId: input.orgId,
      workspaceId: input.workspaceId,
      gitUrl: input.gitUrl,
      runId: run.id,
      target,
      files,
      deletePaths,
      prefixes: [
        `${GITHUB_PR_PULLS_PREFIX}${target.repository}/`,
        `${GITHUB_ISSUES_PREFIX}${target.repository}/`,
      ],
      reason: "Repairing GitHub pull requests and issues",
      stepNames: { readStamps: "read-stamps", commit: "commit-repair" },
    })
    return { written }
  },
)

/**
 * Start one repair for each repository of an active GitHub source that has
 * files with merge damage. A merged pull request seldom gets an event, so
 * without this its file stays damaged. The files of the other connectors need
 * no repair here: their daily sync writes each file that differs.
 *
 * Anyone with write access to the Workspace repository can add a file that
 * looks damaged. Thus only an active source starts a run, a run has a maximum
 * number of items, and the key starts one run for each repository in 24 hours.
 * The other files wait for a hydrate after that time.
 */
export async function enqueueGithubMirrorRepairs(input: {
  orgId: string
  workspaceId: string
  files: ReadonlyArray<{ path: string; content: string }>
}): Promise<void> {
  const { orgId, workspaceId } = input
  const damaged = input.files.flatMap(({ path, content }) => {
    const file = githubMirrorFile(path)
    if (!file || !hasMergeDamage(content)) return []
    const folder =
      file.folder === "pulls" ? ("pulls" as const) : ("issues" as const)
    // The file names that the two converters write.
    const name = folder === "pulls" ? /^(\d{1,9})--\d+\.md$/ : /^(\d{1,9})\.md$/
    const number = Number(name.exec(file.name)?.[1])
    if (!number) return []
    const gitUrl = normalizeWorkspaceRepositoryUrl(
      `https://github.com/${file.repository}`,
    )
    return [{ gitUrl, item: { folder, number } }]
  })
  if (!damaged.length) return
  const sources = await activeGithubSources(input)
  for (const gitUrl of new Set(sources.flatMap(githubRepositoryUrls))) {
    const items = damaged
      .filter((file) => file.gitUrl === gitUrl)
      .map((file) => file.item)
      .slice(0, 20)
    if (items.length)
      await enqueueWorkflow(
        githubMirrorRepair.spec,
        { orgId, workspaceId, gitUrl, items },
        { idempotencyKey: `github-mirror-repair:${workspaceId}:${gitUrl}` },
      )
  }
}
