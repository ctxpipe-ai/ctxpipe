import { githubMirrorFile } from "../domain/workspaces/github-mirror-paths.js"
import { normalizeWorkspaceRepositoryUrl } from "../domain/workspaces/slug.js"
import { hasMergeDamage } from "../services/git/merge-tree.js"
import { enqueueWorkflow } from "./client.js"
import { githubSyncIssue } from "./workflows/github-sync-issue.js"
import { githubSyncPullRequest } from "./workflows/github-sync-pull-request.js"

/**
 * Copy each pull request and issue with merge damage from GitHub again
 * (ADR-031, revision 2026-12-29). A merged pull request seldom gets an event,
 * so without this its file stays damaged. The files of the other connectors
 * need no repair here: their daily sync writes each file that differs.
 *
 * Anyone with write access to the Workspace repository can choose a path, so
 * a `repair` run reads GitHub only through an active source of the
 * repository. The key starts one copy of an item in a day, also when GitHub
 * does not give the item any more.
 */
export async function enqueueGithubMirrorRepairs(input: {
  orgId: string
  workspaceId: string
  files: ReadonlyArray<{ path: string; content: string }>
}): Promise<void> {
  const { orgId, workspaceId } = input
  for (const { path, content } of input.files) {
    const file = githubMirrorFile(path)
    if (!file || !hasMergeDamage(content)) continue
    // The file names that the two converters write.
    const name = file.folder === "pulls" ? /^(\d+)--\d+\.md$/ : /^(\d+)\.md$/
    const number = Number(name.exec(file.name)?.[1])
    if (!number) continue
    const gitUrl = normalizeWorkspaceRepositoryUrl(
      `https://github.com/${file.repository}`,
    )
    const target = { orgId, workspaceId, gitUrl, repair: true as const }
    const options = {
      idempotencyKey: `github-mirror-repair:${workspaceId}:${gitUrl}:${file.folder}:${number}`,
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
