import { useQueries, useQuery } from "@tanstack/react-query"

import {
  pendingWorkspaceUpgradesOptions,
  type WorkspaceUpgradeItem,
} from "@/features/workspace-upgrades/queries"
import { upgradeCanStart } from "@/features/workspace-upgrades/upgrade-copy"
import { workspaceDetailOptions } from "@/features/workspaces/queries"
import { skippedFileInGit } from "@/features/workspaces/skipped-files"
import type {
  Workspace,
  WorkspaceSkippedFile,
} from "@/features/workspaces/types"
import { upgradeDismissKey, useUserPreferences } from "@/lib/user-preferences"

type HomeNotice = { dismissKey: string; workspace: Workspace } & (
  | { kind: "upgrade"; item: WorkspaceUpgradeItem }
  | { kind: "problem"; skippedFiles: WorkspaceSkippedFile[] }
)

/**
 * The Home notices (CTX-894, CTX-915): the hydrate problems of each
 * Workspace (the skipped files that Workspace settings shows), then the
 * upgrade items that an owner or admin can start. They are split by the
 * browser's dismissed keys. A changed notice has a new key, so it shows
 * again.
 */
export function useHomeNotices(orgSlug: string, workspaces: Workspace[]) {
  const { data } = useQuery(pendingWorkspaceUpgradesOptions(orgSlug))
  // The same read as Workspace settings, so the two show the same files.
  const details = useQueries({
    queries: workspaces.map((workspace) =>
      workspaceDetailOptions(orgSlug, workspace.slug),
    ),
  })
  const [preferences, updatePreferences] = useUserPreferences()
  const problems: HomeNotice[] = workspaces.flatMap((workspace, index) => {
    const skippedFiles = details[index]?.data?.skippedFiles ?? []
    // No step of the user fixes a file that is not in Git, so that file alone
    // makes no notice, as in Workspace settings.
    if (!skippedFiles.some(skippedFileInGit)) return []
    return [
      {
        kind: "problem",
        workspace,
        skippedFiles,
        dismissKey: [
          orgSlug,
          workspace.slug,
          "hydrate-skipped",
          ...skippedFiles.map((file) => `${file.path}:${file.reason}`),
        ].join("/"),
      },
    ]
  })
  const upgrades: HomeNotice[] = workspaces.flatMap((workspace) =>
    (data?.find((entry) => entry.workspaceSlug === workspace.slug)?.items ?? [])
      .filter(upgradeCanStart)
      .map((item) => ({
        kind: "upgrade",
        workspace,
        item,
        dismissKey: upgradeDismissKey({
          orgSlug,
          workspaceSlug: workspace.slug,
          key: item.key,
          status: item.status,
        }),
      })),
  )
  const all = [...problems, ...upgrades]
  const dismissed = all.filter((entry) =>
    preferences.dismissedUpgrades.includes(entry.dismissKey),
  )
  return {
    shown: all.filter((entry) => !dismissed.includes(entry)),
    dismissed,
    updatePreferences,
  }
}
