import { IconAlertTriangle } from "@tabler/icons-react"

import { Button } from "@/components/ui/Button"
import { warningSurface } from "@/components/ui/InlineAlert"
import { githubRepoFullNameFromGitUrl } from "@/features/repositories/github-web-url"
import { sourceProviderLabel } from "@/features/workspace-sources/source-provider-ui"
import { plural } from "@/lib/format"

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
import { NeedFiles, NeedItem, shortList } from "./NeedItem"
import { PlanNeed } from "./PlanNeed"
import type { SettingsPart } from "./SettingsRows"
import { UpgradeNeed } from "./UpgradeNeed"
import type { useWorkspaceNeeds } from "./use-workspace-needs"
import { sourceFilesFixPrompt, type WorkspaceNeed } from "./workspace-needs"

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
    // The one warning signal of the page. It has the surface of an
    // `InlineAlert`, but it is a section: it holds a list with headings, and a
    // `role="alert"` would read all of it aloud each time that it changes.
    <section
      aria-labelledby="workspace-needs-you"
      className={`rounded-md border px-5 pt-5 ${warningSurface}`}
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
          orgSlug={orgSlug}
          workspaceSlug={workspace.slug}
          need={need}
          formatVersion={state.upgrades.formatVersion}
          variant={variant}
          agentButton={agentButton}
          onShowDetails={details("upgrades")}
        />
      )
    case "ingestion_paused":
    case "source_limit":
      return (
        <PlanNeed
          orgSlug={orgSlug}
          need={need}
          variant={variant}
          onShowDetails={details("sources")}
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
    case "source_files": {
      const files = [...new Set(need.files.flatMap(({ file }) => file ?? []))]
      const byHand = need.files.filter(({ file }) => file === null)
      return (
        <NeedItem
          title={
            need.files.length === 1
              ? "1 source file is not valid"
              : `${need.files.length} source files are not valid`
          }
          action={
            (files.length
              ? agentButton(sourceFilesFixPrompt(files))
              : null) ?? (
              <Button variant={variant} size="sm" onPress={details("sources")}>
                Show the files
              </Button>
            )
          }
          onShowDetails={files.length ? details("sources") : undefined}
        >
          <p>ctxpipe does not read these sources until you fix the files.</p>
          <NeedFiles files={need.files} />
          {byHand.length ? (
            <p>
              The agent cannot fix {shortList(byHand.map(({ path }) => path))}.
              Change {byHand.length === 1 ? "this file" : "these files"} in Git.
            </p>
          ) : null}
        </NeedItem>
      )
    }
    case "source_merges": {
      const [url, ...more] = need.urls
      return (
        <NeedItem
          title={`Merge ${plural(need.changes, "source change")}`}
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
    case "skipped_files":
      return (
        <NeedItem
          title={`ctxpipe skipped ${plural(need.files.length, "file")}`}
          action={agentButton(
            skippedFilesFixPrompt(need.files.filter(skippedFileFixable)),
          )}
          onShowDetails={details("graph")}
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
