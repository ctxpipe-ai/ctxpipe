import type { SandboxHandle, SandboxProvider } from "@tanstack/ai-sandbox"
import { eq } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { useMswServer } from "../../../test/msw.js"
import {
  closeDb,
  getSystemDb,
  initDb,
  withOrgDbContext,
} from "../../db/client.js"
import { organizations } from "../../db/schema/auth.js"
import { connections } from "../../db/schema/connections.js"
import { generateObjectId } from "../../lib/id.js"
import { usePlainGitNetwork } from "../../services/git/plain-git-remote.js"
import { agentVaultServices } from "../../test/agent-vault-services.js"
import {
  type GithubTokenLog,
  githubTokenHandlers,
  insertGithubConnection,
  stubGithubApp,
} from "../../test/ingest-github.js"
import { agentVaultAccess, runVaultName } from "./agent-vault.js"
import { nitroTurnVault } from "./docker-run-vault.js"
import { bearerUrlRule } from "./sandbox-credential-rules.js"
import { attachProviderSandbox } from "./sandbox-provider.js"
import { nitroConversationProvider } from "./tanstack-workspace-chat.js"

const address = "http://agent-vault-nitro-wiring.test"
const orgId = generateObjectId("org")
const connectionId = generateObjectId("con")
const log: GithubTokenLog = { minted: [], revoked: [], mintedPermissions: [] }
const vault = agentVaultServices(address)
useMswServer(
  ...vault.handlers,
  ...githubTokenHandlers(log, (installationId) => `ghs_${installationId}`),
)

beforeAll(async () => {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error("DATABASE_URL is required for the nitro wiring")
  initDb(url)
  stubGithubApp()
  await getSystemDb().insert(organizations).values({
    id: orgId,
    slug: orgId,
    name: "Nitro wiring",
    createdAt: new Date(),
  })
  await insertGithubConnection({
    orgId,
    id: connectionId,
    installationId: 333,
    accountSlug: "acme",
  })
})

afterAll(async () => {
  vi.unstubAllEnvs()
  await withOrgDbContext(orgId, (db) =>
    db.delete(connections).where(eq(connections.orgId, orgId)),
  )
  await getSystemDb().delete(organizations).where(eq(organizations.id, orgId))
  await closeDb()
})

/** What happened, in order: the commands in the session and the vault writes. */
const events: string[] = []

/** The sessions of the nitro provider, as a turn sees them. */
const sessions: SandboxProvider = {
  name: "nitro",
  capabilities: () => {
    throw new Error("not used")
  },
  create: async () => handle("session-new"),
  resume: async ({ id }) => handle(id),
  destroy: async ({ id }) => {
    events.push(`destroy ${id}`)
  },
}

function handle(id: string): SandboxHandle {
  return {
    id,
    process: {
      exec: async (command: string) => {
        events.push(`exec ${command.split("\n")[0]}`)
        return { stdout: "", stderr: "", exitCode: 0 }
      },
    },
    env: {
      set: async (values: Record<string, string>) => {
        events.push(`env ${Object.keys(values).join(",")}`)
      },
    },
  } as unknown as SandboxHandle
}

/** The commands of root in a session. */
const root = (id: string) => ({
  process: {
    ...handle(id).process,
    exec: async () => {
      events.push(`root exec ${id}`)
      return { stdout: "", stderr: "", exitCode: 0 }
    },
  },
})

const turnVault = () =>
  nitroTurnVault({
    access: { address, ownerPassword: async () => "owner-password" },
    orgId,
    conversationId: crypto.randomUUID(),
    label: `clone:${crypto.randomUUID()}`,
    revision: {
      workspaceId: "wks_nitro_wiring",
      generation: 1,
      remote: { url: "https://github.com/acme/repo", connectionId },
      defaultBranch: "main",
      sha: "0".repeat(40),
      access: "read",
    },
  })

/** A turn of a Workspace on the plain git repository `url`. */
function plainTurn(url: string, selfHost?: string) {
  vi.stubEnv("SANDBOX_PROVIDER", "nitro")
  vi.stubEnv("CTXPIPE_SELF_HOST", selfHost)
  const access = agentVaultAccess({
    ...process.env,
    AGENT_VAULT_ADDR: address,
    AGENT_VAULT_OWNER_PASSWORD: "owner-password",
    SANDBOX_CALLBACK_HOST: "backend.test",
  })
  if (!access) throw new Error("No access")
  return nitroTurnVault({
    access,
    orgId,
    conversationId: crypto.randomUUID(),
    label: `clone:${crypto.randomUUID()}`,
    revision: {
      workspaceId: "wks_nitro_wiring",
      generation: 1,
      remote: { url, connectionId: null },
      defaultBranch: "main",
      sha: "0".repeat(40),
      access: "read",
    },
  })
}

const lastWrite = () => vault.writes.at(-1)

describe("the rules of a nitro turn in the session vault", () => {
  it("writes them at create, and at the turn end leaves no rule and revokes the turn's token", async () => {
    const first = turnVault()
    // A rule before the turn has its sandbox waits for it.
    await first.addRules([
      bearerUrlRule("model-proxy-chat", "http://backend.test:8080/one", "one"),
    ])
    expect(vault.writes).toEqual([])
    const created = await nitroConversationProvider({
      sessions,
      root,
      agentPassword: "agent-password",
      vault: first,
    }).create({})
    expect(created.id).toBe("session-new")
    const session = runVaultName("session-new")
    expect(lastWrite()).toEqual({
      vault: session,
      hosts: ["backend.test:8080/one"],
    })
    // The turn mints its GitHub token; its rules join the turn's rules.
    await first.github()
    expect(log.minted).toEqual([
      { installationId: 333, repositories: ["repo"] },
    ])
    expect(
      lastWrite()?.hosts.some((host) => host.startsWith("github.com")),
    ).toBe(true)
    expect(lastWrite()?.hosts).toContain("backend.test:8080/one")

    await first.close()
    expect(lastWrite()).toEqual({
      vault: session,
      hosts: [],
    })
    expect(log.revoked).toEqual(["ghs_333"])
  })

  it("stops the processes of an earlier turn before a resumed session gets the rules of the next turn", async () => {
    const next = turnVault()
    await next.addRules([
      bearerUrlRule("tool-bridge", "http://backend.test:41234/two", "two"),
    ])
    events.length = 0
    const writes = vault.writes.length
    const resumed = await nitroConversationProvider({
      sessions,
      root,
      agentPassword: "agent-password",
      vault: {
        ...next,
        bind: async (id) => {
          events.push("bind")
          await next.bind(id)
        },
      },
    }).resume({ id: "session-old" })
    expect(resumed?.id).toBe("session-old")
    expect(events[0]).toBe("root exec session-old")
    expect(events[1]).toBe("bind")
    expect(vault.writes.slice(writes)).toEqual([
      {
        vault: runVaultName("session-old"),
        hosts: ["backend.test:41234/two"],
      },
    ])
    await next.close()
  })

  it("fetches the repository of a Workspace with no connection on self-host, and only that one", async () => {
    const restore = usePlainGitNetwork({
      lookup: async () => [{ address: "10.20.64.5" }],
    })
    const hosts = async (url: string, selfHost?: string) => {
      const turn = plainTurn(url, selfHost)
      await turn.bind("session-plain")
      const written = lastWrite()?.hosts
      // The agent starts after the setup: it gets the model proxy only.
      await turn.addRules([
        bearerUrlRule(
          "model-proxy-chat",
          "http://backend.test:8080/one",
          "one",
        ),
      ])
      await turn.endSetup()
      expect(lastWrite()?.hosts).toEqual(["backend.test:8080/one"])
      await turn.close()
      expect(lastWrite()?.hosts).toEqual([])
      return written
    }
    try {
      expect(await hosts("http://git.internal:8080/team/repo", "true")).toEqual(
        [
          "git.internal:8080/team/repo/info/refs",
          "git.internal:8080/team/repo/git-upload-pack",
        ],
      )
      expect(await hosts("https://git.internal/team/repo.git", "true")).toEqual(
        [
          "git.internal:443/team/repo.git/info/refs",
          "git.internal:443/team/repo.git/git-upload-pack",
        ],
      )
      expect(await hosts("https://git.internal/team/repo.git")).toEqual([])
    } finally {
      restore()
      vi.stubEnv("SANDBOX_PROVIDER", undefined)
      vi.stubEnv("CTXPIPE_SELF_HOST", undefined)
    }
  })

  it("writes nothing when the turn ends while the host of its repository resolves", async () => {
    let resolveHost = () => {}
    const resolved = new Promise<void>((done) => {
      resolveHost = done
    })
    const restore = usePlainGitNetwork({
      lookup: async () => {
        await resolved
        return [{ address: "10.20.64.5" }]
      },
    })
    try {
      const turn = plainTurn("https://git.internal/team/repo.git", "true")
      const writes = vault.writes.length
      const bound = turn.bind("session-late")
      await turn.endRules()
      resolveHost()
      await expect(bound).rejects.toThrow("The turn ended")
      expect(vault.writes).toHaveLength(writes)
    } finally {
      restore()
      vi.stubEnv("SANDBOX_PROVIDER", undefined)
      vi.stubEnv("CTXPIPE_SELF_HOST", undefined)
    }
  })

  it("ends a new session whose rules cannot be written: no task stays claimed with no owner", async () => {
    const turn = turnVault()
    events.length = 0
    await expect(
      nitroConversationProvider({
        sessions,
        root,
        agentPassword: "agent-password",
        vault: {
          ...turn,
          bind: async () => {
            throw new Error("Agent Vault does not answer")
          },
        },
      }).create({}),
    ).rejects.toThrow("Agent Vault does not answer")
    expect(events).toEqual(["destroy session-new"])
  })
})

describe("a detached nitro session", () => {
  it("gives no handle for a session with no claimed pool task", async () => {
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
    vi.stubEnv("AGENT_VAULT_ADDR", address)
    vi.stubEnv("AGENT_VAULT_OWNER_PASSWORD", "owner-password")
    vi.stubEnv("AUTH_SECRET", "a".repeat(40))
    vi.stubEnv("SANDBOX_CALLBACK_HOST", "backend.test")
    await expect(
      attachProviderSandbox({
        provider: "nitro",
        providerSandboxId: crypto.randomUUID(),
      }),
    ).resolves.toBeNull()
  })
})
