type SetupStatus = {
  status: "installed" | "revoked"
  webhookConfigured: boolean
}

/**
 * The setup of a connector whose admin pastes a credential and then adds the
 * webhook by hand (Buildkite, incident.io). A connection holds auth only
 * (ADR-050), so the last step adds it to Workspaces.
 */
export const webhookSetupSteps = (name: string) =>
  [
    { id: "connect", label: `Connect ${name}` },
    { id: "webhook", label: "Add the webhook" },
    { id: "workspaces", label: "Add to Workspaces" },
  ] as const

type WebhookSetupStep =
  | ReturnType<typeof webhookSetupSteps>[number]["id"]
  | "done"

export function getWebhookSetupStep(
  status: SetupStatus | undefined,
  progress: {
    workspacesDone: boolean
    /** The admin opened setup to paste the webhook secret again. */
    replaceWebhook: boolean
  },
): WebhookSetupStep {
  if (!status || status.status === "revoked") return "connect"
  if (!status.webhookConfigured || progress.replaceWebhook) return "webhook"
  return progress.workspacesDone ? "done" : "workspaces"
}

/** The card action: finish the setup, or Manage once it is complete. */
export function getWebhookCardCtaLabel(
  name: string,
  status: SetupStatus,
): string {
  if (status.status === "revoked") return `Reconnect ${name}`
  // As on the other cards, Manage opens the Workspaces step of the setup.
  return status.webhookConfigured ? "Manage" : "Add the webhook"
}
