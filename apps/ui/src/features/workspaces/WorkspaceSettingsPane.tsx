import { IconCircleCheck } from "@tabler/icons-react"
import { useLocation } from "@tanstack/react-router"
import { type ComponentProps, useEffect, useState } from "react"
import { flushSync } from "react-dom"

import { SkeletonCapLine, useSkeletonHold } from "@/components/ui/Skeleton"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { SOURCE_ANCHOR_PREFIX } from "@/features/workspace-sources/source-provider-ui"
import { WORKSPACE_UPGRADES_HASH } from "@/features/workspace-upgrades/queries"
import { WorkspaceUpgrades } from "@/features/workspace-upgrades/WorkspaceUpgrades"

import { ContextRepositoryDialog } from "./settings/ContextRepositoryDialog"
import { DangerRow } from "./settings/DangerRow"
import { GeneralRow } from "./settings/GeneralRow"
import { GraphRow } from "./settings/GraphRow"
import { NeedsYou } from "./settings/NeedsYou"
import { RepositoryRow } from "./settings/RepositoryRow"
import {
  jumpToSettingsRow,
  type SettingsPart,
  SettingsRows,
} from "./settings/SettingsRows"
import { SourcesRow, useWorkspaceActivity } from "./settings/SourcesRow"
import { useWorkspaceNeeds } from "./settings/use-workspace-needs"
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
  const [openParts, setOpenParts] = useState<
    NonNullable<ComponentProps<typeof SettingsRows>["expandedKeys"]>
  >([])
  const open = (part: SettingsPart) =>
    setOpenParts((parts) => new Set([...parts, part]))
  // A link to a part opens its row. The server does not get the hash, so this
  // reads it after the first render.
  useEffect(() => {
    const part =
      hash === WORKSPACE_UPGRADES_HASH
        ? "upgrades"
        : hash.startsWith(SOURCE_ANCHOR_PREFIX)
          ? "sources"
          : null
    if (part) open(part)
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
              ) : needs.needs.length ? null : needs.checking ? (
                // The work can still find a problem: no good news yet.
                <p className="type-body">{needs.checking}</p>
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
              flushSync(() => open(part))
              jumpToSettingsRow(part)
            }}
            onSelectRepository={() => setRepositoryOpen(true)}
            onFixWithAgent={onFixWithAgent}
          />
        ) : null}

        <SettingsRows expandedKeys={openParts} onExpandedChange={setOpenParts}>
          <WorkspaceUpgrades
            orgSlug={orgSlug}
            workspaceSlug={workspace.slug}
            upgrades={needs.upgrades}
            accessBack={needs.accessBack}
            waiting={needs.waiting}
            {...(onFixWithAgent ? { onFixWithAgent } : {})}
          />
          <SourcesRow
            orgSlug={orgSlug}
            workspace={workspace}
            activity={activity}
          />
          <GraphRow
            workspace={workspace}
            hydrate={activity.hydrate}
            onOpenFile={props.onOpenFile}
            onFixWithAgent={onFixWithAgent}
          />
          <RepositoryRow
            orgSlug={orgSlug}
            workspace={workspace}
            onChangeRepository={() => setRepositoryOpen(true)}
          />
          <GeneralRow orgSlug={orgSlug} workspace={workspace} />
          <DangerRow orgSlug={orgSlug} workspace={workspace} />
        </SettingsRows>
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
