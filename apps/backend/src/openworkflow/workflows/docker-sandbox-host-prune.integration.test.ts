import { HttpResponse, http } from "msw"
import { afterAll, afterEach, expect, it, vi } from "vitest"

import { useMswServer } from "../../../test/msw.js"
import { closeOpenWorkflowClient } from "../client.js"
import { dockerSandboxHostPrune } from "./docker-sandbox-host-prune.js"

const VAULT = "http://agent-vault-sweep.test"
const HOUR = 3600_000

const deleted: string[] = []
const created = (name: string, hoursAgo: number) => ({
  name,
  created_at: new Date(Date.now() - hoursAgo * HOUR).toISOString(),
})

useMswServer(
  http.post(`${VAULT}/v1/auth/login`, () =>
    HttpResponse.json({ token: "owner-token" }),
  ),
  http.get(`${VAULT}/v1/vaults`, () =>
    HttpResponse.json({
      vaults: [
        created("ctxpipe-run-left", 9),
        created("ctxpipe-run-live", 7.9),
        created("default", 100),
      ],
    }),
  ),
  http.post(`${VAULT}/v1/agents/:name/delete`, ({ params }) => {
    deleted.push(`agent ${params.name}`)
    return HttpResponse.json({})
  }),
  http.delete(`${VAULT}/v1/vaults/:name`, ({ params }) => {
    deleted.push(`vault ${params.name}`)
    return HttpResponse.json({})
  }),
)

afterEach(() => vi.unstubAllEnvs())
afterAll(closeOpenWorkflowClient)

it("on a hosted provider, deletes the agent and then the vault of a run that nothing closed, and keeps those of a session younger than 8 hours", async () => {
  vi.stubEnv("SANDBOX_PROVIDER", "agentcore")
  vi.stubEnv(
    "AGENTCORE_RUNTIME_ARN",
    "arn:aws:bedrock-agentcore:us-west-2:123456789012:runtime/test-abc1234567",
  )
  vi.stubEnv("AGENT_VAULT_ADDR", VAULT)
  vi.stubEnv("AGENT_VAULT_OWNER_PASSWORD", "owner-password")
  type Run = Parameters<typeof dockerSandboxHostPrune.fn>[0]
  await dockerSandboxHostPrune.fn({
    input: {},
    step: { run: (_config: unknown, fn: () => unknown) => fn() },
    run: { id: "run_test" },
  } as unknown as Run)
  expect(deleted).toEqual(["agent ctxpipe-run-left", "vault ctxpipe-run-left"])
})
