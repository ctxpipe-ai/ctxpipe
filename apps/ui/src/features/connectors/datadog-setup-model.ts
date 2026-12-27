type SetupStatus = { status: "installed" | "revoked" }

/**
 * A connection holds auth only (ADR-050, ADR-087): paste an access token,
 * then add Datadog to Workspaces.
 */
export const DATADOG_SETUP_STEPS = [
  { id: "connect", label: "Connect Datadog" },
  { id: "workspaces", label: "Add to Workspaces" },
] as const

type DatadogSetupStep = (typeof DATADOG_SETUP_STEPS)[number]["id"] | "done"

export function getDatadogSetupStep(
  status: SetupStatus | undefined,
  progress: {
    workspacesDone: boolean
    /** The admin opened setup to replace the token. */
    replaceToken: boolean
  },
): DatadogSetupStep {
  if (!status || status.status === "revoked" || progress.replaceToken)
    return "connect"
  return progress.workspacesDone ? "done" : "workspaces"
}
