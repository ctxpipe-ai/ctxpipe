/**
 * A connection holds auth only (ADR-050, ADR-084): paste the credentials of
 * an internal integration, add the webhook URL to it for live updates, then
 * add Sentry to Workspaces.
 */
export const SENTRY_SETUP_STEPS = [
  { id: "connect", label: "Connect Sentry" },
  { id: "webhook", label: "Add the webhook" },
  { id: "workspaces", label: "Add to Workspaces" },
] as const

/** A step that the user can open again from the connector card. */
export type SentrySetupStep = (typeof SENTRY_SETUP_STEPS)[number]["id"]

/**
 * The step to show. `wanted` is the step that the user is at: Sentry does not
 * tell ctxpipe if the webhook is set, so the server status cannot give it.
 */
export function getSentrySetupStep(
  status: "installed" | "revoked" | undefined,
  progress: { wanted: SentrySetupStep; workspacesDone: boolean },
): SentrySetupStep | "done" {
  if (status !== "installed") return "connect"
  if (progress.wanted !== "workspaces") return progress.wanted
  return progress.workspacesDone ? "done" : "workspaces"
}
