import { IconAlertTriangle, IconCircleCheck } from "@tabler/icons-react"
import { useLocation } from "@tanstack/react-router"
import { Link } from "react-aria-components"

import { Skeleton, useSkeletonHold } from "@/components/ui/Skeleton"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { WORKSPACE_UPGRADES_HASH } from "@/features/workspace-upgrades/queries"
import {
  useUpgradesStatus,
  WorkspaceUpgrades,
} from "@/features/workspace-upgrades/WorkspaceUpgrades"
import { focusVisibleClassName } from "@/lib/focus-styles"
import { cn } from "@/lib/utils"

import { DangerCard } from "./settings/DangerCard"
import { GeneralCard } from "./settings/GeneralCard"
import { GraphCard, graphStatus } from "./settings/GraphCard"
import { RepositoryCard, useWriteAccess } from "./settings/RepositoryCard"
import {
  jumpToSettingsCard,
  type SettingsPart,
  settingsPartTitle,
} from "./settings/SettingsCard"
import {
  SourcesCard,
  useSourcesNeedYou,
  useWorkspaceActivity,
} from "./settings/SourcesCard"
import type { WorkspaceDetail } from "./types"

/**
 * Workspace settings: one card for each part of the Workspace. Each card
 * states its state one time, in its body, and holds its own settings and
 * actions. The line at the top names the parts that need the user and the
 * parts at work, with a link to each card.
 */
export function WorkspaceSettingsPane(props: {
  orgSlug: string
  workspace: WorkspaceDetail
  /** Opens a Workspace file in the Files pane. */
  onOpenFile: (path: string) => void
  /** Opens the Workspace chat with this prompt in the composer. */
  onFixWithAgent?: (prompt: string) => void
}) {
  const { orgSlug, workspace } = props
  const hash = useLocation({ select: (location) => location.hash })
  const upgrades = useUpgradesStatus(orgSlug, workspace.slug)
  const summaryLoading = useSkeletonHold(upgrades.loading)
  const activity = useWorkspaceActivity(orgSlug, workspace.slug)
  const sourcesNeedYou = useSourcesNeedYou(orgSlug, workspace)
  const graph = graphStatus(workspace, activity.hydrate)
  const access = useWriteAccess(workspace)

  const needs: SettingsPart[] = [
    ...(upgrades.needsYou ? (["upgrades"] as const) : []),
    ...(sourcesNeedYou ? (["sources"] as const) : []),
    ...(graph.needsYou ? (["graph"] as const) : []),
    ...(access.needsYou ? (["repository"] as const) : []),
  ]
  // A part that needs the user shows one time, in the first line.
  const running: SettingsPart[] = [
    ...(upgrades.working ? (["upgrades"] as const) : []),
    ...(activity.sources.length ? (["sources"] as const) : []),
    ...(graph.working ? (["graph"] as const) : []),
  ].filter((part) => !needs.includes(part))

  return (
    // The pane is a container: the cards take columns when it is wide.
    <div
      data-settings-scroll
      className="@container min-h-0 flex-1 overflow-auto"
    >
      <div className="mx-auto flex max-w-6xl flex-col gap-4 px-6 py-6">
        <header>
          <TitleBlock
            size="page"
            title="Workspace settings"
            description={
              summaryLoading ? (
                // A bone in a trimmed line: the box of one summary line.
                <p>
                  <Skeleton className="inline-block h-3 w-72" />
                </p>
              ) : (
                <SettingsSummary needs={needs} running={running} />
              )
            }
          />
        </header>

        <WorkspaceUpgrades
          orgSlug={orgSlug}
          workspaceSlug={workspace.slug}
          landing={hash === WORKSPACE_UPGRADES_HASH}
          {...(props.onFixWithAgent
            ? { onFixWithAgent: props.onFixWithAgent }
            : {})}
        />
        <SourcesCard
          orgSlug={orgSlug}
          workspace={workspace}
          activity={activity}
          needsYou={sourcesNeedYou}
        />
        <GraphCard
          orgSlug={orgSlug}
          workspace={workspace}
          hydrate={activity.hydrate}
          onOpenFile={props.onOpenFile}
          onFixWithAgent={props.onFixWithAgent}
        />
        <RepositoryCard orgSlug={orgSlug} workspace={workspace} />
        <GeneralCard orgSlug={orgSlug} workspace={workspace} />
        <DangerCard orgSlug={orgSlug} workspace={workspace} />
      </div>
    </div>
  )
}

/** The top line: the parts that need the user, then the parts at work. */
function SettingsSummary(props: {
  needs: SettingsPart[]
  running: SettingsPart[]
}) {
  const { needs, running } = props
  const runningLine = running.length ? (
    <span className="text-muted-foreground">
      {needs.length ? "Running: " : "Nothing needs you. Running: "}
      <PartLinks parts={running} tone="muted" />
    </span>
  ) : null
  if (needs.length === 0 && running.length === 0)
    return (
      <p className="flex items-start gap-2">
        <IconCircleCheck className="cap-icon text-teal-300" aria-hidden />
        <span className="type-body">Everything is up to date.</span>
      </p>
    )
  if (needs.length === 0)
    return (
      <p className="flex items-start gap-2">
        <span aria-hidden className="cap-icon flex items-center justify-center">
          <span className="ctx-status-pulse size-1.5 rounded-full bg-teal-400" />
        </span>
        <span className="type-body">{runningLine}</span>
      </p>
    )
  return (
    <div className="flex flex-col gap-pair">
      <p className="flex items-start gap-2 text-foreground">
        <IconAlertTriangle className="cap-icon text-amber-300" aria-hidden />
        <span className="type-body">
          {needs.length} {needs.length === 1 ? "part needs" : "parts need"} you:{" "}
          <PartLinks parts={needs} tone="attention" />
        </span>
      </p>
      {runningLine ? (
        // The empty icon box puts the line on the text edge of the line above.
        <p className="flex items-start gap-2">
          <span aria-hidden className="cap-icon" />
          <span className="type-meta">{runningLine}</span>
        </p>
      ) : null}
    </div>
  )
}

function PartLinks(props: {
  parts: SettingsPart[]
  tone: "attention" | "muted"
}) {
  return props.parts.map((part, index) => (
    <span key={part}>
      {index > 0 ? (
        <span aria-hidden className="text-muted-foreground">
          {" · "}
        </span>
      ) : null}
      <Link
        onPress={() => jumpToSettingsCard(part)}
        className={cn(
          "cursor-pointer rounded-md underline underline-offset-2",
          props.tone === "attention"
            ? "text-amber-200 decoration-amber-200/40 hover:decoration-amber-200"
            : "text-muted-foreground decoration-muted-foreground/40 hover:text-foreground",
          focusVisibleClassName,
        )}
      >
        {settingsPartTitle[part]}
      </Link>
    </span>
  ))
}
