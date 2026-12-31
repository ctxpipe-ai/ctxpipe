import { z } from "zod"

import {
  agentVaultAccess,
  sweepRunVaults,
} from "../../domain/workspaces/agent-vault.js"
import { RUN_VAULT_TTL_SECONDS } from "../../domain/workspaces/docker-run-vault.js"
import { pruneDockerSandboxHost } from "../../domain/workspaces/docker-sandbox-host-prune.js"
import { AGENT_SESSION_MAX_MS } from "../../domain/workspaces/nitro-contract.js"
import { lockedSandboxProvider } from "../../domain/workspaces/sandbox-provider.js"
import { enqueueWorkflow } from "../client.js"
import { defineWorkflow } from "../defineObservedWorkflow.js"

/**
 * The host prune of a Docker deployment (see `pruneDockerSandboxHost`), and,
 * for each provider, the sweep of the run vaults that no close deleted (one
 * Agent Vault per deployment, so once per window, not once per org). A proxy
 * token has no expiry, so after a crash only the sweep ends it.
 */
export const dockerSandboxHostPrune = defineWorkflow(
  { name: "docker-sandbox-host-prune", schema: z.object({}) },
  async ({ step }) => {
    // First: it needs only Agent Vault, so no failure of the Docker host stops it.
    await step.run({ name: "agent-vault-sweep" }, async () => {
      const access = agentVaultAccess()
      if (!access) return
      // No live run has a vault of this age. The run-token sweep revokes the
      // GitHub tokens. A nitro session keeps its vaults for up to 8 hours.
      const age = access.hosted
        ? AGENT_SESSION_MAX_MS + 10 * 60_000
        : RUN_VAULT_TTL_SECONDS * 1000
      await sweepRunVaults(access, age)
    })
    if ((lockedSandboxProvider() ?? "docker") === "docker")
      await step.run({ name: "prune" }, () => pruneDockerSandboxHost())
  },
)

/**
 * Every org's sweep asks for the prune; runs are keyed by the 5-minute
 * boundary the sweeps retry on, so the host is pruned once per sweep cadence
 * however many orgs sweep in it.
 */
export async function requestDockerSandboxHostPrune(
  now: Date = new Date(),
): Promise<void> {
  const window = Math.floor(now.getTime() / (5 * 60_000))
  await enqueueWorkflow(
    dockerSandboxHostPrune.spec,
    {},
    { idempotencyKey: `docker-sandbox-host-prune:${window}` },
  )
}
