import { IconCheck } from "@tabler/icons-react"
import { useQueries } from "@tanstack/react-query"
import { type ReactNode, useEffect, useState } from "react"

import { ExternalLink } from "@/components/ui/ExternalLink"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { pollWhileOk, retryQuery } from "@/lib/api-result"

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

type PullRequestState = {
  url: string
  state:
    | "merged"
    | "open"
    | "checking"
    | "paused"
    | "error"
    | "githubUnavailable"
}

/**
 * Return the state of each pull request in the order of the save.
 * A pull request can leave the open list before the Workspace records its
 * change. It can also close without a merge. Only the source confirms the change.
 */
export function usePullRequestStates(
  orgSlug: string,
  pullRequests: OpenedPullRequest[],
): PullRequestState[] {
  // Read the sources every 5 seconds for at most 15 minutes. A merge in
  // another window or with the GitHub CLI does not make the tab visible, so a
  // read on focus is not sufficient.
  const [expired, setExpired] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setExpired(true), 15 * 60_000)
    return () => clearTimeout(timer)
  }, [])
  const sourceLists = useQueries({
    queries: pullRequests.map((pullRequest) => ({
      ...workspaceSourcesOptions(orgSlug, pullRequest.workspaceSlug),
      refetchOnMount: "always" as const,
      // Allow two retries for a network or server error before polling stops.
      retry: (count: number, error: unknown) =>
        count < 2 && retryQuery(0, error),
      refetchInterval: (query: {
        state: { status: string; data: WorkspaceSourceListResponse | undefined }
      }) =>
        expired || isMerged(pullRequest, query.state.data)
          ? false
          : pollWhileOk(5_000)(query),
    })),
  })
  return pullRequests.map((pullRequest, index) => {
    const { url } = pullRequest
    const query = sourceLists[index]
    const list = query?.data
    // Manage can have a cached list from before the save.
    if (query?.isFetchedAfterMount && isMerged(pullRequest, list))
      return { url, state: "merged" }
    if (query?.isError) return { url, state: "error" }
    if (expired || query?.isPaused) return { url, state: "paused" }
    if (!query?.isFetchedAfterMount || !list) return { url, state: "open" }
    if (list.fileError) return { url, state: "error" }
    if (list.pendingChangesUnavailable)
      return { url, state: "githubUnavailable" }
    if (list.pendingChanges.some((change) => change.pullRequestUrl === url))
      return { url, state: "open" }
    return { url, state: "checking" }
  })
}

/**
 * The content of the last step of a connector setup when the save opened
 * source pull requests: the change applies after each merge. The setup steps
 * frame it as their last item (`ConnectorSetupStepper` `mergeStep`), so the
 * step looks the same for each connector.
 */
export function PullRequestsToMerge(props: {
  states: PullRequestState[]
  /** Replaces the default sentence, for a provider-specific note. */
  detail?: ReactNode
}) {
  const single = props.states.length === 1
  let title: string
  let description: ReactNode
  if (props.states.every((pr) => pr.state === "merged")) {
    title = single ? "Pull request merged" : "Pull requests merged"
    description = "The Workspace sources have the change now."
  } else if (props.states.some((pr) => pr.state === "open")) {
    title = single ? "Merge the pull request" : "Merge the pull requests"
    description =
      props.detail ??
      "After the merge, the source change can take a few minutes to appear."
  } else if (
    props.states.every((pr) => pr.state === "checking" || pr.state === "merged")
  ) {
    title = "Waiting for Workspace sources"
    description = (
      <>
        {single
          ? "After you merge, you can close this dialog."
          : "Merge all open pull requests before you close this dialog."}{" "}
        Changes can take a few minutes to appear.
        {props.detail && <> {props.detail}</>}
      </>
    )
  } else {
    title = "Check Workspace sources"
    description =
      "Merge any open pull requests on GitHub. Then check Sources in Workspace settings."
  }
  // Keep body text beside the monospace link. Only the dot needs the status
  // color here. The setup guide uses smaller, colored labels on their own.
  const status: Record<PullRequestState["state"], ReactNode> = {
    open: single ? null : <span className="text-muted-foreground">Open</span>,
    paused: <span className="text-muted-foreground">Checks paused</span>,
    merged: (
      <span className="flex items-center gap-1 text-muted-foreground">
        <IconCheck className="cap-icon" aria-hidden />
        <span className="type-body">Merged</span>
      </span>
    ),
    checking: (
      <span className="ctx-indexing font-sans text-muted-foreground">
        <span className="ctx-indexing-dot" aria-hidden />
        Checking for changes
      </span>
    ),
    error: (
      <span className="ctx-indexing-failed font-sans text-muted-foreground">
        <span className="ctx-indexing-failed-dot" aria-hidden />
        Could not check sources
      </span>
    ),
    githubUnavailable: (
      <span className="ctx-indexing-failed font-sans text-muted-foreground">
        <span className="ctx-indexing-failed-dot" aria-hidden />
        Could not check GitHub
      </span>
    ),
  }
  return (
    // The `pt-1` centers the first line (one cap high) on the 18 px step
    // marker beside it: (18 - 10) / 2 is 4 px.
    <div
      aria-live="polite"
      className="flex min-w-0 flex-1 flex-col gap-related pt-1"
    >
      <TitleBlock size="step" title={title} description={description} />
      <ul className="flex flex-col gap-pair">
        {props.states.map(({ url, state }) => (
          <li
            key={url}
            className="flex flex-wrap items-center gap-2 text-sm *:type-body [&>a]:wrap-anywhere [&>a]:font-mono"
          >
            <ExternalLink href={url}>
              {url
                .replace(/^https:\/\/github\.com\//, "")
                .replace("/pull/", "#")}
            </ExternalLink>
            {status[state]}
          </li>
        ))}
      </ul>
    </div>
  )
}
