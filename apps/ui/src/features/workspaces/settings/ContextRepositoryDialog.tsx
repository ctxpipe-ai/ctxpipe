import { useMutation, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"

import { Dialog } from "@/components/ui/Dialog"
import { Modal } from "@/components/ui/Modal"
import { TitleBlock } from "@/components/ui/TitleBlock"

import { updateWorkspace, workspaceKeys } from "../queries"
import type { WorkspaceDetail } from "../types"
import {
  type WorkspaceRepositoryChoice,
  WorkspaceRepositoryPicker,
} from "../WorkspaceRepositoryPicker"

/**
 * The dialog that selects the repository of a Workspace. The Repository row
 * opens it to move the Workspace, and the list of what needs the user opens
 * it when ctxpipe cannot reach the repository.
 */
export function ContextRepositoryDialog(props: {
  orgSlug: string
  workspace: WorkspaceDetail
  isOpen: boolean
  onOpenChange: (isOpen: boolean) => void
}) {
  const { orgSlug, workspace } = props
  const queryClient = useQueryClient()
  const relink = useMutation({
    mutationFn: (choice: WorkspaceRepositoryChoice) =>
      updateWorkspace(orgSlug, workspace.slug, {
        workspaceRepositoryUrl: choice.gitUrl,
        githubConnectionId: choice.githubConnectionId ?? null,
        source: choice.source,
        rootPath: choice.rootPath,
      }),
    onSuccess: () => {
      props.onOpenChange(false)
      void queryClient.invalidateQueries({
        queryKey: workspaceKeys.list(orgSlug),
      })
      void queryClient.invalidateQueries({
        queryKey: workspaceKeys.detail(orgSlug, workspace.slug),
      })
      toast.success("Workspace repository updated")
    },
  })
  return (
    <Modal
      isOpen={props.isOpen}
      onOpenChange={(isOpen) => {
        props.onOpenChange(isOpen)
        if (!isOpen) relink.reset()
      }}
      isDismissable={!relink.isPending}
      size="medium"
      placement="top"
    >
      <Dialog>
        <TitleBlock
          size="dialog"
          title="Context repository"
          description="You keep this Workspace and its conversations. Files in the old repository stay where they are."
        />
        <div className="mt-group">
          <WorkspaceRepositoryPicker
            orgSlug={orgSlug}
            currentUrl={workspace.workspaceRepositoryUrl}
            currentRootPath={workspace.rootPath}
            submitLabel="Save"
            pending={relink.isPending}
            error={relink.error?.message ?? null}
            onSubmit={(choice) => relink.mutate(choice)}
          />
        </div>
      </Dialog>
    </Modal>
  )
}
