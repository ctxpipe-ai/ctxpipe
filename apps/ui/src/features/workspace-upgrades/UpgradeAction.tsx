import { useMutation, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"
import { toast } from "sonner"

import { AlertDialog } from "@/components/ui/AlertDialog"
import { Button } from "@/components/ui/Button"
import { Modal } from "@/components/ui/Modal"
import { useIsOrgAdmin } from "@/lib/org-member-role"

import {
  cancelWorkspaceUpgrade,
  checkWorkspaceUpgradesAndWait,
  type WorkspaceUpgradeItem,
  type WorkspaceUpgrades,
  workspaceUpgradeKeys,
} from "./queries"
import {
  MEMBER_ASK_ADMIN,
  upgradeCanCancel,
  upgradeCanCheck,
  upgradeCanStart,
  upgradeStartsAgain,
} from "./upgrade-copy"
import { upgradeFailureAllowsStartAgain } from "./upgrade-failure"
import { upgradeCheckResult } from "./upgrade-progress"
import { useStartWorkspaceUpgrade } from "./use-start-upgrade"

/**
 * The one action of an upgrade now: start it, start it again, check it again,
 * or cancel a re-ingestion. A member sees "Ask an admin", and an item that
 * only waits shows nothing. The Upgrades row and the list of what needs the
 * user both use it, so an upgrade has the same button in each place.
 */
export function UpgradeAction(props: {
  orgSlug: string
  workspaceSlug: string
  item: WorkspaceUpgradeItem
  /** The format that ctxpipe read last. */
  formatVersion: number | null
  variant: "primary" | "secondary"
}) {
  const { orgSlug, workspaceSlug, item, formatVersion, variant } = props
  const isAdmin = useIsOrgAdmin(orgSlug)
  const queryClient = useQueryClient()
  const start = useStartWorkspaceUpgrade(orgSlug, workspaceSlug, item)
  const invalidate = () =>
    Promise.all([
      queryClient.invalidateQueries({
        queryKey: workspaceUpgradeKeys.list(orgSlug, workspaceSlug),
      }),
      queryClient.invalidateQueries({
        queryKey: workspaceUpgradeKeys.pending(orgSlug),
      }),
    ])
  const cancel = useMutation({
    mutationFn: () => cancelWorkspaceUpgrade(orgSlug, workspaceSlug, item.key),
    onSuccess: () => {
      toast.success(
        "The re-ingestion is canceled. ctxpipe makes no more model calls for it.",
      )
    },
    onError: (error: Error) => {
      toast.error(error.message)
    },
    onSettled: invalidate,
  })
  const check = useMutation({
    mutationFn: () =>
      checkWorkspaceUpgradesAndWait(
        queryClient,
        orgSlug,
        workspaceSlug,
        item.key,
      ),
    onSuccess: (result) => {
      if (result === "pending") {
        toast.message(
          "ctxpipe has not finished the check yet. This page shows the result when it does.",
        )
        return
      }
      const found = queryClient
        .getQueryData<WorkspaceUpgrades>(
          workspaceUpgradeKeys.list(orgSlug, workspaceSlug),
        )
        ?.items.find(({ key }) => key === item.key)
      toast.success(
        (found && upgradeCheckResult(found, formatVersion)) ??
          "ctxpipe checked the Workspace. The upgrade is not pending any more.",
      )
    },
    onError: (error: Error) => {
      toast.error(
        `${error.message.replace(/\.$/, "")}. Press Check again to try again.`,
      )
    },
    onSettled: invalidate,
  })

  const cancels = upgradeCanCancel(item)
  const checks = upgradeCanCheck(item)
  const starts = upgradeCanStart(item) && upgradeFailureAllowsStartAgain(item)
  // The role loads: no action shows.
  if (isAdmin === null) return null
  if (!isAdmin)
    return upgradeCanStart(item) || (checks && item.status === "blocked") ? (
      <p className="type-meta text-muted-foreground">{MEMBER_ASK_ADMIN}</p>
    ) : null
  if (cancels)
    return (
      <CancelUpgradeButton
        item={item}
        isCanceling={cancel.isPending}
        onCancel={() => cancel.mutate()}
      />
    )
  if (checks)
    return (
      <Button
        variant={variant}
        size="sm"
        isPending={check.isPending}
        onPress={() => check.mutate()}
        aria-label={`Check again: ${item.title}`}
      >
        Check again
      </Button>
    )
  if (!starts) return null
  const label = upgradeStartsAgain(item)
    ? "Start again"
    : item.kind === "reingest"
      ? "Start the re-ingestion"
      : "Start the upgrade"
  return (
    <Button
      variant={variant}
      size="sm"
      isPending={start.isPending}
      onPress={() => start.mutate()}
      aria-label={`${label}: ${item.title}`}
    >
      {label}
    </Button>
  )
}

/**
 * The Cancel action of a queued or running re-ingestion, with a confirm
 * step: a cancel stops the run, and a new start runs the repositories that
 * did not finish again.
 */
function CancelUpgradeButton(props: {
  item: WorkspaceUpgradeItem
  isCanceling: boolean
  onCancel: () => void
}) {
  const [isOpen, setOpen] = useState(false)
  return (
    <>
      <Button
        variant="secondary"
        size="sm"
        isPending={props.isCanceling}
        onPress={() => setOpen(true)}
        aria-label={`Cancel: ${props.item.title}`}
      >
        Cancel
      </Button>
      <Modal isOpen={isOpen} onOpenChange={setOpen} isDismissable>
        <AlertDialog
          title="Cancel the re-ingestion?"
          variant="destructive"
          actionLabel="Cancel re-ingestion"
          cancelLabel="Keep running"
          onAction={props.onCancel}
        >
          ctxpipe stops the run now. It makes no more model calls and publishes
          nothing more from this run. A repository that already finished keeps
          its new knowledge. You can start the re-ingestion again later.
        </AlertDialog>
      </Modal>
    </>
  )
}
