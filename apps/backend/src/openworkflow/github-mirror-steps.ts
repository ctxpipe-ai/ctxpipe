import { withOrgIdContext } from "../auth/withAuth.js"
import { parseEnv } from "../config/env.js"
import { getSystemDb } from "../db/client.js"
import {
  githubSourcePathOf,
  githubSourceRepositories,
} from "../domain/workspace-sources/github-sources.js"
import { sourceRepositoryUrls } from "../domain/workspace-sources/providers/git.js"
import { githubRepositoryUrls } from "../domain/workspace-sources/providers/github.js"
import {
  SOURCES_FOLDER_PREFIX,
  SOURCES_TREE_READ,
  splitSourcesTree,
} from "../domain/workspace-sources/source-tree.js"
import { stampMirrorFiles } from "../domain/workspace-sources/stamp-sources.js"
import { readWorkspaceBlobs } from "../domain/workspace-sources/write-slice.js"
import { resolveWorkspaceReadRevision } from "../domain/workspaces/resolve-revision.js"
import { workspaceRootPath } from "../domain/workspaces/root-path.js"
import { normalizeWorkspaceRepositoryUrl } from "../domain/workspaces/slug.js"
import { githubRepoFullNameFromWorkspaceUrl } from "../domain/workspaces/write-status.js"
import { findRepositoriesByNormalizedGitUrls } from "../models/repositories.js"
import { listWorkspaceSourceRows } from "../models/workspace-sources.js"
import { getLogger } from "../observability/logger.js"
import { listMarkdownFilesAtGitSha } from "../services/git/clone-tree.js"
import type { GithubMirrorFile } from "../services/github/github-mirror.js"
import {
  type RepositoryIngestionChildStep,
  runConnectorRepositoryIngestionWorkflow,
} from "./enqueue-repository-ingestion.js"
import { workspaceConnectorMirror } from "./workflows/workspace-connector-mirror.js"

/** Run `use` in the org, with the newest revision of the Workspace (null: none). */
async function withWorkspaceHead<T>(
  input: { orgId: string; workspaceId: string },
  use: (
    resolved: Awaited<ReturnType<typeof resolveWorkspaceReadRevision>>,
  ) => Promise<T>,
): Promise<T> {
  const org = await getSystemDb().query.organizations.findFirst({
    where: { id: { eq: input.orgId } },
  })
  if (!org) throw new Error("Organization not found")
  return withOrgIdContext(org, async () =>
    use(
      await resolveWorkspaceReadRevision({
        orgId: input.orgId,
        workspaceId: input.workspaceId,
        env: parseEnv(process.env),
        refresh: true,
      }),
    ),
  )
}

/** The connection of the active GitHub source of the repository, if any. */
function activeSourceConnection(
  sources: Awaited<ReturnType<typeof listWorkspaceSourceRows>>,
  gitUrl: string,
) {
  return sources.find(
    (row) => row.status === "ok" && githubRepositoryUrls(row).includes(gitUrl),
  )?.connectionId
}

/**
 * The connection for a read of GitHub. Call it in the step of the read: a
 * repair then checks its source again on each attempt, and not only when the
 * target was captured.
 */
export async function githubMirrorReadConnection(
  input: {
    orgId: string
    workspaceId: string
    gitUrl: string
    repair?: true
  },
  target: { connectionId: string },
): Promise<string> {
  if (!input.repair) return target.connectionId
  const connectionId = activeSourceConnection(
    await listWorkspaceSourceRows(input),
    normalizeWorkspaceRepositoryUrl(input.gitUrl),
  )
  if (!connectionId)
    throw new Error("The repository has no active source in this Workspace")
  return connectionId
}

/** Revision to write, the connection that reads the repository, and the row to re-index. */
export async function captureGithubMirrorTarget(input: {
  orgId: string
  workspaceId: string
  gitUrl: string
  connectionId?: string
  /** Read only through the connection of an active source of the repository. */
  repair?: true
}) {
  return withWorkspaceHead(input, async (resolved) => {
    if (!resolved) return { skipped: "no_revision" as const }
    const revision = { ...resolved.revision, access: "write-default" as const }
    const sources = await listWorkspaceSourceRows({
      orgId: input.orgId,
      workspaceId: input.workspaceId,
    })
    const gitUrl = normalizeWorkspaceRepositoryUrl(input.gitUrl)
    const connectionId = input.repair
      ? activeSourceConnection(sources, gitUrl)
      : (input.connectionId ?? revision.remote.connectionId)
    const repository = githubRepoFullNameFromWorkspaceUrl(input.gitUrl)
    if (!connectionId || !repository) {
      getLogger().warn("github_mirror_no_source", {
        workspaceId: input.workspaceId,
        gitUrl: input.gitUrl,
      })
      return { skipped: "no_source" as const }
    }
    const [workspaceRepository] = await findRepositoriesByNormalizedGitUrls([
      revision.remote.url,
    ])
    // The source can lose its place while the run waits.
    const statuses = sources.flatMap((row) =>
      sourceRepositoryUrls(row).includes(gitUrl) ? [row.status] : [],
    )
    if (statuses.includes("over_limit") && !statuses.includes("ok"))
      return { skipped: "over_limit" as const }
    const sourcePath = githubSourcePathOf(sources, input.gitUrl)
    return {
      revision,
      connectionId,
      repository,
      /** The GitHub source file of the repository; stamped into each file. */
      sourcePath,
      /** The Workspace repository's org row, re-indexed after a mirror commit. */
      workspaceRepositoryId: workspaceRepository?.id ?? null,
    }
  })
}

/**
 * The content of the mirror files `paths` at the Workspace head, by path. It
 * throws when the sources at that head do not have the repository `gitUrl`:
 * after an unlink, the mirror sends no text of the repository to a model.
 */
export async function readGithubMirrorFiles(input: {
  orgId: string
  workspaceId: string
  gitUrl: string
  paths: string[]
}): Promise<Map<string, string>> {
  return withWorkspaceHead(input, async (resolved) => {
    if (!resolved) throw new Error("The Workspace has no revision to read")
    const tree = await listMarkdownFilesAtGitSha({
      url: resolved.revision.remote.url,
      sha: resolved.revision.sha,
      token: resolved.token,
      root: workspaceRootPath(resolved.revision),
      prefix: SOURCES_FOLDER_PREFIX,
      extraFolders: SOURCES_TREE_READ.extraFolders,
      extraFolderMaxBytes: SOURCES_TREE_READ.extraFolderMaxBytes,
      readPaths: [...SOURCES_TREE_READ.extraPaths, ...input.paths],
    })
    const { sourcesFile, sourceFiles } = splitSourcesTree(tree)
    const gitUrl = normalizeWorkspaceRepositoryUrl(input.gitUrl)
    if (
      !githubSourceRepositories(sourcesFile, null, sourceFiles).some(
        (linked) => linked.gitUrl === gitUrl,
      )
    )
      throw new Error("The repository is not linked to this Workspace")
    return new Map(tree.map((file) => [file.path, file.content]))
  })
}

type GithubMirrorTarget = Exclude<
  Awaited<ReturnType<typeof captureGithubMirrorTarget>>,
  { skipped: string }
>

/** The mirror files under `prefix` with a wrong or missing stamp. */
async function readGithubMirrorStampsToWrite(input: {
  orgId: string
  workspaceId: string
  prefix: string
  sourcePath: string
}) {
  const blobs = await readWorkspaceBlobs({
    orgId: input.orgId,
    workspaceId: input.workspaceId,
    env: parseEnv(process.env),
    owners: [
      {
        prefixes: [input.prefix],
        sourcePath: input.sourcePath,
      },
    ],
  })
  return blobs.filter((blob) => blob.restamped !== undefined)
}

/**
 * Stamp the files with the source file of the repository (ADR-050), restamp
 * from Git the files under `prefix` with an older stamp, publish everything
 * as one commit, and re-index the Workspace repository. Returns the number of
 * files written. The step names stay fixed, so a replay finds its steps.
 */
export async function commitGithubMirror(
  step: RepositoryIngestionChildStep,
  input: {
    orgId: string
    workspaceId: string
    gitUrl: string
    runId: string
    target: GithubMirrorTarget
    files: GithubMirrorFile[]
    deletePaths: string[]
    /** `github/pulls/<owner>/<repo>/` or `github/issues/<owner>/<repo>/`. */
    prefix: string
    /** The indexing reason of the re-index. */
    reason: string
    stepNames: { readStamps: string; commit: string }
  },
): Promise<number> {
  const { target, deletePaths } = input
  const sourcePath = target.sourcePath
  const stamped = sourcePath
    ? stampMirrorFiles(
        input.files,
        sourcePath,
        (
          await step.run({ name: input.stepNames.readStamps }, () =>
            readGithubMirrorStampsToWrite({
              orgId: input.orgId,
              workspaceId: input.workspaceId,
              prefix: input.prefix,
              sourcePath,
            }),
          )
        ).filter((blob) => !deletePaths.includes(blob.path)),
      )
    : input.files
  if (stamped.length === 0 && deletePaths.length === 0) return 0
  await step.runWorkflow(
    workspaceConnectorMirror.spec,
    {
      orgId: input.orgId,
      workspaceId: input.workspaceId,
      revision: target.revision,
      mirror: { provider: "github", gitUrl: input.gitUrl },
      jobId: `wjob_${input.runId}_mirror`,
      files: stamped,
      deletePaths,
    },
    { name: input.stepNames.commit },
  )
  if (target.workspaceRepositoryId)
    await runConnectorRepositoryIngestionWorkflow(
      step,
      {
        orgId: input.orgId,
        repositoryId: target.workspaceRepositoryId,
        targetBranch: target.revision.defaultBranch,
        indexingReason: input.reason,
      },
      { error: (error) => getLogger().error(error) },
    )
  return stamped.length
}
