import {
  IconBrandGithub,
  IconChevronRight,
  IconCircleCheck,
  IconCompass,
  IconFolderCode,
  IconGitBranch,
  IconMessageQuestion,
  IconPlugConnected,
  IconTerminal2,
  IconUsersPlus,
} from "@tabler/icons-react"
import { useNavigate } from "@tanstack/react-router"
import { type ReactNode, useState, useSyncExternalStore } from "react"
import {
  Button as RACButton,
  ProgressBar as RACProgressBar,
} from "react-aria-components"
import { toast } from "sonner"

import { useSelectNav } from "@/components/ShellLayoutContext"
import { Button } from "@/components/ui/Button"
import { CopyableBlock } from "@/components/ui/CopyableBlock"
import { Disclosure, DisclosurePanel } from "@/components/ui/Disclosure"
import { Link as TextLink } from "@/components/ui/Link"
import { KEEP_GITHUB_REPOSITORIES_NOTE } from "@/features/connectors/githubConnectFlow"
import { useGithubConnectFlow } from "@/features/connectors/useGithubConnectFlow"
import { sectionHeadingClassName } from "@/features/home/WorkspaceActivity"
import { WorkspaceAddRepositoriesDialog } from "@/features/workspace-sources/GithubSourceRepositories"
import { AwaitingMergeLink } from "@/features/workspace-sources/WorkspaceSources"
import type { WorkspaceHydrateView } from "@/features/workspaces/projection"
import { DOCS_URL } from "@/lib/docs-url"
import { focusVisibleClassName } from "@/lib/focus-styles"
import { cn } from "@/lib/utils"

import {
  editorSetupCommand,
  recordMcpConfigCopied,
  recordMcpConfigCopyFailed,
} from "./editor-setup"
import type { GuideRow, GuideRowId } from "./guide-state"
import type { SetupGuide } from "./useSetupGuide"

export const ASK_PROMPT = "What should a new engineer read first?"

const rowCopy: Record<
  GuideRowId,
  { icon: ReactNode; title: string; body: string }
> = {
  github: {
    icon: <IconBrandGithub stroke={1.5} aria-hidden />,
    title: "Connect GitHub",
    body: `ctxpipe reads your code and keeps one knowledge repository. ${KEEP_GITHUB_REPOSITORIES_NOTE}`,
  },
  workspace: {
    icon: <IconFolderCode stroke={1.5} aria-hidden />,
    title: "Create your first Workspace",
    body: "ctxpipe creates a knowledge repository on GitHub, or uses one you have.",
  },
  repositories: {
    icon: <IconGitBranch stroke={1.5} aria-hidden />,
    title: "Link code repositories",
    body: "Answers cite real code from these repositories.",
  },
  ask: {
    icon: <IconMessageQuestion stroke={1.5} aria-hidden />,
    title: "Ask your first question",
    body: `Try: ${ASK_PROMPT}`,
  },
  tool: {
    icon: <IconPlugConnected stroke={1.5} aria-hidden />,
    title: "Connect a tool",
    body: "Copy Linear, Slack or Notion into your Workspace.",
  },
  invite: {
    icon: <IconUsersPlus stroke={1.5} aria-hidden />,
    title: "Invite your team",
    body: "Teammates see the same Workspaces.",
  },
  explore: {
    icon: <IconCompass stroke={1.5} aria-hidden />,
    title: "Explore a Workspace",
    body: "Open Files and Graph to see what the Workspace knows.",
  },
}

type GuideAction = {
  label: string
  onPress?: () => void
  isPending?: boolean
}

type GuideActions = Partial<Record<GuideRowId, GuideAction>>

type ReadyGuide = Extract<SetupGuide, { status: "ready" }>

/**
 * The "Get started" checklist on Home (CTX-552). Each row reads real data;
 * no click marks a row done. `onAsk` fills and focuses the Home composer.
 * `onCreateWorkspace` opens Add Workspace on Home, so the guide shows the
 * build after the dialog closes. "Link repositories" opens Add repositories
 * on Home too, so the row shows "Awaiting merge" after the pull request.
 */
export function SetupGuideCard(props: {
  orgSlug: string
  guide: ReadyGuide
  onAsk?: () => void
  onCreateWorkspace: () => void
}) {
  const { orgSlug, guide, onAsk, onCreateWorkspace } = props
  const navigate = useNavigate()
  const selectNav = useSelectNav()
  // An empty org slug turns off the flow's queries for a member.
  const github = useGithubConnectFlow({
    orgSlug: guide.role === "admin" ? orgSlug : "",
    onRegistrationFailed: (message) => toast.error(message),
  })
  const landing = guide.landing
  const [addRepositoriesOpen, setAddRepositoriesOpen] = useState(false)
  const openWorkspace = (pane: string | undefined) => {
    if (!landing) return
    selectNav({ orgSlug, primary: "workspace", workspaceSlug: landing.slug })
    void navigate({
      to: "/$orgSlug/ws/$workspaceSlug",
      params: { orgSlug, workspaceSlug: landing.slug },
      search: { pane },
    })
  }
  const actions: GuideActions = {
    github: {
      label: "Connect GitHub",
      isPending: github.isPending || github.isSyncing,
      onPress: () => github.start("connect"),
    },
    // Only an owner or admin can pick the repository of a Workspace.
    workspace:
      guide.role === "admin"
        ? { label: "Create Workspace", onPress: onCreateWorkspace }
        : { label: "Ask an admin to create a Workspace." },
    repositories: landing
      ? {
          label: "Link repositories",
          onPress: () => setAddRepositoriesOpen(true),
        }
      : undefined,
    ask: onAsk ? { label: "Ask", onPress: onAsk } : undefined,
    tool: {
      label: "Open Connectors",
      onPress: () => {
        selectNav({ orgSlug, primary: "connectors" })
        void navigate({
          to: "/$orgSlug/connectors",
          params: { orgSlug },
          search: {
            error: undefined,
            error_description: undefined,
            pendingAccountClaim: undefined,
            notionConnectionId: undefined,
          },
        })
      },
    },
    invite: {
      label: "Invite",
      onPress: () => {
        selectNav({ orgSlug, primary: "other" })
        void navigate({
          to: "/$orgSlug/organization/$organizationView",
          params: { orgSlug, organizationView: "members" },
        })
      },
    },
    explore: landing
      ? { label: "Open Workspace", onPress: () => openWorkspace(undefined) }
      : undefined,
  }
  return (
    <>
      <SetupGuidePanel
        guide={guide}
        actions={actions}
        onOpenBuild={() => openWorkspace(undefined)}
      />
      {guide.role === "admin" ? github.SelfHostedWizardModal : null}
      {landing ? (
        <WorkspaceAddRepositoriesDialog
          orgSlug={orgSlug}
          workspaceSlug={landing.slug}
          isOpen={addRepositoriesOpen}
          onOpenChange={setAddRepositoriesOpen}
        />
      ) : null}
    </>
  )
}

function ActionButton(props: {
  action: GuideAction | undefined
  variant: "primary" | "outline" | "quiet"
  size?: "default" | "sm"
  /** The edge of the row that a quiet action sits on. */
  edge?: "end"
  className?: string
}) {
  const { action } = props
  if (!action) return null
  // An action with no press is a note, for example "Ask an admin".
  if (!action.onPress)
    return (
      <p className={cn("type-body text-muted-foreground", props.className)}>
        {action.label}
      </p>
    )
  return (
    <Button
      variant={props.variant}
      size={props.size}
      edge={props.edge}
      className={props.className}
      isPending={action.isPending}
      onPress={action.onPress}
    >
      {action.label}
    </Button>
  )
}

function SetupProgress(props: { done: number; total: number }) {
  return (
    <RACProgressBar
      aria-label="Setup progress"
      value={props.done}
      maxValue={props.total}
      // On a narrow screen the count ("2 of 6 done") says it, and the bar
      // would wrap to its own line.
      className="h-1 w-24 shrink overflow-hidden rounded-full bg-zinc-800 max-sm:hidden"
    >
      {({ percentage }) => (
        <div
          className="h-full rounded-full bg-teal-400"
          style={{ width: `${percentage ?? 0}%` }}
        />
      )}
    </RACProgressBar>
  )
}

/**
 * The build of the first Workspace, under its done row. The list data has
 * two stages: waiting for the first commit, then loading the files.
 */
function WorkspaceBuild(props: {
  build: WorkspaceHydrateView
  onOpenBuild: () => void
}) {
  if (props.build === "ready") return null
  if (props.build === "failed") {
    return (
      <div className="flex flex-wrap items-center gap-x-3">
        {/* The words are flex items of the status, so each one takes the role. */}
        <p className="ctx-indexing-failed">
          <span className="ctx-indexing-failed-dot" aria-hidden />
          <span className="type-meta">Build failed</span>
        </p>
        <Button
          variant="quiet"
          size="sm"
          className="flush-y shrink-0"
          onPress={props.onOpenBuild}
        >
          See the error
        </Button>
      </div>
    )
  }
  const reading = props.build === "waiting_for_tip"
  return (
    <div className="flex flex-col gap-pair">
      <p className="ctx-indexing">
        <span className="ctx-indexing-dot" aria-hidden />
        <span className="type-meta">Building</span>
        <span className="type-meta text-muted-foreground">
          · step {reading ? 1 : 2} of 2
        </span>
      </p>
      <p className="type-meta text-muted-foreground">
        {reading
          ? "Reading the Workspace repository."
          : "Loading the files. You can ask questions while it builds."}
      </p>
    </div>
  )
}

/**
 * A row of the guide. The rows, the header and the editor step share one
 * start edge (12 px), so the tiles and the header text are on one axis.
 */
const guideRowClassName = "flex items-start gap-3 px-3 py-2"

/**
 * The text of a row: a title, a body and an action, with `pair` between
 * them. The `pt-2` puts the first line on the 28 px tile: (28 - 10) / 2 is
 * 9 px, and 8 px is the nearest step of the scale. The column is a flex
 * column, so an action button does not add a line box below it.
 */
const guideRowTextClassName =
  "flex min-w-0 flex-1 flex-col items-start gap-pair pt-2"

function GuideRows(props: {
  rows: GuideRow[]
  actions: GuideActions
  onOpenBuild: () => void
  /** The first open row gets the one primary action. */
  primaryId?: GuideRowId
}) {
  return (
    <ul className="space-y-1">
      {props.rows.map((row) => {
        const copy = rowCopy[row.id]
        if (row.done) {
          return (
            <li key={row.id} className={guideRowClassName}>
              <span className="ctx-node size-7 border-transparent text-teal-400/80 [&>svg]:size-4">
                <IconCircleCheck stroke={1.5} aria-hidden />
              </span>
              <div className={guideRowTextClassName}>
                <p className="type-body text-muted-foreground">{copy.title}</p>
                {row.build ? (
                  <WorkspaceBuild
                    build={row.build}
                    onOpenBuild={props.onOpenBuild}
                  />
                ) : null}
              </div>
              <span className="pt-2.5 type-meta text-muted-foreground">
                Done
              </span>
            </li>
          )
        }
        if (row.id === props.primaryId) {
          return (
            <li
              key={row.id}
              // One padding on each side: the row is a surface.
              className={cn(guideRowClassName, "rounded-md bg-zinc-900 py-3")}
            >
              <span className="ctx-node size-7 text-zinc-300 [&>svg]:size-4">
                {copy.icon}
              </span>
              {/* The text and its action have the related space. */}
              <div className={cn(guideRowTextClassName, "gap-related")}>
                <div className="flex flex-col gap-pair">
                  <p className="type-label text-foreground">{copy.title}</p>
                  <p className="type-body text-muted-foreground">{copy.body}</p>
                  {row.pending ? (
                    <AwaitingMergeLink change={row.pending} />
                  ) : null}
                </div>
                <ActionButton
                  action={props.actions[row.id]}
                  variant="primary"
                />
              </div>
            </li>
          )
        }
        return (
          <li key={row.id} className={guideRowClassName}>
            <span className="ctx-node size-7 text-muted-foreground [&>svg]:size-4">
              {copy.icon}
            </span>
            {/* The title wraps on a narrow screen, so it stays whole. */}
            <p className="min-w-0 flex-1 pt-2 type-body text-zinc-300">
              {copy.title}
            </p>
            {/* The link and the action center on the tile. */}
            <div className="flex h-7 shrink-0 items-center gap-3">
              {row.pending ? <AwaitingMergeLink change={row.pending} /> : null}
              <ActionButton
                action={props.actions[row.id]}
                variant="quiet"
                size="sm"
                edge="end"
              />
            </div>
          </li>
        )
      })}
    </ul>
  )
}

const noSubscribe = () => () => {}

/**
 * Connects the user's own agents to ctxpipe (CTX-871). It is not a counted
 * row: no signal tells that a client uses the MCP server. The command names
 * the origin of this app, so it also works on a self-hosted deployment or a
 * preview.
 */
export function EditorSetupStep() {
  // The server holds no public origin (its config names the private backend
  // URL), so the server and hydration value is `null`. The field stays empty
  // and Copy stays off until the browser origin replaces it.
  const origin = useSyncExternalStore(
    noSubscribe,
    () => window.location.origin,
    () => null,
  )
  const command = origin ? editorSetupCommand(origin) : ""
  return (
    <div className={cn(guideRowClassName, "mt-1")}>
      <span className="ctx-node size-7 text-zinc-300 [&>svg]:size-4">
        <IconTerminal2 stroke={1.5} aria-hidden />
      </span>
      <div className={guideRowTextClassName}>
        <p className="type-label text-foreground">
          Use ctxpipe from your agents
        </p>
        <p className="type-body text-muted-foreground">
          Works with Cursor, Claude Code, Codex, and any MCP client.{" "}
          <TextLink
            href={`${DOCS_URL}/docs/mcp/mcp-docs`}
            target="_blank"
            rel="noopener noreferrer"
            variant="secondary"
          >
            Setup guide
          </TextLink>
        </p>
        {/* A long command scrolls inside the field, so Copy stays in view. */}
        <div className="w-full" title={command || undefined}>
          <CopyableBlock
            value={command}
            copyAriaLabel="Copy setup command"
            copiedAriaLabel="Setup command copied"
            copyErrorMessage="Could not copy. Copy the command manually."
            onCopied={() => recordMcpConfigCopied("setup_command")}
            onCopyFailed={() => recordMcpConfigCopyFailed("setup_command")}
          />
        </div>
      </div>
    </div>
  )
}

function SetupGuidePanel(props: {
  guide: ReadyGuide
  actions: GuideActions
  onOpenBuild: () => void
}) {
  const { guide, actions } = props
  const { view } = guide

  if (view.kind === "hidden") return null

  if (view.kind === "complete") {
    return (
      <section
        aria-label="Get started"
        className="flex items-start gap-3 rounded-md bg-zinc-900/60 p-4"
      >
        <IconCircleCheck
          className="cap-icon text-sm text-teal-400"
          stroke={1.5}
          aria-hidden
        />
        <p className="flex-1 type-body text-foreground">
          Setup complete.{" "}
          <span className="text-muted-foreground">
            This guide goes away on your next visit.
          </span>
        </p>
        {/* As high as a line of text, on the end edge of the text. */}
        <Button
          variant="quiet"
          size="sm"
          edge="end"
          className="flush-y self-center"
          onPress={guide.dismiss}
        >
          Dismiss
        </Button>
      </section>
    )
  }

  const { collapsed } = view
  return (
    <section
      aria-label="Get started"
      className="rounded-md bg-zinc-900/60 p-2 ring-1 ring-zinc-800"
    >
      <Disclosure
        isExpanded={!collapsed}
        onExpandedChange={(expanded) => guide.setCollapsed(!expanded)}
      >
        <div
          className={cn(
            "flex flex-wrap items-center gap-x-3 gap-y-2 px-3 pt-1",
            collapsed ? "pb-1" : "pb-2",
          )}
        >
          <RACButton
            slot="trigger"
            className={cn(
              "-ml-1 inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-1 hover:text-teal-300",
              sectionHeadingClassName,
              focusVisibleClassName,
            )}
          >
            <IconChevronRight
              className={cn(
                "size-3.5 transition-transform",
                !collapsed && "rotate-90",
              )}
              aria-hidden
            />
            Get started
          </RACButton>
          <span className="whitespace-nowrap font-mono text-xs tabular-nums text-muted-foreground">
            {view.done} of {view.total} done
          </span>
          <SetupProgress done={view.done} total={view.total} />
          <span className="flex-1" />
          {collapsed ? (
            <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
              Next
              <ActionButton
                action={actions[view.next]}
                variant="outline"
                size="sm"
              />
            </span>
          ) : null}
          {/* ml-auto: on a narrow screen Dismiss wraps and stays at the right. */}
          <Button
            variant="quiet"
            size="sm"
            edge="end"
            className="ml-auto"
            onPress={guide.dismiss}
          >
            Dismiss
          </Button>
        </div>
        <DisclosurePanel>
          <GuideRows
            rows={guide.rows}
            actions={actions}
            primaryId={view.next}
            onOpenBuild={props.onOpenBuild}
          />
          <EditorSetupStep />
        </DisclosurePanel>
      </Disclosure>
    </section>
  )
}

/**
 * Names the guide for the view transition that shows it (`useRevealOnce`).
 * The guide may not show at all, so it holds no space while it loads.
 */
export function SetupGuideReveal(props: { children: ReactNode }) {
  return (
    <div className="[view-transition-name:home-guide]">{props.children}</div>
  )
}
