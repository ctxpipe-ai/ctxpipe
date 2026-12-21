import type { SandboxHandle, SandboxProvider } from "@tanstack/ai-sandbox"
import { HttpResponse, http } from "msw"
import { setupServer } from "msw/node"
import { afterAll, beforeAll, expect, it } from "vitest"

import { runVaultName } from "./agent-vault.js"
import { nitroTurnVault } from "./docker-run-vault.js"
import { bearerUrlRule } from "./sandbox-credential-rules.js"
import { conversationSandboxProvider } from "./tanstack-workspace-chat.js"

const address = "http://agent-vault-nitro-chat.test"
/** Each services write of Agent Vault: the vault and the hosts of its rules. */
const writes: { vault: string; hosts: string[] }[] = []
/** The env that the turn set on each handle. */
const envs: Record<string, string>[] = []

const server = setupServer(
  http.post(`${address}/v1/auth/login`, () =>
    HttpResponse.json({ token: "owner-token" }),
  ),
  http.get(`${address}/v1/vaults/:name/services`, ({ params }) =>
    HttpResponse.json({ vault: params.name, services: [] }),
  ),
  http.post(`${address}/v1/credentials`, () => HttpResponse.json({ set: [] })),
  http.put(
    `${address}/v1/vaults/:name/services`,
    async ({ params, request }) => {
      const body = (await request.json()) as { services: { host: string }[] }
      writes.push({
        vault: String(params.name),
        hosts: body.services.map((service) => service.host),
      })
      return HttpResponse.json({ vault: params.name, servicesCount: 0 })
    },
  ),
)
beforeAll(() => server.listen({ onUnhandledRequest: "error" }))
afterAll(() => server.close())

/** The sessions of the nitro provider, as the turn sees them. */
const sessions: SandboxProvider = {
  name: "nitro",
  capabilities: () => ({
    fs: true,
    exec: true,
    env: true,
    ports: true,
    backgroundProcesses: true,
    writableStdin: false,
    killableProcesses: true,
    snapshots: false,
    networkPolicy: false,
    durableFilesystem: false,
    fork: false,
  }),
  create: async () => handle("session-new"),
  resume: async ({ id }) => handle(id),
  destroy: async () => undefined,
}

function handle(id: string): SandboxHandle {
  return {
    id,
    env: {
      set: async (values: Record<string, string>) => {
        // The turn's rules are in the session vault before the turn uses
        // the handle.
        expect(writes.at(-1)?.vault).toBe(runVaultName(id))
        envs.push(values)
      },
    },
  } as unknown as SandboxHandle
}

const turnVault = () =>
  nitroTurnVault({
    access: { address, ownerPassword: async () => "owner-password" },
    orgId: "org_test",
    conversationId: "conv_test",
    label: `clone:${crypto.randomUUID()}`,
    revision: {
      workspaceId: "wks_test",
      generation: 1,
      remote: { url: "https://github.com/acme/repo", connectionId: null },
      defaultBranch: "main",
      sha: "0".repeat(40),
      access: "read",
    },
  })

it("writes the rules of a nitro turn into the session vault of its sandbox, at create and at resume, and removes them at the turn end", async () => {
  const first = turnVault()
  // A rule before the turn has its sandbox waits for it.
  await first.addRules([
    bearerUrlRule("model-proxy-chat", "http://backend.test:8080/one", "one"),
  ])
  expect(writes).toEqual([])
  const created = await conversationSandboxProvider(
    "nitro",
    "agent-password",
    async () => undefined,
    undefined,
    undefined,
    { provider: sessions, vault: first },
  ).create({})
  expect(created.id).toBe("session-new")
  expect(writes).toEqual([
    { vault: runVaultName("session-new"), hosts: ["backend.test:8080/one"] },
  ])
  expect(envs.at(-1)).toEqual({ OPENCODE_SERVER_PASSWORD: "agent-password" })
  await first.close()
  expect(writes.at(-1)).toEqual({
    vault: runVaultName("session-new"),
    hosts: [],
  })

  // The next turn resumes the session; its rules replace the rules of the
  // vault.
  const second = turnVault()
  await conversationSandboxProvider(
    "nitro",
    "agent-password",
    async () => undefined,
    undefined,
    undefined,
    { provider: sessions, vault: second },
  ).resume({ id: "session-new" })
  await second.addRules([
    bearerUrlRule("tool-bridge", "http://backend.test:41234/two", "two"),
  ])
  expect(writes.at(-1)).toEqual({
    vault: runVaultName("session-new"),
    hosts: ["backend.test:41234/two"],
  })
})
