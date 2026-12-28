import { useQuery } from "@tanstack/react-query"

import { Button } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { repositoryRows } from "@/features/workspace-sources/GithubSourceRepositories"
import { workspaceSourcesOptions } from "@/features/workspace-sources/queries"
import type {
  SourceLiveStatus,
  SourceLiveStatusLookup,
} from "@/features/workspace-sources/SourceActivityRows"
import { WorkspaceSources } from "@/features/workspace-sources/WorkspaceSources"

import {
  groupSourceRuns,
  ingestionProgress,
  type SourceRuns,
  sourceRunsWord,
  useWorkspaceIngesting,
  workspaceIngestionOptions,
} from "../ingestion"
import type { WorkspaceDetail } from "../types"
import { SettingsRow, type SettingsState } from "./SettingsRows"

/**
 * The ingestion work of the Workspace now: the runs of each source, and the
 * hydrate of the newest commit. It reads only while the org read (the
 * sidebar) says that the Workspace ingests. A paid re-ingestion is an
 * upgrade: the Upgrades row shows it.
 */
export function useWorkspaceActivity(orgSlug: string, workspaceSlug: string) {
  const ingesting = useWorkspaceIngesting(orgSlug, workspaceSlug)
  const query = useQuery({
    ...workspaceIngestionOptions(orgSlug, workspaceSlug),
    enabled: ingesting !== null,
  })
  const items = ingesting === null ? [] : (query.data ?? [])
  return {
    status: query.isError
      ? ("error" as const)
      : ingesting !== null && query.isPending
        ? ("loading" as const)
        : ("ready" as const),
    retry: () => void query.refetch(),
    sources: groupSourceRuns(items),
    hydrate: items.find((item) => item.kind === "hydrate") ?? null,
  }
}

/**
 * The state of the sources in a word, for the closed row. The same read as
 * the sources list, from the same cache.
 */
function useSourcesState(
  orgSlug: string,
  workspace: WorkspaceDetail,
  working: boolean,
): SettingsState | null {
  const query = useQuery(workspaceSourcesOptions(orgSlug, workspace.slug))
  if (query.isError) return { label: "Could not load", tone: "error" }
  if (!query.data) return null
  const { items, pendingChanges, fileError, plan } = query.data
  if (plan?.ingestionPaused) return { label: "Paused", tone: "attention" }
  const repositories = repositoryRows(
    workspace.linkedRepositories ?? [],
    items.filter((item) => item.provider === "github"),
  )
  const others = items.filter((item) => item.provider !== "github")
  const problems =
    repositories.filter((row) => row.source && row.source.status !== "ok")
      .length +
    others.filter((item) => item.status !== "ok").length +
    (fileError ? 1 : 0)
  if (problems)
    return {
      label: `${problems} ${problems === 1 ? "needs" : "need"} attention`,
      tone: "attention",
    }
  if (pendingChanges.length)
    return { label: "Waiting for merge", tone: "attention" }
  // No step of the user fixes a failed index, so it asks for no attention.
  const failed = repositories.filter(
    (row) => row.linked?.indexingStatus === "failed",
  ).length
  if (failed) return { label: `${failed} not indexed`, tone: "neutral" }
  if (working) return { label: "Working now", tone: "working" }
  return repositories.length + others.length
    ? { label: "Connected", tone: "ok" }
    : { label: "No sources", tone: "neutral" }
}

function liveStatusOf(source: SourceRuns | undefined): SourceLiveStatus | null {
  if (!source) return null
  return {
    // The word and the time of one run: the run that is the furthest.
    label: sourceRunsWord(source),
    since: source.lead.startedAt,
    runs: source.runs.map((run) => {
      const progress = ingestionProgress(run)
      return {
        key: run.id,
        label: progress.label,
        count: progress.count,
        fraction: progress.fraction,
        detail: progress.detail,
        since: run.startedAt,
      }
    }),
  }
}

/**
 * The sources of the Workspace, each with its state and its live work in its
 * own row: what ctxpipe does with it now, and for how long. No separate
 * "ingesting now" list repeats them.
 */
export function SourcesCard(props: {
  orgSlug: string
  workspace: WorkspaceDetail
  activity: ReturnType<typeof useWorkspaceActivity>
}) {
  const { orgSlug, workspace, activity } = props
  const state = useSourcesState(orgSlug, workspace, activity.sources.length > 0)
  // A repository run has the name of the repository; a connector sync has
  // the name of its provider ("Linear"). While the work loads or cannot load,
  // a row shows its state only, in the same layout.
  const ready = activity.status === "ready"
  const liveStatus: SourceLiveStatusLookup = {
    repository: (title) =>
      ready
        ? liveStatusOf(
            activity.sources.find(
              (source) =>
                source.kind === "repository" &&
                source.name.toLowerCase() === title.toLowerCase(),
            ),
          )
        : null,
    provider: (label) =>
      ready
        ? liveStatusOf(
            activity.sources.find(
              (source) =>
                source.kind === "source_sync" && source.name === label,
            ),
          )
        : null,
  }
  return (
    <SettingsRow
      part="sources"
      description="The repositories and the tools that ctxpipe reads."
      state={state}
    >
      {activity.status === "loading" ? (
        <p
          className="mb-related flex items-center gap-2 text-muted-foreground"
          aria-busy
        >
          <span
            aria-hidden
            className="ctx-status-pulse size-1.5 shrink-0 rounded-full bg-zinc-500"
          />
          <span className="type-meta">Loading what each source does now…</span>
        </p>
      ) : activity.status === "error" ? (
        <div className="mb-related">
          {/* A settings card shows a problem as one line: the icon, the
              text and the fix, without a second frame. */}
          <InlineAlert
            variant="warning"
            framed={false}
            actionsPlacement="end"
            actions={
              <Button variant="secondary" onPress={activity.retry}>
                Try again
              </Button>
            }
          >
            Could not load the ingestion state. The list still shows each source
            and its connection.
          </InlineAlert>
        </div>
      ) : null}
      <WorkspaceSources
        orgSlug={orgSlug}
        workspaceSlug={workspace.slug}
        linkedRepositories={workspace.linkedRepositories}
        liveStatus={liveStatus}
      />
      {activity.sources.length ? (
        <p className="mt-related type-meta text-muted-foreground">
          You can leave this page. The work continues.
        </p>
      ) : null}
    </SettingsRow>
  )
}
