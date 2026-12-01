import { Button } from "@/components/ui/Button"
import { Dialog } from "@/components/ui/Dialog"
import { TitleBlock } from "@/components/ui/TitleBlock"

type AtlassianAccountClaimModalContentProps = {
  onCancel: () => void | Promise<void>
  onConfirm: () => void | Promise<void>
}

/** Pending Atlassian account claim (search `pendingAccountClaim`). Used inside the Connectors `Modal`. */
export function AtlassianAccountClaimModalContent({
  onCancel,
  onConfirm,
}: AtlassianAccountClaimModalContentProps) {
  // Not `AlertDialog`: its Cancel only closes, and this Cancel must run the
  // async `onCancel` that drops the pending claim.
  return (
    <Dialog>
      <div className="space-y-related">
        <TitleBlock
          size="dialog"
          title="Connect this Atlassian account?"
          description="This Atlassian account is already linked to another user here."
        />
        <p className="max-w-prose type-body text-muted-foreground">
          If you continue, your current profile will be linked to this Atlassian
          account, and the other user’s Atlassian connection will be unlinked.
        </p>
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onPress={onCancel}>
            No, cancel
          </Button>
          <Button variant="primary" onPress={onConfirm}>
            Yes, use this profile
          </Button>
        </div>
      </div>
    </Dialog>
  )
}
