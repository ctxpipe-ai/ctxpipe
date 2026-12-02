import { IconCheck } from "@tabler/icons-react"
import { useQueries } from "@tanstack/react-query"
import { type ReactNode, useState } from "react"

import { ExternalLink } from "@/components/ui/ExternalLink"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { pollWhileOk } from "@/lib/api-result"

import { stableJson } from "./choose-workspaces"
import {
  type WorkspaceSourceListResponse,
  workspaceSourcesOptions,
} from "./queries"
import type { OpenedPullRequest } from "./useAddToWorkspaces"

/**
 * Whether the Workspace sources have the change of a pull request. An add or
 * an edit needs the source with the new scope. A remove needs no source with
 * that id. While the sources file has an error, the sources are not known.
 */
function isMerged(
  pullRequest: OpenedPullRequest,
  list: WorkspaceSourceListResponse | undefined,
) {
  if (!list || list.fileError) return false
  const source = list.items.find((item) => item.path === pullRequest.path)
  return pullRequest.scope === null
    ? !source
    : source !== undefined &&
        stableJson(source.scope) === stableJson(pullRequest.scope)
}

/**
 * Which pull requests of a save are merged, in the order of `pullRequests`.
 * It reads the sources of each Workspace. A pull request is merged when the
 * Workspace sources have its change.
 */
export function usePullRequestMerges(
  orgSlug: string,
  pullRequests: OpenedPullRequest[],
): boolean[] {
  // Read the sources every 5 seconds for at most 15 minutes. A merge in
  // another window or with the GitHub CLI does not make the tab visible, so a
  // read on focus is not sufficient.
  const [pollUntil] = useState(() => Date.now() + 15 * 60_000)
  const sourceLists = useQueries({
    queries: pullRequests.map((pullRequest) => ({
      ...workspaceSourcesOptions(orgSlug, pullRequest.workspaceSlug),
      refetchInterval: (query: {
        state: { status: string; data: WorkspaceSourceListResponse | undefined }
      }) =>
        isMerged(pullRequest, query.state.data) || Date.now() > pollUntil
          ? false
          : pollWhileOk(5_000)(query),
    })),
  })
  return pullRequests.map((pullRequest, index) =>
    isMerged(pullRequest, sourceLists[index]?.data),
  )
}

/**
 * The content of the last step of a connector setup when the save opened
 * source pull requests: the change applies after each merge. The setup steps
 * frame it as their last item (`ConnectorSetupStepper` `mergeStep`), so the
 * step looks the same for each connector.
 */
export function PullRequestsToMerge(props: {
  pullRequests: OpenedPullRequest[]
  /** From `usePullRequestMerges`. */
  merged: readonly boolean[]
  /** Replaces the default sentence, for a provider-specific note. */
  detail?: ReactNode
}) {
  const allMerged = props.merged.every(Boolean)
  const single = props.pullRequests.length === 1
  return (
    // The `pt-1` centers the first line (one cap high) on the 18 px step
    // marker beside it: (18 - 10) / 2 is 4 px.
    <div className="flex min-w-0 flex-1 flex-col gap-related pt-1">
      <TitleBlock
        size="step"
        title={
          allMerged
            ? single
              ? "Pull request merged"
              : "Pull requests merged"
            : single
              ? "Merge the pull request"
              : "Merge the pull requests"
        }
        description={
          allMerged
            ? "The Workspace sources have the change now."
            : (props.detail ?? "The source change applies after the merge.")
        }
      />
      <ul className="flex flex-col gap-pair">
        {props.pullRequests.map((pullRequest, index) => (
          <li
            key={pullRequest.url}
            className="flex items-center gap-2 text-sm *:type-body"
          >
            <ExternalLink href={pullRequest.url}>
              {pullRequest.url
                .replace(/^https:\/\/github\.com\//, "")
                .replace("/pull/", "#")}
            </ExternalLink>
            {props.merged[index] ? (
              <span className="flex items-center gap-1 text-muted-foreground">
                <IconCheck className="cap-icon" aria-hidden />
                <span className="type-body">Merged</span>
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  )
}
