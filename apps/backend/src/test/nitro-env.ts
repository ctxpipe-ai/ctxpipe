import { vi } from "vitest"

/**
 * Stubs the settings of the nitro agent sandboxes, with Agent Vault at
 * `vaultAddress`. No setting names a real AWS resource. The caller removes
 * the stubs (`vi.unstubAllEnvs`).
 */
export function stubNitroEnv(vaultAddress: string): void {
  vi.stubEnv("SANDBOX_PROVIDER", "nitro")
  vi.stubEnv("AGENT_SANDBOX_CLUSTER", "agent")
  vi.stubEnv(
    "AGENT_SANDBOX_TASK_DEFINITION",
    "arn:aws:ecs:us-west-2:123456789012:task-definition/agent:1",
  )
  vi.stubEnv("AGENT_SANDBOX_BUCKET", "agent-config")
  vi.stubEnv("AGENT_SANDBOX_CAPACITY_PROVIDER", "agent")
  vi.stubEnv("AGENT_SANDBOX_SUBNET", "subnet-agent")
  vi.stubEnv("AGENT_SANDBOX_SECURITY_GROUP", "sg-agent")
  vi.stubEnv("AGENT_VAULT_ADDR", vaultAddress)
  vi.stubEnv("AGENT_VAULT_OWNER_PASSWORD", "owner-password")
  vi.stubEnv("AUTH_SECRET", "a".repeat(40))
  vi.stubEnv("SANDBOX_CALLBACK_HOST", "backend.test")
}
