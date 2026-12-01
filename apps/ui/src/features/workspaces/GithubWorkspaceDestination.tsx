"use client"

import { IconChevronRight, IconFolder, IconPlus } from "@tabler/icons-react"
import { useQuery } from "@tanstack/react-query"
import { Button as RACButton } from "react-aria-components"

import { Button } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"
import {
  Skeleton,
  SkeletonCapLine,
  SkeletonText,
  useSkeletonHold,
} from "@/components/ui/Skeleton"
import { TitleBlock } from "@/components/ui/TitleBlock"
import { githubRepoFullNameFromGitUrl } from "@/features/repositories/github-web-url"
import { focusVisibleClassName } from "@/lib/focus-styles"
import { cn } from "@/lib/utils"

import { workspaceListOptions } from "./queries"
import type { Workspace } from "./types"

type GithubWorkspaceDestinationProps = {
  variant?: "page" | "onboarding"
  status: "loading" | "error" | "ready"
  workspaces: Workspace[]
  onCreateWorkspace: () => void
  onSelectWorkspace: (workspace: Workspace) => void
  onClose: () => void
  onRetry?: () => void
}

function workspaceRepoLine(workspace: Workspace): string {
  return (
    githubRepoFullNameFromGitUrl(workspace.workspaceRepositoryUrl) ??
    workspace.workspaceRepositoryUrl
  )
}

/**
 * The step after the user connects GitHub: create a new Workspace, open an
 * existing one to add repositories, or close the wizard. It shows on the
 * GitHub setup page and in onboarding (`variant`). It gets the Workspace list as
 * props; use `GithubWorkspaceDestinationFromApi` to load the list.
 */
export function GithubWorkspaceDestination({
  variant = "page",
  status,
  workspaces,
  onCreateWorkspace,
  onSelectWorkspace,
  onClose,
  onRetry,
}: GithubWorkspaceDestinationProps) {
  const onboarding = variant === "onboarding"
  const empty = status === "ready" && workspaces.length === 0
  const description = empty
    ? "Create a workspace to add repositories, or close the wizard."
    : "Create a new workspace, add repositories to an existing one, or close the wizard."

  const loading = useSkeletonHold(status === "loading")
  return (
    <div className={cn("w-full", onboarding && "mx-auto max-w-2xl text-left")}>
      {onboarding ? (
        // TitleBlock has no onboarding size: the onboarding title is 30 to
        // 36 px, as on the other onboarding slides.
        <div className="flex flex-col gap-pair">
          <h1 className="trim-cap text-3xl font-semibold text-zinc-100 sm:text-4xl">
            GitHub is connected
          </h1>
          <p className="max-w-prose type-body text-muted-foreground">
            {description}
          </p>
        </div>
      ) : (
        <TitleBlock
          size="page"
          title="GitHub is connected"
          description={description}
        />
      )}

      {loading ? (
        <div className="mt-group space-y-group">
          {/* The box of the "Create workspace" button and the workspace cards. */}
          <div aria-busy className="space-y-group">
            <span className="sr-only">Loading workspaces</span>
            <Skeleton className="block h-9 w-44 rounded-md" />
            <div className="space-y-2">
              {[0, 1, 2].map((row) => (
                <div
                  key={row}
                  className="flex items-center gap-3 rounded-md border border-transparent p-4"
                >
                  <Skeleton className="size-9 shrink-0" />
                  <div className="flex min-w-0 flex-1 flex-col gap-pair">
                    <SkeletonCapLine
                      className="type-heading"
                      boneClassName="w-40"
                    />
                    <SkeletonText
                      className="font-mono type-meta trim-none"
                      boneClassName="w-56"
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
          <Button variant="quiet" edge="start" onPress={onClose}>
            Close wizard
          </Button>
        </div>
      ) : null}

      {status === "error" ? (
        <div className="mt-group space-y-group">
          <InlineAlert
            variant="error"
            title="Could not load workspaces"
            actions={
              onRetry ? (
                <Button
                  variant="outline"
                  className="rounded-md"
                  onPress={onRetry}
                >
                  Retry
                </Button>
              ) : null
            }
          >
            Try again, or close the wizard and open a workspace from the
            sidebar.
          </InlineAlert>
          <Button variant="quiet" edge="start" onPress={onClose}>
            Close wizard
          </Button>
        </div>
      ) : null}

      {status === "ready" && empty ? (
        <div className="mt-group flex flex-col items-start gap-related">
          <Button variant="primary" onPress={onCreateWorkspace}>
            <IconPlus className="text-current" aria-hidden />
            Create workspace
          </Button>
          <Button variant="quiet" edge="start" onPress={onClose}>
            Close wizard
          </Button>
        </div>
      ) : null}

      {status === "ready" && workspaces.length > 0 ? (
        <div className="mt-group space-y-group">
          <Button
            variant="outline"
            className="rounded-md"
            onPress={onCreateWorkspace}
          >
            <IconPlus className="text-current" aria-hidden />
            Create workspace
          </Button>

          <ul className="space-y-2" aria-label="Existing workspaces">
            {workspaces.map((workspace) => (
              <li key={workspace.id}>
                <RACButton
                  className={cn(
                    "flex w-full items-center gap-3 rounded-md border border-border bg-card/40 p-4 text-left transition-colors",
                    "hover:border-teal-400/40 hover:bg-foreground/[0.03]",
                    focusVisibleClassName,
                  )}
                  onPress={() => onSelectWorkspace(workspace)}
                >
                  <span className="ctx-node size-9 shrink-0" aria-hidden>
                    <IconFolder
                      className="size-4 text-muted-foreground"
                      aria-hidden
                    />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-pair">
                    <span className="type-heading text-foreground">
                      {workspace.displayName}
                    </span>
                    <span className="truncate font-mono type-meta trim-none text-muted-foreground">
                      {workspaceRepoLine(workspace)}
                    </span>
                  </span>
                  {/* The row opens the settings of this Workspace. */}
                  <IconChevronRight
                    className="size-4 shrink-0 text-muted-foreground"
                    aria-hidden
                  />
                </RACButton>
              </li>
            ))}
          </ul>

          <Button variant="quiet" edge="start" onPress={onClose}>
            Close wizard
          </Button>
        </div>
      ) : null}
    </div>
  )
}

/**
 * `GithubWorkspaceDestination` with the Workspace list of the organization
 * loaded from the API. Use it in a page; use the other one in a story or
 * test.
 */
export function GithubWorkspaceDestinationFromApi(props: {
  orgSlug: string
  variant?: "page" | "onboarding"
  onCreateWorkspace: () => void
  onSelectWorkspace: (workspace: Workspace) => void
  onClose: () => void
}) {
  const { orgSlug, variant, onCreateWorkspace, onSelectWorkspace, onClose } =
    props
  const listQuery = useQuery(workspaceListOptions(orgSlug))

  const status = listQuery.isError
    ? "error"
    : listQuery.isPending
      ? "loading"
      : "ready"

  return (
    <GithubWorkspaceDestination
      variant={variant}
      status={status}
      workspaces={listQuery.data?.items ?? []}
      onCreateWorkspace={onCreateWorkspace}
      onSelectWorkspace={onSelectWorkspace}
      onClose={onClose}
      onRetry={() => void listQuery.refetch()}
    />
  )
}
