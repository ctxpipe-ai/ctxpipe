import { useQuery } from "@tanstack/react-query"

import { watchedWorkspaceSourcesOptions } from "@/features/workspace-sources/queries"
import { useUpgradeGroups } from "@/features/workspace-upgrades/use-upgrade-groups"

import type { WorkspaceDetail } from "../types"
import { useWriteAccess } from "./use-write-access"
import { waitingUpgrades, workspaceNeeds } from "./workspace-needs"

/**
 * What the user must do in this Workspace, from the reads of the settings
 * rows, so the list and the rows always agree.
 */
export function useWorkspaceNeeds(orgSlug: string, workspace: WorkspaceDetail) {
  const access = useWriteAccess(workspace)
  const upgrades = useUpgradeGroups(orgSlug, workspace.slug)
  const sources = useQuery(
    watchedWorkspaceSourcesOptions(orgSlug, workspace.slug),
  )
  const reads = { upgrades: upgrades.query, sources }
  const parts = ["upgrades", "sources"] as const
  const needs = workspaceNeeds({
    workspace,
    writeAccess:
      access.needsYou || access.stalled
        ? "blocked"
        : access.tone === "pending"
          ? "checking"
          : "ok",
    upgrades: upgrades.asks,
    sources: sources.data,
    failedReads: parts.filter((part) => reads[part].isError),
  })
  return {
    needs,
    access,
    upgrades,
    /** The upgrades that lost an access that is there again. */
    accessBack: new Set(
      needs.flatMap((need) =>
        need.kind === "upgrade" && need.accessBack ? [need.item.key] : [],
      ),
    ),
    /** The upgrades that wait for the fix of another item, or for a check. */
    waiting: waitingUpgrades(needs, upgrades.asks),
    // An empty list from an earlier visit is no answer yet: the first read of
    // this visit can still find a problem. A later read keeps the last answer:
    // while an upgrade runs, the page reads it every 3 s, and the line would
    // change to a skeleton and back each time.
    loading: parts.some(
      (part) =>
        reads[part].isPending ||
        (!needs.length &&
          reads[part].isFetching &&
          !reads[part].isFetchedAfterMount),
    ),
    /** The work that can still find a problem, or null when none runs. */
    checking:
      access.tone === "pending"
        ? "Checking write access…"
        : upgrades.checking || upgrades.state === "checking_format"
          ? "Checking the format…"
          : workspace.hydrateStatus === "ready"
            ? null
            : "Loading the knowledge graph…",
    retry: (part: (typeof parts)[number]) => void reads[part].refetch(),
  }
}
