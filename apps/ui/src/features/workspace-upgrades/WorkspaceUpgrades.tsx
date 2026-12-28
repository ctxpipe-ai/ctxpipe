import {
  IconAlertTriangle,
  IconArrowRight,
  IconChevronRight,
  IconGitPullRequest,
  IconInfoCircle,
} from "@tabler/icons-react"
import { useQuery } from "@tanstack/react-query"
import { Fragment, type ReactNode, useState } from "react"
import {
  Button as AriaButton,
  Disclosure as AriaDisclosure,
  DisclosurePanel as AriaDisclosurePanel,
} from "react-aria-components"

import { Button } from "@/components/ui/Button"
import {
  Disclosure,
  DisclosureHeader,
  DisclosurePanel,
} from "@/components/ui/Disclosure"
import { InlineAlert } from "@/components/ui/InlineAlert"
import { Link as TextLink } from "@/components/ui/Link"
import { SkeletonText, useSkeletonHold } from "@/components/ui/Skeleton"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/Tooltip"
import {
  SettingsRow,
  type SettingsState,
} from "@/features/workspaces/settings/SettingsRows"
import { focusVisibleClassName } from "@/lib/focus-styles"
import { useIsOrgAdmin } from "@/lib/org-member-role"
import { cn } from "@/lib/utils"

import { AutomaticUpgradesSwitch } from "./AutomaticUpgradesSwitch"
import {
  type WorkspaceUpgradeItem,
  workspaceUpgradeModeOptions,
} from "./queries"
import {
  CHECKING_FORMAT_COPY,
  formatHealthLine,
  legacyKnowledgeCopy,
  UPGRADE_WAITS_LABEL,
  upgradeBlockedCopy,
  upgradeCanStart,
  upgradeDescription,
  upgradeFailedTitle,
  upgradeHistoryLine,
  upgradeIsCheckingFormat,
  upgradeNotices,
  upgradeSpendLine,
  upgradeStatusLabel,
  upgradeWaitingCopy,
} from "./upgrade-copy"
import {
  type UpgradeFailure,
  upgradeFailureCopy,
  upgradeFailurePrompt,
} from "./upgrade-failure"
import {
  upgradeCheckResult,
  upgradeCheckTime,
  upgradeProgress,
} from "./upgrade-progress"
import { UpgradeAction } from "./UpgradeAction"
import { UpgradeRunProgress } from "./UpgradeRunProgress"
import type { useUpgradeGroups } from "./use-upgrade-groups"

type UpgradeGroup = "needs_you" | "working" | "done"

/**
 * The state of all the upgrades in a word, for the row. Each item has its own
 * status in the open row, so the word here does not repeat it.
 */
function upgradesRowState(
  upgrades: ReturnType<typeof useUpgradeGroups>,
  waiting: ReadonlySet<string>,
): SettingsState | null {
  const { query, state, asks, lists } = upgrades
  const has = (group: UpgradeGroup, status: WorkspaceUpgradeItem["status"]) =>
    lists[group].some((item) => item.status === status)
  if (query.isError) return { label: "Could not load", tone: "error" }
  switch (state) {
    case null:
      return null
    case "needs_you":
      if (asks.some((item) => item.status === "failed"))
        return { label: "Failed", tone: "error" }
      if (asks.some((item) => !waiting.has(item.key)))
        return { label: "Needs you", tone: "attention" }
      if (asks.length) return { label: "Waiting", tone: "neutral" }
      // No step of the user helps a blocked or a canceled item here.
      if (has("needs_you", "blocked"))
        return { label: "Blocked", tone: "neutral" }
      if (has("needs_you", "canceled"))
        return { label: "Canceled", tone: "neutral" }
      // Without an item, the format file itself needs the user.
      return { label: "Format not supported", tone: "attention" }
    case "working":
      if (has("working", "running"))
        return { label: "Working now", tone: "working" }
      return has("working", "queued")
        ? { label: "Waiting to start", tone: "neutral" }
        : { label: "Checking the format", tone: "working" }
    case "checking_format":
      return { label: "Checking the format", tone: "working" }
    case "up_to_date":
      return { label: "Up to date", tone: "ok" }
  }
}

/**
 * The dot of an upgrade row: the kind of attention that it wants. The list
 * at the top of the page says that an item needs the user, so that dot is
 * neutral. Only a failed row (red) and a running row (teal pulse) color it.
 */
function upgradeDot(
  item: WorkspaceUpgradeItem,
  group: UpgradeGroup,
  waits: boolean,
) {
  if (item.status === "failed")
    return { className: "bg-red-400", label: "Failed" }
  if (group === "needs_you")
    return {
      className: "bg-zinc-400",
      label: waits ? "Waiting" : "Needs you",
    }
  return { className: "ctx-status-pulse bg-teal-400", label: "Working" }
}

/**
 * Facts in one muted line. Each fact is its own element and the dots are
 * hidden, so a screen reader reads each fact apart.
 */
function FactLine(props: { facts: string[] }) {
  return props.facts.map((fact, index) => (
    <Fragment key={fact}>
      {index > 0 ? <span aria-hidden> · </span> : null}
      <span>{fact}</span>
    </Fragment>
  ))
}

function PullRequestLink(props: {
  pullRequest: NonNullable<WorkspaceUpgradeItem["pullRequest"]>
  /** Only the number, for a history row. */
  short?: boolean
}) {
  const { pullRequest } = props
  return (
    <TextLink
      href={pullRequest.url}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1 text-xs"
    >
      <IconGitPullRequest className="size-3.5" aria-hidden />
      {pullRequest.number
        ? props.short
          ? `#${pullRequest.number}`
          : `Pull request #${pullRequest.number}`
        : "Pull request"}
    </TextLink>
  )
}

/**
 * The problem of one upgrade row (blocked or failed) as quiet text, with its
 * fix next to it. It is not an `InlineAlert`: the list at the top of the page
 * is the one warning signal, and the dot of the row is the one marker of the
 * item (owner review, rule R3). A frame or an icon here would be a third
 * signal.
 */
function ItemProblem(props: {
  /** A status word in front of the title, for example "Blocked". */
  status?: string | undefined
  title: string
  children: ReactNode
  actions?: ReactNode
}) {
  return (
    <div className="mt-related flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
      {/* Each line has the meta role; flex boxes do not pass a trim down. */}
      <div className="flex min-w-0 flex-1 basis-64 max-w-prose flex-col gap-pair">
        <p className="type-meta text-foreground">
          {props.status ? (
            <>
              <span className="text-muted-foreground">{props.status}</span>
              <span aria-hidden className="text-muted-foreground">
                {" · "}
              </span>
            </>
          ) : null}
          <span>{props.title}</span>
        </p>
        <div className="flex flex-col gap-pair break-words text-muted-foreground *:type-meta">
          {props.children}
        </div>
      </div>
      {props.actions ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {props.actions}
        </div>
      ) : null}
    </div>
  )
}

/**
 * The detail of an upgrade: its steps, its run, its notes, the step reports,
 * and a block or a failure. An open row and an opened history row show it.
 */
function UpgradeDetail(props: {
  item: WorkspaceUpgradeItem
  /** The checking state shows no block: ctxpipe reads the new format. */
  showBlocked: boolean
  /** The action that fixes the block (Check again): it sits next to it. */
  blockedAction?: ReactNode
  /** The status word of the row ("Blocked"), in front of the block title. */
  blockedStatus?: string
  /** The format that ctxpipe read last: a block on it can be stale. */
  readFormat?: number | null
  /** The access that stopped the item is there again. */
  accessBack?: boolean
  orgSlug?: string | undefined
  onFixWithAgent?: ((prompt: string) => void) | undefined
}) {
  const { item } = props
  const notices = upgradeNotices(item)
  const progress = upgradeProgress(item)
  const stepsWithReport = item.steps.filter((step) => step.report.length > 0)
  const blocked = upgradeBlockedCopy(item, props.readFormat, props.accessBack)
  return (
    <>
      {props.showBlocked && item.status === "blocked" ? (
        <ItemProblem
          status={props.blockedStatus}
          title={blocked.title}
          actions={props.blockedAction}
        >
          <p>{blocked.body}</p>
        </ItemProblem>
      ) : null}

      {item.steps.length > 0 ? (
        <ol
          className="mt-related flex flex-col gap-pair"
          aria-label={`Steps of ${item.title}`}
        >
          {item.steps.map((step, index) => (
            <li
              key={step.format}
              className="flex items-baseline gap-2 text-muted-foreground *:type-meta"
            >
              <span className="w-3 shrink-0 tabular-nums">{index + 1}</span>
              <span>{step.title}</span>
              {step.commitSha ? (
                <code className="font-mono">{step.commitSha.slice(0, 7)}</code>
              ) : null}
            </li>
          ))}
        </ol>
      ) : null}

      {progress ? (
        <UpgradeRunProgress title={item.title} progress={progress} />
      ) : null}

      {notices.length > 0 ? (
        <ul
          className="mt-related flex flex-col gap-pair text-xs"
          aria-label={`Notes of ${item.title}`}
        >
          {notices.map((notice) => (
            <li
              key={`${notice.kind}-${notice.text}`}
              className="flex items-start gap-2"
            >
              {notice.kind === "action" ? (
                <IconArrowRight
                  className="cap-icon text-foreground"
                  aria-hidden
                />
              ) : (
                <IconAlertTriangle
                  className="cap-icon text-amber-300"
                  aria-hidden
                />
              )}
              <span
                className={cn(
                  "type-meta",
                  notice.kind === "action"
                    ? "text-foreground"
                    : "text-muted-foreground",
                )}
              >
                <span className="sr-only">
                  {notice.kind === "action" ? "Action: " : "Risk: "}
                </span>
                {notice.text}
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      {stepsWithReport.length > 0 ? (
        <Disclosure className="mt-2 -mx-2">
          <DisclosureHeader>
            <span className="text-xs font-normal text-muted-foreground">
              Details
            </span>
          </DisclosureHeader>
          <DisclosurePanel className="px-2">
            <div className="flex flex-col gap-related pb-1">
              {stepsWithReport.map((step) => (
                <div key={step.format} className="flex flex-col gap-pair">
                  <p className="type-meta text-foreground">
                    Format {step.format}: {step.title}
                  </p>
                  <ul className="flex flex-col gap-pair break-words text-muted-foreground *:type-meta">
                    {step.report.map((line) => (
                      <li key={`${step.format}-${line}`}>{line}</li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </DisclosurePanel>
        </Disclosure>
      ) : null}

      {item.status === "failed" ? (
        item.failure ? (
          <UpgradeFailureDetail
            item={item}
            failure={item.failure}
            accessBack={props.accessBack}
            orgSlug={props.orgSlug}
            onFixWithAgent={props.onFixWithAgent}
          />
        ) : (
          <ItemProblem title={upgradeFailedTitle(item)}>
            <p>{item.failureReason ?? "ctxpipe gives no reason."}</p>
          </ItemProblem>
        )
      ) : null}
    </>
  )
}

/**
 * One upgrade that needs the user or runs now: a row with a dot, its facts
 * in one muted line, and its action on the right of the title. The row shows
 * no cost or time estimate: the p50 to p90 range was too wide to help
 * (CTX-894). The description says that a re-ingestion costs money.
 */
function UpgradeItemRow(props: {
  item: WorkspaceUpgradeItem
  /** The format that ctxpipe read last: a re-ingestion that needs it can be stale. */
  formatVersion: number | null
  group: UpgradeGroup
  /** The checking state of this item is older than a minute: it is blocked again. */
  checkingExpired: boolean
  /** The access that stopped the item is there again. */
  accessBack: boolean
  /** The item waits for the fix of another item of the list, or for a check. */
  waits: boolean
  /** The org of the item: the failure links to its connectors. */
  orgSlug: string
  workspaceSlug: string
  /** Opens the chat with this prompt ("Fix using agent"). */
  onFixWithAgent: ((prompt: string) => void) | undefined
}) {
  const { item } = props
  // After a minute, the checking state ends and the blocked line comes back.
  const formatVersion = props.checkingExpired ? null : props.formatVersion
  const checkingFormat = upgradeIsCheckingFormat(item, formatVersion)
  const working = props.group === "working"
  // A blocked item in Working now waits for ctxpipe, not for a person.
  const blockedWaits = working && item.status === "blocked" && !checkingFormat
  const waiting = checkingFormat
    ? CHECKING_FORMAT_COPY
    : blockedWaits
      ? item.blockedReason === "needs_format"
        ? "This starts after ctxpipe reads the format upgrade above."
        : upgradeBlockedCopy(item).body
      : upgradeWaitingCopy(item)
  const status = blockedWaits
    ? UPGRADE_WAITS_LABEL
    : upgradeStatusLabel(item, formatVersion)
  const spend = upgradeSpendLine(item)
  const dot = upgradeDot(item, props.group, props.waits)
  // The server refuses to start it, or the new run fails again.
  const cannotStart = props.waits && upgradeCanStart(item)
  const showBlocked = !checkingFormat && !blockedWaits
  // The fix of a block sits next to the block, not on the title row.
  const actionAtProblem = showBlocked && item.status === "blocked"
  // A merged pull request has its progress block, which names the state and
  // what comes next. The muted line keeps only the time of the last check.
  const merged = item.status === "pr_open" && Boolean(item.mergedAt)
  // One muted line of facts. A waiting item has its Start button (or "Ask an
  // admin"), so its tag does not repeat it.
  const meta = [
    // A shown block names the status in front of its title.
    item.status === "awaiting_operator" || actionAtProblem || merged
      ? null
      : status,
    checkingFormat || blockedWaits || item.status === "blocked"
      ? null
      : item.note,
    waiting,
    cannotStart
      ? "You can start it after the check or the fix at the top of this page."
      : null,
    merged
      ? upgradeCheckTime(item)
      : upgradeCheckResult(item, props.formatVersion),
    spend,
  ].filter((line): line is string => Boolean(line))
  const action = (
    <UpgradeAction
      orgSlug={props.orgSlug}
      workspaceSlug={props.workspaceSlug}
      item={item}
      // The list at the top of the page has the primary button.
      variant="secondary"
    />
  )
  return (
    <li className="px-5 py-4" aria-label={item.title}>
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-pair">
          <h3 className="flex items-center gap-3 text-foreground">
            {/* The box of the row chevron, so the titles share one edge. */}
            <span aria-hidden className="flex w-4 shrink-0 justify-center">
              <span className={cn("size-1.5 rounded-full", dot.className)} />
            </span>
            <span className="sr-only">{dot.label}: </span>
            <span className="type-label">{item.title}</span>
          </h3>
          <div className="flex flex-col gap-pair pl-7">
            <p className="max-w-prose type-meta text-muted-foreground">
              {upgradeDescription(item)}
            </p>
            {meta.length ? (
              <p className="max-w-prose type-meta text-muted-foreground">
                <FactLine facts={meta} />
              </p>
            ) : null}
            {item.pullRequest ? (
              <p>
                <PullRequestLink pullRequest={item.pullRequest} />
              </p>
            ) : null}
          </div>
        </div>
        {actionAtProblem || cannotStart ? null : (
          <div className="shrink-0">{action}</div>
        )}
      </div>
      <div className="pl-7">
        <UpgradeDetail
          item={item}
          showBlocked={showBlocked}
          blockedAction={actionAtProblem ? action : undefined}
          blockedStatus={status}
          readFormat={props.formatVersion}
          accessBack={props.accessBack}
          orgSlug={props.orgSlug}
          onFixWithAgent={props.onFixWithAgent}
        />
      </div>
    </li>
  )
}

/** A failed item: the step that failed, why, and the fix (CTX-895). */
function UpgradeFailureDetail(props: {
  item: WorkspaceUpgradeItem
  failure: UpgradeFailure
  accessBack: boolean | undefined
  orgSlug: string | undefined
  onFixWithAgent: ((prompt: string) => void) | undefined
}) {
  const { item, failure, orgSlug, onFixWithAgent } = props
  const copy = upgradeFailureCopy(failure, props.accessBack)
  const link =
    copy.link === "connectors" && orgSlug ? (
      <TextLink href={`/${orgSlug}/connectors`} className="text-xs">
        {copy.linkLabel}
      </TextLink>
    ) : null
  const agent =
    copy.agent && onFixWithAgent ? (
      <Button
        variant="secondary"
        onPress={() => onFixWithAgent(upgradeFailurePrompt(item, failure))}
      >
        Fix using agent
      </Button>
    ) : null
  return (
    <ItemProblem
      title={upgradeFailedTitle(item)}
      actions={
        link || agent ? (
          <>
            {link}
            {agent}
          </>
        ) : undefined
      }
    >
      {copy.step ? <p>Failed step: {copy.step}.</p> : null}
      <p>{copy.reason}</p>
      <p className="break-words">Details: {failure.summary}</p>
      <p>{copy.action}</p>
      {item.autoRetried ? (
        <p>ctxpipe already started this upgrade again once by itself.</p>
      ) : null}
    </ItemProblem>
  )
}

/**
 * The format of the repository in one line, with a tooltip that says what a
 * format is. A format problem (not valid, newer than ctxpipe) shows in amber.
 */
function FormatNote(props: {
  formatVersion: number | null
  codeFormat: number
}) {
  const { formatVersion, codeFormat } = props
  if (formatVersion === null || formatVersion < 0 || formatVersion > codeFormat)
    return (
      <p
        className={cn(
          "max-w-prose text-xs",
          formatVersion === null ? "text-muted-foreground" : "text-amber-200",
        )}
      >
        {formatHealthLine(formatVersion, codeFormat)}
      </p>
    )
  return (
    <p className="flex items-center gap-1 text-xs text-muted-foreground">
      {formatVersion === codeFormat
        ? `Format ${formatVersion}, the latest`
        : `Format ${formatVersion}. The latest is format ${codeFormat}.`}
      <TooltipProvider delay={200}>
        <Tooltip>
          <TooltipTrigger
            aria-label="About the format"
            className={cn(
              // The circle ends on the edge of the state words.
              "-mr-1 rounded-full p-0.5 text-muted-foreground hover:text-foreground",
              focusVisibleClassName,
            )}
          >
            <IconInfoCircle className="size-3.5" aria-hidden />
          </TooltipTrigger>
          <TooltipContent side="top" align="end">
            The format is how ctxpipe arranges the files in the repository of
            this Workspace. When a new format ships, an upgrade moves the files
            in a pull request.
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    </p>
  )
}

/**
 * The knowledge from before Workspaces that the Workspace repository does
 * not hold: the knowledge search does not find it until the format upgrade
 * and the re-ingestion add it (CTX-1715).
 */
function LegacyKnowledgeNotice(props: {
  files: number | null
  formatVersion: number | null
}) {
  const copy = legacyKnowledgeCopy(props.files, props.formatVersion)
  if (!copy) return null
  return (
    // The icon sits under the row chevron, and the text under the row title.
    <div className="py-3 pr-5 pl-6.5">
      <InlineAlert variant="warning" framed={false} title={copy.title}>
        {copy.body}
      </InlineAlert>
    </div>
  )
}

const HISTORY_SHOWN = 5

/**
 * An applied upgrade: the date, the title, and its pull request or spend. It
 * opens to what the row showed when the upgrade ran.
 */
function HistoryRow(props: {
  item: WorkspaceUpgradeItem
  formatVersion: number | null
}) {
  const { item } = props
  const spend = upgradeSpendLine(item)
  const meta = [
    upgradeCheckResult(item, props.formatVersion),
    item.note,
    spend,
  ].filter((line): line is string => Boolean(line))
  return (
    <li className="text-xs" aria-label={item.title}>
      <AriaDisclosure>
        {({ isExpanded }) => (
          <>
            <div className="flex items-center gap-3 py-1">
              <AriaButton
                slot="trigger"
                className={cn(
                  "grid min-w-0 flex-1 grid-cols-[1rem_3.5rem_minmax(0,1fr)] items-center gap-x-2 rounded-md py-1 text-left",
                  focusVisibleClassName,
                )}
              >
                <IconChevronRight
                  aria-hidden
                  className={cn(
                    "size-3.5 text-muted-foreground transition-transform",
                    isExpanded && "rotate-90",
                  )}
                />
                <span className="text-muted-foreground tabular-nums">
                  {/* One zone, as the history line: the same day for each user. */}
                  {new Date(item.updatedAt).toLocaleDateString("en-US", {
                    month: "short",
                    day: "numeric",
                    timeZone: "UTC",
                  })}
                </span>
                <span className="truncate text-foreground">{item.title}</span>
              </AriaButton>
              <span className="shrink-0 text-muted-foreground">
                {item.pullRequest ? (
                  <PullRequestLink pullRequest={item.pullRequest} short />
                ) : spend ? (
                  // "Spend: at least $4.13" shows as "at least $4.13".
                  spend.replace(/^Spend( so far)?: /, "")
                ) : null}
              </span>
            </div>
            <AriaDisclosurePanel>
              <div className="pb-3 pl-6.5">
                <p className="max-w-prose type-meta text-muted-foreground">
                  {upgradeDescription(item)}
                </p>
                {meta.length ? (
                  <p className="mt-pair max-w-prose type-meta text-muted-foreground">
                    <FactLine facts={meta} />
                  </p>
                ) : null}
                <UpgradeDetail item={item} showBlocked={false} />
              </div>
            </AriaDisclosurePanel>
          </>
        )}
      </AriaDisclosure>
    </li>
  )
}

/**
 * The applied upgrades, newest first. Five show; the rest open in a scroll
 * area, so a long history keeps the card short.
 */
function UpgradeHistory(props: {
  items: WorkspaceUpgradeItem[]
  formatVersion: number | null
}) {
  const [all, setAll] = useState(false)
  const sorted = [...props.items].sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  )
  const shown = all ? sorted : sorted.slice(0, HISTORY_SHOWN)
  return (
    <Disclosure className="py-1 pr-3 pl-10">
      <DisclosureHeader>
        <span className="text-xs font-normal text-muted-foreground">
          {upgradeHistoryLine(sorted)}
        </span>
      </DisclosureHeader>
      <DisclosurePanel className="px-2 pb-2">
        <ul
          className={cn(
            "divide-y divide-white/[0.04]",
            all &&
              sorted.length > HISTORY_SHOWN &&
              "max-h-72 overflow-y-auto pr-1",
          )}
          aria-label="Applied upgrades"
        >
          {shown.map((item) => (
            <HistoryRow
              key={item.key}
              item={item}
              formatVersion={props.formatVersion}
            />
          ))}
        </ul>
        {sorted.length > HISTORY_SHOWN ? (
          <Button
            variant="quiet"
            size="sm"
            edge="start"
            className="mt-pair"
            onPress={() => setAll((value) => !value)}
          >
            {all ? "Show fewer" : `Show all ${sorted.length}`}
          </Button>
        ) : null}
      </DisclosurePanel>
    </Disclosure>
  )
}

type WorkspaceUpgradesProps = {
  orgSlug: string
  workspaceSlug: string
  upgrades: ReturnType<typeof useUpgradeGroups>
  /** The keys of the items whose lost access is there again. */
  accessBack: ReadonlySet<string>
  /** The keys of the items that wait for another item of the list, or for a check. */
  waiting: ReadonlySet<string>
  /** Opens the chat with a prompt: the "Fix using agent" action of a failed item. */
  onFixWithAgent?: (prompt: string) => void
}

/**
 * The Upgrades row of Workspace settings (CTX-980). Each upgrade that needs
 * the user or runs now is an item with a dot and its action. Under them: the
 * automatic-upgrades switch, the format, and the history. The closed row says
 * the state of the upgrade that is the most urgent.
 */
export function WorkspaceUpgrades(props: WorkspaceUpgradesProps) {
  return (
    <SettingsRow
      part="upgrades"
      description="The format of the repository, and the re-ingestion of the sources."
      state={upgradesRowState(props.upgrades, props.waiting)}
      flush
    >
      <OpenUpgrades {...props} />
    </SettingsRow>
  )
}

/** The open row. A closed row does not read the automatic-upgrades setting. */
function OpenUpgrades(props: WorkspaceUpgradesProps) {
  const { orgSlug, workspaceSlug } = props
  const { query, data, formatVersion, expired, lists, groupOf } = props.upgrades
  // The switch row reads its own setting. The skeleton waits for it too, so
  // the row does not grow a second time (CTX-1466).
  const setting = useQuery(workspaceUpgradeModeOptions(orgSlug, workspaceSlug))
  const loading = useSkeletonHold(query.isPending || setting.isPending)
  const isAdmin = useIsOrgAdmin(orgSlug)
  const row = (item: WorkspaceUpgradeItem) => (
    <UpgradeItemRow
      key={item.key}
      item={item}
      formatVersion={formatVersion}
      group={groupOf.get(item.key) ?? "needs_you"}
      checkingExpired={expired.has(item.key)}
      accessBack={props.accessBack.has(item.key)}
      waits={props.waiting.has(item.key)}
      orgSlug={orgSlug}
      workspaceSlug={workspaceSlug}
      onFixWithAgent={props.onFixWithAgent}
    />
  )

  if (loading)
    // The box of the loaded "Up to date" row: the switch with its help line,
    // and the format line, which wraps under them on a narrow row (DESIGN.md
    // Loading, Match).
    return (
      <div
        className="flex flex-wrap items-start justify-between gap-x-8 gap-y-3 border-t border-white/[0.06] py-3 pr-5 pl-12"
        aria-busy
      >
        <span className="sr-only">Loading upgrades</span>
        <div className="flex min-w-0 basis-120 flex-col gap-1">
          <SkeletonText className="text-sm" boneClassName="w-44" />
          <SkeletonText className="text-xs" boneClassName="w-72" />
        </div>
        <div className="flex min-h-4.5 items-center">
          <SkeletonText className="text-xs" boneClassName="w-36" />
        </div>
      </div>
    )
  if (query.isError)
    // The row is the frame, so the alert has none. The icon sits under the row
    // chevron, and the text under the row title.
    return (
      <div className="pt-3 pr-5 pb-5 pl-6.5">
        <InlineAlert
          variant="error"
          framed={false}
          actionsPlacement="end"
          actions={
            <Button variant="secondary" onPress={() => void query.refetch()}>
              Try again
            </Button>
          }
        >
          Could not load the upgrades.
        </InlineAlert>
      </div>
    )
  if (!data) return null
  return (
    // Full-width hairlines between the parts, not boxes.
    <div className="divide-y divide-white/[0.06] border-t border-white/[0.06]">
      <LegacyKnowledgeNotice
        files={data.legacyKnowledgeFiles}
        formatVersion={data.formatVersion}
      />
      {lists.needs_you.length ? (
        <ul className="divide-y divide-white/[0.06]" aria-label="Needs you">
          {lists.needs_you.map(row)}
        </ul>
      ) : null}
      {lists.working.length ? (
        <ul className="divide-y divide-white/[0.06]" aria-label="Working now">
          {lists.working.map(row)}
        </ul>
      ) : null}
      <div className="flex flex-wrap items-start justify-between gap-x-8 gap-y-3 py-3 pr-5 pl-12">
        <AutomaticUpgradesSwitch
          orgSlug={orgSlug}
          workspaceSlug={workspaceSlug}
          isAdmin={isAdmin}
        />
        <FormatNote
          formatVersion={data.formatVersion}
          codeFormat={data.codeFormat}
        />
      </div>
      {lists.done.length > 0 ? (
        <UpgradeHistory items={lists.done} formatVersion={formatVersion} />
      ) : null}
    </div>
  )
}
