import {
  IconCircleCheck,
  IconClock,
  IconGitBranch,
  IconGitPullRequest,
} from "@tabler/icons-react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"
import { toast } from "sonner"

import { Button } from "@/components/ui/Button"
import { InlineAlert } from "@/components/ui/InlineAlert"
import {
  githubRepoFullNameFromGitUrl,
  githubWebUrl,
} from "@/features/repositories/github-web-url"
import { focusVisibleClassName } from "@/lib/focus-styles"
import { cn } from "@/lib/utils"

import { updateWorkspace, workspaceKeys } from "../queries"
import { normalizeRootFolder, rootFolderError } from "../rootFolder"
import type { WorkspaceDetail } from "../types"
import { WorkspaceRootFolderField } from "../WorkspaceRootFolderField"
import { WriteAccessReason } from "../WriteAccessFix"
import { SettingsCard, type SettingsRow } from "./SettingsCard"
import { useWriteAccess } from "./use-write-access"

const accessTone = {
  writable: "ok",
  pull_request: "ok",
  pending: "working",
  read_only: "attention",
  check_failed: "attention",
} as const

/**
 * The repository of the Workspace: which one, can ctxpipe push to it, and
 * the root folder. The context repository dialog changes the repository.
 */
export function RepositoryCard(props: {
  orgSlug: string
  workspace: WorkspaceDetail
  row: SettingsRow
  /** Opens the context repository dialog. */
  onChangeRepository: () => void
}) {
  const { orgSlug, workspace } = props
  const queryClient = useQueryClient()
  const [rootFolder, setRootFolder] = useState(workspace.rootPath ?? "")
  const rootFolderChanged =
    normalizeRootFolder(rootFolder) !== (workspace.rootPath ?? "")
  const canSaveRootFolder =
    rootFolderChanged && rootFolderError(rootFolder) === null
  const access = useWriteAccess(workspace)

  const invalidate = () => {
    void queryClient.invalidateQueries({
      queryKey: workspaceKeys.list(orgSlug),
    })
    void queryClient.invalidateQueries({
      queryKey: workspaceKeys.detail(orgSlug, workspace.slug),
    })
  }

  const rootFolderMutation = useMutation({
    mutationFn: () =>
      updateWorkspace(orgSlug, workspace.slug, {
        rootPath: normalizeRootFolder(rootFolder),
      }),
    onSuccess: (updated) => {
      setRootFolder(updated.rootPath)
      invalidate()
      toast.success("Root folder saved")
    },
    onError: (error: Error) => {
      toast.error(error.message)
    },
  })

  const repoTitle =
    githubRepoFullNameFromGitUrl(workspace.workspaceRepositoryUrl) ??
    workspace.workspaceRepositoryUrl
  const repoWebUrl = githubWebUrl(workspace.workspaceRepositoryUrl)

  return (
    <SettingsCard
      part="repository"
      description="The GitHub repository of this Workspace, its root folder, and the write access."
      state={
        access.stalled
          ? { label: "Still checking write access", tone: "neutral" }
          : { label: access.label, tone: accessTone[access.tone] }
      }
      row={props.row}
      footer={
        <Button
          type="submit"
          form="workspace-settings-root-folder"
          variant="primary"
          aria-label="Save root folder"
          isPending={rootFolderMutation.isPending}
          isDisabled={!canSaveRootFolder}
        >
          Save
        </Button>
      }
    >
      <div className="flex flex-col gap-related">
        <div className="flex items-center gap-3">
          <span
            className="ctx-node size-8 shrink-0 rounded-md text-muted-foreground"
            aria-hidden
          >
            <IconGitBranch className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate type-body trim-none text-foreground">
              {repoTitle}
            </p>
            {repoWebUrl ? (
              <a
                href={repoWebUrl}
                target="_blank"
                rel="noreferrer"
                className={cn(
                  "block truncate rounded-md type-meta trim-none text-muted-foreground hover:text-foreground",
                  focusVisibleClassName,
                )}
              >
                {workspace.workspaceRepositoryUrl}
              </a>
            ) : (
              <p className="truncate font-mono type-meta trim-none text-muted-foreground">
                {workspace.workspaceRepositoryUrl}
              </p>
            )}
          </div>
          <Button
            variant="quiet"
            size="sm"
            edge="end"
            className="shrink-0"
            aria-label="Change the context repository"
            onPress={props.onChangeRepository}
          >
            Change
          </Button>
        </div>

        <WriteAccessLine access={access} workspace={workspace} />

        <form
          id="workspace-settings-root-folder"
          className="max-w-md"
          onSubmit={(event) => {
            event.preventDefault()
            if (canSaveRootFolder) rootFolderMutation.mutate()
          }}
        >
          <WorkspaceRootFolderField
            value={rootFolder}
            onChange={setRootFolder}
            isDisabled={rootFolderMutation.isPending}
          />
        </form>
      </div>
    </SettingsCard>
  )
}

/**
 * Write access in one line: what ctxpipe can do, or the cause of a problem.
 * The list at the top of the page has the fix.
 */
function WriteAccessLine(props: {
  access: ReturnType<typeof useWriteAccess>
  workspace: WorkspaceDetail
}) {
  const { access } = props
  const title = access.stalled
    ? "Still checking write access"
    : access.tone === "pull_request"
      ? access.label
      : null
  const text = access.stalled
    ? "The check takes longer than usual."
    : access.tone === "writable"
      ? "ctxpipe can push to this repository."
      : access.tone === "pending"
        ? "ctxpipe checks write access now."
        : access.description
  if (access.needsYou) {
    // The row is the frame, so the problem has no second one.
    return (
      <InlineAlert variant="warning" framed={false} title={access.label}>
        <span className="sr-only">Write access: </span>
        <WriteAccessReason workspace={props.workspace} />
      </InlineAlert>
    )
  }
  return (
    <div
      role={access.stalled ? "status" : undefined}
      className="flex items-start gap-2 rounded-md bg-white/[0.03] p-3"
    >
      {access.stalled ? (
        <IconClock className="cap-icon text-muted-foreground" aria-hidden />
      ) : access.tone === "pull_request" ? (
        <IconGitPullRequest
          className="cap-icon text-muted-foreground"
          aria-hidden
        />
      ) : access.tone === "pending" ? (
        <span aria-hidden className="cap-icon flex items-center justify-center">
          <span className="ctx-status-pulse size-1.5 rounded-full bg-zinc-400" />
        </span>
      ) : (
        <IconCircleCheck className="cap-icon text-teal-300" aria-hidden />
      )}
      <p className="flex flex-col gap-pair text-muted-foreground">
        <span className="sr-only">Write access: </span>
        {title ? (
          <span className="type-body text-foreground">{title}</span>
        ) : null}
        <span className="type-body">{text}</span>
      </p>
    </div>
  )
}
