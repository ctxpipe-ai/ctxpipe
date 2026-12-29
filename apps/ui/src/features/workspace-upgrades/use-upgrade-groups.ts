import { useQuery } from "@tanstack/react-query"

import { useExpiredCheckingKeys } from "./checking-format-clock"
import { workspaceUpgradesOptions } from "./queries"
import { upgradeGroups, upgradesState } from "./upgrade-copy"

/**
 * The upgrades of one Workspace, in the groups of the Upgrades row. Workspace
 * settings reads it one time, for that row and for the list of what needs the
 * user, so the two always agree.
 */
export function useUpgradeGroups(orgSlug: string, workspaceSlug: string) {
  const query = useQuery(workspaceUpgradesOptions(orgSlug, workspaceSlug))
  const data = query.data
  const formatVersion = data?.formatVersion ?? null
  const items = data?.items ?? []
  // One clock: a checking state older than a minute needs the user.
  const expired = useExpiredCheckingKeys(
    `${orgSlug}/${workspaceSlug}`,
    items,
    formatVersion,
  )
  const groups = upgradeGroups(items, formatVersion, expired)
  // Sources show their own work, so the ingestion does not count here.
  const state = data
    ? upgradesState({
        count: groups.count,
        formatVersion,
        codeFormat: data.codeFormat,
      })
    : null
  return { query, data, formatVersion, expired, state, ...groups }
}
