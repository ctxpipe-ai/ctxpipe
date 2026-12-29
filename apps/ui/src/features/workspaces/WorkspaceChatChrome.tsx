import {
  IconCloudUpload,
  IconArrowRight,
  IconGitBranch,
  IconGitPullRequest,
} from "@tabler/icons-react"
import { type ReactElement, type ReactNode, useRef } from "react"
import { Button as AriaButton, Link as AriaLink } from "react-aria-components"

import { OverlayNavMenuButton } from "@/components/OverlayNavButton"
import { Button } from "@/components/ui/Button"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/Tooltip"
import { OnboardingHint } from "@/features/hints/OnboardingHint"
import { WorkspaceFormatUpgradeBanner } from "@/features/workspace-upgrades/WorkspaceFormatUpgradeBanner"
import { focusVisibleClassName } from "@/lib/focus-styles"
import { cn } from "@/lib/utils"

import { BranchName } from "./BranchName"
import { conversationCtaPlan } from "./conversationPublish"
import type { Workspace } from "./types"
import {
  workspaceChromeCardClassName,
  workspaceChromeOuterClassName,
  workspaceChromeOuterFlushClassName,
  workspaceChromeTabClassName,
  workspaceChromeTabStripClassName,
} from "./workspaceChrome"
import { writeStatusLabel } from "./writeStatusLabel"

export type ConversationCtaChrome = {
  commitPush: {
    visible: boolean
    enabled: boolean
    pending: boolean
    onPress: () => void
  }
  pullRequest: {
    visible: boolean
    action: "create" | "show"
    pending: boolean
    href?: string | null
    onPress: () => void
  }
  /** The cause of the last failed Sync or Create PR, with the next step. */
  error?: string | null
}

/** Header tooltip on a non-focusable `trigger` element (a span). */
function ChromeTooltip(props: {
  trigger: ReactElement
  content: ReactNode
  children: ReactNode
}) {
  return (
    <TooltipProvider delay={200}>
      <Tooltip>
        <TooltipTrigger render={props.trigger}>{props.children}</TooltipTrigger>
        <TooltipContent
          side="bottom"
          sideOffset={6}
          className="border-0 bg-zinc-800 text-zinc-100 shadow-md"
          arrowClassName="bg-zinc-800 fill-zinc-800"
        >
          {props.content}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

type ConversationBranchChrome = {
  shortName: string
  /**
   * The base branch (ADR-071): the session branch starts from it, and its
   * pull request targets it. `null` when the Workspace does not know its
   * default branch yet.
   */
  base?: string | null
  href?: string | null
}

/**
 * The branches of the conversation as plain text after the title: the base
 * branch, an arrow and the session branch. It is not a control: the base is
 * fixed after the first message. A published branch links to GitHub.
 */
function BranchLabel(props: { branch: ConversationBranchChrome }) {
  const { shortName, base, href } = props.branch
  const content = (
    <>
      <IconGitBranch className="size-3.5 shrink-0" stroke={1.75} aria-hidden />
      {base ? (
        <>
          <BranchName name={base} />
          <IconArrowRight
            className="size-3 shrink-0 text-zinc-500"
            stroke={1.75}
            aria-hidden
          />
          <span className="sr-only">to</span>
        </>
      ) : null}
      <BranchName name={shortName} className={base ? "shrink-0" : undefined} />
    </>
  )
  // The cap keeps the width for the title, which leads the header. A phone
  // has no width for the branches next to the title and the actions.
  const labelClassName = cn(
    "inline-flex min-w-0 items-center gap-1.5 text-xs font-normal text-muted-foreground max-sm:hidden",
    base ? "max-w-72" : "max-w-48",
  )
  return href ? (
    <AriaLink
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      data-branch-label=""
      className={cn(
        labelClassName,
        "rounded-sm hover:text-teal-400",
        focusVisibleClassName,
      )}
    >
      {content}
    </AriaLink>
  ) : (
    <span data-branch-label="" className={labelClassName}>
      {content}
    </span>
  )
}

/**
 * Conversation column chrome: card surface with the conversation name as an
 * active tab (conversation is one pane; files/graph/settings are the other).
 */
export function WorkspaceChatChrome(props: {
  workspace: Workspace
  /** Shows the one-time Create PR hint for a new user of this organization. */
  hintOrgSlug?: string
  /** Shows the format upgrade banner above the content, when the Workspace needs it. */
  orgSlug?: string
  title: ReactNode
  headerExtra?: ReactNode
  /** Opens the settings pane from the badge of blocked write access. */
  onOpenSettings: () => void
  branch?: ConversationBranchChrome | null
  cta?: ConversationCtaChrome | null
  children: ReactNode
}) {
  const write = writeStatusLabel(
    props.workspace.writeStatus,
    props.workspace.readOnlyReason,
    props.workspace.conversationWritable,
  )
  const ctaPlanNow = props.cta ? conversationCtaChromePlan(props.cta) : null
  const ctaHasActions = Boolean(ctaPlanNow?.sync || ctaPlanNow?.pullRequest)
  const showWriteBadge = !props.cta && write.tone !== "writable"
  const writeBlocked =
    write.tone === "read_only" || write.tone === "check_failed"
  return (
    <div
      className={cn(
        workspaceChromeOuterClassName,
        workspaceChromeOuterFlushClassName,
        "h-full min-w-0 flex-1 pl-0 pr-3",
      )}
      data-workspace-surface=""
    >
      <div className="flex min-h-0 flex-1 flex-col">
        <div
          className={cn(
            workspaceChromeTabStripClassName,
            "max-md:pl-1 max-md:pr-2",
          )}
        >
          <div className="mb-px flex shrink-0 self-end pb-0.5 md:hidden">
            <OverlayNavMenuButton />
          </div>
          <div
            className={cn(
              workspaceChromeTabClassName,
              // On a narrow screen the title tab gives way (the title and the
              // branch truncate), so the actions stay inside the header.
              "min-w-0 max-w-[min(100%,24rem)] shrink",
            )}
          >
            {typeof props.title === "string" ? (
              <p className="min-w-0 truncate">{props.title}</p>
            ) : (
              props.title
            )}
            {props.branch ? <BranchLabel branch={props.branch} /> : null}
          </div>
          {props.headerExtra || showWriteBadge || ctaHasActions ? (
            <div className="ml-auto flex min-w-0 items-center gap-1">
              {showWriteBadge ? (
                <span className="inline-flex shrink-0 items-center">
                  {writeBlocked ? (
                    // The badge opens the settings, where the cause has its fix.
                    <ChromeTooltip
                      trigger={<span className="inline-flex" />}
                      content={write.description}
                    >
                      <AriaButton
                        onPress={props.onOpenSettings}
                        className={cn(
                          "rounded-md border border-amber-500/80 bg-amber-950 px-2 py-0.5 text-xs font-medium text-amber-200 hover:bg-amber-900 pressed:bg-amber-900",
                          focusVisibleClassName,
                        )}
                      >
                        {write.label}
                        <span className="sr-only">
                          : {write.description} Open settings
                        </span>
                      </AriaButton>
                    </ChromeTooltip>
                  ) : (
                    <ChromeTooltip
                      trigger={
                        <span className="rounded-md border border-border bg-zinc-800 px-2 py-0.5 text-xs font-medium text-muted-foreground" />
                      }
                      content={write.description}
                    >
                      {write.label}
                      {/* The popup shows on hover only; keep the text for assistive tech. */}
                      <span className="sr-only">: {write.description}</span>
                    </ChromeTooltip>
                  )}
                </span>
              ) : null}
              {ctaHasActions && props.cta ? (
                <ConversationCtaActions
                  cta={props.cta}
                  hintOrgSlug={props.hintOrgSlug}
                />
              ) : null}
              {props.headerExtra}
            </div>
          ) : null}
        </div>

        <div className={workspaceChromeCardClassName}>
          {props.orgSlug ? (
            <WorkspaceFormatUpgradeBanner
              orgSlug={props.orgSlug}
              workspaceSlug={props.workspace.slug}
            />
          ) : null}
          {props.children}
        </div>
      </div>
    </div>
  )
}

/**
 * The CTA buttons (Sync, Create PR and Show PR) are small house buttons, 30px
 * high, in the vertical center of the 36px tab row. The filled CTA face is the
 * `cta` token: the primary face, a little dimmer in dark mode.
 */
const ctaPrimaryClassName = "bg-cta hover:bg-cta/90 pressed:bg-cta/80"

/** The quiet CTA shows its border as a hairline, as the filled faces do. */
const ctaQuietClassName = "dark:border-white/10"

/** Which publish buttons show for the state of the conversation. */
export function conversationCtaChromePlan(cta: ConversationCtaChrome) {
  const prExists =
    cta.pullRequest.action === "show" && Boolean(cta.pullRequest.href)
  const plan = conversationCtaPlan({
    syncVisible: cta.commitPush.visible,
    createPrVisible:
      cta.pullRequest.visible && cta.pullRequest.action === "create",
    createPrPending: cta.pullRequest.pending,
    prExists,
  })
  return plan
}

/**
 * Sync (commit and push), Create PR, and Show PR as CTA buttons. The
 * conversation header and the line above the composer show them. The tools
 * pane shows them only when the conversation column is hidden (`className`).
 */
export function ConversationCtaActions(props: {
  cta: ConversationCtaChrome
  className?: string
  /**
   * The main button has the secondary face. The bar above the composer passes
   * it, because the header has the one primary button of the page.
   */
  secondary?: boolean
  /** Only the conversation header passes it, so the hint shows once. */
  hintOrgSlug?: string
}) {
  const { commitPush, pullRequest } = props.cta
  const createPrRef = useRef<HTMLButtonElement>(null)
  const plan = conversationCtaChromePlan(props.cta)
  const showCommit = plan.sync !== null
  const showPrLink = plan.pullRequest === "show"
  const showCreatePr = plan.pullRequest === "create"
  if (!showCommit && !showPrLink && !showCreatePr) return null
  const mainVariant = props.secondary ? "secondary" : "primary"
  const mainClassName = props.secondary ? undefined : ctaPrimaryClassName
  return (
    <div className={cn("flex shrink-0 items-center gap-1", props.className)}>
      {showCommit ? (
        // A span trigger: the tooltip shows on hover also while Sync is disabled.
        <ChromeTooltip
          trigger={<span className="inline-flex" />}
          content="Commit and push your changes to the conversation branch"
        >
          <Button
            variant={plan.sync === "cta" ? mainVariant : "quiet"}
            size="sm"
            isDisabled={!commitPush.enabled || commitPush.pending}
            isPending={commitPush.pending}
            onPress={commitPush.onPress}
            aria-label={
              commitPush.pending
                ? "Syncing: commit and push in progress"
                : "Sync: commit and push your changes"
            }
            className={plan.sync === "cta" ? mainClassName : ctaQuietClassName}
          >
            <IconCloudUpload stroke={1.6} aria-hidden />
            {commitPush.pending ? "Syncing…" : "Sync"}
          </Button>
        </ChromeTooltip>
      ) : null}
      {showPrLink ? (
        <Button
          variant={plan.sync === "cta" ? "quiet" : mainVariant}
          size="sm"
          href={pullRequest.href ?? undefined}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Show PR (opens in a new tab)"
          className={plan.sync === "cta" ? ctaQuietClassName : mainClassName}
        >
          <IconGitPullRequest stroke={1.6} aria-hidden />
          Show PR
        </Button>
      ) : showCreatePr ? (
        <>
          <Button
            ref={createPrRef}
            variant={mainVariant}
            size="sm"
            isDisabled={pullRequest.pending}
            isPending={pullRequest.pending}
            onPress={pullRequest.onPress}
            className={mainClassName}
          >
            <IconGitPullRequest stroke={1.6} aria-hidden />
            {pullRequest.pending ? "Creating PR…" : "Create PR"}
          </Button>
          {props.hintOrgSlug ? (
            <OnboardingHint
              id="create-pr"
              orgSlug={props.hintOrgSlug}
              triggerRef={createPrRef}
            >
              Changes stay on this conversation's branch until you create a pull
              request.
            </OnboardingHint>
          ) : null}
        </>
      ) : null}
    </div>
  )
}
