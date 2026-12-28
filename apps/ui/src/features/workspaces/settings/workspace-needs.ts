import { githubRepoFullNameFromGitUrl } from "@/features/repositories/github-web-url"
import { scopeRepositories } from "@/features/workspace-sources/GithubSourceRepositories"
import type {
  WorkspaceSource,
  WorkspaceSourceListResponse,
} from "@/features/workspace-sources/queries"
import type { WorkspaceUpgradeItem } from "@/features/workspace-upgrades/queries"

import { repositoriesWithoutAccess, workspaceHydrateView } from "../projection"
import type { WorkspaceDetail, WorkspaceSkippedFile } from "../types"

/**
 * One thing that the user must do. Each kind is one cause with one fix.
 * `stops` names the parts that wait for that fix: they are not items of
 * their own, because the user can do nothing else for them.
 */
export type WorkspaceNeed =
  | {
      kind: "write_access"
      /** Source repositories that the same step on GitHub gives back. */
      repositories: string[]
      stops: string[]
    }
  | { kind: "graph_failed" }
  | {
      kind: "source_access"
      /** Null when no source names the connection of the repository. */
      connectionId: string | null
      repositories: string[]
      stops: string[]
    }
  | { kind: "upgrade"; item: WorkspaceUpgradeItem }
  | {
      kind: "source_connection"
      /** One provider and one status. */
      sources: [WorkspaceSource, ...WorkspaceSource[]]
    }
  | { kind: "source_files"; files: { path: string; detail: string | null }[] }
  | { kind: "source_merges"; changes: number; urls: string[] }
  | { kind: "skipped_files"; files: WorkspaceSkippedFile[] }
  | { kind: "read_failed"; part: "upgrades" | "sources" }

const upgradeName = (item: WorkspaceUpgradeItem) =>
  item.kind === "reingest" ? "the re-ingestion" : "the format upgrade"

/**
 * What the user must do in this Workspace, the step that unblocks the most
 * first. A part that waits for the fix of another item goes under that item,
 * and it comes back as its own item if it still needs the user after the fix.
 */
export function workspaceNeeds(input: {
  workspace: WorkspaceDetail
  /** `blocked`: ctxpipe cannot write, or it could not check that. */
  writeAccess: "ok" | "checking" | "blocked"
  /** The upgrades that wait for the user. */
  upgrades: readonly WorkspaceUpgradeItem[]
  sources:
    | Pick<
        WorkspaceSourceListResponse,
        "items" | "pendingChanges" | "fileError"
      >
    | undefined
  /** The reads that failed: the list can miss an item of that part. */
  failedReads: readonly ("upgrades" | "sources")[]
}): WorkspaceNeed[] {
  const { workspace, sources } = input
  const writeBlocked = input.writeAccess === "blocked"
  const items = sources?.items ?? []
  const fix = writeBlocked ? workspace.writeAccessFix : null
  const needs: WorkspaceNeed[] = []

  // The repositories that GitHub does not give, by the connection that the
  // user must open on GitHub.
  const lost = new Map<string | null, string[]>()
  const lose = (connectionId: string | null, name: string) => {
    const names = lost.get(connectionId) ?? []
    if (!names.includes(name)) lost.set(connectionId, [...names, name])
  }
  const github = items.filter((source) => source.provider === "github")
  for (const source of github)
    if (source.status === "out_of_access")
      for (const name of scopeRepositories(source))
        lose(source.connectionId, name)
  // The index can find the lost access before the check of the source does.
  for (const { gitUrl } of repositoriesWithoutAccess(workspace)) {
    const name = githubRepoFullNameFromGitUrl(gitUrl) ?? gitUrl
    const source = github.find((item) => scopeRepositories(item).includes(name))
    lose(source?.connectionId ?? workspace.githubConnectionId, name)
  }
  const own = workspace.githubConnectionId
  const sameStep = (fix === "github_access" && own && lost.get(own)) || []
  if (sameStep.length && own) lost.delete(own)

  const write: Extract<WorkspaceNeed, { kind: "write_access" }> = {
    kind: "write_access",
    repositories: sameStep,
    stops: [],
  }
  if (writeBlocked) needs.push(write)

  if (workspaceHydrateView(workspace) === "failed") {
    // Without the repository, ctxpipe cannot read the files either.
    if (fix === "github_access" || fix === "select_repository")
      write.stops.push("the knowledge graph")
    else needs.push({ kind: "graph_failed" })
  }

  const access = [...lost].map(([connectionId, repositories]) => ({
    kind: "source_access" as const,
    connectionId,
    repositories,
    stops: [] as string[],
  }))
  needs.push(...access)

  for (const item of input.upgrades) {
    const onWrite =
      item.blockedReason === "write_access" ||
      item.failure?.code === "workspace_write_access"
    // The check that runs now decides whether this item needs the user.
    if (onWrite && input.writeAccess === "checking") continue
    const cause =
      writeBlocked && onWrite
        ? write
        : item.failure?.code === "source_access"
          ? sameStep.length
            ? write
            : access[0]
          : undefined
    if (cause) cause.stops.push(upgradeName(item))
    else needs.push({ kind: "upgrade", item })
  }

  const byConnection = new Map<
    string,
    [WorkspaceSource, ...WorkspaceSource[]]
  >()
  for (const source of items) {
    if (
      source.status !== "connection_missing" &&
      (source.status !== "out_of_access" || source.provider === "github")
    )
      continue
    const key = `${source.provider}:${source.status}`
    const group = byConnection.get(key)
    if (group) group.push(source)
    else byConnection.set(key, [source])
  }
  for (const group of byConnection.values())
    needs.push({ kind: "source_connection", sources: group })

  const files = [
    ...(sources?.fileError
      ? [{ path: ".ctxpipe/sources.yaml", detail: sources.fileError }]
      : []),
    ...items
      .filter((source) => source.status === "invalid")
      .map(({ path, statusDetail }) => ({ path, detail: statusDetail })),
  ]
  if (files.length) needs.push({ kind: "source_files", files })

  const changes = sources?.pendingChanges ?? []
  if (changes.length)
    needs.push({
      kind: "source_merges",
      changes: changes.length,
      urls: [...new Set(changes.map((change) => change.pullRequestUrl))],
    })

  // A file from before Workspaces is not in Git: the re-ingestion replaces it.
  // The item still counts it, so each place has the same number.
  const skipped = workspace.skippedFiles ?? []
  if (skipped.some((file) => file.source !== "legacy-overlay"))
    needs.push({ kind: "skipped_files", files: skipped })

  for (const part of input.failedReads)
    needs.push({ kind: "read_failed", part })
  return needs
}
