import { githubRepositoryUrls } from "../domain/workspace-sources/providers/github.js"
import { githubMirrorFile } from "../domain/workspaces/github-mirror-paths.js"
import { hasConflictMarkers } from "../domain/workspaces/hydrate.js"
import { normalizeWorkspaceRepositoryUrl } from "../domain/workspaces/slug.js"
import { listWorkspaceSourceRows } from "../models/workspace-sources.js"
import { hasMergeDamage } from "../services/git/merge-tree.js"
import { enqueueWorkflow } from "./client.js"
import { githubSyncIssue } from "./workflows/github-sync-issue.js"
import { githubSyncPullRequest } from "./workflows/github-sync-pull-request.js"

/**
 * Copy each pull request and issue that hydrate skips for merge damage from
 * GitHub again (ADR-031, revision 2026-12-29). A merged pull request seldom
 * gets an event, so without this its file stays damaged. The files of the
 * other connectors need no repair here: their daily sync writes each file
 * that differs.
 *
 * Anyone with write access to the Workspace repository can choose a path, so
 * only a repository of an `ok` GitHub source is read, through the connection
 * of that source. The key starts one copy of an item in a day, also when
 * GitHub does not give the item any more.
 */
export async function enqueueGithubMirrorRepairs(input: {
  orgId: string
  workspaceId: string
  files: ReadonlyArray<{ path: string; content: string }>
}): Promise<void> {
  const { orgId, workspaceId } = input
  const damaged = input.files.flatMap(({ path, content }) => {
    const file = githubMirrorFile(path)
    if (!file || !hasConflictMarkers(content) || !hasMergeDamage(content))
      return []
    // The file names that the two converters write.
    const name = file.folder === "pulls" ? /^(\d+)--\d+\.md$/ : /^(\d+)\.md$/
    const number = Number(name.exec(file.name)?.[1])
    return number ? [{ ...file, number }] : []
  })
  if (!damaged.length) return
  const connections = new Map(
    (await listWorkspaceSourceRows({ orgId, workspaceId })).flatMap((row) => {
      const { connectionId } = row
      return row.status === "ok" && connectionId
        ? githubRepositoryUrls(row).map((url) => [url, connectionId] as const)
        : []
    }),
  )
  for (const { repository, folder, number } of damaged) {
    const gitUrl = normalizeWorkspaceRepositoryUrl(
      `https://github.com/${repository}`,
    )
    const connectionId = connections.get(gitUrl)
    if (!connectionId) continue
    const target = { orgId, workspaceId, gitUrl, connectionId }
    const options = {
      idempotencyKey: `github-mirror-repair:${workspaceId}:${repository}:${folder}:${number}`,
    }
    if (folder === "pulls")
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
