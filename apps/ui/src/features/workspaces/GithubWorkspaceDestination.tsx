"use client"

import {
  IconArrowRight,
  IconBrandGithub,
  IconChevronRight,
  IconFolder,
  IconPlus,
} from "@tabler/icons-react"
import { useQuery } from "@tanstack/react-query"
import { Button as RACButton } from "react-aria-components"

import { Button } from "@/components/ui/Button"
import { Card, CardContent, CardFooter } from "@/components/ui/Card"
import { InlineAlert } from "@/components/ui/InlineAlert"
import {
  SKELETON_ROW_OPACITY,
  Skeleton,
  SkeletonCapLine,
  SkeletonReveal,
  SkeletonText,
  useSkeletonHold,
} from "@/components/ui/Skeleton"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { ConnectorHealthIndicator } from "@/features/connectors/components/ConnectorHealthIndicator"
import { githubRepoFullNameFromGitUrl } from "@/features/repositories/github-web-url"
import { focusVisibleClassName } from "@/lib/focus-styles"
import { cn } from "@/lib/utils"

import { workspaceListOptions } from "./queries"
import type { Workspace } from "./types"

type GithubWorkspaceDestinationProps = {
  status: "loading" | "error" | "ready"
  workspaces: Workspace[]
  onCreateWorkspace: () => void
  onSelectWorkspace: (workspace: Workspace) => void
  onOpenConnectors: () => void
  onRetry: () => void
}

function workspaceRepoLine(workspace: Workspace): string {
  return (
    githubRepoFullNameFromGitUrl(workspace.workspaceRepositoryUrl) ??
    workspace.workspaceRepositoryUrl
  )
}

/**
 * After GitHub connects, show the next step for the first Workspace or let
 * the user open the settings of an existing Workspace to add repositories.
 */
export function GithubWorkspaceDestination({
  status,
  workspaces,
  onCreateWorkspace,
  onSelectWorkspace,
  onOpenConnectors,
  onRetry,
}: GithubWorkspaceDestinationProps) {
  const loading = useSkeletonHold(status === "loading")
  const noWorkspaces = workspaces.length === 0
  const rowClassName = "flex w-full items-center gap-3 rounded-md py-3"
  return (
    <Card className="gap-0">
      {/* CardHeader has no slot for the connection status. */}
      <div
        role="status"
        className="flex items-center justify-between gap-3 border-b border-border px-5 py-4"
      >
        <div className="flex items-center gap-2">
          <IconBrandGithub
            className="-ms-0.5 size-5 text-foreground"
            aria-hidden
          />
          <span className="type-label">GitHub</span>
        </div>
        <ConnectorHealthIndicator health="connected" />
      </div>
      <CardContent className="flex flex-col gap-related py-5">
        {loading ? (
          <div aria-busy className="space-y-related">
            <div className="flex flex-col gap-pair">
              <SkeletonReveal>
                <h1 className="type-title">Loading Workspaces</h1>
              </SkeletonReveal>
              <SkeletonCapLine className="type-body" boneClassName="w-3/4" />
            </div>
            <div className="divide-y divide-border">
              {SKELETON_ROW_OPACITY.map((opacity) => (
                <div key={opacity} className={cn(rowClassName, opacity)}>
                  <Skeleton className="size-9 shrink-0" />
                  <div className="flex min-w-0 flex-1 flex-col gap-pair">
                    <SkeletonCapLine
                      className="type-label"
                      boneClassName="w-32"
                    />
                    <SkeletonText
                      className="font-mono type-meta trim-none"
                      boneClassName="w-44 max-w-full"
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : status === "error" ? (
          <InlineAlert
            variant="error"
            title="Could not load Workspaces"
            actions={
              <Button variant="quiet" edge="start" onPress={onRetry}>
                Retry
              </Button>
            }
          >
            Try again to see which Workspaces you can open.
          </InlineAlert>
        ) : noWorkspaces ? (
          // The next step is the page heading. CardEmpty has no heading level.
          <TitleBlock
            size="page"
            title="Create your first Workspace"
            description="Choose a GitHub repository to store your team’s knowledge. Then link the code you want to ask about."
          />
        ) : (
          <>
            <TitleBlock
              size="page"
              title="Choose a Workspace"
              description="Open settings to add code repositories."
            />
            <ul
              className="divide-y divide-border"
              aria-label="Existing Workspaces"
            >
              {workspaces.map((workspace) => (
                <li key={workspace.id}>
                  <RACButton
                    className={cn(
                      rowClassName,
                      "text-left transition-colors hover:bg-foreground/5",
                      focusVisibleClassName,
                    )}
                    onPress={() => onSelectWorkspace(workspace)}
                  >
                    <span className="ctx-node size-9 shrink-0" aria-hidden>
                      <IconFolder className="size-4 text-muted-foreground" />
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col gap-pair">
                      <span className="type-label text-foreground">
                        {workspace.displayName}
                      </span>
                      <span className="truncate font-mono type-meta trim-none text-muted-foreground">
                        {workspaceRepoLine(workspace)}
                      </span>
                    </span>
                    <IconChevronRight
                      className="size-4 shrink-0 text-muted-foreground"
                      aria-hidden
                    />
                  </RACButton>
                </li>
              ))}
            </ul>
          </>
        )}
      </CardContent>
      <CardFooter className="flex-wrap justify-between gap-2 max-sm:flex-col max-sm:items-stretch">
        {loading ? (
          <Skeleton className="block h-9 rounded-md sm:w-41" />
        ) : status === "ready" ? (
          <Button
            variant={noWorkspaces ? "primary" : "secondary"}
            onPress={onCreateWorkspace}
          >
            {noWorkspaces ? null : <IconPlus aria-hidden />}
            Create Workspace
            {noWorkspaces ? <IconArrowRight aria-hidden /> : null}
          </Button>
        ) : null}
        <Button
          variant="quiet"
          edge="end"
          className="max-sm:me-0 sm:ml-auto"
          onPress={onOpenConnectors}
        >
          Exit to Connectors
        </Button>
      </CardFooter>
    </Card>
  )
}

/**
 * Load the Workspace list for the GitHub setup page.
 */
export function GithubWorkspaceDestinationFromApi(props: {
  orgSlug: string
  onCreateWorkspace: () => void
  onSelectWorkspace: (workspace: Workspace) => void
  onOpenConnectors: () => void
}) {
  const { orgSlug, onCreateWorkspace, onSelectWorkspace, onOpenConnectors } =
    props
  const listQuery = useQuery(workspaceListOptions(orgSlug))

  const status = listQuery.isError
    ? "error"
    : listQuery.isPending
      ? "loading"
      : "ready"

  return (
    <GithubWorkspaceDestination
      status={status}
      workspaces={listQuery.data?.items ?? []}
      onCreateWorkspace={onCreateWorkspace}
      onSelectWorkspace={onSelectWorkspace}
      onOpenConnectors={onOpenConnectors}
      onRetry={() => void listQuery.refetch()}
    />
  )
}
