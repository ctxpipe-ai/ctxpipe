type SetupStatus = {
  status: "installed" | "revoked"
  webhookConfigured: boolean
}

/**
 * A connection holds auth only (ADR-050, ADR-088): paste a key, add the
 * webhook for live updates, then add incident.io to Workspaces.
 */
export const INCIDENT_IO_SETUP_STEPS = [
  { id: "connect", label: "Connect incident.io" },
  { id: "webhook", label: "Add the webhook" },
  { id: "workspaces", label: "Add to Workspaces" },
] as const

type IncidentIoSetupStep =
  | (typeof INCIDENT_IO_SETUP_STEPS)[number]["id"]
  | "done"

export function getIncidentIoSetupStep(
  status: SetupStatus | undefined,
  progress: {
    workspacesDone: boolean
    /** The admin opened setup to paste the signing secret again. */
    replaceWebhook: boolean
  },
): IncidentIoSetupStep {
  if (!status || status.status === "revoked") return "connect"
  if (!status.webhookConfigured || progress.replaceWebhook) return "webhook"
  return progress.workspacesDone ? "done" : "workspaces"
}

/** The card action: finish the setup, or Manage once it is complete. */
export function getIncidentIoCardCtaLabel(status: SetupStatus): string {
  if (status.status === "revoked") return "Reconnect incident.io"
  // As on the other cards, Manage opens the Workspaces step of the setup.
  return status.webhookConfigured ? "Manage" : "Add the webhook"
}
