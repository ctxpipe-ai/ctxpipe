import { sourceRepositoryUrls } from "../domain/workspace-sources/providers/git.js"
import { githubMirrorFile } from "../domain/workspaces/github-mirror-paths.js"
import { normalizeWorkspaceRepositoryUrl } from "../domain/workspaces/slug.js"
import { listWorkspaceSourceRows } from "../models/workspace-sources.js"
import { hasMergeDamage } from "../services/git/merge-tree.js"
import { enqueueWorkflow } from "./client.js"
import { githubSyncIssue } from "./workflows/github-sync-issue.js"
import { githubSyncPullRequest } from "./workflows/github-sync-pull-request.js"

/**
 * Copy each pull request and issue file with merge damage from GitHub again
 * (ADR-031, revision 2026-12-29). A merged pull request seldom gets an event,
 * so without this its file stays damaged. The files of the other connectors
 * need no repair here: their daily sync writes each file that differs.
 *
 * A path is text that anyone with write access to the Workspace repository
 * can choose, so only a repository that a source of the Workspace names is
 * read. The key starts one copy of a file in a day, also when GitHub does not
 * give the item any more.
 */
export async function enqueueGithubMirrorRepairs(input: {
  orgId: string
  workspaceId: string
  files: ReadonlyArray<{ path: string; content: string }>
}): Promise<void> {
  const { orgId, workspaceId } = input
  const damaged = input.files.flatMap(({ path, content }) => {
    const file = githubMirrorFile(path)
    return file && hasMergeDamage(content) ? [file] : []
  })
  if (!damaged.length) return
  const linked = new Set(
    (await listWorkspaceSourceRows({ orgId, workspaceId })).flatMap(
      sourceRepositoryUrls,
    ),
  )
  for (const file of damaged) {
    const gitUrl = normalizeWorkspaceRepositoryUrl(
      `https://github.com/${file.repository}`,
    )
    // `<number>--<id>.md` for a pull request, `<number>.md` for an issue.
    const number = Number(/^[1-9]\d*(?=--|\.)/.exec(file.name)?.[0])
    if (!number || !linked.has(gitUrl)) continue
    const target = { orgId, workspaceId, gitUrl }
    const options = {
      idempotencyKey: `github-mirror-repair:${workspaceId}:${file.path}`,
    }
    if (file.folder === "pulls")
      await enqueueWorkflow(
        githubSyncPullRequest.spec,
        { ...target, numbers: [number] },
        options,
      )
    else
      await enqueueWorkflow(
        githubSyncIssue.spec,
        { ...target, number },
        options,
      )
  }
}
