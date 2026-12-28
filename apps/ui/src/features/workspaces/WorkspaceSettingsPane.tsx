import { IconCircleCheck } from "@tabler/icons-react"
import { useLocation } from "@tanstack/react-router"
import { useEffect, useState } from "react"
import { flushSync } from "react-dom"

import { SkeletonCapLine, useSkeletonHold } from "@/components/ui/Skeleton"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { SOURCE_ANCHOR_PREFIX } from "@/features/workspace-sources/source-provider-ui"
import { WORKSPACE_UPGRADES_HASH } from "@/features/workspace-upgrades/queries"
import { WorkspaceUpgrades } from "@/features/workspace-upgrades/WorkspaceUpgrades"

import { ContextRepositoryDialog } from "./settings/ContextRepositoryDialog"
import { DangerCard } from "./settings/DangerCard"
import { GeneralCard } from "./settings/GeneralCard"
import { GraphCard } from "./settings/GraphCard"
import { NeedsYou, useWorkspaceNeeds } from "./settings/NeedsYou"
import { RepositoryCard } from "./settings/RepositoryCard"
import {
  jumpToSettingsCard,
  type SettingsPart,
  type SettingsRow,
} from "./settings/SettingsCard"
import { SourcesCard, useWorkspaceActivity } from "./settings/SourcesCard"
import type { WorkspaceDetail } from "./types"

/**
 * Workspace settings. At the top is the one list of what the user must do,
 * or a line that says that nothing needs the user. Under it, each part of the
 * Workspace is a closed row with its state in a word. The user opens a row
 * for its settings and its details.
 */
export function WorkspaceSettingsPane(props: {
  orgSlug: string
  workspace: WorkspaceDetail
  /** Opens a Workspace file in the Files pane. */
  onOpenFile: (path: string) => void
  /** Opens the Workspace chat with this prompt in the composer. */
  onFixWithAgent?: (prompt: string) => void
}) {
  const { orgSlug, workspace, onFixWithAgent } = props
  const hash = useLocation({ select: (location) => location.hash })
  const needs = useWorkspaceNeeds(orgSlug, workspace)
  const loading = useSkeletonHold(needs.loading)
  const activity = useWorkspaceActivity(orgSlug, workspace.slug)
  const [repositoryOpen, setRepositoryOpen] = useState(false)
  const [openParts, setOpenParts] = useState<ReadonlySet<SettingsPart>>(
    new Set(),
  )
  const setOpen = (part: SettingsPart, isOpen: boolean) =>
    setOpenParts((parts) => {
      const next = new Set(parts)
      if (isOpen) next.add(part)
      else next.delete(part)
      return next
    })
  const row = (part: SettingsPart): SettingsRow => ({
    isOpen: openParts.has(part),
    onOpenChange: (isOpen) => setOpen(part, isOpen),
  })
  // A link to a part opens its row. The server does not get the hash, so this
  // reads it after the first render.
  useEffect(() => {
    const part =
      hash === WORKSPACE_UPGRADES_HASH
        ? "upgrades"
        : hash.startsWith(SOURCE_ANCHOR_PREFIX)
          ? "sources"
          : null
    if (part) setOpenParts((parts) => new Set([...parts, part]))
  }, [hash])

  return (
    // The pane is a container: the rows take columns when it is wide.
    <div
      data-settings-scroll
      className="@container min-h-0 flex-1 overflow-auto"
    >
      <div className="mx-auto flex max-w-4xl flex-col gap-group px-6 py-6">
        <header>
          <TitleBlock
            size="page"
            title="Workspace settings"
            description={
              loading ? (
                <SkeletonCapLine className="type-body" boneClassName="w-40" />
              ) : needs.needs.length ? null : needs.access.tone ===
                "pending" ? (
                // The check can still find a problem: no good news yet.
                <p className="type-body">Checking write access…</p>
              ) : (
                <p className="flex items-start gap-2">
                  <IconCircleCheck
                    className="cap-icon text-teal-300"
                    aria-hidden
                  />
                  <span className="type-body">Nothing needs you.</span>
                </p>
              )
            }
          />
        </header>

        {!loading && needs.needs.length ? (
          <NeedsYou
            orgSlug={orgSlug}
            workspace={workspace}
            state={needs}
            onShowDetails={(part) => {
              // The row must be open before the page moves to it.
              flushSync(() => setOpen(part, true))
              jumpToSettingsCard(part)
            }}
            onSelectRepository={() => setRepositoryOpen(true)}
            onFixWithAgent={onFixWithAgent}
          />
        ) : null}

        <div className="divide-y divide-white/[0.06] overflow-hidden rounded-md border border-white/[0.08] bg-card">
          <WorkspaceUpgrades
            orgSlug={orgSlug}
            workspaceSlug={workspace.slug}
            row={row("upgrades")}
            {...(onFixWithAgent ? { onFixWithAgent } : {})}
          />
          <SourcesCard
            orgSlug={orgSlug}
            workspace={workspace}
            activity={activity}
            row={row("sources")}
          />
          <GraphCard
            workspace={workspace}
            row={row("graph")}
            hydrate={activity.hydrate}
            onOpenFile={props.onOpenFile}
            onFixWithAgent={onFixWithAgent}
          />
          <RepositoryCard
            orgSlug={orgSlug}
            workspace={workspace}
            row={row("repository")}
            onChangeRepository={() => setRepositoryOpen(true)}
          />
          <GeneralCard
            orgSlug={orgSlug}
            workspace={workspace}
            row={row("general")}
          />
          <DangerCard
            orgSlug={orgSlug}
            workspace={workspace}
            row={row("danger")}
          />
        </div>
      </div>
      <ContextRepositoryDialog
        orgSlug={orgSlug}
        workspace={workspace}
        isOpen={repositoryOpen}
        onOpenChange={setRepositoryOpen}
      />
    </div>
  )
}
