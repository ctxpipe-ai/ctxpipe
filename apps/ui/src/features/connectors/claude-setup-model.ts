type SetupStatus = { status: "installed" | "revoked" }

/**
 * A connection holds auth only (ADR-050, ADR-093): paste a key, then add
 * Claude artifacts to Workspaces.
 */
export const CLAUDE_SETUP_STEPS = [
  { id: "connect", label: "Connect Claude" },
  { id: "workspaces", label: "Add to Workspaces" },
] as const

type ClaudeSetupStep = (typeof CLAUDE_SETUP_STEPS)[number]["id"] | "done"

export function getClaudeSetupStep(
  status: SetupStatus | undefined,
  progress: {
    workspacesDone: boolean
    /** The admin opened setup to replace the key. */
    reconnect: boolean
  },
): ClaudeSetupStep {
  if (!status || status.status === "revoked" || progress.reconnect)
    return "connect"
  return progress.workspacesDone ? "done" : "workspaces"
}
