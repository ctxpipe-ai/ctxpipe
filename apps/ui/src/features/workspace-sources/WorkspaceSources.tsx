import {
  IconAlertTriangle,
  IconCursorText,
  IconExternalLink,
  IconPencil,
  IconPlus,
  IconTrash,
} from "@tabler/icons-react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  SOURCE_PROVIDERS,
  SOURCE_SCOPES,
  type SourceProvider,
  type SourceStatus,
} from "backend/domain/workspace-sources/sources-file"
import { type ComponentType, type ReactNode, useMemo, useState } from "react"
import { Link } from "react-aria-components"
import { toast } from "sonner"

import { AlertDialog } from "@/components/ui/AlertDialog"
import { Button } from "@/components/ui/Button"
import { EmptyState } from "@/components/ui/EmptyState"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { Link as TextLink } from "@/components/ui/Link"
import { Modal } from "@/components/ui/Modal"
import {
  Skeleton,
  SkeletonCapLine,
  SkeletonText,
  useSkeletonHold,
} from "@/components/ui/Skeleton"
import { orgConnectionsOptions } from "@/features/connectors/queries/org-connections"
import {
  formatUpgradeCopy,
  workspaceNeedsFormatUpgrade,
} from "@/features/workspace-upgrades/format-gate"
import { FormatUpgradeNotice } from "@/features/workspace-upgrades/FormatUpgradeNotice"
import { workspaceUpgradesOptions } from "@/features/workspace-upgrades/queries"
import type { WorkspaceLinkedRepository } from "@/features/workspaces/types"
import { focusVisibleClassName } from "@/lib/focus-styles"
import { cn } from "@/lib/utils"

import {
  GithubSourceRepositories,
  repositoryNeedsAttention,
  repositoryRows,
  WorkspaceAddRepositoriesDialog,
} from "./GithubSourceRepositories"
import {
  deleteWorkspaceSource,
  type PendingSourceChange,
  sourceChangeMessage,
  type WorkspaceSource,
  workspaceSourceKeys,
  workspaceSourcesOptions,
} from "./queries"
import { RenameSourceDialog } from "./RenameSourceDialog"
import {
  SOURCE_PROVIDER_UI,
  scrollToLinkedSource,
  sourceAnchorId,
  sourceProviderLabel,
} from "./source-provider-ui"
import {
  sourceGroupHeadClassName,
  sourceRowActionsClassName,
  sourceRowClassName,
  sourceRowMetaClassName,
  sourceRowNoteClassName,
  sourceRowSeparatorClassName,
  sourceRowStatusClassName,
  sourceRowsClassName,
  sourceTableHeadClassName,
} from "./source-table"
import {
  CompactSourceRow,
  SourceAccordionGroup,
  SourceGroupAddButton,
  type SourceLiveStatus,
  type SourceLiveStatusLookup,
} from "./SourceActivityRows"
import {
  SourceEditorDialog,
  type SourceEditorTarget,
} from "./SourceEditorDialog"
import { SourcePlanNotice } from "./SourcePlanNotice"

// The same dot + word shape as `ConnectorHealthIndicator` on the Connectors page.
const statusBase = "inline-flex shrink-0 items-center gap-1.5 font-mono text-xs"

const STATUS_TAG: Record<
  SourceStatus,
  { label: string; className: string; dotClassName: string }
> = {
  ok: {
    label: "OK",
    className: `${statusBase} text-emerald-400`,
    dotClassName: "size-1.5 rounded-full bg-emerald-400",
  },
  invalid: {
    label: "Not valid",
    className: `${statusBase} text-red-400`,
    dotClassName: "size-1.5 rounded-full bg-red-400",
  },
  connection_missing: {
    label: "Connection missing",
    className: `${statusBase} text-amber-400`,
    dotClassName: "size-1.5 rounded-full bg-amber-400",
  },
  out_of_access: {
    label: "Out of access",
    className: `${statusBase} text-amber-400`,
    dotClassName: "size-1.5 rounded-full bg-amber-400",
  },
  over_limit: {
    label: "Over the limit",
    className: `${statusBase} text-amber-400`,
    dotClassName: "size-1.5 rounded-full bg-amber-400",
  },
}

function plural(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`
}

/**
 * The summary line under the heading, for example
 * "3 sources from 2 connectors · 1 needs attention".
 */
function connectorsSummary(
  items: WorkspaceSource[],
  pendingChanges: PendingSourceChange[],
  linkedRepositoryCount: number,
) {
  const connectors = new Set(
    items.flatMap((item) =>
      item.connectionId && item.connectionName ? [item.connectionId] : [],
    ),
  ).size
  const attention = items.filter((item) => item.status !== "ok").length
  return [
    items.length > 0
      ? `${plural(items.length, "source")} from ${plural(connectors, "connector")}`
      : linkedRepositoryCount > 0
        ? `${linkedRepositoryCount} linked ${linkedRepositoryCount === 1 ? "repository" : "repositories"}`
        : "No sources yet",
    attention > 0
      ? `${attention} ${attention === 1 ? "needs" : "need"} attention`
      : null,
    pendingChanges.length > 0
      ? `${plural(pendingChanges.length, "change")} awaiting merge`
      : null,
  ]
    .filter(Boolean)
    .join(" · ")
}

/**
 * True when the GitHub group has no repository and no pending add, and the
 * user can add: the group then shows one primary "Add repositories" button.
 * `enabled: false` reads only what a parent has loaded.
 */
export function useGithubEmptyAction(props: {
  orgSlug: string
  workspaceSlug: string
  linkedRepositories: WorkspaceLinkedRepository[] | undefined
  enabled?: boolean
}): boolean {
  const { orgSlug, workspaceSlug, linkedRepositories, enabled = true } = props
  const { data } = useQuery({
    ...workspaceSourcesOptions(orgSlug, workspaceSlug),
    enabled,
  })
  const connectionsQuery = useQuery({
    ...orgConnectionsOptions(orgSlug),
    enabled,
  })
  if (!data) return false
  const sources = data.items.filter((item) => item.provider === "github")
  return (
    data.canEdit &&
    (connectionsQuery.data ?? []).some(
      (connection) => connection.type === SOURCE_SCOPES.github.connectionType,
    ) &&
    repositoryRows(linkedRepositories ?? [], sources).length === 0 &&
    !data.pendingChanges.some(
      (change) =>
        change.provider === "github" &&
        change.action === "add" &&
        !sources.some((item) => item.path === change.path),
    )
  )
}

/**
 * Tells that a source change (add, remove or rename) waits for its pull
 * request to merge, and opens that pull request on GitHub. Put it on the row of
 * a source that has a pending change.
 */
export function AwaitingMergeLink(props: { change: PendingSourceChange }) {
  const { change } = props
  const label =
    change.action === "remove"
      ? "Removal awaiting merge"
      : change.action === "rename"
        ? "Rename awaiting merge"
        : "Awaiting merge"
  return (
    <TextLink
      href={change.pullRequestUrl}
      target="_blank"
      rel="noreferrer"
      aria-label={`${label}. Opens the pull request on GitHub in a new tab.`}
      className="mt-0.5 inline-flex items-center gap-1 text-xs"
    >
      {label}
      <IconExternalLink className="size-3 shrink-0" aria-hidden />
    </TextLink>
  )
}

/**
 * The reasons that two or more sources of one group share. The group header
 * shows each of them once, so the rows do not repeat them.
 */
function sharedStatusDetails(sources: WorkspaceSource[]) {
  const counts = new Map<string, number>()
  for (const source of sources) {
    if (source.status === "ok" || !source.statusDetail) continue
    counts.set(source.statusDetail, (counts.get(source.statusDetail) ?? 0) + 1)
  }
  return [...counts].filter(([, count]) => count > 1)
}

function SharedStatusDetails(props: { details: [string, number][] }) {
  return props.details.map(([detail, count]) => (
    <p key={detail} className="text-xs text-amber-200/80">
      <span>{detail}</span>{" "}
      <span className="text-amber-200/60">· {plural(count, "source")}</span>
    </p>
  ))
}

function SourceRow(props: {
  source: WorkspaceSource
  pending: PendingSourceChange | undefined
  /** False when the group header shows the status detail. */
  showDetail: boolean
  onEdit: (() => void) | null
  onRename: (() => void) | null
  onRemove: (() => void) | null
  /** The compact row of the live list, on its columns; else the table row. */
  compact: boolean
  /** The live work of the source, in the compact row. */
  live: SourceLiveStatus | null
}) {
  const { source, pending, showDetail, onEdit, onRename, onRemove } = props
  const tag = STATUS_TAG[source.status]
  const actions = (
    <>
      {onEdit ? (
        <Button
          variant="quiet"
          size="sm"
          aria-label={`Edit ${source.path}`}
          onPress={onEdit}
        >
          <IconPencil className="text-muted-foreground" aria-hidden />
        </Button>
      ) : null}
      {onRename ? (
        <Button
          variant="quiet"
          size="sm"
          aria-label={`Rename ${source.path}`}
          onPress={onRename}
        >
          <IconCursorText className="text-muted-foreground" aria-hidden />
        </Button>
      ) : null}
      {onRemove ? (
        <Button
          variant="quiet"
          size="sm"
          aria-label={`Remove ${source.path}`}
          onPress={onRemove}
        >
          <IconTrash className="text-muted-foreground" aria-hidden />
        </Button>
      ) : null}
    </>
  )
  const hasNote =
    (showDetail && source.statusDetail) ||
    pending ||
    source.description ||
    !source.removable
  const note = hasNote ? (
    <>
      {source.description ? (
        <p
          className="truncate text-muted-foreground"
          title={source.description}
        >
          {source.description}
        </p>
      ) : null}
      {source.removable ? null : (
        <p className="text-muted-foreground">
          This row is not a source file. Edit the file that defines it.
        </p>
      )}
      {showDetail && source.statusDetail ? (
        <p
          className={
            source.status === "ok"
              ? "text-muted-foreground"
              : "text-amber-200/80"
          }
        >
          {source.statusDetail}
        </p>
      ) : null}
      {pending ? <AwaitingMergeLink change={pending} /> : null}
    </>
  ) : null

  if (props.compact)
    return (
      <CompactSourceRow
        name={source.scopeSummary}
        title={source.scopeSummary}
        subtitle={source.path}
        state={{
          label: source.status === "ok" ? "Connected" : tag.label,
          tone:
            source.status === "ok"
              ? "ok"
              : source.status === "invalid"
                ? "error"
                : "attention",
        }}
        live={props.live}
        actions={[
          ...(onEdit ? [{ id: "edit", label: "Edit", onAction: onEdit }] : []),
          ...(onRename
            ? [{ id: "rename", label: "Rename", onAction: onRename }]
            : []),
          ...(onRemove
            ? [{ id: "remove", label: "Remove", onAction: onRemove }]
            : []),
        ]}
        note={note}
      />
    )

  return (
    <li className={sourceRowClassName}>
      <p className="truncate text-sm text-foreground">{source.scopeSummary}</p>
      <p className={sourceRowMetaClassName}>
        <span className="truncate">
          {source.connectionName ?? "No connection"}
        </span>
        <span aria-hidden className={sourceRowSeparatorClassName}>
          ·
        </span>
        <code className="truncate font-mono">{source.path}</code>
      </p>
      <span className={cn(sourceRowStatusClassName, tag.className)}>
        <span className={tag.dotClassName} aria-hidden />
        {tag.label}
      </span>
      <div className={sourceRowActionsClassName}>{actions}</div>
      {note ? <div className={sourceRowNoteClassName}>{note}</div> : null}
    </li>
  )
}

function PendingAddRow(props: {
  change: PendingSourceChange
  /** The compact row, on the columns of the live list. */
  compact?: boolean
}) {
  if (props.compact)
    return (
      <CompactSourceRow
        name="New source"
        title="New source"
        subtitle={props.change.path}
        state={{ label: "Awaiting merge", tone: "attention" }}
        live={null}
        actions={[]}
        note={
          <TextLink
            href={props.change.pullRequestUrl}
            target="_blank"
            rel="noreferrer"
            aria-label="Open the pull request. It opens on GitHub in a new tab."
            className="inline-flex items-center gap-1 text-xs"
          >
            Open the pull request
            <IconExternalLink className="size-3 shrink-0" aria-hidden />
          </TextLink>
        }
      />
    )
  return (
    <li className={sourceRowClassName}>
      <p className="truncate text-sm text-foreground">New source</p>
      <p className={sourceRowMetaClassName}>
        <span className="hidden @3xl:block" />
        <code className="truncate font-mono">{props.change.path}</code>
      </p>
      <div className={cn(sourceRowNoteClassName, "mt-0")}>
        <AwaitingMergeLink change={props.change} />
      </div>
    </li>
  )
}

/**
 * The GitHub section lists repositories, not source entries. These notes
 * keep what a source row shows otherwise: a pending pull request and a
 * status that is not ok.
 */
function GithubSourceNotes(props: {
  sources: WorkspaceSource[]
  pendingAdds: PendingSourceChange[]
  pendingOf: (path: string) => PendingSourceChange | undefined
  compact?: boolean
}) {
  const { sources, pendingAdds, pendingOf } = props
  const notes = sources.filter(
    (source) =>
      pendingOf(source.path) || (source.status !== "ok" && source.statusDetail),
  )
  if (notes.length === 0 && pendingAdds.length === 0) return null
  return (
    <ul className={sourceRowsClassName}>
      {notes.map((source) => {
        const pending = pendingOf(source.path)
        return (
          <li key={source.path} className="px-3 py-2">
            <p className="truncate text-xs text-muted-foreground">
              {source.connectionName ?? "No connection"} ·{" "}
              <code className="font-mono">{source.path}</code>
            </p>
            {source.status !== "ok" && source.statusDetail ? (
              <p className="mt-0.5 text-xs text-amber-200/80">
                {source.statusDetail}
              </p>
            ) : null}
            {pending ? <AwaitingMergeLink change={pending} /> : null}
          </li>
        )
      })}
      {pendingAdds.map((change) => (
        <PendingAddRow
          key={change.path}
          change={change}
          compact={props.compact ?? false}
        />
      ))}
    </ul>
  )
}

/**
 * One provider group of the sources table: a header row (an icon tile, a
 * name with a muted meta line, shared notes, and an optional action), then
 * the rows of the group.
 */
function ConnectorGroup(props: {
  id?: string
  Icon: ComponentType<{ className?: string }>
  title: string
  meta: string
  note?: ReactNode
  action?: ReactNode
  children?: ReactNode
}) {
  const { id, Icon, title, meta, note, action, children } = props
  return (
    <div
      id={id}
      ref={id ? scrollIntoViewWhenHashMatches : undefined}
      className="scroll-mt-4"
    >
      <div className={sourceGroupHeadClassName}>
        <span
          className="ctx-node size-8 shrink-0 rounded-md text-foreground"
          aria-hidden
        >
          <Icon className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm text-foreground">{title}</h3>
          <p className="truncate text-xs text-muted-foreground">{meta}</p>
          {note}
        </div>
        {action}
      </div>
      {children}
    </div>
  )
}

/** Scroll to the provider section that the URL hash names. */
function scrollIntoViewWhenHashMatches(element: HTMLElement | null) {
  scrollToLinkedSource(element)
}

function SourcesSkeleton() {
  return (
    <div
      className="mt-related flex flex-col divide-y divide-white/[0.06] overflow-hidden rounded-md border border-white/[0.06]"
      aria-busy
    >
      <span className="sr-only">Loading sources</span>
      {[0, 1].map((group) => (
        <div key={group}>
          <div className={sourceGroupHeadClassName}>
            <Skeleton className="size-8 shrink-0 rounded-md" />
            <div className="min-w-0 flex-1">
              <SkeletonText className="text-sm" boneClassName="h-3.5 w-24" />
              <SkeletonText className="text-xs" boneClassName="w-16" />
            </div>
          </div>
          <div className="border-t border-white/[0.06] px-3 py-2">
            <SkeletonText className="text-sm" boneClassName="h-3.5 w-40" />
            <SkeletonText className="text-xs" boneClassName="w-28" />
          </div>
        </div>
      ))}
    </div>
  )
}

/**
 * The "Sources" section of the Workspace settings pane: the entries of
 * `sources/` (one file for each source), grouped by provider. Each provider group has the
 * anchor `source-<provider>`.
 */
export function WorkspaceSources(props: {
  orgSlug: string
  workspaceSlug: string
  /** The repositories linked to the Workspace, for the GitHub section. */
  linkedRepositories?: WorkspaceLinkedRepository[]
  /**
   * The live work of each source. Workspace settings sets it: the list is
   * compact, and each row shows its live work. Without it (the create form,
   * the setup guide), the list is a table.
   */
  liveStatus?: SourceLiveStatusLookup
}) {
  const { orgSlug, workspaceSlug, linkedRepositories, liveStatus } = props
  const queryClient = useQueryClient()
  const sourcesQuery = useQuery(workspaceSourcesOptions(orgSlug, workspaceSlug))
  // The sources of a Workspace below the newest format move with the format
  // upgrade (CTX-934): Sources then says so and offers no Add (CTX-935).
  const upgradesQuery = useQuery(
    workspaceUpgradesOptions(orgSlug, workspaceSlug),
  )
  const needsUpgrade = upgradesQuery.data
    ? workspaceNeedsFormatUpgrade(upgradesQuery.data)
    : false
  // Without the answer of the upgrades read, the page cannot tell whether the
  // Workspace may take a source: it fails like a failed sources read.
  const loadFailed = sourcesQuery.isError || upgradesQuery.isError
  const loading = useSkeletonHold(
    sourcesQuery.isPending || upgradesQuery.isPending,
  )
  const connectionsQuery = useQuery(orgConnectionsOptions(orgSlug))
  const [editor, setEditor] = useState<SourceEditorTarget | null>(null)
  const [renaming, setRenaming] = useState<WorkspaceSource | null>(null)
  const [removing, setRemoving] = useState<WorkspaceSource | null>(null)
  const [githubAddOpen, setGithubAddOpen] = useState(false)

  const removeMutation = useMutation({
    mutationFn: (path: string) =>
      deleteWorkspaceSource(orgSlug, workspaceSlug, path),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: workspaceSourceKeys.list(orgSlug, workspaceSlug),
      })
      toast.success(sourceChangeMessage())
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const connectionsOf = (provider: SourceProvider) =>
    (connectionsQuery.data ?? [])
      .filter(
        (connection) =>
          connection.type === SOURCE_SCOPES[provider].connectionType,
      )
      .map(({ id, displayName }) => ({ id, displayName }))

  // A GitHub group with nothing in it gets one primary add button in its
  // body, in place of the quiet one in the header.
  const githubEmptyAction =
    useGithubEmptyAction({
      orgSlug,
      workspaceSlug,
      linkedRepositories,
    }) && !needsUpgrade
  const data = sourcesQuery.data
  const canEdit = (data?.canEdit ?? false) && !needsUpgrade && !loadFailed
  const items = data?.items ?? []
  const githubRepositories = useMemo(
    () =>
      repositoryRows(
        linkedRepositories ?? [],
        (data?.items ?? []).filter((item) => item.provider === "github"),
      ),
    [linkedRepositories, data?.items],
  )
  const pendingChanges = data?.pendingChanges ?? []
  const pendingOf = (path: string) =>
    pendingChanges.find((change) => change.path === path)
  const unknownProvider = items.filter((item) => item.provider == null)
  const groups = SOURCE_PROVIDERS.filter(
    (provider) =>
      items.some((item) => item.provider === provider) ||
      pendingChanges.some((change) => change.provider === provider) ||
      connectionsOf(provider).length > 0 ||
      (provider === "github" && (linkedRepositories?.length ?? 0) > 0),
  )
  // Before the format upgrade, a connected tool alone is not a row: nothing
  // is listed, so the notice stands in place of the empty provider groups.
  const isEmpty = needsUpgrade
    ? items.length === 0 &&
      pendingChanges.length === 0 &&
      githubRepositories.length === 0 &&
      !data?.fileError
    : groups.length === 0 && unknownProvider.length === 0 && !data?.fileError

  const upgradeNotice = (
    <div className="mt-related">
      {liveStatus ? (
        // The list at the top of Workspace settings has the upgrade.
        <p className="max-w-prose type-body text-muted-foreground">
          {formatUpgradeCopy("sources").body}
        </p>
      ) : (
        <FormatUpgradeNotice
          orgSlug={orgSlug}
          workspaceSlug={workspaceSlug}
          context="sources"
          items={upgradesQuery.data?.items ?? []}
        />
      )}
    </div>
  )

  return (
    // The section is the container of the table columns (`source-table.ts`).
    <section
      className="@container"
      aria-labelledby={liveStatus ? undefined : "workspace-sources"}
    >
      {/* The live list is in the Sources card, which names it. Elsewhere,
          this heading names the section for a screen reader. */}
      {liveStatus ? null : (
        <h2 id="workspace-sources" className="sr-only">
          Sources
        </h2>
      )}
      {liveStatus && data && !isEmpty && !loadFailed ? (
        // The live list: one quiet line in place of the two-line head.
        <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
          <p className="min-w-0 type-meta text-muted-foreground">
            {connectorsSummary(
              items,
              pendingChanges,
              linkedRepositories?.length ?? 0,
            )}{" "}
            · one file each in{" "}
            <code className="font-mono">{data.path ?? "sources"}/</code>
          </p>
          {needsUpgrade ? null : (
            <Link
              href={`/${orgSlug}/connectors`}
              className={cn(
                "shrink-0 rounded-md type-meta text-teal-400 underline-offset-4 transition-colors hover:text-teal-300 hover:underline",
                focusVisibleClassName,
              )}
            >
              Add connection
            </Link>
          )}
        </div>
      ) : (
        <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
          <div className="flex min-w-0 flex-col gap-pair">
            {loading ? (
              // A bone in a trimmed line: the box of the summary line.
              <SkeletonCapLine className="type-label" boneClassName="w-48" />
            ) : data && !isEmpty && !loadFailed ? (
              <p className="type-label text-foreground">
                {connectorsSummary(
                  items,
                  pendingChanges,
                  linkedRepositories?.length ?? 0,
                )}
              </p>
            ) : null}
            {data && isEmpty ? null : (
              <p className="type-meta text-muted-foreground">
                Saved as one file for each source in{" "}
                <code className="font-mono">{data?.path ?? "sources"}/</code>
              </p>
            )}
          </div>
          {data && !isEmpty && !loadFailed && !needsUpgrade ? (
            <Link
              href={`/${orgSlug}/connectors`}
              className={cn(
                "shrink-0 rounded-md type-body text-teal-400 underline-offset-4 transition-colors hover:text-teal-300 hover:underline",
                focusVisibleClassName,
              )}
            >
              Add another connection
            </Link>
          ) : null}
        </div>
      )}

      {loading ? (
        <SourcesSkeleton />
      ) : loadFailed ? (
        <div className="mt-related">
          {/* The icon and the text, with Retry below the text: on a wide
              card, Retry at the far edge is away from the error that it
              fixes. The Sources card (or the form around it) is the frame,
              so the alert has none. */}
          <InlineAlert
            variant="error"
            framed={false}
            actions={
              <Button
                variant="secondary"
                onPress={() => {
                  if (sourcesQuery.isError) void sourcesQuery.refetch()
                  if (upgradesQuery.isError) void upgradesQuery.refetch()
                }}
              >
                Retry
              </Button>
            }
          >
            Could not load the sources of this Workspace.
          </InlineAlert>
        </div>
      ) : needsUpgrade && isEmpty ? (
        upgradeNotice
      ) : isEmpty ? (
        <EmptyState
          align="start"
          size="step"
          title="No sources yet"
          description="Connect a tool under Connectors, then add it to this Workspace."
          actions={
            <Button variant="primary" href={`/${orgSlug}/connectors`}>
              Add connection
            </Button>
          }
        />
      ) : (
        <>
          {needsUpgrade ? upgradeNotice : null}
          {data?.fileError ? (
            <div className="mt-related">
              <InlineAlert
                variant="error"
                title="The legacy sources file is not valid"
              >
                {data.fileError}
              </InlineAlert>
            </div>
          ) : null}
          {/* In Workspace settings, the list at the top of the page has it. */}
          {data?.plan && !liveStatus ? (
            <SourcePlanNotice
              orgSlug={orgSlug}
              plan={data.plan}
              overLimitCount={
                items.filter((item) => item.status === "over_limit").length
              }
            />
          ) : null}
          <div className="mt-related overflow-hidden rounded-md border border-white/[0.06]">
            {liveStatus ? null : (
              <div aria-hidden className={sourceTableHeadClassName}>
                <span>Source</span>
                <span>Connection</span>
                <span>File</span>
                <span>Status</span>
              </div>
            )}
            <div className="flex flex-col divide-y divide-white/[0.06]">
              {unknownProvider.length > 0 ? (
                <ConnectorGroup
                  Icon={IconAlertTriangle}
                  title="Files not valid"
                  meta={
                    unknownProvider.length === 1
                      ? "1 file"
                      : `${unknownProvider.length} files`
                  }
                >
                  <ul className={sourceRowsClassName}>
                    {unknownProvider.map((source) => (
                      <SourceRow
                        key={source.path}
                        source={source}
                        pending={pendingOf(source.path)}
                        showDetail
                        compact={liveStatus !== undefined}
                        live={null}
                        onEdit={null}
                        onRename={null}
                        onRemove={
                          canEdit && source.removable
                            ? () => setRemoving(source)
                            : null
                        }
                      />
                    ))}
                  </ul>
                </ConnectorGroup>
              ) : null}
              {groups.map((provider) => {
                const { Icon } = SOURCE_PROVIDER_UI[provider]
                const label = sourceProviderLabel(provider)
                const sources = items.filter(
                  (item) => item.provider === provider,
                )
                const pendingAdds = pendingChanges.filter(
                  (change) =>
                    change.provider === provider &&
                    change.action === "add" &&
                    !sources.some((item) => item.path === change.path),
                )
                // The GitHub group counts repositories, not source entries.
                const repositories =
                  provider === "github" ? githubRepositories : null
                const attention = repositories
                  ? repositories.filter(repositoryNeedsAttention).length
                  : sources.filter((item) => item.status !== "ok").length
                const connected = connectionsOf(provider).length > 0
                const live = liveStatus?.provider(label) ?? null
                const meta =
                  [
                    repositories
                      ? repositories.length > 0
                        ? `${repositories.length} ${repositories.length === 1 ? "repository" : "repositories"}`
                        : null
                      : sources.length > 0
                        ? plural(sources.length, "source")
                        : null,
                    attention > 0
                      ? `${attention} ${attention === 1 ? "needs" : "need"} attention`
                      : null,
                    pendingAdds.length > 0
                      ? `${pendingAdds.length} awaiting merge`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" · ") || `No ${label} sources yet`
                // The GitHub rows are repositories; its notes keep each detail.
                const shared = repositories ? [] : sharedStatusDetails(sources)
                // An empty GitHub group shows its add button in its body.
                const add =
                  !connected || !canEdit
                    ? null
                    : provider === "github"
                      ? githubEmptyAction
                        ? null
                        : {
                            label: "Add repositories",
                            text: "Add repositories",
                            onPress: () => setGithubAddOpen(true),
                          }
                      : {
                          label: `Add ${label} source`,
                          text: "Add",
                          onPress: () => setEditor({ kind: "add", provider }),
                        }
                // The live list has an icon in its action column.
                const action = !add ? null : liveStatus ? (
                  <SourceGroupAddButton
                    label={add.label}
                    onPress={add.onPress}
                  />
                ) : (
                  <Button
                    variant="quiet"
                    edge="end"
                    aria-label={add.label}
                    onPress={add.onPress}
                  >
                    <IconPlus aria-hidden />
                    {/* An element, so that the end edge (flush-e) sees the
                        label, not the icon, as the last child. */}
                    <span>{add.text}</span>
                  </Button>
                )
                const body =
                  provider === "github" ? (
                    <>
                      <GithubSourceRepositories
                        orgSlug={orgSlug}
                        workspaceSlug={workspaceSlug}
                        rows={githubRepositories}
                        canEdit={canEdit}
                        showEmptyAction={githubEmptyAction}
                        onAdd={() => setGithubAddOpen(true)}
                        {...(liveStatus
                          ? { liveStatus: liveStatus.repository }
                          : {})}
                      />
                      <GithubSourceNotes
                        // The plan notice and the tag of the row explain it.
                        sources={sources.map((source) =>
                          source.status === "over_limit"
                            ? { ...source, statusDetail: null }
                            : source,
                        )}
                        pendingAdds={pendingAdds}
                        pendingOf={pendingOf}
                        compact={liveStatus !== undefined}
                      />
                    </>
                  ) : sources.length === 0 &&
                    pendingAdds.length === 0 ? null : (
                    <ul className={sourceRowsClassName}>
                      {sources.map((source) => (
                        <SourceRow
                          key={source.path}
                          source={source}
                          pending={pendingOf(source.path)}
                          compact={liveStatus !== undefined}
                          live={live}
                          showDetail={
                            !shared.some(
                              ([detail]) => detail === source.statusDetail,
                            )
                          }
                          onEdit={
                            // A plain git source has no connection to edit.
                            canEdit &&
                            source.removable &&
                            SOURCE_SCOPES[provider].connectionType !== null
                              ? () =>
                                  setEditor({
                                    kind: "edit",
                                    provider,
                                    source,
                                  })
                              : null
                          }
                          onRename={
                            canEdit && source.removable
                              ? () => setRenaming(source)
                              : null
                          }
                          onRemove={
                            canEdit && source.removable
                              ? () => setRemoving(source)
                              : null
                          }
                        />
                      ))}
                      {pendingAdds.map((change) => (
                        <PendingAddRow
                          key={change.path}
                          change={change}
                          compact={liveStatus !== undefined}
                        />
                      ))}
                    </ul>
                  )
                if (liveStatus) {
                  // The live list: the connector as an accordion. The
                  // header holds what the rows share; the rows hold the rest.
                  const working = repositories
                    ? repositories.filter((row) =>
                        liveStatus.repository(row.title),
                      ).length
                    : live
                      ? sources.length
                      : 0
                  const connections = [
                    ...new Set(
                      sources.flatMap((item) =>
                        item.connectionName ? [item.connectionName] : [],
                      ),
                    ),
                  ]
                  const count = repositories
                    ? `${repositories.length} ${repositories.length === 1 ? "repository" : "repositories"}`
                    : plural(sources.length, "source")
                  return (
                    <SourceAccordionGroup
                      key={provider}
                      id={sourceAnchorId(provider)}
                      Icon={Icon}
                      title={label}
                      meta={[
                        connections.join(", ") || null,
                        (repositories?.length ?? sources.length) > 0
                          ? count
                          : `No ${label} sources yet`,
                        pendingAdds.length > 0
                          ? `${pendingAdds.length} awaiting merge`
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                      summary={
                        attention > 0
                          ? {
                              label: `${attention} ${attention === 1 ? "needs" : "need"} attention`,
                              tone: "attention",
                            }
                          : working > 0
                            ? { label: `${working} working`, tone: "working" }
                            : null
                      }
                      wantsOpen={
                        working > 0 ||
                        attention > 0 ||
                        pendingAdds.length > 0 ||
                        (repositories?.length ?? sources.length) === 0
                      }
                      note={<SharedStatusDetails details={shared} />}
                      action={action}
                    >
                      {body}
                    </SourceAccordionGroup>
                  )
                }
                return (
                  <ConnectorGroup
                    key={provider}
                    id={sourceAnchorId(provider)}
                    Icon={Icon}
                    title={label}
                    meta={meta}
                    note={<SharedStatusDetails details={shared} />}
                    action={action}
                  >
                    {body}
                  </ConnectorGroup>
                )
              })}
            </div>
          </div>
        </>
      )}

      <WorkspaceAddRepositoriesDialog
        orgSlug={orgSlug}
        workspaceSlug={workspaceSlug}
        isOpen={githubAddOpen}
        onOpenChange={setGithubAddOpen}
      />
      {editor ? (
        <SourceEditorDialog
          orgSlug={orgSlug}
          workspaceSlug={workspaceSlug}
          connections={connectionsOf(editor.provider)}
          target={editor}
          onClose={() => setEditor(null)}
        />
      ) : null}
      {renaming ? (
        <RenameSourceDialog
          orgSlug={orgSlug}
          workspaceSlug={workspaceSlug}
          path={renaming.path}
          onClose={() => setRenaming(null)}
        />
      ) : null}
      <Modal
        isOpen={removing != null}
        onOpenChange={(open) => {
          if (!open) setRemoving(null)
        }}
        isDismissable
      >
        <AlertDialog
          variant="destructive"
          title={`Remove ${removing?.path ?? "source"}?`}
          actionLabel="Open a pull request"
          onAction={() => {
            if (removing) removeMutation.mutate(removing.path)
          }}
        >
          The change deletes the source file. After it lands, the sync deletes
          the files that the source wrote. Git history keeps them.
        </AlertDialog>
      </Modal>
    </section>
  )
}
