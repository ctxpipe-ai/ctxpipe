type SetupStatus = { status: "installed" | "revoked" }

/**
 * A connection holds auth only (ADR-050, ADR-096): paste a token, then add Snyk to Workspaces.
 */
export const SNYK_SETUP_STEPS = [
  { id: "connect", label: "Connect Snyk" },
  { id: "workspaces", label: "Add to Workspaces" },
] as const

type SnykSetupStep = (typeof SNYK_SETUP_STEPS)[number]["id"] | "done"

export function getSnykSetupStep(
  status: SetupStatus | undefined,
  progress: {
    workspacesDone: boolean
    /** The admin opened setup to replace the token. */
    reconnect: boolean
  },
): SnykSetupStep {
  if (!status || status.status === "revoked" || progress.reconnect)
    return "connect"
  return progress.workspacesDone ? "done" : "workspaces"
}
