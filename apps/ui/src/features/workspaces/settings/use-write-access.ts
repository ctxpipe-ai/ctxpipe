import { writeCheckInFlight } from "../projection"
import type { WorkspaceDetail } from "../types"
import { useWriteCheckStall } from "../writeCheckStall"
import { writeStatusLabel } from "../writeStatusLabel"

/** The write access of a Workspace: does it need the user, and how. */
export function useWriteAccess(workspace: WorkspaceDetail) {
  const stall = useWriteCheckStall()
  const label = writeStatusLabel(
    workspace.writeStatus,
    workspace.readOnlyReason,
    workspace.conversationWritable,
  )
  return {
    ...label,
    /** The check runs for too long: the user can start a new one. */
    stalled: stall.stalled && writeCheckInFlight(workspace),
    restartStall: stall.restart,
    needsYou: label.tone === "read_only" || label.tone === "check_failed",
  }
}
