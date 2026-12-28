import { useIsFetching, useQuery } from "@tanstack/react-query"

import { watchedWorkspaceSourcesOptions } from "@/features/workspace-sources/queries"
import { useUpgradeGroups } from "@/features/workspace-upgrades/use-upgrade-groups"

import { workspaceKeys } from "../queries"
import type { WorkspaceDetail } from "../types"
import { useWriteAccess } from "./use-write-access"
import {
  runningCheck,
  waitingUpgrades,
  workspaceNeeds,
} from "./workspace-needs"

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
  const readsWorkspace = useIsFetching({
    queryKey: workspaceKeys.detail(orgSlug, workspace.slug),
  })
  const parts = ["upgrades", "sources"] as const
  const writeAccess =
    access.needsYou || access.stalled
      ? "blocked"
      : access.tone === "pending"
        ? "checking"
        : "ok"
  const needs = workspaceNeeds({
    workspace,
    writeAccess,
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
    loading: parts.some((part) => reads[part].isPending),
    checking: runningCheck({
      workspace,
      writeAccess,
      upgrades,
      reading:
        readsWorkspace > 0 || parts.some((part) => reads[part].isFetching),
    }),
    retry: (part: (typeof parts)[number]) => void reads[part].refetch(),
  }
}
