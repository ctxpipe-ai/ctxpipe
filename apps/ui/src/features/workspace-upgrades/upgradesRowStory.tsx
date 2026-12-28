import { SettingsRows } from "@/features/workspaces/settings/SettingsRows"

import { useUpgradeGroups } from "./use-upgrade-groups"
import { WorkspaceUpgrades } from "./WorkspaceUpgrades"

/**
 * Story-only: the Upgrades row of Workspace settings, open, in the frame of
 * the rows. It reads the upgrades as the settings page does.
 */
export function OpenUpgradesRow(props: {
  orgSlug: string
  workspaceSlug: string
  onFixWithAgent?: (prompt: string) => void
}) {
  const upgrades = useUpgradeGroups(props.orgSlug, props.workspaceSlug)
  return (
    <SettingsRows defaultExpandedKeys={["upgrades"]}>
      <WorkspaceUpgrades
        {...props}
        upgrades={upgrades}
        accessBack={new Set()}
        waiting={new Set()}
      />
    </SettingsRows>
  )
}
