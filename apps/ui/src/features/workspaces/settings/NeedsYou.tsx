import { IconAlertTriangle } from "@tabler/icons-react"
import { useQuery } from "@tanstack/react-query"
import type { ReactNode } from "react"

import { Button } from "@/components/ui/Button"
import { Link as TextLink } from "@/components/ui/Link"
import { githubRepoFullNameFromGitUrl } from "@/features/repositories/github-web-url"
import { workspaceSourcesOptions } from "@/features/workspace-sources/queries"
import { sourceProviderLabel } from "@/features/workspace-sources/source-provider-ui"
import type { WorkspaceUpgradeItem } from "@/features/workspace-upgrades/queries"
import {
  upgradeBlockedCopy,
  upgradeDescription,
  upgradeFailedTitle,
} from "@/features/workspace-upgrades/upgrade-copy"
import {
  upgradeFailedItemPrompt,
  upgradeFailureCopy,
} from "@/features/workspace-upgrades/upgrade-failure"
import { UpgradeAction } from "@/features/workspace-upgrades/UpgradeAction"
import { useUpgradesThatWait } from "@/features/workspace-upgrades/WorkspaceUpgrades"

import { GiveAccessOnGithub } from "../GiveAccessOnGithub"
import {
  skippedFileCopy,
  skippedFileFixable,
  skippedFilesFixPrompt,
} from "../skipped-files"
import type { WorkspaceDetail } from "../types"
import {
  HydrateFailureReason,
  useRetryPrepare,
} from "../WorkspaceHydrateProgress"
import {
  useCheckAccess,
  WriteAccessFix,
  WriteAccessReason,
} from "../WriteAccessFix"
import type { SettingsPart } from "./SettingsCard"
import { useWriteAccess } from "./use-write-access"
import { type WorkspaceNeed, workspaceNeeds } from "./workspace-needs"

/**
 * What the user must do in this Workspace, from the reads of the settings
 * rows, so the list and the rows always agree.
 */
export function useWorkspaceNeeds(orgSlug: string, workspace: WorkspaceDetail) {
  const access = useWriteAccess(workspace)
  const upgrades = useUpgradesThatWait(orgSlug, workspace.slug)
  const sources = useQuery(workspaceSourcesOptions(orgSlug, workspace.slug))
  const reads = { upgrades: upgrades.query, sources }
  const parts = ["upgrades", "sources"] as const
  return {
    loading: parts.some((part) => reads[part].isPending),
    access,
    formatVersion: upgrades.formatVersion,
    retry: (part: (typeof parts)[number]) => void reads[part].refetch(),
    needs: workspaceNeeds({
      workspace,
      writeAccess:
        access.needsYou || access.stalled
          ? "blocked"
          : access.tone === "pending"
            ? "checking"
            : "ok",
      upgrades: upgrades.asks,
      sources: sources.data,
      failedReads: parts.filter((part) => reads[part].isError),
    }),
  }
}

type NeedsYouProps = {
  orgSlug: string
  workspace: WorkspaceDetail
  state: ReturnType<typeof useWorkspaceNeeds>
  /** Opens a settings row and moves to it. */
  onShowDetails: (part: SettingsPart) => void
  /** Opens the context repository dialog. */
  onSelectRepository: () => void
  /** Opens the Workspace chat with this prompt in the composer. */
  onFixWithAgent?: ((prompt: string) => void) | undefined
}

/**
 * The list at the top of Workspace settings: what the user must do now. Each
 * item is one cause. It says what is wrong, what waits for the fix, and it
 * has one button. The first item unblocks the most, so its button is the
 * primary action of the page. An item goes away when its cause is gone.
 */
export function NeedsYou(props: NeedsYouProps) {
  const { needs } = props.state
  return (
    // The amber border and the icon are the one warning signal of the page.
    <section
      aria-labelledby="workspace-needs-you"
      className="rounded-md border border-amber-300 bg-zinc-900 px-5 pt-5"
    >
      <div className="flex items-start gap-3">
        {/* The box of the row chevron, so the titles share one text edge. */}
        <span className="flex w-4 shrink-0 justify-center">
          <IconAlertTriangle
            aria-hidden
            className="cap-icon type-heading text-amber-300"
          />
        </span>
        <h2 id="workspace-needs-you" className="type-heading text-foreground">
          {needs.length === 1
            ? "1 thing needs you"
            : `${needs.length} things need you`}
        </h2>
      </div>
      <ul className="mt-1 divide-y divide-white/[0.08]">
        {needs.map((need, index) => (
          <Need
            key={needKey(need)}
            {...props}
            need={need}
            variant={index === 0 ? "primary" : "secondary"}
          />
        ))}
      </ul>
    </section>
  )
}

function needKey(need: WorkspaceNeed): string {
  switch (need.kind) {
    case "upgrade":
      return need.item.key
    case "source_access":
      return `${need.kind}:${need.connectionId}`
    case "source_connection":
      return `${need.kind}:${need.sources[0].path}`
    case "read_failed":
      return `${need.kind}:${need.part}`
    default:
      return need.kind
  }
}

const list = new Intl.ListFormat("en-US", { type: "conjunction" })

/** The first names of a long list, and how many more it has. */
function shortList(names: string[]): string {
  const rest = names.length - 3
  return list.format(rest > 1 ? [...names.slice(0, 3), `${rest} more`] : names)
}

const count = (total: number, word: string) =>
  `${total} ${word}${total === 1 ? "" : "s"}`

/** One item: the cause, the effect, and the one button that fixes it. */
function NeedItem(props: {
  title: string
  children: ReactNode
  /** The parts that wait for this fix. */
  stops?: string[]
  action?: ReactNode
  onShowDetails?: (() => void) | undefined
}) {
  return (
    <li
      aria-label={props.title}
      className="flex flex-wrap items-start justify-between gap-x-6 gap-y-related py-5 pl-7"
    >
      <div className="flex min-w-0 max-w-prose flex-1 basis-80 flex-col gap-pair wrap-anywhere">
        <h3 className="type-label text-foreground">{props.title}</h3>
        <div className="flex flex-col gap-pair text-pretty text-muted-foreground *:type-body">
          {props.children}
          {props.stops?.length ? (
            <p>Waiting for this: {list.format(props.stops)}.</p>
          ) : null}
        </div>
        {props.onShowDetails ? (
          <p>
            <TextLink
              onPress={props.onShowDetails}
              className="cursor-pointer type-meta"
              aria-label={`Show details: ${props.title}`}
            >
              Show details
            </TextLink>
          </p>
        ) : null}
      </div>
      {props.action ? <div className="shrink-0">{props.action}</div> : null}
    </li>
  )
}

/** The files of an item: the first three, each with its cause. */
function NeedFiles(props: {
  files: { path: string; detail: string | null }[]
}) {
  const more = props.files.length - 3
  return (
    <>
      {props.files.slice(0, 3).map((file) => (
        <p key={file.path}>
          <code className="font-mono text-foreground">{file.path}</code>
          {file.detail ? `: ${file.detail.replace(/\.$/, "")}.` : null}
        </p>
      ))}
      {more > 0 ? <p>And {more} more.</p> : null}
    </>
  )
}

function Need(
  props: NeedsYouProps & {
    need: WorkspaceNeed
    variant: "primary" | "secondary"
  },
) {
  const { orgSlug, workspace, state, need, variant, onFixWithAgent } = props
  const { access } = state
  const retryGraph = useRetryPrepare(orgSlug, workspace.slug)
  const check = useCheckAccess(orgSlug, workspace.slug)
  const details = (part: SettingsPart) => () => props.onShowDetails(part)
  const agentButton = (prompt: string) =>
    onFixWithAgent ? (
      <Button
        variant={variant}
        size="sm"
        onPress={() => onFixWithAgent(prompt)}
      >
        Fix using agent
      </Button>
    ) : null

  switch (need.kind) {
    case "write_access": {
      const repository =
        githubRepoFullNameFromGitUrl(workspace.workspaceRepositoryUrl) ??
        "the repository"
      return (
        <NeedItem
          title={
            access.stalled
              ? "Still checking write access"
              : access.tone === "read_only"
                ? `${access.label}: ctxpipe cannot write to ${repository}`
                : access.label
          }
          stops={need.stops}
          action={
            <WriteAccessFix
              orgSlug={orgSlug}
              workspace={workspace}
              stalled={access.stalled}
              onCheck={access.restartStall}
              onSelectRepository={props.onSelectRepository}
              variant={variant}
            />
          }
        >
          {access.stalled ? (
            <p>The check takes longer than usual.</p>
          ) : (
            <WriteAccessReason workspace={workspace} />
          )}
          {need.repositories.length ? (
            <p>
              Select{" "}
              {need.repositories.length === 1
                ? "this source repository"
                : "these source repositories"}{" "}
              too: {shortList(need.repositories)}.
            </p>
          ) : null}
        </NeedItem>
      )
    }
    case "graph_failed":
      return (
        <NeedItem
          title="The knowledge graph did not load"
          action={
            <Button
              variant={variant}
              size="sm"
              isPending={retryGraph.isPending}
              onPress={() => retryGraph.mutate()}
            >
              Try again
            </Button>
          }
        >
          <HydrateFailureReason
            orgSlug={orgSlug}
            hydrateError={workspace.hydrateError}
            sentence="Try again. If it fails again, change the repository under Repository."
            tone="muted"
          />
        </NeedItem>
      )
    case "source_access":
      return (
        <NeedItem
          title={
            need.repositories.length === 1
              ? `ctxpipe cannot read ${need.repositories[0]}`
              : `ctxpipe cannot read ${need.repositories.length} source repositories`
          }
          stops={need.stops}
          action={
            <GiveAccessOnGithub
              orgSlug={orgSlug}
              workspaceSlug={workspace.slug}
              connectionId={need.connectionId}
              checking={check.isPending}
              variant={variant}
              onReturn={() => check.mutate()}
            />
          }
          onShowDetails={details("sources")}
        >
          <p>
            The GitHub App has no access to {shortList(need.repositories)}. An
            owner of the GitHub account can give access. Keep the repositories
            that are already selected on GitHub. This page updates after the
            fix.
          </p>
        </NeedItem>
      )
    case "upgrade":
      return (
        <UpgradeNeed
          {...props}
          item={need.item}
          agentButton={agentButton}
          onShowDetails={details("upgrades")}
        />
      )
    case "source_connection": {
      const [first] = need.sources
      const provider = first.provider
        ? sourceProviderLabel(first.provider)
        : "source"
      const [detail, ...others] = [
        ...new Set(need.sources.flatMap((source) => source.statusDetail ?? [])),
      ]
      return (
        <NeedItem
          title={
            first.status === "connection_missing"
              ? `${provider} is not connected`
              : `ctxpipe lost access to ${provider}`
          }
          action={
            <Button variant={variant} size="sm" href={`/${orgSlug}/connectors`}>
              Open Connectors
            </Button>
          }
          onShowDetails={details("sources")}
        >
          <p>
            {detail && !others.length ? `${detail.replace(/\.$/, "")}. ` : null}
            {need.sources.length === 1
              ? "1 source does not update"
              : `${need.sources.length} sources do not update`}{" "}
            {first.status === "connection_missing"
              ? "until you connect it again."
              : "until the access is back."}
          </p>
        </NeedItem>
      )
    }
    case "source_files":
      return (
        <NeedItem
          title={
            need.files.length === 1
              ? "1 source file is not valid"
              : `${need.files.length} source files are not valid`
          }
          action={agentButton(
            `ctxpipe cannot read these source files: ${need.files
              .map((file) =>
                file.detail ? `${file.path} (${file.detail})` : file.path,
              )
              .join(
                ", ",
              )}. Fix each file as its cause says, then open the change.`,
          )}
          onShowDetails={details("sources")}
        >
          <p>ctxpipe does not read these sources until you fix the files.</p>
          <NeedFiles files={need.files} />
        </NeedItem>
      )
    case "source_merges": {
      const [url, ...more] = need.urls
      return (
        <NeedItem
          title={`Merge ${count(need.changes, "source change")}`}
          action={
            url && !more.length ? (
              <Button
                variant={variant}
                size="sm"
                href={url}
                target="_blank"
                rel="noreferrer"
              >
                Open pull request
              </Button>
            ) : (
              <Button variant={variant} size="sm" onPress={details("sources")}>
                Show the pull requests
              </Button>
            )
          }
        >
          <p>
            {need.changes === 1 ? "The change applies" : "The changes apply"}{" "}
            after you merge{" "}
            {need.urls.length === 1 ? "the pull request" : "the pull requests"}{" "}
            on GitHub.
          </p>
        </NeedItem>
      )
    }
    case "skipped_files": {
      const fixable = need.files.filter(skippedFileFixable)
      return (
        <NeedItem
          title={`ctxpipe skipped ${count(need.files.length, "file")}`}
          action={
            fixable.length ? (
              agentButton(skippedFilesFixPrompt(fixable))
            ) : (
              <Button variant={variant} size="sm" onPress={details("graph")}>
                Show the files
              </Button>
            )
          }
          onShowDetails={fixable.length ? details("graph") : undefined}
        >
          <p>Chat, MCP, search, and the graph do not use them.</p>
          <NeedFiles
            files={need.files.map((file) => ({
              path: file.path,
              detail: skippedFileCopy(file),
            }))}
          />
        </NeedItem>
      )
    }
    case "read_failed":
      return (
        <NeedItem
          title={`Could not load the ${need.part}`}
          action={
            <Button
              variant={variant}
              size="sm"
              onPress={() => state.retry(need.part)}
            >
              Try again
            </Button>
          }
        >
          <p>This list can miss something until they load.</p>
        </NeedItem>
      )
  }
}

/** An upgrade that waits for the user: start it, merge it, or run it again. */
function UpgradeNeed(
  props: NeedsYouProps & {
    item: WorkspaceUpgradeItem
    variant: "primary" | "secondary"
    agentButton: (prompt: string) => ReactNode
    onShowDetails: () => void
  },
) {
  const { item, state, variant } = props
  const action = (
    <UpgradeAction
      orgSlug={props.orgSlug}
      workspaceSlug={props.workspace.slug}
      item={item}
      formatVersion={state.formatVersion}
      variant={variant}
    />
  )
  if (item.status === "pr_open")
    return (
      <NeedItem
        title={`Merge the pull request: ${item.title}`}
        action={
          item.pullRequest ? (
            <Button
              variant={variant}
              size="sm"
              href={item.pullRequest.url}
              target="_blank"
              rel="noreferrer"
            >
              Open pull request
            </Button>
          ) : (
            action
          )
        }
        onShowDetails={props.onShowDetails}
      >
        <p>
          Nothing changes until you merge it on GitHub. ctxpipe does the rest
          after the merge, and this page updates by itself.
        </p>
      </NeedItem>
    )
  if (item.status === "failed") {
    const failure = item.failure ? upgradeFailureCopy(item.failure) : null
    return (
      <NeedItem
        title={upgradeFailedTitle(item)}
        action={
          (failure?.agent
            ? props.agentButton(upgradeFailedItemPrompt(item))
            : null) ?? action
        }
        onShowDetails={props.onShowDetails}
      >
        {/* An access problem that is still there has its own item. */}
        {failure?.link ? (
          <p>
            {failure.reason} ctxpipe finds no access problem now, so start it
            again.
          </p>
        ) : failure ? (
          <p>
            {failure.reason} {failure.action}
          </p>
        ) : (
          <p>{item.failureReason ?? "ctxpipe gives no reason."}</p>
        )}
      </NeedItem>
    )
  }
  if (item.status === "blocked") {
    const blocked = upgradeBlockedCopy(item, state.formatVersion)
    const accessBack = item.blockedReason === "write_access"
    return (
      <NeedItem
        title={accessBack ? item.title : blocked.title}
        action={action}
        onShowDetails={props.onShowDetails}
      >
        <p>
          {accessBack
            ? "ctxpipe has write access now. Check again to continue."
            : blocked.body}
        </p>
      </NeedItem>
    )
  }
  return (
    <NeedItem
      title={item.title}
      action={action}
      onShowDetails={props.onShowDetails}
    >
      <p>{upgradeDescription(item)}</p>
    </NeedItem>
  )
}
